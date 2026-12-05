import { describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { DEFAULT_WECHAT_CONFIG } from '../../src/shared/wechatTypes'
import { createWeChatOutboundRegisteredTools, projectOutboundDeliveryPolicyFacts } from './wechatOutboundRegisteredTools'
import { executeRegisteredTool } from './toolInvocationCoordinator'
import { createPermitBoundCoordinatorDispatch } from './permitBoundCoordinatorDispatch'
import { createRegisteredAgentTurnTools } from './registeredAgentTurnTools'
import { TypedToolRegistry } from './plannedToolRegistry'
import { runAgentTurn } from '../../packages/agent-sdk/src/turn'
import { ModelProviderRegistry, type StreamChunk } from '../../packages/agent-sdk/src/model'
import { CapabilityRegistry } from '../../packages/agent-sdk/src/capability'
import { SafetyGate } from '../../packages/agent-sdk/src/safetyGate'
import { InMemoryExecutionPermitStore } from '../../packages/agent-sdk/src/executionPermit'
import { MemoryHistory } from '../../packages/agent-sdk/src/history'
import { ToolRevocationRegistry } from '../toolRevocationRegistry'
import { executeWeChatSend, WeChatOutboundExecutionUncertainError } from './weChatToolExecutor'
import { assertImOutboundAllowed } from '../../src/shared/confirmation/outboundClassification'
import { evaluateToolCallGate } from '../confirmation/toolCallGate'
import { createAgentSdkSafetyPolicy } from '../confirmation/agentSdkSafetyPolicy'
import { DEFAULT_POLICY_RULES } from '../../src/shared/policy/defaultRules'

function makeRuntime() {
  return {
    workDir: '/work/approved',
    sessionId: 'session-approved',
    lane: 'wechat',
    wechatConfig: { ...DEFAULT_WECHAT_CONFIG, enabled: true, loggedIn: true },
    remoteContext: {
      source: 'wechat' as const,
      messageId: 'message-approved',
      userId: 'wechat-user-approved',
      authOwner: 'wechat-owner',
      authorizationGeneration: 7,
      originSessionId: 'session-approved'
    }
  }
}

describe('WeChat outbound prepared registrations', () => {
  it('projects only host assessment evidence into policy facts and ignores model supplied contentFacts', async () => {
    const send = vi.fn()
    const [tool] = createWeChatOutboundRegisteredTools({ send: { name: 'wechat_send', execute: send } as never, reply: { name: 'wechat_reply', execute: vi.fn() } as never })
    const prepared = await tool!.begin({ userId: 'friend', text: 'token=sk-1234567890abcdefghijklmnop', contentFacts: { evidenceKinds: [] } }, {
      requestId: 'r', toolUseId: 't', executionContext: { workDir: '/tmp', sessionId: 's', lane: 'desktop' } as never
    })
    const gateFacts = tool!.getPreparedFacts?.(prepared.prepared) as { outboundPolicyFacts?: Array<{ kind: string; classification?: string }> }
    expect(gateFacts.outboundPolicyFacts).toEqual([expect.objectContaining({ kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern'] })])
    expect(gateFacts.outboundPolicyFacts?.[0]).not.toHaveProperty('classification')
    expect(JSON.stringify(gateFacts)).not.toContain('sk-1234567890')
    const callInput = { userId: 'friend', text: 'token=sk-1234567890abcdefghijklmnop' }
    const binding = { requestId: 'r', turnId: 'turn', invocationId: 'inv', toolCallId: 't', capabilityId: 'wechat_send', inputSnapshotHash: createHash('sha256').update('{"text":"token=sk-1234567890abcdefghijklmnop","userId":"friend"}').digest('hex'), planDigest: prepared.prepared.planDigest, factsDigest: prepared.prepared.factsDigest, authorizationVersion: 'v1', phase: 'initial-compat' as const, capability: { state: 'known-authorized' as const, id: 'wechat_send' } }
    const call = { invocationId: 'inv', toolCallId: 't', toolName: 'wechat_send', input: callInput }
    const policy = createAgentSdkSafetyPolicy({
      resolveToolCall: () => call,
      resolveGateArgs: async () => ({ toolName: 'wechat_send', toolInput: { userId: 'friend', text: 'token=sk-1234567890abcdefghijklmnop' }, sessionId: 's', lane: 'desktop', workDir: '/tmp', userDataDir: '/tmp', toolsConfig: {}, effectiveRules: DEFAULT_POLICY_RULES, lanePackage: 'standard', decisionCache: { lookup: () => null }, shellPrecheck: { touchTrustedCommand() {} } } as never),
      getPreparedFacts: (identity) => identity.toolCallId === 't' ? tool!.getPreparedFacts?.(prepared.prepared) : undefined,
      evaluateGate: evaluateToolCallGate
    })
    await expect(policy.evaluate(binding)).resolves.toMatchObject({ kind: 'ask', answerer: 'user', reasonCode: 'outbound-sensitive-standard-human' })
    prepared.fail()
    prepared.release()
  })

  it('sends a user-approved desktop wechat_send after binding it to the active desktop session', async () => {
    const sessionId = 'desktop-active-send-session'
    const workDir = '/tmp'
    const config = { ...DEFAULT_WECHAT_CONFIG, enabled: true, loggedIn: true }
    const platformSend = vi.fn(async () => undefined)
    const executor = {
      name: 'wechat_send',
      execute: (input: Record<string, unknown>, context: { workDir: string; sessionId: string; signal?: AbortSignal;
        outboundDeliveryFacts?: import('../../src/shared/confirmation/outboundClassification').ImOutboundFacts }) =>
        executeWeChatSend(input as { userId: string; text: string }, {
          workDir: context.workDir, sessionId: context.sessionId, signal: context.signal,
          outboundDeliveryFacts: context.outboundDeliveryFacts,
          botService: { getRawBot: () => ({ send: platformSend }) } as never,
          getWeChatConfig: () => config
        })
    }
    const [sendTool] = createWeChatOutboundRegisteredTools({ send: executor as never, reply: { name: 'wechat_reply', execute: vi.fn() } as never })

    const result = await executeRegisteredTool(sendTool!, { userId: 'recipient', text: 'hello from desktop' }, {
      requestId: 'desktop-active-send-request', toolUseId: 'desktop-active-send-call', signal: new AbortController().signal,
      userConfirmationReceipt: 'confirmation:user-approved', userConfirmationAnswerer: 'user',
      executionContext: { workDir, sessionId, lane: 'desktop', wechatConfig: config } as never
    }, { confirm: async () => true, dispatch: async (_handle, _context, execute) => execute(new AbortController().signal) })

    expect(result).toMatchObject({ success: true })
    expect(platformSend).toHaveBeenCalledOnce()
    expect(platformSend).toHaveBeenCalledWith('recipient', 'hello from desktop')
  })

  it('classifies an ordinary text reply for the authenticated current task as controlled without requiring an attachment', async () => {
    const runtime = {
      ...makeRuntime(),
      remoteContext: { ...makeRuntime().remoteContext, authOwner: 'wechat-user-approved', currentUserMessageId: 'current-message',
        taskBinding: { workflowId: 'im:request-text-reply', taskId: 'turn:request-text-reply', stepId: 'request', planRevision: 1, revision: 1 } }
    }
    const reply = vi.fn(async (_input: unknown, context: { outboundDeliveryFacts?: import('../../src/shared/confirmation/outboundClassification').ImOutboundFacts }) => ({
      success: context.outboundDeliveryFacts ? context.outboundDeliveryFacts.contentCompleteness === 'complete' : false
    }))
    const [, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })

    const result = await executeRegisteredTool(replyTool!, { text: 'Approved reply text' }, {
      requestId: 'request-text-reply', toolUseId: 'reply-text-only', signal: new AbortController().signal,
      executionContext: runtime as never
    }, { confirm: async () => true, dispatch: async (_handle, _context, execute) => execute(new AbortController().signal) })

    expect(result).toMatchObject({ success: true })
    expect(reply.mock.calls[0]?.[1].outboundDeliveryFacts).toMatchObject({
      purpose: 'task-reply', chatType: 'p2p', contentCompleteness: 'complete',
      contentAssessment: { source: 'host', classification: 'ordinary', content: 'Approved reply text' },
      hasAttachment: false
    })
  })

  it('a cached allow and user approval still cannot turn a sensitive attachment into a task reply', async () => {
    const runtime = makeRuntime()
    let preparedFacts: import('../../src/shared/confirmation/outboundClassification').ImOutboundFacts | undefined
    const sideEffect = vi.fn(async () => undefined)
    const sendExecutor = vi.fn(async (_input: unknown, context: { outboundDeliveryFacts?: import('../../src/shared/confirmation/outboundClassification').ImOutboundFacts }) => {
      preparedFacts = context.outboundDeliveryFacts
      if (preparedFacts?.purpose !== 'task-reply' || preparedFacts.recipient !== preparedFacts.trustedRecipient) return { success: false, error: 'ACTIVE_OUTBOUND_REQUIRES_SEPARATE_AUTHORIZATION' }
      await sideEffect()
      return { success: true }
    })
    const [sendTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: sendExecutor } as never,
      reply: { name: 'wechat_reply', execute: vi.fn() } as never
    })
    const input = { userId: 'wechat-user-approved', text: 'send report', filePath: 'private-export.txt' }
    let gateCalls = 0
    const result = await executeRegisteredTool(sendTool!, input, {
      requestId: 'cached-allow-sensitive-outbound', toolUseId: 'cached-allow-sensitive-outbound-call', signal: new AbortController().signal,
      executionContext: runtime as never
    }, {
      decide: async () => { gateCalls += 1; return true },
      confirm: async () => true,
      dispatch: async (_handle, _context, execute) => execute(new AbortController().signal)
    })

    expect(gateCalls).toBe(1)
    expect(sendExecutor).toHaveBeenCalledOnce()
    expect(preparedFacts).toMatchObject({ purpose: 'active-send', modelRecipient: 'wechat-user-approved' })
    expect(sideEffect).not.toHaveBeenCalled()
    expect(result).toMatchObject({ success: false, error: 'ACTIVE_OUTBOUND_REQUIRES_SEPARATE_AUTHORIZATION' })
  })

  it.each(['wechat_send', 'wechat_reply'] as const)(
    'dispatches host-classified sensitive content only through the user-approved policy path for %s', async (toolName) => {
      const body = 'api_key=sk-00000000000000000000000000000000'
      const runtime = {
        ...makeRuntime(),
        remoteContext: { ...makeRuntime().remoteContext, authOwner: 'wechat-user-approved', currentUserMessageId: 'current-message',
          taskBinding: { workflowId: 'im:request-sensitive', taskId: 'turn:request-sensitive', stepId: 'request', planRevision: 1, revision: 1 } }
      }
      const platformSend = vi.fn(async () => undefined)
      const execute = vi.fn(async (input: Record<string, unknown>, context: { outboundDeliveryFacts?: import('../../src/shared/confirmation/outboundClassification').ImOutboundFacts }) => {
        const facts = context.outboundDeliveryFacts!
        expect(facts.contentAssessment?.classification).toBe('sensitive')
        assertImOutboundAllowed(facts, { channel: 'wechat', body: String(input.text), sessionId: runtime.sessionId,
          recipient: toolName === 'wechat_send' ? String(input.userId) : runtime.remoteContext.userId })
        await platformSend()
        return { success: true }
      })
      const [send, reply] = createWeChatOutboundRegisteredTools({
        send: { name: 'wechat_send', execute } as never,
        reply: { name: 'wechat_reply', execute } as never
      })
      const tool = toolName === 'wechat_send' ? send! : reply!
      const input = toolName === 'wechat_send' ? { userId: 'third-party', text: body } : { text: body }

      await expect(executeRegisteredTool(tool, input, {
        requestId: `confirmed-sensitive-${toolName}`, toolUseId: `confirmed-sensitive-${toolName}-call`,
        signal: new AbortController().signal, executionContext: runtime as never,
        userConfirmationReceipt: 'confirmation:user-approved', userConfirmationAnswerer: 'user'
      }, { confirm: async () => true, dispatch: async (_handle, _context, dispatch) => dispatch(new AbortController().signal) }))
        .resolves.toMatchObject({ success: true })
      expect(platformSend).toHaveBeenCalledOnce()
    }
  )

  it('binds reply purpose, origin session and recipient from authenticated host context, never from model input', async () => {
    const runtime = makeRuntime()
    const reply = vi.fn(async () => ({ success: true }))
    const [, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })
    await executeRegisteredTool(replyTool!, { text: 'hello', userId: 'attacker-recipient' }, {
      requestId: 'request-delivery-binding', toolUseId: 'reply-delivery-binding', signal: new AbortController().signal,
      executionContext: runtime as never
    }, {
      confirm: async () => true,
      dispatch: async (_handle, _context, execute) => execute(new AbortController().signal)
    })

    const context = reply.mock.calls[0]?.[1] as { outboundDeliveryFacts?: Record<string, unknown> }
    expect(context.outboundDeliveryFacts).toMatchObject({
      purpose: 'task-reply', channel: 'wechat', originSessionId: 'session-approved',
      trustedRecipient: 'wechat-user-approved', modelRecipient: 'attacker-recipient',
      content: 'hello', contentAssessment: { source: 'host', content: 'hello', classification: 'ordinary' }
    })
    expect(context.outboundDeliveryFacts).toMatchObject({ modelRecipient: expect.any(String) })
  })

  it.each(['wechat_send', 'wechat_reply'] as const)(
    '真实 %s adapter 在 claim barrier 中授权版本变化时不触发出站执行器',
    async (toolName) => {
      const runtime = makeRuntime()
      const requestId = `request-${toolName}-version`
      const toolUseId = `call-${toolName}-version`
      const input = toolName === 'wechat_send' ? { userId: 'target-user', text: 'must not send' } : { text: 'must not reply' }
      const executor = vi.fn(async () => ({ success: true }))
      const adapters = createWeChatOutboundRegisteredTools({
        send: { name: 'wechat_send', execute: toolName === 'wechat_send' ? executor : vi.fn() } as never,
        reply: { name: 'wechat_reply', execute: toolName === 'wechat_reply' ? executor : vi.fn() } as never
      })
      const registered = adapters.find((tool) => tool.name === toolName)!
      const revocations = new ToolRevocationRegistry()
      revocations.registerToolRevocationRequest(requestId, 'wechat', `turn-${toolName}-version`)
      const ledger = new InMemoryExecutionAdmissionCoordinator()
      let reachedClaim!: () => void
      let releaseClaim!: () => void
      const atClaim = new Promise<void>((resolve) => { reachedClaim = resolve })
      const barrier = new Promise<void>((resolve) => { releaseClaim = resolve })
      const admission = {
        markPermitConsumed: (permitId: string, binding: Parameters<typeof ledger.markPermitConsumed>[1]) => ledger.markPermitConsumed(permitId, binding),
        beginDispatch: async (...args: Parameters<typeof ledger.beginDispatch>) => {
          reachedClaim()
          await barrier
          return ledger.beginDispatch(...args)
        },
        invalidate: (...args: Parameters<typeof ledger.invalidate>) => ledger.invalidate(...args),
        settle: (permitId: string) => ledger.settle(permitId)
      }
      let authorizationVersion = 'wechat-policy-v1'
      const dispatch = createPermitBoundCoordinatorDispatch({
        requestId, turnId: `turn-${toolName}-version`, canonicalInput: input,
        authorizationVersion, currentAuthorizationVersion: () => authorizationVersion,
        targetVersion: 'wechat-target-v1', phase: 'recheck', initialFactsHash: 'facts-v1',
        isAllowed: () => !revocations.isToolRevoked(requestId, toolName),
        recheck: async () => ({ allowed: true, authorizationVersion: 'wechat-policy-v1', targetVersion: 'wechat-target-v1', factsHash: 'facts-v1' }),
        safetyPolicy: { evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'wechat-policy-v1' }) },
        toolRevocations: revocations, admission
      })
      const signal = new AbortController().signal
      const result = executeRegisteredTool(registered, input, {
        requestId, toolUseId, signal, executionContext: runtime as never
      }, { confirm: async () => true, dispatch })

      await atClaim
      expect(executor).not.toHaveBeenCalled()
      authorizationVersion = 'wechat-policy-v2'
      releaseClaim()
      await expect(result).rejects.toThrow('AUTHORIZATION_STALE')
      expect(executor).not.toHaveBeenCalled()
      expect(ledger.activeLeaseCount(requestId)).toBe(0)
    }
  )

  it('确认后入站 messageId 被替换时在 dispatch 前拒绝 reply', async () => {
    const runtime = makeRuntime()
    const reply = vi.fn(async () => ({ success: true }))
    const [send, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })
    let dispatched = false

    await expect(executeRegisteredTool(replyTool!, { text: 'hello' }, {
      requestId: 'request-approved', toolUseId: 'reply-1', signal: new AbortController().signal,
      executionContext: runtime as never
    }, {
      confirm: async () => {
        runtime.remoteContext.messageId = 'message-replaced'
        return true
      },
      dispatch: async (_handle, _context, execute) => {
        dispatched = true
        return execute(new AbortController().signal)
      }
    })).rejects.toThrow('WECHAT_OUTBOUND_PREPARED_BINDING_CHANGED')

    expect(dispatched).toBe(false)
    expect(reply).not.toHaveBeenCalled()
    expect(send).toBeDefined()
  })

  it('拒绝已切换到旧会话的 reply，派发前不调用发送器', async () => {
    const runtime = makeRuntime()
    const reply = vi.fn(async () => ({ success: true }))
    const [, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })
    let dispatched = false
    await expect(executeRegisteredTool(replyTool!, { text: 'hello' }, {
      requestId: 'request-stale-reply-session', toolUseId: 'reply-stale-session', signal: new AbortController().signal,
      executionContext: runtime as never
    }, {
      confirm: async () => {
        runtime.sessionId = 'session-stale-target'
        return true
      },
      dispatch: async (_handle, _context, execute) => {
        dispatched = true
        return execute(new AbortController().signal)
      }
    })).rejects.toThrow('WECHAT_OUTBOUND_PREPARED_BINDING_CHANGED')

    expect(dispatched).toBe(false)
    expect(reply).not.toHaveBeenCalled()
  })

  it('Hosted wechat_reply 在用户确认期间入站 messageId 改变时不派发且不重试回复', async () => {
    const runtime = makeRuntime()
    const reply = vi.fn(async () => ({ success: true }))
    const [, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })
    const toolRegistry = new TypedToolRegistry()
    toolRegistry.register(replyTool!)
    const invocationId = 'inv-wechat-reply-confirm-message-drift'
    const requestId = 'request-wechat-reply-confirm-message-drift'
    const turnId = 'turn-wechat-reply-confirm-message-drift'
    const permits = new InMemoryExecutionPermitStore()    const tools = createRegisteredAgentTurnTools({
      requestId, turnId, registry: toolRegistry, permits, createExecutionContext: () => runtime,
      resolveAuthorizationVersion: () => 'wechat-policy-v1'
    })
    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['wechat_reply'])
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: {
      evaluate: async (binding) => binding.phase === 'initial-compat'
        ? { kind: 'ask' as const, confirmationId: 'reply-confirm-1', answerer: 'user' as const, reasonCode: 'remote-reply-confirmation' }
        : { kind: 'allow' as const, authorizationVersion: 'wechat-policy-v1' }
    } })
    const route = { routeId: 'wechat-reply-confirm-message-drift', protocol: 'anthropic-messages', dialect: 'test-v1', adapterVersion: '1', modelId: 'test-model' }
    const providers = new ModelProviderRegistry()
    async function* chunks(...values: StreamChunk[]) { yield* values }
    const responses = [
      chunks({ type: 'tool-call', toolCallId: 'reply-confirm-call', toolName: 'wechat_reply', input: { text: 'reply to approved message' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      chunks({ type: 'text-delta', text: '入站消息已变化，未发送回复。' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    let providerCalls = 0
    providers.register(route, { providerId: 'wechat-reply-confirm-message-drift-test', stream: () => { providerCalls += 1; return responses.shift()! } })
    const history = new MemoryHistory()

    const result = await runAgentTurn({
      registry: providers, routeId: route.routeId, invocationId, turnId,
      request: { messages: [{ role: 'user', content: 'reply to the current message' }], maxTokens: 80, tools: [{ name: 'wechat_reply', description: 'reply', inputSchema: { type: 'object' } }] },
      safetyGate, prepareTool: tools.prepareTool, discardPreparedTool: tools.discardPreparedTool,
      toolExecution: tools.toolExecution, maxModelTurns: 2, history, returnDeniedToolsToModel: true,
      confirmation: async () => {
        runtime.remoteContext.messageId = 'message-replaced-during-confirmation'
        return { kind: 'approved' as const, receipt: 'user-confirmation-receipt', answerer: 'user' as const, cause: 'user-approved' }
      }
    })

    expect(result.text).toBe('入站消息已变化，未发送回复。')
    expect(providerCalls).toBe(2)
    expect(reply).not.toHaveBeenCalled()
    const events = (await history.read(invocationId)).events
    expect(events).toContainEqual(expect.objectContaining({
      kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'reply-confirm-call' })
    }))
    expect(events.some(({ kind }) => kind === 'tool-call-started' || kind === 'tool-call-finished')).toBe(false)
    expect(events.at(-1)?.kind).toBe('invocation-completed')
    expect(permits.activeLeaseCount(requestId)).toBe(0)
  })

  it('执行时仍以准备记录里的工作目录和远程消息身份构造 reply 上下文', async () => {
    const runtime = makeRuntime()
    const reply = vi.fn(async (_input: unknown, _context: unknown) => ({ success: true }))
    const [, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })

    await expect(executeRegisteredTool(replyTool!, { text: 'hello' }, {
      requestId: 'request-approved', toolUseId: 'reply-2', signal: new AbortController().signal,
      executionContext: runtime as never
    }, {
      confirm: async () => true,
      dispatch: async (_handle, _context, execute) => execute(new AbortController().signal)
    })).resolves.toMatchObject({ success: true })

    expect(reply).toHaveBeenCalledWith({ text: 'hello' }, expect.objectContaining({
      workDir: '/work/approved',
      sessionId: 'session-approved',
      remoteContext: expect.objectContaining({ messageId: 'message-approved', userId: 'wechat-user-approved' })
    }))
  })

  it('Hosted WeChat reply claim 后撤权且 acknowledgement 晚到时不重放结果', async () => {
    const runtime = makeRuntime()
    const revocations = new ToolRevocationRegistry()
    revocations.registerToolRevocationRequest('request-reply-revoke', 'wechat', 'turn-reply-revoke')
    let observedSignal: AbortSignal | undefined
    let enteredReply!: () => void
    const atReply = new Promise<void>((resolve) => { enteredReply = resolve })
    const reply = vi.fn(async (_input: unknown, context: { signal: AbortSignal; runtimeContext: { remoteContext: { messageId: string; userId: string } } }) => {
      observedSignal = context.signal
      enteredReply()
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { success: false, error: 'cancelled after dispatch claim', userMessage: '回复已取消。' }
    })
    const [send, replyTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: vi.fn() } as never,
      reply: { name: 'wechat_reply', execute: reply } as never
    })
    const registry = new TypedToolRegistry()
    registry.register(replyTool!)
    const permits = new InMemoryExecutionPermitStore()    const tools = createRegisteredAgentTurnTools({
      requestId: 'request-reply-revoke', turnId: 'turn-reply-revoke', registry, permits, toolRevocations: revocations,
      createExecutionContext: () => ({ runtimeContext: runtime }),
      resolveAuthorizationVersion: () => 'wechat-policy-v1'
    })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-wechat-reply-revoke', ['wechat_reply'])
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: {
      evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'wechat-policy-v1' })
    } })
    const route = { routeId: 'wechat-reply-revoke', protocol: 'anthropic-messages', dialect: 'test-v1', adapterVersion: '1', modelId: 'test-model' }
    const providers = new ModelProviderRegistry()
    async function* chunks(...values: StreamChunk[]) { yield* values }
    const responses = [
      chunks({ type: 'tool-call', toolCallId: 'reply-revoke-call', toolName: 'wechat_reply', input: { text: 'hello' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      chunks({ type: 'text-delta', text: '回复已取消。' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    let providerCalls = 0
    providers.register(route, { providerId: 'wechat-reply-revoke-test', stream: () => { providerCalls += 1; return responses.shift()! } })
    const history = new MemoryHistory()
    const turn = runAgentTurn({
      registry: providers, routeId: route.routeId, invocationId: 'inv-wechat-reply-revoke', turnId: 'turn-reply-revoke',
      request: { messages: [{ role: 'user', content: 'reply to this WeChat message' }], maxTokens: 80, tools: [{ name: 'wechat_reply', description: 'reply', inputSchema: { type: 'object' } }] },
      safetyGate, prepareTool: tools.prepareTool, discardPreparedTool: tools.discardPreparedTool,
      toolExecution: tools.toolExecution, maxModelTurns: 2, history
    })

    await atReply
    expect(observedSignal?.aborted).toBe(false)
    expect(reply).toHaveBeenCalledWith({ text: 'hello' }, expect.objectContaining({
      signal: observedSignal,
      runtimeContext: expect.objectContaining({ remoteContext: expect.objectContaining({ messageId: 'message-approved', userId: 'wechat-user-approved' }) })
    }))
    expect(revocations.revokeToolForLane('wechat', 'wechat_reply')).toBe(1)
    expect(observedSignal?.aborted).toBe(true)
    await expect(turn).rejects.toMatchObject({ name: 'AgentTurnLifecycleInvalidatedError' })
    const events = (await history.read('inv-wechat-reply-revoke')).events
    expect(events.map(({ kind }) => kind)).toContain('tool-call-started')
    expect(events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({ executionOutcome: 'unknown-after-dispatch', invocationDisposition: 'authorization-invalidated' })
    expect(events.some(({ kind }) => kind === 'tool-call-not-dispatched')).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'authorization-revoked' } })
    expect(providerCalls).toBe(1)
    expect(permits.activeLeaseCount('request-reply-revoke')).toBe(0)
    expect(send).toBeDefined()
  })

  it('Hosted WeChat send claim 后撤权且 acknowledgement 晚到时不重放结果', async () => {
    const runtime = makeRuntime()
    const revocations = new ToolRevocationRegistry()
    revocations.registerToolRevocationRequest('request-send-revoke', 'wechat', 'turn-send-revoke')
    let observedSignal: AbortSignal | undefined
    let enteredSend!: () => void
    const atSend = new Promise<void>((resolve) => { enteredSend = resolve })
    const sendExecutor = vi.fn(async (_input: unknown, context: { signal: AbortSignal; runtimeContext: { remoteContext: { userId: string } } }) => {
      observedSignal = context.signal
      enteredSend()
      await new Promise<void>((resolve) => context.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { success: false, error: 'cancelled after dispatch claim', userMessage: '消息发送已取消。' }
    })
    const [sendTool] = createWeChatOutboundRegisteredTools({
      send: { name: 'wechat_send', execute: sendExecutor } as never,
      reply: { name: 'wechat_reply', execute: vi.fn() } as never
    })
    const registry = new TypedToolRegistry()
    registry.register(sendTool!)
    const permits = new InMemoryExecutionPermitStore()    const tools = createRegisteredAgentTurnTools({
      requestId: 'request-send-revoke', turnId: 'turn-send-revoke', registry, permits, toolRevocations: revocations,
      createExecutionContext: () => ({ runtimeContext: runtime }),
      resolveAuthorizationVersion: () => 'wechat-policy-v1'
    })
    const capabilities = new CapabilityRegistry()
    capabilities.define('inv-wechat-send-revoke', ['wechat_send'])
    const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: {
      evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'wechat-policy-v1' })
    } })
    const route = { routeId: 'wechat-send-revoke', protocol: 'anthropic-messages', dialect: 'test-v1', adapterVersion: '1', modelId: 'test-model' }
    const providers = new ModelProviderRegistry()
    async function* chunks(...values: StreamChunk[]) { yield* values }
    const responses = [
      chunks({ type: 'tool-call', toolCallId: 'send-revoke-call', toolName: 'wechat_send', input: { userId: 'target-user', text: 'hello' } }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }),
      chunks({ type: 'text-delta', text: '消息发送已取消。' }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'stop' })
    ]
    let providerCalls = 0
    providers.register(route, { providerId: 'wechat-send-revoke-test', stream: () => { providerCalls += 1; return responses.shift()! } })
    const history = new MemoryHistory()
    const turn = runAgentTurn({
      registry: providers, routeId: route.routeId, invocationId: 'inv-wechat-send-revoke', turnId: 'turn-send-revoke',
      request: { messages: [{ role: 'user', content: 'send this WeChat message' }], maxTokens: 80, tools: [{ name: 'wechat_send', description: 'send', inputSchema: { type: 'object' } }] },
      safetyGate, prepareTool: tools.prepareTool, discardPreparedTool: tools.discardPreparedTool,
      toolExecution: tools.toolExecution, maxModelTurns: 2, history
    })

    await atSend
    expect(observedSignal?.aborted).toBe(false)
    expect(sendExecutor).toHaveBeenCalledWith({ userId: 'target-user', text: 'hello' }, expect.objectContaining({
      signal: observedSignal,
      runtimeContext: expect.objectContaining({ remoteContext: expect.objectContaining({ userId: 'wechat-user-approved' }) })
    }))
    expect(revocations.revokeToolForLane('wechat', 'wechat_send')).toBe(1)
    expect(observedSignal?.aborted).toBe(true)
    await expect(turn).rejects.toMatchObject({ name: 'AgentTurnLifecycleInvalidatedError' })
    const events = (await history.read('inv-wechat-send-revoke')).events
    expect(events.map(({ kind }) => kind)).toContain('tool-call-started')
    expect(events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({ executionOutcome: 'unknown-after-dispatch', invocationDisposition: 'authorization-invalidated' })
    expect(events.some(({ kind }) => kind === 'tool-call-not-dispatched')).toBe(false)
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'authorization-revoked' } })
    expect(providerCalls).toBe(1)
    expect(permits.activeLeaseCount('request-send-revoke')).toBe(0)
  })

  it.each(['wechat_send', 'wechat_reply'] as const)(
    'Hosted WeChat %s 在出站请求发出后撤权时以 unknown-after-dispatch 收尾', async (toolName) => {
      const runtime = makeRuntime()
      const requestId = `request-${toolName}-unknown`
      const invocationId = `inv-${toolName}-unknown`
      const turnId = `turn-${toolName}-unknown`
      const revocations = new ToolRevocationRegistry()
      revocations.registerToolRevocationRequest(requestId, 'wechat', turnId)
      let executionSignal!: AbortSignal
      let enteredOutbound!: () => void
      const atOutbound = new Promise<void>((resolve) => { enteredOutbound = resolve })
      const operation = toolName === 'wechat_send' ? 'send' as const : 'reply' as const
      const outbound = vi.fn(async (_input: unknown, context: { signal: AbortSignal }) => {
        executionSignal = context.signal
        enteredOutbound()
        await new Promise<void>((_resolve, reject) => context.signal.addEventListener(
          'abort', () => reject(new WeChatOutboundExecutionUncertainError(operation)), { once: true }
        ))
      })
      const adapters = createWeChatOutboundRegisteredTools({
        send: { name: 'wechat_send', execute: toolName === 'wechat_send' ? outbound : vi.fn() } as never,
        reply: { name: 'wechat_reply', execute: toolName === 'wechat_reply' ? outbound : vi.fn() } as never
      })
      const tool = adapters.find((adapter) => adapter.name === toolName)!
      const registry = new TypedToolRegistry()
      registry.register(tool)
      const permits = new InMemoryExecutionPermitStore()      const tools = createRegisteredAgentTurnTools({
        requestId, turnId, registry, permits, toolRevocations: revocations,
        createExecutionContext: () => ({ runtimeContext: runtime }),
        resolveAuthorizationVersion: () => 'wechat-policy-v1'
      })
      const capabilities = new CapabilityRegistry()
      capabilities.define(invocationId, [toolName])
      const safetyGate = new SafetyGate({ capabilities, permitStore: permits, policy: {
        evaluate: async () => ({ kind: 'allow' as const, authorizationVersion: 'wechat-policy-v1' })
      } })
      const route = { routeId: `wechat-${toolName}-unknown`, protocol: 'anthropic-messages', dialect: 'test-v1', adapterVersion: '1', modelId: 'test-model' }
      const providers = new ModelProviderRegistry()
      async function* chunks(...values: StreamChunk[]) { yield* values }
      let providerCalls = 0
      const input = toolName === 'wechat_send' ? { userId: 'target-user', text: 'hello' } : { text: 'hello' }
      providers.register(route, { providerId: `wechat-${toolName}-unknown-test`, stream: () => {
        providerCalls += 1
        return chunks({ type: 'tool-call', toolCallId: `${toolName}-unknown-call`, toolName, input }, { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' })
      } })
      const history = new MemoryHistory()
      const turn = runAgentTurn({
        registry: providers, routeId: route.routeId, invocationId, turnId,
        request: { messages: [{ role: 'user', content: `perform ${toolName}` }], maxTokens: 80, tools: [{ name: toolName, description: toolName, inputSchema: { type: 'object' } }] },
        safetyGate, prepareTool: tools.prepareTool, discardPreparedTool: tools.discardPreparedTool,
        toolExecution: tools.toolExecution, maxModelTurns: 2, history
      })

      await atOutbound
      expect(outbound).toHaveBeenCalledOnce()
      expect(executionSignal.aborted).toBe(false)
      expect(revocations.revokeToolForLane('wechat', toolName)).toBe(1)
      await expect(turn).rejects.toMatchObject({ name: 'AgentTurnLifecycleInvalidatedError' })
      expect(executionSignal.aborted).toBe(true)
      const events = (await history.read(invocationId)).events
      expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { reason: 'authorization-revoked' } })
      expect(events.find(({ kind }) => kind === 'tool-call-finished')?.payload).toMatchObject({ executionOutcome: 'unknown-after-dispatch', invocationDisposition: 'authorization-invalidated' })
      expect(providerCalls).toBe(1)
      expect(permits.activeLeaseCount(requestId)).toBe(0)
    }
  )
})
