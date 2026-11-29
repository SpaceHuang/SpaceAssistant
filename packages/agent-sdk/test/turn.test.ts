import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { AGENT_TURN_TIMEOUT_ABORT_REASON, AgentTurnCancelledError, AgentTurnLifecycleInvalidatedError, PlanRejectedError, ToolDeniedError, consumeProviderRetryWaitBudget, runAgentTurn, runHostedAgentTurn, type AgentTurnHost } from '../src/turn'
import { ModelProviderRegistry, type CanonicalModelMessage, type StreamChunk } from '../src/model'
import { CapabilityRegistry } from '../src/capability'
import { InMemoryExecutionPermitStore, type PermitBinding } from '../src/executionPermit'
import { SafetyGate } from '../src/safetyGate'
import { createPermitBoundToolExecutionPort } from '../src/toolExecutionPort'
import { InvocationHistoryWriter, MemoryHistory, rebuildInvocationStates, type HistoryEvent } from '../src/history'
import { ResourceLockRegistry } from '../src/resourceLock'
import { createAgentSdkSafetyPolicy, markAgentSdkSafetyDecisionConfirmed } from '../../../electron/confirmation/agentSdkSafetyPolicy'
import { createAgentSdkProviderRecovery } from '../../../electron/runtime/agentSdkProviderRecovery'
import { restoreSessionContext, selectContextCommit } from '../src/sessionContext'
import { TransactionCommitUnknownError } from '../../../electron/database/transaction'

const route = { routeId: 'test', protocol: 'anthropic-messages', dialect: 'test-v1', adapterVersion: '1', modelId: 'test-model' }
const toolBinding = { requestId: 'req', turnId: 'turn', invocationId: 'inv', toolCallId: 'tc1', capabilityId: 'lookup', inputSnapshotHash: 'input-hash', planDigest: 'plan', factsDigest: 'facts', authorizationVersion: 'auth-v1', phase: 'initial-compat' as const }

async function* stream(...chunks: StreamChunk[]) { yield* chunks }

function toolExecutionPort(permits: InMemoryExecutionPermitStore, execute: (call: { invocationId: string; toolCallId: string; toolName: string }, signal: AbortSignal) => Promise<{ output: unknown; replayContent?: unknown; isError?: boolean }>) {
  return createPermitBoundToolExecutionPort({
    permits,    allowedPhase: 'recheck',
    resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
    execute
  })
}

describe('runAgentTurn lifecycle hooks', () => {
  it('invokes postStep after the final response and settles postTurn after terminal history', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    registry.register(route, { providerId: 'lifecycle-final-step', stream: () => stream(
      { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-final-step', [])
    const permits = new InMemoryExecutionPermitStore()
    const calls: string[] = []
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-final-step', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      lifecycleHooks: {
        postStep: async (step) => { calls.push(`step:${step.stepKey}:${step.historyVersion}:${step.hasNextStep}`) },
        postTurn: async (terminal) => {
          calls.push(`turn:${terminal.status}:${terminal.historyVersion}`)
          expect((await history.read('lifecycle-final-step')).events.at(-1)?.kind).toBe('invocation-completed')
        }
      }, lifecycleLimits: { callbackTimeoutMs: 1000, maxPauseMs: 2000 }
    })
    expect(result.text).toBe('done')
    expect(calls).toHaveLength(2)
    expect(calls[0]).toMatch(/^step:.*:false$/)
    expect(calls[1]).toMatch(/^turn:completed:/)
  })

  it('invokes postStep only after an entire multi-tool result group is committed', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    let modelCalls = 0
    registry.register(route, { providerId: 'lifecycle-tool-group', stream: async function* (): AsyncGenerator<StreamChunk> {
      modelCalls += 1
      if (modelCalls === 1) {
        yield { type: 'tool-call', toolCallId: 'a', toolName: 'lookup', input: {} }
        yield { type: 'tool-call', toolCallId: 'b', toolName: 'lookup', input: {} }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: 'done' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      }
    } })
    const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-tool-group', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const stepEvents: number[] = []
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-tool-group', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 2,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async (call, stage) => ({ requestId: 'req', turnId: 'turn', invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, inputSnapshotHash: 'input-hash', planDigest: 'plan', factsDigest: 'facts', authorizationVersion: 'auth-v1', phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async (_call) => ({ output: 'value' })),
      lifecycleHooks: { postStep: async (step) => { stepEvents.push(step.modelTurn); const events = (await history.read('lifecycle-tool-group')).events; expect(events.filter((event) => event.kind === 'tool-call-finished')).toHaveLength(2); expect(step.historyVersion).toBe(events.length) } },
      lifecycleLimits: { callbackTimeoutMs: 1000, maxPauseMs: 2000 }
    })
    expect(result.modelTurns).toBe(2)
    expect(stepEvents).toEqual([1, 2])
  })

  it('waits for a PauseRequest before completing the turn', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    registry.register(route, { providerId: 'lifecycle-pause', stream: () => stream(
      { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-pause', [])
    const permits = new InMemoryExecutionPermitStore()
    let settleWait!: () => void
    let waitSignal: AbortSignal | undefined
    const execution = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-pause', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      lifecycleHooks: { postStep: () => ({ timeoutMs: 1000, onTimeout: 'fail', wait: (signal) => { waitSignal = signal; return new Promise<void>((resolve) => { settleWait = resolve }) } }) },
      lifecycleLimits: { callbackTimeoutMs: 1000, maxPauseMs: 2000 }
    })
    await vi.waitFor(() => expect(settleWait).toBeTypeOf('function'))
    expect(waitSignal?.aborted).toBe(false)
    settleWait()
    await expect(execution).resolves.toMatchObject({ text: 'done' })
    expect(waitSignal?.aborted).toBe(false)
  })

  it('ignores a late pause completion after timeout has already settled', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-pause-race', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-pause-race', [])
      const permits = new InMemoryExecutionPermitStore()
      let settleWait!: () => void
      let pauseSignal: AbortSignal | undefined
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-pause-race', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks: { postStep: () => ({ timeoutMs: 20, onTimeout: 'fail', wait: (signal) => { pauseSignal = signal; return new Promise<void>((resolve) => { settleWait = resolve }) } }) },
        lifecycleLimits: { callbackTimeoutMs: 100, maxPauseMs: 50 }
      })
      const settled = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await vi.waitFor(() => expect(settleWait).toBeTypeOf('function'))
      await vi.advanceTimersByTimeAsync(20)
      await expect(settled).resolves.toMatchObject({ error: { code: 'LIFECYCLE_PAUSE_TIMEOUT' } })
      expect(pauseSignal?.aborted).toBe(true)
      settleWait()
      await Promise.resolve()
      expect((await history.read('lifecycle-pause-race')).events.at(-1)?.kind).toBe('invocation-failed')
    } finally { vi.useRealTimers() }
  })

  it('ignores a late postStep rejection after callback timeout without an unhandled rejection', async () => {
    vi.useFakeTimers()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-callback-late', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-callback-late', [])
      const permits = new InMemoryExecutionPermitStore()
      let rejectCallback!: (error: Error) => void
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-callback-late', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks: { postStep: () => new Promise<void>((_resolve, reject) => { rejectCallback = reject }) },
        lifecycleLimits: { callbackTimeoutMs: 20, maxPauseMs: 50 }
      })
      const settled = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await vi.waitFor(() => expect(rejectCallback).toBeTypeOf('function'))
      await vi.advanceTimersByTimeAsync(20)
      await expect(settled).resolves.toMatchObject({ error: { code: 'LIFECYCLE_CALLBACK_TIMEOUT' } })
      rejectCallback(new Error('late callback rejection'))
      await vi.runAllTicks()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      vi.useRealTimers()
    }
  })

  it('propagates lifecycle callback throws and pause rejection through the turn failure protocol', async () => {
    const run = async (invocationId: string, lifecycleHooks: NonNullable<Parameters<typeof runAgentTurn>[0]['lifecycleHooks']>) => {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: invocationId, stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define(invocationId, [])
      const permits = new InMemoryExecutionPermitStore()
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId, history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks, lifecycleLimits: { callbackTimeoutMs: 1000, maxPauseMs: 2000 }
      })
      const outcome = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await expect(outcome).resolves.toMatchObject({ error: { message: invocationId === 'lifecycle-callback-throw' ? 'callback threw' : 'pause rejected' } })
      expect((await history.read(invocationId)).events.at(-1)?.kind).toBe('invocation-failed')
    }
    await run('lifecycle-callback-throw', { postStep: () => { throw new Error('callback threw') } })
    await run('lifecycle-pause-reject', { postStep: () => ({ timeoutMs: 1000, onTimeout: 'continue', wait: async () => { throw new Error('pause rejected') } }) })
  })

  it('limits one pause and applies the declared continue outcome', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-pause-timeout', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-pause-timeout', [])
      const permits = new InMemoryExecutionPermitStore()
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-pause-timeout', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks: { postStep: () => ({ timeoutMs: 25, onTimeout: 'continue', wait: () => new Promise<void>(() => {}) }) },
        lifecycleLimits: { callbackTimeoutMs: 100, maxPauseMs: 50 }
      })
      await vi.advanceTimersByTimeAsync(30)
      await expect(execution).resolves.toMatchObject({ text: 'done' })
    } finally { vi.useRealTimers() }
  })

  it('fails the turn when a postStep callback exceeds its bounded callback time', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-callback-timeout', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-callback-timeout', [])
      const permits = new InMemoryExecutionPermitStore()
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-callback-timeout', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks: { postStep: () => new Promise<void>(() => {}) }, lifecycleLimits: { callbackTimeoutMs: 25, maxPauseMs: 50 }
      })
      const settled = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await vi.advanceTimersByTimeAsync(30)
      await expect(settled).resolves.toMatchObject({ error: { code: 'LIFECYCLE_CALLBACK_TIMEOUT' } })
      expect((await history.read('lifecycle-callback-timeout')).events.at(-1)?.kind).toBe('invocation-failed')
    } finally { vi.useRealTimers() }
  })

  it('cancels a pause through the user signal and does not treat it as its timeout action', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    registry.register(route, { providerId: 'lifecycle-pause-cancel', stream: () => stream(
      { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-pause-cancel', [])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    let waitSignal: AbortSignal | undefined
    const execution = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-pause-cancel', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, signal: controller.signal }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      lifecycleHooks: { postStep: () => ({ timeoutMs: 1000, onTimeout: 'continue', wait: (signal) => { waitSignal = signal; return new Promise<void>(() => {}) } }) },
      lifecycleLimits: { callbackTimeoutMs: 1000, maxPauseMs: 2000 }
    })
    await vi.waitFor(() => expect(waitSignal).toBeDefined())
    controller.abort('user cancel')
    const outcome = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
    await expect(outcome).resolves.toMatchObject({ error: { code: 'TURN_CANCELLED' } })
    expect(waitSignal?.aborted).toBe(true)
    expect((await history.read('lifecycle-pause-cancel')).events.at(-1)?.kind).toBe('invocation-interrupted')
  })

  it('fails a pause when its declared timeout action is fail', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-pause-fail', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-pause-fail', [])
      const permits = new InMemoryExecutionPermitStore()
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-pause-fail', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        lifecycleHooks: { postStep: () => ({ timeoutMs: 25, onTimeout: 'fail', wait: () => new Promise<void>(() => {}) }) },
        lifecycleLimits: { callbackTimeoutMs: 100, maxPauseMs: 50 }
      })
      const settled = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await vi.advanceTimersByTimeAsync(30)
      await expect(settled).resolves.toMatchObject({ error: { code: 'LIFECYCLE_PAUSE_TIMEOUT' } })
      expect((await history.read('lifecycle-pause-fail')).events.at(-1)?.kind).toBe('invocation-failed')
    } finally { vi.useRealTimers() }
  })

  it('keeps an already committed success when postTurn notification times out', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ModelProviderRegistry()
      const history = new MemoryHistory()
      registry.register(route, { providerId: 'lifecycle-post-turn-timeout', stream: () => stream(
        { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
      ) })
      const capabilities = new CapabilityRegistry(); capabilities.define('lifecycle-post-turn-timeout', [])
      const permits = new InMemoryExecutionPermitStore()
      const observed: unknown[] = []
      const execution = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'lifecycle-post-turn-timeout', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
        observer: { onObservationError: (error, stage) => { observed.push({ error, stage }) } },
        lifecycleHooks: { postTurn: () => new Promise<void>(() => {}) }, lifecycleLimits: { callbackTimeoutMs: 25, maxPauseMs: 50 }
      })
      const settled = execution.then((value) => ({ value }), (error: unknown) => ({ error }))
      await vi.advanceTimersByTimeAsync(30)
      await expect(settled).resolves.toMatchObject({ value: { text: 'done' } })
      expect(observed).toEqual([expect.objectContaining({ stage: 'history-terminal', error: expect.objectContaining({ code: 'LIFECYCLE_CALLBACK_TIMEOUT' }) })])
      expect((await history.read('lifecycle-post-turn-timeout')).events.at(-1)?.kind).toBe('invocation-completed')
    } finally { vi.useRealTimers() }
  })
})

