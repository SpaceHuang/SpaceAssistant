import type { InvocationContext, InvocationHandle, RegisteredTool, ToolExecutionContext } from '../tools/plannedToolRegistry'

export type RegisteredToolTestHooks = {
  decide?: (prepared: InvocationHandle['prepared']) => Promise<boolean>
  confirm?: (handle: InvocationHandle) => Promise<boolean>
  dispatch?: (handle: InvocationHandle, context: ToolExecutionContext, execute: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>
}

/** Drive the public RegisteredTool lifecycle in focused host adapter tests. */
export async function runRegisteredToolTest(
  tool: RegisteredTool,
  raw: unknown,
  context: InvocationContext & { signal: AbortSignal },
  hooks: RegisteredToolTestHooks = {}
): Promise<unknown> {
  const handle = await tool.begin(raw, context)
  const execution: ToolExecutionContext = {
    requestId: context.requestId,
    toolUseId: context.toolUseId,
    toolName: tool.name,
    signal: context.signal,
    runtimeContext: context.executionContext,
    ...('userConfirmationReceipt' in context && typeof context.userConfirmationReceipt === 'string'
      ? { userConfirmationReceipt: context.userConfirmationReceipt } : {}),
    ...('userConfirmationAnswerer' in context && (context.userConfirmationAnswerer === 'user' || context.userConfirmationAnswerer === 'agent')
      ? { userConfirmationAnswerer: context.userConfirmationAnswerer } : {})
  }
  try {
    if (hooks.decide && !await hooks.decide(handle.prepared)) throw new Error('INVOCATION_GATE_REJECTED')
    if (tool.kind === 'planned') handle.awaitConfirmation()
    if (!await (hooks.confirm?.(handle) ?? Promise.resolve(false))) throw new Error('INVOCATION_CONFIRMATION_REJECTED')
    handle.confirm()
    handle.beginValidation()
    await handle.validatePrepared(execution)
    handle.finishValidation()
    const execute = (signal: AbortSignal) => handle.execute({ ...execution, signal })
    return await (hooks.dispatch?.(handle, execution, execute) ?? execute(context.signal))
  } catch (error) {
    if (handle.state !== 'failed' && handle.state !== 'settled') handle.fail()
    throw error
  } finally {
    handle.release()
  }
}
