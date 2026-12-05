import { describe, expect, it, vi } from 'vitest'
import { InMemoryExecutionPermitStore, type PermitBinding } from '../../packages/agent-sdk/src/executionPermit'
import { ToolRevocationRegistry } from '../toolRevocationRegistry'
import { bindToolRevocationToExecution } from './permitRevocationBridge'

const binding: PermitBinding = {
  requestId: 'req', turnId: 'turn', invocationId: 'inv', toolCallId: 'tc', capabilityId: 'lookup',
  inputSnapshotHash: 'input', planDigest: 'plan', factsDigest: 'facts', authorizationVersion: 'auth-v1', phase: 'recheck'
}

describe('permit revocation bridge', () => {
  it('invalidates issued permits, prepared state and unclaimed dispatch for the revoked invocation', () => {
    const registry = new ToolRevocationRegistry()
    registry.registerToolRevocationRequest('req', 'automation', 'req')
    const permits = new InMemoryExecutionPermitStore()
    const prepared = { invalidate: vi.fn() }
    const permitId = permits.issue(binding, Date.now() + 10_000)
    const siblingBinding = { ...binding, invocationId: 'sibling', toolCallId: 'sibling-call' }
    const siblingPermit = permits.issue(siblingBinding, Date.now() + 10_000)
    expect(permits.consumeAndLease(permitId, binding)).toMatchObject({ ok: true })
    const disconnect = bindToolRevocationToExecution({ registry, permits, prepared, requestId: 'req', invocationId: 'inv', toolName: 'lookup' })

    registry.revokeToolForAllLanes('lookup')

    // Revocation fences the (requestId, invocationId) binding: a fresh consume is rejected as REVOKED…
    const unclaimed = permits.issue(binding, Date.now() + 10_000)
    expect(permits.consumeAndLease(unclaimed, binding)).toMatchObject({ ok: false, reason: 'REVOKED' })
    // …and re-consuming the already-leased permit stays CONSUMED.
    expect(permits.consumeAndLease(permitId, binding)).toMatchObject({ ok: false, reason: 'CONSUMED' })
    expect(prepared.invalidate).toHaveBeenCalledWith('inv')
    expect(permits.consumeAndLease(siblingPermit, siblingBinding)).toMatchObject({ ok: true })
    disconnect()
  })

  it('ignores revocations for another request or capability', () => {
    const registry = new ToolRevocationRegistry()
    registry.registerToolRevocationRequest('req', 'desktop', 'req')
    const permits = new InMemoryExecutionPermitStore()
    const prepared = { invalidate: vi.fn() }
    const disconnect = bindToolRevocationToExecution({ registry, permits, prepared, requestId: 'req', invocationId: 'inv', toolName: 'lookup' })
    registry.revokeToolForLane('desktop', 'write_file')
    expect(prepared.invalidate).not.toHaveBeenCalled()
    disconnect()
  })
})