describe('runAgentTurn', () => {
  it('rechecks a silent overflow after an intervening transient retry', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    let calls = 0
    registry.register(route, { providerId: 'mixed-recovery-overflow', stream: async function* () {
      calls += 1
      if (calls === 2) throw Object.assign(new Error('busy'), { status: 503 })
      yield { type: 'usage', inputTokens: 101, outputTokens: 0 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('mixed-recovery-overflow', [])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'mixed-recovery-overflow', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      recoverProviderAttempt: createAgentSdkProviderRecovery({ contextWindow: 100, contextWindowTrusted: true, random: () => 0 })
    })).rejects.toMatchObject({ reasonCode: 'SILENT_CONTEXT_OVERFLOW_RETRY_LIMIT' })
    expect(calls).toBe(3)
    expect((await history.read('mixed-recovery-overflow')).events.some((event) => event.kind === 'model-response-committed')).toBe(false)
  })

  it('audits observed usage when the provider stream ends without finish', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    registry.register(route, { providerId: 'missing-finish-usage', stream: async function* () {
      yield { type: 'usage', inputTokens: 10, outputTokens: 3 }
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('missing-finish-usage', [])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'missing-finish-usage', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' }))
    })).rejects.toThrow('stream ended without finish')
    expect((await history.read('missing-finish-usage')).events).toContainEqual(expect.objectContaining({
      kind: 'provider-attempt-result', payload: expect.objectContaining({ outcome: 'failed', usage: { status: 'reported', inputTokens: 10, outputTokens: 3 } })
    }))
  })

  it('audits observed usage when an event follows the provider finish marker', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    registry.register(route, { providerId: 'post-finish-event', stream: async function* () {
      yield { type: 'usage', inputTokens: 10, outputTokens: 3 }
      yield { type: 'finish', reason: 'stop' }
      yield { type: 'text-delta', text: 'invalid trailing event' }
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('post-finish-event', [])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'post-finish-event', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' }))
    })).rejects.toThrow('event received after finish')
    expect((await history.read('post-finish-event')).events).toContainEqual(expect.objectContaining({
      kind: 'provider-attempt-result', payload: expect.objectContaining({ outcome: 'failed', usage: { status: 'reported', inputTokens: 10, outputTokens: 3 } })
    }))
  })

  it('mirrors all thinking blocks from the completed turn into the assistant message', async () => {
    const registry = new ModelProviderRegistry()
    let requestCount = 0
    registry.register(route, { providerId: 'terminal-thinking-mirror', stream: () => {
      requestCount += 1
      return requestCount === 1
        ? stream(
            { type: 'thinking-delta', text: 'first thought' },
            { type: 'tool-call', toolCallId: 'thinking-tool', toolName: 'lookup', input: {} },
            { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
          )
        : stream(
            { type: 'thinking-delta', text: 'second thought' }, { type: 'text-delta', text: 'answer' },
            { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
          )
    } })
    const backing = new MemoryHistory()
    let transcriptCommit: import('../src/history').SessionTranscriptCommitIntent | undefined
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, commit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (commit) transcriptCommit = commit
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const invocationId = 'terminal-thinking-mirror'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId, turnId: invocationId, sessionId: 'thinking-session',
      sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2, assistantMessageId: 'thinking-assistant', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'tool done' })), maxModelTurns: 3
    })

    expect(transcriptCommit?.messageMirror).toMatchObject({
      messageId: 'thinking-assistant', status: 'completed', content: 'answer',
      thinking: { content: 'first thoughtsecond thought', isVisible: true }
    })
    expect(transcriptCommit).toEqual(expect.objectContaining({
      protocol: 2, contextSelection: { contextProtocol: 2, target: 'working' }
    }))
    expect(transcriptCommit).not.toHaveProperty('messages')
    const terminal = (await backing.read(invocationId)).events.at(-1)
    expect(terminal?.payload).toMatchObject({ contextSelection: { contextProtocol: 2, target: 'working' } })
    const snapshot = await backing.read(invocationId)
    const restored = restoreSessionContext({ committedVersion: snapshot.version, events: snapshot.events })
    expect(selectContextCommit(restored, { kind: 'completed' }).messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(selectContextCommit(restored, { kind: 'completed' }).messages.at(-1)).toMatchObject({ role: 'assistant', id: 'thinking-assistant' })
  })

  it('freezes request patches and metadata across provider retry, then refreshes them for the next model turn', async () => {
    const registry = new ModelProviderRegistry()
    const providerRequests: CanonicalModelMessage[][] = []
    let providerCall = 0
    registry.register(route, { providerId: 'request-snapshot-patch', stream: async function* (call) {
      providerCall += 1
      providerRequests.push(structuredClone([...call.request.messages]))
      if (providerCall === 1) throw new Error('temporary provider failure')
      if (providerCall === 2) {
        yield { type: 'tool-call', toolCallId: 'request-patch-tool', toolName: 'lookup', input: {} }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'request-snapshot-patch'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      observer: { prepareModelRequest: ({ modelTurn }) => ({
        requestPatch: { messages: [{ role: 'system', content: `snapshot-${modelTurn}` }, { role: 'user', content: 'go' }] },
        requestMetadata: { snapshot: `snapshot-${modelTurn}` }
      }) },
      recoverProviderAttempt: async ({ error, messages }) => error ? ({ kind: 'retry', reasonCode: 'TEMPORARY_PROVIDER_FAILURE', messages }) : undefined,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) =>
        ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion })
      } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'step complete' })),
      maxModelTurns: 3
    })
    expect(result.modelTurns).toBe(2)
    expect(providerRequests.map((messages) => messages.find((message) => message.role === 'system')?.content)).toEqual([
      'snapshot-1', 'snapshot-1', 'snapshot-2'
    ])
    const requestEvents = (await history.read(invocationId)).events.filter((event) => event.kind === 'model-request-started')
    expect(requestEvents.map((event) => (event.payload as { requestMetadata?: unknown }).requestMetadata)).toEqual([
      { snapshot: 'snapshot-1' }, { snapshot: 'snapshot-1' }, { snapshot: 'snapshot-2' }
    ])
    expect((await history.read(invocationId)).events.find((event) => event.kind === 'tool-call-started')?.payload).toMatchObject({
      sourceRequestId: `${invocationId}:round:1`, modelTurn: 1
    })
  })
  it('passes the originating logical request metadata to initial and final tool preparation', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'request-bound-tool-metadata', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'bound-call', toolName: 'lookup', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'done' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    } })
    const stages: Array<{ kind: string; requestMetadata?: Readonly<Record<string, unknown>> }> = []
    const invocationId = 'request-bound-tool-metadata'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      observer: { prepareModelRequest: ({ modelTurn }) => ({ requestMetadata: { agentsMdSnapshot: { workDir: `/workspace/${modelTurn}` } } }) },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => {
        stages.push({ kind: stage.kind, requestMetadata: stage.requestMetadata })
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
      },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'ok' })), maxModelTurns: 2
    })
    expect(stages).toEqual([
      { kind: 'initial', requestMetadata: { agentsMdSnapshot: { workDir: '/workspace/1' } } },
      { kind: 'recheck', requestMetadata: { agentsMdSnapshot: { workDir: '/workspace/1' } } }
    ])
  })
  it('runs switch_work_dir before the response siblings and returns siblings as not dispatched', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'request-switch-barrier', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'sibling', toolName: 'lookup', input: {} }
        yield { type: 'tool-call' as const, toolCallId: 'switch', toolName: 'switch_work_dir', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'done' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    } })
    const executionOrder: string[] = []
    const invocationId = 'request-switch-barrier'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup', 'switch_work_dir'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async (call) => { executionOrder.push(call.toolName); return { output: 'ok' } }), maxModelTurns: 2
    })
    expect(executionOrder).toEqual(['switch_work_dir'])
    const events = (await history.read(invocationId)).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'sibling', reason: 'WORKDIR_SWITCH_BARRIER' }) }))
    expect(events.findIndex(({ kind, payload }) => kind === 'tool-call-started' && (payload as { toolCallId?: string }).toolCallId === 'switch'))
      .toBeLessThan(events.findIndex(({ kind, payload }) => kind === 'tool-call-not-dispatched' && (payload as { toolCallId?: string }).toolCallId === 'sibling'))
  })
  it('loads the next logical request from the directory selected by switch_work_dir', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    let currentWorkDir = '/workspace/A'
    const requestMetadata: Array<Record<string, unknown>> = []
    registry.register(route, { providerId: 'request-switch-refresh', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'switch-to-b', toolName: 'switch_work_dir', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'done' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    } })
    const invocationId = 'request-switch-refresh'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['switch_work_dir'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'switch to B' }], maxTokens: 32 },
      observer: { prepareModelRequest: () => {
        const metadata = { agentsMdSnapshot: { workDir: currentWorkDir, content: `instructions-${currentWorkDir}` } }
        requestMetadata.push(metadata)
        return { requestMetadata: metadata }
      } },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => { currentWorkDir = '/workspace/B'; return { output: 'switched' } }), maxModelTurns: 2
    })
    expect(requestMetadata.map(({ agentsMdSnapshot }) => (agentsMdSnapshot as { workDir: string }).workDir)).toEqual(['/workspace/A', '/workspace/B'])
    const historyMetadata = (await history.read(invocationId)).events.filter(({ kind }) => kind === 'model-request-started').map(({ payload }) => (payload as { requestMetadata?: unknown }).requestMetadata)
    expect(historyMetadata).toEqual(requestMetadata)
  })
  it('does not execute a request-bound tool when the work directory changes while waiting for its resource lock', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'request-binding-resource-lock', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'stale-after-lock', toolName: 'lookup', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'done' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    } })
    let currentWorkDir = '/workspace/A'
    let markLockEntered!: () => void
    let releaseLock!: () => void
    const lockEntered = new Promise<void>((resolve) => { markLockEntered = resolve })
    const lockBarrier = new Promise<void>((resolve) => { releaseLock = resolve })
    const invocationId = 'request-binding-resource-lock'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'must not execute' }))
    const execution = runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      observer: { prepareModelRequest: () => ({ requestMetadata: { agentsMdSnapshot: { workDir: '/workspace/A' } } }) },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => {
        if (stage.kind === 'recheck' && stage.requestMetadata?.agentsMdSnapshot &&
          (stage.requestMetadata.agentsMdSnapshot as { workDir?: string }).workDir !== currentWorkDir) {
          throw new ToolDeniedError('WORKDIR_BINDING_CHANGED', 'work directory changed')
        }
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
      },
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      resourceLocks: { acquire: async () => { markLockEntered(); await lockBarrier; return { release: vi.fn() } } }
    })
    await lockEntered
    currentWorkDir = '/workspace/B'
    releaseLock()
    await expect(execution).rejects.toMatchObject({ reasonCode: 'WORKDIR_BINDING_CHANGED' })
    expect(execute).not.toHaveBeenCalled()
    expect((await history.read(invocationId)).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'stale-after-lock', reason: 'WORKDIR_BINDING_CHANGED' }) }))
  })
  it('cancels an approved operation when its source work directory changes during approval wait', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'request-binding-approval', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'stale-after-approval', toolName: 'lookup', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'done' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    } })
    let currentWorkDir = '/workspace/A'
    let approve!: (result: { kind: 'approved'; receipt: string }) => void
    let requestApproval!: () => void
    const approvalRequested = new Promise<void>((resolve) => { requestApproval = resolve })
    const invocationId = 'request-binding-approval'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'must not execute' }))
    const execution = runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      observer: { prepareModelRequest: () => ({ requestMetadata: { agentsMdSnapshot: { workDir: '/workspace/A' } } }) },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'ask' as const, confirmationId: 'approval', answerer: 'user', reasonCode: 'CONFIRM_REQUIRED' }) } }),
      confirmation: async () => { requestApproval(); return new Promise((resolve) => { approve = resolve }) },
      prepareTool: async (call, stage) => {
        if (stage.kind === 'recheck' && stage.requestMetadata?.agentsMdSnapshot &&
          (stage.requestMetadata.agentsMdSnapshot as { workDir?: string }).workDir !== currentWorkDir) {
          throw new ToolDeniedError('WORKDIR_BINDING_CHANGED', 'work directory changed')
        }
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
      },
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2
    })
    await approvalRequested
    currentWorkDir = '/workspace/B'
    approve({ kind: 'approved', receipt: 'approval-receipt' })
    await expect(execution).rejects.toMatchObject({ reasonCode: 'WORKDIR_BINDING_CHANGED' })
    expect(execute).not.toHaveBeenCalled()
    expect((await history.read(invocationId)).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'stale-after-approval', reason: 'WORKDIR_BINDING_CHANGED' }) }))
  })
  it('normalizes run_shell justification before hashing, persisting, and dispatching the call', async () => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'shell-justification', stream: () => ++modelCalls === 1
      ? stream(
        { type: 'tool-call', toolCallId: 'shell-1', toolName: 'run_shell', input: { command: 'pwd', justification: '  e\u0301  ' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      )
      : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['run_shell'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const preparedInputs: Record<string, unknown>[] = []
    const executedInputs: Record<string, unknown>[] = []
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history,
      request: { messages: [{ role: 'user', content: 'check current directory' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => {
        preparedInputs.push(call.input)
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }
      },
      toolExecution: toolExecutionPort(permits, async (call) => { executedInputs.push((call as typeof call & { input: Record<string, unknown> }).input); return { output: 'ok' } }),
      maxModelTurns: 2
    })
    const expected = { command: 'pwd', justification: 'é' }
    expect(preparedInputs[0]).toEqual(expected)
    expect(executedInputs[0]).toEqual(expected)
    expect((await history.read('inv')).events).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'model-response-committed', payload: expect.objectContaining({
        message: expect.objectContaining({ toolCalls: [expect.objectContaining({ id: 'shell-1', input: expected })] })
      }) })
    ]))
  })

  it('rechecks authorization after asynchronous model request projection', async () => {
    const registry = new ModelProviderRegistry()
    const provider = vi.fn(async function* () {
      yield { type: 'text-delta' as const, text: 'must not dispatch' }
      yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'stop' as const }
    })
    registry.register(route, { providerId: 'projection-revocation', stream: provider })
    let revoked = false
    const capabilities = new CapabilityRegistry()
    capabilities.define('projection-revocation', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'projection-revocation',
      request: { messages: [{ role: 'user', content: 'query' }], maxTokens: 32 },
      beforeModelRequest: () => { if (revoked) throw new AgentTurnLifecycleInvalidatedError('revoked') },
      observer: { onModelRequest: async () => { revoked = true } },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      maxModelTurns: 3
    })).rejects.toBeInstanceOf(AgentTurnLifecycleInvalidatedError)
    expect(provider).not.toHaveBeenCalled()
  })

  it('rechecks authorization after retry request projection before retry dispatch', async () => {
    const registry = new ModelProviderRegistry()
    const provider = vi.fn(async function* () {
      yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'stop' as const }
    })
    registry.register(route, { providerId: 'retry-projection-revocation', stream: provider })
    const capabilities = new CapabilityRegistry()
    capabilities.define('retry-projection-revocation', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    let revoked = false
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'retry-projection-revocation',
      request: { messages: [{ role: 'user', content: 'query' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      beforeModelRequest: () => { if (revoked) throw new AgentTurnLifecycleInvalidatedError('revoked') },
      observer: { onModelRequest: async ({ attempt }) => { if (attempt === 2) revoked = true } },
      recoverProviderAttempt: async ({ messages }) => ({ kind: 'retry', reasonCode: 'CONTEXT_OVERFLOW', messages }),
      maxModelTurns: 3
    })).rejects.toBeInstanceOf(AgentTurnLifecycleInvalidatedError)
    expect(provider).toHaveBeenCalledOnce()
  })

  it('retains a same-resource lock until a cancelled executor actually settles', async () => {
    const registry = new ModelProviderRegistry()
    const provider = vi.fn(async function* () {
      yield { type: 'tool-call' as const, toolCallId: 'locked-tool', toolName: 'lookup', input: {} }
      yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'tool-calls' as const }
    })
    registry.register(route, { providerId: 'resource-lock-cancel', stream: provider })
    const capabilities = new CapabilityRegistry()
    capabilities.define('resource-lock-cancel', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const locks = new ResourceLockRegistry()
    const controller = new AbortController()
    let entered!: () => void
    let finish!: () => void
    const executorEntered = new Promise<void>((resolve) => { entered = resolve })
    const execution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async () => {
        entered()
        await new Promise<void>((resolve) => { finish = resolve })
        return { output: 'late completion' }
      }
    })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'resource-lock-cancel',
      request: { messages: [{ role: 'user', content: 'query' }], maxTokens: 32, signal: controller.signal },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: execution, resourceLocks: locks, toolResourceKeys: () => ['workspace:/probe'], maxModelTurns: 3
    })
    await executorEntered
    controller.abort()
    await expect(turn).rejects.toBeDefined()
    let secondAcquired = false
    const secondLease = locks.acquire(['workspace:/probe']).then((lease) => { secondAcquired = true; return lease })
    await Promise.resolve()
    expect(secondAcquired).toBe(false)
    finish()
    const lease = await secondLease
    expect(secondAcquired).toBe(true)
    lease.release()
  })

  it('stops before the next model request when host lifecycle changes after a settled tool result', async () => {
    const registry = new ModelProviderRegistry()
    const provider = vi.fn(async function* () {
      yield { type: 'tool-call' as const, toolCallId: 'lifecycle-tool', toolName: 'lookup', input: {} }
      yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'tool-calls' as const }
    })
    registry.register(route, { providerId: 'lifecycle-boundary', stream: provider })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('lifecycle-boundary', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    let checks = 0
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-boundary', history,
      request: { messages: [{ role: 'user', content: 'query' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: { success: true, data: 'ok' } })),
      beforeModelRequest: () => { checks += 1; if (checks === 2) throw new AgentTurnLifecycleInvalidatedError('authorization-changed') },
      maxModelTurns: 3, maxConcurrentTools: 1
    })).rejects.toBeInstanceOf(AgentTurnLifecycleInvalidatedError)
    expect(provider).toHaveBeenCalledOnce()
    expect((await history.read('lifecycle-boundary')).events).toContainEqual(expect.objectContaining({
      kind: 'invocation-interrupted', payload: expect.objectContaining({ reason: 'authorization-changed' })
    }))
  })

  it.each([
    ['executor throw races with revocation', 'revoked-throw'],
    ['executor ignores revocation and returns normally', 'revoked-return'],
    ['lease-only authorization change races with an executor error', 'authorization-change'],
    ['Invocation timeout races with a tool timeout', 'timeout']
  ] as const)('%s never starts another model request', async (_label, scenario) => {
    const registry = new ModelProviderRegistry()
    const provider = vi.fn(async function* (call) {
      if (provider.mock.calls.length === 1) {
        yield { type: 'tool-call' as const, toolCallId: 'race-tool', toolName: 'lookup', input: {} }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      } else {
        yield { type: 'text-delta' as const, text: 'must not be requested' }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      }
    })
    registry.register(route, { providerId: `lifecycle-${scenario}`, stream: provider })
    const invocationId = `lifecycle-${scenario}`
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const transcriptIntents: import('../src/history').SessionTranscriptCommitIntent[] = []
    const backingHistory = new MemoryHistory()
    const history = {
      appendBatch: vi.fn(async (events: readonly HistoryEvent[], expectedVersion: number, intent?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (intent) transcriptIntents.push(intent)
        return backingHistory.appendBatch(events, expectedVersion)
      }),
      read: (targetInvocationId: string) => backingHistory.read(targetInvocationId)
    }
    const appendHistory = history.appendBatch
    const transcriptLease = { sessionId: `session-${invocationId}`, turnId: invocationId, ownerId: 'lease-owner', generation: 3 }
    const controller = new AbortController()
    let revoke!: () => void
    let authorizationChanged!: () => void
    let authorizationVersion = 'auth-v1'
    const execution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, requestId: toolBinding.requestId, invocationId: call.invocationId,
        toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      currentAuthorizationVersion: () => authorizationVersion,
      subscribeRevocation: (_call, listener) => { revoke = listener; return () => undefined },
      subscribeAuthorizationChange: (_call, listener) => { authorizationChanged = listener; return () => undefined },
      execute: async () => {
        if (scenario === 'revoked-throw') { revoke(); throw new Error('transport failed during revoke') }
        if (scenario === 'revoked-return') { revoke(); return { output: 'late acknowledgement' } }
        if (scenario === 'authorization-change') {
          authorizationVersion = 'auth-v2'
          authorizationChanged()
          throw new Error('transport failed during authorization change')
        }
        controller.abort('agent-turn-timeout')
        throw new Error('tool timed out at Invocation timeout boundary')
      }
    })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId, history, sessionId: `session-${invocationId}`,
      sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2, sessionTranscriptExecutionLease: transcriptLease,
      request: { messages: [{ role: 'user', content: 'query' }], maxTokens: 32, signal: controller.signal },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: execution, maxModelTurns: 3, maxConcurrentTools: 1
    })).rejects.toMatchObject(scenario === 'timeout' ? { code: 'TURN_TIMED_OUT' } : { name: 'AgentTurnLifecycleInvalidatedError' })

    expect(provider).toHaveBeenCalledOnce()
    const events = (await history.read(invocationId)).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({
      toolCallId: 'race-tool', executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered'
    }) }))
    expect(events.at(-1)).toMatchObject({
      kind: 'invocation-interrupted',
      payload: scenario === 'timeout' ? { status: 'interrupted', reason: 'timeout' } : { status: 'interrupted' }
    })
    expect(transcriptIntents).toHaveLength(1)
    expect(transcriptIntents[0]).toMatchObject({ outcome: expect.stringMatching(/^(interrupted|cancelled|timed_out)$/),
      protocol: 2, contextSelection: { contextProtocol: 2, target: 'failure' } })
    expect(transcriptIntents[0]).not.toHaveProperty('messages')
    expect(transcriptIntents[0]?.executionLease).toEqual(transcriptLease)
    expect(events.at(-1)?.kind).not.toBe('invocation-completed')
    expect(appendHistory).toHaveBeenCalled()
  })

  it('adds transient system loop-check messages every 20 completed model turns without persisting them', async () => {
    const registry = new ModelProviderRegistry()
    const requests: CanonicalModelMessage[][] = []
    let modelCall = 0
    registry.register(route, { providerId: 'periodic-loop-check', stream: async function* (call) {
      modelCall += 1
      requests.push(structuredClone([...call.request.messages]))
      if (modelCall <= 40) {
        yield { type: 'tool-call', toolCallId: `loop-check-${modelCall}`, toolName: 'lookup', input: { index: modelCall } }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'periodic-loop-check'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'complete a long task' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) =>
        ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion })
      } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'step complete' })),
      maxModelTurns: 41
    })

    const checkpoint = (count: number) => `循环检查：本次用户请求已调用大模型 ${count} 次。请检查当前执行过程是否陷入重复或无限循环。如果是，请停止继续调用工具，并向用户简要说明已完成的工作和剩余阻碍；如果任务仍在取得实质进展，请继续完成任务。`
    expect(result.modelTurns).toBe(41)
    expect(requests[19]?.some((message) => message.role === 'system')).toBe(false)
    expect(requests[20]).toContainEqual(expect.objectContaining({ role: 'system', content: checkpoint(20) }))
    expect(requests[21]?.some((message) => message.role === 'system')).toBe(false)
    expect(requests[39]?.some((message) => message.role === 'system')).toBe(false)
    expect(requests[40]).toContainEqual(expect.objectContaining({ role: 'system', content: checkpoint(40) }))
    expect(result.messages.some((message) => message.role === 'system' && message.content === checkpoint(20))).toBe(false)
    expect(result.messages.some((message) => message.role === 'system' && message.content === checkpoint(40))).toBe(false)
    const events = (await history.read(invocationId)).events
    const committedMessages = events.filter((event) => event.kind === 'model-response-committed')
      .map((event) => (event.payload as { message: CanonicalModelMessage }).message)
    expect(committedMessages.some((message) => message.role === 'system')).toBe(false)
  })

  it('maintains dispatch and transcript invariants across 1000 deterministic randomized batches', async () => {
    let seed = 0x5eed1234
    const random = () => {
      seed |= 0
      seed = seed + 0x6d2b79f5 | 0
      let value = Math.imul(seed ^ seed >>> 15, 1 | seed)
      value = value + Math.imul(value ^ value >>> 7, 61 | value) ^ value
      return ((value ^ value >>> 14) >>> 0) / 4294967296
    }
    const categories = ['success', 'business', 'deny', 'fatal', 'idle'] as const
    for (let round = 0; round < 1000; round += 1) {
      const count = 1 + Math.floor(random() * 8)
      const outcomes = Array.from({ length: count }, () => categories[Math.floor(random() * categories.length)]!)
      const registry = new ModelProviderRegistry()
      registry.register(route, { providerId: `random-${round}`, stream: (call) => stream(
        ...(call.request.messages.some((message) => message.role === 'tool')
          ? [{ type: 'text-delta' as const, text: 'done' }, { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }, { type: 'finish' as const, reason: 'stop' as const }]
          : [...outcomes.map((_, index) => ({ type: 'tool-call' as const, toolCallId: `tc-${round}-${index}`, toolName: 'lookup', input: { index } })), { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }, { type: 'finish' as const, reason: 'tool-calls' as const }]
        )
      ) })
      const invocationId = `random-${round}`
      const capabilities = new CapabilityRegistry()
      capabilities.define(invocationId, ['lookup'])
      const permits = new InMemoryExecutionPermitStore()
      const history = new MemoryHistory()
      const fatal = false
      const execution = toolExecutionPort(permits, async (call) => {
        const index = Number(call.toolCallId.split('-')[2])
        const outcome = outcomes[index]
        if (outcome === 'fatal') throw new Error('random fatal')
        return { output: outcome === 'business' ? { error: 'business' } : 'ok', isError: outcome === 'business' }
      })
      const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
        const index = Number(binding.toolCallId.split('-')[2])
        return outcomes[index] === 'deny'
          ? { kind: 'deny', reasonCode: 'POLICY_DENY' }
          : { kind: 'allow', authorizationVersion: binding.authorizationVersion }
      } } })
      const ports = {
        registry, routeId: route.routeId, invocationId, history,
        request: { messages: [], maxTokens: 100 }, safetyGate,
        prepareTool: async (call: { invocationId: string; toolCallId: string; toolName: string }, stage: { kind: 'initial' | 'recheck' }) => ({
          ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName,
          phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const
        }),
        toolExecution: execution, maxModelTurns: 3, maxConcurrentTools: 2, toolResourceKeys: () => [], returnDeniedToolsToModel: true
      }
      let result: Awaited<ReturnType<typeof runAgentTurn>> | undefined
      let failure: unknown
      try { result = await runAgentTurn(ports) } catch (error) { failure = error }
      if (Boolean(failure) !== fatal) throw new Error(`random batch ${round} outcomes=${outcomes.join(',')} failed=${String(failure)}`)
      const snapshot = await history.read(invocationId)
      const toolCalls = snapshot.events.find(({ kind }) => kind === 'model-response-committed')?.payload as { message?: { toolCalls?: Array<{ id: string }> } } | undefined
      const proposedIds = toolCalls?.message?.toolCalls?.map(({ id }) => id) ?? []
      const results = snapshot.events.filter(({ kind }) => kind === 'tool-call-finished' || kind === 'tool-call-not-dispatched')
      const messages = result?.messages ?? []
      expect(messages.every((message) => message !== undefined && typeof message.role === 'string')).toBe(true)
      for (const id of proposedIds) {
        const messageCount = messages.filter((message) => message.role === 'tool' && message.toolCallId === id).length
        const eventCount = results.filter(({ payload }) => (payload as { toolCallId?: string }).toolCallId === id).length
        const started = snapshot.events.some((event) => event.kind === 'tool-call-started' && (event.payload as { toolCallId?: string }).toolCallId === id)
        const uncertain = snapshot.events.some((event) => event.kind === 'invocation-interrupted' && (event.payload as { reason?: string }).reason === 'unknown-after-dispatch')
        if (messageCount + eventCount === 0 && !(started && uncertain)) throw new Error(`random batch ${round} missing outcome for ${id}; outcomes=${outcomes.join(',')} failure=${String(failure)}`)
        expect(messageCount).toBeLessThanOrEqual(1)
        const notDispatchedCount = results.filter((event) => event.kind === 'tool-call-not-dispatched' && (event.payload as { toolCallId?: string }).toolCallId === id).length
        expect(notDispatchedCount).toBeLessThanOrEqual(1)
        if (messageCount === 0 && eventCount === 0 && !started) expect(notDispatchedCount).toBe(1)
      }
      const notDispatchedIds = results.filter(({ kind }) => kind === 'tool-call-not-dispatched').map(({ payload }) => (payload as { toolCallId: string }).toolCallId)
      for (const id of notDispatchedIds) expect(outcomes[Number(id.split('-')[2])]).toBeOneOf(['deny', 'fatal', 'idle', 'business', 'success'])
      if (!fatal) expect(proposedIds.every((id) => outcomes[Number(id.split('-')[2])] === 'deny' || results.some(({ kind, payload }) => (kind === 'tool-call-finished' || kind === 'tool-call-not-dispatched') && (payload as { toolCallId?: string }).toolCallId === id))).toBe(true)
    }
  }, 30000)
  it('派发前准入拒绝写入 not-dispatched 并回灌模型，且不触碰 executor', async () => {
    const registry = new ModelProviderRegistry()
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'dispatch-admission', stream: async function* (call) {
      requests.push(structuredClone(call.request.messages))
      if (requests.length === 1) {
        yield { type: 'tool-call', toolCallId: 'retry-write-1', toolName: 'edit_file', input: { path: '/tmp/a.md' } }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: '已停止重试并说明原因' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      }
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('dispatch-admission', ['edit_file'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not execute' }))
    const evaluate = vi.fn(async () => ({ kind: 'allow' as const, authorizationVersion: 'v1' }))
    const prepareTool = vi.fn(async (call: { invocationId: string; toolCallId: string; toolName: string }, stage: { kind: 'initial' | 'recheck' }) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }))
    const acquire = vi.fn(async () => ({ release: vi.fn() }))
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'dispatch-admission',
      request: { messages: [{ role: 'user', content: 'edit safely' }], maxTokens: 20 }, history,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate } }),
      prepareTool, resourceLocks: { acquire },
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      beforeToolDispatch: () => ({ kind: 'reject', reasonCode: 'REPEATED_SEMANTIC_CALL', message: 'same edit already failed' })
    })

    expect(result.text).toBe('已停止重试并说明原因')
    expect(execute).not.toHaveBeenCalled()
    expect(prepareTool).not.toHaveBeenCalled()
    expect(evaluate).not.toHaveBeenCalled()
    expect(acquire).not.toHaveBeenCalled()
    expect(permits.consumeAndLease('never-issued', toolBinding)).toEqual({ ok: false, reason: 'UNKNOWN' })
    expect(requests[1]).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'retry-write-1', content: 'same edit already failed', isError: true }))
    expect((await history.read('dispatch-admission')).events).toContainEqual(expect.objectContaining({
      kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'retry-write-1', reason: 'REPEATED_SEMANTIC_CALL', replayContent: 'same edit already failed' })
    }))
    expect((await history.read('dispatch-admission')).events.some((event) => event.kind === 'tool-call-started')).toBe(false)
  })

  it('30 个同响应不同目标的普通执行失败全部提交并按提案顺序回灌', async () => {
    const registry = new ModelProviderRegistry()
    const nextRequests: CanonicalModelMessage[][] = []
    registry.register(route, { providerId: 'thirty-failures', stream: async function* (call) {
      if (call.request.messages.some((message) => message.role === 'tool')) {
        nextRequests.push(structuredClone(call.request.messages) as CanonicalModelMessage[])
        yield { type: 'text-delta', text: '这些文件需要先读取。' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
        return
      }
      for (let index = 0; index < 30; index += 1) yield { type: 'tool-call', toolCallId: `edit-${index}`, toolName: 'edit_file', input: { path: `/docs/${index}.md` } }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'tool-calls' }
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('thirty-failures', ['edit_file'])
    const permits = new InMemoryExecutionPermitStore()
    const executed: string[] = []
    const binding = { ...toolBinding, invocationId: 'thirty-failures', capabilityId: 'edit_file' }
    const execution = toolExecutionPort(permits, async (call) => {
      executed.push(call.toolCallId)
      return { output: { error: '文件尚未在本会话中通过 read_file 读取' }, replayContent: 'READ_REQUIRED', isError: true }
    })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'thirty-failures', history,
      request: { messages: [{ role: 'user', content: 'edit 30 files' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (current) => ({ kind: 'allow' as const, authorizationVersion: current.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...binding, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 6
    })
    expect(result.text).toBe('这些文件需要先读取。')
    expect(executed).toHaveLength(30)
    expect(nextRequests[0]?.filter((message) => message.role === 'tool').map((message) => message.toolCallId)).toEqual(Array.from({ length: 30 }, (_, index) => `edit-${index}`))
    expect((await history.read('thirty-failures')).events.filter((event) => event.kind === 'tool-call-finished')).toHaveLength(30)
    expect((await history.read('thirty-failures')).events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('跨响应重复保护在 executor 前拦截，拒绝结果回灌后仍允许模型总结', async () => {
    const registry = new ModelProviderRegistry()
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'semantic-retry-guard', stream: async function* (call) {
      const round = requests.length + 1
      requests.push(structuredClone(call.request.messages))
      if (round <= 5) {
        yield { type: 'tool-call', toolCallId: `same-${round}`, toolName: 'edit_file', input: { path: '/docs/a.md' } }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: '连续失败后已停止重复操作。' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      }
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('semantic-retry-guard', ['edit_file'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: { error: 'read required' }, replayContent: 'READ_REQUIRED', isError: true }))
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (current) => ({ kind: 'allow' as const, authorizationVersion: current.authorizationVersion }) } })
    const failures = new Map<string, number>()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'semantic-retry-guard', history,
      request: { messages: [{ role: 'user', content: 'edit the file' }], maxTokens: 20 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 6,
      afterToolResult: (call, toolResult, source) => {
        if (toolResult.isError) failures.set(call.toolCallId, source?.modelTurn ?? 0)
      },
      beforeToolDispatch: (call) => failures.size >= 3
        ? { kind: 'reject', reasonCode: 'REPEATED_SEMANTIC_CALL', message: 'Do not retry; explain the blocker.' }
        : { kind: 'dispatch' }
    })
    expect(result.text).toBe('连续失败后已停止重复操作。')
    expect(execute).toHaveBeenCalledTimes(3)
    expect(requests[4]).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'same-4', content: 'Do not retry; explain the blocker.', isError: true }))
    expect((await history.read('semantic-retry-guard')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ reason: 'REPEATED_SEMANTIC_CALL' }) }))
  })

  it('同一响应中完全相同的并行调用不会因完成顺序触发派发拦截', async () => {
    const registry = new ModelProviderRegistry()
    let requestCount = 0
    registry.register(route, { providerId: 'same-batch-calls', stream: async function* () {
      requestCount += 1
      if (requestCount === 1) {
        for (const toolCallId of ['same-a', 'same-b', 'same-c']) yield { type: 'tool-call', toolCallId, toolName: 'edit_file', input: { path: '/docs/a.md' } }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: '完成' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      }
    } })
    const permits = new InMemoryExecutionPermitStore()
    const capabilities = new CapabilityRegistry()
    capabilities.define('same-batch-calls', ['edit_file'])
    const execute = vi.fn(async (call: { toolCallId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, call.toolCallId === 'same-a' ? 15 : 1))
      return { output: { error: 'same error' }, isError: true }
    })
    const admission = vi.fn(() => ({ kind: 'dispatch' as const }))
    const history = new MemoryHistory()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'same-batch-calls', history,
      request: { messages: [{ role: 'user', content: 'edit once' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (current) => ({ kind: 'allow' as const, authorizationVersion: current.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2, maxConcurrentTools: 3, beforeToolDispatch: admission
    })
    expect(execute).toHaveBeenCalledTimes(3)
    expect(admission).toHaveBeenCalledTimes(3)
    expect((await history.read('same-batch-calls')).events.filter((event) => event.kind === 'tool-call-finished')).toHaveLength(3)
  })

  it('普通失败已提交后 afterToolResult 观察异常只记诊断，失败结果仍回灌并完成 Turn', async () => {
    const registry = new ModelProviderRegistry()
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'after-observation-failure', stream: async function* (call) {
      requests.push(structuredClone(call.request.messages))
      if (requests.length === 1) {
        yield { type: 'tool-call', toolCallId: 'failing-read', toolName: 'read_file', input: { path: '/docs/a.md' } }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text-delta', text: '无法读取，已向用户说明。' }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'stop' }
      }
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('after-observation-failure', ['read_file'])
    const permits = new InMemoryExecutionPermitStore()
    const observationError = vi.fn()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'after-observation-failure', history,
      request: { messages: [{ role: 'user', content: 'read it' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (current) => ({ kind: 'allow' as const, authorizationVersion: current.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: { errorCode: 'NOT_FOUND' }, replayContent: 'file not found', isError: true })),
      maxModelTurns: 2, afterToolResult: async () => { throw new Error('strategy observer failed') },
      observer: { onObservationError: observationError }
    })
    expect(result.text).toBe('无法读取，已向用户说明。')
    expect(requests[1]).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'failing-read', content: 'file not found', isError: true }))
    expect(observationError).toHaveBeenCalledWith(expect.objectContaining({ message: 'strategy observer failed' }), 'tool-finished')
    expect((await history.read('after-observation-failure')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({ toolCallId: 'failing-read', isError: true, replayContent: 'file not found' }) }))
    const committedResult = (await history.read('after-observation-failure')).events.find((event) => event.kind === 'tool-call-finished')?.payload as { replayContent?: unknown; isError?: boolean }
    const providerResult = requests[1]?.find((message) => message.role === 'tool')
    expect(providerResult).toMatchObject({ content: committedResult.replayContent, isError: committedResult.isError })
    expect((await history.read('after-observation-failure')).events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('在 tool-call-started 的异步 History 提交期间取消时不进入 executor', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'async-start-cancel', stream: () => stream(
      { type: 'tool-call', toolCallId: 'async-start-cancel-tool', toolName: 'lookup', input: { query: 'safe' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const backingHistory = new MemoryHistory()
    let releaseStartAppend!: () => void
    let reportStartAppend!: () => void
    const startAppend = new Promise<void>((resolve) => { reportStartAppend = resolve })
    const release = new Promise<void>((resolve) => { releaseStartAppend = resolve })
    const history = {
      read: (invocationId: string) => backingHistory.read(invocationId),
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number) => {
        if (events.some((event) => event.kind === 'tool-call-started')) {
          reportStartAppend()
          await release
        }
        return backingHistory.appendBatch(events, expectedVersion)
      }
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('async-start-cancel', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const controller = new AbortController()
    const execute = vi.fn(async () => ({ output: 'must not execute' }))
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } })
    const execution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, requestId: 'async-start-cancel', turnId: 'async-start-cancel-turn', invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' as const }),
      execute
    })
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'async-start-cancel', turnId: 'async-start-cancel-turn',
      request: { messages: [{ role: 'user', content: 'lookup safely' }], maxTokens: 20, signal: controller.signal }, history,
      safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, requestId: 'async-start-cancel', turnId: 'async-start-cancel-turn', invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: execution, maxModelTurns: 2
    })

    await startAppend
    controller.abort('cancel during History start commit')
    releaseStartAppend()
    await expect(running).rejects.toMatchObject({ code: 'TURN_CANCELLED' })

    expect(execute).not.toHaveBeenCalled()
    expect(permits.executorEntries).toBe(0)
    const events = (await backingHistory.read('async-start-cancel')).events
    expect(events.some((event) => event.kind === 'tool-call-started' && (event.payload as { toolCallId?: string }).toolCallId === 'async-start-cancel-tool')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'async-start-cancel-tool', reason: 'REQUEST_CANCELLED' }) }))
    expect(events.some((event) => event.kind === 'tool-call-finished' && (event.payload as { toolCallId?: string }).toolCallId === 'async-start-cancel-tool')).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
  })

  it('persists an explicitly timed out Hosted turn as timed_out rather than cancelled', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake-timeout', stream: async function* (call) {
      await new Promise<void>((resolve) => {
        if (call.request.signal?.aborted) resolve()
        else call.request.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      yield { type: 'usage', inputTokens: 1, outputTokens: 0 } as const
      yield { type: 'finish', reason: 'cancelled' } as const
    } })
    const backing = new MemoryHistory()
    const transcriptCommits: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) transcriptCommits.push(transcriptCommit)
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('hosted-timeout', [])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    const host: AgentTurnHost = { createPorts: async ({ invocationId, turnId, routeId, request, sessionTranscriptBaseVersion, sessionTranscriptFailureMessages }) => ({
      registry, routeId, invocationId, ...(turnId ? { turnId } : {}), request, history,
      ...(sessionTranscriptBaseVersion !== undefined ? { sessionTranscriptBaseVersion } : {}),
      ...(sessionTranscriptFailureMessages ? { sessionTranscriptFailureMessages } : {}),
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'v1' }) } }),
      prepareTool: async () => toolBinding,
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      maxModelTurns: 1
    }) }
    const running = runHostedAgentTurn({
      host, invocationId: 'hosted-timeout', turnId: 'hosted-timeout-turn', sessionId: 'hosted-timeout-session',
      assistantMessageId: 'hosted-timeout-assistant', sessionTranscriptBaseVersion: 0,
      sessionTranscriptFailureMessages: [
        { role: 'user', content: 'timeout this turn' },
        { role: 'assistant', id: 'hosted-timeout-assistant', content: 'timeout partial answer' }
      ], routeId: route.routeId,
      request: { messages: [{ role: 'user', content: 'timeout this turn' }], maxTokens: 10, signal: controller.signal }
    })
    setTimeout(() => controller.abort('agent-turn-timeout'), 0)

    await expect(running).rejects.toMatchObject({ code: 'TURN_TIMED_OUT' })
    expect((await backing.read('hosted-timeout')).events.at(-1)).toMatchObject({
      kind: 'invocation-interrupted', payload: { status: 'interrupted', reason: 'timeout' }
    })
    expect(transcriptCommits).toHaveLength(1)
    expect(transcriptCommits[0]).toMatchObject({ outcome: 'timed_out', messageMirror: {
      messageId: 'hosted-timeout-assistant', status: 'failed', content: 'timeout partial answer'
    } })
  })

  it('returns a rejected confirmation to the model without dispatching the tool', async () => {
    const registry = new ModelProviderRegistry()
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1
        ? stream({ type: 'tool-call', toolCallId: 'rejected-script', toolName: 'run_script', input: { code: 'print(1)' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
        : stream({ type: 'text-delta', text: 'understood' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['run_script'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const execute = vi.fn(async (_call: { invocationId: string; toolCallId: string; toolName: string }) => ({ output: 'must not execute' }))
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
      ? { kind: 'ask', confirmationId: 'approval-script', answerer: 'user', reasonCode: 'script-confirm' }
      : { kind: 'allow', authorizationVersion: binding.authorizationVersion } } })

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [], maxTokens: 20 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      confirmation: async () => ({ kind: 'denied', cause: 'user-denied' }),
      toolExecution: toolExecutionPort(permits, async (call) => execute(call)), maxModelTurns: 2,
      returnDeniedToolsToModel: true
    })

    expect(result.text).toBe('understood')
    expect(result.messages).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'rejected-script', isError: true, content: expect.stringContaining('CONFIRMATION_DENIED') }))
    expect(result.messages.every((message) => message !== undefined && typeof message.role === 'string')).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    const snapshot = await history.read('inv')
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId: 'rejected-script', approved: false, outcome: 'denied', cause: 'user-denied' }) }))
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'rejected-script', reason: 'CONFIRMATION_DENIED', isError: true }) }))
    expect(snapshot.events.at(-1)).toMatchObject({ kind: 'invocation-completed' })
  })

  it('limits active confirmation channels to two while waiting for earlier approvals', async () => {
    const registry = new ModelProviderRegistry()
    const ids = ['read-1', 'read-2', 'read-3']
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1
        ? stream(...ids.map((id) => ({ type: 'tool-call' as const, toolCallId: id, toolName: 'lookup', input: { query: id } })), { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
        : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
      ? { kind: 'ask', confirmationId: binding.toolCallId, answerer: 'user', reasonCode: 'read-confirm' }
      : { kind: 'allow', authorizationVersion: binding.authorizationVersion } } })
    const confirmations = new Map<string, (value: { kind: 'approved'; receipt: string }) => void>()
    const started: string[] = []
    const execute = vi.fn(async (call: { toolCallId: string }) => ({ output: call.toolCallId }))
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      confirmation: ({ call }) => new Promise((resolve) => { started.push(call.toolCallId); confirmations.set(call.toolCallId, resolve) }),
      toolExecution: toolExecutionPort(permits, async (call) => execute(call)),
      maxConcurrentTools: 3, maxModelTurns: 2,
      toolResourceKeys: (call) => [call.toolCallId]
    })
    const waitFor = async (predicate: () => boolean) => {
      for (let attempt = 0; attempt < 100 && !predicate(); attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    }

    await waitFor(() => started.length === 2)
    expect(started).toHaveLength(2)
    confirmations.get('read-1')?.({ kind: 'approved', receipt: 'receipt-1' })
    await waitFor(() => started.length === 3)
    expect(started).toHaveLength(3)
    confirmations.get('read-2')?.({ kind: 'approved', receipt: 'receipt-2' })
    confirmations.get('read-3')?.({ kind: 'approved', receipt: 'receipt-3' })
    await expect(running).resolves.toMatchObject({ text: 'done' })
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('settles active and capacity-queued approvals when the parent turn is cancelled', async () => {
    const registry = new ModelProviderRegistry()
    const ids = ['cancel-read-1', 'cancel-read-2', 'cancel-read-3']
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1
        ? stream(...ids.map((id) => ({ type: 'tool-call' as const, toolCallId: id, toolName: 'lookup', input: { query: id } })), { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
        : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    const history = new MemoryHistory()
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
      ? { kind: 'ask', confirmationId: binding.toolCallId, answerer: 'user', reasonCode: 'read-confirm' }
      : { kind: 'allow', authorizationVersion: binding.authorizationVersion } } })
    const started: string[] = []
    const execute = vi.fn(async (call: { toolCallId: string }) => ({ output: call.toolCallId }))
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [], maxTokens: 100, signal: controller.signal }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      confirmation: ({ call, signal }) => new Promise((resolve) => {
        started.push(call.toolCallId)
        signal?.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
      }),
      toolExecution: toolExecutionPort(permits, async (call) => execute(call)),
      maxConcurrentTools: 3, maxModelTurns: 2, toolResourceKeys: (call) => [call.toolCallId]
    })
    for (let attempt = 0; attempt < 100 && started.length < 2; attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toHaveLength(2)

    controller.abort()
    await expect(running).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(execute).not.toHaveBeenCalled()
    const snapshot = await history.read('inv')
    for (const toolCallId of ids) {
      expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId, reason: 'REQUEST_CANCELLED' }) }))
    }
    for (const toolCallId of started) {
      expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId, approved: false, outcome: 'cancelled' }) }))
    }
    expect(snapshot.events.some(({ kind }) => kind === 'tool-call-started' || kind === 'tool-call-finished')).toBe(false)
    expect(snapshot.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
  })

  it('does not open a confirmation waiter when cancellation lands during approval history persistence', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'approval-persist-cancel', toolName: 'write_file', input: { path: 'a.txt', content: 'x' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    const history = new MemoryHistory()
    const append = history.appendBatch.bind(history)
    let waitingForPersistence!: () => void
    let releasePersistence!: () => void
    const persistenceEntered = new Promise<void>((resolve) => { waitingForPersistence = resolve })
    const persistenceRelease = new Promise<void>((resolve) => { releasePersistence = resolve })
    vi.spyOn(history, 'appendBatch').mockImplementation(async (events, version) => {
      if (events.some(({ kind }) => kind === 'approval-waiting')) {
        waitingForPersistence()
        await persistenceRelease
      }
      return append(events, version)
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
      ? { kind: 'ask', confirmationId: 'approval-persist-cancel', answerer: 'user', reasonCode: 'write-confirm' }
      : { kind: 'allow', authorizationVersion: binding.authorizationVersion } } })
    const confirmation = vi.fn(async () => ({ kind: 'approved' as const, receipt: 'receipt' }))
    const execute = vi.fn(async (_call: unknown) => ({ output: 'must not dispatch' }))
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [], maxTokens: 20, signal: controller.signal }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      confirmation, toolExecution: toolExecutionPort(permits, async (call) => execute(call)), maxModelTurns: 2
    })

    await persistenceEntered
    controller.abort()
    releasePersistence()
    await expect(running).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(confirmation).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    const snapshot = await history.read('inv')
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId: 'approval-persist-cancel', approved: false, outcome: 'cancelled' }) }))
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'approval-persist-cancel', reason: 'REQUEST_CANCELLED' }) }))
    expect(snapshot.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
  })

  it('compacts an over-budget request before provider dispatch and commits the replacement transcript first', async () => {
    const history = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    const providerRequests: import('../src/model').CanonicalModelMessage[][] = []
    registry.register(route, { providerId: 'fake', stream: async function* (input) {
      providerRequests.push([...input.request.messages])
      yield { type: 'text-delta', text: 'answer' }
      yield { type: 'usage', inputTokens: 3, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const permits = new InMemoryExecutionPermitStore()
    const oldMessage = { role: 'user' as const, content: 'old context' }
    const currentMessage = { role: 'user' as const, content: 'current question' }
    const instructionMessage = { role: 'system' as const, content: 'AGENTS_SENTINEL' }
    const planContextReplacement = vi.fn(async (input: import('../src/turn').ContextReplacementPlanInput) => input.phase === 'preflight' ? ({
      messages: [currentMessage], windowId: 'window-reset'
    }) : undefined)
    const contextProjectionCommitter = vi.fn(async () => {
      expect((await history.read('preflight-request')).events.at(-1)?.kind).toBe('transcript-compacted')
    })
    const onContextReplacementSettled = vi.fn()

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'preflight-request', history,
      currentUserMessageId: 'user-current', requiredUserMessage: { id: 'user-current', message: currentMessage },
      request: { messages: [oldMessage, currentMessage], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1,
      observer: { prepareModelRequest: ({ request }) => ({
        requestPatch: { messages: [instructionMessage, ...request.messages] },
        requestMetadata: { agentsMdSnapshot: { status: 'loaded', content: 'AGENTS_SENTINEL' } }
      }), onContextReplacementSettled },
      planContextReplacement, contextProjectionCommitter
    })

    expect(planContextReplacement.mock.calls.map(([call]) => call.phase)).toEqual(['preflight', 'turn-boundary'])
    expect(contextProjectionCommitter).toHaveBeenCalledOnce()
    expect(onContextReplacementSettled).toHaveBeenCalledOnce()
    expect(onContextReplacementSettled).toHaveBeenCalledWith(expect.objectContaining({ phase: 'preflight', status: 'committed' }))
    expect(providerRequests).toEqual([[instructionMessage, currentMessage]])
    const requestStarted = (await history.read('preflight-request')).events.find(({ kind }) => kind === 'model-request-started')!
    expect(requestStarted.payload).toMatchObject({
      requestMetadata: { agentsMdSnapshot: { status: 'loaded', content: 'AGENTS_SENTINEL' } },
      requestSnapshot: {
        messagesCount: 2,
        messagesSha256: createHash('sha256').update(JSON.stringify([instructionMessage, currentMessage]), 'utf8').digest('hex')
      }
    })
    expect((await history.read('preflight-request')).events.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'transcript-compacted', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
    expect((await history.read('preflight-request')).events[1]).toMatchObject({ payload: {
      messages: [currentMessage], requiredUserMessage: { id: 'user-current', message: currentMessage }
    } })
  })

  it('does not execute a projection callback returned by an untrusted context planner', async () => {
    const history = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const plannerProjection = vi.fn()

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'untrusted-context-plan', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), maxModelTurns: 1,
      planContextReplacement: async ({ phase, messages }) => phase === 'turn-boundary' ? ({
        messages, windowId: 'planner-window',
        commitProjection: plannerProjection
      } as never) : undefined
    })

    expect((await history.read('untrusted-context-plan')).events.map(({ kind }) => kind)).toContain('transcript-compacted')
    expect(plannerProjection).not.toHaveBeenCalled()
  })

  it('fails closed when the preflight planner leaves the request over budget', async () => {
    const history = new MemoryHistory()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not dispatch' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const permits = new InMemoryExecutionPermitStore()
    const userMessage = { role: 'user' as const, content: 'question' }

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'preflight-reject', history,
      currentUserMessageId: 'user-current', requiredUserMessage: { id: 'user-current', message: userMessage },
      request: { messages: [userMessage], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1,
      observer: { prepareModelRequest: async () => ({ requestProjection: {
        budget: { totalInputBudget: 10 }, surfaceSnapshot: { surfaceTokens: 11 }, contextUsage: { projectedTokens: 11 }
      } }) },
      planContextReplacement: vi.fn(async () => undefined)
    })).rejects.toMatchObject({ code: 'MODEL_PREFLIGHT_REJECTED', reason: 'OVER_BUDGET' })

    expect(providerStream).not.toHaveBeenCalled()
    expect((await history.read('preflight-reject')).events.map(({ kind }) => kind)).toContain('invocation-failed')
  })

  it('fails closed when the preflight adapter reports that the required user cannot fit', async () => {
    const history = new MemoryHistory()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not dispatch' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const permits = new InMemoryExecutionPermitStore()
    const userMessage = { role: 'user' as const, content: 'question' }

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'preflight-adapter-reject', history,
      currentUserMessageId: 'user-current', requiredUserMessage: { id: 'user-current', message: userMessage },
      request: { messages: [userMessage], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1,
      planContextReplacement: vi.fn(async () => ({ rejected: 'OVER_BUDGET' as const }))
    })).rejects.toMatchObject({ code: 'MODEL_PREFLIGHT_REJECTED', reason: 'OVER_BUDGET' })

    expect(providerStream).not.toHaveBeenCalled()
    expect((await history.read('preflight-adapter-reject')).events.map(({ kind }) => kind)).toContain('invocation-failed')
  })

  it('blocks a tool proposal after the configured tool rounds and records it as not dispatched', async () => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelCalls += 1
      return stream(
        { type: 'tool-call', toolCallId: `tc-limit-${modelCalls}`, toolName: 'lookup', input: { query: 'weather' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      )
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'result' }))

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn-limit',
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 4, maxToolRounds: 2, history
    })).rejects.toMatchObject({ code: 'TOOL_LOOP_MAX_ROUNDS_EXCEEDED', maxToolRounds: 2 })

    expect(modelCalls).toBe(3)
    expect(execute).toHaveBeenCalledTimes(2)
    const events = (await history.read('inv')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-limit-3', reason: 'tool_loop_max_rounds_exceeded' }) }))
    expect(events).not.toContainEqual(expect.objectContaining({ kind: 'tool-call-started', payload: expect.objectContaining({ toolCallId: 'tc-limit-3' }) }))
  })

  it('continues an atomically committed session input with the canonical transcript before provider dispatch', async () => {
    const history = new MemoryHistory()
    await history.appendBatch([{
      invocationId: 'accepted-input', turnId: 'accepted-turn', sequence: 1, schemaVersion: 1,
      eventId: 'accepted-input:session-input', idempotencyKey: 'accepted-input:session-input',
      kind: 'session-input-committed', payload: { sessionId: 'session-a', messageId: 'user-a', role: 'user', inputFingerprint: 'sha256:input' }
    }], 0)
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const issuePermit = vi.spyOn(permits, 'issue')
    const userMessage = { role: 'user' as const, content: 'hello' }

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'accepted-input', turnId: 'accepted-turn', sessionId: 'session-a',
      currentUserMessageId: 'user-a', requiredUserMessage: { id: 'user-a', message: userMessage },
      request: { messages: [userMessage], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), history, maxModelTurns: 1
    })

    const events = (await history.read('accepted-input')).events
    expect(events.map(({ kind }) => kind)).toEqual([
      'session-input-committed', 'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
    expect(events[1]).toMatchObject({ sequence: 2, payload: { messages: [userMessage], requiredUserMessage: { id: 'user-a', message: userMessage } } })
  })

  it('does not report success when terminal History was preserved but transcript and message mirror commit failed', async () => {
    const backing = new MemoryHistory()
    const intents: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) intents.push(transcriptCommit)
        if (transcriptCommit && events.some((event) => event.kind === 'invocation-completed')) return Promise.reject(new Error('injected message mirror failure'))
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'terminal-mirror-failure', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const onTurnFinished = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'mirror-failure-invocation', turnId: 'mirror-failure-turn',
      sessionId: 'mirror-failure-session', sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2,
      assistantMessageId: 'mirror-failure-assistant',
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      observer: { onTurnFinished },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), history, maxModelTurns: 1
    })).rejects.toThrow('injected message mirror failure')
    expect(intents.length).toBeGreaterThan(0)
    expect(intents[0]).toMatchObject({ protocol: 2, contextSelection: { contextProtocol: 2, target: 'working' } })
    for (const intent of intents) {
      expect(intent.protocol).toBe(2)
      expect(intent).not.toHaveProperty('messages')
    }
    expect(onTurnFinished).not.toHaveBeenCalled()
    expect((await backing.read('mirror-failure-invocation')).events.map(({ kind }) => kind)).toContain('invocation-completed')
  })

  it('does not publish turn success when a V2 terminal commit acknowledgement is unknown after durable History append', async () => {
    const delegate = new MemoryHistory()
    const intents: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, intent?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (intent) intents.push(intent)
        const result = await delegate.appendBatch(events, expectedVersion)
        if (intent && events.some((event) => event.kind === 'invocation-completed')) {
          throw new TransactionCommitUnknownError(new Error('durable V2 COMMIT acknowledgement lost'))
        }
        return result
      },
      read: (invocationId: string) => delegate.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'v2-terminal-unknown', stream: () => stream(
      { type: 'text-delta', text: 'durably written' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const onTurnFinished = vi.fn()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'v2-terminal-unknown', sessionId: 'v2-terminal-unknown-session',
      sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2, history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 16 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits,
        policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), observer: { onTurnFinished }
    })).rejects.toMatchObject({ name: 'AgentTurnHistoryAppendError', originalError: expect.any(TransactionCommitUnknownError) })

    expect(intents[0]).toMatchObject({ protocol: 2, contextSelection: { contextProtocol: 2, target: 'working' } })
    expect(intents[0]).not.toHaveProperty('messages')
    expect(onTurnFinished).not.toHaveBeenCalled()
    expect((await delegate.read('v2-terminal-unknown')).events.filter((event) => event.kind === 'invocation-completed'))
      .toHaveLength(1)
  })

  it('commits the accepted user transcript atomically with a deferred parked terminal', async () => {
    const backing = new MemoryHistory()
    const transcriptCommits: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) transcriptCommits.push(transcriptCommit)
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'deferred-parked-transcript', stream: () => stream(
      { type: 'tool-call', toolCallId: 'park-tool', toolName: 'write_file', input: { path: 'report.md' } },
      { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const userMessage = { role: 'user' as const, content: 'write the report' }
    const capabilities = new CapabilityRegistry()
    capabilities.define('parked-transcript-invocation', ['write_file'])
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'parked-transcript-invocation', turnId: 'parked-transcript-turn',
      sessionId: 'parked-transcript-session', currentUserMessageId: 'parked-user', requiredUserMessage: { id: 'parked-user', message: userMessage },
      sessionTranscriptBaseVersion: 4, sessionTranscriptCommitProtocol: 2, assistantMessageId: 'parked-assistant', sessionTranscriptFailureMessages: [userMessage],
      request: { messages: [userMessage], maxTokens: 32 }, history, maxModelTurns: 2,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits,
        policy: { evaluate: async (binding) => ({ kind: 'ask' as const, confirmationId: `confirm-${binding.toolCallId}`, answerer: 'user' as const, reasonCode: 'USER_APPROVAL' as const }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'done' }))),
      contextProjectionCommitter: async () => {},
      confirmation: async ({ call }) => ({ kind: 'deferred' as const, todoId: 'park-todo', invocationId: call.invocationId,
        checkpointRef: { checkpointId: 'park-checkpoint', workflowRevision: 5 } }),
      planContextReplacement: async ({ phase, messages }) => phase === 'turn-boundary' ? ({
        messages,
        historyPayload: {
          checkpoint: { compactionId: 'park-compaction', replayIdentity: 'park-compaction-identity' },
          sessionLedger: { location: { workDir: '/workspace', sessionId: 'parked-transcript-session', createdAt: 1 },
            start: { compactionId: 'park-compaction' }, summary: { compactionId: 'park-compaction' } }
        }
      }) : undefined
    })

    expect(result).toMatchObject({ parked: true, parkedTodoId: 'park-todo' })
    expect(transcriptCommits).toHaveLength(1)
    expect(transcriptCommits[0]).toMatchObject({ sessionId: 'parked-transcript-session', baseVersion: 4, outcome: 'interrupted',
      protocol: 2, contextSelection: { contextProtocol: 2, target: 'park-baseline' } })
    expect(transcriptCommits[0]).not.toHaveProperty('messages')
    expect(transcriptCommits[0]).not.toHaveProperty('messageMirror')
    const parkedEvents = (await backing.read('parked-transcript-invocation')).events
    expect(parkedEvents.map(({ kind }) => kind)).toContain('transcript-compacted')
    expect(parkedEvents.findIndex(({ kind }) => kind === 'transcript-compacted')).toBeLessThan(parkedEvents.findIndex(({ kind }) => kind === 'invocation-parked'))
    expect(parkedEvents.at(-1)).toMatchObject({ kind: 'invocation-parked' })
  })

  it('parks in a fresh human todo when final recheck raises a human-required decision', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'recheck-human-todo', stream: () => stream(
      { type: 'tool-call', toolCallId: 'recheck-human-tool', toolName: 'write_file', input: { path: 'report.md', content: 'content' } },
      { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const invocationId = 'recheck-human-todo-invocation'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const executor = vi.fn(async () => ({ output: 'must not run before todo approval' }))
    let confirmationCount = 0
    const confirmation = vi.fn(async ({ call }: { call: { invocationId: string } }) => {
      confirmationCount += 1
      return confirmationCount === 1
        ? { kind: 'approved' as const, receipt: 'agent-receipt', answerer: 'agent' as const }
        : { kind: 'deferred' as const, todoId: 'fresh-human-todo', invocationId: call.invocationId,
            checkpointRef: { checkpointId: 'fresh-human-checkpoint', workflowRevision: 2 },
            cause: 'human-required', executionState: 'not-executed' as const, nextStep: 'await-user' as const }
    })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'write the report' }], maxTokens: 32 }, maxModelTurns: 2,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
        ? { kind: 'ask' as const, confirmationId: binding.toolCallId, answerer: 'agent' as const, reasonCode: 'im-low-risk-create',
            context: { decision: { disposition: 'auto-eligible' } } }
        : { kind: 'ask' as const, confirmationId: binding.toolCallId, answerer: 'user' as const, reasonCode: 'im-write-ask',
            context: { decision: { disposition: 'human-required' } } }
      } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: createPermitBoundToolExecutionPort({
        permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
          capabilityId: call.toolName, phase: 'recheck' }),
        execute: async () => executor()
      }), confirmation
    })

    expect(result).toMatchObject({ parked: true, parkedTodoId: 'fresh-human-todo' })
    expect(confirmation).toHaveBeenCalledTimes(2)
    expect(confirmation.mock.calls[1]?.[0]).toMatchObject({ answerer: 'user', reasonCode: 'im-write-ask',
      context: { decision: { disposition: 'human-required' } } })
    expect(executor).not.toHaveBeenCalled()
    expect((await history.read(invocationId)).events.map(({ kind }) => kind)).toContain('approval-deferred')
  })

  it('re-confirms a changed policy ask raised by final recheck before dispatch', async () => {
    const registry = new ModelProviderRegistry()
    let modelCall = 0
    registry.register(route, { providerId: 'recheck-policy-reask', stream: () => {
      modelCall += 1
      return modelCall === 1
        ? stream(
          { type: 'tool-call', toolCallId: 'policy-reask-tool', toolName: 'write_file', input: { path: 'report.md', content: 'content' } },
          { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
        )
        : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const invocationId = 'recheck-policy-reask-invocation'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const executor = vi.fn(async () => ({ output: 'written' }))
    const confirmation = vi.fn(async (_args: { call: { invocationId: string } }) => ({ kind: 'approved' as const, receipt: 'fresh-user-receipt', answerer: 'user' as const }))
    let prepareCount = 0

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'write report' }], maxTokens: 32 }, maxModelTurns: 2,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
        if (binding.phase === 'initial-compat') return { kind: 'allow' as const, authorizationVersion: 'policy-v1' }
        if (prepareCount < 2) return { kind: 'ask' as const, confirmationId: 'changed-policy-approval', answerer: 'agent' as const,
          reasonCode: 'POLICY_CHANGED_TO_ASK', context: { decision: { disposition: 'auto-eligible' } } }
        return { kind: 'allow' as const, authorizationVersion: 'policy-v2' }
      } } }),
      prepareTool: async (call, stage) => {
        if (stage.kind === 'recheck') prepareCount += 1
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
          capabilityId: call.toolName, authorizationVersion: stage.kind === 'initial' ? 'policy-v1' : 'policy-v2',
          phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }
      },
      toolExecution: createPermitBoundToolExecutionPort({
        permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
          capabilityId: call.toolName, authorizationVersion: prepareCount > 1 ? 'policy-v2' : 'policy-v1', phase: 'recheck' }),
        execute: async () => executor()
      }), confirmation
    })

    expect(confirmation).toHaveBeenCalledTimes(1)
    expect(confirmation.mock.calls[0]?.[0]).toMatchObject({ answerer: 'agent', reasonCode: 'POLICY_CHANGED_TO_ASK' })
    expect(executor).toHaveBeenCalledTimes(1)
    expect((await history.read(invocationId)).events.map(({ kind }) => kind)).toContain('approval-resolved')
  })

  it('projects canonical assistant text blocks into the failed terminal message mirror', async () => {
    const backing = new MemoryHistory()
    const terminalCommits: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) terminalCommits.push(transcriptCommit)
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'failed-block-message-mirror', stream: async function* () {
      yield { type: 'text-delta', text: 'partial provider answer' } as const
      throw new Error('provider disconnected')
    } })
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'failed-block-message-mirror', turnId: 'failed-block-message-turn',
      sessionId: 'failed-block-message-session', sessionTranscriptBaseVersion: 0, assistantMessageId: 'failed-block-message-assistant',
      sessionTranscriptFailureMessages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', id: 'failed-block-message-assistant', content: [
          { type: 'text', text: 'partial canonical answer' }, { type: 'thinking', thinking: 'private reasoning' }
        ] }
      ],
      history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: undefined }))), maxModelTurns: 1
    })).rejects.toThrow('provider disconnected')

    expect(terminalCommits).toHaveLength(1)
    expect(terminalCommits[0]).toMatchObject({ outcome: 'failed', messageMirror: {
      messageId: 'failed-block-message-assistant', status: 'failed', content: 'partial canonical answer',
      thinking: { content: 'private reasoning', isVisible: true }
    } })
  })

  it('uses cancelled outcome and status for a cancelled Hosted terminal mirror', async () => {
    const backing = new MemoryHistory()
    const transcriptCommits: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) transcriptCommits.push(transcriptCommit)
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'cancelled-message-mirror', stream: async function* () {
      throw new AgentTurnCancelledError()
    } })
    const permits = new InMemoryExecutionPermitStore()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'cancelled-message-mirror', turnId: 'cancelled-message-turn',
      sessionId: 'cancelled-message-session', sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2, assistantMessageId: 'cancelled-message-assistant',
      sessionTranscriptFailureMessages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', id: 'cancelled-message-assistant', content: [
          { type: 'text', text: 'cancelled answer' }, { type: 'thinking', thinking: 'private reasoning' }
        ] }
      ], history, request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: undefined })))
    })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })

    expect(transcriptCommits).toHaveLength(1)
    expect(transcriptCommits[0]).toMatchObject({ protocol: 2, contextSelection: { contextProtocol: 2, target: 'failure' }, outcome: 'cancelled', messageMirror: {
      messageId: 'cancelled-message-assistant', status: 'cancelled', content: 'cancelled answer'
    } })
    expect(transcriptCommits[0]).not.toHaveProperty('messages')
  })

  it('maps a critical response projection failure to interrupted outcome and failed message status', async () => {
    const backing = new MemoryHistory()
    const transcriptCommits: import('../src/history').SessionTranscriptCommitIntent[] = []
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], expectedVersion: number, transcriptCommit?: import('../src/history').SessionTranscriptCommitIntent) => {
        if (transcriptCommit) transcriptCommits.push(transcriptCommit)
        return backing.appendBatch(events, expectedVersion)
      },
      read: (invocationId: string) => backing.read(invocationId)
    }
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'interrupted-message-mirror', stream: () => stream(
      { type: 'text-delta', text: 'provider answer' }, { type: 'usage', inputTokens: 1, outputTokens: 2 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'interrupted-message-mirror', turnId: 'interrupted-message-turn',
      sessionId: 'interrupted-message-session', sessionTranscriptBaseVersion: 0, sessionTranscriptCommitProtocol: 2,
      assistantMessageId: 'interrupted-message-assistant',
      sessionTranscriptFailureMessages: [
        { role: 'user', content: 'question' },
        { role: 'assistant', id: 'interrupted-message-assistant', content: [
          { type: 'text', text: 'canonical interrupted answer' }, { type: 'thinking', thinking: 'private reasoning' }
        ] }
      ], history, request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 }, maxModelTurns: 1,
      observer: { criticalModelResponseProjection: true, onModelResponseCommitted: () => { throw new Error('projection participant failed') } },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: undefined })))
    })).rejects.toMatchObject({ name: 'AgentTurnHostProjectionError' })

    expect(transcriptCommits).toHaveLength(1)
    expect(transcriptCommits[0]).toMatchObject({ protocol: 2, contextSelection: { contextProtocol: 2, target: 'failure' }, outcome: 'interrupted', messageMirror: {
      messageId: 'interrupted-message-assistant', status: 'failed', content: 'canonical interrupted answer'
    } })
    expect(transcriptCommits[0]).not.toHaveProperty('messages')
  })

  it('rejects a session input marker owned by another session before provider dispatch', async () => {
    const history = new MemoryHistory()
    await history.appendBatch([{
      invocationId: 'accepted-input', turnId: 'accepted-turn', sequence: 1, schemaVersion: 1,
      eventId: 'accepted-input:session-input', idempotencyKey: 'accepted-input:session-input',
      kind: 'session-input-committed', payload: { sessionId: 'session-a', messageId: 'user-a', role: 'user', inputFingerprint: 'sha256:input' }
    }], 0)
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not request' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const permits = new InMemoryExecutionPermitStore()
    const userMessage = { role: 'user' as const, content: 'hello' }

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'accepted-input', turnId: 'accepted-turn', sessionId: 'session-b',
      currentUserMessageId: 'user-a', requiredUserMessage: { id: 'user-a', message: userMessage },
      request: { messages: [userMessage], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), history, maxModelTurns: 1
    })).rejects.toThrow('history base context is missing for a non-empty invocation')
    expect(providerStream).not.toHaveBeenCalled()
  })

  it('records a prepared-call mismatch as a replayable not-dispatched tool result', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-mismatch', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async () => ({ ...toolBinding, toolCallId: 'wrong-call' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'must not run' })), history, maxModelTurns: 2
    })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'PREPARED_CALL_MISMATCH' })

    expect((await history.read('inv')).events).toContainEqual(expect.objectContaining({
      kind: 'tool-call-not-dispatched',
      payload: expect.objectContaining({ toolCallId: 'tc-mismatch', reason: 'PREPARED_CALL_MISMATCH', replayContent: 'Tool call was not dispatched (PREPARED_CALL_MISMATCH).', isError: true })
    }))
  })

  it('commits the canonical model request to History before entering the provider', async () => {
    const history = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    let observedRequestEvent: unknown
    registry.register(route, { providerId: 'fake', stream: async function* () {
      const snapshot = await history.read('request-outbox')
      observedRequestEvent = snapshot.events.at(-1)
      yield { type: 'text-delta', text: 'answer' }
      yield { type: 'usage', inputTokens: 2, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const permits = new InMemoryExecutionPermitStore()

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'request-outbox', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1
    })

    expect(observedRequestEvent).toMatchObject({
      kind: 'model-request-started',
      payload: { modelTurn: 1, attempt: 1, routeId: route.routeId, requestSnapshot: { route, request: { maxTokens: 32 } } }
    })
    const events = (await history.read('request-outbox')).events
    expect(events.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
  })

  it('commits prepared response projections in the same canonical response outbox event', async () => {
    const history = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const prepareContextBoundaryEvidence = vi.fn(async () => ({ sessionLedger: {
      location: { workDir: '/workspace', sessionId: 'response-projection', createdAt: 123 },
      requestContext: { requestId: 'response-projection:round:1', attempt: 1, contextUsage: { pressureTokens: 3 } }
    } }))

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'response-projection', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1,
      observer: { prepareContextBoundaryEvidence }
    })

    expect(prepareContextBoundaryEvidence).toHaveBeenCalledOnce()
    expect((await history.read('response-projection')).events.find((event) => event.kind === 'model-response-committed')?.payload).toMatchObject({
      sessionLedger: { requestContext: { requestId: 'response-projection:round:1', contextUsage: { pressureTokens: 3 } } }
    })
  })

  it('prepares accepted usage attribution once and records the snapshot with the model attempt', async () => {
    const history = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const permits = new InMemoryExecutionPermitStore()
    const prepareUsageAttribution = vi.fn(() => ({ contentTokens: 7 }))
    const recordProviderAttemptUsage = vi.fn()

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'usage-attribution-once', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })), maxModelTurns: 1,
      observer: { prepareUsageAttribution }, recordProviderAttemptUsage
    })

    expect(prepareUsageAttribution).toHaveBeenCalledOnce()
    expect(recordProviderAttemptUsage).toHaveBeenCalledOnce()
    expect(recordProviderAttemptUsage).toHaveBeenCalledWith(expect.objectContaining({
      disposition: 'completed', attributionInput: { contentTokens: 7 }
    }))
  })

  it('publishes provisional chunks from a failed provider attempt and reports turn failure for host rollback', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: async function* () {
      yield { type: 'text-delta', text: 'provisional' } as const
      yield { type: 'usage', inputTokens: 17, outputTokens: 4 } as const
      throw new Error('provider disconnected')
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const onModelChunk = vi.fn()
    const onTurnFailed = vi.fn()
    const recordProviderAttemptUsage = vi.fn()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      maxModelTurns: 1, recordProviderAttemptUsage, observer: { onModelChunk, onTurnFailed }
    })).rejects.toThrow('provider disconnected')

    expect(onModelChunk).toHaveBeenCalledWith({ type: 'text-delta', text: 'provisional' })
    expect(recordProviderAttemptUsage).toHaveBeenCalledWith(expect.objectContaining({
      modelTurn: 1, attempt: 1, disposition: 'failed', usage: expect.objectContaining({ inputTokens: 17, outputTokens: 4 })
    }))
    expect(onTurnFailed).toHaveBeenCalledOnce()
  })

  it('retains the unknown executor outcome in History before continuing the model turn', async () => {
    const registry = new ModelProviderRegistry()
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1 ? stream(
        { type: 'tool-call', toolCallId: 'tc-usage-failure', toolName: 'lookup', input: { query: 'fail' } },
        { type: 'usage', inputTokens: 1000, outputTokens: 50 },
        { type: 'finish', reason: 'tool-calls' }
      ) : stream({ type: 'text-delta', text: 'recovered' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-usage-failure', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-usage-failure', history,
      request: { messages: [{ role: 'user', content: 'run lookup' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => { throw new Error('tool failed') }),
      maxModelTurns: 2
    })).resolves.toMatchObject({ text: 'recovered' })

    const events = (await history.read('inv-usage-failure')).events
    expect(events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({
      success: false, executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered', errorCode: 'TOOL_EXECUTION_UNKNOWN_AFTER_DISPATCH'
    })
    expect(events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('carries a turn-boundary reset window id to the next Hosted model request', async () => {
    const registry = new ModelProviderRegistry()
    let providerTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      providerTurn += 1
      return providerTurn === 1
        ? stream({ type: 'tool-call', toolCallId: 'tc-window-reset', toolName: 'lookup', input: { query: 'weather' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
        : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-window-reset', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const boundaryCommitOrder: string[] = []
    let preparedBinding: PermitBinding | undefined
    const windows: string[] = []
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-window-reset', turnId: 'turn-window-reset', windowId: 'window-before-reset', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => {
        const binding = {
          ...toolBinding, requestId: 'inv-window-reset', turnId: 'turn-window-reset', invocationId: call.invocationId,
          toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const
        }
        preparedBinding = binding
        return binding
      },
      toolExecution: createPermitBoundToolExecutionPort({
        permits, allowedPhase: 'recheck',
        resolveExpected: async () => ({ ...preparedBinding!, phase: 'recheck' }),
        execute: async () => ({ output: 'found it' })
      }),
      maxModelTurns: 2,
      observer: { onModelRequest: ({ windowId }) => { windows.push(windowId ?? '') } },
      contextProjectionCommitter: async () => {
        const snapshot = await history.read('inv-window-reset')
        boundaryCommitOrder.push(snapshot.events.at(-1)?.kind ?? 'missing')
      },
      planContextReplacement: async ({ phase, messages, modelTurn }) => phase === 'turn-boundary' && modelTurn === 1 ? ({
        messages, windowId: 'window-after-reset',
        historyPayload: { sessionLedger: { location: { workDir: '/workspace', sessionId: 'session', createdAt: 1 }, start: { compactionId: 'compaction' }, summary: { compactionId: 'compaction' } } }
      }) : undefined
    })

    expect(result.text).toBe('done')
    expect(windows).toEqual(['window-before-reset', 'window-after-reset'])
    expect(boundaryCommitOrder).toEqual(['transcript-compacted'])
    expect((await history.read('inv-window-reset')).events.find((event) => event.kind === 'transcript-compacted')?.payload).toMatchObject({ sessionLedger: { location: { sessionId: 'session' } } })
  })

  it('keeps a canonical compaction repair record and stops before tools when boundary ledger commit fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-boundary-ledger', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-boundary-ledger', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'must not dispatch' }))
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } })
    const prepared = { ...toolBinding, requestId: 'inv-boundary-ledger', turnId: 'turn', invocationId: 'inv-boundary-ledger', toolCallId: 'tc-boundary-ledger', capabilityId: 'lookup' }
    let preparedBinding: PermitBinding | undefined
    const contextProjectionCommitter = vi.fn(async (_candidate: import('../src/context').ContextReplacement) => {
      expect((await history.read('inv-boundary-ledger')).events.at(-1)?.kind).toBe('transcript-compacted')
      throw new Error('session JSONL write failed')
    })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-boundary-ledger', turnId: 'turn',
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 }, safetyGate,
      prepareTool: async (call, stage) => {
        const binding = { ...prepared, requestId: call.invocationId, turnId: 'turn', invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }
        preparedBinding = binding
        return binding
      },
      toolExecution: createPermitBoundToolExecutionPort({ permits, allowedPhase: 'recheck', resolveExpected: async () => ({ ...preparedBinding!, phase: 'recheck' }), execute: async () => execute() }), maxModelTurns: 2, history, contextProjectionCommitter,
      planContextReplacement: async ({ phase, messages }) => phase === 'turn-boundary' ? ({
        messages,
        historyPayload: { checkpoint: { compactionId: 'compaction' }, sessionLedger: { location: { workDir: '/workspace', sessionId: 'session', createdAt: 1 }, start: { compactionId: 'compaction' }, summary: { compactionId: 'compaction' } } }
      }) : undefined
    })).rejects.toThrow('turn boundary ledger projection failed: session JSONL write failed')

    const events = (await history.read('inv-boundary-ledger')).events
    expect(events.find((event) => event.kind === 'transcript-compacted')?.payload).toMatchObject({ sessionLedger: { location: { sessionId: 'session' } } })
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'interrupted', reason: 'turn-boundary-ledger-projection-failed' } })
    expect(execute).not.toHaveBeenCalled()
    expect(contextProjectionCommitter).toHaveBeenCalledOnce()
  })

  it('rolls back provisional chunks when the canonical response cannot be committed to History', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'not durable' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 },
      { type: 'finish', reason: 'stop' }
    ) })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'model-response-committed')) throw new Error('injected response History failure')
        return delegate.appendBatch(events, version)
      },
      read: (id: string) => delegate.read(id)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const onModelChunk = vi.fn()
    const onTurnFailed = vi.fn()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 1, observer: { onModelChunk, onTurnFailed }
    })).rejects.toThrow('injected response History failure')

    expect(onModelChunk).toHaveBeenCalledWith({ type: 'text-delta', text: 'not durable' })
    expect(onTurnFailed).toHaveBeenCalledOnce()
  })

  it('does not report turn completion when the terminal History commit fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'durable response, missing terminal' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'invocation-completed')) throw new Error('injected terminal History failure')
        return delegate.appendBatch(events, version)
      },
      read: (id: string) => delegate.read(id)
    }
    const onTurnFinished = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-terminal-fails', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      observer: { onTurnFinished }
    })).rejects.toThrow('injected terminal History failure')

    expect(onTurnFinished).not.toHaveBeenCalled()
    expect((await delegate.read('inv-terminal-fails')).events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('confirms a terminal History commit when append acknowledgement is lost', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'committed answer' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const delegate = new MemoryHistory()
    let loseCompletionAck = true
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        const result = await delegate.appendBatch(events, version)
        if (loseCompletionAck && events.some((event) => event.kind === 'invocation-completed')) {
          loseCompletionAck = false
          throw new Error('completion acknowledgement lost')
        }
        return result
      },
      read: (id: string) => delegate.read(id)
    }
    const onTurnFinished = vi.fn()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-terminal-ack-lost', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      sessionLedgerForInvocationTerminal: async () => ({ stepId: 'terminal-step' }),
      observer: { onTurnFinished }
    })).resolves.toMatchObject({ text: 'committed answer' })

    expect(onTurnFinished).toHaveBeenCalledOnce()
    expect((await delegate.read('inv-terminal-ack-lost')).events.filter((event) => event.kind === 'invocation-completed')).toHaveLength(1)
    expect((await delegate.read('inv-terminal-ack-lost')).events.some((event) => event.kind === 'invocation-failed')).toBe(false)
  })

  it('retries one failed provider attempt only after host recovery is committed to canonical History', async () => {
    const registry = new ModelProviderRegistry()
    const calls: number[] = []
    registry.register(route, { providerId: 'fake', stream: () => {
      calls.push(calls.length + 1)
      if (calls.length === 1) return (async function* () { throw Object.assign(new Error('maximum context length exceeded'), { type: 'context_length_exceeded' }) })()
      return stream({ type: 'text-delta', text: 'recovered' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const order: string[] = []
    const recoverProviderAttempt = vi.fn(async ({ messages, error }: { messages: readonly CanonicalModelMessage[]; error?: unknown }) => error
      ? { reasonCode: 'CONTEXT_OVERFLOW', messages, plannedWaitMs: 500, retryEvent: { attempt: 1, code: 'provider_context_overflow' } }
      : undefined)
    const onModelRequest = vi.fn(({ attempt }: { attempt: number; modelTurn: number }) => { order.push(`request:${attempt}`) })
    const contextProjectionCommitter = vi.fn(async (_candidate: import('../src/context').ContextReplacement) => { order.push('context-projection') })
    const onProviderRetry = vi.fn(async () => {
      const events = (await history.read('inv')).events
      expect(events.some((event) => event.kind === 'transcript-compacted')).toBe(true)
      expect(events.find((event) => event.kind === 'provider-retry-scheduled')?.payload).toMatchObject({
        requestId: 'inv:round:1', attemptInRequest: 2, maxAttempts: 2, reasonCode: 'CONTEXT_OVERFLOW',
        recoveryKind: 'overflow', plannedWaitMs: 500, backoffMs: 500
      })
      expect(order).not.toContain('wait')
      order.push('retry-event')
    })

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, contextProjectionCommitter, maxModelTurns: 1, recoverProviderAttempt,
      waitForRetry: async () => { order.push('wait') }, observer: {
        onModelRequest, onProviderRetry, criticalModelRequestProjection: true,
        onModelAttemptDiscarded: () => { order.push('attempt-discarded') }
      }
    })

    expect(calls).toEqual([1, 2])
    expect(recoverProviderAttempt).toHaveBeenCalledTimes(2)
    expect(onModelRequest.mock.calls.map(([request]) => ({ modelTurn: request.modelTurn, attempt: request.attempt }))).toEqual([
      { modelTurn: 1, attempt: 1 },
      { modelTurn: 1, attempt: 2 }
    ])
    expect(onProviderRetry).toHaveBeenCalledWith({
      attempt: 1, attemptInRequest: 2, maxAttempts: 2, modelTurn: 1, routeId: route.routeId,
      requestId: 'inv:round:1', code: 'provider_context_overflow', reasonCode: 'CONTEXT_OVERFLOW',
      recoveryKind: 'overflow', plannedWaitMs: 500
    })
    expect(order).toEqual(['request:1', 'context-projection', 'attempt-discarded', 'retry-event', 'wait', 'request:2'])
    expect(contextProjectionCommitter).toHaveBeenCalledOnce()
    const recoveryProjection = contextProjectionCommitter.mock.calls[0]?.[0] as { reason?: string; historyPayload?: Record<string, unknown> }
    expect(recoveryProjection).toMatchObject({
      reason: 'provider-recovery',
      historyPayload: { messages: [{ role: 'user', content: 'hello' }], recoveryReason: 'CONTEXT_OVERFLOW' }
    })
    // Provider overflow recovery changes the execution transcript only. It has no surface
    // compaction transaction and must not fabricate a JSONL compaction ledger projection.
    expect(recoveryProjection.historyPayload).not.toHaveProperty('sessionLedger')
    expect(result.text).toBe('recovered')
    const events = (await history.read('inv')).events
    expect(events.filter((event) => event.kind === 'transcript-compacted')).toHaveLength(1)
    expect(events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('keeps physical and recovery-kind counters within bounds over a seeded mixed failure sequence', async () => {
    let randomState = 0x5eed
    const nextRandom = () => { randomState = (randomState * 1664525 + 1013904223) >>> 0; return randomState }
    const failureKinds: Array<'transient' | 'idle-timeout' | 'overflow' | 'effort'> = ['transient', 'idle-timeout', 'overflow', 'effort']
    for (let index = failureKinds.length - 1; index > 0; index -= 1) {
      const swapIndex = nextRandom() % (index + 1)
      ;[failureKinds[index], failureKinds[swapIndex]] = [failureKinds[swapIndex]!, failureKinds[index]!]
    }
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      calls += 1
      const failureKind = failureKinds[calls - 1]
      if (failureKind) return (async function* () { throw Object.assign(new Error(`temporary ${failureKind}`), { status: failureKind === 'transient' ? 503 : undefined, recoveryKind: failureKind }) })()
      return stream({ type: 'text-delta', text: 'recovered' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-retry-budget', [])
    const permits = new InMemoryExecutionPermitStore()
    const recoverProviderAttempt = vi.fn(async ({ messages, attempt, recoveryCounts, error }: { messages: readonly CanonicalModelMessage[]; attempt: number; recoveryCounts: { transient: number; idleTimeout: number; overflow: number; effort: number }; error?: unknown }) => error ? ({
      kind: 'retry' as const, reasonCode: 'PROVIDER_SERVER_ERROR', messages, maxAttempts: 5,
      recoveryKind: (error as { recoveryKind: 'transient' | 'idle-timeout' | 'overflow' | 'effort' }).recoveryKind, plannedWaitMs: 0,
      retryEvent: { attempt, code: 'provider_server_error' }
    }) : undefined)

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-budget', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))), recoverProviderAttempt
    })

    expect(result.text).toBe('recovered')
    expect(calls).toBe(5)
    expect(recoverProviderAttempt.mock.calls.map(([input]) => input.attempt)).toEqual([1, 2, 3, 4, 5])
    const expectedCounts: Array<{ transient: number; idleTimeout: number; overflow: number; effort: number }> = []
    const seenCounts = { transient: 0, idleTimeout: 0, overflow: 0, effort: 0 }
    for (const kind of failureKinds.slice(0, 4)) {
      expectedCounts.push({ ...seenCounts })
      seenCounts[kind === 'idle-timeout' ? 'idleTimeout' : kind] += 1
    }
    expectedCounts.push({ ...seenCounts })
    expect(recoverProviderAttempt.mock.calls.map(([input]) => input.recoveryCounts)).toEqual(expectedCounts)
    const events = (await history.read('inv-retry-budget')).events
    expect(events.filter((event) => event.kind === 'provider-retry-scheduled')).toHaveLength(4)
    expect(events.filter((event) => event.kind === 'model-request-started').map((event) => (event.payload as { attempt: number }).attempt)).toEqual([1, 2, 3, 4, 5])
    const expectedSources = [
      { kind: 'initial' },
      ...failureKinds.map((recoveryKind) => ({ kind: 'recovery', recoveryKind }))
    ]
    expect(events.filter((event) => event.kind === 'provider-attempt-result').map((event) => event.payload)).toMatchObject([
      ...failureKinds.slice(0, 4).map((_, index) => ({ attempt: index + 1, attemptSource: expectedSources[index], outcome: 'failed', usage: { status: 'unreported' } })),
      { attempt: 5, attemptSource: expectedSources[4], outcome: 'succeeded', usage: { status: 'reported', inputTokens: 2, outputTokens: 1 } }
    ])
  })

  it('returns the host stable exhaustion code after the final transient provider attempt', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('temporarily unavailable'), { status: 503 }) })()
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-retry-exhausted', [])
    const permits = new InMemoryExecutionPermitStore()
    const recoverProviderAttempt = vi.fn(async ({ messages, attempt }: { messages: readonly CanonicalModelMessage[]; attempt: number }) => attempt < 3
      ? { kind: 'retry' as const, reasonCode: 'PROVIDER_SERVER_ERROR', messages, maxAttempts: 3, retryEvent: { attempt, code: 'provider_server_error' } }
      : { kind: 'reject' as const, reasonCode: 'PROVIDER_RETRY_EXHAUSTED' })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-exhausted', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))), recoverProviderAttempt
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_RECOVERY_REJECTED', reasonCode: 'PROVIDER_RETRY_EXHAUSTED' })
    expect(calls).toBe(3)
    expect(recoverProviderAttempt.mock.calls.map(([input]) => input.attempt)).toEqual([1, 2, 3])
  })

  it('cancels during Retry-After backoff without starting another provider attempt', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('rate limited'), { status: 429 }) })()
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-retry-cancel', [])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    const recoverProviderAttempt = vi.fn(async ({ messages }: { messages: readonly CanonicalModelMessage[] }) => ({
      kind: 'retry' as const, reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 3, retryAfterMs: 10_000,
      retryEvent: { attempt: 1, code: 'provider_rate_limit' }
    }))
    const attempt = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-cancel', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, signal: controller.signal }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))), recoverProviderAttempt
    })
    setTimeout(() => controller.abort(), 10)
    await expect(attempt).rejects.toThrow()
    expect(calls).toBe(1)
    const events = (await history.read('inv-retry-cancel')).events
    expect(events.some((event) => event.kind === 'provider-retry-scheduled')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ kind: 'provider-attempt-result', payload: expect.objectContaining({ attempt: 2, physical: false, outcome: 'not-dispatched', errorClass: 'TURN_CANCELLED' }) }))
  })

  it('does not wait or dispatch if the scheduled retry event cannot be appended', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'retry-schedule-failure', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('rate limited'), { status: 429 }) })()
    } })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'provider-retry-scheduled')) throw new Error('retry schedule append failed')
        return delegate.appendBatch(events, version)
      },
      read: (invocationId: string) => delegate.read(invocationId)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('retry-schedule-failure', [])
    const permits = new InMemoryExecutionPermitStore()
    const waits: number[] = []
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'retry-schedule-failure', history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 10 }, maxModelTurns: 1,
      recoverProviderAttempt: async ({ error, messages }) => error ? ({ kind: 'retry', reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 5, recoveryKind: 'transient', plannedWaitMs: 45_000, retryEvent: { attempt: 1, code: 'provider_rate_limit' } }) : undefined,
      waitForRetry: async (delayMs) => { waits.push(delayMs) },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' })))
    })).rejects.toThrow('retry schedule append failed')
    expect(waits).toEqual([])
    expect(calls).toBe(1)
  })

  it('stops before another recovery when a retry attempt result cannot be appended', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'retry-result-failure', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('rate limited'), { status: 429 }) })()
    } })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'provider-attempt-result' && (event.payload as { attempt?: number }).attempt === 2)) throw new Error('retry result append failed')
        return delegate.appendBatch(events, version)
      },
      read: (invocationId: string) => delegate.read(invocationId)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('retry-result-failure', [])
    const permits = new InMemoryExecutionPermitStore()
    const recoverProviderAttempt = vi.fn(async ({ error, messages }: { error?: unknown; messages: readonly CanonicalModelMessage[] }) => error
      ? ({ kind: 'retry' as const, reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 3, recoveryKind: 'transient' as const, retryEvent: { attempt: 1, code: 'provider_rate_limit' } })
      : undefined)
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'retry-result-failure', history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 10 }, maxModelTurns: 1,
      recoverProviderAttempt,
      waitForRetry: async () => undefined,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' })))
    })).rejects.toThrow('retry result append failed')
    expect(calls).toBe(2)
    expect(recoverProviderAttempt).toHaveBeenCalledOnce()
  })

  it('uses the full 45-second Retry-After delay without a hidden 30-second cap', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('rate limited'), { status: 429 }) })()
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-retry-exact-wait', [])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    const originalSetTimeout = globalThis.setTimeout
    const scheduledDelays: number[] = []
    const recoverProviderAttempt = vi.fn(async ({ messages }: { messages: readonly CanonicalModelMessage[] }) => ({
      kind: 'retry' as const, reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 5, plannedWaitMs: 45_000,
      retryAfterMs: 45_000, recoveryKind: 'transient' as const,
      retryEvent: { attempt: 1, code: 'provider_rate_limit' }
    }))
    const timeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 45_000) {
        scheduledDelays.push(timeout)
        queueMicrotask(() => controller.abort())
      }
      return originalSetTimeout(handler, timeout, ...args)
    }) as typeof setTimeout)
    try {
      await expect(runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'inv-retry-exact-wait', history,
        request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, signal: controller.signal }, maxModelTurns: 1,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))), recoverProviderAttempt
      })).rejects.toThrow()
      expect(scheduledDelays).toEqual([45_000])
      expect(calls).toBe(1)
    } finally {
      timeoutSpy.mockRestore()
    }
  })

  it('surfaces single-cap retry metadata and does not dispatch another provider attempt', async () => {
    const registry = new ModelProviderRegistry()
    let calls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      calls += 1
      return (async function* () { throw Object.assign(new Error('rate limited'), { status: 429 }) })()
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-retry-single-cap', [])
    const permits = new InMemoryExecutionPermitStore()
    const now = Date.parse('2026-10-30T00:00:00.000Z')
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-single-cap', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 }, maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))),
      recoverProviderAttempt: async ({ messages }) => ({ kind: 'reject' as const, reasonCode: 'PROVIDER_RETRY_AFTER_EXCEEDS_SINGLE_CAP', serverAskedMs: 120_000, retryAt: now + 120_000, messages })
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_RECOVERY_REJECTED', reasonCode: 'PROVIDER_RETRY_AFTER_EXCEEDS_SINGLE_CAP', details: { serverAskedMs: 120_000, retryAt: now + 120_000 } })
    expect(calls).toBe(1)
  })

  it('shares the retry wait budget across logical model turns and records the denied attempt', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'shared-retry-budget', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1 || providerCalls === 3) throw Object.assign(new Error('rate limited'), { status: 429 })
      if (providerCalls === 2) {
        yield { type: 'tool-call', toolCallId: 'budget-tool', toolName: 'lookup', input: {} }
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      yield { type: 'text-delta', text: 'done' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'shared-retry-budget'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const waits: number[] = []
    const recoveryInputs: Array<{ modelTurn: number; waitBudgetRemainingMs: number }> = []
    let monotonicNow = 0
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 32 },
      recoverProviderAttempt: async ({ error, messages, modelTurn, waitBudgetRemainingMs }) => {
        if (!error) return undefined
        recoveryInputs.push({ modelTurn, waitBudgetRemainingMs })
        return { kind: 'retry', reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 5, recoveryKind: 'transient', plannedWaitMs: modelTurn === 1 ? 40_000 : 30_000 }
      },
      monotonicNow: () => monotonicNow,
      waitForRetry: async (delayMs: number) => { waits.push(delayMs); monotonicNow += delayMs },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'tool done' })), maxModelTurns: 3
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_RECOVERY_REJECTED', reasonCode: 'PROVIDER_RETRY_BUDGET_EXHAUSTED' })
    expect(recoveryInputs).toEqual([{ modelTurn: 1, waitBudgetRemainingMs: 60_000 }, { modelTurn: 2, waitBudgetRemainingMs: 20_000 }])
    expect(waits).toEqual([40_000])
    expect(providerCalls).toBe(3)
    const events = (await history.read(invocationId)).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'provider-attempt-result', payload: expect.objectContaining({ modelTurn: 2, attempt: 2, physical: false, outcome: 'not-dispatched' }) }))
  })

  it('allows a retry whose planned wait exactly equals the remaining budget', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    let monotonicNow = 0
    registry.register(route, { providerId: 'exact-retry-budget', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) { monotonicNow += 100_000; throw Object.assign(new Error('rate limited'), { status: 429 }) }
      yield { type: 'text-delta', text: 'completed' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'exact-retry-budget'
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, [])
    const permits = new InMemoryExecutionPermitStore()
    const waits: number[] = []
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 16 }, maxModelTurns: 1,
      recoverProviderAttempt: async ({ error, messages, waitBudgetRemainingMs }) => error ? ({ kind: 'retry', reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 5, recoveryKind: 'transient', plannedWaitMs: waitBudgetRemainingMs }) : undefined,
      monotonicNow: () => monotonicNow,
      waitForRetry: async (delayMs) => { waits.push(delayMs); monotonicNow += delayMs + 1_000 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' }))
    })
    expect(result.text).toBe('completed')
    expect(waits).toEqual([60_000])
    expect(providerCalls).toBe(2)
    expect((await history.read(invocationId)).events).toContainEqual(expect.objectContaining({ kind: 'provider-attempt-result', payload: expect.objectContaining({ attempt: 2, outcome: 'succeeded', waitBudgetOverrunMs: 1_000 }) }))
  })

  it('rejects a zero-wait transient recovery when the invocation balance is exhausted', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    let monotonicNow = 0
    registry.register(route, { providerId: 'zero-retry-budget', stream: async function* () {
      providerCalls += 1
      if (providerCalls <= 2) throw Object.assign(new Error('rate limited'), { status: 429 })
      yield { type: 'text-delta', text: 'unexpected' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'zero-retry-budget'
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, [])
    const permits = new InMemoryExecutionPermitStore()
    const budgets: number[] = []
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 16 }, maxModelTurns: 1,
      recoverProviderAttempt: async ({ error, messages, waitBudgetRemainingMs }) => {
        if (!error) return undefined
        budgets.push(waitBudgetRemainingMs)
        return { kind: 'retry', reasonCode: 'PROVIDER_RATE_LIMIT', messages, maxAttempts: 5, recoveryKind: 'transient', plannedWaitMs: budgets.length === 1 ? 60_000 : 0 }
      },
      monotonicNow: () => monotonicNow,
      waitForRetry: async (delayMs) => { monotonicNow += delayMs },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' }))
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_RECOVERY_REJECTED', reasonCode: 'PROVIDER_RETRY_BUDGET_EXHAUSTED' })
    expect(budgets).toEqual([60_000, 0])
    expect(providerCalls).toBe(2)
    expect((await history.read(invocationId)).events).toContainEqual(expect.objectContaining({ kind: 'provider-attempt-result', payload: expect.objectContaining({ attempt: 3, physical: false, outcome: 'not-dispatched' }) }))
  })

  it('permits zero-wait dedicated recovery at zero balance without replenishing it', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'dedicated-zero-budget', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) throw Object.assign(new Error('rate limited'), { status: 429 })
      if (providerCalls === 2) throw new Error('provider stream idle timeout')
      yield { type: 'text-delta', text: 'completed' }
      yield { type: 'usage', inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish', reason: 'stop' }
    } })
    const invocationId = 'dedicated-zero-budget'
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, [])
    const permits = new InMemoryExecutionPermitStore()
    const inputs: Array<{ waitBudgetRemainingMs: number; kind: string }> = []
    let monotonicNow = 0
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 16 }, maxModelTurns: 1,
      recoverProviderAttempt: async ({ error, messages, waitBudgetRemainingMs }) => {
        if (!error) return undefined
        const kind = (error as { status?: number }).status === 429 ? 'transient' : 'idle-timeout'
        inputs.push({ waitBudgetRemainingMs, kind })
        return { kind: 'retry', reasonCode: kind === 'transient' ? 'PROVIDER_RATE_LIMIT' : 'PROVIDER_STREAM_IDLE_TIMEOUT', messages, maxAttempts: 5, recoveryKind: kind, plannedWaitMs: kind === 'transient' ? 60_000 : 0 }
      },
      monotonicNow: () => monotonicNow,
      waitForRetry: async (delayMs) => { monotonicNow += delayMs },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' }))
    })
    expect(result.text).toBe('completed')
    expect(inputs).toEqual([{ waitBudgetRemainingMs: 60_000, kind: 'transient' }, { waitBudgetRemainingMs: 0, kind: 'idle-timeout' }])
    expect(providerCalls).toBe(3)
  })

  it('maintains the retry budget invariant over a seeded sequence of measured waits', () => {
    let seed = 0x5eed1234
    const random = () => { seed = (1664525 * seed + 1013904223) >>> 0; return seed / 0x1_0000_0000 }
    let remaining = 60_000
    for (let operation = 0; operation < 1_000; operation += 1) {
      const before = remaining
      const measured = Math.floor(random() * 90_000) - 5_000
      remaining = consumeProviderRetryWaitBudget(remaining, measured)
      expect(remaining).toBeGreaterThanOrEqual(0)
      expect(remaining).toBeLessThanOrEqual(before)
      expect(remaining).toBeLessThanOrEqual(60_000)
      expect(remaining).toBe(Math.max(0, before - Math.max(0, measured)))
    }
  })

  it('rechecks the host recovery gate inside the final dispatch lease before recording start', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      providerCalls += 1
      return providerCalls === 1 ? stream(
        { type: 'tool-call', toolCallId: 'new-call-id', toolName: 'write_file', input: { path: 'x', content: 'y' } },
        { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ) : stream({ type: 'text-delta', text: 'stopped' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-recovery-gate', ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'written' }))
    const beforeDispatchLease = vi.fn(async () => ({ kind: 'reject' as const, reasonCode: 'VERIFY_ONLY_UNREVIEWED_CAPABILITY', message: 'unresolved effect' }))
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-recovery-gate', history,
      request: { messages: [{ role: 'user', content: 'write' }], maxTokens: 10 }, maxModelTurns: 2,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (_call, stage) => ({ ...toolBinding, invocationId: 'inv-recovery-gate', toolCallId: 'new-call-id', capabilityId: 'write_file', phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, execute), beforeDispatchLease
    })).resolves.toMatchObject({ text: 'stopped' })
    expect(beforeDispatchLease).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    const events = (await history.read('inv-recovery-gate')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'new-call-id', reason: 'VERIFY_ONLY_UNREVIEWED_CAPABILITY' }) }))
    expect(events.some((event) => event.kind === 'tool-call-started')).toBe(false)
  })

  it('retries an unsupported effort request with effort removed and records the authorized request change', async () => {
    const registry = new ModelProviderRegistry()
    const providerRequests: Array<unknown> = []
    registry.register(route, { providerId: 'fake', stream: (call) => {
      providerRequests.push(call.request.thinking)
      if (providerRequests.length === 1) return (async function* () { throw Object.assign(new Error('unknown field output_config'), { status: 400 }) })()
      if (providerRequests.length === 2) return stream({ type: 'text-delta', text: 'partial ' }, { type: 'usage', inputTokens: 2, outputTokens: 5 }, { type: 'finish', reason: 'length' })
      return stream({ type: 'text-delta', text: 'fallback succeeded' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-effort-fallback', [])
    const permits = new InMemoryExecutionPermitStore()
    const order: string[] = []
    const recoverProviderAttempt = vi.fn(async ({ messages, error }: { messages: readonly CanonicalModelMessage[]; error?: unknown }) => error
      ? { reasonCode: 'EFFORT_UNSUPPORTED', messages, requestPatch: { thinking: { enabled: true } }, recordTranscriptCompaction: false, retryEvent: { attempt: 1, code: 'effort_unsupported' } }
      : undefined)

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-effort-fallback', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, thinking: { enabled: true, effort: 'high' } },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') }, toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 3, recoverProviderAttempt,
      recoverOutputLimit: async () => ({ continuation: { role: 'user', content: 'continue the original request' } }),
      observer: {
        onProviderRetry: async () => { order.push('retry-event') },
        onModelRequest: ({ attempt }) => { order.push(`request:${attempt}`) }
      }
    })

    expect(result.text).toBe('partial fallback succeeded')
    expect(result.finishReason).toBe('stop')
    expect(providerRequests).toEqual([{ enabled: true, effort: 'high' }, { enabled: true }, { enabled: true }])
    expect(order).toEqual(['request:1', 'retry-event', 'request:2', 'request:1'])
    const events = (await history.read('inv-effort-fallback')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'model-attempt-discarded', payload: expect.objectContaining({ reasonCode: 'EFFORT_UNSUPPORTED', requestPatch: { thinking: { enabled: true } } }) }))
    expect(events.some((event) => event.kind === 'transcript-compacted')).toBe(false)
  })

  it('continues a max-token response from a host recovery message without treating it as a new user request', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      providerCalls += 1
      return providerCalls === 1
        ? stream({ type: 'text-delta', text: 'partial ' }, { type: 'usage', inputTokens: 10, outputTokens: 10 }, { type: 'finish', reason: 'length' })
        : stream({ type: 'text-delta', text: 'complete' }, { type: 'usage', inputTokens: 12, outputTokens: 5 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-output-recovery', [])
    const permits = new InMemoryExecutionPermitStore()
    const runtimeMessage: CanonicalModelMessage = { role: 'user', content: '[runtime output recovery] continue the original request' }
    const recoverOutputLimit = vi.fn(async () => ({ continuation: runtimeMessage }))
    const onOutputRecovery = vi.fn()

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-output-recovery', request: { messages: [{ role: 'user', content: 'original request' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 2, recoverOutputLimit, observer: { onOutputRecovery }
    })

    expect(providerCalls).toBe(2)
    expect(recoverOutputLimit).toHaveBeenCalledWith(expect.objectContaining({ modelTurn: 1, attempt: 1, hadVisibleText: true, toolCalls: [] }))
    expect(onOutputRecovery).toHaveBeenCalledWith({ attempt: 1, modelTurn: 1, requestId: 'inv-output-recovery:round:1', toolCalls: [], willRetry: true, toolCallErrorContent: 'Tool call was not dispatched because the model output reached its limit.', sessionLedgerEvents: [] })
    expect(result.messages).toContainEqual(runtimeMessage)
    expect(result.finishReason).toBe('stop')
    expect((await history.read('inv-output-recovery')).events.map((event) => event.kind)).toContain('replay-message-committed')
  })

  it('continues a thinking-only max-token response without adding an empty assistant message', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'thinking-output-recovery-provider', stream: (call) => {
      providerCalls += 1
      requests.push(call.request.messages)
      return providerCalls === 1
        ? stream({ type: 'thinking-delta', text: 'private reasoning' }, { type: 'usage', inputTokens: 5, outputTokens: 10 }, { type: 'finish', reason: 'length' })
        : stream({ type: 'text-delta', text: 'recovered answer' }, { type: 'usage', inputTokens: 6, outputTokens: 3 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-thinking-output-recovery', [])
    const permits = new InMemoryExecutionPermitStore()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-thinking-output-recovery', request: { messages: [{ role: 'user', content: 'answer' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 2, recoverOutputLimit: async () => ({ continuation: { role: 'user', content: 'continue the original answer' } })
    })

    expect(providerCalls).toBe(2)
    expect(result.text).toBe('recovered answer')
    expect(requests[1]?.some((message) => message.role === 'assistant' && (message.content === '' || Array.isArray(message.content) && message.content.length === 0))).toBe(false)
  })

  it('retains accepted tool-round text before the tool card across a later max-token continuation', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'tool-then-output-recovery-provider', stream: (call) => {
      providerCalls += 1
      requests.push(call.request.messages)
      if (providerCalls === 1) return stream(
        { type: 'text-delta', text: 'A' }, { type: 'tool-call', toolCallId: 'read-before-truncation', toolName: 'lookup', input: { query: 'q' } },
        { type: 'usage', inputTokens: 3, outputTokens: 2 }, { type: 'finish', reason: 'tool-calls' }
      )
      if (providerCalls === 2) return stream(
        { type: 'text-delta', text: 'B' }, { type: 'usage', inputTokens: 4, outputTokens: 10 }, { type: 'finish', reason: 'length' }
      )
      return stream({ type: 'text-delta', text: 'C' }, { type: 'usage', inputTokens: 5, outputTokens: 2 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-tool-output-recovery', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'tool result' }))
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-tool-output-recovery', request: { messages: [{ role: 'user', content: 'answer with lookup' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, execute),
      history, maxModelTurns: 3, recoverOutputLimit: async () => ({ continuation: { role: 'user', content: 'continue the original answer' } })
    })

    expect(providerCalls).toBe(3)
    expect(execute).toHaveBeenCalledOnce()
    expect(result.text).toBe('ABC')
    expect(requests[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', toolCallId: 'read-before-truncation', content: 'tool result' }),
      expect.objectContaining({ role: 'user', content: 'continue the original answer' })
    ]))
  })

  it('fails after the bounded no-tool output recovery budget without completing the turn', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    const requests: Array<readonly CanonicalModelMessage[]> = []
    registry.register(route, { providerId: 'exhausted-text-output-provider', stream: (call) => {
      providerCalls += 1
      requests.push(call.request.messages)
      return stream({ type: 'usage', inputTokens: 1, outputTokens: 2 }, { type: 'finish', reason: 'length' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-exhausted-text-output', [])
    const permits = new InMemoryExecutionPermitStore()
    const recoverOutputLimit = vi.fn(async ({ attempt }: { attempt: number }) => attempt < 3
      ? { continuation: { role: 'user' as const, content: 'continue the original answer' } }
      : undefined)
    const onTurnFinished = vi.fn()
    const onOutputRecovery = vi.fn()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-exhausted-text-output', request: { messages: [{ role: 'user', content: 'answer' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 4, recoverOutputLimit, observer: { onTurnFinished, onOutputRecovery }
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_TOKEN_LIMIT_EXHAUSTED' })

    expect(providerCalls).toBe(3)
    expect(recoverOutputLimit).toHaveBeenCalledTimes(3)
    expect(onOutputRecovery.mock.calls.map(([recovery]) => (recovery as { willRetry: boolean }).willRetry)).toEqual([true, true, false])
    const emptyAssistantMessages = requests.slice(1).flatMap((messages) => messages.filter((message) => message.role === 'assistant' && (message.content === '' || Array.isArray(message.content) && message.content.length === 0)))
    expect(emptyAssistantMessages).toEqual([])
    expect(onTurnFinished).not.toHaveBeenCalled()
    expect((await history.read('inv-exhausted-text-output')).events.at(-1)?.kind).toBe('invocation-failed')
  })

  it('never dispatches truncated tool proposals and returns an error result before recovery', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      providerCalls += 1
      return providerCalls === 1
        ? stream({ type: 'tool-call', toolCallId: 'partial-tool', toolName: 'write_file', input: { path: 'partial' } }, { type: 'usage', inputTokens: 10, outputTokens: 10 }, { type: 'finish', reason: 'length' })
        : stream({ type: 'text-delta', text: 'recovered safely' }, { type: 'usage', inputTokens: 12, outputTokens: 5 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-truncated-tool', ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'should never execute' }))
    const sessionLedgerEvents: Array<{ kind: string; payload: Record<string, unknown> }> = []

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-truncated-tool', request: { messages: [{ role: 'user', content: 'write file' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async () => toolBinding,
      toolExecution: toolExecutionPort(permits, execute),
      history, maxModelTurns: 2,
      recoverOutputLimit: async () => ({ continuation: { role: 'user', content: 'retry with a complete call' }, retryLocation: { workDir: '/workspace', sessionId: 'session', createdAt: 1 }, retryTurnId: 'turn-1', retryStepId: 'step-1' }),
      sessionLedgerForNotDispatched: (_call, _reason, result) => ({ location: { workDir: '/workspace', sessionId: 'session', createdAt: 1 }, stepId: 'step-1', result }),
      observer: { onOutputRecovery: ({ sessionLedgerEvents: events }) => { sessionLedgerEvents.push(...events.map((event) => ({ kind: event.kind, payload: event.payload as Record<string, unknown> }))) } }
    })

    expect(execute).not.toHaveBeenCalled()
    expect(result.messages).toContainEqual(expect.objectContaining({ role: 'tool', toolCallId: 'partial-tool', isError: true }))
    const events = (await history.read('inv-truncated-tool')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'partial-tool', reason: 'MODEL_OUTPUT_TRUNCATED', sessionLedger: expect.objectContaining({ result: expect.objectContaining({ notExecutedReason: 'model_output_truncated' }) }) }) }))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'provider-retry-scheduled', payload: expect.objectContaining({ requestId: 'inv-truncated-tool:round:1', code: 'model_output_token_limit', sessionLedger: expect.objectContaining({ requestRetry: expect.objectContaining({ turnId: 'turn-1', stepId: 'step-1' }) }) }) }))
    expect(sessionLedgerEvents.map(({ kind }) => kind)).toEqual(['tool-call-not-dispatched', 'provider-retry-scheduled'])
  })

  it('closes truncated tool calls in History when the host output-recovery budget is exhausted', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      providerCalls += 1
      return stream({ type: 'tool-call', toolCallId: `truncated-${providerCalls}`, toolName: 'write_file', input: { path: 'partial' } }, { type: 'usage', inputTokens: 10, outputTokens: 10 }, { type: 'finish', reason: 'length' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-exhausted-output', ['write_file'])
    const permits = new InMemoryExecutionPermitStore()
    const prepareTool = vi.fn(async () => toolBinding)

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-exhausted-output', request: { messages: [{ role: 'user', content: 'write file' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }) } }),
      prepareTool, toolExecution: toolExecutionPort(permits, async () => ({ output: 'must not execute' })),
      history, maxModelTurns: 4,
      recoverOutputLimit: async ({ attempt }) => attempt < 3
        ? { continuation: { role: 'user', content: 'continue' }, toolCallErrorContent: 'truncated proposal was not executed' }
        : { toolCallErrorContent: 'recovery exhausted; proposal not executed' }
    })).rejects.toMatchObject({ code: 'MODEL_OUTPUT_TOKEN_LIMIT_EXHAUSTED' })

    expect(providerCalls).toBe(3)
    expect(prepareTool).not.toHaveBeenCalled()
    const events = (await history.read('inv-exhausted-output')).events
    expect(events.filter((event) => event.kind === 'tool-call-not-dispatched')).toHaveLength(3)
    expect(events.at(-1)?.kind).toBe('invocation-failed')
  })

  it('does not retry the provider when recovery transcript persistence fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () { throw new Error('provider disconnected') })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'transcript-compacted')) throw new Error('injected recovery History failure')
        return delegate.appendBatch(events, version)
      },
      read: (id: string) => delegate.read(id)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 1,
      recoverProviderAttempt: async ({ messages }) => ({ reasonCode: 'CONTEXT_OVERFLOW', messages })
    })).rejects.toThrow('injected recovery History failure')
    expect(providerStream).toHaveBeenCalledOnce()
  })

  it('rejects recovery that drops the required current user before retrying', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () { throw new Error('provider disconnected') })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const requiredUserMessage = { id: 'current', message: { role: 'user' as const, content: 'current question' } }
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', currentUserMessageId: 'current', requiredUserMessage,
      request: { messages: [requiredUserMessage.message], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      maxModelTurns: 1,
      recoverProviderAttempt: async () => ({ reasonCode: 'CONTEXT_OVERFLOW', messages: [] })
    })).rejects.toThrow('provider recovery omitted required user message')
    expect(providerStream).toHaveBeenCalledOnce()
  })

  it('honors cancellation while the host is preparing provider recovery before retry dispatch', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () { throw new Error('provider disconnected') })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const controller = new AbortController()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, signal: controller.signal },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 1,
      recoverProviderAttempt: async ({ messages }) => {
        controller.abort()
        return { reasonCode: 'CONTEXT_OVERFLOW', messages }
      }
    })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(providerStream).toHaveBeenCalledOnce()
    expect((await history.read('inv')).events.some((event) => event.kind === 'transcript-compacted')).toBe(false)
  })

  it('does not ask the host for another recovery after the single retry also fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () { throw new Error('provider remains unavailable') })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const recoverProviderAttempt = vi.fn(async ({ messages, error }: { messages: readonly CanonicalModelMessage[]; error?: unknown }) => error
      ? { reasonCode: 'CONTEXT_OVERFLOW', messages }
      : undefined)
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      maxModelTurns: 1, recoverProviderAttempt
    })).rejects.toThrow('provider remains unavailable')
    expect(providerStream).toHaveBeenCalledTimes(2)
    expect(recoverProviderAttempt).toHaveBeenCalledOnce()
  })

  it('lets the host discard a silent-overflow response before model History commit and retry once', async () => {
    const registry = new ModelProviderRegistry()
    const calls = vi.fn()
    registry.register(route, { providerId: 'fake', stream: () => {
      calls()
      return calls.mock.calls.length === 1
        ? stream({ type: 'usage', inputTokens: 80, outputTokens: 0, cacheReadInputTokens: 15, cacheCreationInputTokens: 6 }, { type: 'finish', reason: 'stop' })
        : stream({ type: 'text-delta', text: 'recovered answer' }, { type: 'usage', inputTokens: 70, outputTokens: 3 }, { type: 'finish', reason: 'stop' })
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const user = { role: 'user' as const, content: 'current question' }
    const recoverProviderAttempt = vi.fn(async ({ response, messages }: { response?: { usage: { inputTokens: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } }; messages: readonly CanonicalModelMessage[] }) =>
      response?.usage.cacheReadInputTokens === 15 ? { kind: 'retry' as const, reasonCode: 'SILENT_CONTEXT_OVERFLOW', messages } : undefined)
    const recordAttemptUsage = vi.fn()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [user], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 1, recoverProviderAttempt, recordProviderAttemptUsage: recordAttemptUsage
    })
    const events = (await history.read('inv')).events
    expect(result.text).toBe('recovered answer')
    expect(calls).toHaveBeenCalledTimes(2)
    expect(recoverProviderAttempt).toHaveBeenCalledTimes(2)
    expect(recordAttemptUsage).toHaveBeenNthCalledWith(1, expect.objectContaining({ attempt: 1, disposition: 'discarded', usage: expect.objectContaining({ inputTokens: 80, outputTokens: 0, cacheReadInputTokens: 15, cacheCreationInputTokens: 6 }) }))
    expect(recordAttemptUsage).toHaveBeenNthCalledWith(2, expect.objectContaining({ attempt: 2, disposition: 'completed', usage: expect.objectContaining({ inputTokens: 70, outputTokens: 3 }) }))
    expect(result.usage).toEqual({ inputTokens: 150, outputTokens: 3, cacheReadInputTokens: 15, cacheCreationInputTokens: 6 })
    const auditedUsage = events.filter((event) => event.kind === 'provider-attempt-result').reduce((total, event) => {
      const usage = (event.payload as { usage: { status: string; inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number } }).usage
      if (usage.status !== 'reported') return total
      return {
        inputTokens: total.inputTokens + (usage.inputTokens ?? 0),
        outputTokens: total.outputTokens + (usage.outputTokens ?? 0),
        cacheReadInputTokens: total.cacheReadInputTokens + (usage.cacheReadInputTokens ?? 0),
        cacheCreationInputTokens: total.cacheCreationInputTokens + (usage.cacheCreationInputTokens ?? 0)
      }
    }, { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 })
    expect(auditedUsage).toEqual(result.usage)
    expect(events.filter((event) => event.kind === 'transcript-compacted')).toHaveLength(1)
    expect(events.find((event) => event.kind === 'model-attempt-discarded')?.payload).toMatchObject({
      modelTurn: 1, attempt: 1, reasonCode: 'SILENT_CONTEXT_OVERFLOW', finishReason: 'stop', usage: expect.objectContaining({ inputTokens: 80, outputTokens: 0, cacheReadInputTokens: 15, cacheCreationInputTokens: 6 })
    })
    expect((events.find((event) => event.kind === 'model-response-committed')?.payload as { message: { content: string } }).message.content).toBe('recovered answer')
  })

  it('rejects a discarded silent-overflow response without committing it to model History', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'usage', inputTokens: 101, outputTokens: 0 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', [])
    const permits = new InMemoryExecutionPermitStore()
    const recordProviderAttemptUsage = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: async () => { throw new Error('unused') },
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'unused' })),
      history, maxModelTurns: 1,
      recordProviderAttemptUsage,
      recoverProviderAttempt: async () => ({ kind: 'reject', reasonCode: 'SILENT_CONTEXT_OVERFLOW_RETRY_LIMIT' })
    })).rejects.toMatchObject({ code: 'MODEL_ATTEMPT_RECOVERY_REJECTED' })
    const events = (await history.read('inv')).events
    expect(events.some((event) => event.kind === 'model-response-committed')).toBe(false)
    expect(events.find((event) => event.kind === 'model-attempt-discarded')?.payload).toMatchObject({ reasonCode: 'SILENT_CONTEXT_OVERFLOW_RETRY_LIMIT', usage: { inputTokens: 101 } })
    expect(recordProviderAttemptUsage).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'discarded', usage: expect.objectContaining({ inputTokens: 101, outputTokens: 0 }) }))
  })

  it('失败终态 observer 收到 denied，且 observer 异常不改变原始拒绝错误', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const observedFailure = vi.fn(() => { throw new Error('observer failure') })
    const diagnostic = vi.fn()
    const history = new MemoryHistory()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: async (_call, stage) => ({ ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'must not run' })),
      history, maxModelTurns: 2,
      observer: { onTurnFailed: observedFailure, onObservationError: diagnostic }
    })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
    expect(observedFailure).toHaveBeenCalledWith(expect.objectContaining({ status: 'denied', error: expect.objectContaining({ code: 'TOOL_DENIED' }) }))
    expect(diagnostic).toHaveBeenCalledWith(expect.objectContaining({ message: 'observer failure' }), 'turn-failed')
    expect((await history.read('inv')).events.at(-1)?.payload).toEqual({
      status: 'denied', reason: 'POLICY_DENY', usage: { type: 'usage', inputTokens: 1, outputTokens: 1 }
    })
  })

  it('History not-dispatched 写入失败时仍清理 prepared state，且清理异常不遮蔽持久化错误', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const delegate = new MemoryHistory()
    const history = {
      appendBatch: async (events: readonly HistoryEvent[], version: number) => {
        if (events.some((event) => event.kind === 'tool-call-not-dispatched')) throw new Error('injected not-dispatched history failure')
        return delegate.appendBatch(events, version)
      },
      read: (id: string) => delegate.read(id)
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const discardError = new Error('injected prepared cleanup failure')
    const discarded = vi.fn(async () => { throw discardError })
    const observerError = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: async (_call, stage) => ({ ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      discardPreparedTool: discarded,
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'must not run' })),
      history, maxModelTurns: 2,
      observer: { onObservationError: observerError }
    })).rejects.toThrow('injected not-dispatched history failure')
    expect(discarded).toHaveBeenCalledOnce()
    expect(observerError).toHaveBeenCalledWith(discardError, 'prepared-tool-discard')
  })

  it('consumes a host-committed first response once and continues with the SDK provider loop', async () => {
    const registry = new ModelProviderRegistry()
    const firstProviderStream = vi.fn(() => stream({ type: 'text-delta', text: 'must not request first response again' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }))
    const nextProviderStream = vi.fn(() => stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'stop' }))
    registry.register(route, { providerId: 'fake', stream: (call) => call.request.messages.length === 1 ? firstProviderStream() : nextProviderStream() })
    const history = new MemoryHistory()
    const writer = new InvocationHistoryWriter(history, { invocationId: 'host-seeded', turnId: 'turn-seeded' })
    const userMessage = { role: 'user' as const, content: 'hello' }
    const truncatedJustification = 'x'.repeat(2_000)
    const committedShellInput = { command: 'pwd', justification: truncatedJustification, _justificationTruncated: true }
    const assistantMessage = { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'starting' }], toolCalls: [{ id: 'host-seeded-tool', name: 'lookup', input: { query: 'q' } }, { id: 'host-seeded-shell', name: 'run_shell', input: committedShellInput }] }
    await writer.append([
      { kind: 'invocation-context-committed', payload: { messages: [userMessage] } },
      { kind: 'model-response-committed', payload: { message: assistantMessage, finishReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } } }
    ])
    const permits = new InMemoryExecutionPermitStore()
    const capabilities = new CapabilityRegistry()
    capabilities.define('host-seeded', ['lookup', 'run_shell'])
    const preparedInputs: Record<string, unknown>[] = []
    const dispatchedInputs: Record<string, unknown>[] = []
    const ports = {
      registry, routeId: route.routeId, invocationId: 'host-seeded', turnId: 'turn-seeded', history,
      request: { messages: [userMessage], maxTokens: 80 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call: { invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown> }, stage: { kind: 'initial' | 'recheck' }) => {
        preparedInputs.push(call.input)
        return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }
      },
      toolExecution: toolExecutionPort(permits, async (call) => {
        dispatchedInputs.push((call as typeof call & { input: Record<string, unknown> }).input)
        return { output: 'tool result' }
      }), maxModelTurns: 2
    }
    const host: AgentTurnHost = { createPorts: async () => ports }
    const observedChunks: unknown[] = []
    const committedResponses: unknown[] = []
    const result = await runHostedAgentTurn({
      host, invocationId: 'host-seeded', turnId: 'turn-seeded', routeId: route.routeId,
      request: { messages: [userMessage], maxTokens: 80 },
      observer: {
        onModelChunk: (chunk) => { observedChunks.push(chunk) },
        onModelResponseCommitted: (response) => { committedResponses.push(response) }
      },
      initialResponse: { message: assistantMessage, finishReason: 'tool-calls', usage: { type: 'usage', inputTokens: 1, outputTokens: 1 }, historyCommitted: true }
    })
    const snapshot = await history.read('host-seeded')
    expect(result.text).toBe('startingdone')
    expect(firstProviderStream).not.toHaveBeenCalled()
    expect(nextProviderStream).toHaveBeenCalledOnce()
    expect(preparedInputs).toContainEqual(committedShellInput)
    expect(dispatchedInputs).toContainEqual(committedShellInput)
    expect(observedChunks).toEqual([
      { type: 'text-delta', text: 'done' },
      { type: 'usage', inputTokens: 2, outputTokens: 1 }
    ])
    expect(committedResponses).toHaveLength(2)
    expect(snapshot.events.filter((event) => event.kind === 'model-response-committed')).toHaveLength(2)
    expect(snapshot.events.filter((event) => event.kind === 'model-response-committed').map((event) => (event.payload as { message: unknown }).message))
      .toEqual([assistantMessage, { role: 'assistant', content: 'done' }])
  })

  it('trusts the host commit handoff without rereading and comparing the full History response', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream({ type: 'text-delta', text: 'unused' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const seedEvents = [
      { kind: 'invocation-context-committed', payload: { messages: [{ role: 'user', content: 'hello' }] } },
      { kind: 'model-response-committed', payload: { message: { role: 'assistant', content: 'different response' }, finishReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3 } } }
    ] as const
    for (const invocationId of ['host-seeded-mismatch', 'host-seeded-mismatch-finish', 'host-seeded-finish-mismatch', 'host-seeded-usage-mismatch', 'host-seeded-history-mismatch', 'host-seeded-response-mismatch']) {
      const writer = new InvocationHistoryWriter(history, { invocationId, turnId: 'turn-seeded' })
      await writer.append(seedEvents)
    }
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'should not execute' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('host-seeded-mismatch', ['lookup'])
    const host: AgentTurnHost = { createPorts: async ({ invocationId, turnId, routeId, request }) => ({
      registry, routeId, invocationId, ...(turnId ? { turnId } : {}), request, history,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2
    }) }

    await expect(runHostedAgentTurn({
      host, invocationId: 'host-seeded-mismatch', turnId: 'turn-seeded', routeId: route.routeId,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 80 },
      initialResponse: { message: { role: 'assistant', content: 'committed by host' }, finishReason: 'stop', usage: { type: 'usage', inputTokens: 1, outputTokens: 1 }, historyCommitted: true }
    })).resolves.toMatchObject({ text: 'committed by host' })
    await expect(runHostedAgentTurn({
      host, invocationId: 'host-seeded-mismatch-finish', turnId: 'turn-seeded', routeId: route.routeId,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 80 },
      initialResponse: { message: { role: 'assistant', toolCalls: [{ id: 'seed-tool', name: 'lookup', input: { query: 'q' } }] }, finishReason: 'stop', usage: { type: 'usage', inputTokens: 1, outputTokens: 1 }, historyCommitted: true }
    })).rejects.toThrow('model finish reason does not match tool calls')
    await expect(runHostedAgentTurn({
      host, invocationId: 'host-seeded-usage-mismatch', turnId: 'turn-seeded', routeId: route.routeId,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 80 },
      initialResponse: { message: { role: 'assistant', content: 'answer' }, finishReason: 'stop', usage: { type: 'usage', inputTokens: -1, outputTokens: 1 }, historyCommitted: true }
    })).rejects.toThrow('host-committed model response has invalid usage')
    expect(execute).not.toHaveBeenCalled()
    expect(providerStream).not.toHaveBeenCalled()
  })

  it('refuses to re-dispatch a committed proposal after History already records tool start', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream({ type: 'text-delta', text: 'unused' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const writer = new InvocationHistoryWriter(history, { invocationId: 'host-seeded-started', turnId: 'turn-seeded' })
    const userMessage = { role: 'user' as const, content: 'hello' }
    const assistantMessage = { role: 'assistant' as const, toolCalls: [{ id: 'already-started', name: 'lookup', input: { query: 'q' } }] }
    await writer.append([
      { kind: 'invocation-context-committed', payload: { messages: [userMessage] } },
      { kind: 'model-response-committed', payload: { message: assistantMessage, finishReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1 } } },
      { kind: 'tool-call-started', payload: { toolCallId: 'already-started', toolName: 'lookup' } }
    ])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'duplicate side effect' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('host-seeded-started-inv', ['lookup'])
    const host: AgentTurnHost = { createPorts: async ({ invocationId, turnId, routeId, request }) => ({
      registry, routeId, invocationId, turnId, request, history,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2
    }) }

    await expect(runHostedAgentTurn({
      host, invocationId: 'host-seeded-started-inv', turnId: 'turn-seeded', routeId: route.routeId,
      request: { messages: [userMessage], maxTokens: 80 },
      initialResponse: { message: assistantMessage, finishReason: 'tool-calls', usage: { type: 'usage', inputTokens: 1, outputTokens: 1 }, historyCommitted: true }
    })).rejects.toThrow('host-committed model response is not the latest History event')
    expect(execute).not.toHaveBeenCalled()
    expect(providerStream).not.toHaveBeenCalled()
  })

  it('runs hosted tool authorization through invocation-scoped initial and recheck policy resolutions', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream({ type: 'tool-call', toolCallId: 'hosted-dynamic', toolName: 'lookup', input: { query: 'q' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const capabilities = new CapabilityRegistry()
    capabilities.define('hosted-dynamic-inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const policyBindings: string[] = []
    const execute = vi.fn(async () => ({ output: 'result' }))
    const host: AgentTurnHost = {
      createPorts: async ({ invocationId, routeId, request }) => ({
        registry, routeId, invocationId,
        request,
        safetyGate: new SafetyGate({
          capabilities,
          permitStore: permits,
          resolvePolicy: (binding) => ({ evaluate: async (current) => {
            policyBindings.push(`${binding.phase}:${current.phase}:${current.toolCallId}`)
            return { kind: 'allow', authorizationVersion: current.authorizationVersion }
          } })
        }),
        prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
        toolExecution: toolExecutionPort(permits, execute),
        maxModelTurns: 2
      })
    }

    const result = await runHostedAgentTurn({ host, invocationId: 'hosted-dynamic-inv', routeId: route.routeId, request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 50 } })
    expect(result.text).toBe('done')
    expect(policyBindings).toEqual(['initial-compat:initial-compat:hosted-dynamic', 'recheck:recheck:hosted-dynamic'])
    expect(execute).toHaveBeenCalledOnce()
  })

  it('fails closed when the hosted policy resolver denies during recheck', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'hosted-recheck-deny', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 },
      { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('hosted-recheck-deny-inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not execute' }))
    const phases: string[] = []
    const host: AgentTurnHost = {
      createPorts: async ({ invocationId, routeId, request }) => ({
        registry, routeId, invocationId,
        request,
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, resolvePolicy: () => ({ evaluate: async (current) => {
          phases.push(current.phase)
          return current.phase === 'initial-compat'
            ? { kind: 'allow', authorizationVersion: current.authorizationVersion }
            : { kind: 'deny', reasonCode: 'POLICY_DENY' }
        } }) }),
        prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
        toolExecution: toolExecutionPort(permits, execute),
        maxModelTurns: 2
      })
    }

    await expect(runHostedAgentTurn({ host, invocationId: 'hosted-recheck-deny-inv', routeId: route.routeId, request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 50 } }))
      .rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
    expect(phases).toEqual(['initial-compat', 'recheck'])
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps accepted responses in the transcript when the turn-boundary host does not compact', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream({ type: 'tool-call', toolCallId: 'tc-boundary-noop', toolName: 'lookup', input: { query: 'q' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    let secondRequest: unknown[] = []
    registry.register(route, { providerId: 'fake', stream: (call) => {
      if (secondRequest.length) return rounds.shift()!
      if (rounds.length === 1) secondRequest = [...call.request.messages]
      return rounds.shift()!
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'result' })), maxModelTurns: 2,
      planContextReplacement: async () => undefined
    })
    expect(secondRequest).toContainEqual({ role: 'assistant', toolCalls: [{ id: 'tc-boundary-noop', name: 'lookup', input: { query: 'q' } }] })
    expect(result.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' })
  })

  it('runs turn-boundary planning after a committed tool response and before dispatch', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream({ type: 'tool-call', toolCallId: 'tc-boundary', toolName: 'lookup', input: { query: 'q' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: (call) => { requestMessages.push([...call.request.messages]); return rounds.shift()! } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const order: string[] = []
    const requestMessages: unknown[][] = []
    let boundaryCount = 0

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 100 },
      history,
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => { order.push('tool'); return { output: 'result' } }),
      maxModelTurns: 2,
      planContextReplacement: async ({ phase }) => {
        if (phase !== 'turn-boundary') return
        boundaryCount += 1
        if (boundaryCount > 1) return
        order.push('boundary')
        const state = await history.read('inv')
        expect(state.events.at(-1)?.kind).toBe('model-response-committed')
        const checkpointMessage = { id: 'boundary-checkpoint', role: 'user' as const, content: 'compacted input' }
        return {
          historyPayload: {
            checkpoint: { compactionId: 'test-compaction', replayIdentity: 'boundary-checkpoint-identity' },
            sessionLedger: { summary: { candidate: { checkpointMessage, checkpointReplayIdentity: 'boundary-checkpoint-identity' } } }
          },
          messages: [checkpointMessage, { role: 'assistant' as const, toolCalls: [{ id: 'tc-boundary', name: 'lookup', input: { query: 'q' } }] }]
        }
      }
    })
    expect(order.slice(0, 2)).toEqual(['boundary', 'tool'])
    expect(requestMessages[1]).toEqual([
      { role: 'user', id: 'boundary-checkpoint', content: 'compacted input' },
      { role: 'assistant', toolCalls: [{ id: 'tc-boundary', name: 'lookup', input: { query: 'q' } }] },
      { role: 'tool', toolCallId: 'tc-boundary', content: 'result', isError: false }
    ])
    expect((await history.read('inv')).events.map(({ kind }) => kind)).toContain('transcript-compacted')
  })

  it('passes current-user identity bindings to the host before turn-boundary compaction', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const requiredUserMessage = { id: 'user-current', message: { role: 'user' as const, content: 'current request' } }
    const planner = vi.fn(async () => undefined)
    const permits = new InMemoryExecutionPermitStore()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', currentUserMessageId: requiredUserMessage.id, requiredUserMessage,
      request: { messages: [{ role: 'user', content: 'current request' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), maxModelTurns: 1, planContextReplacement: planner
    })
    expect(planner).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'turn-boundary', currentUserMessageId: 'user-current', requiredUserMessage
    }))
  })

  it('rejects turn-boundary compaction that drops a pending tool proposal before execution', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-dropped', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not run' }))
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      planContextReplacement: async ({ phase }) => phase === 'turn-boundary' ? ({ messages: [{ role: 'user', content: 'compacted without the tool call' }] }) : undefined
    })).rejects.toThrow(/pending tool proposal/i)
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps a committed compaction before an ordinary provider failure', async () => {
    const backing = new MemoryHistory()
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'compact-then-fail', stream: () => {
      providerCalls += 1
      if (providerCalls > 1) throw new Error('provider disconnected after compaction')
      return stream(
        { type: 'tool-call', toolCallId: 'tc-compact-then-fail', toolName: 'lookup', input: { query: 'q' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      )
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('compact-then-fail', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'compact-then-fail', history: backing,
      request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'done' }))), maxModelTurns: 3,
      contextProjectionCommitter: async () => {},
      planContextReplacement: async ({ phase, messages }) => phase === 'turn-boundary' ? ({
        messages,
        historyPayload: { checkpoint: { compactionId: 'failure-compaction', replayIdentity: 'failure-compaction-identity' } }
      }) : undefined
    })).rejects.toThrow('provider disconnected after compaction')

    const events = (await backing.read('compact-then-fail')).events
    expect(events.map(({ kind }) => kind)).toContain('transcript-compacted')
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
    expect(events.findIndex(({ kind }) => kind === 'transcript-compacted')).toBeLessThan(events.findIndex(({ kind }) => kind === 'invocation-failed'))
  })

  it('does not dispatch tools when compacted transcript persistence fails', async () => {
    const registry = new ModelProviderRegistry()
    const history = new MemoryHistory()
    const originalAppend = history.appendBatch.bind(history)
    vi.spyOn(history, 'appendBatch').mockImplementation(async (events, version) => {
      if (events.some((event) => event.kind === 'transcript-compacted')) throw new Error('injected compaction history failure')
      return originalAppend(events, version)
    })
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-compact-fail', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not run' }))

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history,
      request: { messages: [{ role: 'user', content: 'find' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      planContextReplacement: async ({ phase }) => {
        if (phase !== 'turn-boundary') return
        const checkpointMessage = { id: 'compact-fail-checkpoint', role: 'user' as const, content: 'compacted' }
        return {
          historyPayload: {
            checkpoint: { compactionId: 'test-compaction', replayIdentity: 'compact-fail-checkpoint-identity' },
            sessionLedger: { summary: { candidate: { checkpointMessage, checkpointReplayIdentity: 'compact-fail-checkpoint-identity' } } }
          },
          messages: [checkpointMessage, { role: 'assistant', toolCalls: [{ id: 'tc-compact-fail', name: 'lookup', input: { query: 'q' } }] }]
        }
      }
    })).rejects.toThrow('injected compaction history failure')
    expect(execute).not.toHaveBeenCalled()
  })

  it('serializes SDK tool calls that share a host resource key', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream(
        { type: 'tool-call', toolCallId: 'tc-first', toolName: 'write', input: { path: 'shared.txt', content: 'first' } },
        { type: 'tool-call', toolCallId: 'tc-second', toolName: 'write', input: { path: 'shared.txt', content: 'second' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['write'])
    const permits = new InMemoryExecutionPermitStore()
    let active = 0
    let maximumActive = 0
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async () => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
        return { output: 'ok' }
      }
    })
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'write twice' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2,
      resourceLocks: new ResourceLockRegistry(), toolResourceKeys: () => ['workspace:/project/shared.txt']
    })
    expect(maximumActive).toBe(1)
  })

  it('dispatches same-response tools concurrently and rebuilds their results in provider order', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream(
        { type: 'tool-call', toolCallId: 'tc-slow', toolName: 'lookup', input: { query: 'slow' } },
        { type: 'tool-call', toolCallId: 'tc-fast', toolName: 'lookup', input: { query: 'fast' } },
        { type: 'tool-call', toolCallId: 'tc-medium', toolName: 'lookup', input: { query: 'medium' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    const modelMessages: unknown[][] = []
    registry.register(route, { providerId: 'fake', stream: (call) => { modelMessages.push([...call.request.messages]); return rounds.shift()! } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const observerFinishedIds: string[] = []
    const observerSawCommitted: boolean[] = []
    let active = 0
    let maximumActive = 0
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        await new Promise((resolve) => setTimeout(resolve, call.input.query === 'slow' ? 25 : call.input.query === 'medium' ? 5 : 1))
        active -= 1
        return { output: `${call.input.query}-result` }
      }
    })
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'run tools' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2, history,
      resourceLocks: new ResourceLockRegistry(),
      toolResourceKeys: (call) => [`workspace:/project/${String(call.input.query)}.txt`],
      observer: { onToolFinished: async (call) => {
        observerFinishedIds.push(call.toolCallId)
        const snapshot = await history.read('inv')
        observerSawCommitted.push(snapshot.events.some(({ kind, payload }) => kind === 'tool-call-finished' && (payload as { toolCallId?: string }).toolCallId === call.toolCallId))
      } }
    })
    expect(maximumActive).toBe(2)
    expect(modelMessages[1]?.filter((message) => (message as { role?: string }).role === 'tool')).toEqual([
      { role: 'tool', toolCallId: 'tc-slow', content: 'slow-result', isError: false },
      { role: 'tool', toolCallId: 'tc-fast', content: 'fast-result', isError: false },
      { role: 'tool', toolCallId: 'tc-medium', content: 'medium-result', isError: false }
    ])
    const finished = (await history.read('inv')).events.filter(({ kind }) => kind === 'tool-call-finished')
    expect(finished.map((event) => (event.payload as { toolCallId: string }).toolCallId)).toEqual(['tc-fast', 'tc-medium', 'tc-slow'])
    expect(observerFinishedIds).toEqual(['tc-fast', 'tc-medium', 'tc-slow'])
    expect(observerSawCommitted).toEqual([true, true, true])
  })

  it('serializes SDK tool calls that share a host resource key', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream(
        { type: 'tool-call', toolCallId: 'tc-first', toolName: 'write', input: { path: 'shared.txt', content: 'first' } },
        { type: 'tool-call', toolCallId: 'tc-second', toolName: 'write', input: { path: 'shared.txt', content: 'second' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['write'])
    const permits = new InMemoryExecutionPermitStore()
    let active = 0
    let maximumActive = 0
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async () => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
        return { output: 'ok' }
      }
    })
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'write twice' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2,
      resourceLocks: new ResourceLockRegistry(), toolResourceKeys: () => ['workspace:/project/shared.txt']
    })
    expect(maximumActive).toBe(1)
  })

  it('rechecks facts only after acquiring a queued tool resource lock', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream(
        { type: 'tool-call', toolCallId: 'tc-lock-owner', toolName: 'write', input: { path: 'shared.txt' } },
        { type: 'tool-call', toolCallId: 'tc-lock-waiter', toolName: 'write', input: { path: 'shared.txt' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['write'])
    const permits = new InMemoryExecutionPermitStore()
    let ownerStarted!: () => void
    let waiterPrepared!: () => void
    let releaseOwner!: () => void
    const ownerStartedPromise = new Promise<void>((resolve) => { ownerStarted = resolve })
    const waiterPreparedPromise = new Promise<void>((resolve) => { waiterPrepared = resolve })
    const ownerReleasePromise = new Promise<void>((resolve) => { releaseOwner = resolve })
    let ownerSettled = false
    let waiterRecheckedAfterOwner = false
    let executorCalls = 0
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        executorCalls += 1
        ownerStarted()
        await ownerReleasePromise
        ownerSettled = true
        return { output: call.toolCallId }
      }
    })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'write shared' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => {
        if (call.toolCallId === 'tc-lock-waiter' && stage.kind === 'initial') waiterPrepared()
        if (call.toolCallId === 'tc-lock-waiter' && stage.kind === 'recheck') waiterRecheckedAfterOwner = ownerSettled
        return {
          ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName,
          factsDigest: call.toolCallId === 'tc-lock-waiter' && stage.kind === 'recheck' ? 'changed-facts' : 'facts',
          phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck'
        }
      },
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2,
      resourceLocks: new ResourceLockRegistry(), toolResourceKeys: () => ['workspace:/project/shared.txt']
    })
    await ownerStartedPromise
    await waiterPreparedPromise
    releaseOwner()
    await expect(turn).rejects.toThrow('STALE_AUTHORIZATION')
    expect(waiterRecheckedAfterOwner).toBe(true)
    expect(executorCalls).toBe(1)
  })

  it('commits executor error results and replays them to the next model turn without failing the invocation', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream(
        { type: 'tool-call', toolCallId: 'tc-error-result', toolName: 'lookup', input: { query: 'missing' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      ),
      stream({ type: 'text-delta', text: 'I can recover.' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    const requests: unknown[][] = []
    registry.register(route, { providerId: 'fake', stream: (call) => { requests.push([...call.request.messages]); return rounds.shift()! } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history,
      request: { messages: [{ role: 'user', content: 'find it' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: { errorCode: 'NOT_FOUND' }, replayContent: 'record not found', isError: true })),
      maxModelTurns: 2
    })
    const toolMessage = requests[1]?.find((message) => (message as { role?: string }).role === 'tool')
    expect(toolMessage).toEqual({ role: 'tool', toolCallId: 'tc-error-result', content: 'record not found', isError: true })
    const events = (await history.read('inv')).events
    expect(events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({
      success: false, result: { errorCode: 'NOT_FOUND' }, replayContent: 'record not found', isError: true
    })
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-completed' })
  })

  it('settles dispatch-after timeout as unknown, completes the batch, and returns every slot without retrying', async () => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    const requests: CanonicalModelMessage[][] = []
    registry.register(route, { providerId: 'fake', stream: (call) => {
      modelCalls += 1
      requests.push(structuredClone(call.request.messages) as CanonicalModelMessage[])
      if (modelCalls > 1) return stream({ type: 'text-delta', text: 'recovered with the complete batch' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
      return stream(
        { type: 'tool-call', toolCallId: 'tc-success', toolName: 'lookup', input: { query: 'success' } },
        { type: 'tool-call', toolCallId: 'tc-timeout', toolName: 'lookup', input: { query: 'timeout' } },
        { type: 'tool-call', toolCallId: 'tc-queued-1', toolName: 'lookup', input: { query: 'queued-1' } },
        { type: 'tool-call', toolCallId: 'tc-queued-2', toolName: 'lookup', input: { query: 'queued-2' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      )
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const started: string[] = []
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        started.push(call.toolCallId)
        if (call.input.query === 'timeout') throw new Error('network timeout')
        return { output: 'confirmed success' }
      }
    })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2, toolResourceKeys: () => []
    })
    expect(result.text).toBe('recovered with the complete batch')
    expect(modelCalls).toBe(2)
    expect(started).toEqual(['tc-success', 'tc-timeout'])
    expect(requests[1]?.filter((message) => message.role === 'tool').map((message) => [message.toolCallId, message.isError])).toEqual([
      ['tc-success', false], ['tc-timeout', true], ['tc-queued-1', true], ['tc-queued-2', true]
    ])
    const events = (await history.read('inv')).events
    expect(events.filter(({ kind }) => kind === 'tool-call-finished')).toHaveLength(2)
    expect(events.filter(({ kind }) => kind === 'tool-call-not-dispatched')).toHaveLength(2)
    expect(events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('drains in-flight unknown results after a denial and leaves queued tools undispatched', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-denied', toolName: 'lookup', input: { query: 'deny' } },
      { type: 'tool-call', toolCallId: 'tc-uncertain', toolName: 'lookup', input: { query: 'uncertain' } },
      { type: 'tool-call', toolCallId: 'tc-queued', toolName: 'lookup', input: { query: 'queued' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    let releaseUncertain!: () => void
    const uncertainGate = new Promise<void>((resolve) => { releaseUncertain = resolve })
    const started: string[] = []
    const dispatchDiagnostics: Array<{ modelTurn: number; reason: string; attemptedCount: number; undispatchedToolCallIds: readonly string[] }> = []
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        started.push(call.toolCallId)
        if (call.input.query === 'uncertain') {
          await uncertainGate
          throw new Error('dispatch outcome unknown')
        }
        return { output: 'unexpected dispatch' }
      }
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
      if (binding.toolCallId === 'tc-denied') {
        await vi.waitFor(() => expect(started).toContain('tc-uncertain'))
        return { kind: 'deny', reasonCode: 'POLICY_DENY' }
      }
      return { kind: 'allow', authorizationVersion: binding.authorizationVersion }
    } } })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
      safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2, toolResourceKeys: () => [],
      observer: { onDispatchStoppedWithPending: (event) => { dispatchDiagnostics.push(event) } }
    })
    await vi.waitFor(async () => expect((await history.read('inv')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-denied' }) })))
    expect(started).toEqual(['tc-uncertain'])
    releaseUncertain()
    await expect(turn).rejects.toThrow('tool call denied: POLICY_DENY')
    expect(started).toEqual(['tc-uncertain'])
    const events = (await history.read('inv')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-queued', reason: 'TURN_STOPPED_BEFORE_DISPATCH' }) }))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({ toolCallId: 'tc-uncertain', executionOutcome: 'unknown-after-dispatch' }) }))
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { status: 'denied', reason: 'POLICY_DENY' } })
    expect(dispatchDiagnostics).toEqual([{ modelTurn: 1, reason: 'ToolExecutionAfterDispatchError', attemptedCount: 2, undispatchedToolCallIds: ['tc-queued'] }])
  })

  it('resumes queued dispatch after a denial once all in-flight work settles', async () => {
    const registry = new ModelProviderRegistry()
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1
        ? stream(
          { type: 'tool-call', toolCallId: 'tc-denied', toolName: 'lookup', input: { query: 'deny' } },
          { type: 'tool-call', toolCallId: 'tc-slow', toolName: 'lookup', input: { query: 'slow' } },
          { type: 'tool-call', toolCallId: 'tc-queued', toolName: 'lookup', input: { query: 'queued' } },
          { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
        )
        : stream({ type: 'text-delta', text: 'recovered' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('resume', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
    const started: string[] = []
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        started.push(call.toolCallId)
        if (call.input.query === 'slow') await slowGate
        return { output: call.toolCallId }
      }
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
      if (binding.toolCallId === 'tc-denied') {
        await vi.waitFor(() => expect(started).toContain('tc-slow'))
        return { kind: 'deny', reasonCode: 'POLICY_DENY' }
      }
      return { kind: 'allow', authorizationVersion: binding.authorizationVersion }
    } } })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'resume', history, request: { messages: [], maxTokens: 100 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2, toolResourceKeys: () => [], returnDeniedToolsToModel: true
    })
    await vi.waitFor(async () => expect((await history.read('resume')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-denied' }) })))
    expect(started).toEqual(['tc-slow'])
    releaseSlow()
    await expect(turn).resolves.toMatchObject({ text: 'recovered' })
    expect(started).toEqual(['tc-slow', 'tc-queued'])
    const snapshot = await history.read('resume')
    expect(snapshot.events.filter(({ kind }) => kind === 'tool-call-finished')).toHaveLength(2)
    expect(snapshot.events.filter(({ kind }) => kind === 'tool-call-not-dispatched').map(({ payload }) => (payload as { toolCallId: string }).toolCallId)).toEqual(['tc-denied'])
  })

  it('holds a multi-worker drain barrier until every claimed worker settles after an unknown result', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      ...['deny', 'slow-a', 'slow-b', 'queued-a', 'queued-b'].map((query) => ({ type: 'tool-call' as const, toolCallId: `tc-${query}`, toolName: 'lookup', input: { query } })),
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('barrier', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    let releaseA!: () => void
    let releaseB!: () => void
    const gateA = new Promise<void>((resolve) => { releaseA = resolve })
    const gateB = new Promise<void>((resolve) => { releaseB = resolve })
    const started: string[] = []
    const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (call) => {
        started.push(call.toolCallId)
        if (call.input.query === 'slow-a') { await gateA; return { output: 'a' } }
        if (call.input.query === 'slow-b') { await gateB; throw new Error('fatal b') }
        throw new Error(`unexpected execution: ${call.toolCallId}`)
      }
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
      if (binding.toolCallId === 'tc-deny') {
        await vi.waitFor(() => expect(started).toContain('tc-slow-b'))
        return { kind: 'deny', reasonCode: 'POLICY_DENY' }
      }
      return { kind: 'allow', authorizationVersion: binding.authorizationVersion }
    } } })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'barrier', history, request: { messages: [], maxTokens: 100 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 3, toolResourceKeys: () => []
    })
    await vi.waitFor(async () => expect((await history.read('barrier')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-deny' }) })))
    expect(started).toEqual(['tc-slow-a', 'tc-slow-b'])
    releaseA()
    await Promise.resolve()
    expect(started).toEqual(['tc-slow-a', 'tc-slow-b'])
    releaseB()
    await expect(turn).rejects.toThrow('tool call denied: POLICY_DENY')
    expect(started).toEqual(['tc-slow-a', 'tc-slow-b'])
    const events = (await history.read('barrier')).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({ toolCallId: 'tc-slow-b', executionOutcome: 'unknown-after-dispatch' }) }))
    expect(events.filter(({ kind }) => kind === 'tool-call-not-dispatched').map(({ payload }) => (payload as { toolCallId: string }).toolCallId)).toEqual(['tc-deny', 'tc-queued-a', 'tc-queued-b'])
  })

  it('preserves the primary turn error when writing the failed terminal history also fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'partial' }) })
    const persisted: HistoryEvent[] = []
    const appendBatch = vi.fn(async (events: readonly HistoryEvent[]) => {
      if (events.some(({ kind }) => kind === 'invocation-failed')) throw new Error('history unavailable')
      persisted.push(...structuredClone(events))
      return { version: persisted.length, duplicate: false }
    })
    const history = {
      read: vi.fn(async () => ({ invocationId: 'inv', version: persisted.length, schemaVersion: 1, events: structuredClone(persisted) })),
      appendBatch
    }
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })).rejects.toMatchObject({ code: 'INVALID_MODEL_STREAM' })
    expect(history.appendBatch).toHaveBeenCalledTimes(4)
  })

  it('fails closed and withholds turn completion when recording invocation completion fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const historyEvents: HistoryEvent[] = []
    const history = {
      read: vi.fn(async () => ({ invocationId: 'inv', version: historyEvents.length, schemaVersion: 1, events: structuredClone(historyEvents) })),
      appendBatch: vi.fn(async (events: readonly HistoryEvent[], expectedVersion: number) => {
        if (events.some(({ kind }) => kind === 'invocation-completed')) throw new Error('history unavailable')
        if (expectedVersion !== historyEvents.length) throw new Error('stale history version')
        historyEvents.push(...structuredClone(events))
        return { version: historyEvents.length, duplicate: false }
      })
    }
    const onTurnFinished = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history,
      observer: { onTurnFinished }
    })).rejects.toThrow('history append failed (invocation-completed): history unavailable')
    expect(onTurnFinished).not.toHaveBeenCalled()
    expect(historyEvents.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('marks output projection failure interrupted and does not commit a completed History terminal', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const history = new MemoryHistory()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'output-projection-fails', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history,
      observer: { onTurnOutputReady: async () => { throw new Error('assistant checkpoint unavailable') } }
    })).rejects.toThrow('host response projection failed: assistant checkpoint unavailable')
    expect((await history.read('output-projection-fails')).events.at(-1)).toMatchObject({
      kind: 'invocation-interrupted', payload: { reason: 'host-projection-failed' }
    })
  })

  it('marks the turn interrupted when a dispatched tool result cannot be persisted', async () => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelCalls += 1
      return stream(
        { type: 'tool-call', toolCallId: 'tc-unknown', toolName: 'lookup', input: { query: 'weather' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 },
        { type: 'finish', reason: 'tool-calls' }
      )
    } })
    const persisted: Array<{ kind: HistoryEvent['kind']; payload: unknown }> = []
    const history = {
      read: vi.fn(async () => ({ invocationId: 'inv', version: persisted.length, schemaVersion: 1, events: persisted.map((event, index) => ({
        ...event, invocationId: 'inv', turnId: 'turn', eventId: `e${index + 1}`, idempotencyKey: `i${index + 1}`, sequence: index + 1, schemaVersion: 1
      })) })),
      appendBatch: vi.fn(async (events: readonly HistoryEvent[]) => {
        if (events.some(({ kind }) => kind === 'tool-call-finished')) throw new Error('history write failed after dispatch')
        persisted.push(...events)
        return { version: persisted.length, duplicate: false }
      })
    }
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const executed = vi.fn(async () => ({ output: 'side effect completed' }))

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, executed), maxModelTurns: 2, history
    })).rejects.toThrow('history write failed after dispatch')

    expect(executed).toHaveBeenCalledOnce()
    expect(modelCalls).toBe(1)
    expect(persisted.map(({ kind }) => kind)).toEqual(['invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'tool-call-started', 'invocation-interrupted'])
    expect(persisted.at(-1)?.payload).toMatchObject({ status: 'interrupted', reason: 'unknown-after-dispatch' })
  })

  it('marks executor errors after dispatch as unknown and gives the result to the next model turn without retrying', async () => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelCalls += 1
      if (modelCalls > 1) return stream({ type: 'text-delta', text: 'I will not repeat the uncertain call.' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
      return stream(
        { type: 'tool-call', toolCallId: 'tc-executor-error', toolName: 'lookup', input: { query: 'weather' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 },
        { type: 'finish', reason: 'tool-calls' }
      )
    } })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const executed = vi.fn(async () => { throw new Error('executor failed after partial side effect') })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, executed), maxModelTurns: 2, history
    })).resolves.toMatchObject({ text: 'I will not repeat the uncertain call.' })

    expect(executed).toHaveBeenCalledOnce()
    expect(modelCalls).toBe(2)
    const snapshot = await history.read('inv')
    expect(snapshot.events.filter(({ kind }) => kind === 'tool-call-started')).toHaveLength(1)
    expect(snapshot.events.find(({ kind }) => kind === 'tool-call-started')?.payload).toMatchObject({ executorEntry: 'unknown' })
    expect(snapshot.events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({
      executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered', isError: true
    })
    expect(snapshot.events.at(-1)?.kind).toBe('invocation-completed')
  })

  it('persists SDK tool dispatch, result, and invocation terminal history', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream({ type: 'tool-call', toolCallId: 'tc-history', toolName: 'lookup', input: { query: 'weather' } }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'sunny' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()

    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn-history',
      request: { messages: [{ role: 'user', content: 'weather?' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow', authorizationVersion: 'auth-v1' }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'sunny' })),
      maxModelTurns: 2,
      history
    })

    const { events } = await history.read('inv')
    expect(events.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'tool-call-started', 'tool-call-finished', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
    expect(events[0]?.payload).toMatchObject({ messages: [{ role: 'user', content: 'weather?' }] })
    expect(events[2]?.payload).toMatchObject({ requestId: 'inv:round:1', modelTurn: 1, attempt: 1, outcome: 'succeeded', usage: { status: 'reported', inputTokens: 2, outputTokens: 1 } })
    expect(events[3]?.payload).toMatchObject({ requestId: 'inv:turn:1', message: { role: 'assistant', toolCalls: [{ id: 'tc-history', name: 'lookup' }] }, finishReason: 'tool-calls', usage: { inputTokens: 2, outputTokens: 1 } })
    expect(events[4]?.payload).toMatchObject({ toolCallId: 'tc-history', toolName: 'lookup', inputHash: expect.any(String) })
    expect((events[4]?.payload as { inputHash: string; input?: unknown }).inputHash).toMatch(/^[a-f0-9]{64}$/)
    expect(events[4]?.payload).not.toHaveProperty('input')
    expect(events[5]?.payload).toMatchObject({ toolCallId: 'tc-history', success: true, result: 'sunny' })
    expect(events[8]?.payload).toMatchObject({ requestId: 'inv:turn:2', message: { role: 'assistant', content: 'sunny' }, finishReason: 'stop' })
    expect(events[9]?.payload).toEqual({ status: 'completed', outputText: 'sunny', usage: { inputTokens: 3, outputTokens: 2 } })
  })

  it('commits provider tool-call thought signatures into canonical assistant history', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [stream(
      { type: 'tool-call', toolCallId: 'tc-signed', toolName: 'lookup', input: { query: 'x' }, thoughtSignature: 'provider-tool-signature' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ), stream(
      { type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    )]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const history = new MemoryHistory()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'ok' })), maxModelTurns: 2, history
    })
    const snapshot = await history.read('inv')
    expect(snapshot.events.find(({ kind }) => kind === 'model-response-committed')?.payload).toMatchObject({
      message: { role: 'assistant', toolCalls: [{ id: 'tc-signed', thoughtSignature: 'provider-tool-signature' }] }
    })
  })

  it('publishes accepted model responses only after canonical history commit', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'accepted answer' },
      { type: 'usage', inputTokens: 3, outputTokens: 2 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    const observed: Array<{ committedKinds: string[]; message: unknown }> = []
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn',
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history,
      observer: { onModelResponseCommitted: async (response) => {
        const snapshot = await history.read('inv')
        observed.push({ committedKinds: snapshot.events.map(({ kind }) => kind), message: response.message })
      } }
    })
    expect(result.text).toBe('accepted answer')
    expect(observed).toEqual([{
      committedKinds: ['invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed'],
      message: { role: 'assistant', content: 'accepted answer' }
    }])
  })

  it('commits a credential-free exact model request snapshot beside each accepted response', async () => {
    const registry = new ModelProviderRegistry()
    const routeProfile = { ...route, endpoint: 'https://gateway.example/v1/messages' }
    registry.register(routeProfile, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'answer' }, { type: 'usage', inputTokens: 5, outputTokens: 2 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    const controller = new AbortController()
    const request = {
      messages: [
        { role: 'system' as const, content: 'Follow the safety policy.' },
        { role: 'user' as const, content: 'hello' }
      ],
      maxTokens: 96,
      credentials: { apiKey: 'must-not-be-persisted' },
      signal: controller.signal,
      tools: [{ name: 'lookup', description: 'Look up facts', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
      thinking: { enabled: true, effort: 'high' as const }
    }
    await runAgentTurn({
      registry, routeId: routeProfile.routeId, invocationId: 'inv-request-snapshot', request,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })

    const snapshot = await history.read('inv-request-snapshot')
    // P2a: the snapshot keeps route + request options and carries the omitted messages body as
    // count + digest at the top level; the rebuilders never read messages from the snapshot.
    const expectedSnapshot = {
      route: routeProfile,
      request: {
        maxTokens: 96,
        tools: request.tools,
        thinking: { enabled: true, effort: 'high' }
      },
      messagesCount: request.messages.length
    }
    expect(snapshot.events[0]?.payload).toMatchObject({ requestSnapshot: { requestId: 'inv-request-snapshot', ...expectedSnapshot } })
    // 摘要与本地实算比对（不只验证格式）：摘要必须忠实对应被省略的 messages 正文。
    const { createHash } = await import('node:crypto')
    const expectedMessagesSha = createHash('sha256').update(JSON.stringify(request.messages), 'utf8').digest('hex')
    expect(snapshot.events[0]?.payload).toMatchObject({
      requestSnapshot: { messagesSha256: expectedMessagesSha }
    })
    expect(Object.hasOwn((snapshot.events[0]?.payload as { requestSnapshot: { request: Record<string, unknown> } }).requestSnapshot.request, 'messages')).toBe(false)
    expect(snapshot.events.find(({ kind }) => kind === 'model-response-committed')?.payload).toMatchObject({
      requestSnapshot: expectedSnapshot
    })
    expect(JSON.stringify(snapshot.events)).not.toContain('must-not-be-persisted')
  })

  it.each(['route', 'tools', 'thinking', 'maxTokens'] as const)('refuses to resume History when the persisted model %s identity changed', async (changed) => {
    const registry = new ModelProviderRegistry()
    const alternateRoute = changed === 'route' ? { ...route, routeId: 'other-route' } : route
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not be requested' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(alternateRoute, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const writer = new InvocationHistoryWriter(history, { invocationId: 'inv-resume-snapshot', turnId: 'turn-resume-snapshot' })
    const userMessage = { role: 'user' as const, content: 'continue this invocation' }
    const originalRequest = {
      messages: [userMessage], maxTokens: 20,
      tools: [{ name: 'lookup', description: 'Lookup', inputSchema: { type: 'object' } }],
      thinking: { enabled: true, effort: 'medium' as const }
    }
    const requestSnapshot = {
      route,
      request: { ...originalRequest }
    }
    await writer.append([
      { kind: 'invocation-context-committed', payload: { messages: [userMessage], requestSnapshot } },
      { kind: 'model-response-committed', payload: { requestSnapshot, message: { role: 'assistant', content: 'continue' }, finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1 } } }
    ])
    const request = {
      ...originalRequest,
      messages: [{ role: 'user' as const, content: 'continue this invocation' }, { role: 'assistant' as const, content: 'continue' }],
      ...(changed === 'tools' ? { tools: [{ name: 'different', description: 'Different', inputSchema: { type: 'object' } }] } : {}),
      ...(changed === 'thinking' ? { thinking: { enabled: false } } : {}),
      ...(changed === 'maxTokens' ? { maxTokens: 21 } : {})
    }
    await expect(runAgentTurn({
      registry, routeId: alternateRoute.routeId, invocationId: 'inv-resume-snapshot', request,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })).rejects.toThrow(/History request snapshot/)
    expect(providerStream).not.toHaveBeenCalled()
  })

  it.each([
    ['completed', 'invocation-completed', { status: 'completed' }],
    ['denied', 'invocation-failed', { status: 'denied', reason: 'POLICY_DENY' }],
    ['interrupted', 'invocation-interrupted', { status: 'interrupted', reason: 'process-restart' }]
  ] as const)('does not re-enter provider for an already %s invocation', async (_state, terminalKind, terminalPayload) => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not be requested' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const writer = new InvocationHistoryWriter(history, { invocationId: 'inv-terminal-reentry', turnId: 'turn-terminal-reentry' })
    await writer.append([
      { kind: 'invocation-context-committed', payload: { messages: [{ role: 'user', content: 'original' }] } },
      { kind: terminalKind, payload: terminalPayload }
    ])
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-terminal-reentry', history,
      request: { messages: [{ role: 'user', content: 'try again as same invocation' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), maxModelTurns: 1
    })).rejects.toThrow('History invocation is already terminal')
    expect(providerStream).not.toHaveBeenCalled()
    const after = await history.read('inv-terminal-reentry')
    expect(after.version).toBe(2)
    expect(after.events.at(-1)).toMatchObject({ kind: terminalKind, payload: terminalPayload })
  })

  it('does not start the provider until the initial request snapshot commits', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not be requested' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = {
      read: vi.fn(async () => ({ invocationId: 'inv', version: 0, schemaVersion: 1, events: [] })),
      appendBatch: vi.fn(async () => { throw new Error('request snapshot unavailable') })
    }

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 32 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })).rejects.toMatchObject({ kinds: ['invocation-context-committed'] })
    expect(providerStream).not.toHaveBeenCalled()
  })

  it('binds the explicitly identified current user message even when auxiliary user context follows it', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'ok' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [
        { role: 'user', content: 'previous' }, { role: 'user', content: 'current request' }, { role: 'user', content: 'auxiliary skill context' }
      ], maxTokens: 100 }, currentUserMessageId: 'user-current',
      requiredUserMessage: { id: 'user-current', message: { role: 'user', content: 'current request' } },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })
    const { events } = await history.read('inv')
    expect(events[0]?.payload).toMatchObject({
      messages: [{ content: 'previous' }, { content: 'current request' }, { content: 'auxiliary skill context' }],
      requiredUserMessage: { id: 'user-current', message: { role: 'user', content: 'current request' } }
    })
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
  })

  it('rejects current-user identity without an exact canonical message binding', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'must not run' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', currentUserMessageId: 'user-current',
      request: { messages: [{ role: 'user', content: 'request' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history
    })).rejects.toThrow('explicit canonical required user message')
    expect((await history.read('inv')).events.map(({ kind }) => kind)).toEqual(['invocation-failed'])
  })

  it('isolates a post-commit observer failure from the committed turn result', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'text-delta', text: 'committed' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ) })
    const history = new MemoryHistory()
    const onObservationError = vi.fn()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1, history,
      observer: {
        onModelResponseCommitted: async () => { throw new Error('UI projection failed') },
        onObservationError
      }
    })).resolves.toMatchObject({ text: 'committed', modelTurns: 1, finishReason: 'stop' })
    expect(onObservationError).toHaveBeenCalledWith(expect.objectContaining({ message: 'UI projection failed' }), 'model-response-committed')
    expect((await history.read('inv')).events.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
  })

  it('halts before tool dispatch when a critical committed-response projection fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-projection', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not run' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history,
      request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 1,
      observer: {
        onModelResponseCommitted: async () => { throw new Error('critical projection failed') },
        onObservationError: async () => { throw new Error('diagnostic sink failed') },
        criticalModelResponseProjection: true
      }
    })).rejects.toThrow('host response projection failed: critical projection failed')
    expect(execute).not.toHaveBeenCalled()
    expect((await history.read('inv')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc-projection', reason: 'HOST_PROJECTION_FAILED' }) }))
    expect((await history.read('inv')).events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'host-projection-failed' } })
  })

  it('halts before tool dispatch when a critical tool-start projection fails', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-start-projection', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'must not run' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-tool-start-projection', ['lookup'])

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-tool-start-projection', history,
      request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      observer: { criticalToolProjection: true, onToolStarted: async () => { throw new Error('tool start projection failed') }, onToolFinished: vi.fn() }
    })).rejects.toThrow('host tool projection failed: tool start projection failed')

    expect(execute).not.toHaveBeenCalled()
    expect((await history.read('inv-tool-start-projection')).events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'tool-projection-failed' } })
  })

  it('halts before the next model request when a critical tool-finish projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn((call: { request: { messages: readonly CanonicalModelMessage[] } }) => call.request.messages.length === 0
      ? stream(
        { type: 'tool-call', toolCallId: 'tc-finish-projection', toolName: 'lookup', input: { query: 'weather' } },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
      )
      : stream({ type: 'text-delta', text: 'must not request' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'already executed' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-tool-finish-projection', ['lookup'])

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-tool-finish-projection', history,
      request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, execute), maxModelTurns: 2,
      observer: { criticalToolProjection: true, onToolStarted: vi.fn(), onToolFinished: async () => { throw new Error('tool finish projection failed') } }
    })).rejects.toThrow('host tool projection failed: tool finish projection failed')

    expect(execute).toHaveBeenCalledTimes(1)
    expect(providerStream).toHaveBeenCalledTimes(1)
    expect((await history.read('inv-tool-finish-projection')).events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({ toolCallId: 'tc-finish-projection', result: 'already executed' }) }))
    expect((await history.read('inv-tool-finish-projection')).events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'tool-projection-failed' } })
  })

  it('does not send a model request when critical request-ledger projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not be requested' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-request-projection-fails', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      observer: {
        onModelRequest: async () => { throw new Error('request ledger projection failed') },
        criticalModelRequestProjection: true
      }
    })).rejects.toThrow('request ledger projection failed')

    expect(providerStream).not.toHaveBeenCalled()
    expect((await history.read('inv-request-projection-fails')).events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('does not commit a model response when critical completed-attempt usage projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'accepted answer' },
      { type: 'usage', inputTokens: 3, outputTokens: 2 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const recordProviderAttemptUsage = vi.fn(async () => { throw new Error('usage ledger projection failed') })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-critical-usage', [])

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-critical-usage', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 50 },
      safetyGate: new SafetyGate({ capabilities, permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      recordProviderAttemptUsage,
      observer: { criticalModelAttemptUsageProjection: true }
    })).rejects.toThrow('usage ledger projection failed')

    expect(providerStream).toHaveBeenCalledOnce()
    expect(recordProviderAttemptUsage).toHaveBeenCalledOnce()
    expect((await history.read('inv-critical-usage')).events.some((event) => event.kind === 'model-response-committed')).toBe(false)
    expect((await history.read('inv-critical-usage')).events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('does not retry after critical discarded-attempt usage projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'usage', inputTokens: 80, outputTokens: 0 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const recordProviderAttemptUsage = vi.fn(async () => { throw new Error('discarded usage ledger failed') })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-critical-discarded-usage', [])

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-critical-discarded-usage', history,
      request: { messages: [{ role: 'user', content: 'question' }], maxTokens: 10 },
      safetyGate: new SafetyGate({ capabilities, permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      recordProviderAttemptUsage,
      observer: { criticalModelAttemptUsageProjection: true },
      recoverProviderAttempt: async () => ({ kind: 'retry', reasonCode: 'SILENT_CONTEXT_OVERFLOW', messages: [{ role: 'user', content: 'question' }] })
    })).rejects.toThrow('discarded usage ledger failed')

    expect(providerStream).toHaveBeenCalledOnce()
    expect(recordProviderAttemptUsage).toHaveBeenCalledWith(expect.objectContaining({ disposition: 'discarded', attempt: 1 }))
    expect((await history.read('inv-critical-discarded-usage')).events.some((event) => event.kind === 'model-response-committed')).toBe(false)
  })

  it('does not retry the provider when retry request-ledger projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () {
      throw Object.assign(new Error('maximum context length exceeded'), { type: 'context_length_exceeded' })
    })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const onModelRequest = vi.fn(async ({ attempt }: { attempt: number }) => {
      if (attempt === 2) throw new Error('retry request ledger projection failed')
    })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-projection-fails', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      recoverProviderAttempt: async ({ messages }) => ({ reasonCode: 'CONTEXT_OVERFLOW', messages }),
      observer: { onModelRequest, criticalModelRequestProjection: true }
    })).rejects.toThrow('retry request ledger projection failed')

    expect(onModelRequest).toHaveBeenCalledTimes(2)
    expect(providerStream).toHaveBeenCalledOnce()
    expect((await history.read('inv-retry-projection-fails')).events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('does not retry the provider when critical retry-ledger projection fails', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () {
      throw Object.assign(new Error('maximum context length exceeded'), { type: 'context_length_exceeded' })
    })())
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-event-fails', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      recoverProviderAttempt: async ({ messages }) => ({ reasonCode: 'CONTEXT_OVERFLOW', messages, retryEvent: { attempt: 1, code: 'provider_context_overflow' } }),
      observer: {
        onModelRequest: vi.fn(),
        onProviderRetry: async () => { throw new Error('retry ledger projection failed') },
        criticalModelRequestProjection: true
      }
    })).rejects.toThrow('retry ledger projection failed')

    expect(providerStream).toHaveBeenCalledOnce()
    expect((await history.read('inv-retry-event-fails')).events.at(-1)).toMatchObject({ kind: 'invocation-failed' })
  })

  it('requires a retry-ledger projection callback before a critical retry attempt', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => (async function* () {
      throw Object.assign(new Error('maximum context length exceeded'), { type: 'context_length_exceeded' })
    })())
    registry.register(route, { providerId: 'fake', stream: providerStream })

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-retry-event-callback-missing',
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      recoverProviderAttempt: async ({ messages }) => ({ reasonCode: 'CONTEXT_OVERFLOW', messages, retryEvent: { attempt: 1, code: 'provider_context_overflow' } }),
      observer: { onModelRequest: vi.fn(), criticalModelRequestProjection: true }
    })).rejects.toThrow('critical model request projection requires onProviderRetry')

    expect(providerStream).toHaveBeenCalledOnce()
  })

  it('rejects critical response projection mode without a projection callback before provider execution', async () => {
    const registry = new ModelProviderRegistry()
    const providerStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not be requested' },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(route, { providerId: 'fake', stream: providerStream })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()

    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv-missing-critical-projection', history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), maxModelTurns: 1,
      observer: { criticalModelResponseProjection: true }
    })).rejects.toThrow('critical model response projection requires onModelResponseCommitted')

    expect(providerStream).not.toHaveBeenCalled()
    await expect(history.read('inv-missing-critical-projection')).resolves.toMatchObject({ version: 0, events: [] })
  })

  it('does not evaluate or dispatch tool calls when the accepted model response cannot be committed', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-history-fails', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const history = new MemoryHistory()
    const append = history.appendBatch.bind(history)
    vi.spyOn(history, 'appendBatch').mockImplementation(async (events, version) => {
      if (events.some(({ kind }) => kind === 'model-response-committed')) throw new Error('injected response history failure')
      return append(events, version)
    })
    const evaluate = vi.fn(async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }))
    const execute = vi.fn(async () => ({ output: 'must not run' }))
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history,
      request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate } }),
      prepareTool: vi.fn(async (call, stage) => ({ ...toolBinding, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const })),
      toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), execute), maxModelTurns: 1
    })).rejects.toThrow('injected response history failure')
    expect(evaluate).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect((await history.read('inv')).events).toMatchObject([
      { kind: 'invocation-context-committed' },
      { kind: 'model-request-started' },
      { kind: 'provider-attempt-result' },
      { kind: 'invocation-failed', payload: { status: 'failed' } }
    ])
  })

  it('lets the SDK own a hosted invocation turn and rejects ports for another invocation', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const gate = new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } })
    const permits = new InMemoryExecutionPermitStore()
    const execution = toolExecutionPort(permits, vi.fn(async () => ({ output: null })))
    const resourceLocks = new ResourceLockRegistry()
    const ports = { registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn-1', request: { maxTokens: 100 }, safetyGate: gate, prepareTool: vi.fn(), toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 3, resourceLocks, toolResourceKeys: () => ['workspace:/hosted'] }
    const createPorts = vi.fn(async () => ports)
    const hostedRequest = { messages: [{ role: 'user' as const, content: 'hello' }], maxTokens: 100 }
    const requiredUserMessage = { id: 'user-1', message: hostedRequest.messages[0]! }
    await expect(runHostedAgentTurn({ host: { createPorts }, invocationId: 'inv', turnId: 'turn-1', currentUserMessageId: 'user-1', requiredUserMessage, routeId: route.routeId, request: hostedRequest })).resolves.toMatchObject({ text: 'done', modelTurns: 1, finishReason: 'stop' })
    expect(createPorts).toHaveBeenCalledOnce()
    expect(createPorts).toHaveBeenCalledWith({ invocationId: 'inv', turnId: 'turn-1', currentUserMessageId: 'user-1', requiredUserMessage, routeId: route.routeId, request: hostedRequest })
    const resolvedPorts = createPorts.mock.results[0]?.value as Promise<typeof ports>
    await expect(resolvedPorts).resolves.toMatchObject({ maxConcurrentTools: 3, resourceLocks })
    await expect(runHostedAgentTurn({ host: { createPorts: async () => ({ ...ports, invocationId: 'other' }) }, invocationId: 'inv', routeId: route.routeId, request: { messages: [], maxTokens: 100 } })).rejects.toThrow('different invocation')
    await expect(runHostedAgentTurn({ host: { createPorts: async () => ({ ...ports, turnId: 'other-turn' }) }, invocationId: 'inv', turnId: 'expected-turn', routeId: route.routeId, request: { messages: [], maxTokens: 100 } })).rejects.toThrow('different turn')
    await expect(runHostedAgentTurn({ host: { createPorts }, invocationId: 'inv', routeId: '', request: hostedRequest })).rejects.toThrow('routeId is required')
    await expect(runHostedAgentTurn({ host: { createPorts: async () => ({ ...ports, routeId: 'other-route' }) }, invocationId: 'inv', routeId: route.routeId, request: hostedRequest })).rejects.toThrow('different route')
  })

  it('freezes a cloned request before exposing it to the host resolver', async () => {
    const requestMessages: unknown[][] = []
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: (call) => {
      requestMessages.push([...call.request.messages])
      return stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const permits = new InMemoryExecutionPermitStore()
    const planner = vi.fn(async ({ phase }: import('../src/turn').ContextReplacementPlanInput) => phase === 'turn-boundary' ? undefined : undefined)
    const ports = {
      registry, routeId: route.routeId, invocationId: 'inv', request: { maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()), maxModelTurns: 1, planContextReplacement: planner
    }
    const original = { messages: [{ role: 'user' as const, content: 'original prompt' }], maxTokens: 100 }
    const requiredUserMessage = { id: 'user-current', message: { role: 'user' as const, content: 'original prompt' } }
    const createPorts = vi.fn(async (input: Parameters<AgentTurnHost['createPorts']>[0]) => {
      expect(input.request).not.toBe(original)
      expect(Object.isFrozen(input.request)).toBe(true)
      expect(Object.isFrozen(input.request.messages)).toBe(true)
      expect(Object.isFrozen(input.request.messages[0])).toBe(true)
      try { (input.request.messages[0] as { content: string }).content = 'mutated by host' } catch { /* frozen contract */ }
      try { (input.requiredUserMessage!.message as { content: string }).content = 'mutated user binding' } catch { /* frozen contract */ }
      return ports
    })
    await runHostedAgentTurn({ host: { createPorts }, invocationId: 'inv', currentUserMessageId: requiredUserMessage.id, requiredUserMessage, routeId: route.routeId, request: original })
    expect(original.messages[0]?.content).toBe('original prompt')
    expect(requestMessages[0]?.[0]).toEqual({ role: 'user', content: 'original prompt' })
    expect(planner).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'turn-boundary', currentUserMessageId: 'user-current', requiredUserMessage: { id: 'user-current', message: { role: 'user', content: 'original prompt' } }
    }))
  })

  it('rejects invalid current-user bindings before hosted ports are resolved, even without HistoryPort', async () => {
    const createPorts = vi.fn()
    const host = { createPorts }
    const request = { messages: [{ role: 'user' as const, content: 'current request' }], maxTokens: 100 }
    await expect(runHostedAgentTurn({
      host, invocationId: 'inv', routeId: route.routeId, request,
      currentUserMessageId: 'user-current'
    })).rejects.toThrow('current user message id requires an explicit canonical required user message')
    await expect(runHostedAgentTurn({
      host, invocationId: 'inv', routeId: route.routeId, request,
      currentUserMessageId: 'user-current', requiredUserMessage: { id: 'other-user', message: request.messages[0]! }
    })).rejects.toThrow('current user message id does not match its required user message')
    await expect(runHostedAgentTurn({
      host, invocationId: 'inv', routeId: route.routeId, request,
      requiredUserMessage: { id: 'user-current', message: { role: 'user', content: 'not in request' } }
    })).rejects.toThrow('required user message must exactly match a request message')
    expect(createPorts).not.toHaveBeenCalled()
  })

  it('rejects a provider route replacement between model turns in one invocation', async () => {
    const registry = new ModelProviderRegistry()
    const routeA = { ...route, endpoint: 'https://gateway-a.example/v1/messages' }
    const routeB = { ...route, endpoint: 'https://gateway-b.example/v1/messages' }
    const replacementStream = vi.fn(() => stream(
      { type: 'text-delta', text: 'must not use the replacement route' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }
    ))
    registry.register(routeA, { providerId: 'provider-a', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-route', toolName: 'lookup', input: { query: 'q' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = toolExecutionPort(permits, async () => {
      registry.register(routeB, { providerId: 'provider-b', stream: replacementStream })
      return { output: 'tool result committed' }
    })

    await expect(runAgentTurn({
      registry, routeId: routeA.routeId, invocationId: 'inv', request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 64 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execute, maxModelTurns: 2
    })).rejects.toMatchObject({ code: 'MODEL_ROUTE_CHANGED' })
    expect(replacementStream).not.toHaveBeenCalled()
  })


  it('publishes model, tool, usage and terminal facts through the observer in source order', async () => {
    const registry = new ModelProviderRegistry()
    const rounds = [
      stream({ type: 'text-delta', text: 'checking' }, { type: 'tool-call', toolCallId: 'tc-observe', toolName: 'lookup', input: { q: 'x' } }, { type: 'usage', inputTokens: 2, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: () => rounds.shift()! })
    const permits = new InMemoryExecutionPermitStore()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const history = new MemoryHistory()
    const finishedHistoryAtObserver: string[][] = []
    const observer = {
      onModelChunk: vi.fn(), onToolStarted: vi.fn(), onToolFinished: vi.fn(), onTurnFinished: vi.fn()
    }
    observer.onToolFinished.mockImplementation(async () => {
      const snapshot = await history.read('inv')
      finishedHistoryAtObserver.push(snapshot.events.map(({ kind }) => kind))
    })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: vi.fn(async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const })),
      toolExecution: createPermitBoundToolExecutionPort({ permits, resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }), execute: async () => ({ output: 'result' }) }),
      maxModelTurns: 2, observer
    })
    expect(observer.onModelChunk.mock.calls.map(([chunk]) => (chunk as { type: string }).type)).toEqual(['text-delta', 'tool-call', 'usage', 'text-delta', 'usage'])
    expect(observer.onToolStarted).toHaveBeenCalledOnce()
    expect(observer.onToolFinished).toHaveBeenCalledOnce()
    expect(finishedHistoryAtObserver[0]).toContain('tool-call-finished')
    expect(finishedHistoryAtObserver[0]).not.toContain('invocation-completed')
    expect(observer.onTurnFinished).toHaveBeenCalledOnce()
    expect(observer.onTurnFinished).toHaveBeenCalledWith(expect.objectContaining({ usage: { inputTokens: 3, outputTokens: 2 }, modelTurns: 2 }))
    expect(result.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: 'result' }))
  })

  it('keeps observer delivery failures out of turn authorization and reports the observation failure', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'ok' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const reported = vi.fn()
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      observer: { onModelChunk: async () => { throw new Error('ui projection unavailable') }, onObservationError: reported }
    })
    expect(result.text).toBe('ok')
    expect(reported).toHaveBeenCalledWith(expect.any(Error), 'model-chunk')
  })

  it('keeps a failing observation error reporter from changing the model turn result', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream({ type: 'text-delta', text: 'still completed' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1,
      observer: { onModelChunk: async () => { throw new Error('UI unavailable') }, onObservationError: async () => { throw new Error('telemetry unavailable') } }
    })
    expect(result.text).toBe('still completed')
  })

  it('authorizes and executes streamed tools before requesting the next model turn', async () => {
    const registry = new ModelProviderRegistry()
    const streams = [
      stream({ type: 'text-delta', text: 'Checking. ' }, { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } }, { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'Sunny' }, { type: 'usage', inputTokens: 4, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: vi.fn(() => streams.shift()!) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const gate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow', authorizationVersion: 'auth-v1' }) } })
    const order: string[] = []
    const result = await runAgentTurn({
      registry,
      routeId: route.routeId,
      invocationId: 'inv',
      request: { messages: [{ role: 'user', content: 'weather?' }], maxTokens: 100 },
      safetyGate: gate,
      prepareTool: async (_call, stage) => { order.push(`prepare:${stage.kind}`); return { ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' } },
      toolExecution: toolExecutionPort(permits, async (call, signal) => { order.push(`execute:${call.toolName}:${!signal.aborted}`); return { output: 'tool result' } }),
      maxModelTurns: 3
    })

    expect(order).toEqual(['prepare:initial', 'prepare:recheck', 'execute:lookup:true'])
    expect(result.text).toBe('Checking. Sunny')
    expect(result.usage).toEqual({ inputTokens: 6, outputTokens: 4 })
    expect(result.messages).toEqual([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: [{ type: 'text', text: 'Checking. ' }], toolCalls: [{ id: 'tc1', name: 'lookup', input: { query: 'weather' } }] },
      { role: 'tool', toolCallId: 'tc1', content: 'tool result', isError: false },
      { role: 'assistant', content: 'Sunny' }
    ])
  })

  it('retains canonical text and image blocks in the prepared provider request and returned transcript', async () => {
    const registry = new ModelProviderRegistry()
    const captured: unknown[] = []
    registry.register(route, { providerId: 'fake', stream: (call) => {
      captured.push(call.request.messages)
      return stream({ type: 'text-delta', text: 'I see the image' }, { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'stop' })
    } })
    const imageMessage = {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'Describe this picture' },
        { type: 'image' as const, mimeType: 'image/png' as const, data: 'aGVsbG8=' }
      ]
    }
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [imageMessage], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1
    })
    expect(captured[0]).toEqual([imageMessage])
    expect(result.messages[0]).toEqual(imageMessage)
  })

  it('confirms an ask, rebuilds the binding, rechecks policy, and dispatches only a recheck permit', async () => {
    const registry = new ModelProviderRegistry()
    const providerRequests: Array<readonly unknown[]> = []
    const streams = [
      stream({ type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } }, { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }),
      stream({ type: 'text-delta', text: 'Sunny' }, { type: 'usage', inputTokens: 4, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    registry.register(route, { providerId: 'fake', stream: (call) => { providerRequests.push(call.request.messages); return streams.shift()! } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const approvalContext = { facts: { summary: 'safe read', targets: ['/workspace/a.txt'] }, approvedFactIds: [{ factId: 'fact-file' }] }
    const decisions = [
      { kind: 'ask' as const, confirmationId: 'confirm-1', answerer: 'user' as const, reasonCode: 'needs-confirmation', context: approvalContext },
      { kind: 'allow' as const, authorizationVersion: 'auth-v1' }
    ]
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => decisions.shift()! } })
    const events: string[] = []
    const execution = createPermitBoundToolExecutionPort({
      permits,      allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (_call, signal) => { events.push(`execute:${!signal.aborted}`); return { output: { storedFact: 'structured result' }, replayContent: 'tool result', auditRef: 'audit:approval-1' } }
    })

    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', turnId: 'turn', history,
      request: { messages: [{ role: 'user', content: 'weather?' }], maxTokens: 100 },
      safetyGate,
      prepareTool: async (_call, stage) => {
        events.push(`prepare:${stage.kind}`)
        return { ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
      },
      confirmation: async (call: { confirmationId: string; context?: unknown }) => { events.push(`confirm:${call.confirmationId}`); expect(call.context).toEqual(approvalContext); expect(call.context).not.toBe(approvalContext); return { kind: 'approved' as const, receipt: 'host-confirmation-receipt', answerer: 'user' as const, cause: 'user-approved' } },
      sessionLedgerForToolResult: (_call, result) => ({ location: { workDir: '/workspace', sessionId: 's', createdAt: 1 }, result: { auditRef: result.auditRef } }),
      toolExecution: execution,
      maxModelTurns: 3
    })

    expect(events).toEqual(['prepare:initial', 'confirm:confirm-1', 'prepare:recheck', 'execute:true'])
    expect(result.text).toBe('Sunny')
    const committedEvents = (await history.read('inv')).events
    expect(committedEvents.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'approval-waiting', 'approval-resolved', 'tool-call-started', 'tool-call-finished', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'invocation-completed'
    ])
    expect(committedEvents.find(({ kind }) => kind === 'approval-waiting')?.payload).toMatchObject({
      toolCallId: 'tc1', approvalId: 'confirm-1', answerer: 'user', reasonCode: 'needs-confirmation', requestedAt: expect.any(Number)
    })
    expect(committedEvents.find(({ kind }) => kind === 'approval-resolved')?.payload).toMatchObject({
      toolCallId: 'tc1', approved: true, outcome: 'approved', answerer: 'user', cause: 'user-approved', settledAt: expect.any(Number)
    })
    expect(committedEvents.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({
      toolCallId: 'tc1', result: { storedFact: 'structured result' }, replayContent: 'tool result', isError: false, auditRef: 'audit:approval-1',
      sessionLedger: { result: { auditRef: 'audit:approval-1' } }
    })
    expect(providerRequests[1]?.find((message) => (message as { role?: string }).role === 'tool')).toMatchObject({
      role: 'tool', toolCallId: 'tc1', content: 'tool result', isError: false
    })
    expect(providerRequests[1]).toContainEqual(expect.objectContaining({
      role: 'system',
      content: expect.stringContaining('the user approved the immediately preceding tool call')
    }))
  })

  it('keeps at most two write approval candidates scheduled until their tool nodes finish', async () => {
    const registry = new ModelProviderRegistry()
    const ids = ['write-1', 'write-2', 'write-3']
    let modelTurn = 0
    registry.register(route, { providerId: 'fake', stream: () => {
      modelTurn += 1
      return modelTurn === 1
        ? stream(...ids.map((id) => ({ type: 'tool-call' as const, toolCallId: id, toolName: 'custom_write', input: { path: `${id}.txt`, content: 'x' } })), { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
        : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['custom_write'])
    const permits = new InMemoryExecutionPermitStore()
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
      ? { kind: 'ask', confirmationId: binding.toolCallId, answerer: 'user', reasonCode: 'write-confirm', context: { facts: { actionClass: 'write' } } }
      : { kind: 'allow', authorizationVersion: binding.authorizationVersion } } })
    const releases = new Map<string, (value: { kind: 'approved'; receipt: string }) => void>()
    const executions = new Map<string, () => void>()
    const started: string[] = []
    const execute = vi.fn(async (call: { toolCallId: string }) => {
      await new Promise<void>((resolve) => executions.set(call.toolCallId, resolve))
      return { output: call.toolCallId }
    })
    const turnInput: Parameters<typeof runAgentTurn>[0] = {
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      confirmation: ({ call }) => new Promise((resolve) => { started.push(call.toolCallId); releases.set(call.toolCallId, resolve) }),
      toolExecution: toolExecutionPort(permits, async (call) => execute(call)),
      maxConcurrentTools: 3, maxModelTurns: 2,
      isApprovalCandidate: (call) => call.toolName === 'custom_write'
    }
    const running = runAgentTurn(turnInput)
    const waitForStarted = async (count: number) => {
      for (let attempt = 0; attempt < 50 && started.length < count; attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    }

    await waitForStarted(2)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(started).toHaveLength(2)
    releases.get('write-1')?.({ kind: 'approved', receipt: 'receipt-1' })
    await waitForStarted(3)
    expect(started).toHaveLength(2)
    for (let attempt = 0; attempt < 50 && !executions.has('write-1'); attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(executions.has('write-1'), `executor entry missing; started=${started.join(',')}; calls=${execute.mock.calls.length}`).toBe(true)
    executions.get('write-1')?.()
    await waitForStarted(3)
    expect(started).toHaveLength(3)
    releases.get('write-2')?.({ kind: 'approved', receipt: 'receipt-2' })
    releases.get('write-3')?.({ kind: 'approved', receipt: 'receipt-3' })
    for (let attempt = 0; attempt < 50 && !executions.has('write-2'); attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(executions.has('write-2')).toBe(true)
    executions.get('write-2')?.()
    for (let attempt = 0; attempt < 50 && !executions.has('write-3'); attempt++) await new Promise((resolve) => setTimeout(resolve, 0))
    expect(executions.has('write-3')).toBe(true)
    executions.get('write-3')?.()
    await expect(running).resolves.toMatchObject({ text: 'done' })
    expect(execute).toHaveBeenCalledTimes(3)
  })

  it('does not dispatch when fresh policy denies after the user approved the initial ask', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const decisions = [
      { kind: 'ask' as const, confirmationId: 'confirm-1', answerer: 'user' as const, reasonCode: 'needs-confirmation' },
      { kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }
    ]
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => decisions.shift()! } })
    const execute = vi.fn(async (_call: unknown, _signal: AbortSignal) => ({ output: 'must not run' }))
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', history, request: { messages: [], maxTokens: 10 }, safetyGate,
      prepareTool: async (_call, stage) => ({ ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      confirmation: async () => ({ kind: 'approved', receipt: 'receipt-1' }),
      toolExecution: createPermitBoundToolExecutionPort({ permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
        execute: async (call, signal) => { execute(call, signal); return { output: 'must not run' } } }),
      maxModelTurns: 2
    })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
    expect(decisions).toHaveLength(0)
    expect(execute).not.toHaveBeenCalled()
    expect((await history.read('inv')).events.map(({ kind }) => kind)).toEqual([
      'invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'approval-waiting', 'approval-resolved', 'tool-call-not-dispatched', 'invocation-failed'
    ])
    expect((await history.read('inv')).events.at(-1)?.payload).toEqual({
      status: 'denied', reason: 'POLICY_DENY', usage: { type: 'usage', inputTokens: 2, outputTokens: 3 }
    })
    expect(rebuildInvocationStates(await history.read('inv')).get('inv')).toMatchObject({ state: 'denied' })
  })

  it('rejects prepared binding drift before recheck policy or tool dispatch', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const evaluate = vi.fn(async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }))
    const permits = new InMemoryExecutionPermitStore()
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate } })
    const execute = vi.fn(async (_call: unknown, _signal: AbortSignal) => ({ output: 'must not run' }))
    let prepareCount = 0
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 }, safetyGate,
      prepareTool: async (_call, stage) => {
        prepareCount += 1
        return { ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck', ...(stage.kind === 'recheck' ? { inputSnapshotHash: 'changed-input' } : {}) }
      },
      toolExecution: toolExecutionPort(permits, async (call, signal) => { execute(call, signal); return { output: 'must not run' } }),
      maxModelTurns: 2
    })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'STALE_AUTHORIZATION' })
    expect(prepareCount).toBe(2)
    expect(evaluate).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
  })

  it('runs a fresh policy recheck when the broad authorization snapshot changes', async () => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'unrelated-policy-change', stream: () => ++providerCalls === 1 ? stream(
      { type: 'tool-call', toolCallId: 'policy-change-call', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const invocationId = 'unrelated-policy-change'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const execute = vi.fn(async () => ({ output: 'fresh policy permits execution' }))
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId, request: { messages: [], maxTokens: 16 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: {
        evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion })
      } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
        inputSnapshotHash: 'same-input', authorizationVersion: stage.kind === 'initial' ? 'before' : 'after',
        phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: createPermitBoundToolExecutionPort({
        permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId,
          capabilityId: call.toolName, inputSnapshotHash: 'same-input', authorizationVersion: 'after', phase: 'recheck' }),
        execute
      }),
      maxModelTurns: 2
    })
    expect(result.modelTurns).toBe(2)
    expect(execute).toHaveBeenCalledOnce()
  })

  it.each(['allow', 'deny', 'ask'] as const)('re-gates a pending confirmation after policy change to %s', async (nextAction) => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: `pending-policy-${nextAction}`, stream: () => ++providerCalls === 1 ? stream(
      { type: 'tool-call', toolCallId: `pending-${nextAction}`, toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const invocationId = `pending-policy-${nextAction}`
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'policy revalidated' }))
    let notifyPolicyChange!: () => void
    let markConfirmationPending!: () => void
    const confirmationPending = new Promise<void>((resolve) => { markConfirmationPending = resolve })
    let confirmationCalls = 0
    const confirmation = vi.fn(() => ++confirmationCalls > 1
      ? Promise.resolve({ kind: 'approved' as const, receipt: 'fresh-approval' })
      : new Promise<import('../src/turn').ToolConfirmationResult>((resolve) => {
        notifyPolicyChange = () => resolve({ kind: 'authorization-changed' })
        markConfirmationPending()
      }))
    let rechecks = 0
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => {
      if (binding.phase === 'initial-compat') return { kind: 'ask' as const, confirmationId: `approval-${nextAction}`, answerer: 'user' as const, reasonCode: 'old-ask' }
      rechecks += 1
      if (nextAction === 'ask' && rechecks === 1) return { kind: 'ask' as const, confirmationId: 'fresh-approval', answerer: 'user' as const, reasonCode: 'new-ask' }
      if (nextAction === 'ask') return { kind: 'allow' as const, authorizationVersion: 'policy-v2' }
      return nextAction === 'allow'
        ? { kind: 'allow' as const, authorizationVersion: 'policy-v2' }
        : { kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }
    } } })
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId, history, request: { messages: [], maxTokens: 16 }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, requestId: invocationId, invocationId: call.invocationId,
        toolCallId: call.toolCallId, capabilityId: call.toolName, authorizationVersion: stage.kind === 'initial' ? 'policy-v1' : 'policy-v2',
        phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }),
      toolExecution: createPermitBoundToolExecutionPort({
        permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, requestId: invocationId, invocationId: call.invocationId,
          toolCallId: call.toolCallId, capabilityId: call.toolName, authorizationVersion: 'policy-v2', phase: 'recheck' }),
        execute
      }), confirmation, maxModelTurns: 2
    })
    await confirmationPending
    notifyPolicyChange()
    if (nextAction === 'allow') {
      await expect(running).resolves.toMatchObject({ modelTurns: 2 })
      expect(execute).toHaveBeenCalledOnce()
    } else if (nextAction === 'deny') {
      await expect(running).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
      expect(execute).not.toHaveBeenCalled()
    } else {
      await expect(running).resolves.toMatchObject({ modelTurns: 2 })
      expect(confirmation).toHaveBeenCalledTimes(2)
      expect(execute).toHaveBeenCalledOnce()
    }
    expect(confirmation).toHaveBeenCalledTimes(nextAction === 'ask' ? 2 : 1)
    const events = (await history.read(invocationId)).events
    expect(events).toContainEqual(expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ outcome: 'invalidated', cause: 'authorization-changed' }) }))
  })

  it.each(['deny', 'allow'] as const)('rechecks a %s policy change during the final dispatch claim before executor entry', async (nextAction) => {
    const registry = new ModelProviderRegistry()
    let providerCalls = 0
    registry.register(route, { providerId: 'claim-policy-recheck', stream: () => ++providerCalls === 1 ? stream(
      { type: 'tool-call', toolCallId: 'claim-policy-call', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const invocationId = 'claim-policy-recheck'
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'executed once under fresh policy' }))
    const confirmation = vi.fn(async (_args: { call: { invocationId: string } }) => {
      return { kind: 'approved' as const, receipt: 'fresh-policy-approval', answerer: 'user' as const }
    })
    let authorizationVersion = 'policy-v1'
    let authorizationListener!: () => void
    let latestBinding: PermitBinding = { ...toolBinding, requestId: invocationId, invocationId, toolCallId: 'claim-policy-call',
      authorizationVersion, phase: 'recheck' }
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: {
      evaluate: async (binding) => {
        if (binding.authorizationVersion !== 'policy-v2') {
          return { kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }
        }
        return nextAction === 'deny'
          ? { kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }
          : { kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }
      }
    } })
    const baseExecution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck', resolveExpected: async () => latestBinding,
      currentAuthorizationVersion: () => authorizationVersion,
      subscribeAuthorizationChange: (_call, listener) => { authorizationListener = listener; return () => undefined },
      execute
    })
    let invalidatedAtClaim = false
    const toolExecution = {
      ...baseExecution,
      execute(call: Parameters<typeof baseExecution.execute>[0], permitId: string, onDispatchClaimed?: (cancel: () => void) => void | Promise<void>) {
        return baseExecution.execute(call, permitId, async (cancel) => {
          await onDispatchClaimed?.(cancel)
          if (!invalidatedAtClaim) {
            invalidatedAtClaim = true
            authorizationVersion = 'policy-v2'
            authorizationListener()
          }
        })
      }
    }
    let recheckCount = 0
    let policyChangeReplanCount = 0
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId, history, request: { messages: [], maxTokens: 16 }, safetyGate,
      prepareTool: async (call, stage) => {
        if (stage.kind === 'recheck') recheckCount += 1
        if (stage.kind === 'recheck' && stage.policyChanged) policyChangeReplanCount += 1
        latestBinding = { ...toolBinding, requestId: invocationId, invocationId: call.invocationId, toolCallId: call.toolCallId,
          ...(stage.kind === 'recheck' && stage.policyChanged ? { planDigest: 'fresh-plan', factsDigest: 'fresh-facts' } : {}),
          capabilityId: call.toolName, authorizationVersion: stage.kind === 'initial' ? 'policy-v1' : authorizationVersion,
          phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
        return latestBinding
      },
      toolExecution, confirmation, maxModelTurns: 2
    })
    if (nextAction === 'deny') {
      await expect(running).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
      expect(recheckCount).toBe(2)
      expect(execute).not.toHaveBeenCalled()
    } else {
      await expect(running).resolves.toMatchObject({ modelTurns: 2 })
      expect(recheckCount).toBe(2)
      expect(execute).toHaveBeenCalledOnce()
      expect(policyChangeReplanCount).toBe(1)
    }
    expect(confirmation).not.toHaveBeenCalled()
    const events = (await history.read(invocationId)).events
    expect(events.filter(({ kind }) => kind === 'tool-call-started')).toHaveLength(nextAction === 'allow' ? 2 : 1)
    if (nextAction === 'deny') {
      expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ reason: 'POLICY_DENY' }) }))
      expect(events.some(({ kind }) => kind === 'tool-call-finished')).toBe(false)
    } else {
      const staleSettlement = events.findIndex(({ kind, payload }) => kind === 'tool-call-not-dispatched' && (payload as { reason?: string }).reason === 'AUTHORIZATION_STALE')
      const retryStart = events.findIndex(({ kind }, index) => index > staleSettlement && kind === 'tool-call-started')
      expect(staleSettlement).toBeGreaterThan(-1)
      expect(retryStart).toBeGreaterThan(staleSettlement)
    }
  })

  it.each(['allow', 'ask', 'deny'] as const)('re-gates a real Electron policy after claim invalidation to %s and settles the old attempt', async (nextAction) => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'electron-policy-claim-recheck', stream: () => ++modelCalls === 1 ? stream(
      { type: 'tool-call', toolCallId: 'electron-policy-claim-call', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) : stream({ type: 'text-delta', text: 'done' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' }) })
    const invocationId = `electron-policy-claim-${nextAction}`
    const input = { query: 'weather' }
    const inputSnapshotHash = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const history = new MemoryHistory()
    const execute = vi.fn(async () => ({ output: 'executed once under fresh Electron policy' }))
    let authorizationVersion = 'policy-v1'
    let authorizationListener!: () => void
    let latestBinding: PermitBinding = { ...toolBinding, requestId: invocationId, invocationId, toolCallId: 'electron-policy-claim-call', inputSnapshotHash,
      authorizationVersion, phase: 'recheck' }
    const facts = { toolName: 'lookup', actionClass: 'read', baseRiskLevel: 'low', signals: [], summary: { text: 'lookup' } }
    const policy = createAgentSdkSafetyPolicy({
      resolveGateArgs: async () => ({ toolName: 'lookup', toolInput: input, sessionId: 's', workDir: '/tmp', userDataDir: '/tmp',
        toolsConfig: {}, effectiveRules: [], decisionCache: {}, lane: 'desktop' } as any),
      evaluateGate: async (args) => ({
        decision: authorizationVersion === 'policy-v2'
          ? nextAction === 'deny'
            ? { type: 'deny', ruleId: 'new-policy-deny', reason: 'denied', disposition: 'forbidden', cause: 'hard-deny' }
            : nextAction === 'ask'
              ? { type: 'require-confirm', ruleId: 'new-policy-ask', answerer: 'user', riskLevel: 'low', facts, memoryTiers: [], timeoutMs: null, disposition: 'human-required' }
              : { type: 'auto-allow', ruleId: 'new-policy-allow', reason: 'allowed' }
          : { type: 'auto-allow', ruleId: 'old-policy-allow', reason: 'allowed' },
        facts, approvedFactIds: []
      }) as any
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy })
    const confirmation = vi.fn(async () => {
      markAgentSdkSafetyDecisionConfirmed(policy, { invocationId, toolCallId: 'electron-policy-claim-call' }, 'user')
      return { kind: 'approved' as const, receipt: 'fresh-policy-approval', answerer: 'user' as const }
    })
    const baseExecution = createPermitBoundToolExecutionPort({ permits, allowedPhase: 'recheck',
      resolveExpected: async () => latestBinding, currentAuthorizationVersion: () => authorizationVersion,
      subscribeAuthorizationChange: (_call, listener) => { authorizationListener = listener; return () => undefined }, execute })
    let invalidatedAtClaim = false
    const toolExecution = {
      ...baseExecution,
      execute(call: Parameters<typeof baseExecution.execute>[0], permitId: string, onDispatchClaimed?: (cancel: () => void) => void | Promise<void>) {
        return baseExecution.execute(call, permitId, async (cancel) => {
          await onDispatchClaimed?.(cancel)
          if (!invalidatedAtClaim) { invalidatedAtClaim = true; authorizationVersion = 'policy-v2'; authorizationListener() }
        })
      }
    }
    let policyChangedReprepares = 0
    const running = runAgentTurn({ registry, routeId: route.routeId, invocationId, history, request: { messages: [], maxTokens: 16 }, safetyGate,
      prepareTool: async (call, stage) => {
        if (stage.kind === 'recheck' && stage.policyChanged) policyChangedReprepares += 1
        latestBinding = { ...toolBinding, requestId: invocationId, invocationId: call.invocationId, toolCallId: call.toolCallId,
          inputSnapshotHash, ...(stage.kind === 'recheck' && stage.policyChanged ? { policyChanged: true } : {}),
          capabilityId: call.toolName, authorizationVersion: stage.kind === 'initial' ? 'policy-v1' : authorizationVersion,
          phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }
        return latestBinding
      },
      toolExecution, confirmation, maxModelTurns: 2
    })
    if (nextAction === 'deny') {
      await expect(running).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
      expect(execute).not.toHaveBeenCalled()
    } else {
      await expect(running).resolves.toMatchObject({ modelTurns: 2 })
      expect(execute).toHaveBeenCalledOnce()
    }
    expect(policyChangedReprepares).toBe(1)
    expect(confirmation).toHaveBeenCalledTimes(nextAction === 'ask' ? 1 : 0)
    const events = (await history.read(invocationId)).events
    const staleSettlement = events.findIndex(({ kind, payload }) => kind === 'tool-call-not-dispatched' && (payload as { reason?: string }).reason === 'AUTHORIZATION_STALE')
    const retryStart = events.findIndex(({ kind }, index) => index > staleSettlement && kind === 'tool-call-started')
    expect(staleSettlement).toBeGreaterThan(-1)
    if (nextAction !== 'deny') expect(retryStart).toBeGreaterThan(staleSettlement)
  })

  it('discards a freshly issued permit when cancellation wins during recheck', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const controller = new AbortController()
    const permits = new InMemoryExecutionPermitStore()
    const settle = vi.spyOn(permits, 'settle')
    const history = new MemoryHistory()
    const issuePermit = permits.issue.bind(permits)
    vi.spyOn(permits, 'issue').mockImplementation((binding, expiresAt) => {
      const permitId = issuePermit(binding, expiresAt)
      if (binding.phase === 'recheck') controller.abort()
      return permitId
    })
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow', authorizationVersion: 'auth-v1' }) } })
    const execute = vi.fn(async (_call: unknown, _signal: AbortSignal) => ({ output: 'must not run' }))
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10, signal: controller.signal }, safetyGate,
      prepareTool: async (_call, stage) => ({ ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async (call, signal) => { execute(call, signal); return { output: 'must not run' } }),
      maxModelTurns: 2, history
    })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(settle).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    const snapshot = await history.read('inv')
    expect(snapshot.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc1', reason: 'REQUEST_CANCELLED' }) }))
    expect(snapshot.events.map(({ kind }) => kind)).not.toContain('tool-call-started')
    expect(rebuildInvocationStates(snapshot).get('inv')).toMatchObject({ state: 'cancelled' })
  })

  it('propagates cancellation after dispatch into the execution lease and settles the turn', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: { query: 'weather' } },
      { type: 'usage', inputTokens: 2, outputTokens: 3 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'allow', authorizationVersion: 'auth-v1' }) } })
    const controller = new AbortController()
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    const toolExecution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      execute: async (_call, signal) => {
        markEntered()
        return await new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('executor cancelled')), { once: true }))
      }
    })
    const history = new MemoryHistory()
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10, signal: controller.signal }, safetyGate,
      prepareTool: async (_call, stage) => ({ ...toolBinding, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution, maxModelTurns: 2, history
    })
    await entered
    controller.abort()
    const outcome = await Promise.race([turn.then(() => 'completed', (error: unknown) => error), new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 25))])
    expect(outcome).toMatchObject({ code: 'TURN_CANCELLED' })
    expect(permits.activeLeaseCount('req')).toBe(0)
    expect([...permits.closedOutcomes.values()]).toEqual(['unknown-after-dispatch'])
    const interruptedSnapshot = await history.read('inv')
    expect(interruptedSnapshot.events.map(({ kind }) => kind)).toEqual(['invocation-context-committed', 'model-request-started', 'provider-attempt-result', 'model-response-committed', 'tool-call-started', 'tool-call-finished', 'invocation-interrupted'])
    expect(interruptedSnapshot.events.at(-2)?.payload).toMatchObject({ executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered', invocationDisposition: 'cancelled' })
    expect(rebuildInvocationStates(interruptedSnapshot).get('inv')).toMatchObject({ state: 'cancelled' })
  })

  it.each(['revoked', 'authorization-changed'] as const)('lifecycle invalidation wins over an ordinary executor failure: %s', async (reason) => {
    const registry = new ModelProviderRegistry()
    let modelCalls = 0
    registry.register(route, { providerId: 'lifecycle-priority', stream: () => {
      modelCalls += 1
      return stream({ type: 'tool-call', toolCallId: `lifecycle-priority-${reason}`, toolName: 'lookup', input: {} },
        { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
    } })
    const capabilities = new CapabilityRegistry()
    capabilities.define('lifecycle-priority', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()    const history = new MemoryHistory()
    let invalidateRevocation!: () => void
    let invalidateAuthorization!: () => void
    let resolveInvalidated!: () => void
    const invalidated = new Promise<void>((resolve) => { resolveInvalidated = resolve })
    let authorizationVersion = 'auth-v1'
    const execution = createPermitBoundToolExecutionPort({
      permits, allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
      currentAuthorizationVersion: () => authorizationVersion,
      subscribeRevocation: (_call, listener) => { invalidateRevocation = listener; return () => undefined },
      subscribeAuthorizationChange: (_call, listener) => { invalidateAuthorization = listener; return () => undefined },
      execute: async () => {
        if (reason === 'revoked') invalidateRevocation()
        else { authorizationVersion = 'auth-v2'; invalidateAuthorization() }
        await invalidated
        throw new Error('ordinary transport failure')
      }
    })
    const running = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'lifecycle-priority', history,
      request: { messages: [], maxTokens: 20 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: execution, maxModelTurns: 2
    })
    await expect(running).rejects.toMatchObject({ name: 'AgentTurnLifecycleInvalidatedError', reason })
    expect(modelCalls).toBe(1)
    const events = (await history.read('lifecycle-priority')).events
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'interrupted' } })
    expect(events.find((event) => event.kind === 'tool-call-finished')?.payload).toMatchObject({ executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered', invocationDisposition: 'authorization-invalidated' })
    resolveInvalidated()
    await vi.waitFor(() => expect(permits.activeLeaseCount('req', 'lifecycle-priority')).toBe(0))
  })

  it('fails closed and never executes when policy denies a tool', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const gate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } })
    const executeTool = vi.fn()
    await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 }, safetyGate: gate,
      prepareTool: async () => toolBinding, toolExecution: toolExecutionPort(permits, executeTool), maxModelTurns: 2 })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('rejects duplicate tool call identities before preparing or executing either call', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'same', toolName: 'lookup', input: {} },
      { type: 'tool-call', toolCallId: 'same', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const safetyGate = new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } })
    const prepareTool = vi.fn()
    await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 }, safetyGate,
      prepareTool, toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1 })).rejects.toThrow('empty or duplicate tool-call id')
    expect(prepareTool).not.toHaveBeenCalled()
  })

  it('does not dispatch a tool when no model turn remains to consume its result', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const executeTool = vi.fn()
    const safetyGate = new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } })
    const history = new MemoryHistory()
    await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10 }, safetyGate,
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), executeTool), maxModelTurns: 1, history })).rejects.toMatchObject({ code: 'MODEL_TURN_LIMIT' })
    expect(executeTool).not.toHaveBeenCalled()
    const events = (await history.read('inv')).events
    expect(events.filter(({ kind, payload }) => kind === 'tool-call-not-dispatched' && (payload as { toolCallId?: string }).toolCallId === 'tc1')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { status: 'failed' } })
  })

  it('settles committed tool proposals and fails the invocation when turn-boundary planning throws', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-boundary-error', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const safetyGate = new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } })
    const executeTool = vi.fn()

    await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId: 'inv-boundary-error', request: { messages: [], maxTokens: 10 }, safetyGate,
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, executeTool), maxModelTurns: 2, history,
      planContextReplacement: async ({ phase }) => { if (phase === 'turn-boundary') throw new Error('boundary failed') } })).rejects.toThrow('boundary failed')

    expect(executeTool).not.toHaveBeenCalled()
    const events = (await history.read('inv-boundary-error')).events
    expect(events.filter(({ kind, payload }) => kind === 'tool-call-not-dispatched' && (payload as { toolCallId?: string }).toolCallId === 'tc-boundary-error')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { status: 'failed' } })
  })

  it('stops after cancellation during tool preparation before issuing or executing a permit', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc1', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const controller = new AbortController()
    const evaluate = vi.fn(async () => ({ kind: 'allow' as const, authorizationVersion: 'auth-v1' }))
    const executeTool = vi.fn()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate } })
    const history = new MemoryHistory()
    await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10, signal: controller.signal }, safetyGate,
      prepareTool: async () => { controller.abort(); return toolBinding }, toolExecution: toolExecutionPort(permits, executeTool), maxModelTurns: 2, history })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(evaluate).not.toHaveBeenCalled()
    expect(executeTool).not.toHaveBeenCalled()
    const cancelledSnapshot = await history.read('inv')
    expect(cancelledSnapshot.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'tc1', reason: 'REQUEST_CANCELLED' }) }))
    expect(cancelledSnapshot.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
    expect(rebuildInvocationStates(cancelledSnapshot).get('inv')).toMatchObject({ state: 'cancelled' })
  })

  it('does not issue or dispatch a recheck permit when cancellation wins during policy evaluation', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'tool-call', toolCallId: 'tc-policy-cancel', toolName: 'lookup', input: {} },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })
    const controller = new AbortController()
    let releasePolicy!: () => void
    let markRecheckEntered!: () => void
    const recheckEntered = new Promise<void>((resolve) => { markRecheckEntered = resolve })
    const policyRelease = new Promise<void>((resolve) => { releasePolicy = resolve })
    const evaluate = vi.fn(async (binding: PermitBinding) => {
      if (binding.phase === 'recheck') {
        markRecheckEntered()
        await policyRelease
      }
      return { kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }
    })
    const executeTool = vi.fn(async () => ({ output: 'must not execute' }))
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const permits = new InMemoryExecutionPermitStore()
    const issuePermit = vi.spyOn(permits, 'issue')
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate } })
    const turn = runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 10, signal: controller.signal }, safetyGate,
      prepareTool: async (call, stage) => ({ ...toolBinding, toolCallId: call.toolCallId, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, executeTool), maxModelTurns: 2
    })

    await recheckEntered
    controller.abort()
    releasePolicy()

    await expect(turn).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(evaluate).toHaveBeenCalledTimes(2)
    expect(issuePermit).not.toHaveBeenCalled()
    expect(executeTool).not.toHaveBeenCalled()
  })

  it('preserves thinking text and signatures in assistant history without mixing them into the user-visible answer', async () => {
    const registry = new ModelProviderRegistry()
    const captured: unknown[] = []
    const rounds = [
      stream(
        { type: 'thinking-delta', text: 'reasoning' },
        { type: 'thinking-signature', signature: 'sig-123' },
        { type: 'tool-call', toolCallId: 'tc-thinking', toolName: 'lookup', input: { q: 'x' } },
        { type: 'usage', inputTokens: 2, outputTokens: 1 },
        { type: 'finish', reason: 'tool-calls' }
      ),
      stream(
        { type: 'text-delta', text: 'answer' },
        { type: 'usage', inputTokens: 3, outputTokens: 1 },
        { type: 'finish', reason: 'stop' }
      )
    ]
    registry.register(route, { providerId: 'fake', stream: (call) => { captured.push(call.request.messages); return rounds.shift()! } })
    const permits = new InMemoryExecutionPermitStore()
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv', ['lookup'])
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
      prepareTool: async (call, stage) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
      toolExecution: toolExecutionPort(permits, async () => ({ output: 'tool-result' })),
      maxModelTurns: 2
    })

    expect(result.text).toBe('answer')
    expect(result.messages[0]).toEqual({ role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoning', thinkingSignature: 'sig-123' }], toolCalls: [{ id: 'tc-thinking', name: 'lookup', input: { q: 'x' } }] })
    expect(captured[1]).toContainEqual({ role: 'assistant', content: [{ type: 'thinking', thinking: 'reasoning', thinkingSignature: 'sig-123' }], toolCalls: [{ id: 'tc-thinking', name: 'lookup', input: { q: 'x' } }] })
  })

  it('does not retain thinking text when the provider marks its signature redacted', async () => {
    const registry = new ModelProviderRegistry()
    registry.register(route, { providerId: 'fake', stream: () => stream(
      { type: 'thinking-delta', text: 'private reasoning' },
      { type: 'thinking-signature', signature: 'opaque-digest', redacted: true },
      { type: 'text-delta', text: 'public answer' },
      { type: 'usage', inputTokens: 1, outputTokens: 2 },
      { type: 'finish', reason: 'stop' }
    ) })
    const result = await runAgentTurn({
      registry, routeId: route.routeId, invocationId: 'inv', request: { messages: [], maxTokens: 100 },
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: new InMemoryExecutionPermitStore(), policy: { evaluate: async () => ({ kind: 'deny', reasonCode: 'POLICY_DENY' }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(new InMemoryExecutionPermitStore(), vi.fn()), maxModelTurns: 1
    })

    expect(result.text).toBe('public answer')
    expect(result.messages.at(-1)).toEqual({ role: 'assistant', content: [
      { type: 'thinking', thinking: '', thinkingSignature: 'opaque-digest', redacted: true },
      { type: 'text', text: 'public answer' }
    ] })
  })

  it('settles provider cancellation once and persists only usage actually observed before cancellation', async () => {
    for (const observedUsage of [undefined, { type: 'usage' as const, inputTokens: 0, outputTokens: 0 }]) {
      const invocationId = observedUsage ? 'cancel-with-real-zero-usage' : 'cancel-without-usage'
      const registry = new ModelProviderRegistry()
      const controller = new AbortController()
      const dispatch = vi.fn(async function* () {
        controller.abort()
        yield { type: 'tool-call' as const, toolCallId: 'cancelled-tool-proposal', toolName: 'lookup', input: { query: 'must not dispatch' } }
        if (observedUsage) yield observedUsage
        yield { type: 'finish' as const, reason: 'cancelled' as const }
      })
      registry.register(route, { providerId: 'cancel-provider', stream: dispatch })
      const history = new MemoryHistory()
      const recordProviderAttemptUsage = vi.fn()
      const sessionLedgerForAttemptUsage = vi.fn(() => ({ location: { sessionId: invocationId } }))
      const recoverProviderAttempt = vi.fn(async () => undefined)
      const executeTool = vi.fn(async () => ({ output: 'must not execute' }))
      const permits = new InMemoryExecutionPermitStore()
      const capabilities = new CapabilityRegistry()
      capabilities.define(invocationId, ['lookup'])
      const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }) } })

      await expect(runAgentTurn({
        registry, routeId: route.routeId, invocationId, turnId: `${invocationId}-turn`,
        request: { messages: [{ role: 'user', content: 'lookup this' }], maxTokens: 20, signal: controller.signal },
        history, safetyGate,
        prepareTool: vi.fn(async () => toolBinding),
        toolExecution: toolExecutionPort(permits, executeTool),
        recordProviderAttemptUsage, sessionLedgerForAttemptUsage, recoverProviderAttempt,
        maxModelTurns: 2
      })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })

      expect(dispatch).toHaveBeenCalledOnce()
      expect(recoverProviderAttempt).not.toHaveBeenCalled()
      expect(recordProviderAttemptUsage).toHaveBeenCalledTimes(observedUsage ? 1 : 0)
      expect(sessionLedgerForAttemptUsage).toHaveBeenCalledTimes(observedUsage ? 1 : 0)
      expect(executeTool).not.toHaveBeenCalled()
      const terminalEvents = (await history.read(invocationId)).events.filter((event) =>
        ['invocation-completed', 'invocation-failed', 'invocation-interrupted'].includes(event.kind)
      )
      expect(terminalEvents).toHaveLength(1)
      expect(terminalEvents[0]).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
      if (observedUsage) {
        expect(recordProviderAttemptUsage).toHaveBeenCalledWith(expect.objectContaining({
          invocationId, modelTurn: 1, attempt: 1, usage: { type: 'usage', inputTokens: 0, outputTokens: 0 }, finishReason: 'cancelled'
        }))
        expect(terminalEvents[0]?.payload).toMatchObject({ usage: observedUsage })
      } else {
        expect(terminalEvents[0]?.payload).not.toHaveProperty('usage')
      }
    }

    const invocationId = 'cancel-before-provider-dispatch'
    const controller = new AbortController()
    controller.abort()
    const registry = new ModelProviderRegistry()
    const dispatch = vi.fn(async function* () {
      yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'stop' as const }
    })
    registry.register(route, { providerId: 'pre-cancel-provider', stream: dispatch })
    const history = new MemoryHistory()
    const recordProviderAttemptUsage = vi.fn()
    const sessionLedgerForAttemptUsage = vi.fn()
    const permits = new InMemoryExecutionPermitStore()
    await expect(runAgentTurn({
      registry, routeId: route.routeId, invocationId,
      request: { messages: [{ role: 'user', content: 'already cancelled' }], maxTokens: 10, signal: controller.signal },
      history,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(async () => toolBinding), toolExecution: toolExecutionPort(permits, vi.fn()),
      recordProviderAttemptUsage, sessionLedgerForAttemptUsage, maxModelTurns: 1
    })).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
    expect(dispatch).not.toHaveBeenCalled()
    expect(recordProviderAttemptUsage).not.toHaveBeenCalled()
    expect(sessionLedgerForAttemptUsage).not.toHaveBeenCalled()
    expect((await history.read(invocationId)).events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
  })

  it('does not recover an iterator error that races after abort, while un-aborted network errors still fail', async () => {
    for (const aborted of [true, false]) {
      const invocationId = aborted ? 'iterator-error-after-abort' : 'iterator-error-without-abort'
      const registry = new ModelProviderRegistry()
      const controller = new AbortController()
      const dispatch = vi.fn(async function* () {
        if (aborted) controller.abort()
        throw new Error('network reset')
      })
      registry.register(route, { providerId: 'throwing-provider', stream: dispatch })
      const history = new MemoryHistory()
      const recoverProviderAttempt = vi.fn(async () => undefined)
      const permits = new InMemoryExecutionPermitStore()
      const input = {
        registry, routeId: route.routeId, invocationId,
        request: { messages: [{ role: 'user' as const, content: 'hello' }], maxTokens: 20, signal: controller.signal },
        history, safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
        prepareTool: vi.fn(async () => toolBinding),
        toolExecution: toolExecutionPort(permits, vi.fn(async () => ({ output: 'unused' }))),
        recoverProviderAttempt, maxModelTurns: 1
      }

      if (aborted) await expect(runAgentTurn(input)).rejects.toMatchObject({ code: 'TURN_CANCELLED' })
      else await expect(runAgentTurn(input)).rejects.toThrow('network reset')

      expect(dispatch).toHaveBeenCalledOnce()
      expect(recoverProviderAttempt).toHaveBeenCalledTimes(aborted ? 0 : 1)
      const events = (await history.read(invocationId)).events
      expect(events.filter((event) => ['invocation-completed', 'invocation-failed', 'invocation-interrupted'].includes(event.kind))).toHaveLength(1)
      expect(events.at(-1)).toMatchObject(aborted
        ? { kind: 'invocation-interrupted', payload: { status: 'cancelled' } }
        : { kind: 'invocation-failed', payload: { status: 'failed' } })
    }
  })

  it.each([
    { abort: false, reportUsage: true },
    { abort: true, reportUsage: true },
    { abort: true, reportUsage: false },
    { abort: true, reportUsage: true, timeout: true },
    { abort: true, reportUsage: true, abortAttempt: 2 }
  ])('retains failed stream usage in audit and totals, and audits dispatched aborts (%#)', async (scenario) => {
    const invocationId = `failed-stream-usage-${scenario.abort}-${scenario.reportUsage}-${scenario.abortAttempt ?? 1}`
    const registry = new ModelProviderRegistry()
    const controller = new AbortController()
    let calls = 0
    registry.register(route, { providerId: 'failed-stream-usage-provider', stream: async function* () {
      calls += 1
      if (calls === 1 && scenario.abortAttempt !== 2) {
        if (scenario.reportUsage) yield { type: 'usage' as const, inputTokens: 10, outputTokens: 3 }
        if (scenario.abort) controller.abort(scenario.timeout ? AGENT_TURN_TIMEOUT_ABORT_REASON : undefined)
        throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' })
      }
      if (calls === 1) throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' })
      if (scenario.abortAttempt === 2) {
        yield { type: 'usage' as const, inputTokens: 10, outputTokens: 3 }
        controller.abort()
        throw Object.assign(new Error('network reset'), { code: 'ECONNRESET' })
      }
      yield { type: 'text-delta' as const, text: 'recovered' }
      yield { type: 'usage' as const, inputTokens: 2, outputTokens: 1 }
      yield { type: 'finish' as const, reason: 'stop' as const }
    } })
    const history = new MemoryHistory()
    const permits = new InMemoryExecutionPermitStore()
    const recordProviderAttemptUsage = vi.fn()
    const sessionLedgerForAttemptUsage = vi.fn(async () => ({ usageReceipt: `attempt-${calls}` }))
    const recoverProviderAttempt = vi.fn(async ({ error, messages }) => error
      ? { kind: 'retry' as const, reasonCode: 'PROVIDER_SERVER_ERROR', messages, maxAttempts: 5, recoveryKind: 'transient' as const, plannedWaitMs: 0, recordTranscriptCompaction: false }
      : undefined)
    const run = runAgentTurn({
      registry, routeId: route.routeId, invocationId, history,
      request: { messages: [{ role: 'user', content: 'hello' }], maxTokens: 10, signal: controller.signal },
      maxModelTurns: 1,
      safetyGate: new SafetyGate({ capabilities: new CapabilityRegistry(), permitStore: permits, policy: { evaluate: async () => ({ kind: 'deny' as const, reasonCode: 'POLICY_DENY' as const }) } }),
      prepareTool: vi.fn(), toolExecution: toolExecutionPort(permits, vi.fn()),
      recordProviderAttemptUsage, sessionLedgerForAttemptUsage,
      recoverProviderAttempt
    })

    if (scenario.abort) await expect(run).rejects.toMatchObject({ code: scenario.timeout ? 'TURN_TIMED_OUT' : 'TURN_CANCELLED' })
    else await expect(run).resolves.toMatchObject({ usage: { inputTokens: 12, outputTokens: 4 } })

    const results = (await history.read(invocationId)).events.filter((event) => event.kind === 'provider-attempt-result')
    if (scenario.abort) {
      const auditedAttempt = scenario.abortAttempt ?? 1
      expect(results).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({
        attempt: auditedAttempt, physical: true, outcome: 'failed', errorClass: scenario.timeout ? 'TURN_TIMED_OUT' : 'TURN_CANCELLED',
        usage: scenario.reportUsage ? { status: 'reported', inputTokens: 10, outputTokens: 3 } : { status: 'unreported' },
        ...(scenario.reportUsage ? { sessionLedger: { usageReceipt: `attempt-${auditedAttempt}` } } : {})
      }) }))
      expect(results).toHaveLength(scenario.abortAttempt === 2 ? 2 : 1)
      expect(recoverProviderAttempt).toHaveBeenCalledTimes(scenario.abortAttempt === 2 ? 1 : 0)
    } else {
      expect(results).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({
        attempt: 1, physical: true, outcome: 'failed',
        usage: { status: 'reported', inputTokens: 10, outputTokens: 3 }, sessionLedger: { usageReceipt: 'attempt-1' }
      }) }))
      expect(results).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({
        attempt: 2, outcome: 'succeeded', usage: { status: 'reported', inputTokens: 2, outputTokens: 1 }
      }) }))
      expect(results).toHaveLength(2)
    }
  })

  it('cancels only turn A when different sessions share requestId and keeps B confirmation, tool, and History alive', async () => {
    const sharedRequestId = 'shared-cross-session-request'
    const sessionA = { sessionId: 'session-a', invocationId: 'invocation-a', turnId: 'turn-a', userText: 'A' }
    const sessionB = { sessionId: 'session-b', invocationId: 'invocation-b', turnId: 'turn-b', userText: 'B' }
    expect(sessionA.sessionId).not.toBe(sessionB.sessionId)
    expect(sessionA.turnId).not.toBe(sessionB.turnId)
    expect(sharedRequestId).toBe('shared-cross-session-request')
    const controllers = { A: new AbortController(), B: new AbortController() }
    const registries = new ModelProviderRegistry()
    const providerDispatches: string[] = []
    registries.register(route, { providerId: 'shared-request-provider', stream: async function* (call) {
      const owner = call.request.messages.find((message) => message.role === 'user')?.content
      const session = owner === 'A' ? sessionA : sessionB
      providerDispatches.push(session.turnId)
      const hasToolResult = call.request.messages.some((message) => message.role === 'tool')
      if (hasToolResult) {
        yield { type: 'text-delta' as const, text: `${session.userText} completed` }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'stop' as const }
      } else {
        yield { type: 'tool-call' as const, toolCallId: `tool-${session.userText}`, toolName: 'run_shell', input: { command: `echo ${session.userText}` } }
        yield { type: 'usage' as const, inputTokens: 1, outputTokens: 1 }
        yield { type: 'finish' as const, reason: 'tool-calls' as const }
      }
    } })
    const makeBinding = (session: typeof sessionA, toolCallId: string, phase: PermitBinding['phase']): PermitBinding => ({
      requestId: sharedRequestId, turnId: session.turnId, invocationId: session.invocationId,
      toolCallId, capabilityId: 'run_shell', inputSnapshotHash: `hash-${toolCallId}`,
      planDigest: `plan-${toolCallId}`, factsDigest: `facts-${toolCallId}`, authorizationVersion: 'auth-v1', phase
    })
    const histories = { A: new MemoryHistory(), B: new MemoryHistory() }
    const permits = { A: new InMemoryExecutionPermitStore(), B: new InMemoryExecutionPermitStore() }
    const executions = vi.fn(async (call: { invocationId: string }, signal: AbortSignal) => ({ output: `${call.invocationId}-tool-result` }))
    let enteredConfirmationCount = 0
    let markConfirmationsEntered!: () => void
    const confirmationsEntered = new Promise<void>((resolve) => { markConfirmationsEntered = resolve })
    let resolveBConfirmation!: (result: { kind: 'approved'; receipt: string; answerer: 'user' }) => void
    const confirmation = vi.fn(({ call, signal }: { call: { invocationId: string }; signal?: AbortSignal }) => {
      enteredConfirmationCount += 1
      if (enteredConfirmationCount === 2) markConfirmationsEntered()
      if (call.invocationId === sessionA.invocationId) {
        return new Promise<{ kind: 'cancelled' }>((resolve) => {
          signal?.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true })
        })
      }
      return new Promise<{ kind: 'approved'; receipt: string; answerer: 'user' }>((resolve) => { resolveBConfirmation = resolve })
    })
    const createTurn = (session: typeof sessionA, key: 'A' | 'B') => {
      const capabilityRegistry = new CapabilityRegistry()
      capabilityRegistry.define(session.invocationId, ['run_shell'])
      const permitsForTurn = permits[key]
      const safetyGate = new SafetyGate({
        capabilities: capabilityRegistry, permitStore: permitsForTurn,
        policy: { evaluate: async (binding) => binding.phase === 'initial-compat'
          ? { kind: 'ask' as const, confirmationId: `${session.turnId}-approval`, answerer: 'user' as const, reasonCode: 'shell-confirm' }
          : { kind: 'allow' as const, authorizationVersion: binding.authorizationVersion }
        }
      })      const toolExecution = createPermitBoundToolExecutionPort({
        permits: permitsForTurn, allowedPhase: 'recheck',
        resolveExpected: async (call) => makeBinding(session, call.toolCallId, 'recheck'),
        execute: async (call, signal) => executions(call, signal)
      })
      return runAgentTurn({
        registry: registries, routeId: route.routeId, invocationId: session.invocationId, turnId: session.turnId,
        sessionId: session.sessionId,
        request: { messages: [{ role: 'user', content: session.userText }], maxTokens: 20, signal: controllers[key].signal },
        history: histories[key], safetyGate,
        prepareTool: async (call, stage) => makeBinding(session, call.toolCallId, stage.kind === 'initial' ? 'initial-compat' : 'recheck'),
        confirmation,
        toolExecution,
        maxModelTurns: 2,
        isApprovalCandidate: () => true
      })
    }

    const turnA = createTurn(sessionA, 'A')
    const turnB = createTurn(sessionB, 'B')
    await confirmationsEntered
    controllers.A.abort()
    await expect(turnA).rejects.toMatchObject({ code: 'TURN_CANCELLED' })

    expect(controllers.B.signal.aborted).toBe(false)
    expect(resolveBConfirmation).toBeTypeOf('function')
    expect(executions).not.toHaveBeenCalled()
    expect((await histories.B.read(sessionB.invocationId)).events.some((event) => event.kind === 'approval-resolved')).toBe(false)

    resolveBConfirmation({ kind: 'approved', receipt: 'turn-b-approved', answerer: 'user' })
    await expect(turnB).resolves.toMatchObject({ text: 'B completed' })
    expect(executions).toHaveBeenCalledOnce()
    expect(executions).toHaveBeenCalledWith(expect.objectContaining({ invocationId: sessionB.invocationId }), expect.objectContaining({ aborted: false }))
    expect(providerDispatches).toEqual(['turn-a', 'turn-b', 'turn-b'])
    expect((await histories.A.read(sessionA.invocationId)).events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
    expect((await histories.B.read(sessionB.invocationId)).events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
    expect((await histories.B.read(sessionB.invocationId)).events.find((event) => event.kind === 'approval-resolved')).toMatchObject({
      kind: 'approval-resolved', payload: { toolCallId: 'tool-B', approved: true, outcome: 'approved' }
    })
  })

  describe('PlanRejectedError（计划期拒绝回传模型，D-1 定案）', () => {
    const planRejectionJson = '{"code":"SHELL_DIALECT_MISMATCH","caseId":"SHELL-DIALECT-001","signals":["posix-variable"],"hints":["改写命令"]}'

    it('prepareTool 抛 PlanRejectedError 时 turn 继续，拒绝物化为 is_error tool 消息回传模型', async () => {
      const registry = new ModelProviderRegistry()
      let modelCalls = 0
      let secondTurnToolMessages: CanonicalModelMessage[] = []
      registry.register(route, { providerId: 'fake', stream: (call) => {
        modelCalls += 1
        if (modelCalls === 1) {
          return stream(
            { type: 'tool-call', toolCallId: 'tc-plan-reject', toolName: 'lookup', input: { query: 'mixed dialect' } },
            { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
          )
        }
        secondTurnToolMessages = call.request.messages.filter((message) => message.role === 'tool') as CanonicalModelMessage[]
        return stream({ type: 'text-delta', text: 'recovered after plan rejection' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
      } })
      const capabilities = new CapabilityRegistry()
      capabilities.define('inv', ['lookup'])
      const permits = new InMemoryExecutionPermitStore()
      const history = new MemoryHistory()
      const planRejection = new PlanRejectedError('SHELL_DIALECT_MISMATCH', planRejectionJson)
      const afterToolResultSources: Array<{ kind: string; reasonCode?: string }> = []
      const result = await runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'inv', history,
        request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
        prepareTool: async () => { throw planRejection },
        toolExecution: toolExecutionPort(permits, async () => ({ output: 'unexpected execution' })),
        maxModelTurns: 2, toolResourceKeys: () => [], returnDeniedToolsToModel: true,
        observer: { onToolFinished: () => { /* source-side assertions live on afterToolResult */ } },
        afterToolResult: (_call, _result, source) => { if (source) afterToolResultSources.push({ kind: source.kind, reasonCode: source.reasonCode }) }
      })
      expect(result).toMatchObject({ text: 'recovered after plan rejection' })
      expect(modelCalls).toBe(2)
      expect(secondTurnToolMessages).toHaveLength(1)
      expect(secondTurnToolMessages[0]).toMatchObject({ role: 'tool', toolCallId: 'tc-plan-reject', content: planRejectionJson, isError: true })
      const events = (await history.read('inv')).events
      expect(events).toContainEqual(expect.objectContaining({
        kind: 'tool-call-not-dispatched',
        payload: expect.objectContaining({ toolCallId: 'tc-plan-reject', reason: 'SHELL_DIALECT_MISMATCH', replayContent: planRejectionJson, isError: true })
      }))
      // 审计口径与「策略拒绝」（safety-rejection）分离（D-1）
      expect(afterToolResultSources).toContainEqual({ kind: 'plan-rejection', reasonCode: 'SHELL_DIALECT_MISMATCH' })
    })

    it('PlanRejectedError 走 drain 语义：不中断 in-flight 工具，排队工具继续派发', async () => {
      const registry = new ModelProviderRegistry()
      let modelCalls = 0
      registry.register(route, { providerId: 'fake', stream: () => {
        modelCalls += 1
        return modelCalls === 1
          ? stream(
            { type: 'tool-call', toolCallId: 'tc-reject', toolName: 'lookup', input: { query: 'reject' } },
            { type: 'tool-call', toolCallId: 'tc-slow', toolName: 'lookup', input: { query: 'slow' } },
            { type: 'tool-call', toolCallId: 'tc-queued', toolName: 'lookup', input: { query: 'queued' } },
            { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
          )
          : stream({ type: 'text-delta', text: 'resumed' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
      } })
      const capabilities = new CapabilityRegistry()
      capabilities.define('inv', ['lookup'])
      const permits = new InMemoryExecutionPermitStore()
      const history = new MemoryHistory()
      let releaseSlow!: () => void
      const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve })
      const started: string[] = []
      const executed: string[] = []
      const execution = createPermitBoundToolExecutionPort<{ invocationId: string; toolCallId: string; toolName: string; input: Record<string, unknown>; signal?: AbortSignal }, { output: unknown }>({
        permits, allowedPhase: 'recheck',
        resolveExpected: async (call) => ({ ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: 'recheck' }),
        execute: async (call) => {
          started.push(call.toolCallId)
          if (call.input.query === 'slow') await slowGate
          executed.push(call.toolCallId)
          return { output: call.toolCallId }
        }
      })
      const turn = runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'inv', history,
        request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
        prepareTool: async (call, stage) => {
          if (call.toolCallId === 'tc-reject' && stage.kind === 'initial') throw new PlanRejectedError('SHELL_DIALECT_MISMATCH', planRejectionJson)
          return { ...toolBinding, invocationId: call.invocationId, toolCallId: call.toolCallId, capabilityId: call.toolName, phase: stage.kind === 'initial' ? 'initial-compat' as const : 'recheck' as const }
        },
        toolExecution: execution, maxModelTurns: 2, maxConcurrentTools: 2, toolResourceKeys: () => [], returnDeniedToolsToModel: true
      })
      await vi.waitFor(() => expect(started).toContain('tc-slow'))
      releaseSlow()
      await expect(turn).resolves.toMatchObject({ text: 'resumed' })
      expect(executed).toEqual(['tc-slow', 'tc-queued'])
      expect(modelCalls).toBe(2)
    })

    it('returnDeniedToolsToModel 未开启时 PlanRejectedError 仍致命（fatal-by-default 不变）', async () => {
      const registry = new ModelProviderRegistry()
      let modelCalls = 0
      registry.register(route, { providerId: 'fake', stream: () => {
        modelCalls += 1
        return stream(
          { type: 'tool-call', toolCallId: 'tc-plan-reject', toolName: 'lookup', input: { query: 'mixed dialect' } },
          { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
        )
      } })
      const capabilities = new CapabilityRegistry()
      capabilities.define('inv', ['lookup'])
      const permits = new InMemoryExecutionPermitStore()
      const history = new MemoryHistory()
      const planRejection = new PlanRejectedError('SHELL_DIALECT_MISMATCH', planRejectionJson)
      await expect(runAgentTurn({
        registry, routeId: route.routeId, invocationId: 'inv', history,
        request: { messages: [{ role: 'user', content: 'go' }], maxTokens: 100 },
        safetyGate: new SafetyGate({ capabilities, permitStore: permits, policy: { evaluate: async (binding) => ({ kind: 'allow', authorizationVersion: binding.authorizationVersion }) } }),
        prepareTool: async () => { throw planRejection },
        toolExecution: toolExecutionPort(permits, async () => ({ output: 'unexpected execution' })),
        maxModelTurns: 2, toolResourceKeys: () => []
      })).rejects.toBe(planRejection)
      expect(modelCalls).toBe(1)
    })
  })
})
