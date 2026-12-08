import { describe, expect, it, vi } from 'vitest'
import { createSnapshotReadRegisteredTool } from './snapshotReadRegisteredTool'
import type { ToolExecutionContext } from './types'
import type { RegisteredTool, ToolExecutionContext as PlannedExecutionContext } from './plannedToolRegistry'

async function begin(tool: RegisteredTool, rawInput: unknown, context: ToolExecutionContext) {
  return tool.begin(rawInput, { requestId: context.requestId, toolUseId: context.toolUseId, signal: context.signal,
    executionContext: context })
}

async function executePrepared(handle: Awaited<ReturnType<RegisteredTool['begin']>>, context: ToolExecutionContext) {
  const execution: PlannedExecutionContext = { requestId: context.requestId, toolUseId: context.toolUseId,
    signal: context.signal, runtimeContext: context }
  handle.awaitConfirmation()
  handle.confirm()
  handle.beginValidation()
  await handle.validatePrepared(execution)
  handle.finishValidation()
  return handle.execute(execution)
}

describe('snapshot read caller binding', () => {
  it.each([
    ['null', null], ['array', []], ['string', 'query'], ['number', 1], ['non-plain object', new Date()]
  ])('rejects malformed %s input instead of converting it to an empty default query', async (_shape, rawInput) => {
    const execute = vi.fn(async () => ({ success: true, data: { entries: ['unexpected default query'] } }))
    const context: ToolExecutionContext = {
      workDir: '/work', userDataDir: '/data', requestId: 'r-invalid', toolUseId: 'u-invalid', sessionId: 's',
      sendProgress: () => undefined, signal: new AbortController().signal,
      fileStateCache: new Map() as never, toolsConfig: {} as never, lane: 'desktop'
    }

    await expect(begin(createSnapshotReadRegisteredTool('test.snapshot', execute), rawInput, context))
      .rejects.toThrow('INVALID_CANONICAL_TOOL_INPUT')
    expect(execute).not.toHaveBeenCalled()
  })

  it('rejects remote identity drift before dispatch', async () => {
    const execute = vi.fn(async () => ({ success: true, data: { value: 'authorized snapshot' } }))
    const context: ToolExecutionContext = {
      workDir: '/work', userDataDir: '/data', requestId: 'r', toolUseId: 'u', sessionId: 's',
      sendProgress: () => undefined, signal: new AbortController().signal,
      fileStateCache: new Map() as never, toolsConfig: {} as never, lane: 'feishu',
      remoteContext: { source: 'feishu', messageId: 'approved-message', confirmPolicy: {} as never, authOwner: 'owner-a' }
    }
    const handle = await begin(createSnapshotReadRegisteredTool('test.snapshot', execute), {}, context)
    context.remoteContext!.messageId = 'different-message'
    await expect(executePrepared(handle, context)).rejects.toThrow('SNAPSHOT_READ_CONTEXT_CHANGED')
    expect(execute).toHaveBeenCalledOnce()
  })
})
