import type { ExecutionPermitStore } from '../../packages/agent-sdk/src/executionPermit'

/**
 * Bridges the host's synchronous revocation event into the single-layer permit
 * and prepared-record state for one invocation.
 */
export function bindToolRevocationToExecution(input: {
  registry: { onRevocation(listener: (event: { requestId: string; executionId: string; lane: string; toolName: string }) => void): () => void }
  permits: ExecutionPermitStore
  prepared: { invalidate(invocationId: string): void }
  requestId: string
  executionId?: string
  invocationId: string
  toolName: string
}): () => void {
  return input.registry.onRevocation((event) => {
    if (event.requestId !== input.requestId || event.executionId !== (input.executionId ?? input.requestId) || event.toolName !== input.toolName) return
    input.permits.invalidateBinding(input.requestId, input.invocationId, 'revoked')
    input.prepared.invalidate(input.invocationId)
  })
}
