export type PermitBinding = Readonly<{
  requestId: string
  turnId: string
  invocationId: string
  toolCallId: string
  capabilityId: string
  inputSnapshotHash: string
  planDigest: string
  factsDigest: string
  authorizationVersion: string
  /** Marks a fresh policy pass after an executor-not-entered authorization invalidation. */
  policyChanged?: true
  phase: 'initial-compat' | 'recheck'
}>

export type PermitRejectReason =
  | 'UNKNOWN'
  | 'BINDING_MISMATCH'
  | 'EXPIRED'
  | 'CANCELLED'
  | 'REVOKED'
  | 'CONSUMED'
  | 'AUTHORIZATION_STALE'

export type ExecutionDispatchLease = {
  markEntered(): void
  close(outcome: 'completed' | 'failed' | 'cancelled' | 'unknown-after-dispatch'): void
}

export type ConsumeAndLeaseResult =
  | { ok: true; lease: ExecutionDispatchLease; signal: AbortSignal }
  | { ok: false; reason: PermitRejectReason }

/**
 * Single-layer atomic execution permit and dispatch-lease store.
 * Combines permit consumption and dispatch lease creation inside one synchronous
 * critical section so cancellation, revocation, and policy changes linearize cleanly.
 */
export interface ExecutionPermitStore {
  issue(binding: PermitBinding, expiresAt: number): string
  consumeAndLease(permitId: string, expected: PermitBinding): ConsumeAndLeaseResult
  invalidateInvocation(requestId: string, reason: 'cancelled' | 'revoked' | 'expired'): void
  invalidateBinding(requestId: string, invocationId: string, reason: 'cancelled' | 'revoked' | 'authorization-changed'): void
  /** Clear only a prior policy-version fence after a fresh binding passed the current-version check. */
  clearAuthorizationInvalidation(requestId: string, invocationId: string): void
  clearInvocation(requestId: string): void
  settle(permitId: string): void
}

type InvalidReason = 'CANCELLED' | 'REVOKED' | 'AUTHORIZATION_STALE'

type PermitRecord = {
  binding: PermitBinding
  expiresAt: number
  state: 'issued' | 'leased' | 'settled' | 'invalid'
  invalidReason?: InvalidReason
}

/** In-memory reference implementation of single-layer atomic permit + lease admission. */
export class InMemoryExecutionPermitStore implements ExecutionPermitStore {
  private readonly records = new Map<string, PermitRecord>()
  private readonly invalidRequests = new Map<string, InvalidReason>()
  private readonly invalidBindings = new Map<string, InvalidReason>()
  private readonly active = new Map<string, Map<string, Set<AbortController>>>()
  executorEntries = 0
  readonly closedOutcomes = new Map<string, 'completed' | 'failed' | 'cancelled' | 'unknown-after-dispatch'>()

  activeLeaseCount(requestId: string, invocationId?: string): number {
    const invocations = this.active.get(requestId)
    if (!invocations) return 0
    if (invocationId !== undefined) return invocations.get(invocationId)?.size ?? 0
    return [...invocations.values()].reduce((total, leases) => total + leases.size, 0)
  }

  issue(binding: PermitBinding, expiresAt: number): string {
    if (!Number.isFinite(expiresAt)) throw new Error('expiresAt must be finite')
    if (expiresAt <= Date.now()) throw new Error('permit expiration must be in the future')
    const permitId = randomId()
    this.records.set(permitId, { binding: Object.freeze({ ...binding }), expiresAt, state: 'issued' })
    return permitId
  }

