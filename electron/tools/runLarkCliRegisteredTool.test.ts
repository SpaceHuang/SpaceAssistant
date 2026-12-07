import { describe, expect, it, vi } from 'vitest'
import type { RegisteredTool, ToolExecutionContext as PlannedExecutionContext } from './plannedToolRegistry'
import { createRunLarkCliRegisteredTool } from './runLarkCliRegisteredTool'
import { runLarkCliExecutor } from './runLarkCliExecutor'
import type { ToolExecutionContext } from './types'
import { ToolRevocationRegistry } from '../toolRevocationRegistry'
import { runAgentTurn } from '../../packages/agent-sdk/src/turn'
import { ModelProviderRegistry, type StreamChunk } from '../../packages/agent-sdk/src/model'
import { CapabilityRegistry } from '../../packages/agent-sdk/src/capability'
import { SafetyGate } from '../../packages/agent-sdk/src/safetyGate'
import { InMemoryExecutionPermitStore } from '../../packages/agent-sdk/src/executionPermit'
import { MemoryHistory } from '../../packages/agent-sdk/src/history'
import { TypedToolRegistry } from './plannedToolRegistry'
import { createRegisteredAgentTurnTools } from './registeredAgentTurnTools'

async function runPrepared(tool: RegisteredTool, input: unknown, runtime: ToolExecutionContext, confirm: () => Promise<boolean> = async () => true) {
  const handle = await tool.begin(input, { requestId: runtime.requestId, toolUseId: runtime.toolUseId, signal: runtime.signal, executionContext: runtime })
  handle.awaitConfirmation()
  if (!await confirm()) throw new Error('CONFIRMATION_DENIED')
  handle.confirm()
  handle.beginValidation()
  const execution: PlannedExecutionContext = { requestId: runtime.requestId, toolUseId: runtime.toolUseId, signal: runtime.signal, runtimeContext: runtime }
  await handle.validatePrepared(execution)
  handle.finishValidation()
  return handle.execute(execution)
}

function setup() {
  let executable = '/approved/lark-cli'
  const run = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '', timedOut: false }))
  const context: ToolExecutionContext = {
    workDir: '/workspace', userDataDir: '/data', requestId: 'r', toolUseId: 'u', sessionId: 's',
    sendProgress: () => undefined, signal: new AbortController().signal,
    fileStateCache: new Map() as never, toolsConfig: {} as never,
    feishuConfig: { cliPath: '/configured/lark-cli', larkCliDefaultTimeoutSec: 45 } as never,
    lane: 'feishu',
    remoteContext: { source: 'feishu', messageId: 'm1', confirmPolicy: {} as never, authOwner: 'owner', authorizationGeneration: 7 },
    larkCliRunner: { resolveExecutable: () => executable, run } as never
  }
  return { context, run, setExecutable: (next: string) => { executable = next } }
}

describe('run_lark_cli planned registration', () => {
  it('projects content-only outbound facts from the prepared Feishu message plan', async () => {
    const { context, run } = setup()
    const tool = createRunLarkCliRegisteredTool(runLarkCliExecutor)
    const handle = await tool.begin({ args: ['message', 'send', '--chat-id', 'oc_x', '--text', 'password=supersecret'] }, {
      requestId: 'r', toolUseId: 'u', signal: context.signal, executionContext: context
    })
    const facts = tool.getPreparedFacts?.(handle.prepared) as { outboundPolicyFacts?: Array<Record<string, unknown>> }
    expect(facts.outboundPolicyFacts).toEqual([expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    })])
    expect(JSON.stringify(facts)).not.toContain('supersecret')
  })

  it('projects content-only outbound facts from the prepared Feishu mail plan', async () => {
    const { context, run } = setup()
    const tool = createRunLarkCliRegisteredTool(runLarkCliExecutor)
    const handle = await tool.begin({ args: ['mail', 'send', '--to', 'owner@example.test', '--text', 'password=supersecret'] }, {
      requestId: 'r', toolUseId: 'u', signal: context.signal, executionContext: context
    })
    const facts = tool.getPreparedFacts?.(handle.prepared) as { outboundPolicyFacts?: Array<Record<string, unknown>> }
    expect(facts.outboundPolicyFacts).toEqual([expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    })])
    expect(JSON.stringify(facts)).not.toContain('supersecret')
  })

  it('确认期间 executable 漂移会在 dispatch 前拒绝', async () => {
    const { context, run, setExecutable } = setup()
    let dispatched = false
    await expect(runPrepared(createRunLarkCliRegisteredTool(runLarkCliExecutor), { args: ['doc', 'get'] }, context, async () => { setExecutable('/changed/lark-cli'); return true }))
      .rejects.toThrow('LARK_CLI_PREPARED_AUTHORIZATION_CHANGED')
    expect(dispatched).toBe(false)
    expect(run).not.toHaveBeenCalled()
  })

  it('使用计划冻结的 executable、规范化 argv 与有效 timeout 执行', async () => {
    const { context, run } = setup()
    await expect(runPrepared(createRunLarkCliRegisteredTool(runLarkCliExecutor), { args: ['doc', 'get'] }, context)).resolves.toMatchObject({ success: true })
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      args: ['doc', 'get'], resolvedExecutable: '/approved/lark-cli', timeoutSec: 45
    }))
  })


})
