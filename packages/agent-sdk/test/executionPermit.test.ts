import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  InMemoryExecutionPermitStore,
  type ExecutionDispatchLease,
  type PermitBinding
} from '../src/executionPermit'

function makeBinding(overrides: Partial<PermitBinding> = {}): PermitBinding {
  return {
    requestId: 'req-1',
    turnId: 'turn-1',
    invocationId: 'inv-1',
    toolCallId: 'call-1',
    capabilityId: 'read_file',
    inputSnapshotHash: 'hash-input-1',
    planDigest: 'hash-plan-1',
    factsDigest: 'hash-facts-1',
    authorizationVersion: 'policy-v1',
    phase: 'recheck',
    ...overrides
  }
}

describe('ExecutionPermitStore (atomic single-layer permit + dispatch lease)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('issues, synchronously consumes into an active lease, and closes cleanly', () => {
    const store = new InMemoryExecutionPermitStore()
    const binding = makeBinding()
    const permitId = store.issue(binding, Date.now() + 10_000)

    const result = store.consumeAndLease(permitId, binding)
    // 必须为纯同步返回值（非 Promise），保证检查与占坑在同一临界区
    expect(result).not.toBeInstanceOf(Promise)
    expect(result.ok).toBe(true)
    if (!result.ok) return

    expect(store.activeLeaseCount('req-1', 'inv-1')).toBe(1)
    expect(result.signal.aborted).toBe(false)

    result.lease.markEntered()
    expect(store.executorEntries).toBe(1)

    result.lease.close('completed')
    store.settle(permitId)
    expect(store.activeLeaseCount('req-1', 'inv-1')).toBe(0)
    expect(store.closedOutcomes.get(permitId)).toBe('completed')
  })

  it('fault 1: rejects duplicate consume on the same permit', () => {
    const store = new InMemoryExecutionPermitStore()
    const binding = makeBinding()
    const permitId = store.issue(binding, Date.now() + 10_000)

    const first = store.consumeAndLease(permitId, binding)
    const second = store.consumeAndLease(permitId, binding)

    expect(first.ok).toBe(true)
    expect(second).toEqual({ ok: false, reason: 'CONSUMED' })
  })

  it('fault 2: rejects tampered input digest / mismatched binding without leaking a lease', () => {
    const store = new InMemoryExecutionPermitStore()
    const binding = makeBinding()
    const permitId = store.issue(binding, Date.now() + 10_000)

    const tampered = store.consumeAndLease(permitId, makeBinding({ inputSnapshotHash: 'tampered-hash' }))
    expect(tampered).toEqual({ ok: false, reason: 'BINDING_MISMATCH' })
    expect(store.activeLeaseCount('req-1', 'inv-1')).toBe(0)

    // 原合法绑定仍可被正常消费（一次）
    const valid = store.consumeAndLease(permitId, binding)
    expect(valid.ok).toBe(true)
  })

  it('fault 3: rejects stale authorization after policy change and keeps prior invalidation isolated', () => {
    const store = new InMemoryExecutionPermitStore()
    const binding = makeBinding({ authorizationVersion: 'policy-v1' })
    const oldPermitId = store.issue(binding, Date.now() + 10_000)

    store.invalidateBinding('req-1', 'inv-1', 'authorization-changed')
    expect(store.consumeAndLease(oldPermitId, binding)).toEqual({
      ok: false,
      reason: 'AUTHORIZATION_STALE'
    })

    // 策略重签后清除 AUTHORIZATION_STALE 围栏，新 permit 可通过，旧 permit 仍保持失效
    store.clearAuthorizationInvalidation('req-1', 'inv-1')
    const freshBinding = makeBinding({ authorizationVersion: 'policy-v2', policyChanged: true })
    const freshPermitId = store.issue(freshBinding, Date.now() + 10_000)
    expect(store.consumeAndLease(oldPermitId, binding)).toEqual({
      ok: false,
      reason: 'AUTHORIZATION_STALE'
    })
    expect(store.consumeAndLease(freshPermitId, freshBinding).ok).toBe(true)
  })

  it('fault 4: handles cancel and revoke races both before and after lease acquisition', () => {
    const store = new InMemoryExecutionPermitStore()
    const b1 = makeBinding({ toolCallId: 'call-before-cancel' })
    const b2 = makeBinding({ toolCallId: 'call-after-cancel' })
    const b3 = makeBinding({ invocationId: 'inv-2', toolCallId: 'call-revoke' })

    const p1 = store.issue(b1, Date.now() + 10_000)
    const p2 = store.issue(b2, Date.now() + 10_000)
    const p3 = store.issue(b3, Date.now() + 10_000)

    // 先拿 p2 的租约，再取消整个 inv-1
    const lease2 = store.consumeAndLease(p2, b2)
    expect(lease2.ok).toBe(true)

    store.invalidateBinding('req-1', 'inv-1', 'cancelled')
    expect(store.consumeAndLease(p1, b1)).toEqual({ ok: false, reason: 'CANCELLED' })
    if (lease2.ok) {
      expect(lease2.signal.aborted).toBe(true)
      expect(lease2.signal.reason).toBe('cancelled')
      lease2.lease.close('cancelled')
    }

    // 取消围栏不可被 clearAuthorizationInvalidation 清除
    store.clearAuthorizationInvalidation('req-1', 'inv-1')
    const pAfterCancel = store.issue(b1, Date.now() + 10_000)
    expect(store.consumeAndLease(pAfterCancel, b1)).toEqual({ ok: false, reason: 'CANCELLED' })

    // 撤销竞态
    const lease3 = store.consumeAndLease(p3, b3)
    expect(lease3.ok).toBe(true)
    store.invalidateBinding('req-1', 'inv-2', 'revoked')
    if (lease3.ok) {
      expect(lease3.signal.aborted).toBe(true)
      expect(lease3.signal.reason).toBe('revoked')
    }
  })

  it('fault 5: rejects expired permits on TTL expiry', () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    const store = new InMemoryExecutionPermitStore()
    const binding = makeBinding()
    const permitId = store.issue(binding, 1_005_000)

    vi.setSystemTime(1_005_000)
    expect(store.consumeAndLease(permitId, binding)).toEqual({ ok: false, reason: 'EXPIRED' })
    expect(store.activeLeaseCount('req-1', 'inv-1')).toBe(0)
  })

  it('randomized operation sequence preserves single-consume, active-lease, and terminal-fence invariants', () => {
    vi.useFakeTimers()
    let now = 2_000_000
    vi.setSystemTime(now)

    const store = new InMemoryExecutionPermitStore()
    let seed = 0x51a7_c0de
    const nextRand = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 0x1_0000_0000
    }
    const pick = <T>(items: readonly T[]): T => items[Math.floor(nextRand() * items.length)]!

    type ModelPermit = {
      id: string
      binding: PermitBinding
      consumed: boolean
      leased: boolean
      closed: boolean
      settled: boolean
      lease?: ExecutionDispatchLease
      signal?: AbortSignal
    }
    const issued: ModelPermit[] = []
    const terminalFencedBindings = new Set<string>()
    const reqIds = ['req-A', 'req-B'] as const
    const invIds = ['inv-1', 'inv-2'] as const

    for (let step = 0; step < 500; step += 1) {
      const op = Math.floor(nextRand() * 8)
      if (op === 0 || issued.length === 0) {
        const req = pick(reqIds)
        const inv = pick(invIds)
        const binding = makeBinding({
          requestId: req,
          invocationId: inv,
          toolCallId: `call-${step}`,
          inputSnapshotHash: `hash-${step % 5}`
        })
        const id = store.issue(binding, now + 5_000)
        issued.push({ id, binding, consumed: false, leased: false, closed: false, settled: false })
      } else if (op === 1 || op === 2) {
        const target = pick(issued)
        const tamper = nextRand() < 0.15
        const expected = tamper ? { ...target.binding, inputSnapshotHash: 'tampered' } : target.binding
        const key = `${target.binding.requestId}::${target.binding.invocationId}`
        const res = store.consumeAndLease(target.id, expected)
        if (res.ok) {
          expect(tamper).toBe(false)
          expect(target.consumed).toBe(false)
          expect(terminalFencedBindings.has(key)).toBe(false)
          target.consumed = true
          target.leased = true
          target.lease = res.lease
          target.signal = res.signal
        } else if (target.consumed) {
          expect(res.reason).toBe(target.settled ? 'UNKNOWN' : 'CONSUMED')
        }
      } else if (op === 3) {
        const activeLeases = issued.filter((p) => p.leased && !p.closed && p.lease)
        if (activeLeases.length > 0) {
          const target = pick(activeLeases)
          target.lease!.close('completed')
          target.closed = true
        }
      } else if (op === 4) {
        const req = pick(reqIds)
        const inv = pick(invIds)
        const reason = pick(['cancelled', 'revoked', 'authorization-changed'] as const)
        store.invalidateBinding(req, inv, reason)
        if (reason === 'cancelled' || reason === 'revoked') {
          terminalFencedBindings.add(`${req}::${inv}`)
          for (const p of issued) {
            if (p.binding.requestId === req && p.binding.invocationId === inv && p.signal && !p.closed) {
              expect(p.signal.aborted).toBe(true)
            }
          }
        }
      } else if (op === 5) {
        const req = pick(reqIds)
        const inv = pick(invIds)
        store.clearAuthorizationInvalidation(req, inv)
      } else if (op === 6) {
        now += 1_500
        vi.setSystemTime(now)
      } else {
        const target = pick(issued)
        store.settle(target.id)
        if (!target.leased || target.closed) target.settled = true
      }

      // 断言每个 (req, inv) 的活跃租约计数与模型一致
      for (const req of reqIds) {
        for (const inv of invIds) {
          const expectedActive = issued.filter(
            (p) => p.binding.requestId === req && p.binding.invocationId === inv && p.leased && !p.closed
          ).length
          expect(store.activeLeaseCount(req, inv)).toBe(expectedActive)
        }
      }
    }
  })
})