  consumeAndLease(permitId: string, expected: PermitBinding): ConsumeAndLeaseResult {
    const record = this.records.get(permitId)
    if (!record) return { ok: false, reason: 'UNKNOWN' }
    if (record.state === 'leased' || record.state === 'settled') return { ok: false, reason: 'CONSUMED' }
    if (record.state === 'invalid') return { ok: false, reason: record.invalidReason ?? 'CANCELLED' }

    if (record.expiresAt <= Date.now()) {
      record.state = 'invalid'
      return { ok: false, reason: 'EXPIRED' }
    }

    const requestInvalidation = this.invalidRequests.get(expected.requestId)
    if (requestInvalidation) {
      record.state = 'invalid'
      record.invalidReason = requestInvalidation
      return { ok: false, reason: requestInvalidation }
    }

    const key = bindingKey(expected.requestId, expected.invocationId)
    const bindingInvalidation = this.invalidBindings.get(key)
    if (bindingInvalidation) {
      record.state = 'invalid'
      record.invalidReason = bindingInvalidation
      return { ok: false, reason: bindingInvalidation }
    }

    if (!sameBinding(record.binding, expected)) return { ok: false, reason: 'BINDING_MISMATCH' }

    // Synchronous linearization point: transition from issued -> leased and register active abort controller.
    record.state = 'leased'
    const controller = new AbortController()
    const invocationLeases = this.active.get(expected.requestId) ?? new Map<string, Set<AbortController>>()
    const leases = invocationLeases.get(expected.invocationId) ?? new Set<AbortController>()
    leases.add(controller)
    invocationLeases.set(expected.invocationId, leases)
    this.active.set(expected.requestId, invocationLeases)

    let closed = false
    const lease: ExecutionDispatchLease = {
      markEntered: () => {
        if (!closed) this.executorEntries += 1
      },
      close: (outcome) => {
        if (closed) return
        closed = true
        if (record.state === 'leased') record.state = 'settled'
        this.closedOutcomes.set(permitId, outcome)
        leases.delete(controller)
        if (leases.size === 0) invocationLeases.delete(expected.invocationId)
        if (invocationLeases.size === 0) this.active.delete(expected.requestId)
      }
    }

    return { ok: true, lease, signal: controller.signal }
  }

  invalidateInvocation(requestId: string, reason: 'cancelled' | 'revoked' | 'expired'): void {
    const failure: InvalidReason = reason === 'cancelled' ? 'CANCELLED' : reason === 'revoked' ? 'REVOKED' : 'AUTHORIZATION_STALE'
    const existing = this.invalidRequests.get(requestId)
    if (!isTerminalReason(existing)) {
      this.invalidRequests.set(requestId, failure)
    }
    for (const record of this.records.values()) {
      if (record.binding.requestId === requestId && record.state === 'issued') {
        record.state = 'invalid'
        record.invalidReason = failure
      }
    }
    const invocationMap = this.active.get(requestId)
    if (invocationMap) {
      for (const leases of invocationMap.values()) {
        for (const controller of leases) controller.abort(reason)
      }
    }
  }

  invalidateBinding(requestId: string, invocationId: string, reason: 'cancelled' | 'revoked' | 'authorization-changed'): void {
    const key = bindingKey(requestId, invocationId)
    const failure: InvalidReason = reason === 'cancelled' ? 'CANCELLED' : reason === 'revoked' ? 'REVOKED' : 'AUTHORIZATION_STALE'
    const existing = this.invalidBindings.get(key)
    if (!isTerminalReason(existing)) {
      this.invalidBindings.set(key, failure)
    }
    for (const record of this.records.values()) {
      if (record.binding.requestId === requestId && record.binding.invocationId === invocationId && record.state === 'issued') {
        record.state = 'invalid'
        record.invalidReason = failure
      }
    }
    for (const controller of this.active.get(requestId)?.get(invocationId) ?? []) {
      controller.abort(reason)
    }
  }

  clearAuthorizationInvalidation(requestId: string, invocationId: string): void {
    const key = bindingKey(requestId, invocationId)
    if (this.invalidBindings.get(key) === 'AUTHORIZATION_STALE') this.invalidBindings.delete(key)
  }

  clearInvocation(requestId: string): void {
    this.invalidRequests.delete(requestId)
    for (const key of this.invalidBindings.keys()) {
      const pair = JSON.parse(key) as [string, string]
      if (pair[0] === requestId) this.invalidBindings.delete(key)
    }
    for (const [id, record] of this.records) {
      if (record.binding.requestId === requestId && record.state !== 'leased') {
        this.records.delete(id)
      }
    }
  }

  settle(permitId: string): void {
    const record = this.records.get(permitId)
    if (!record || record.state === 'leased') return
    this.records.delete(permitId)
  }
}

function isTerminalReason(reason: InvalidReason | undefined): boolean {
  return reason === 'CANCELLED' || reason === 'REVOKED'
}

function bindingKey(requestId: string, invocationId: string): string {
  return JSON.stringify([requestId, invocationId])
}

function sameBinding(a: PermitBinding, b: PermitBinding): boolean {
  const keys: Array<keyof PermitBinding> = [
    'requestId',
    'turnId',
    'invocationId',
    'toolCallId',
    'capabilityId',
    'inputSnapshotHash',
    'planDigest',
    'factsDigest',
    'authorizationVersion',
    'policyChanged',
    'phase'
  ]
  return keys.every((key) => a[key] === b[key])
}

function randomId(): string {
  const cryptoObject = globalThis.crypto
  if (!cryptoObject?.getRandomValues) throw new Error('secure random source unavailable')
  const bytes = new Uint8Array(24)
  cryptoObject.getRandomValues(bytes)
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
}
