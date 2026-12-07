import { describe, expect, it, vi } from 'vitest'
import { createListWorkDirsRegisteredTool, workDirDisclosureDigest } from './listWorkDirsRegisteredTool'
import type { ToolExecutionContext } from './types'
import type { RegisteredTool, ToolExecutionContext as PlannedExecutionContext } from './plannedToolRegistry'

function setup() {
  const result = { success: true, data: { directories: [{ id: 'p1', name: 'Project', path: '/project', isBound: true, isDefault: true, isActive: true, isSensitive: false, aliases: [] }], currentBoundId: 'p1', activeProfileId: 'p1' } }
  const execute = vi.fn(async () => structuredClone(result))
  const context: ToolExecutionContext = {
    workDir: '/project', userDataDir: '/data', requestId: 'r', toolUseId: 'u', sessionId: 's',
    sendProgress: () => undefined, signal: new AbortController().signal,
    fileStateCache: new Map() as never, toolsConfig: {} as never, lane: 'feishu',
    remoteContext: { source: 'feishu', messageId: 'm1', confirmPolicy: {} as never, authOwner: 'owner', authorizationGeneration: 1 },
    workDirManager: {} as never, appDatabase: {} as never
  }
  return { result, execute, context }
}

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

describe('list_work_dirs prepared registration', () => {
  it('builds a stable digest from disclosed profile configuration and changes when disclosure changes', () => {
    const { result } = setup()
    const first = workDirDisclosureDigest(result)
    const data = result.data as { directories: Array<Record<string, unknown>>; currentBoundId: string; activeProfileId: string }
    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(workDirDisclosureDigest({ ...result, data: { ...data, currentBoundId: 'other', activeProfileId: 'other' } })).toBe(first)
    expect(workDirDisclosureDigest({ ...result, data: { ...data, directories: [...data.directories].reverse() } })).toBe(first)
    expect(workDirDisclosureDigest({ ...result, data: { ...data, directories: [{ ...data.directories[0], name: 'Changed' }] } })).not.toBe(first)
    expect(workDirDisclosureDigest({ success: false, error: 'failure' })).toBeUndefined()
  })

  it.each([
    ['null', null], ['array', []], ['string', 'profile'], ['number', 1], ['non-plain object', new Date()]
  ])('rejects malformed %s input before reading directory state', async (_shape, rawInput) => {
    const { execute, context } = setup()
    await expect(begin(createListWorkDirsRegisteredTool({ name: 'list_work_dirs', execute } as never), rawInput, context))
      .rejects.toThrow('INVALID_CANONICAL_TOOL_INPUT')
    expect(execute).not.toHaveBeenCalled()
  })

  it('remote caller identity drift after confirmation blocks dispatch', async () => {
    const { execute, context } = setup()
    const handle = await begin(createListWorkDirsRegisteredTool({ name: 'list_work_dirs', execute } as never), {}, context)
    context.remoteContext!.messageId = 'm2'
    await expect(executePrepared(handle, context)).rejects.toThrow('LIST_WORKDIRS_PREPARED_CALLER_CHANGED')
    expect(execute).toHaveBeenCalledOnce()
  })

  it('configuration drift after confirmation rejects instead of returning a changed listing', async () => {
    const { result, execute, context } = setup()
    let readCount = 0
    execute.mockImplementation(async () => {
      readCount += 1
      return readCount === 1 ? structuredClone(result) : { success: true, data: { directories: [], currentBoundId: '', activeProfileId: '' } }
    })
    const handle = await begin(createListWorkDirsRegisteredTool({ name: 'list_work_dirs', execute } as never), {}, context)
    await expect(executePrepared(handle, context)).rejects.toThrow('LIST_WORKDIRS_PREPARED_SNAPSHOT_CHANGED')
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('returns the exact listing validated before dispatch', async () => {
    const { result, execute, context } = setup()
    const handle = await begin(createListWorkDirsRegisteredTool({ name: 'list_work_dirs', execute } as never), {}, context)
    await expect(executePrepared(handle, context)).resolves.toEqual(result)
    expect(execute).toHaveBeenCalledTimes(3)
  })
})
