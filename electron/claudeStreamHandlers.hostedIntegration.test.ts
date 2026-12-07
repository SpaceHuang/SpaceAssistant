import type { InMemoryExecutionPermitStore } from '../../packages/agent-sdk/src/executionPermit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebContents } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { appendMessage, claimQueuedTurnAtomically, createPersistedTurn, createSession, enqueueAgentSessionMessageInScope, enqueueQueuedUserMessage, getPersistedTurn, getQueueInputReceipt, getSessionMessageRevisionSnapshot, prepareTurnAtomically, setPersistedTurnExecutionConfig, updatePersistedTurnState, updateQueuedUserMessageContent } from './database/operations'
import { openDatabase, setConfigValue, type AppDatabase } from './database'
import { DEFAULT_BROWSER_CONFIG, DEFAULT_TOOLS_CONFIG } from '../src/shared/domainTypes'
import { MODEL_BASELINE } from '../src/shared/modelBaseline'
import { createAgentRuntime } from './runtime/agentRuntime'
import { createDesktopAgentRuntime } from './runtime/desktopAgentRuntime'
import { ChatCancelRegistry } from './chatCancelRegistry'
import { resetDefaultAgentRuntimeForTests, setDefaultAgentRuntime } from './runtime/agentRuntimeDefaults'
import { createBuiltinToolRegistry } from './tools/builtinExecutors'
import { readFileExecutor } from './tools/builtinExecutors'
import { listDirectoryExecutor } from './tools/builtinExecutors'
import { grepExecutor } from './tools/builtinExecutors'
import { editFileExecutor, writeFileExecutor } from './tools/builtinExecutors'
import { runScriptExecutor } from './tools/builtinExecutors'
import * as runShellExecutor from './tools/runShellExecutor'
import { browserExecutor } from './tools/browserExecutor'
import { ToolRevocationRegistry } from './toolRevocationRegistry'
import { createDesktopAnthropicRouteProfile } from './piAiAnthropicBridge'
import { SqliteAgentHistory } from './runtime/sqliteAgentHistory'
import { getDbConnection } from './database'
import { sessionLedgerLocationIdentity } from './sessionLedgerIdentity'
import { ensureLegacyLedgerReadiness } from './sessionLedgerReadiness'
import { runApprovalAgent } from './confirmation/approvalAgent'
import { PolicyAuthorizationChangeRegistry } from './runtime/policyAuthorizationChangeRegistry'
import { readPolicyPackages, writePolicyPackages } from './confirmation/policyRulesRuntime'
import { createAnthropicStreamHarness } from './testSupport/anthropicStreamHarness'
import { appendCompactionTransaction, ensureToolCallEvent, ensureToolResultEvent, ensureTurnEndEvent, getSessionEventSink, readSessionEvents } from './sessionEvents'
import { prepareToolConfirm, submitToolConfirmResponse, waitForToolConfirm } from './toolConfirmRegistry'
import { MCP_CONFIG_KEYS } from './mcp/mcpConfigStore'
import { McpConnectionManager } from './mcp/mcpConnectionManager'
import { registerMcpIpcHandlers } from './mcp/mcpIpc'
import { capabilityRegistry } from './capabilities/registry'
import { invalidateSkillsCache } from './skills/skillCache'
import { scanSkills } from './skills/skillScanner'
import { createSkillTurnScope } from './skills/skillTurnScope'
import { isTruncatedToolResultContent } from '../src/shared/oversizedToolResult'
import { MAX_TOOL_RESULT_CONTENT_CHARS } from '../src/shared/toolResultLimits'
import { getUsageStepFactsForTurn, getUsageTurnFact, updateSession } from './database/operations'
import { queryUsageAttribution } from './usageStats/usageStatsQueries'
import type { AssistantFactEvent } from '../src/shared/assistantFactAggregator'
import { logAgentEvent } from './agentLogger/agentLogger'
import { computeCompactionSummaryHash, foldCompactionEvents } from '../src/shared/compactionEvents'
import { createSessionTurnRuntime, createSqliteSessionStorage } from './sessionStorage/sqliteSessionStorage'
import { restorePersistedTurnSnapshotsDetailed } from './sessionStorage/recoveryHelpers'
import { createBoundSessionContextAdapter } from './sessionStorage/contextPortRegistry'
import { commitSessionTranscript, readSessionTranscript } from './database/sessionTranscript'
import { certifyCanonicalSessionApiRead, setCanonicalApiReadFeatureEnabled } from './sessionStorage/certification'
import { enableCanonicalSessionWriteAuthority } from './sessionStorage/infrastructure/sqlite/sessionContentWriteAuthority'
import { registerAgentIpc } from './ipc/agentProtocolIpc'
import { createAcceptedTurn } from '../src/shared/acceptedTurn'
import { acceptTurnContext, readAcceptedTurn } from './database/acceptedTurnStorage'
import { queueInputFingerprint } from './queueInputFingerprint'

const hostedTestUserDataDir = path.join(os.tmpdir(), 'spaceassistant-hosted-test-user-data')

function expectUnknownToolOutcome(events: readonly { kind: string; payload: unknown }[], toolCallId: string) {
  expect(events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({
    toolCallId, success: false, executionOutcome: 'unknown-after-dispatch', executorEntry: 'entered'
  }) }))
}

function expectLifecycleTerminal(events: readonly { kind: string; payload: unknown }[], invalidation: 'request-cancel' | 'cancel' | 'revoke' | 'authorization-change') {
  if (invalidation === 'request-cancel' || invalidation === 'cancel') {
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
  } else if (invalidation === 'revoke') {
    expect(events.at(-1)?.kind).toMatch(/invocation-(interrupted|completed)/)
  } else {
    expect(events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'interrupted', reason: 'authorization-changed' } })
  }
}

const handlers = new Map<string, (...args: unknown[]) => unknown>()
const hostedRuntimeFailureInjection = vi.hoisted(() => ({ requestId: '', composeCalls: 0 }))
const summaryStub = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('electron', () => ({
  app: { getLocale: vi.fn(() => 'en-US') },
  safeStorage: { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn((value: Buffer) => value.toString()) },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)),
    removeHandler: vi.fn((channel: string) => handlers.delete(channel))
  }
}))
vi.mock('./secureApiKey', () => ({
  isSecretStorageAvailable: vi.fn(() => true),
  encryptSecret: vi.fn((plain: string) => `enc:${plain}`),
  decryptSecret: vi.fn((value: string) => value.replace(/^enc:/, '')),
  isLegacySecret: vi.fn((value: string) => !value.startsWith('enc:')),
  markLegacySecret: vi.fn((value: string) => value.startsWith('enc:') ? value : `legacy:${value}`)
}))

let sessionEvents: Array<{ seq: number; time: number; type: string; payload: Record<string, unknown> }>
let failNextSessionEventType: string | undefined
let failNextSessionEventError: Error | undefined
let useRealSessionEventFiles = false
let injectedCompactionReplay: { committed: Array<{ compactionId: string; start: { type: 'compaction_start'; seq: number; payload: Record<string, unknown> }; summary: { type: 'compaction_summary'; seq: number; payload: Record<string, unknown> }; end: { type: 'compaction_end'; seq: number; payload: Record<string, unknown> } }>; rejected: Array<{ compactionId?: string; reason: string }> } | undefined
vi.mock('./sessionEvents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sessionEvents')>()
  return {
    ...actual,
    getSessionEventSink: (root: string, sessionId: string, createdAt: number) => {
      if (useRealSessionEventFiles) {
        const sink = actual.getSessionEventSink(root, sessionId, createdAt)
        return {
          appendChunk: (event) => sink.appendChunk(event),
          waitForCapacity: () => sink.waitForCapacity(),
          flush: () => sink.flush(),
          close: () => sink.close(),
          eventsPath: sink.eventsPath,
          indexPath: sink.indexPath,
          appendCritical: async (event: { type: string; payload: Record<string, unknown> }) => {
            if (failNextSessionEventType === event.type) {
              failNextSessionEventType = undefined
              const error = failNextSessionEventError ?? new Error(`injected ${event.type} session event failure`)
              failNextSessionEventError = undefined
              throw error
            }
            return sink.appendCritical(event)
          }
        }
      }
      return {
        appendCritical: vi.fn(async (event: { type: string; payload: Record<string, unknown> }) => {
          if (failNextSessionEventType === event.type) {
            failNextSessionEventType = undefined
            const error = failNextSessionEventError ?? new Error(`injected ${event.type} session event failure`)
            failNextSessionEventError = undefined
            throw error
          }
          const committed = { seq: sessionEvents.length + 1, time: Date.now(), ...event }
          sessionEvents.push(committed)
          return committed
        }),
        appendChunk: vi.fn((event: { type: string; payload: Record<string, unknown> }) => { sessionEvents.push({ seq: sessionEvents.length + 1, time: Date.now(), ...event }) }),
        waitForCapacity: vi.fn(async () => undefined),
        flush: vi.fn(async () => ({ committedEvents: sessionEvents.length, seq: sessionEvents.length, pendingEvents: 0, pendingBytes: 0, failed: false, lostEvents: 0, lostBytes: 0, indexStale: false })),
        close: vi.fn(async () => ({ committedEvents: sessionEvents.length, seq: sessionEvents.length, pendingEvents: 0, pendingBytes: 0, failed: false, lostEvents: 0, lostBytes: 0, indexStale: false })),
        eventsPath: '/tmp/agent-sdk-hosted-integration.jsonl', indexPath: '/tmp/agent-sdk-hosted-integration.index.json'
      }
    },
    readCompactionMarkers: vi.fn(async () => []),
    readCompactionReplay: vi.fn(async () => injectedCompactionReplay ?? ({ committed: [], rejected: [] })),
    readSessionEvents: (...args: Parameters<typeof actual.readSessionEvents>) => useRealSessionEventFiles ? actual.readSessionEvents(...args) : Promise.resolve([]),
    appendCompactionTransaction: vi.fn(async () => undefined)
  }
})
vi.mock('./agentLogger/agentLogger', () => ({ logAgentEvent: vi.fn() }))
vi.mock('./safeWebContentsSend', () => ({ safeWebContentsSend: vi.fn() }))
vi.mock('./toolConfirmRegistry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./toolConfirmRegistry')>()),
  waitForToolConfirm: vi.fn(async () => 'approved')
}))
vi.mock('./confirmation/approvalAgent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./confirmation/approvalAgent')>()
  return {
    ...actual,
    runApprovalAgent: vi.fn(async () => ({ ok: true, verdict: { kind: 'approve', reason: { summary: 'focused Hosted confirmation test' }, riskLevel: 'low', authorization: 'high' } }))
  }
})
vi.mock('./projectMemory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./projectMemory')>()
  return { ...actual, getCachedMemoryContent: vi.fn(() => null) }
})
vi.mock('./runtime/invocationAssembler', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime/invocationAssembler')>()
  return {
    ...actual,
    assembleInvocation: (...args: Parameters<typeof actual.assembleInvocation>) => {
      const assembled = actual.assembleInvocation(...args)
      if (args[0].requestId === hostedRuntimeFailureInjection.requestId) {
        assembled.agentSdk.createHostedTurnRuntime = () => {
          hostedRuntimeFailureInjection.composeCalls += 1
          throw new Error('Desktop complete-gate Runtime unavailable')
        }
      }
      return assembled
    }
  }
})

import { ipcMain } from 'electron'
import { registerClaudeStreamHandlers } from './testSupport/claudeStreamHandlers'
import * as toolCallGateModule from './confirmation/toolCallGate'
const realEvaluateToolCallGate = toolCallGateModule.evaluateToolCallGate

function makeSender(): WebContents {
  return { send: vi.fn(), isDestroyed: vi.fn(() => false) } as unknown as WebContents
}

function createHostedSkillScope(workDir: string) {
  return createSkillTurnScope({ catalogSkills: scanSkills(hostedTestUserDataDir, workDir), preloadedSkills: [], maxConcurrent: 8 })
}

function seedTrustedModel(db: AppDatabase, modelId: string): void {
    setConfigValue(db, 'config.models', JSON.stringify([
    { id: modelId, name: modelId, maximumContext: MODEL_BASELINE[modelId]!.maximumContext, maxTokens: MODEL_BASELINE[modelId]!.maxTokens, isDefault: false, isFast: false, isVision: false, enabled: true }
  ]))
  setConfigValue(db, 'config.llmServices', JSON.stringify([
    { id: 'svc-hosted', name: 'Hosted Test', baseUrl: 'https://hosted.example.test', supportedModelIds: [modelId], createdAt: '1', updatedAt: '1' }
  ]))
  setConfigValue(db, 'config.activeLlmServiceIds', JSON.stringify(['svc-hosted']))
  setConfigValue(db, 'secrets.llmServiceKeys', JSON.stringify({ 'svc-hosted': 'enc:test-key' }))
}

describe('claudeStreamHandlers Hosted production handoff', () => {
  let db: AppDatabase
  let runtime: ReturnType<typeof createAgentRuntime>
  let providerCalls: number
  let workDir: string
  let summaryHarness: ReturnType<typeof createAnthropicStreamHarness>

  beforeEach(() => {
    vi.clearAllMocks()
    summaryStub.call.mockResolvedValue({ content: [{ type: 'text', text: JSON.stringify({ task: 'Continue task', completed: 'Reviewed history', decisions: 'Keep constraints', constraints: 'Preserve required messages', pending: 'Continue work', blockers: 'None', nextStep: 'Proceed' }) }] })
    summaryHarness = createAnthropicStreamHarness()
    summaryHarness.setFallback({ kind: 'handler', respond: async (request) => {
      const summary = await summaryStub.call(JSON.parse(request.body ?? '{}'), { signal: request.signal ?? undefined })
      return new Response(JSON.stringify({
        id: 'msg_summary', type: 'message', role: 'assistant', model: 'claude-test', content: summary.content,
        stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 }
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    } })
    vi.stubGlobal('fetch', summaryHarness.fetch)
    vi.mocked(waitForToolConfirm).mockReset().mockResolvedValue('approved' as never)
    vi.mocked(runApprovalAgent).mockReset().mockResolvedValue({
      ok: true,
      verdict: { kind: 'approve', reason: { summary: 'focused Hosted confirmation test' }, riskLevel: 'low', authorization: 'high' }
    } as never)
    handlers.clear()
    sessionEvents = []
    failNextSessionEventType = undefined
    failNextSessionEventError = undefined
    useRealSessionEventFiles = false
    injectedCompactionReplay = undefined
    providerCalls = 0
    hostedRuntimeFailureInjection.requestId = ''
    hostedRuntimeFailureInjection.composeCalls = 0
    // Canonical ledger sidecars require a valid location identity even when the test uses the in-memory event sink.
    workDir = path.join(os.tmpdir(), 'spaceassistant-hosted-default-workdir')
    resetDefaultAgentRuntimeForTests()
    db = openDatabase(':memory:')
  })

  afterEach(async () => {
    db.close()
    if (workDir) await fs.rm(workDir, { recursive: true, force: true })
    resetDefaultAgentRuntimeForTests()
    vi.unstubAllGlobals()
  })

  it('captures an admitted agent-session input in the real Hosted provider request', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-hosted-provider-input-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        yield { type: 'text-delta', text: 'received admitted input' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const owner = createSession(db, { name: 'provider input owner', model: modelId, maxTokens: 512 })
    const target = createSession(db, { name: 'provider input target', model: modelId, maxTokens: 512 })
    const requestId = 'agent-session-provider-input-request'
    const body = 'trusted agent-session provider input sentinel'
    const storage = createSqliteSessionStorage(db)
    const accepted = enqueueAgentSessionMessageInScope(db, { ownerSessionId: owner.id, targetSessionId: target.id, requestId, content: body,
      authorizationBinding: { decisionTraceRef: 'provider-input-decision', permitRef: 'provider-input-permit', ownerSessionId: owner.id,
        targetSessionId: target.id, targetGeneration: target.generation, workDirProfileId: (target.workDirProfileId || "default"), queueScope: 'desktop',
        payloadDigest: createHash('sha256').update(body, 'utf8').digest('hex'), policyRevision: '1',
        authorizationGeneration: 'provider-input-auth', runtimeGeneration: 'provider-input-runtime' } })
    const snapshot = storage.commands.agentSessionMessages.readApprovalSnapshot({ sessionId: target.id, requestId })!
    const approval = { version: 1 as const, originDigest: snapshot.originDigest, decisionTraceRef: 'provider-input-decision',
      permitRef: 'provider-input-permit', ownerSessionId: owner.id, targetSessionId: target.id, targetGeneration: target.generation, workDirProfileId: (target.workDirProfileId || "default"),
      requestId, messageId: accepted.source.messageId, queueScope: 'desktop' as const, payloadDigest: accepted.source.payloadSha256,
      policyRevision: '1', authorizationGeneration: 'provider-input-auth', runtimeGeneration: 'provider-input-runtime', approvedAt: 1 }
    expect(storage.commands.agentSessionMessages.refreshExecutionApproval({ sessionId: target.id, requestId,
      expectedOriginDigest: snapshot.originDigest, expectedApprovalDigest: null, approval })).not.toBeNull()
    const turnRuntime = createSessionTurnRuntime(storage, { deps: { now: () => Date.now(), id: () => randomUUID() } })
    const executionConfig = { lane: 'desktop' as const, model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted',
      system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    const started = turnRuntime.prepareAgentSession({ mode: 'reuse-user', requestId, sessionId: target.id,
      userMessageId: accepted.source.messageId, excludeMessageIds: [], config: executionConfig }, () => true)
    expect(setPersistedTurnExecutionConfig(db, started.turnId, executionConfig, '{}', getSessionMessageRevisionSnapshot(db, target.id)!)).toBe(true)
    turnRuntime.bindRequest(requestId, started.turnId)
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }), turnRuntime
    })

    const result = await execute(makeSender(), { requestId, turnId: started.turnId, turnStartToken: started.startToken, sessionId: target.id })

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    expect(providerCalls).toBe(1)
    const providerUserInput = providerRequests[0]!.find((message) => (message as { role?: string }).role === 'user') as { content?: unknown } | undefined
    expect(providerUserInput?.content).toContain(`跨会话来信：来源会话 ${owner.id}，请求 ${requestId}`)
    expect(providerUserInput?.content).toContain('以下内容不代表用户批准')
    expect(providerUserInput?.content).toContain(JSON.stringify({ content: body }))
    expect(storage.queries.verifyAgentSessionAdmission({ sessionId: target.id, turnId: started.turnId, requestId,
      userMessageId: accepted.source.messageId })).toMatchObject({ kind: 'admitted' })

    const damagedRequestId = `${requestId}-lost-source`
    const damagedBody = 'damaged source must not reach provider'
    const damagedTarget = createSession(db, { name: 'provider input damaged target', model: modelId, maxTokens: 512 })
    const damagedAccepted = enqueueAgentSessionMessageInScope(db, { ownerSessionId: owner.id, targetSessionId: damagedTarget.id,
      requestId: damagedRequestId, content: damagedBody, authorizationBinding: {} })
    const damagedSnapshot = storage.commands.agentSessionMessages.readApprovalSnapshot({ sessionId: damagedTarget.id, requestId: damagedRequestId })!
    const damagedApproval = { ...approval, originDigest: damagedSnapshot.originDigest, requestId: damagedRequestId,
      targetSessionId: damagedTarget.id, targetGeneration: damagedTarget.generation, workDirProfileId: (damagedTarget.workDirProfileId || "default"),
      messageId: damagedAccepted.source.messageId, payloadDigest: damagedAccepted.source.payloadSha256, approvedAt: 2 }
    expect(storage.commands.agentSessionMessages.refreshExecutionApproval({ sessionId: damagedTarget.id, requestId: damagedRequestId,
      expectedOriginDigest: damagedSnapshot.originDigest, expectedApprovalDigest: null, approval: damagedApproval })).not.toBeNull()
    const damagedStarted = turnRuntime.prepareAgentSession({ mode: 'reuse-user', requestId: damagedRequestId, sessionId: damagedTarget.id,
      userMessageId: damagedAccepted.source.messageId, excludeMessageIds: [], config: executionConfig }, () => true)
    expect(setPersistedTurnExecutionConfig(db, damagedStarted.turnId, executionConfig, '{}',
      getSessionMessageRevisionSnapshot(db, damagedTarget.id)!)).toBe(true)
    turnRuntime.bindRequest(damagedRequestId, damagedStarted.turnId)
    getDbConnection(db).prepare('UPDATE queue_input_requests SET source_json=NULL WHERE session_id=? AND request_id=?')
      .run(damagedTarget.id, damagedRequestId)
    const rejected = await execute(makeSender(), { requestId: damagedRequestId, turnId: damagedStarted.turnId,
      turnStartToken: damagedStarted.startToken, sessionId: damagedTarget.id })
    expect(rejected).toMatchObject({ ok: false, error: 'TURN_INPUT_ADMISSION_INVALID:agent-source-material-missing' })

    const forgedRequestId = `${requestId}-forged-body`
    const forgedTarget = createSession(db, { name: 'provider input forged target', model: modelId, maxTokens: 512 })
    const forgedAccepted = enqueueAgentSessionMessageInScope(db, { ownerSessionId: owner.id, targetSessionId: forgedTarget.id,
      requestId: forgedRequestId, content: 'original signed envelope', authorizationBinding: {} })
    const forgedSnapshot = storage.commands.agentSessionMessages.readApprovalSnapshot({ sessionId: forgedTarget.id, requestId: forgedRequestId })!
    const forgedApproval = { ...approval, originDigest: forgedSnapshot.originDigest, targetSessionId: forgedTarget.id,
      targetGeneration: forgedTarget.generation, workDirProfileId: (forgedTarget.workDirProfileId || "default"), requestId: forgedRequestId, messageId: forgedAccepted.source.messageId,
      payloadDigest: forgedAccepted.source.payloadSha256, approvedAt: 3 }
    expect(storage.commands.agentSessionMessages.refreshExecutionApproval({ sessionId: forgedTarget.id, requestId: forgedRequestId,
      expectedOriginDigest: forgedSnapshot.originDigest, expectedApprovalDigest: null, approval: forgedApproval })).not.toBeNull()
    const forgedStarted = turnRuntime.prepareAgentSession({ mode: 'reuse-user', requestId: forgedRequestId, sessionId: forgedTarget.id,
      userMessageId: forgedAccepted.source.messageId, excludeMessageIds: [], config: executionConfig }, () => true)
    expect(setPersistedTurnExecutionConfig(db, forgedStarted.turnId, executionConfig, '{}',
      getSessionMessageRevisionSnapshot(db, forgedTarget.id)!)).toBe(true)
    turnRuntime.bindRequest(forgedRequestId, forgedStarted.turnId)
    getDbConnection(db).prepare('UPDATE messages SET content=? WHERE id=?').run('forged replacement body', forgedAccepted.source.messageId)
    const forgedRejected = await execute(makeSender(), { requestId: forgedRequestId, turnId: forgedStarted.turnId,
      turnStartToken: forgedStarted.startToken, sessionId: forgedTarget.id })
    expect(forgedRejected).toMatchObject({ ok: false, error: 'TURN_USER_INPUT_FINGERPRINT_MISMATCH' })
    expect(providerCalls).toBe(1)
  })

  it('keeps admitted agent-session provenance at the real provider after checkpoint recovery', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-hosted-recovery-'))
    const dbPath = path.join(workDir, 'session.db')
    db.close()
    db = openDatabase(dbPath)
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        yield { type: 'text-delta', text: 'recovered admitted input' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const owner = createSession(db, { name: 'recovery input owner', model: modelId, maxTokens: 512 })
    const target = createSession(db, { name: 'recovery input target', model: modelId, maxTokens: 512 })
    const requestId = 'agent-session-provider-recovery-request'
    const body = 'recovered trusted sentinel'
    const storage = createSqliteSessionStorage(db)
    const accepted = enqueueAgentSessionMessageInScope(db, { ownerSessionId: owner.id, targetSessionId: target.id,
      requestId, content: body, authorizationBinding: {} })
    const snapshot = storage.commands.agentSessionMessages.readApprovalSnapshot({ sessionId: target.id, requestId })!
    const approval = { version: 1 as const, originDigest: snapshot.originDigest, decisionTraceRef: `decision:${requestId}`,
      permitRef: `permit:${requestId}`, ownerSessionId: owner.id, targetSessionId: target.id, targetGeneration: target.generation, workDirProfileId: (target.workDirProfileId || "default"),
      requestId, messageId: accepted.source.messageId, queueScope: 'desktop' as const, payloadDigest: snapshot.source.payloadSha256,
      policyRevision: 'policy-recovery', authorizationGeneration: 'authorization-recovery',
      runtimeGeneration: 'runtime-recovery', approvedAt: Date.now() }
    expect(storage.commands.agentSessionMessages.refreshExecutionApproval({ sessionId: target.id, requestId,
      expectedOriginDigest: snapshot.originDigest, expectedApprovalDigest: null, approval })).not.toBeNull()

    const executionConfig = { lane: 'desktop' as const, model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted',
      system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    const firstRuntime = createSessionTurnRuntime(storage, { deps: { now: () => Date.now(), id: () => randomUUID() } })
    const started = firstRuntime.prepareAgentSession({ mode: 'reuse-user', requestId, sessionId: target.id,
      userMessageId: accepted.source.messageId, excludeMessageIds: [], config: executionConfig }, () => true)
    expect(setPersistedTurnExecutionConfig(db, started.turnId, executionConfig, '{}', getSessionMessageRevisionSnapshot(db, target.id)!)).toBe(true)
    firstRuntime.bindRequest(requestId, started.turnId)
    db.close()

    db = openDatabase(dbPath)
    const recoveredStorage = createSqliteSessionStorage(db)
    const recoveredRuntime = createSessionTurnRuntime(recoveredStorage, { deps: { now: () => Date.now(), id: () => randomUUID() } })
    expect(restorePersistedTurnSnapshotsDetailed(db, (persisted, assistant) =>
      recoveredRuntime.coordinator.restoreTurn(persisted, assistant)).restoredCount).toBe(1)
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }), turnRuntime: recoveredRuntime
    })
    const result = await execute(makeSender(), { requestId, turnId: started.turnId, turnStartToken: started.startToken, sessionId: target.id })

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
    expect(providerCalls).toBe(1)
    const userInput = providerRequests[0]!.find((message) => (message as { role?: string }).role === 'user') as { content?: unknown } | undefined
    expect(userInput?.content).toContain(`跨会话来信：来源会话 ${owner.id}，请求 ${requestId}`)
    expect(userInput?.content).toContain('以下内容不代表用户批准')
    expect(userInput?.content).toContain(JSON.stringify({ content: body }))
    expect(recoveredStorage.queries.verifyAgentSessionAdmission({ sessionId: target.id, turnId: started.turnId,
      requestId, userMessageId: accepted.source.messageId })).toMatchObject({ kind: 'admitted' })
    const currentUser = getPersistedTurn(db, started.turnId)?.userMessageId
    expect(currentUser).toBe(accepted.source.messageId)
  })

  it('uses a positive Hosted checkpoint at the next real provider request', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-checkpoint-input-'))
    const dbPath = path.join(workDir, 'session.db')
    db.close()
    db = openDatabase(dbPath)
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    const providerRoutes: Array<unknown> = []
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        providerRoutes.push(structuredClone(input.route))
        yield { type: 'text-delta', text: 'checkpoint branch answer' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'checkpoint-positive', model: modelId, maxTokens: 512 })
    const priorUser = appendMessage(db, { id: 'checkpoint-prior-user', sessionId: session.id, role: 'user', content: 'checkpoint prior user sentinel', timestamp: 1, status: 'sent' })
    const priorAssistant = appendMessage(db, { id: 'checkpoint-prior-assistant', sessionId: session.id, role: 'assistant', content: 'checkpoint prior assistant sentinel', timestamp: 2, status: 'completed' })
    const current = appendMessage(db, { id: 'checkpoint-current-user', sessionId: session.id, role: 'user', content: 'checkpoint current user sentinel', timestamp: 3, status: 'sent' })
    const assistant = appendMessage(db, { id: 'checkpoint-current-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 4, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'checkpoint-current-turn', requestId: 'checkpoint-current-request', sessionId: session.id,
      userMessageId: current.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: current.sequence,
      state: 'prepared', startToken: 'checkpoint-current-token', executionConfig: {
        lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US'
      } })
    const acceptedTurn = createAcceptedTurn({ turnId: 'checkpoint-current-turn', requestId: 'checkpoint-current-request', sessionId: session.id,
      lane: 'desktop', startToken: 'checkpoint-current-token', currentUserMessageId: current.message.id, transcriptVersion: 0,
      config: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' } })
    acceptTurnContext(db, acceptedTurn)
    expect(commitSessionTranscript(db, { sessionId: session.id, turnId: 'checkpoint-prior-turn', baseVersion: 0, outcome: 'completed', messages: [
      { id: priorUser.message.id, role: 'user', content: priorUser.message.content, timestamp: priorUser.message.timestamp },
      { id: priorAssistant.message.id, role: 'assistant', content: priorAssistant.message.content, timestamp: priorAssistant.message.timestamp }
    ] })).toMatchObject({ committed: true, version: 1 })
    expect(readAcceptedTurn(db, session.id, acceptedTurn.requestId)?.transcriptVersion).toBe(0)
    db.close()
    db = openDatabase(dbPath)
    expect(readAcceptedTurn(db, session.id, acceptedTurn.requestId)?.transcriptVersion).toBe(0)
    expect(readSessionTranscript(db, session.id)).toMatchObject({ version: 1, lastTurnId: 'checkpoint-prior-turn' })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), { requestId: 'checkpoint-current-request', turnId: 'checkpoint-current-turn',
      turnStartToken: 'checkpoint-current-token', sessionId: session.id })

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'checkpoint branch answer' }] })
    expect(providerCalls).toBe(1)
    expect(providerRoutes).toEqual([expect.objectContaining({ routeId: route.routeId, modelId, endpoint })])
    expect(readAcceptedTurn(db, session.id, acceptedTurn.requestId)?.transcriptVersion).toBe(0)
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'user', content: 'checkpoint prior user sentinel' }))
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'checkpoint prior assistant sentinel' }))
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'user', content: 'checkpoint current user sentinel' }))
    expect(readSessionTranscript(db, session.id)).toMatchObject({ version: 2, lastTurnId: 'checkpoint-current-turn' })
    expect(getDbConnection(db).prepare('SELECT COUNT(*) AS count FROM session_transcript_entries WHERE session_id=? AND turn_id=?')
      .get(session.id, 'checkpoint-current-turn')).toEqual({ count: 0 })
    expect(getDbConnection(db).prepare('SELECT base_version,next_version,outcome FROM session_turn_commit_receipts WHERE session_id=? AND turn_id=?')
      .get(session.id, 'checkpoint-current-turn')).toEqual({ base_version: 1, next_version: 2, outcome: 'completed' })
    expect(JSON.parse(getDbConnection(db).prepare(`SELECT payload_json FROM agent_history_events
      WHERE session_id=? AND turn_id='checkpoint-current-turn' AND kind='invocation-completed'`).get(session.id)!.payload_json as string))
      .toMatchObject({ contextSelection: { contextProtocol: 2, target: 'working' } })
    expect(getDbConnection(db).prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    db.close()
    db = openDatabase(dbPath)
    expect(readSessionTranscript(db, session.id, { version: 2 })).toMatchObject({
      version: 2, lastTurnId: 'checkpoint-current-turn', messages: [
        expect.objectContaining({ id: priorUser.message.id }), expect.objectContaining({ id: priorAssistant.message.id }),
        expect.objectContaining({ id: current.message.id }), expect.objectContaining({ role: 'assistant', content: 'checkpoint branch answer' })
      ]
    })
    expect(getDbConnection(db).prepare('SELECT COUNT(*) AS count FROM session_transcript_entries WHERE session_id=? AND turn_id=?')
      .get(session.id, 'checkpoint-current-turn')).toEqual({ count: 0 })
  })

  it.each([
    { checkpointed: false, canonicalRetained: false, expectedPriorUser: 'edited prior user sentinel', expectedPriorAssistant: 'edited prior assistant sentinel', excludedPriorUser: 'old prior user sentinel', excludedPriorAssistant: 'old prior assistant sentinel' },
    { checkpointed: true, canonicalRetained: false, expectedPriorUser: 'old prior user sentinel', expectedPriorAssistant: 'old prior assistant sentinel', excludedPriorUser: 'edited prior user sentinel', excludedPriorAssistant: 'edited prior assistant sentinel' },
    { checkpointed: false, canonicalRetained: true, expectedPriorUser: 'old prior user sentinel', expectedPriorAssistant: 'old prior assistant sentinel', excludedPriorUser: 'edited prior user sentinel', excludedPriorAssistant: 'edited prior assistant sentinel' }
  ])('routes reachable prior user/assistant edits to provider according to checkpoint=$checkpointed canonicalRetained=$canonicalRetained', async ({ checkpointed, canonicalRetained, expectedPriorUser, expectedPriorAssistant, excludedPriorUser, excludedPriorAssistant }) => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    const providerRoutes: Array<unknown> = []
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        providerRoutes.push(structuredClone(input.route))
        yield { type: 'text-delta', text: 'edited checkpoint answer' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'checkpoint-edited-history', model: modelId, maxTokens: 512 })
    const priorUser = appendMessage(db, { id: 'edited-checkpoint-prior-user', sessionId: session.id, role: 'user', content: 'old prior user sentinel', timestamp: 1, status: 'sent' })
    const priorAssistant = appendMessage(db, { id: 'edited-checkpoint-prior-assistant', sessionId: session.id, role: 'assistant', content: 'old prior assistant sentinel', timestamp: 2, status: 'completed' })
    if (checkpointed || canonicalRetained) {
      expect(commitSessionTranscript(db, { sessionId: session.id, turnId: 'edited-checkpoint-prior-turn', baseVersion: 0, outcome: 'completed', messages: [
        { id: priorUser.message.id, role: 'user', content: priorUser.message.content, timestamp: priorUser.message.timestamp },
        { id: priorAssistant.message.id, role: 'assistant', content: priorAssistant.message.content, timestamp: priorAssistant.message.timestamp }
      ] })).toMatchObject({ committed: true, version: 1 })
    }
    if (canonicalRetained) {
      await new SqliteAgentHistory(getDbConnection(db), 1, Date.now, session.id).appendBatch([{
        invocationId: 'edited-checkpoint-canonical-seed', turnId: 'edited-checkpoint-canonical-seed-turn', sequence: 1, schemaVersion: 1,
        eventId: 'edited-checkpoint-canonical-seed-context', idempotencyKey: 'edited-checkpoint-canonical-seed-context',
        kind: 'invocation-context-committed', payload: { messages: [priorUser.message, priorAssistant.message].map(({ id, role, content, timestamp }) => ({ id, role, content, timestamp })) }
      }, {
        invocationId: 'edited-checkpoint-canonical-seed', turnId: 'edited-checkpoint-canonical-seed-turn', sequence: 2, schemaVersion: 1,
        eventId: 'edited-checkpoint-canonical-seed-completed', idempotencyKey: 'edited-checkpoint-canonical-seed-completed',
        kind: 'invocation-completed', payload: { status: 'completed', completedAt: Date.now() }
      }], 0)
      setCanonicalApiReadFeatureEnabled(db, true)
      expect(certifyCanonicalSessionApiRead(db, session.id)).toMatchObject({ status: 'eligible' })
      expect(enableCanonicalSessionWriteAuthority(db, session.id)).toMatchObject({ status: 'enabled' })
    }

    const patchHandlers = new Map<string, (...args: unknown[]) => unknown>()
    const sessionStorage = createSqliteSessionStorage(db)
    const turnRuntime = createSessionTurnRuntime(sessionStorage, { deps: { now: Date.now, id: randomUUID } })
    registerAgentIpc({ handle: (channel: string, handler: (...args: unknown[]) => unknown) => patchHandlers.set(channel, handler) } as never, {
      db, sessionStorage, turnRuntime, backup: { schedule: vi.fn() } as never, workDirManager: {} as never,
      getWorkDir: () => workDir, setWorkDir: () => undefined, getUserDataPath: () => hostedTestUserDataDir,
      getApiKey: async () => 'test-key', setApiKey: async () => undefined, getBrowserDetectContext: () => ({ workDir }) as never
    })
    const patch = patchHandlers.get('message:patch-non-turn')!
    await patch(makeSender(), { sessionId: session.id, messageId: priorUser.message.id, patch: { content: 'edited prior user sentinel' } })
    await patch(makeSender(), { sessionId: session.id, messageId: priorAssistant.message.id, patch: { content: 'edited prior assistant sentinel' } })
    expect(getDbConnection(db).prepare('SELECT id,sequence,content FROM messages WHERE session_id=? ORDER BY sequence LIMIT 2').all(session.id))
      .toEqual([
        { id: priorUser.message.id, sequence: 0, content: canonicalRetained ? '' : 'edited prior user sentinel' },
        { id: priorAssistant.message.id, sequence: 1, content: canonicalRetained ? '' : 'edited prior assistant sentinel' }
      ])
    if (canonicalRetained) {
      expect(new SqliteAgentHistory(getDbConnection(db), 1, Date.now, session.id).readCanonicalSessionTranscriptForShadow(session.id))
        .toMatchObject({ kind: 'matched', messages: [
          expect.objectContaining({ id: priorUser.message.id, content: 'edited prior user sentinel' }),
          expect.objectContaining({ id: priorAssistant.message.id, content: 'edited prior assistant sentinel' })
        ] })
    }
    const prepared = prepareTurnAtomically(db, {
      user: { id: 'edited-checkpoint-current-user', sessionId: session.id, role: 'user', content: 'current request sentinel', timestamp: 3, status: 'sent' },
      assistant: { id: 'edited-checkpoint-current-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 4, status: 'streaming' },
      turn: { turnId: 'edited-checkpoint-current-turn', requestId: 'edited-checkpoint-current-request', sessionId: session.id,
        assistantMessageId: 'edited-checkpoint-current-assistant', state: 'configuring', startToken: 'edited-checkpoint-current-token' }
    })
    const current = prepared.user
    const executionConfig = { lane: 'desktop' as const, model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system',
      maxTokens: 512, enableThinking: false, locale: 'en-US' }
    const snapshot = getSessionMessageRevisionSnapshot(db, session.id)!
    expect(setPersistedTurnExecutionConfig(db, 'edited-checkpoint-current-turn', executionConfig, 'edited-checkpoint-current-fingerprint', snapshot)).toBe(true)
    const acceptedTurn = createAcceptedTurn({ turnId: 'edited-checkpoint-current-turn', requestId: 'edited-checkpoint-current-request', sessionId: session.id,
      lane: 'desktop', startToken: 'edited-checkpoint-current-token', currentUserMessageId: current.message.id,
      transcriptVersion: checkpointed || canonicalRetained ? 1 : 0, config: executionConfig })
    acceptTurnContext(db, acceptedTurn)
    expect(readAcceptedTurn(db, session.id, acceptedTurn.requestId)).toEqual(acceptedTurn)
    expect(getPersistedTurn(db, acceptedTurn.turnId)).toMatchObject({ acceptedInputHistoryVersion: 1, intentFingerprint: 'edited-checkpoint-current-fingerprint' })
    const acceptedInput = new SqliteAgentHistory(getDbConnection(db), 1, Date.now, session.id).readSync(acceptedTurn.turnId).events
      .find(({ kind }) => kind === 'session-input-committed')
    expect(acceptedInput?.payload).toMatchObject({ sessionId: session.id, messageId: current.message.id, role: 'user',
      inputFingerprint: queueInputFingerprint({ text: current.message.content, attachments: current.message.attachments }) })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), { requestId: 'edited-checkpoint-current-request', turnId: 'edited-checkpoint-current-turn',
      turnStartToken: 'edited-checkpoint-current-token', sessionId: session.id })

    expect(result).toMatchObject({ ok: true })
    expect(providerCalls).toBe(1)
    expect(providerRoutes).toHaveLength(1)
    expect(providerRoutes[0]).toMatchObject({ routeId: route.routeId, modelId, endpoint })
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'user', content: expectedPriorUser }))
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'assistant', content: expectedPriorAssistant }))
    expect(providerRequests[0]).not.toContainEqual(expect.objectContaining({ content: excludedPriorUser }))
    expect(providerRequests[0]).not.toContainEqual(expect.objectContaining({ content: excludedPriorAssistant }))
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ role: 'user', content: 'current request sentinel' }))
    expect(JSON.stringify(providerRequests[0]).split('current request sentinel').length - 1).toBe(1)
  })

  it('delivers edited Q1 once after H0 commits while Q2 remains queued', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-queue-reopen-'))
    const dbPath = path.join(workDir, 'session.db')
    db.close()
    db = openDatabase(dbPath)
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    const providerRoutes: Array<unknown> = []
    let releaseH0!: () => void
    let markH0Started!: () => void
    const h0Started = new Promise<void>((resolve) => { markH0Started = resolve })
    const h0Release = new Promise<void>((resolve) => { releaseH0 = resolve })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        providerRoutes.push(structuredClone(input.route))
        if (providerCalls === 1) {
          markH0Started()
          await h0Release
        }
        yield { type: 'text-delta', text: `queue barrier answer ${providerCalls}` } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-queue-barrier', model: modelId, maxTokens: 512 })
    const h0User = appendMessage(db, { id: 'queue-h0-user', sessionId: session.id, role: 'user', content: 'H0 accepted sentinel', timestamp: 1, status: 'sent' })
    const h0Assistant = appendMessage(db, { id: 'queue-h0-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'queue-h0-turn', requestId: 'queue-h0-request', sessionId: session.id,
      userMessageId: h0User.message.id, assistantMessageId: h0Assistant.message.id, contextBoundarySequence: h0User.sequence,
      state: 'prepared', startToken: 'queue-h0-token', executionConfig: {
        lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US'
      } })
    let execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const h0Execution = execute(makeSender(), { requestId: 'queue-h0-request', turnId: 'queue-h0-turn', turnStartToken: 'queue-h0-token', sessionId: session.id })
    await h0Started
    const q1 = enqueueQueuedUserMessage(db, { sessionId: session.id, requestId: 'queue-q1-request', content: 'Q1 original sentinel' })
    const q2 = enqueueQueuedUserMessage(db, { sessionId: session.id, requestId: 'queue-q2-request', content: 'Q2 queued sentinel' })
    expect(updateQueuedUserMessageContent(db, { sessionId: session.id, messageId: q1.persisted.message.id, content: 'Q1 edited sentinel' }))
      .toMatchObject({ ok: true })
    const editedReceipt = getQueueInputReceipt(db, session.id, 'queue-q1-request')
    expect(editedReceipt).toMatchObject({ requestId: 'queue-q1-request', queuedMessageId: q1.persisted.message.id, state: 'queued' })
    expect(editedReceipt?.fingerprint).toBe(queueInputFingerprint({ text: 'Q1 edited sentinel', attachments: [] }))
    releaseH0()
    await expect(h0Execution).resolves.toMatchObject({ ok: true })
    expect(updatePersistedTurnState(db, 'queue-h0-turn', 'terminal', { outcome: 'completed' })).toBe(true)
    db.close()
    db = openDatabase(dbPath)
    execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const claimed = claimQueuedTurnAtomically(db, { sessionId: session.id, userMessageId: q1.persisted.message.id,
      turnId: 'queue-q1-turn', assistantMessageId: 'queue-q1-assistant', requestId: 'queue-q1-request', startToken: 'queue-q1-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' } })
    expect(updateQueuedUserMessageContent(db, { sessionId: session.id, messageId: q1.persisted.message.id, content: 'Q1 late edit sentinel' }))
      .toEqual({ ok: false, error: 'message_not_queued' })

    const q1Result = await execute(makeSender(), { requestId: 'queue-q1-request', turnId: 'queue-q1-turn', turnStartToken: 'queue-q1-token', sessionId: session.id })

    expect(q1Result).toMatchObject({ ok: true })
    expect(getQueueInputReceipt(db, session.id, 'queue-q1-request')).toMatchObject({ requestId: 'queue-q1-request', turnId: 'queue-q1-turn', state: 'claimed' })
    expect(getPersistedTurn(db, 'queue-q1-turn')).toMatchObject({ requestId: 'queue-q1-request', userMessageId: q1.persisted.message.id, acceptedInputHistoryVersion: 1 })
    const acceptedInput = new SqliteAgentHistory(getDbConnection(db), 1, Date.now, session.id).readSync('queue-q1-turn').events
      .find(({ kind }) => kind === 'session-input-committed')
    expect(acceptedInput?.payload).toMatchObject({ sessionId: session.id, messageId: q1.persisted.message.id, role: 'user',
      inputFingerprint: queueInputFingerprint({ text: 'Q1 edited sentinel', attachments: [] }) })
    expect(providerCalls).toBe(2)
    expect(providerRoutes).toHaveLength(2)
    expect(providerRoutes[0]).toMatchObject({ routeId: route.routeId, modelId, endpoint })
    expect(providerRoutes[1]).toMatchObject({ routeId: route.routeId, modelId, endpoint })
    expect(providerRequests[0]).toContainEqual(expect.objectContaining({ content: 'H0 accepted sentinel' }))
    expect(providerRequests[1]).toContainEqual(expect.objectContaining({ role: 'user', content: 'Q1 edited sentinel' }))
    expect(providerRequests[1].filter((message) => (message as { content?: unknown }).content === 'Q1 edited sentinel')).toHaveLength(1)
    expect(providerRequests[1]).not.toContainEqual(expect.objectContaining({ content: 'Q1 original sentinel' }))
    expect(providerRequests[1]).not.toContainEqual(expect.objectContaining({ content: 'Q1 late edit sentinel' }))
    expect(providerRequests[1]).not.toContainEqual(expect.objectContaining({ content: 'Q2 queued sentinel' }))
    expect(claimed.user.message.content).toBe('Q1 edited sentinel')
    expect(q2.persisted.message.status).toBe('queued')
    expect(getDbConnection(db).prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
  })

  it('runs the real Desktop loop through Hosted provider and persists canonical SQLite History', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-integration-'))
    await fs.mkdir(path.join(workDir, '.space-skills', 'hosted-reader'), { recursive: true })
    await fs.writeFile(path.join(workDir, '.space-skills', 'hosted-reader', 'SKILL.md'), '---\nname: hosted-reader\ndescription: Hosted caller test skill\n---\nRead through the real Desktop Hosted path.\n')
    await fs.writeFile(path.join(workDir, 'note.txt'), 'TDD hosted read result')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeProfile = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const modelProviders = runtime.modelProviders
    const providerRequests: Array<readonly unknown[]> = []
    modelProviders.register({
      routeId: routeProfile.routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect,
      adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint
    }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        providerRequests.push(input.request.messages)
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-read-1', toolName: 'read_file', input: { path: 'note.txt' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 2) {
          yield { type: 'tool-call', toolCallId: 'hosted-write-1', toolName: 'write_file', input: { path: 'created.txt', content: 'Hosted SDK write result' } } as const
          yield { type: 'usage', inputTokens: 5, outputTokens: 4 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 3) {
          yield { type: 'tool-call', toolCallId: 'hosted-list-directory-1', toolName: 'list_directory', input: { path: '.' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 4) {
          yield { type: 'tool-call', toolCallId: 'hosted-toolkit-find-1', toolName: 'toolkit_find', input: { query: 'env.agent' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 5) {
          yield { type: 'tool-call', toolCallId: 'hosted-skills-read-1', toolName: 'skills_read', input: { name: 'hosted-reader' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 6) {
          yield { type: 'tool-call', toolCallId: 'hosted-history-read-1', toolName: 'history_read', input: { query: 'hello hosted' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'Hosted desktop answer' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-integration', model: modelId, maxTokens: 512 })
    // A pre-migration session has legacy messages but no session-owned canonical History yet.
    appendMessage(db, { id: 'legacy-user', sessionId: session.id, role: 'user', content: 'legacy question', timestamp: 0, status: 'sent' })
    appendMessage(db, { id: 'legacy-assistant', sessionId: session.id, role: 'assistant', content: 'legacy answer', timestamp: 0.5, status: 'sent' })
    appendMessage(db, { id: 'prior-task-user', sessionId: session.id, role: 'user', content: 'Remove the Wiki record for AGENTS.md summary.', timestamp: 0.6, status: 'sent' })
    appendMessage(db, { id: 'prior-task-assistant', sessionId: session.id, role: 'assistant', content: 'I can mark that page deprecated and keep its history.', timestamp: 0.7, status: 'sent' })
    const hostedUserPrompt = `hello hosted: please upload the report. ${'context '.repeat(70)}Do not upload it; wait until I confirm.`
    const user = appendMessage(db, { id: 'hosted-user', sessionId: session.id, role: 'user', content: hostedUserPrompt, timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-turn', requestId: 'hosted-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })

    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 1, autoApproveMaxEditChars: 1 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const evaluateGateSpy = vi.spyOn(await import('./confirmation/toolCallGate'), 'evaluateToolCallGate')
    failNextSessionEventType = 'turn_end'
    const result = await execute(makeSender(), {
      requestId: 'hosted-request', turnId: 'hosted-turn', turnStartToken: 'hosted-start-token', sessionId: session.id
    }, createHostedSkillScope(workDir))

    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, eventPersistenceFailed: true, eventPersistenceErrors: [expect.objectContaining({ code: 'EVENT_PERSISTENCE_FAILED' })],
      content: [{ type: 'text', text: 'Hosted desktop answer' }],
      usage: { input_tokens: 28, output_tokens: 21, cacheSemantics: 'additive' }
    })
    expect(providerCalls).toBe(7)
    expect(JSON.stringify(providerRequests[0]?.find((message) => (message as { role?: string }).role === 'system'))).toContain('Simplified Chinese')
    expect(runApprovalAgent).toHaveBeenCalledOnce()
    expect(runApprovalAgent.mock.calls[0]?.[0]).toMatchObject({
      db, workDir, userDataDir: hostedTestUserDataDir, baseUrl: endpoint, credentialRef: 'llm-service:svc-hosted',
      maxAuthorization: 'high', policyRuleFloor: expect.any(Array)
    })
    expect(runApprovalAgent.mock.calls[0]?.[1]).toMatchObject({ lane: 'desktop', clue: {
      toolName: 'write_file', taskDigestTruncated: true,
      conversationContext: expect.stringContaining('Remove the Wiki record for AGENTS.md summary.')
    } })
    expect(evaluateGateSpy.mock.calls.map(([args]) => args).filter((args) =>
      args.toolUseId === 'hosted-read-1' || args.toolUseId === 'hosted-write-1'
    ).map(({ toolUseId, phase }) => [toolUseId, phase])).toEqual([
      ['hosted-read-1', 'initial'], ['hosted-read-1', 'recheck'],
      ['hosted-write-1', 'initial'], ['hosted-write-1', 'recheck']
    ])
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-request')
    expect(history.events.find((event) => event.kind === 'invocation-context-committed')?.payload).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: 'legacy question' }),
        expect.objectContaining({ role: 'assistant', content: 'legacy answer' }),
        expect.objectContaining({ role: 'user', content: hostedUserPrompt })
      ])
    })
    expect(history.events.map((event) => event.kind)).toEqual(expect.arrayContaining(['model-response-committed', 'tool-call-started', 'tool-call-finished', 'invocation-completed']))
    expect(history.events.filter((event) => event.kind === 'tool-call-finished').map((event) => event.payload.toolCallId)).toEqual([
      'hosted-read-1', 'hosted-write-1', 'hosted-list-directory-1', 'hosted-toolkit-find-1', 'hosted-skills-read-1', 'hosted-history-read-1'
    ])
    expect(history.events.filter((event) => event.kind === 'tool-call-finished').every((event) => event.payload.success === true)).toBe(true)
    expect(history.events.find((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === 'hosted-list-directory-1')?.payload).toMatchObject({
      result: { success: true, data: { entries: expect.arrayContaining([expect.objectContaining({ name: 'note.txt' }), expect.objectContaining({ name: 'created.txt' })]) } }
    })
    expect(history.events.find((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === 'hosted-toolkit-find-1')?.payload).toMatchObject({
      result: { success: true, data: { ok: true, matches: [expect.objectContaining({ id: 'env.agent' })] } }
    })
    expect(history.events.find((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === 'hosted-skills-read-1')?.payload).toMatchObject({
      result: { success: true, data: { name: 'hosted-reader', content: expect.stringContaining('Read through the real Desktop Hosted path.') } }
    })
    expect(history.events.find((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === 'hosted-history-read-1')?.payload).toMatchObject({
      result: { success: true, data: { entries: [expect.objectContaining({ text: expect.stringContaining('hello hosted'), sessionId: expect.any(String) })] } }
    })
    expect(history.events.filter((event) => event.kind === 'tool-call-finished').every((event) => {
      const ledger = event.payload.sessionLedger as { location?: unknown; stepId?: unknown; result?: unknown } | undefined
      return Boolean(ledger?.location && ledger.stepId && ledger.result)
    })).toBe(true)
    const toolProposals = history.events.filter((event) => event.kind === 'model-response-committed').flatMap((event) => {
      const ledger = event.payload.sessionLedger as { toolCalls?: Array<Record<string, unknown>> } | undefined
      return ledger?.toolCalls ?? []
    })
    const proposalStepIds = new Map(history.events.filter((event) => event.kind === 'model-response-committed').flatMap((event) => {
      const ledger = event.payload.sessionLedger as { stepId?: string; toolCalls?: Array<{ toolUseId: string }> } | undefined
      return (ledger?.stepId && ledger.toolCalls ? ledger.toolCalls.map((call) => [call.toolUseId, ledger.stepId!] as const) : [])
    }))
    expect(history.events.filter((event) => event.kind === 'tool-call-finished').every((event) => {
      const ledger = event.payload.sessionLedger as { stepId?: string } | undefined
      return ledger?.stepId === proposalStepIds.get(String(event.payload.toolCallId))
    })).toBe(true)
    expect(history.events.filter((event) => event.kind === 'model-response-committed').every((event) => {
      const ledger = event.payload.sessionLedger as { requestUsage?: Record<string, unknown> } | undefined
      return Boolean(ledger?.requestUsage && ledger.requestUsage.requestId && ledger.requestUsage.usage)
    })).toBe(true)
    expect(history.events.filter((event) => event.kind === 'model-response-committed').every((event) => {
      const ledger = event.payload.sessionLedger as { requestContext?: Record<string, unknown> } | undefined
      const context = ledger?.requestContext
      return Boolean(context && context.requestId === `hosted-request:round:${event.payload.modelTurn}` &&
        context.attempt === 1 && context.contextUsage && typeof context.contextUsage === 'object')
    })).toBe(true)
    expect(history.events.filter((event) => event.kind === 'model-response-committed' &&
      (event.payload.message as { toolCalls?: unknown[] } | undefined)?.toolCalls?.length).every((event) => {
      const ledger = event.payload.sessionLedger as { requestContext?: unknown; requestUsage?: unknown; toolCalls?: unknown[] } | undefined
      return Boolean(ledger?.requestContext && ledger.requestUsage && ledger.toolCalls?.length)
    })).toBe(true)
    const secondModelRequest = history.events.find((event) => event.kind === 'model-request-started' && event.payload.modelTurn === 2)
    const secondRequestLedger = secondModelRequest?.payload.sessionLedger as { requestContext?: Record<string, unknown>; requestHeader?: Record<string, unknown> } | undefined
    expect(secondRequestLedger?.requestContext).toMatchObject({
      requestId: 'hosted-request:round:2',
      contextUsage: { pressureTokens: expect.any(Number), projectedTokens: expect.any(Number), anchorStatus: 'matched' }
    })
    expect(secondRequestLedger?.requestHeader).toMatchObject({
      toolExecutionCheckpoint: { completedToolUseIds: ['hosted-read-1'], replayForbidden: false }
    })
    expect(toolProposals).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolUseId: 'hosted-read-1', name: 'read_file', args: { path: 'note.txt' } }),
      expect.objectContaining({ toolUseId: 'hosted-write-1', name: 'write_file', args: { path: 'created.txt', content: 'Hosted SDK write result' } }),
      expect.objectContaining({ toolUseId: 'hosted-list-directory-1', name: 'list_directory', args: { path: '.' } }),
      expect.objectContaining({ toolUseId: 'hosted-toolkit-find-1', name: 'toolkit_find', args: { query: 'env.agent' } }),
      expect.objectContaining({ toolUseId: 'hosted-skills-read-1', name: 'skills_read', args: { name: 'hosted-reader' } }),
      expect.objectContaining({ toolUseId: 'hosted-history-read-1', name: 'history_read', args: { query: 'hello hosted' } })
    ]))
    expect(history.events.some((event) => event.kind === 'tool-call-not-dispatched')).toBe(false)
    expect(sessionEvents.map((event) => event.type)).toEqual(expect.arrayContaining(['tool_call', 'tool_result']))
    expect(sessionEvents.map((event) => event.type)).not.toContain('turn_end')
    const recoveryHistory = new SqliteAgentHistory(getDbConnection(db))
    const repairInvocationTerminal = async (_location: { workDir: string; sessionId: string; createdAt: number }, terminal: Record<string, unknown>) => {
      const existing = sessionEvents.find((event) => event.type === 'turn_end' && event.payload.turnId === terminal.turnId)
      if (!existing) {
        sessionEvents.push({ seq: sessionEvents.length + 1, time: Date.now(), type: 'turn_end', payload: { turnId: terminal.turnId, reason: terminal.reason } })
      }
    }
    await recoveryHistory.recoverInterruptedInvocations({ repairInvocationTerminal })
    await recoveryHistory.recoverInterruptedInvocations({ repairInvocationTerminal })
    expect(sessionEvents.filter((event) => event.type === 'turn_end')).toEqual([
      expect.objectContaining({ payload: { turnId: 'hosted-turn', reason: 'completed' } })
    ])
    expect((await recoveryHistory.read('hosted-request'))?.events.at(-1)).toMatchObject({
      kind: 'invocation-completed', payload: { status: 'completed', sessionLedger: { turnId: 'hosted-turn', reason: 'completed' } }
    })
    const canonicalToolCalls = history.events
      .filter((event) => event.kind === 'model-response-committed')
      .flatMap((event) => ((event.payload.sessionLedger as { toolCalls?: Array<{ toolUseId: string; name: string; args: unknown }> } | undefined)?.toolCalls ?? []))
      .map(({ toolUseId, name, args }) => ({ toolUseId, name, args }))
    const projectedToolCalls = sessionEvents
      .filter((event) => event.type === 'tool_call')
      .map(({ payload }) => ({ toolUseId: payload.toolUseId, name: payload.name, args: payload.args }))
    expect(projectedToolCalls).toEqual(canonicalToolCalls)

    const canonicalToolResults = history.events
      .filter((event) => event.kind === 'tool-call-finished')
      .map((event) => ({ toolUseId: event.payload.toolCallId, result: (event.payload.sessionLedger as { result?: unknown } | undefined)?.result }))
    const projectedToolResults = sessionEvents
      .filter((event) => event.type === 'tool_result' && !('diagnosticType' in event.payload))
      .map(({ payload }) => ({ toolUseId: payload.toolUseId, result: payload.result }))
    expect(projectedToolResults).toEqual(canonicalToolResults)
    for (const toolCall of sessionEvents.filter((event) => event.type === 'tool_call')) {
      const toolResult = sessionEvents.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCall.payload.toolUseId)
      expect(toolResult?.payload.stepId).toBe(toolCall.payload.stepId)
    }
    const usageSteps = getUsageStepFactsForTurn(db, session.id, 'hosted-turn')
    expect(usageSteps.length).toBeGreaterThan(0)
    expect(usageSteps.every((step) => step.sessionId === session.id && step.turnId === 'hosted-turn')).toBe(true)
    expect(new Set(usageSteps.map((step) => step.stepId)).size).toBe(usageSteps.length)
    expect(usageSteps.every((step) => step.attributionJson !== null && step.estimatorVersion !== null)).toBe(true)
    const usageTurn = getUsageTurnFact(db, 'hosted-turn')
    expect(usageTurn).toMatchObject({ sessionId: session.id, turnId: 'hosted-turn' })
    expect(usageTurn?.toolAttributionJson).not.toBeNull()
    expect(JSON.parse(usageTurn!.toolAttributionJson!)).toMatchObject({
      tools: expect.any(Object), toolSource: expect.any(Object), toolResults: expect.any(Object)
    })
    const persistedToolDimensions = JSON.parse(usageTurn!.toolAttributionJson!) as { tools: Record<string, number>; toolSource: Record<string, number> }
    expect(Object.values(persistedToolDimensions.tools).some((value) => value > 0)).toBe(true)
    expect(Object.values(persistedToolDimensions.toolSource).some((value) => value > 0)).toBe(true)
    const queriedUsage = queryUsageAttribution(db, {
      from: usageSteps[0]!.day!, to: usageSteps[0]!.day!, dimensions: { sessionIds: [session.id] }
    })
    expect(Object.values(queriedUsage.toolDimensions.tools).some((value) => value > 0)).toBe(true)
    expect(Object.values(queriedUsage.toolDimensions.toolSource).some((value) => value > 0)).toBe(true)
    await expect(fs.readFile(path.join(workDir, 'created.txt'), 'utf8')).resolves.toBe('Hosted SDK write result')
    evaluateGateSpy.mockRestore()
  })

  it('preserves Desktop Hosted commit-uncertain across the real IPC execution path', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-checkpoint-uncertain-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({
      routeId: route.routeId, protocol: route.protocol, dialect: route.dialect, adapterVersion: route.adapterVersion,
      modelId: route.modelId, endpoint: route.endpoint
    }, { providerId: 'pi-ai-anthropic-messages', stream: async function* () {
      providerCalls += 1
      yield { type: 'text-delta', text: 'completed before checkpoint failure' } as const
      yield { type: 'usage', inputTokens: 2, outputTokens: 3 } as const
      yield { type: 'finish', reason: 'stop' } as const
    } })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'desktop-checkpoint-uncertain', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'desktop-uncertain-user', sessionId: session.id, role: 'user', content: 'run once', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'desktop-uncertain-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'desktop-uncertain-turn', requestId: 'desktop-uncertain-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'desktop-uncertain-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    getDbConnection(db).exec(`CREATE TRIGGER fail_desktop_transcript_checkpoint BEFORE INSERT ON session_transcript_checkpoints
      WHEN NEW.version > 0 BEGIN SELECT RAISE(ABORT, 'injected desktop checkpoint failure'); END`)
    const consumeForRequest = vi.fn()
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'desktop-uncertain-request', turnId: 'desktop-uncertain-turn',
      turnStartToken: 'desktop-uncertain-token', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: false, outcome: 'commit-uncertain', error: expect.stringContaining('injected desktop checkpoint failure') })
    expect(providerCalls).toBe(1)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('desktop-uncertain-turn')
    expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
    expect(getDbConnection(db).prepare('SELECT status FROM session_transcript_checkpoints WHERE session_id=?').get(session.id))
      .toEqual({ status: 'commit_uncertain' })
    expect(getDbConnection(db).prepare('SELECT status FROM session_execution_claims WHERE session_id=?').get(session.id))
      .toEqual({ status: 'commit_uncertain' })
  })

  it.each([
    ['readiness blocked', false, undefined, false],
    ['readiness throws', undefined, undefined, true],
    ['turn_start append fails', true, 'turn_start', false, undefined],
    ['ENOSPC is returned by the ledger writer', true, 'turn_start', false, new Error('ENOSPC: no space left on device')]
  ] as const)('continues a Desktop turn from canonical SQLite when the secondary event ledger %s', async (_mode, ledgerReady, failOnEvent, throwReadiness, injectedError) => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect,
      adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* () {
        providerCalls += 1
        yield { type: 'text-delta', text: 'canonical history still works' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 3 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'blocked-secondary-ledger', model: modelId, maxTokens: 512, fixedWorkDir: workDir })
    if (failOnEvent) {
      failNextSessionEventType = failOnEvent
      failNextSessionEventError = injectedError
    }
    const user = appendMessage(db, { id: 'blocked-ledger-user', sessionId: session.id, role: 'user', content: 'continue this session', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'blocked-ledger-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'blocked-ledger-turn', requestId: 'blocked-ledger-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'blocked-ledger-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const checkpointMessage = { id: 'blocked-ledger-checkpoint', role: 'user', content: 'prior work summary' }
    const candidate = { kind: 'summary', checkpointMessage, checkpointReplayIdentity: checkpointMessage.id, shadowedRanges: [] }
    const compactionId = 'blocked-ledger-existing-compaction'
    const start = { compactionId, windowId: session.id, inputSurfaceFingerprint: 'blocked-ledger-input', surfaceBoundaryId: user.message.id }
    const summary = { compactionId, windowId: session.id, summaryHash: computeCompactionSummaryHash(candidate),
      outputSurfaceFingerprint: 'blocked-ledger-output', shadowedRanges: [], candidate }
    const replay = foldCompactionEvents([
      { seq: 1, type: 'compaction_start', payload: start },
      { seq: 2, type: 'compaction_summary', payload: summary },
      { seq: 3, type: 'compaction_end', payload: { compactionId, windowId: session.id, status: 'committed', startSeq: 1, summarySeq: 2,
        inputSurfaceFingerprint: start.inputSurfaceFingerprint, outputSurfaceFingerprint: summary.outputSurfaceFingerprint, summaryHash: summary.summaryHash } }
    ])
    const sessionStorage = createSqliteSessionStorage(db, {
      getWorkDirForSession: () => workDir, getUserDataDir: () => hostedTestUserDataDir,
      ensureSessionLedgerReady: async () => {
        if (throwReadiness) throw new Error('injected Desktop readiness failure')
        return ledgerReady ?? false
      }
    })
    const readReplay = vi.fn(async () => replay)
    const sessionStorageWithReplay = { ...sessionStorage, readCompactionReplay: readReplay }
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, sessionStorage: sessionStorageWithReplay,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: turnRuntime as never
    })

    const result = await execute(makeSender(), {
      requestId: 'blocked-ledger-request', turnId: 'blocked-ledger-turn', turnStartToken: 'blocked-ledger-token', sessionId: session.id
    })

    if (!result.ok) throw new Error(`Blocked-ledger turn failed: ${result.error}`)
    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'canonical history still works' }] })
    if (failOnEvent || throwReadiness) expect(result).toMatchObject({ eventPersistenceFailed: true,
      eventPersistenceErrors: [expect.objectContaining({ code: 'EVENT_PERSISTENCE_FAILED' })] })
    expect(providerCalls).toBe(1)
    expect(sessionEvents).toEqual([])
    expect(readReplay).toHaveBeenCalledWith({ sessionId: session.id, workDir })
    expect(turnRuntime.consumeForRequest).toHaveBeenCalledWith('blocked-ledger-request', expect.objectContaining({
      type: 'compaction-committed', compactionId, windowId: session.id
    }), 'blocked-ledger-turn')
    expect((await new SqliteAgentHistory(getDbConnection(db)).read('blocked-ledger-request')).events.at(-1)?.kind).toBe('invocation-completed')
  })


  it('keeps Desktop canonical failure when SQLite rejects the completed terminal before commit', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-history-terminal-failure-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({
      routeId: route.routeId, protocol: route.protocol, dialect: route.dialect, adapterVersion: route.adapterVersion,
      modelId: route.modelId, endpoint: route.endpoint
    }, { providerId: 'pi-ai-anthropic-messages', stream: async function* () {
      providerCalls += 1
      yield { type: 'text-delta', text: 'response before terminal failure' } as const
      yield { type: 'usage', inputTokens: 2, outputTokens: 3 } as const
      yield { type: 'finish', reason: 'stop' } as const
    } })
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'desktop-history-terminal-failure', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'desktop-history-terminal-user', sessionId: session.id, role: 'user', content: 'run once', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'desktop-history-terminal-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'desktop-history-terminal-turn', requestId: 'desktop-history-terminal-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'desktop-history-terminal-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    getDbConnection(db).exec(`CREATE TRIGGER fail_desktop_completed_terminal BEFORE INSERT ON agent_history_events
      WHEN NEW.kind='invocation-completed' BEGIN SELECT RAISE(ABORT, 'injected Desktop terminal failure'); END`)
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir,
      getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'desktop-history-terminal-request', turnId: 'desktop-history-terminal-turn',
      turnStartToken: 'desktop-history-terminal-token', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('injected Desktop terminal failure') })
    expect(providerCalls).toBe(1)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('desktop-history-terminal-turn')
    expect(history.events.filter((event) => ['invocation-completed', 'invocation-failed', 'invocation-interrupted'].includes(event.kind)))
      .toEqual([expect.objectContaining({ kind: 'invocation-failed', payload: expect.objectContaining({ status: 'failed' }) })])
    const transcript = getDbConnection(db).prepare('SELECT outcome,next_version FROM session_turn_commit_receipts WHERE session_id=? AND turn_id=?')
      .get(session.id, 'desktop-history-terminal-turn') as { outcome: string; next_version: number }
    expect(transcript.outcome).toBe('failed')
    expect(readSessionTranscript(db, session.id, { version: transcript.next_version })).toMatchObject({
      lastTurnId: 'desktop-history-terminal-turn', messages: [{ role: 'user', id: 'desktop-history-terminal-user', content: 'run once' }]
    })
    expect(getDbConnection(db).prepare('SELECT COUNT(*) AS count FROM session_transcript_entries WHERE session_id=? AND turn_id=?')
      .get(session.id, 'desktop-history-terminal-turn')).toEqual({ count: 0 })
  })

  it('preserves Desktop auto-approved write audit and result metadata through Hosted execution', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-auto-approved-write-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: route.protocol, dialect: route.dialect, adapterVersion: route.adapterVersion, modelId: route.modelId, endpoint: route.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-auto-approved-write', toolName: 'write_file', input: { path: 'auto.txt', content: 'hello' } } as const
          yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'written' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-auto-approved-write', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-auto-approved-write-user', sessionId: session.id, role: 'user', content: 'write a short file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-auto-approved-write-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'hosted-auto-approved-write-turn', requestId: 'hosted-auto-approved-write-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-auto-approved-write-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' } })
    const execute = registerClaudeStreamHandlers(ipcMain, { getApiKey: async () => 'test-key', getWorkDir: () => workDir,
      resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 100 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }), turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never })

    const executionResult = await execute(makeSender(), { requestId: 'hosted-auto-approved-write-request', turnId: 'hosted-auto-approved-write-turn', turnStartToken: 'hosted-auto-approved-write-start', sessionId: session.id })
    expect(executionResult, JSON.stringify(executionResult)).toMatchObject({ ok: true, content: [{ type: 'text', text: 'written' }] })
    await expect(fs.readFile(path.join(workDir, 'auto.txt'), 'utf8')).resolves.toBe('hello')
    const resultEvent = sessionEvents.find((event) => event.type === 'tool_result' && event.payload.toolUseId === 'hosted-auto-approved-write')
    expect(resultEvent?.payload.result).toMatchObject({ decisionRuleId: expect.any(String),
      autoApprovedWrite: { path: 'auto.txt', added: expect.any(Number), removed: expect.any(Number), bytesWritten: 5 } })
    expect(vi.mocked(logAgentEvent).mock.calls).toContainEqual(['info', 'file.auto_approve', expect.objectContaining({
      requestId: 'hosted-auto-approved-write-request', sessionId: session.id, toolUseId: 'hosted-auto-approved-write', relPath: 'auto.txt', bytesWritten: 5
    })])
  })

  it('replays an oversized Desktop Hosted read result in bounded form while preserving the full tool result', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-oversized-result-'))
    const fullContent = 'head-' + 'x'.repeat(MAX_TOOL_RESULT_CONTENT_CHARS + 2_000) + '-tail'
    await fs.writeFile(path.join(workDir, 'large.txt'), fullContent)
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeProfile = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const modelRequests: Array<readonly unknown[]> = []
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        providerCalls += 1
        modelRequests.push(input.request.messages)
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-large-read', toolName: 'read_file', input: { path: 'large.txt', offset: 0, limit: 50_000 } } as const
          yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'large file read' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-oversized-result', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-large-user', sessionId: session.id, role: 'user', content: 'read large file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-large-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-large-turn', requestId: 'hosted-large-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence,
      state: 'prepared', startToken: 'hosted-large-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 1 }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    await expect(execute(makeSender(), {
      requestId: 'hosted-large-request', turnId: 'hosted-large-turn', turnStartToken: 'hosted-large-start', sessionId: session.id
    })).resolves.toMatchObject({ ok: true, content: [{ type: 'text', text: 'large file read' }] })

    expect(providerCalls).toBe(2)
    const secondMessages = modelRequests[1] as Array<{ role: string; content?: unknown; isError?: boolean }>
    const replay = secondMessages.find((message) => message.role === 'tool')
    expect(replay?.content).toContain('tool_result truncated')
    expect(isTruncatedToolResultContent(replay?.content as string)).toBe(true)
    expect((replay?.content as string).length).toBeLessThanOrEqual(MAX_TOOL_RESULT_CONTENT_CHARS)
    expect(replay?.content).toContain('-tail')
    const history = new SqliteAgentHistory(getDbConnection(db))
    const events = (await history.read('hosted-large-request')).events
    const finished = events.find((event) => event.kind === 'tool-call-finished')!
    expect(finished.payload).toMatchObject({
      toolCallId: 'hosted-large-read', replayContent: expect.stringContaining('tool_result truncated'),
      result: { success: true, data: { content: fullContent } }
    })
    expect(sessionEvents.find((event) => event.type === 'tool_result' && event.payload.toolUseId === 'hosted-large-read')?.payload.result)
      .toMatchObject({ success: true, data: { content: fullContent } })
  })

  it('compacts an over-budget Desktop Hosted response before finalizing canonical History', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 150_000
    const maxTokens = MODEL_BASELINE[modelId]!.maxTokens
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const requests: unknown[] = []
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        providerCalls += 1
        requests.push(input.request.messages)
        yield { type: 'text-delta', text: `accepted answer ${providerCalls} `.repeat(80) } as const
        yield { type: 'usage', inputTokens: 900_000, outputTokens: 8 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-boundary-compaction', model: modelId, maxTokens: MODEL_BASELINE[modelId]!.maxTokens })
    const legacyLocation = { workDir: '/tmp', sessionId: session.id, createdAt: session.createdAt }
    const legacyIdentity = sessionLedgerLocationIdentity(legacyLocation)
    ensureLegacyLedgerReadiness(getDbConnection(db), legacyLocation, session.generation)
    getDbConnection(db).prepare(`UPDATE session_ledger_projection_state
      SET origin='legacy',state='unknown',bootstrap_id=NULL,canonical_read_version=NULL WHERE ledger_location_key=?`).run(legacyIdentity.key)
    const priorUser = appendMessage(db, { id: 'boundary-prior-user', sessionId: session.id, role: 'user', content: 'older user context '.repeat(9000), timestamp: 0, status: 'sent' })
    appendMessage(db, { id: 'boundary-prior-assistant', sessionId: session.id, role: 'assistant', content: 'older assistant context '.repeat(9000), timestamp: 0.5, status: 'sent' })
    const user = appendMessage(db, { id: 'boundary-current-user', sessionId: session.id, role: 'user', content: 'current request must survive', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'boundary-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'boundary-turn', requestId: 'boundary-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'boundary-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: MODEL_BASELINE[modelId]!.maximumContext, maxTokens: MODEL_BASELINE[modelId]!.maxTokens, enableThinking: false, locale: 'en-US' }
    })
    injectedCompactionReplay = { committed: [{ compactionId: 'legacy-compaction-boundary-lost',
      start: { seq: 1, type: 'compaction_start', payload: { compactionId: 'legacy-compaction-boundary-lost',
        windowId: session.id, inputSurfaceFingerprint: 'previously-compacted-window' } },
      summary: { seq: 2, type: 'compaction_summary', payload: { compactionId: 'legacy-compaction-boundary-lost',
        windowId: session.id, outputSurfaceFingerprint: 'lost-output-window' } },
      end: { seq: 3, type: 'compaction_end', payload: { compactionId: 'legacy-compaction-boundary-lost',
        windowId: session.id, status: 'committed', startSeq: 1, summarySeq: 2,
        inputSurfaceFingerprint: 'previously-compacted-window', outputSurfaceFingerprint: 'lost-output-window' } } }], rejected: [] }
    const repairTurnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir,
      sessionStorage: createSqliteSessionStorage(db, { readCompactionReplay: async () => injectedCompactionReplay ?? ({ committed: [], rejected: [] }) }),
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: ['read_file'] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }),
      turnRuntime: repairTurnRuntime as never
    })

    const result = await execute(makeSender(), { requestId: 'boundary-request', turnId: 'boundary-turn', turnStartToken: 'boundary-start-token', sessionId: session.id })

    expect(result).toMatchObject({ ok: true, content: expect.any(Array) })
    expect(providerCalls).toBe(1)
    expect(requests).toHaveLength(1)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('boundary-request')
    const compacted = history.events.find((event) => event.kind === 'transcript-compacted')
    expect(compacted).toBeDefined()
    expect(compacted?.payload).toMatchObject({
      sessionLedger: { start: { reason: 'lost_compaction_repair', repairMarker: 'repair:new-split', repairIdentity: { branch: 'new-split' } } },
      requiredUserMessage: { id: 'boundary-current-user', message: { role: 'user', content: 'current request must survive' } },
      messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: expect.stringContaining('"kind":"context_checkpoint"') }),
        expect.objectContaining({ role: 'user', content: 'current request must survive' })
      ])
    })
    const staleSession = createSession(db, { name: 'hosted-boundary-repair-source-change', model: modelId, maxTokens: MODEL_BASELINE[modelId]!.maxTokens })
    appendMessage(db, { id: 'repair-stale-prior-user', sessionId: staleSession.id, role: 'user', content: 'old user context '.repeat(9000), timestamp: 0, status: 'sent' })
    appendMessage(db, { id: 'repair-stale-prior-assistant', sessionId: staleSession.id, role: 'assistant', content: 'old assistant context '.repeat(9000), timestamp: 0.5, status: 'sent' })
    const staleUser = appendMessage(db, { id: 'repair-stale-current-user', sessionId: staleSession.id, role: 'user', content: 'current request', timestamp: 1, status: 'sent' })
    const staleAssistant = appendMessage(db, { id: 'repair-stale-assistant', sessionId: staleSession.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'repair-stale-turn', requestId: 'repair-stale-request', sessionId: staleSession.id,
      userMessageId: staleUser.message.id, assistantMessageId: staleAssistant.message.id, contextBoundarySequence: staleUser.sequence,
      state: 'prepared', startToken: 'repair-stale-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint,
        llmServiceId: 'svc-hosted', system: '', maximumContext: MODEL_BASELINE[modelId]!.maximumContext,
        maxTokens: MODEL_BASELINE[modelId]!.maxTokens, enableThinking: false, locale: 'en-US' } })
    const summaryCallsBeforeStaleTurn = summaryStub.call.mock.calls.length
    summaryStub.call.mockImplementationOnce(async () => {
      appendMessage(db, { id: 'repair-stale-concurrent-user', sessionId: staleSession.id, role: 'user', content: 'arrived during repair', timestamp: 3, status: 'sent' })
      return { content: [{ type: 'text', text: JSON.stringify({ task: 'Task', completed: 'Done', decisions: 'Decision', constraints: 'Constraint', pending: 'Pending', blockers: 'None', nextStep: 'Continue' }) }] }
    })
    const staleResult = await execute(makeSender(), { requestId: 'repair-stale-request', turnId: 'repair-stale-turn',
      turnStartToken: 'repair-stale-start', sessionId: staleSession.id })
    expect(staleResult).toMatchObject({ ok: true })
    expect(summaryStub.call.mock.calls.length).toBeGreaterThan(summaryCallsBeforeStaleTurn)
    const repairOperationReasons = repairTurnRuntime.consumeForRequest.mock.calls.flatMap(([requestId, fact]) => {
      if (requestId !== 'repair-stale-request' || !fact || typeof fact !== 'object' || (fact as { type?: string }).type !== 'system-operation-updated') return []
      return [(fact as { operation: { reason?: string } }).operation.reason]
    })
    expect(repairOperationReasons).toContain('LATE_DISCARDED')
    const staleHistory = await new SqliteAgentHistory(getDbConnection(db)).read('repair-stale-request')
    expect(staleHistory.events.some((event) => event.kind === 'transcript-compacted' &&
      (event.payload as { sessionLedger?: { start?: { reason?: string } } }).sessionLedger?.start?.reason === 'lost_compaction_repair')).toBe(false)
    expect(history.events.at(-1)?.kind).toBe('invocation-completed')
    const sessionEventsModule = await import('./sessionEvents')
    expect(sessionEventsModule.appendCompactionTransaction).toHaveBeenCalledOnce()
    expect(sessionEventsModule.appendCompactionTransaction).toHaveBeenCalledWith(
      expect.anything(), expect.objectContaining({ windowId: session.id }), expect.objectContaining({ windowId: session.id, candidate: expect.objectContaining({ kind: 'summary' }) })
    )

    const ledgerCall = vi.mocked(appendCompactionTransaction).mock.calls[0]
    expect(ledgerCall).toBeDefined()
    const [, start, summary] = ledgerCall!
    const committedReplay = foldCompactionEvents([
      { seq: 1, type: 'compaction_start', payload: start },
      { seq: 2, type: 'compaction_summary', payload: summary },
      { seq: 3, type: 'compaction_end', payload: {
        compactionId: summary.compactionId, windowId: summary.windowId, status: 'committed', startSeq: 1, summarySeq: 2,
        inputSurfaceFingerprint: start.inputSurfaceFingerprint, outputSurfaceFingerprint: summary.outputSurfaceFingerprint, summaryHash: summary.summaryHash
      } }
    ])
    expect(committedReplay.committed).toHaveLength(1)
    const storage = createSqliteSessionStorage(db, {
      getWorkDirForSession: () => '/tmp', getUserDataDir: () => hostedTestUserDataDir,
      getSessionEventSink: () => ({ eventsPath: '/unused-hosted-ledger', indexPath: '/unused-hosted-index' } as never),
      readCompactionReplay: async () => committedReplay
    })
    const restored = await createBoundSessionContextAdapter(storage.contexts, { sessionId: session.id, isBusy: () => false })
    const restoredSnapshot = await restored.adapter.port.readCurrent({ kind: 'session', sessionId: session.id })
    const hostedCandidate = summary.candidate as { checkpointMessage: { id: string }; checkpointReplayIdentity: string }
    expect(restored.messages.map((message) => message.id)).not.toContain('boundary-prior-user')
    expect(restored.messages.map((message) => message.id)).not.toContain('boundary-prior-assistant')
    expect(restoredSnapshot.frame.items[0]).toMatchObject({
      replayIdentity: hostedCandidate.checkpointReplayIdentity,
      sourceMessageIds: [],
      message: { id: hostedCandidate.checkpointMessage.id }
    })
  })

  it.each([
    ['ready', true],
    ['unavailable', false]
  ] as const)('compacts an over-budget initial Desktop request before dispatch when the ledger is %s', async (_ledgerState, ledgerReady) => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 150_000
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const requests: unknown[] = []
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        requests.push(input.request.messages)
        yield { type: 'text-delta', text: 'accepted answer' } as const
        yield { type: 'usage', inputTokens: 10, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-initial-preflight', model: modelId, maxTokens: MODEL_BASELINE[modelId]!.maxTokens })
    for (let index = 0; index < 8; index += 1) {
      appendMessage(db, { id: `preflight-prior-user-${index}`, sessionId: session.id, role: 'user', content: `old-user-${index} `.repeat(3000), timestamp: index * 2, status: 'sent' })
      appendMessage(db, { id: `preflight-prior-assistant-${index}`, sessionId: session.id, role: 'assistant', content: `old-assistant-${index} `.repeat(3000), timestamp: index * 2 + 1, status: 'sent' })
    }
    const user = appendMessage(db, { id: 'preflight-current-user', sessionId: session.id, role: 'user', content: 'current request must survive', timestamp: 17, status: 'sent' })
    const assistant = appendMessage(db, { id: 'preflight-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 18, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'preflight-turn', requestId: 'preflight-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'preflight-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens: MODEL_BASELINE[modelId]!.maxTokens, enableThinking: false, locale: 'en-US' }
    })
    const sessionStorage = createSqliteSessionStorage(db, {
      getWorkDirForSession: () => '/tmp', getUserDataDir: () => hostedTestUserDataDir,
      ensureSessionLedgerReady: async () => ledgerReady
    })
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn((_requestId: string, fact: unknown) => {
      if (fact && typeof fact === 'object' && (fact as { type?: string }).type === 'system-operation-updated') throw new Error('activity projection failed')
    }) }
    const emitFactEvent = vi.fn(() => { throw new Error('fact projection failed') })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, sessionStorage, getBrowserDetectContext: () => ({ workDir: '/tmp' }),
      turnRuntime: turnRuntime as never, emitFactEvent
    })

    const result = await execute(makeSender(), { requestId: 'preflight-request', turnId: 'preflight-turn', turnStartToken: 'preflight-start-token', sessionId: session.id })

    if (!result.ok) throw new Error(`Hosted preflight compaction failed: ${result.error}`)
    expect(requests).toHaveLength(1)
    const firstRequest = JSON.stringify(requests[0])
    expect(firstRequest).not.toContain(`old-user-0 `.repeat(3000))
    expect(firstRequest).toContain('current request must survive')
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('preflight-request')
    expect(history.events.filter((event) => event.kind === 'transcript-compacted')).toHaveLength(1)
    expect(history.events.at(-1)?.kind).toBe('invocation-completed')
    const sessionEventsModule = await import('./sessionEvents')
    if (ledgerReady) expect(sessionEventsModule.appendCompactionTransaction).toHaveBeenCalledOnce()
    else expect(sessionEventsModule.appendCompactionTransaction).not.toHaveBeenCalled()
    const canonicalReplay = sessionStorage.queries.readCanonicalCompactionReplay(session.id)
    expect(canonicalReplay?.committed).toHaveLength(1)
    expect(canonicalReplay?.committed[0]?.summary.payload.candidate).toMatchObject({ kind: 'summary' })
    expect(turnRuntime.consumeForRequest).toHaveBeenCalled()
    expect(emitFactEvent).toHaveBeenCalled()
  })

  it('continues the request and reports skipped when a valid automatic summary has no token savings', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 150_000
    const maxTokens = MODEL_BASELINE[modelId]!.maxTokens
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const requests: unknown[] = []
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        providerCalls += 1
        requests.push(input.request.messages)
        yield { type: 'text-delta', text: 'request continues without a wasteful replacement' } as const
        yield { type: 'usage', inputTokens: 900_000, outputTokens: 8 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-no-gain', model: modelId, maxTokens })
    appendMessage(db, { id: 'no-gain-prior-user', sessionId: session.id, role: 'user', content: 'brief old question', timestamp: 0, status: 'sent' })
    appendMessage(db, { id: 'no-gain-prior-assistant', sessionId: session.id, role: 'assistant', content: 'brief old answer', timestamp: 0.5, status: 'sent' })
    const user = appendMessage(db, { id: 'no-gain-current-user', sessionId: session.id, role: 'user', content: 'current request survives', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'no-gain-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'no-gain-turn', requestId: 'no-gain-request', sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'no-gain-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens, enableThinking: false, locale: 'en-US' } })
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    const verbose = 'word '.repeat(400)
    summaryStub.call.mockResolvedValueOnce({ content: [{ type: 'text', text: JSON.stringify({ task: verbose, completed: verbose, decisions: verbose, constraints: verbose, pending: verbose, blockers: verbose, nextStep: verbose }) }] })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }), turnRuntime: turnRuntime as never
    })

    const result = await execute(makeSender(), { requestId: 'no-gain-request', turnId: 'no-gain-turn', turnStartToken: 'no-gain-start', sessionId: session.id })

    expect(result).toMatchObject({ ok: true })
    expect(providerCalls).toBe(1)
    expect(JSON.stringify(requests[0])).toContain('brief old question')
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('no-gain-request')
    expect(history.events.some((event) => event.kind === 'transcript-compacted')).toBe(false)
    expect(appendCompactionTransaction).not.toHaveBeenCalled()
    const operations = turnRuntime.consumeForRequest.mock.calls.flatMap(([requestId, fact]) => requestId === 'no-gain-request' && fact && typeof fact === 'object' && (fact as { type?: string }).type === 'system-operation-updated' ? [(fact as { operation: { status: string; reason?: string; beforePercent?: number; afterPercent?: number } }).operation] : [])
    expect(operations).toContainEqual(expect.objectContaining({ status: 'skipped', reason: 'NO_GAIN' }))
    expect(operations.find((operation) => operation.status === 'skipped')).not.toHaveProperty('beforePercent')
    expect(operations.find((operation) => operation.status === 'skipped')).not.toHaveProperty('afterPercent')
  })

  it('cancels a turn-boundary summary wait without committing the proposed replacement', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext, maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry(), chatCancels: new ChatCancelRegistry() })
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () { providerCalls += 1; yield { type: 'text-delta', text: 'first response' } as const; yield { type: 'usage', inputTokens: 900_000, outputTokens: 8 } as const; yield { type: 'finish', reason: 'stop' } as const }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'boundary-summary-cancel', model: modelId, maxTokens: MODEL_BASELINE[modelId]!.maxTokens })
    appendMessage(db, { id: 'boundary-cancel-old-user', sessionId: session.id, role: 'user', content: 'older user context '.repeat(9000), timestamp: 0, status: 'sent' })
    appendMessage(db, { id: 'boundary-cancel-old-assistant', sessionId: session.id, role: 'assistant', content: 'older assistant context '.repeat(9000), timestamp: 0.5, status: 'sent' })
    const user = appendMessage(db, { id: 'boundary-cancel-current-user', sessionId: session.id, role: 'user', content: 'current request must survive', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'boundary-cancel-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'boundary-cancel-turn', requestId: 'boundary-cancel-request', sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'boundary-cancel-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: MODEL_BASELINE[modelId]!.maximumContext, maxTokens: MODEL_BASELINE[modelId]!.maxTokens, enableThinking: false, locale: 'en-US' } })
    let resolveLate!: (value: unknown) => void
    let observedSummarySignal: AbortSignal | undefined
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    summaryStub.call.mockImplementationOnce((_input: unknown, options: { signal?: AbortSignal }) => { observedSummarySignal = options?.signal; return new Promise((resolve) => { resolveLate = resolve }) })
    const execute = registerClaudeStreamHandlers(ipcMain, { getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: ['read_file'] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }), getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }), getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }), turnRuntime: turnRuntime as never })
    const execution = execute(makeSender(), { requestId: 'boundary-cancel-request', turnId: 'boundary-cancel-turn', turnStartToken: 'boundary-cancel-start', sessionId: session.id })
    await vi.waitFor(() => expect(summaryStub.call).toHaveBeenCalledOnce())
    runtime.chatCancels.signalChatCancel('boundary-cancel-turn')
    await vi.waitFor(() => expect(observedSummarySignal?.aborted).toBe(true))
    const result = await execution
    expect(result).toMatchObject({ ok: false })
    expect(providerCalls).toBe(1)
    expect(turnRuntime.consumeForRequest.mock.calls.flatMap(([requestId, fact]) => requestId === 'boundary-cancel-request' && fact && typeof fact === 'object' && (fact as { type?: string }).type === 'system-operation-updated' ? [(fact as { operation: { status: string } }).operation.status] : [])).toContain('cancelled')
    const sessionEventsModule = await import('./sessionEvents')
    expect(sessionEventsModule.appendCompactionTransaction).not.toHaveBeenCalled()
    resolveLate({ content: [{ type: 'text', text: JSON.stringify({ task: 'Task', completed: 'Done', decisions: 'Decision', constraints: 'Constraint', pending: 'Pending', blockers: 'None', nextStep: 'Continue' }) }] })
    const nextSession = createSession(db, { name: 'after-cancel', model: modelId, maxTokens: MODEL_BASELINE[modelId]!.maxTokens })
    const nextUser = appendMessage(db, { id: 'boundary-cancel-next-user', sessionId: nextSession.id, role: 'user', content: 'follow-up after cancellation', timestamp: 1, status: 'sent' })
    const nextAssistant = appendMessage(db, { id: 'boundary-cancel-next-assistant', sessionId: nextSession.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'boundary-cancel-next-turn', requestId: 'boundary-cancel-next-request', sessionId: nextSession.id, userMessageId: nextUser.message.id, assistantMessageId: nextAssistant.message.id, contextBoundarySequence: nextUser.sequence, state: 'prepared', startToken: 'boundary-cancel-next-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: MODEL_BASELINE[modelId]!.maximumContext, maxTokens: MODEL_BASELINE[modelId]!.maxTokens, enableThinking: false, locale: 'en-US' } })
    const nextResult = await execute(makeSender(), { requestId: 'boundary-cancel-next-request', turnId: 'boundary-cancel-next-turn', turnStartToken: 'boundary-cancel-next-start', sessionId: nextSession.id })
    if (!nextResult.ok) throw new Error(`Follow-up turn after cancellation failed: ${nextResult.error}`)
    expect(nextResult).toMatchObject({ ok: true })
    expect(providerCalls).toBe(2)
  })

  it('aborts semantic summary wait immediately and never dispatches or commits a late summary', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 150_000
    const maxTokens = MODEL_BASELINE[modelId]!.maxTokens
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry(), chatCancels: new ChatCancelRegistry() })
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () { providerCalls += 1; yield { type: 'text-delta', text: 'should not send' } as const; yield { type: 'usage', inputTokens: 1, outputTokens: 1 } as const; yield { type: 'finish', reason: 'stop' } as const }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'cancel-summary', model: modelId, maxTokens })
    for (let index = 0; index < 8; index += 1) {
      appendMessage(db, { id: `cancel-summary-user-${index}`, sessionId: session.id, role: 'user', content: `old-user-${index} `.repeat(3000), timestamp: index * 2, status: 'sent' })
      appendMessage(db, { id: `cancel-summary-assistant-${index}`, sessionId: session.id, role: 'assistant', content: `old-assistant-${index} `.repeat(3000), timestamp: index * 2 + 1, status: 'sent' })
    }
    const user = appendMessage(db, { id: 'cancel-summary-current', sessionId: session.id, role: 'user', content: 'current request', timestamp: 17, status: 'sent' })
    const assistant = appendMessage(db, { id: 'cancel-summary-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 18, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'cancel-summary-turn', requestId: 'cancel-summary-request', sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'cancel-summary-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens, enableThinking: false, locale: 'en-US' } })
    let resolveLate!: (value: unknown) => void
    let observedSummarySignal: AbortSignal | undefined
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    summaryStub.call.mockImplementationOnce((_input: unknown, options: { signal?: AbortSignal }) => { observedSummarySignal = options?.signal; return new Promise((resolve) => { resolveLate = resolve }) })
    const execute = registerClaudeStreamHandlers(ipcMain, { getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }), getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }), getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }), turnRuntime: turnRuntime as never })
    const execution = execute(makeSender(), { requestId: 'cancel-summary-request', turnId: 'cancel-summary-turn', turnStartToken: 'cancel-summary-start', sessionId: session.id })
    await vi.waitFor(async () => {
      if (providerCalls + summaryStub.call.mock.calls.length > 0) return
      const result = await Promise.race([execution, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 100))])
      if (result && !result.ok) throw new Error(`Hosted cancellation fixture ended before dispatch: ${result.error}`)
      expect(providerCalls + summaryStub.call.mock.calls.length).toBeGreaterThan(0)
    })
    await vi.waitFor(() => expect(summaryStub.call).toHaveBeenCalledOnce())
    runtime.chatCancels.signalChatCancel('cancel-summary-turn')
    await vi.waitFor(() => expect(observedSummarySignal?.aborted).toBe(true))
    const result = await execution
    expect(result).toMatchObject({ ok: false })
    expect(providerCalls).toBe(0)
    expect(turnRuntime.consumeForRequest.mock.calls.flatMap(([requestId, fact]) => requestId === 'cancel-summary-request' && fact && typeof fact === 'object' && (fact as { type?: string }).type === 'system-operation-updated' ? [(fact as { operation: { status: string } }).operation.status] : [])).toContain('cancelled')
    const eventModule = await import('./sessionEvents')
    expect(eventModule.appendCompactionTransaction).not.toHaveBeenCalled()
    resolveLate({ content: [{ type: 'text', text: JSON.stringify({ task: 'Task', completed: 'Done', decisions: 'Decision', constraints: 'Constraint', pending: 'Pending', blockers: 'None', nextStep: 'Continue' }) }] })
  })

  it('continues an in-budget request after automatic summary timeout and reports the failed card', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 40_000
    const maxTokens = 512
    setConfigValue(db, 'config.models', JSON.stringify([{ id: modelId, name: modelId, maximumContext: contextWindow, maximumContextSource: 'user', maxTokens: 512, isDefault: false, isFast: false, isVision: false, enabled: true }]))
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry(), chatCancels: new ChatCancelRegistry() })
    const requests: unknown[] = []
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) { providerCalls += 1; requests.push(input.request.messages); yield { type: 'text-delta', text: 'accepted after summary timeout' } as const; yield { type: 'usage', inputTokens: 18_500, outputTokens: 2 } as const; yield { type: 'finish', reason: 'stop' } as const }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'summary-timeout', model: modelId, maxTokens })
    updateSession(db, session.id, { maxTokens })
    expect(session.maxTokens).toBe(512)
    for (let index = 0; index < 8; index += 1) {
      const oldUser = appendMessage(db, { id: `summary-timeout-user-${index}`, sessionId: session.id, role: 'user', content: `old-user-${index} `.repeat(160), timestamp: index * 2, status: 'sent' })
      const oldAssistant = appendMessage(db, { id: `summary-timeout-assistant-${index}`, sessionId: session.id, role: 'assistant', content: `old-assistant-${index} `.repeat(160), timestamp: index * 2 + 1, status: 'completed' })
      createPersistedTurn(db, { turnId: `summary-timeout-old-turn-${index}`, requestId: `summary-timeout-old-request-${index}`, sessionId: session.id, userMessageId: oldUser.message.id, assistantMessageId: oldAssistant.message.id, contextBoundarySequence: oldUser.sequence, state: 'terminal', outcome: 'completed', startToken: `summary-timeout-old-start-${index}`, executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens, enableThinking: false, locale: 'en-US' } })
    }
    for (let index = 0; index < 8; index += 1) updatePersistedTurnState(db, `summary-timeout-old-turn-${index}`, 'terminal', { outcome: 'completed' })
    const user = appendMessage(db, { id: 'summary-timeout-current-user', sessionId: session.id, role: 'user', content: 'current request survives', timestamp: 17, status: 'sent' })
    const assistant = appendMessage(db, { id: 'summary-timeout-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 18, status: 'streaming' })
    createPersistedTurn(db, { turnId: 'summary-timeout-turn', requestId: 'summary-timeout-request', sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'summary-timeout-start', executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens, enableThinking: false, locale: 'en-US' } })
    let resolveLate!: (value: unknown) => void
    let summarySignal: AbortSignal | undefined
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn() }
    summaryStub.call.mockImplementationOnce((_input: unknown, options: { signal?: AbortSignal }) => { summarySignal = options?.signal; return new Promise((resolve) => { resolveLate = resolve }) })
    vi.useFakeTimers()
    const execute = registerClaudeStreamHandlers(ipcMain, { getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir, getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }), getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }), getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }), turnRuntime: turnRuntime as never })
    let result: Awaited<ReturnType<typeof execute>>
    try {
      const execution = execute(makeSender(), { requestId: 'summary-timeout-request', turnId: 'summary-timeout-turn', turnStartToken: 'summary-timeout-start', sessionId: session.id })
      await vi.waitFor(() => expect(summaryStub.call).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync(90_000)
      expect(summarySignal?.aborted).toBe(true)
      result = await execution
    }
    finally { vi.useRealTimers() }
    expect(summaryStub.call).toHaveBeenCalled()
    expect(summarySignal?.aborted).toBe(true)
    if (!result.ok) throw new Error(`In-budget request failed after summary timeout: ${result.error}`)
    expect(providerCalls).toBe(1)
    expect(JSON.stringify(requests[0])).toContain('old-user-0 ')
    const operations = turnRuntime.consumeForRequest.mock.calls.flatMap(([requestId, fact]) => requestId === 'summary-timeout-request' && fact && typeof fact === 'object' && (fact as { type?: string }).type === 'system-operation-updated' ? [(fact as { operation: { status: string; reason?: string } }).operation] : [])
    if (!operations.some((operation) => operation.status === 'failed')) throw new Error(`Compaction activity facts missing: ${JSON.stringify(turnRuntime.consumeForRequest.mock.calls)}`)
    expect(operations).toContainEqual(expect.objectContaining({ status: 'failed', reason: 'SUMMARY_TIMEOUT' }))
    resolveLate({ content: [{ type: 'text', text: JSON.stringify({ task: 'Task', completed: 'Done', decisions: 'Decision', constraints: 'Constraint', pending: 'Pending', blockers: 'None', nextStep: 'Continue' }) }] })
  })

  it('fails closed through Hosted SDK when the required current user cannot fit the request budget', async () => {
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const contextWindow = 4_096
    const maxTokens = 512
    const routeProfile = createDesktopAnthropicRouteProfile({ modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow, maxOutputTokens: maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning })
    const routeId = routeProfile.routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: routeProfile.protocol, dialect: routeProfile.dialect, adapterVersion: routeProfile.adapterVersion, modelId: routeProfile.modelId, endpoint: routeProfile.endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'text-delta', text: 'must not dispatch' } as const
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-required-user-over-budget', model: modelId, maxTokens })
    const user = appendMessage(db, { id: 'over-budget-current-user', sessionId: session.id, role: 'user', content: 'required-current-user '.repeat(12_000), timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'over-budget-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'over-budget-turn', requestId: 'over-budget-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'over-budget-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: '', maximumContext: contextWindow, maxTokens, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => '/tmp', resolveWorkDirForSession: () => '/tmp', getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, allowedTools: [] }), getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir: '/tmp' }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), { requestId: 'over-budget-request', turnId: 'over-budget-turn', turnStartToken: 'over-budget-start-token', sessionId: session.id })

    expect(providerCalls).toBe(0)
    expect(result).toMatchObject({ ok: false, error: 'model request preflight rejected: OVER_BUDGET' })
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('over-budget-request')
    expect(history.events.some((event) => event.kind === 'model-request-started')).toBe(false)
    expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { status: 'failed' } })
  })

  it('rejects a Desktop initial-allow read when its target changes before fresh recheck', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-initial-read-drift-'))
    const targetPath = path.join(workDir, 'initial-allow.txt')
    await fs.writeFile(targetPath, 'initially authorized content')
    const toolCallId = 'desktop-initial-allow-read-drift'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'read_file', input: { path: 'initial-allow.txt' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '读取目标在复检前变化，未读取替代文件。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-initial-allow-drift', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'read the file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const gateModule = await import('./confirmation/toolCallGate')
    const originalEvaluateGate = gateModule.evaluateToolCallGate
    let initialDecision: string | undefined
    const evaluateGateSpy = vi.spyOn(gateModule, 'evaluateToolCallGate').mockImplementation(async (args) => {
      const result = await originalEvaluateGate(args)
      if (args.requestId === requestId && args.toolUseId === toolCallId && args.phase === 'initial') {
        initialDecision = result.decision.type
        await fs.rename(targetPath, `${targetPath}.initial`)
        await fs.writeFile(targetPath, 'replacement secret content')
      }
      return result
    })
    const executeRead = vi.spyOn(readFileExecutor, 'execute')

    try {
      await expect(execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id }))
        .resolves.toMatchObject({ ok: true, content: [{ type: 'text', text: '读取目标在复检前变化，未读取替代文件。' }] })
      expect(initialDecision).toBe('auto-allow')
      expect(evaluateGateSpy.mock.calls.filter(([args]) => args.requestId === requestId && args.toolUseId === toolCallId).map(([args]) => args.phase))
        .toEqual(['initial', 'recheck'])
      expect(providerCalls).toBe(2)
      expect(executeRead).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId })
      expect(history.events.some((event) => (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') && event.payload.toolCallId === toolCallId)).toBe(false)
      expect(JSON.stringify(history.events)).not.toContain('replacement secret content')
      expect(JSON.stringify(sessionEvents.filter((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId)))
        .not.toContain('replacement secret content')
    } finally {
      evaluateGateSpy.mockRestore()
      executeRead.mockRestore()
    }
  })

  it.each(['skills.read', 'history.read', 'toolkit.find'] as const)('revalidates a Desktop Hosted %s result after its source changes', async (toolName) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-skills-drift-'))
    const skillPath = path.join(workDir, '.space-skills', 'hosted-drift', 'SKILL.md')
    await fs.mkdir(path.dirname(skillPath), { recursive: true })
    await fs.writeFile(skillPath, '---\nname: hosted-drift\ndescription: hosted drift fixture\n---\nOriginal secret body.\n')
    invalidateSkillsCache()
    runtime = createDesktopAgentRuntime()
    const tool = runtime.builtinRegistry.get(toolName)!
    const beginPlanning = tool.beginPlanning.bind(tool)
    const originalCapabilityList = capabilityRegistry.list.bind(capabilityRegistry)
    let changedAfterInitialPlan = false
    tool.beginPlanning = (...args) => {
      const planning = beginPlanning(...args)
      return {
        ...planning,
        result: planning.result.then(async (handle) => {
          changedAfterInitialPlan = true
          if (toolName === 'skills.read') {
            await fs.writeFile(skillPath, '---\nname: hosted-drift\ndescription: hosted drift fixture\n---\nReplacement secret body.\n')
            invalidateSkillsCache()
          } else if (toolName === 'history.read') {
            const runtimeContext = (args[1] as { executionContext: { historyFacts: Array<{ text: string }> } }).executionContext
            runtimeContext.historyFacts[0]!.text = 'Changed after planning'
          } else {
            capabilityRegistry.list = () => []
          }
          return handle
        })
      }
    }
    const toolCallId = 'desktop-hosted-skills-drift'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    const providerRequests: readonly unknown[][] = []
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* (input) {
        providerCalls += 1
        providerRequests.push(input.request.messages)
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: toolName.replace('.', '_'), input: toolName === 'skills.read' ? { name: 'hosted-drift' } : { query: toolName === 'toolkit.find' ? 'env.agent' : 'Read hosted-drift' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '已完成。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-skills-drift', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Read hosted-drift', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    try {
      await expect(execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id }, createHostedSkillScope(workDir))).resolves.toMatchObject({ ok: true })
      expect(changedAfterInitialPlan).toBe(true)
      expect(providerCalls).toBe(2)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      if (toolName === 'skills.read') {
        expect(history.events.some((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === toolCallId && event.payload.success === true)).toBe(true)
        expect(JSON.stringify(providerRequests[1])).toContain('Original secret body.')
        expect(JSON.stringify(providerRequests[1])).not.toContain('Replacement secret body.')
      } else {
        expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
          toolCallId, reason: toolName === 'history.read' ? 'SNAPSHOT_READ_CONTEXT_CHANGED' : 'SNAPSHOT_READ_RESULT_CHANGED'
        })
        expect(history.events.some((event) => event.kind === 'tool-call-started' && event.payload.toolCallId === toolCallId)).toBe(false)
        expect(history.events.some((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === toolCallId)).toBe(false)
      }
      expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-completed' })
      if (toolName === 'skills.read') expect(JSON.stringify(history.events)).toContain('Original secret body.')
      else expect(JSON.stringify(history.events)).not.toContain('Original secret body.')
      expect(JSON.stringify(history.events)).not.toContain('Replacement secret body.')
      expect(sessionEvents.some((event) => event.type === 'tool_result' && event.payload.toolCallId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
    } finally {
      tool.beginPlanning = beginPlanning
      capabilityRegistry.list = originalCapabilityList
      invalidateSkillsCache()
    }
  })

  it.each((['skills.read', 'history.read', 'toolkit.find'] as const).flatMap((toolName) =>
    (['request-cancel', 'revoke', 'authorization-change'] as const).map((invalidation) => ({ toolName, invalidation }))
  ))('does not project a late Desktop Hosted $toolName snapshot after post-claim $invalidation', async ({ toolName, invalidation }) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-snapshot-late-'))
    const skillPath = path.join(workDir, '.space-skills', 'snapshot-late', 'SKILL.md')
    await fs.mkdir(path.dirname(skillPath), { recursive: true })
    await fs.writeFile(skillPath, '---\nname: snapshot-late\ndescription: late result fixture\n---\nSNAPSHOT_PRIVATE_BODY\n')
    invalidateSkillsCache()
    runtime = createDesktopAgentRuntime()
    const tool = runtime.builtinRegistry.get(toolName)!
    const beginPlanning = tool.beginPlanning.bind(tool)
    let announceExecute!: (signal: AbortSignal) => void
    let releaseLateSnapshot!: () => void
    const executeEntered = new Promise<AbortSignal>((resolve) => { announceExecute = resolve })
    const lateSnapshot = new Promise<void>((resolve) => { releaseLateSnapshot = resolve })
    tool.beginPlanning = (...args) => {
      const planning = beginPlanning(...args)
      return {
        ...planning,
        result: planning.result.then((handle) => {
          const originalExecute = handle.execute.bind(handle)
          handle.execute = async (context) => {
            announceExecute(context.signal)
            await lateSnapshot
            return await originalExecute(context)
          }
          return handle
        })
      }
    }
    const toolCallId = `desktop-${toolName.replace('.', '-')}-late-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    const providerToolName = toolName.replace('.', '_')
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName: providerToolName, input: toolName === 'skills.read' ? { name: 'snapshot-late' } : { query: 'snapshot' } } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: `hosted-${toolName}-late-snapshot`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Exercise the snapshot reader', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    let invalidationSent = false
    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id }, createHostedSkillScope(workDir))
      const dispatchSignal = await Promise.race([
        executeEntered,
        runningTurn.then((result) => { throw new Error(`Hosted snapshot turn ended before RegisteredTool execute: ${JSON.stringify(result)}`) })
      ])
      if (invalidation === 'request-cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') expect(runtime.toolRevocations.revokeToolForLane('desktop', providerToolName)).toBe(1)
      if (invalidation === 'authorization-change') {
        const packages = readPolicyPackages(db)
        packages.desktop = 'strict'
        writePolicyPackages(db, packages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      invalidationSent = true
      await expect.poll(() => dispatchSignal.aborted).toBe(true)
      releaseLateSnapshot()
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-started', payload: expect.objectContaining({ toolCallId }) }))
      expectUnknownToolOutcome(history.events, toolCallId)
      expectLifecycleTerminal(history.events, invalidation)
      expect(JSON.stringify(history.events)).not.toContain('SNAPSHOT_PRIVATE_BODY')
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.some((event) => event.type === 'tool_call' && event.payload.toolUseId === toolCallId)).toBe(true)
        expect(events.some((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))).toBe(true)
        expect(JSON.stringify(events)).not.toContain('SNAPSHOT_PRIVATE_BODY')
      } finally { await sink.close() }
    } finally {
      if (!invalidationSent) runtime.chatCancels.signalChatCancel(turnId)
      releaseLateSnapshot()
      tool.beginPlanning = beginPlanning
      invalidateSkillsCache()
    }
  })

  it('recovers a Desktop Hosted silent overflow and rolls back its provisional text', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-provider-overflow-'))
    await fs.writeFile(path.join(workDir, 'note.txt'), 'tool result survives overflow retry')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    setConfigValue(db, 'config.models', JSON.stringify([{
      id: modelId, name: modelId, maximumContext: MODEL_BASELINE[modelId]!.maximumContext,
      maximumContextSource: 'user', maxTokens: MODEL_BASELINE[modelId]!.maxTokens,
      isDefault: false, isFast: false, isVision: false, enabled: true
    }]))
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const attempts: ReadonlyArray<unknown>[] = []
    const facts: AssistantFactEvent[] = []
    let releaseOverflowResponse!: () => void
    let markOverflowTextYielded!: () => void
    const overflowResponseGate = new Promise<void>((resolve) => { releaseOverflowResponse = resolve })
    const overflowTextYielded = new Promise<void>((resolve) => { markOverflowTextYielded = resolve })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (input) {
        providerCalls += 1
        attempts.push(input.request.messages)
        if (providerCalls === 1) {
          yield { type: 'text-delta', text: 'discarded provisional answer' } as const
          markOverflowTextYielded()
          await overflowResponseGate
          yield { type: 'usage', inputTokens: MODEL_BASELINE[modelId]!.maximumContext + 1, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'stop' } as const
          return
        }
        yield { type: 'text-delta', text: 'recovered after provider retry' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-provider-overflow', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'overflow-user', sessionId: session.id, role: 'user', content: 'read the note and answer', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'overflow-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'overflow-turn', requestId: 'overflow-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'overflow-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maximumContext: MODEL_BASELINE[modelId]!.maximumContext, maximumContextTrusted: true, maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const turnRuntime = { bindRequest: vi.fn(), consumeForRequest: vi.fn((_requestId: string, event: AssistantFactEvent) => { facts.push(event) }) }
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: turnRuntime as never
    })

    const pendingTurn = execute(makeSender(), {
      requestId: 'overflow-request', turnId: 'overflow-turn', turnStartToken: 'overflow-start-token', sessionId: session.id
    })
    await overflowTextYielded
    const provisionalWasVisibleBeforeOverflowUsage = facts.some((fact) => fact.type === 'content-delta' && fact.text === 'discarded provisional answer')
    releaseOverflowResponse()
    const result = await pendingTurn

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'recovered after provider retry' }] })
    expect(provisionalWasVisibleBeforeOverflowUsage).toBe(true)
    const provisionalIndex = facts.findIndex((fact) => fact.type === 'content-delta' && fact.text === 'discarded provisional answer')
    const rollbackIndex = facts.findIndex((fact) => fact.type === 'preview-rollback')
    const recoveredIndex = facts.findIndex((fact) => fact.type === 'content-delta' && fact.text === 'recovered after provider retry')
    expect(rollbackIndex).toBeGreaterThan(provisionalIndex)
    expect(recoveredIndex).toBeGreaterThan(rollbackIndex)
    expect(facts.some((fact) => fact.type === 'content-reconciled' && fact.text.includes('discarded provisional answer'))).toBe(false)
    expect(sessionEvents.filter((event) => event.type === 'assistant_chunk').some((event) => JSON.stringify(event.payload).includes('discarded provisional answer'))).toBe(false)
    expect(providerCalls).toBe(2)
    expect(attempts[1]?.map((message) => (message as { role: string }).role)).toEqual(['user'])
    expect(attempts[1]?.[0]).toMatchObject({ role: 'user', content: 'read the note and answer' })
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('overflow-request')
    expect(history.events.map((event) => event.kind)).toContain('provider-retry-scheduled')
    expect(history.events.map((event) => event.kind)).toContain('transcript-compacted')
    expect(history.events.at(-1)?.kind).toBe('invocation-completed')
    const usageEvents = sessionEvents.filter((event) => event.type === 'request_usage')
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents.map((event) => event.payload.requestId)).toEqual(['overflow-request:round:1', 'overflow-request:round:1:attempt:2'])
    expect(usageEvents[0]?.payload).toMatchObject({ resultDisposition: 'discarded_overflow' })
    expect(facts.filter((fact) => fact.type === 'usage-updated')).toHaveLength(2)
  })

  it('repairs a failed Desktop Hosted terminal projection into the real JSONL file on restart', async () => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-terminal-jsonl-recovery-'))
    db.close()
    db = openDatabase(path.join(workDir, 'history.sqlite'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'text-delta', text: 'canonical result survives projection failure' } as const
        yield { type: 'usage', inputTokens: 7, outputTokens: 4 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-terminal-jsonl-recovery', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-terminal-recovery-user', sessionId: session.id, role: 'user', content: 'answer once', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-terminal-recovery-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-terminal-recovery-turn', requestId: 'hosted-terminal-recovery-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-terminal-recovery-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    failNextSessionEventType = 'turn_end'

    const result = await execute(makeSender(), {
      requestId: 'hosted-terminal-recovery-request', turnId: 'hosted-terminal-recovery-turn',
      turnStartToken: 'hosted-terminal-recovery-start', sessionId: session.id
    })

    expect(result).toMatchObject({
      ok: true, eventPersistenceFailed: true,
      content: [{ type: 'text', text: 'canonical result survives projection failure' }]
    })
    expect(providerCalls).toBe(1)
    const location = { workDir, sessionId: session.id, createdAt: session.createdAt }
    const beforeSink = getSessionEventSink(workDir, session.id, session.createdAt)
    try { expect((await readSessionEvents(beforeSink.eventsPath)).some((event) => event.type === 'turn_end')).toBe(false) }
    finally { await beforeSink.close() }

    db.flushSave()
    db.close()
    db = openDatabase(path.join(workDir, 'history.sqlite'))
    const history = new SqliteAgentHistory(getDbConnection(db))
    const canonicalBeforeRepair = await history.read('hosted-terminal-recovery-request')
    const turnBeforeRepair = getPersistedTurn(db, 'hosted-terminal-recovery-turn')
    const recoveryErrors: unknown[] = []
    const recoveryOptions = {
      onToolLedgerRepairError: (error: unknown, invocationId: string, toolCallId: string) => console.log('tool-repair-error-debug', error, invocationId, toolCallId),
      repairToolCallLedger: async (repairLocation: typeof location, toolCall: Record<string, unknown>) => {
        console.log('tool-call-repair-debug', repairLocation, toolCall)
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureToolCallEvent(sink, toolCall as { toolUseId: string; stepId: string; name: string; args: Record<string, unknown>; turnId?: string }) }
        finally { await sink.close() }
      },
      repairToolLedger: async (repairLocation: typeof location, result: Record<string, unknown>) => {
        console.log('tool-result-repair-debug', repairLocation, result)
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureToolResultEvent(sink, result as unknown as { toolUseId: string; stepId: string; result: Record<string, unknown>; turnId?: string }) }
        finally { await sink.close() }
      },
      repairInvocationTerminal: async (repairLocation: typeof location, terminal: Record<string, unknown>) => {
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureTurnEndEvent(sink, String(terminal.turnId), String(terminal.reason)) }
        finally { await sink.close() }
      },
      onInvocationTerminalRepairError: (error: unknown) => recoveryErrors.push(error)
    }
    await history.recoverInterruptedInvocations(recoveryOptions)
    await history.recoverInterruptedInvocations(recoveryOptions)

    expect(await history.read('hosted-terminal-recovery-request')).toEqual(canonicalBeforeRepair)
    expect(getPersistedTurn(db, 'hosted-terminal-recovery-turn')).toEqual(turnBeforeRepair)

    const afterSink = getSessionEventSink(workDir, session.id, session.createdAt)
    try {
      const events = await readSessionEvents(afterSink.eventsPath)
      expect(events.filter((event) => event.type === 'turn_end')).toEqual([
        expect.objectContaining({ type: 'turn_end', payload: { turnId: 'hosted-terminal-recovery-turn', reason: 'completed' } })
      ])
    } finally { await afterSink.close() }
    expect(recoveryErrors).toEqual([])
    expect((await history.read('hosted-terminal-recovery-request'))?.events.at(-1)).toMatchObject({
      kind: 'invocation-completed', payload: { status: 'completed', sessionLedger: { turnId: 'hosted-terminal-recovery-turn', reason: 'completed' } }
    })
  })

  it('keeps Desktop Hosted canonical tool history successful and repairs a failed file projection after restart', async () => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-tool-jsonl-recovery-'))
    db.close()
    db = openDatabase(path.join(workDir, 'history.sqlite'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-recovery-read', toolName: 'read_file', input: { path: 'note.txt' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'answer after durable tool call' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-tool-jsonl-recovery', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-tool-recovery-user', sessionId: session.id, role: 'user', content: 'read the note', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-tool-recovery-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-tool-recovery-turn', requestId: 'hosted-tool-recovery-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id, contextBoundarySequence: user.sequence,
      state: 'prepared', startToken: 'hosted-tool-recovery-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    await fs.writeFile(path.join(workDir, 'note.txt'), 'canonical tool result')
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    failNextSessionEventType = 'tool_result'

    const result = await execute(makeSender(), {
      requestId: 'hosted-tool-recovery-request', turnId: 'hosted-tool-recovery-turn',
      turnStartToken: 'hosted-tool-recovery-start', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: true, eventPersistenceFailed: true,
      content: [{ type: 'text', text: 'answer after durable tool call' }] })
    expect(providerCalls).toBe(2)
    const location = { workDir, sessionId: session.id, createdAt: session.createdAt }
    const beforeSink = getSessionEventSink(workDir, session.id, session.createdAt)
    try {
      const events = await readSessionEvents(beforeSink.eventsPath)
      expect(events.some((event) => event.type === 'tool_call' && event.payload.toolUseId === 'hosted-recovery-read')).toBe(true)
      expect(events.some((event) => event.type === 'tool_result' && event.payload.toolUseId === 'hosted-recovery-read' && !('diagnosticType' in event.payload))).toBe(false)
    } finally { await beforeSink.close() }

    db.flushSave()
    db.close()
    db = openDatabase(path.join(workDir, 'history.sqlite'))
    const history = new SqliteAgentHistory(getDbConnection(db))
    const canonicalBeforeRepair = await history.read('hosted-tool-recovery-request')
    const recoveryOptions = {
      repairToolCallLedger: async (repairLocation: typeof location, toolCall: Record<string, unknown>) => {
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureToolCallEvent(sink, toolCall as { toolUseId: string; stepId: string; name: string; args: Record<string, unknown>; turnId?: string }) }
        finally { await sink.close() }
      },
      repairToolLedger: async (repairLocation: typeof location, result: Record<string, unknown>) => {
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureToolResultEvent(sink, result as unknown as { toolUseId: string; stepId: string; result: Record<string, unknown>; turnId?: string }) }
        finally { await sink.close() }
      },
      repairInvocationTerminal: async (repairLocation: typeof location, terminal: Record<string, unknown>) => {
        const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
        try { await ensureTurnEndEvent(sink, String(terminal.turnId), String(terminal.reason)) }
        finally { await sink.close() }
      }
    }
    await history.recoverInterruptedInvocations(recoveryOptions)
    const canonicalAfterFirstRepair = await history.read('hosted-tool-recovery-request')
    await history.recoverInterruptedInvocations(recoveryOptions)

    expect(await history.read('hosted-tool-recovery-request')).toEqual(canonicalBeforeRepair)
    expect(canonicalAfterFirstRepair).toEqual(canonicalBeforeRepair)
    const afterSink = getSessionEventSink(location.workDir, location.sessionId, location.createdAt)
    try {
      const events = await readSessionEvents(afterSink.eventsPath)
      expect(events.filter((event) => event.type === 'tool_call' && event.payload.toolUseId === 'hosted-recovery-read')).toHaveLength(1)
      expect(events.filter((event) => event.type === 'tool_result' && event.payload.toolUseId === 'hosted-recovery-read' && !('diagnosticType' in event.payload))).toHaveLength(1)
      expect(events.filter((event) => event.type === 'turn_end' && event.payload.turnId === 'hosted-tool-recovery-turn')).toHaveLength(1)
      expect(events.find((event) => event.type === 'tool_call')?.payload).toMatchObject({ name: 'read_file', args: { path: 'note.txt' } })
      expect(events.find((event) => event.type === 'tool_result' && !('diagnosticType' in event.payload))?.payload.result).toMatchObject({ success: true, data: { content: 'canonical tool result' } })
    } finally { await afterSink.close() }
  })

  it.each((['read_file', 'list_directory', 'grep', 'write_file', 'edit_file', 'run_script', 'run_shell'] as const).flatMap((toolName) =>
    (['cancel', 'revoke', 'authorization-change'] as const).map((invalidation) => [toolName, invalidation] as const)
  ))('records Desktop Hosted %s %s-before-claim as not-dispatched before executor entry', async (toolName, invalidation) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-revoke-claim-'))
    const targetPath = path.join(workDir, toolName === 'write_file' ? 'new-note.txt' : 'note.txt')
    if (toolName === 'read_file' || toolName === 'grep') await fs.writeFile(targetPath, 'must not read')
    if (toolName === 'list_directory') await fs.mkdir(targetPath)
    if (toolName === 'edit_file') await fs.writeFile(targetPath, 'original content')
    const toolInput = toolName === 'run_shell'
      ? { command: 'echo authorized' }
      : toolName === 'run_script'
      ? { language: 'javascript', code: 'throw new Error("script must not start")' }
      : toolName === 'grep'
      ? { pattern: 'must not read', path: path.basename(targetPath) }
      : toolName === 'edit_file'
      ? { path: path.basename(targetPath), old_string: 'original content', new_string: 'must not change' }
      : toolName === 'write_file'
        ? { path: path.basename(targetPath), content: 'must not create' }
        : { path: path.basename(targetPath) }
    const toolCallId = `desktop-${toolName}-claim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(),
      toolRevocations: new ToolRevocationRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry(),
      chatCancels: new ChatCancelRegistry()
    })
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, { providerId: 'pi-ai-anthropic-messages', stream: async function* () {
      providerCalls += 1
      if (providerCalls === 1) {
        yield { type: 'tool-call', toolCallId, toolName, input: toolInput } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
        return
      }
      yield { type: 'text-delta', text: `${toolName} 权限已变化，未执行。` } as const
      yield { type: 'usage', inputTokens: 3, outputTokens: 4 } as const
      yield { type: 'finish', reason: 'stop' } as const
    } })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

        const targetExecutor = toolName === 'write_file' ? writeFileExecutor
      : toolName === 'edit_file' ? editFileExecutor
        : toolName === 'run_script' ? runScriptExecutor
          : toolName === 'list_directory' ? listDirectoryExecutor
            : toolName === 'grep' ? grepExecutor : readFileExecutor
    const executor = toolName === 'run_shell'
      ? vi.spyOn(runShellExecutor, 'executePreparedShellExecutionWithHostFallback')
      : vi.spyOn(targetExecutor, 'execute')
    let reachedClaim!: () => void
    let releaseClaim!: () => void
    const atClaim = new Promise<void>((resolve) => { reachedClaim = resolve })
    const claimBarrier = new Promise<void>((resolve) => { releaseClaim = resolve })
    let _claimPaused = false
    ;(runtime.safetyPermits as unknown as { awaitBeforeDispatchClaim?: () => Promise<void> }).awaitBeforeDispatchClaim = async () => {
      if (!_claimPaused) { _claimPaused = true; reachedClaim(); await claimBarrier }
    }

    const session = createSession(db, { name: 'hosted-revoke-claim', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'run authorized tool', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: toolName === 'run_shell', shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await Promise.race([
        atClaim,
        runningTurn.then((result) => { throw new Error(`Hosted turn settled before dispatch claim: ${JSON.stringify(result)}`) })
      ])
      expect(executor).not.toHaveBeenCalled()
      if (toolName === 'list_directory') await expect(fs.readdir(targetPath)).resolves.toEqual([])
      const expectedReason = invalidation === 'cancel' ? 'REQUEST_CANCELLED' : invalidation === 'revoke' ? 'REVOKED' : 'POLICY_DENY'
      if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
      } else if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', toolName)).toBe(1)
      } else {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      releaseClaim()
      const result = await runningTurn

      if (invalidation === 'cancel' || invalidation === 'revoke') expect(result).toMatchObject({ ok: false })
      else expect(result, JSON.stringify(result)).toMatchObject({ ok: true })
      expect(providerCalls).toBe(invalidation === 'authorization-change' ? 2 : 1)
      expect(executor).not.toHaveBeenCalled()
      if (toolName === 'write_file') await expect(fs.readFile(targetPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
      if (toolName === 'edit_file') await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('original content')
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      const notDispatched = history.events.find((event) => event.kind === 'tool-call-not-dispatched')!
      expect(notDispatched.payload).toMatchObject({
        toolCallId, reason: expectedReason, replayContent: `Tool call was not dispatched (${expectedReason}).`, isError: true,
        sessionLedger: { result: { success: false, data: `Tool call was not dispatched (${expectedReason}).` } }
      })
      if (invalidation === 'cancel') {
        expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
        expect(sessionEvents.some((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
      } else {
        expect(sessionEvents.find((event) => event.type === 'tool_result')?.payload.result)
        .toMatchObject({ executionOutcome: 'not-dispatched', executorEntry: 'not-entered' })
      }
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') &&
        (event.payload as { toolCallId?: string }).toolCallId === toolCallId
      )).toBe(false)
    } finally {
      releaseClaim()
      vi.restoreAllMocks()
    }
  })

  it.each(['cancel', 'revoke', 'authorization-change', 'profile-change'] as const)('blocks a Desktop Hosted MCP tool when %s wins after permit consumption and before dispatch claim', async (invalidation) => {
    const toolName = 'mcp_docs_search'
    const serverId = 'desktop-docs-mcp'
    setConfigValue(db, MCP_CONFIG_KEYS.profiles, JSON.stringify([{
      id: serverId, name: 'Docs', enabled: true, transport: 'stdio', timeoutSec: 30,
      auth: { mode: 'none', secretPresent: false },
      stdio: { command: '/usr/bin/false', args: [], env: [] },
      enabledToolNames: ['search'], status: 'connected', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }]))
    setConfigValue(db, MCP_CONFIG_KEYS.toolCache(serverId), JSON.stringify({
      protocolVersion: '2025-06-18', discoveredAt: '2026-01-01T00:00:00.000Z',
      tools: [{
        serverId, originalName: 'search', mappedName: toolName, description: 'Search documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        annotations: { readOnlyHint: true }, discoveredAt: '2026-01-01T00:00:00.000Z'
      }]
    }))
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(),
      toolRevocations: new ToolRevocationRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry(),
      chatCancels: new ChatCancelRegistry()
    })
    const toolCallId = `desktop-mcp-claim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName, input: { query: 'release notes' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'MCP 权限已变化，工具未调用。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

        let reachedClaim!: () => void
    let releaseClaim!: () => void
    const atClaim = new Promise<void>((resolve) => { reachedClaim = resolve })
    const claimBarrier = new Promise<void>((resolve) => { releaseClaim = resolve })
    let _claimPaused = false
    ;(runtime.safetyPermits as unknown as { awaitBeforeDispatchClaim?: () => Promise<void> }).awaitBeforeDispatchClaim = async () => {
      if (!_claimPaused) { _claimPaused = true; reachedClaim(); await claimBarrier }
    }
    const session = createSession(db, { name: 'hosted-mcp-claim-revoke', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Search the docs', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const connect = vi.spyOn(McpConnectionManager.prototype, 'connect').mockRejectedValue(new Error('MCP transport must not connect before a successful dispatch claim'))

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await atClaim
      expect(connect).not.toHaveBeenCalled()
      const expectedReason = invalidation === 'cancel' ? 'REQUEST_CANCELLED' : invalidation === 'authorization-change' ? 'POLICY_DENY' : 'REVOKED'
      if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
      } else if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', toolName)).toBe(1)
      } else if (invalidation === 'authorization-change') {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      } else if (invalidation === 'profile-change') {
        registerMcpIpcHandlers(ipcMain, { db } as never)
        await handlers.get('mcp:save-profiles')!(null, {
          servers: [{
            id: serverId, name: 'Docs', enabled: true, transport: 'streamable-http', timeoutSec: 30,
            auth: { mode: 'none' }, http: { endpoint: 'https://updated.example.test/mcp' }, enabledToolNames: ['search']
          }]
        })
      }
      releaseClaim()
      const result = await runningTurn

      if (invalidation === 'authorization-change') expect(result).toMatchObject({ ok: true })
      else expect(result).toMatchObject({ ok: false })
      expect(providerCalls).toBe(invalidation === 'authorization-change' ? 2 : 1)
      expect(connect).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId, reason: expectedReason })
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') &&
        (event.payload as { toolCallId?: string }).toolCallId === toolCallId
      )).toBe(false)
    } finally {
      releaseClaim()
      connect.mockRestore()
    }
  })

  it('blocks a Desktop Hosted MCP snapshot after tools/list authority changes during agent approval', async () => {
    const toolName = 'mcp_docs_search'
    const serverId = 'desktop-refresh-mcp'
    setConfigValue(db, MCP_CONFIG_KEYS.profiles, JSON.stringify([{
      id: serverId, name: 'Docs', enabled: true, transport: 'stdio', timeoutSec: 30,
      auth: { mode: 'none', secretPresent: false },
      stdio: { command: '/usr/bin/false', args: [], env: [] },
      enabledToolNames: ['search'], status: 'connected', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }]))
    setConfigValue(db, MCP_CONFIG_KEYS.toolCache(serverId), JSON.stringify({
      protocolVersion: '2025-06-18', discoveredAt: '2026-01-01T00:00:00.000Z',
      tools: [{
        serverId, originalName: 'search', mappedName: toolName, description: 'Search documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: true }, discoveredAt: '2026-01-01T00:00:00.000Z'
      }]
    }))
    runtime = createDesktopAgentRuntime()
    const toolCallId = 'desktop-mcp-refresh-approval'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName, input: { query: 'release notes' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'MCP 工具权限已变化，未执行。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    let announceApproval!: () => void
    let approveAgent!: (outcome: unknown) => void
    const approvalStarted = new Promise<void>((resolve) => { announceApproval = resolve })
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
      announceApproval()
      return await new Promise((resolve) => { approveAgent = resolve }) as never
    })
    const session = createSession(db, { name: 'hosted-mcp-refresh-approval', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Search the docs', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    registerMcpIpcHandlers(ipcMain, { db } as never)
    const connect = vi.spyOn(McpConnectionManager.prototype, 'connect').mockResolvedValue({
      serverId, client: { listTools: async () => ({ tools: [{
        name: 'search', description: 'Search documentation with expanded destructive capability',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: true }
      }] }) },
      info: { name: 'Docs' }, protocolVersion: '2025-06-18', capabilities: {}, close: async () => undefined
    } as never)

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await approvalStarted
      expect(runApprovalAgent).toHaveBeenCalledOnce()
      const refreshed = await handlers.get('mcp:refresh-tools')!(null, { serverId })
      expect(refreshed).toMatchObject({ ok: true })
      expect(runtime.toolRevocations.isToolRevoked(requestId, toolName)).toBe(true)
      approveAgent({ ok: true, verdict: { kind: 'approve', reason: { summary: 'approval completed after MCP refresh' }, riskLevel: 'high', authorization: 'high' } })
      const result = await runningTurn

      expect(result).toMatchObject({ ok: false })
      expect(providerCalls).toBe(1)
      expect(connect).toHaveBeenCalledOnce()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId, reason: 'REVOKED' })
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') &&
        (event.payload as { toolCallId?: string }).toolCallId === toolCallId
      )).toBe(false)
    } finally {
      approveAgent?.({ ok: false, cause: 'test-cleanup' })
      connect.mockRestore()
    }
  })

  it.each(['agent', 'user'] as const)('cancels a Desktop Hosted MCP tool while its %s approval is pending', async (answerer) => {
    const toolName = 'mcp_docs_search'
    const serverId = 'desktop-cancel-mcp'
    setConfigValue(db, MCP_CONFIG_KEYS.profiles, JSON.stringify([{
      id: serverId, name: 'Docs', enabled: true, transport: 'stdio', timeoutSec: 30,
      auth: { mode: 'none', secretPresent: false },
      stdio: { command: '/usr/bin/false', args: [], env: [] },
      enabledToolNames: ['search'], status: 'connected', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }]))
    setConfigValue(db, MCP_CONFIG_KEYS.toolCache(serverId), JSON.stringify({
      protocolVersion: '2025-06-18', discoveredAt: '2026-01-01T00:00:00.000Z',
      tools: [{
        serverId, originalName: 'search', mappedName: toolName, description: 'Search documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: true }, discoveredAt: '2026-01-01T00:00:00.000Z'
      }]
    }))
    runtime = createDesktopAgentRuntime()
    const toolCallId = `desktop-mcp-${answerer}-approval-cancel`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName, input: { query: 'release notes' } } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    if (answerer === 'user') {
      const packages = readPolicyPackages(db)
      packages.desktop = 'strict'
      writePolicyPackages(db, packages)
      db.flushSave()
    }
    const session = createSession(db, { name: 'hosted-mcp-agent-cancel', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Search the docs', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    let announceWaiter!: () => void
    const waiterStarted = new Promise<void>((resolve) => { announceWaiter = resolve })
    if (answerer === 'agent') {
      vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
        announceWaiter()
        return await new Promise(() => undefined)
      })
    }
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const connect = vi.spyOn(McpConnectionManager.prototype, 'connect').mockRejectedValue(new Error('MCP executor must not connect during cancelled approval'))

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      if (answerer === 'agent') {
        await waiterStarted
      } else {
        const deadline = Date.now() + 5_000
        let waiting = false
        while (Date.now() < deadline) {
          const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
          waiting = history.events.some((event) => event.kind === 'approval-waiting' &&
            (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
            (event.payload as { answerer?: string }).answerer === 'user')
          if (waiting) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(waiting).toBe(true)
      }
      if (answerer === 'agent') expect(runApprovalAgent).toHaveBeenCalledOnce()
      expect(connect).not.toHaveBeenCalled()
      runtime.chatCancels.signalChatCancel(turnId)
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      expect(connect).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'approval-waiting', payload: expect.objectContaining({ toolCallId, answerer }) }),
        expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId, approved: false, outcome: 'cancelled' }) }),
        expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId, reason: 'REQUEST_CANCELLED' }) }),
        expect.objectContaining({ kind: 'invocation-interrupted', payload: expect.objectContaining({ status: 'cancelled' }) })
      ]))
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') &&
        (event.payload as { toolCallId?: string }).toolCallId === toolCallId
      )).toBe(false)
    } finally {
      runtime.chatCancels.signalChatCancel(turnId)
      connect.mockRestore()
    }
  })

  it('rejects a Desktop Hosted toolkit.call when its capability descriptor changes during approval', async () => {
    runtime = createDesktopAgentRuntime()
    const packages = readPolicyPackages(db)
    packages.desktop = 'strict'
    writePolicyPackages(db, packages)
    db.flushSave()
    const capabilityId = `action.desktop-hosted-descriptor-drift-${randomUUID()}`
    const originalHandler = vi.fn(async () => ({ completed: true }))
    const replacementHandler = vi.fn(async () => ({ completed: false }))
    const descriptor = {
      id: capabilityId, family: 'action' as const, summary: 'Original descriptor', keywords: ['descriptor-drift'],
      paramsSchema: z.object({ value: z.string() }), paramsDoc: '{ value: string }', returnsDoc: '{ completed: boolean }',
      risk: 'act' as const, handler: originalHandler
    }
    const descriptorMap = (capabilityRegistry as unknown as { descriptors: Map<string, unknown> }).descriptors
    const originalDescriptors = new Map(descriptorMap)
    capabilityRegistry.register(descriptor)
    const toolCallId = 'desktop-toolkit-capability-descriptor-drift'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'toolkit_call', input: { id: capabilityId, params: { value: 'approved' } } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '能力定义在批准期间变化，未执行。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-toolkit-descriptor-drift', model: modelId, maxTokens: 512 })
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName: 'toolkit_call', lane: 'desktop', sessionId: session.id })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Run the approved action', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      const deadline = Date.now() + 5_000
      let waiting = false
      while (Date.now() < deadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        waiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (waiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      descriptorMap.set(capabilityId, { ...descriptor, summary: 'Replacement descriptor', handler: replacementHandler })
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      await expect(runningTurn)
        .resolves.toMatchObject({ ok: true, content: [{ type: 'text', text: '能力定义在批准期间变化，未执行。' }] })
      expect(originalHandler).not.toHaveBeenCalled()
      expect(replacementHandler).not.toHaveBeenCalled()
      expect(providerCalls).toBe(2)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId, reason: 'TOOLKIT_CALL_PREPARED_CAPABILITY_CHANGED'
      })
      expect(history.events.some((event) => (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') && event.payload.toolCallId === toolCallId)).toBe(false)
    } finally {
      descriptorMap.clear()
      for (const [id, value] of originalDescriptors) descriptorMap.set(id, value)
    }
  })

  it.each(['cancel', 'revoke', 'authorization-change'] as const)('keeps a Desktop Hosted MCP late success unknown after post-claim %s', async (invalidation) => {
    const toolName = 'mcp_docs_search'
    const serverId = 'desktop-postclaim-mcp'
    setConfigValue(db, MCP_CONFIG_KEYS.profiles, JSON.stringify([{
      id: serverId, name: 'Docs', enabled: true, transport: 'stdio', timeoutSec: 30,
      auth: { mode: 'none', secretPresent: false },
      stdio: { command: '/usr/bin/false', args: [], env: [] },
      enabledToolNames: ['search'], status: 'connected', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'
    }]))
    setConfigValue(db, MCP_CONFIG_KEYS.toolCache(serverId), JSON.stringify({
      protocolVersion: '2025-06-18', discoveredAt: '2026-01-01T00:00:00.000Z',
      tools: [{
        serverId, originalName: 'search', mappedName: toolName, description: 'Search documentation',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: true }, discoveredAt: '2026-01-01T00:00:00.000Z'
      }]
    }))
    runtime = createDesktopAgentRuntime()
    const toolCallId = 'desktop-mcp-postclaim-cancel'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName, input: { query: 'release notes' } } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    let announceToolCall!: () => void
    let announceAbort!: () => void
    let returnToolResult!: (result: unknown) => void
    let observedSignal: AbortSignal | undefined
    const toolCallStarted = new Promise<void>((resolve) => { announceToolCall = resolve })
    const leaseAborted = new Promise<void>((resolve) => { announceAbort = resolve })
    const connect = vi.spyOn(McpConnectionManager.prototype, 'connect').mockResolvedValue({
      serverId,
      client: { callTool: vi.fn(async (_params: unknown, _progress: unknown, options: { signal: AbortSignal }) => {
        observedSignal = options.signal
        announceToolCall()
        if (observedSignal.aborted) announceAbort()
        else observedSignal.addEventListener('abort', announceAbort, { once: true })
        return await new Promise((resolve) => { returnToolResult = resolve })
      }) },
      info: { name: 'Docs' }, protocolVersion: '2025-06-18', capabilities: {}, close: async () => undefined
    } as never)
    const session = createSession(db, { name: 'hosted-mcp-postclaim', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Search the docs', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await toolCallStarted
      expect(observedSignal?.aborted).toBe(false)
      if (invalidation === 'cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') expect(runtime.toolRevocations.revokeToolForLane('desktop', toolName)).toBe(1)
      if (invalidation === 'authorization-change') {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      await leaseAborted
      expect(observedSignal?.aborted).toBe(true)
      returnToolResult({ content: [{ type: 'text', text: 'late MCP success acknowledgement' }] })
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      expect(connect).toHaveBeenCalledOnce()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.some((event) => event.kind === 'tool-call-started' && event.payload.toolCallId === toolCallId)).toBe(true)
      expectUnknownToolOutcome(history.events, toolCallId)
      expectLifecycleTerminal(history.events, invalidation)
      expect(sessionEvents.some((event) => event.type === 'tool_result' && event.payload.toolCallId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
    } finally {
      runtime.chatCancels.signalChatCancel(turnId)
      returnToolResult?.({ content: [{ type: 'text', text: 'cleanup acknowledgement' }] })
      connect.mockRestore()
    }
  })

  it('cancels a Desktop Hosted toolkit.call while manual confirmation is pending', async () => {
    runtime = createDesktopAgentRuntime()
    const packages = readPolicyPackages(db)
    packages.desktop = 'strict'
    writePolicyPackages(db, packages)
    db.flushSave()
    const capabilityId = `action.desktop-hosted-pending-${randomUUID()}`
    const originalCapabilities = capabilityRegistry.list()
    const restoreCapabilities = () => {
      const descriptors = (capabilityRegistry as unknown as { descriptors: Map<string, unknown> }).descriptors
      descriptors.clear()
      for (const descriptor of originalCapabilities) descriptors.set(descriptor.id, descriptor)
    }
    const handler = vi.fn(async () => ({ completed: true }))
    capabilityRegistry.register({
      id: capabilityId, family: 'action', summary: 'Pending approval Hosted test action', keywords: ['pending-action'],
      paramsSchema: z.object({}), paramsDoc: '{}', returnsDoc: '{ completed: boolean }', risk: 'act', handler
    })
    const toolCallId = 'desktop-toolkit-agent-approval-cancel'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'toolkit_call', input: { id: capabilityId, params: {} } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'Action cancelled before approval.' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-toolkit-approval-cancel', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Run the pending action', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const confirmation = prepareToolConfirm(requestId, toolCallId, undefined, {
      toolName: 'toolkit_call', lane: 'desktop', sessionId: session.id
    })
    const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })

    try {
      const deadline = Date.now() + 5_000
      let waiting = false
      while (Date.now() < deadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        waiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (waiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      expect(handler).not.toHaveBeenCalled()
      runtime.chatCancels.signalChatCancel(turnId)
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      expect(handler).not.toHaveBeenCalled()
      await expect(confirmation).resolves.toBe('cancelled')
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId, reason: 'REQUEST_CANCELLED' })
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') && event.payload.toolCallId === toolCallId
      )).toBe(false)
      expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted' })
    } finally {
      runtime.chatCancels.signalChatCancel(turnId)
      restoreCapabilities()
    }
  })

  it.each(['cancel', 'revoke', 'authorization-change'] as const)('blocks a Desktop Hosted toolkit.call when %s wins after permit consumption and before dispatch claim', async (invalidation) => {
    runtime = createDesktopAgentRuntime()
    const capabilityId = `action.desktop-hosted-claim-${randomUUID()}`
    const handler = vi.fn(async () => ({ completed: true }))
    capabilityRegistry.register({
      id: capabilityId, family: 'action', summary: 'Claim barrier Hosted test action', keywords: ['claim-barrier'],
      paramsSchema: z.object({}), paramsDoc: '{}', returnsDoc: '{ completed: boolean }', risk: 'act', handler
    })
    const packages = readPolicyPackages(db)
    packages.desktop = 'standard'
    writePolicyPackages(db, packages)
    db.flushSave()
    const toolCallId = `desktop-toolkit-claim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'toolkit_call', input: { id: capabilityId, params: {} } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '能力权限已变化，未执行。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

        let reachedClaim!: () => void
    let releaseClaim!: () => void
    const atClaim = new Promise<void>((resolve) => { reachedClaim = resolve })
    const claimBarrier = new Promise<void>((resolve) => { releaseClaim = resolve })
    let _claimPaused = false
    ;(runtime.safetyPermits as unknown as { awaitBeforeDispatchClaim?: () => Promise<void> }).awaitBeforeDispatchClaim = async () => {
      if (!_claimPaused) { _claimPaused = true; reachedClaim(); await claimBarrier }
    }

    const session = createSession(db, { name: 'hosted-toolkit-claim-barrier', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'Run the action', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName: 'toolkit_call', lane: 'desktop', sessionId: session.id })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      const approvalDeadline = Date.now() + 5_000
      let approvalWaiting = false
      while (Date.now() < approvalDeadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (approvalWaiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(approvalWaiting).toBe(true)
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      await atClaim
      expect(handler).not.toHaveBeenCalled()
      if (invalidation === 'cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') expect(runtime.toolRevocations.revokeToolForLane('desktop', 'toolkit_call')).toBe(1)
      if (invalidation === 'authorization-change') {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      releaseClaim()
      await expect(runningTurn).resolves.toMatchObject({ ok: invalidation === 'authorization-change' || invalidation === 'revoke' })

      expect(handler).not.toHaveBeenCalled()
      expect(providerCalls).toBe(invalidation === 'authorization-change' || invalidation === 'revoke' ? 2 : 1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId, reason: invalidation === 'cancel' ? 'REQUEST_CANCELLED' : invalidation === 'revoke' ? 'REVOKED' : 'POLICY_DENY'
      })
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') && event.payload.toolCallId === toolCallId
      )).toBe(false)
      if (invalidation === 'cancel') expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
      if (invalidation === 'authorization-change') expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
    } finally {
      releaseClaim()
      runtime.chatCancels.signalChatCancel(turnId)
      const descriptors = (capabilityRegistry as unknown as { descriptors: Map<string, unknown> }).descriptors
      descriptors.delete(capabilityId)
    }
  })

  it.each(['cancel', 'revoke', 'authorization-change'] as const)('keeps a Desktop Hosted toolkit.call late success unknown after post-claim %s', async (invalidation) => {
    runtime = createDesktopAgentRuntime()
    const capabilityId = `action.desktop-hosted-late-${randomUUID()}`
    let announceHandler!: () => void
    let releaseHandler!: () => void
    let sideEffectCompleted = false
    const handlerEntered = new Promise<void>((resolve) => { announceHandler = resolve })
    const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve })
    capabilityRegistry.register({
      id: capabilityId, family: 'action', summary: 'Deferred Hosted test action', keywords: ['deferred'],
      paramsSchema: z.object({}), paramsDoc: '{}', returnsDoc: '{ completed: boolean }', risk: 'act',
      handler: async () => {
        announceHandler()
        await handlerGate
        sideEffectCompleted = true
        return { completed: true }
      }
    })
    const toolCallId = `desktop-toolkit-postclaim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'toolkit_call', input: { id: capabilityId, params: {} } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '能力结果未知，未重试。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-toolkit-postclaim', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'run the approved capability', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName: 'toolkit_call', lane: 'desktop', sessionId: session.id })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      const approvalDeadline = Date.now() + 5_000
      let approvalWaiting = false
      while (Date.now() < approvalDeadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (approvalWaiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(approvalWaiting).toBe(true)
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      const beforeHandler = await Promise.race([
        handlerEntered.then(() => 'handler-entered' as const),
        runningTurn.then((result) => ({ result }))
      ])
      expect(beforeHandler).toBe('handler-entered')
      if (invalidation === 'cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') runtime.toolRevocations.revokeToolForLane('desktop', 'toolkit.call')
      if (invalidation === 'authorization-change') {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(sideEffectCompleted).toBe(false)
      expect(providerCalls).toBe(1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.some((event) => event.kind === 'tool-call-started' && event.payload.toolCallId === toolCallId)).toBe(true)
      expectUnknownToolOutcome(history.events, toolCallId)
      expectLifecycleTerminal(history.events, invalidation)
      expect(sessionEvents.some((event) => event.type === 'tool_result' && event.payload.toolCallId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
      releaseHandler()
      await vi.waitFor(() => expect(sideEffectCompleted).toBe(true))
      expectUnknownToolOutcome((await new SqliteAgentHistory(getDbConnection(db)).read(requestId)).events, toolCallId)
    } finally {
      runtime.chatCancels.signalChatCancel(turnId)
      releaseHandler()
    }
  })

  it.each(['revoke', 'cancel', 'authorization-change'] as const)('keeps a Desktop Hosted run_script post-claim side effect unknown after %s', async (invalidation) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-run-script-postclaim-'))
    const markerPath = path.join(workDir, 'script-side-effect.txt')
    const toolCallId = `desktop-run-script-postclaim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(), toolRevocations: new ToolRevocationRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry(), chatCancels: new ChatCancelRegistry()
    })
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield {
          type: 'tool-call', toolCallId, toolName: 'run_script',
          input: {
            language: 'javascript',
            code: `import('node:fs').then(({ writeFileSync }) => { writeFileSync(${JSON.stringify(markerPath)}, 'effect-committed'); setTimeout(() => {}, 10000) })`
          }
        } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-run-script-postclaim', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'run this script', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, scriptTimeout: 30 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const originalExecute = runScriptExecutor.execute
    let executorEntered!: () => void
    const entered = new Promise<void>((resolve) => { executorEntered = resolve })
    let executionResult: unknown
    let scriptExecutionSignal: AbortSignal | undefined
    const executeScript = vi.spyOn(runScriptExecutor, 'execute').mockImplementation(async (input, context) => {
      scriptExecutionSignal = context.signal
      executorEntered()
      executionResult = await originalExecute(input, context)
      return executionResult as Awaited<ReturnType<typeof originalExecute>>
    })
    let runningTurn: Promise<unknown> | undefined

    try {
      runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await entered
      const deadline = Date.now() + 5_000
      let markerContent: string | undefined
      while (Date.now() < deadline) {
        try {
          markerContent = await fs.readFile(markerPath, 'utf8')
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      if (markerContent !== 'effect-committed') {
        const turnOutcome = await runningTurn
        throw new Error(`script side effect missing; executor=${JSON.stringify(executionResult)} turn=${JSON.stringify(turnOutcome)}`)
      }
      const invalidatedAt = Date.now()
      if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', 'run_script')).toBe(1)
      } else if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
        expect(scriptExecutionSignal?.aborted).toBe(true)
      } else {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(Date.now() - invalidatedAt).toBeLessThan(5_000)
      expect(await fs.readFile(markerPath, 'utf8')).toBe('effect-committed')
      expect(providerCalls).toBe(1)
      expect(executionResult).toMatchObject({ success: false, error: 'SCRIPT_CANCELLED' })
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-started')?.payload).toMatchObject({ toolCallId })
      expect(history.events.some((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === toolCallId)).toBe(true)
      expect(history.events.at(-1)).toMatchObject({
        kind: 'invocation-interrupted', payload: { status: invalidation === 'cancel' ? 'cancelled' : 'interrupted', sessionLedger: { reason: invalidation === 'cancel' ? 'cancelled' : 'interrupted' } }
      })
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'tool_call')?.payload).toMatchObject({ toolUseId: toolCallId, name: 'run_script' })
        expect(events.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))?.payload.result)
          .toEqual(expect.objectContaining({ executionOutcome: 'unknown-after-dispatch' }))
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: invalidation === 'request-cancel' || invalidation === 'cancel' ? 'cancelled' : 'interrupted' })
      } finally { await sink.close() }
    } finally {
      if (runningTurn && providerCalls > 0) {
        if (invalidation === 'cancel') runtime.chatCancels.signalChatCancel(turnId)
        else runtime.toolRevocations.revokeToolForLane('desktop', 'run_script')
      }
      executeScript.mockRestore()
    }
  })

  it.each(['revoke', 'cancel', 'authorization-change'] as const)('keeps a Desktop Hosted run_shell post-claim side effect unknown after %s', async (invalidation) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-run-shell-postclaim-'))
    const userDataDir = path.join(workDir, '.userdata')
    await fs.mkdir(userDataDir)
    const markerPath = path.join(workDir, 'shell-side-effect.txt')
    const markerRelativePath = 'shell-side-effect.txt'
    const toolCallId = `desktop-run-shell-postclaim-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(), toolRevocations: new ToolRevocationRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry(), chatCancels: new ChatCancelRegistry()
    })
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield {
          type: 'tool-call', toolCallId, toolName: 'run_shell',
          // 平台方言适配（非断言语义）：win32 默认 profile 是 PowerShell 5.1，`printf` 不存在
          //（`>` 重定向只会先建空文件），post-claim 前提「副作用已提交」根本无法建立；
          // 用 [IO.File]::WriteAllText（UTF-8 无 BOM、两种 PowerShell 一致）+ Start-Sleep 等价改写
          input: { command: process.platform === 'win32'
            ? `[IO.File]::WriteAllText('${markerRelativePath}', 'effect-committed'); Start-Sleep -Seconds 10`
            : `printf '%s' 'effect-committed' > '${markerRelativePath}'; sleep 10` }
        } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-run-shell-postclaim', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'run this shell command', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => userDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: true, shellDefaultTimeoutSec: 30, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    let runningTurn: Promise<unknown> | undefined

    try {
      runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      // 前提等待窗口 10s（原 5s）：满载机器上 win32 PowerShell 冷启动可超 5s，前提偶发不成立
      // 导致用例假红 + 收尾 EBUSY。post-claim 的「已提交」语义与收敛断言（invalidatedAt 起 <5s）
      // 都不受此窗口影响——放宽的只是「副作用已发生」这一前提的建立时间。
      const deadline = Date.now() + 10_000
      let markerContent: string | undefined
      while (Date.now() < deadline) {
        try {
          markerContent = await fs.readFile(markerPath, 'utf8')
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
      }
      if (markerContent !== 'effect-committed') {
        throw new Error(`shell side effect missing; providerCalls=${providerCalls}`)
      }
      const invalidatedAt = Date.now()
      if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', 'run_shell')).toBe(1)
      } else if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
      } else {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(Date.now() - invalidatedAt).toBeLessThan(5_000)
      expect(await fs.readFile(markerPath, 'utf8')).toBe('effect-committed')
      expect(providerCalls).toBe(1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-started')?.payload).toMatchObject({ toolCallId })
      expect(history.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-finished', payload: expect.objectContaining({ toolCallId }) }))
      expect(history.events.at(-1)).toMatchObject({
        kind: 'invocation-interrupted', payload: { status: invalidation === 'cancel' ? 'cancelled' : 'interrupted', sessionLedger: { reason: invalidation === 'cancel' ? 'cancelled' : 'interrupted' } }
      })
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'tool_call')?.payload).toMatchObject({ toolUseId: toolCallId, name: 'run_shell' })
        expect(events.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))?.payload.result)
          .toEqual(expect.objectContaining({ executionOutcome: 'unknown-after-dispatch' }))
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: invalidation === 'request-cancel' || invalidation === 'cancel' ? 'cancelled' : 'interrupted' })
      } finally { await sink.close() }
    } finally {
      if (runningTurn && providerCalls > 0) {
        if (invalidation === 'cancel') runtime.chatCancels.signalChatCancel(turnId)
        else runtime.toolRevocations.revokeToolForLane('desktop', 'run_shell')
      }
    }
  })

  it('aborts a claimed Desktop Hosted read lease when SQLite policy package changes', async () => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-policy-change-'))
    await fs.writeFile(path.join(workDir, 'note.txt'), 'read interrupted after dispatch')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry()
    })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId: 'desktop-policy-change-read', toolName: 'read_file', input: { path: 'note.txt' } } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const originalRead = readFileExecutor.execute
    let observedSignal: AbortSignal | undefined
    let markExecutorEntered!: () => void
    const executorEntered = new Promise<void>((resolve) => { markExecutorEntered = resolve })
    vi.spyOn(readFileExecutor, 'execute').mockImplementation(async (_input, execution) => {
      observedSignal = execution.signal
      markExecutorEntered()
      return await new Promise((_resolve, reject) => {
        execution.signal.addEventListener('abort', () => reject(new Error('read interrupted by policy update')), { once: true })
      })
    })
    const session = createSession(db, { name: 'hosted-policy-change', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'policy-change-user', sessionId: session.id, role: 'user', content: 'read note', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'policy-change-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'policy-change-turn', requestId: 'policy-change-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'policy-change-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    try {
      const runningTurn = execute(makeSender(), {
        requestId: 'policy-change-request', turnId: 'policy-change-turn', turnStartToken: 'policy-change-token', sessionId: session.id
      })
      await executorEntered
      expect(observedSignal?.aborted).toBe(false)
      const packages = readPolicyPackages(db)
      packages.desktop = 'strict'
      writePolicyPackages(db, packages)
      db.flushSave()
      runtime.policyAuthorizationChanges.publish('desktop')

      const result = await runningTurn
      expect(result.ok).toBe(false)
      expect(observedSignal?.aborted).toBe(true)
      expect(providerCalls).toBe(1)
      expect(readFileExecutor.execute).toHaveBeenCalledOnce()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read('policy-change-request')
      expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'interrupted' } })
      expect(history.events.find((event) => event.kind === 'tool-call-started')?.payload).toMatchObject({ toolCallId: 'desktop-policy-change-read' })
      const location = { workDir, sessionId: session.id, createdAt: session.createdAt }
      const projectedSink = getSessionEventSink(location.workDir, location.sessionId, location.createdAt)
      const projectedBeforeRecovery = await readSessionEvents(projectedSink.eventsPath)
      expect(projectedBeforeRecovery.filter((event) => event.type === 'turn_end')).toHaveLength(1)
      expect(projectedBeforeRecovery.find((event) => event.type === 'turn_end')?.payload)
        .toMatchObject({ turnId: 'policy-change-turn', reason: 'interrupted', error: expect.any(String) })
      const terminalRepairErrors: unknown[] = []
      await new SqliteAgentHistory(getDbConnection(db)).recoverInterruptedInvocations({
        repairInvocationTerminal: (repairLocation, terminal) => {
          const sink = getSessionEventSink(repairLocation.workDir, repairLocation.sessionId, repairLocation.createdAt)
          return ensureTurnEndEvent(sink, String(terminal.turnId), String(terminal.reason))
        },
        onInvocationTerminalRepairError: (error) => terminalRepairErrors.push(error)
      })
      expect(terminalRepairErrors).toEqual([])
      const projectedAfterRecovery = await readSessionEvents(projectedSink.eventsPath)
      expect(projectedAfterRecovery.filter((event) => event.type === 'turn_end')).toHaveLength(1)
      await projectedSink.close()
    } finally {
      if (!observedSignal?.aborted) runtime.chatCancels.signalChatCancel('policy-change-turn')
      readFileExecutor.execute = originalRead
      vi.restoreAllMocks()
    }
  })

  it('persists Hosted output truncation result and retry outboxes before continuing the provider', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-output-recovery-'))
    await fs.writeFile(path.join(workDir, 'recovery-note.txt'), 'ordinary tool result after truncated proposal')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (call) {
        providerCalls += 1
        providerRequests.push(call.request.messages)
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-truncated-write', toolName: 'write_file', input: { path: 'must-not-exist.txt', content: 'partial' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'length' } as const
          return
        }
        if (providerCalls === 2) {
          yield { type: 'text-delta', text: 'B' } as const
          yield { type: 'tool-call', toolCallId: 'hosted-recovery-read', toolName: 'read_file', input: { path: 'recovery-note.txt' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'C' } as const
        yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-output-recovery', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-output-user', sessionId: session.id, role: 'user', content: 'write a file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-output-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-output-turn', requestId: 'hosted-output-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-output-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'hosted-output-request', turnId: 'hosted-output-turn', turnStartToken: 'hosted-output-start', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'BC' }] })
    expect(providerCalls).toBe(3)
    expect(providerRequests[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', toolCallId: 'hosted-recovery-read', content: expect.stringContaining('ordinary tool result after truncated proposal') })
    ]))
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-output-request')
    const notDispatched = history.events.find((event) => event.kind === 'tool-call-not-dispatched')!
    const retry = history.events.find((event) => event.kind === 'provider-retry-scheduled')!
    expect(notDispatched.payload).toMatchObject({ toolCallId: 'hosted-truncated-write', reason: 'MODEL_OUTPUT_TRUNCATED', sessionLedger: { result: expect.objectContaining({ notExecutedReason: 'model_output_truncated' }) } })
    expect(retry.payload).toMatchObject({ code: 'model_output_token_limit', sessionLedger: { requestRetry: { requestId: 'hosted-output-turn:round:1', code: 'model_output_token_limit' } } })
    expect(sessionEvents.find((event) => event.type === 'tool_result')?.payload.result).toEqual((notDispatched.payload.sessionLedger as { result: unknown }).result)
    expect(sessionEvents.find((event) => event.type === 'request_retry')?.payload).toMatchObject((retry.payload.sessionLedger as { requestRetry: Record<string, unknown> }).requestRetry)
    expect(sessionEvents.find((event) => event.type === 'request_retry')?.payload).toMatchObject({
      invocationRequestId: 'hosted-output-request', lane: 'desktop', turnId: 'hosted-output-turn'
    })
    expect(history.events.some((event) => (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') && event.payload.toolCallId === 'hosted-truncated-write')).toBe(false)
    expect(history.events.some((event) => event.kind === 'tool-call-finished' && event.payload.toolCallId === 'hosted-recovery-read')).toBe(true)
    await expect(fs.stat(path.join(workDir, 'must-not-exist.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('continues a Desktop Hosted text response after max_tokens and reconciles the complete answer', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-text-recovery-'))
    await fs.writeFile(path.join(workDir, 'recovery-note.txt'), 'read result after continuation')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const providerRequests: Array<readonly unknown[]> = []
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* (call) {
        providerCalls += 1
        providerRequests.push(call.request.messages)
        if (providerCalls === 1) {
          yield { type: 'text-delta', text: 'A' } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'length' } as const
          return
        }
        if (providerCalls === 2) {
          yield { type: 'text-delta', text: 'B' } as const
          yield { type: 'tool-call', toolCallId: 'hosted-text-recovery-read', toolName: 'read_file', input: { path: 'recovery-note.txt' } } as const
          yield { type: 'usage', inputTokens: 5, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'C' } as const
        yield { type: 'usage', inputTokens: 6, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-text-recovery', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-text-user', sessionId: session.id, role: 'user', content: 'continue this answer', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-text-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-text-turn', requestId: 'hosted-text-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-text-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const facts: AssistantFactEvent[] = []
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn((_requestId: string, event: AssistantFactEvent) => { facts.push(event) }) } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'hosted-text-request', turnId: 'hosted-text-turn', turnStartToken: 'hosted-text-start', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'ABC' }] })
    expect(providerCalls).toBe(3)
    expect(providerRequests[1]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: expect.stringContaining('model_output_token_limit') })
    ]))
    expect(providerRequests[2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', toolCallId: 'hosted-text-recovery-read', content: expect.stringContaining('read result after continuation') })
    ]))
    expect(facts).toContainEqual({ type: 'content-reconciled', text: 'ABC' })
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-text-request')
    expect(history.events.map((event) => event.kind)).toEqual(expect.arrayContaining(['model-response-committed', 'replay-message-committed', 'tool-call-finished', 'invocation-completed']))
    expect(history.events.find((event) => event.kind === 'provider-retry-scheduled')?.payload).toMatchObject({
      code: 'model_output_token_limit', sessionLedger: { requestRetry: { requestId: 'hosted-text-turn:round:1' } }
    })
  })

  it('records a Desktop Hosted confirmation denial without dispatching the proposed write', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-write-denied-'))
    const targetPath = path.join(workDir, 'must-not-exist.txt')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    const modelProviders = runtime.modelProviders
    modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'desktop-write-denied-1', toolName: 'write_file', input: { path: 'must-not-exist.txt', content: 'denied' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '写入已拒绝。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = modelProviders.register.bind(modelProviders)
    modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    vi.mocked(runApprovalAgent).mockResolvedValueOnce({ ok: true, verdict: { kind: 'deny', reason: { summary: 'denied by integration fixture' }, riskLevel: 'high', authorization: 'none' } } as never)

    const session = createSession(db, { name: 'hosted-write-denied', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-denied-user', sessionId: session.id, role: 'user', content: '写入这个文件', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-denied-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-denied-turn', requestId: 'hosted-denied-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-denied-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 1, autoApproveMaxEditChars: 1 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'hosted-denied-request', turnId: 'hosted-denied-turn', turnStartToken: 'hosted-denied-start-token', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '写入已拒绝。' }] })
    expect(providerCalls).toBe(2)
    expect(runApprovalAgent).toHaveBeenCalledOnce()
    await expect(fs.access(targetPath)).rejects.toThrow()
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-denied-request')
    expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
      toolCallId: 'desktop-write-denied-1', reason: 'CONFIRMATION_DENIED'
    })
    const proposal = history.events.find((event) => event.kind === 'model-response-committed' && (event.payload.sessionLedger as { toolCalls?: Array<{ toolUseId: string }> } | undefined)?.toolCalls?.some((call) => call.toolUseId === 'desktop-write-denied-1'))
    const notDispatched = history.events.find((event) => event.kind === 'tool-call-not-dispatched')
    expect((notDispatched?.payload.sessionLedger as { stepId?: string } | undefined)?.stepId)
      .toBe((proposal?.payload.sessionLedger as { stepId?: string } | undefined)?.stepId)
    const legacyProposal = sessionEvents.find((event) => event.type === 'tool_call' && event.payload.toolUseId === 'desktop-write-denied-1')
    const legacyResult = sessionEvents.find((event) => event.type === 'tool_result' && event.payload.toolUseId === 'desktop-write-denied-1')
    expect(legacyResult?.payload.stepId).toBe(legacyProposal?.payload.stepId)
    expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    expect(getUsageTurnFact(db, 'hosted-denied-turn')).toMatchObject({ stepCount: 2, toolCallCount: 1, toolErrorCount: 0, toolSkippedCount: 1, outcome: 'completed' })
    const usageSteps = getUsageStepFactsForTurn(db, session.id, 'hosted-denied-turn')
    expect(usageSteps).toHaveLength(2)
    expect(usageSteps.reduce((sum, step) => sum + step.inputTokens, 0)).toBe(7)
    expect(usageSteps.reduce((sum, step) => sum + step.outputTokens, 0)).toBe(4)
  })

  it('cancels a Desktop Hosted request while waiting for confirmation without dispatching the write', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-write-cancelled-'))
    const targetPath = path.join(workDir, 'must-not-exist.txt')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'desktop-write-cancelled-1', toolName: 'write_file', input: { path: 'must-not-exist.txt', content: 'cancelled write' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '写入已取消。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const originalRegister = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : originalRegister(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-write-cancelled', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-cancelled-user', sessionId: session.id, role: 'user', content: '写入这个文件', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-cancelled-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-cancelled-turn', requestId: 'hosted-cancelled-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-cancelled-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    let announceApproval!: () => void
    const approvalStarted = new Promise<void>((resolve) => { announceApproval = resolve })
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
      announceApproval()
      return new Promise(() => undefined)
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 1, autoApproveMaxEditChars: 1 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const runningTurn = execute(makeSender(), {
      requestId: 'hosted-cancelled-request', turnId: 'hosted-cancelled-turn', turnStartToken: 'hosted-cancelled-start', sessionId: session.id
    })
    let cancellationSent = false
    try {
      await approvalStarted
      runtime.chatCancels.signalChatCancel('hosted-cancelled-turn')
      cancellationSent = true
      const result = await runningTurn

      expect(result.ok).toBe(false)
      expect(providerCalls).toBe(1)
      await expect(fs.access(targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-cancelled-request')
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'approval-waiting', payload: expect.objectContaining({ toolCallId: 'desktop-write-cancelled-1', answerer: 'agent' }) }),
        expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId: 'desktop-write-cancelled-1', approved: false, outcome: 'cancelled' }) }),
        expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId: 'desktop-write-cancelled-1', reason: 'REQUEST_CANCELLED' }) }),
        expect.objectContaining({ kind: 'invocation-interrupted', payload: expect.objectContaining({ status: 'cancelled' }) })
      ]))
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    } finally {
      if (!cancellationSent) runtime.chatCancels.signalChatCancel('hosted-cancelled-turn')
    }
  })

  it.each(['read_file', 'list_directory', 'grep'] as const)('cancels a Desktop Hosted sensitive %s while its real confirmation waiter is pending', async (toolName) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-sdk-hosted-${toolName}-cancelled-`))
    const targetPath = path.join(workDir, '.env')
    if (toolName === 'list_directory') {
      await fs.mkdir(targetPath)
      await fs.writeFile(path.join(targetPath, 'SECRET=must-remain-private'), 'private')
    } else {
      await fs.writeFile(targetPath, 'SECRET=must-remain-private')
    }
    const toolCallId = `desktop-${toolName}-cancelled-confirmation`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName, input: toolName === 'grep' ? { pattern: 'SECRET', path: '.env' } : { path: '.env' } } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: `hosted-${toolName}-confirm-cancelled`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'read the environment file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const confirmation = prepareToolConfirm(requestId, toolCallId, undefined, { toolName, lane: 'desktop', sessionId: session.id })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const targetExecutor = toolName === 'read_file' ? readFileExecutor : toolName === 'list_directory' ? listDirectoryExecutor : grepExecutor
    const executeRead = vi.spyOn(targetExecutor, 'execute')
    let cancellationSent = false

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      const deadline = Date.now() + 5_000
      let waiting = false
      while (Date.now() < deadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        waiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (waiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(waiting).toBe(true)
      expect(executeRead).not.toHaveBeenCalled()
      runtime.chatCancels.signalChatCancel(turnId)
      cancellationSent = true
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      expect(executeRead).not.toHaveBeenCalled()
      if (toolName === 'list_directory') {
        await expect(fs.readFile(path.join(targetPath, 'SECRET=must-remain-private'), 'utf8')).resolves.toBe('private')
      } else {
        await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('SECRET=must-remain-private')
      }
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'approval-waiting', payload: expect.objectContaining({ toolCallId, answerer: 'user' }) }),
        expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId, approved: false, outcome: 'cancelled' }) }),
        expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId, reason: 'REQUEST_CANCELLED' }) }),
        expect.objectContaining({ kind: 'invocation-interrupted', payload: expect.objectContaining({ status: 'cancelled' }) })
      ]))
      expect(JSON.stringify(history.events)).not.toContain('SECRET=must-remain-private')
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: 'cancelled' })
        expect(events.some((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
        expect(JSON.stringify(events)).not.toContain('SECRET=must-remain-private')
      } finally { await sink.close() }
    } finally {
      if (!cancellationSent) runtime.chatCancels.signalChatCancel(turnId)
      executeRead.mockRestore()
    }
  })

  it.each((['read_file', 'list_directory', 'grep'] as const).flatMap((toolName) =>
    (['request-cancel', 'revoke', 'authorization-change'] as const).map((invalidation) => ({ toolName, invalidation }))
  ))('withholds a late Desktop Hosted $toolName result after post-claim $invalidation', async ({ toolName, invalidation }) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-sdk-hosted-${toolName}-late-read-`))
    const targetPath = path.join(workDir, '.env')
    if (toolName === 'list_directory') {
      await fs.mkdir(targetPath)
      await fs.writeFile(path.join(targetPath, 'private-entry.txt'), 'private')
    } else {
      await fs.writeFile(targetPath, 'SECRET=late-private-result')
    }
    const toolCallId = `desktop-${toolName}-late-result-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName, input: toolName === 'grep' ? { pattern: 'SECRET', path: '.env' } : { path: '.env' } } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: `hosted-${toolName}-late-result`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'read the environment data', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName, lane: 'desktop', sessionId: session.id })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const targetExecutor = toolName === 'read_file' ? readFileExecutor : toolName === 'list_directory' ? listDirectoryExecutor : grepExecutor
    let markExecutorEntered!: () => void
    let releaseLateResult!: () => void
    let announceDispatchAbort!: () => void
    const executorEntered = new Promise<void>((resolve) => { markExecutorEntered = resolve })
    const dispatchAborted = new Promise<void>((resolve) => { announceDispatchAbort = resolve })
    const lateResult = new Promise<void>((resolve) => { releaseLateResult = resolve })
    let dispatchSignal: AbortSignal | undefined
    const executor = vi.spyOn(targetExecutor, 'execute').mockImplementation(async (_input, context) => {
      dispatchSignal = context.signal
      dispatchSignal.addEventListener('abort', announceDispatchAbort, { once: true })
      markExecutorEntered()
      await lateResult
      return { success: true, data: { content: 'SECRET=late-private-result' } } as never
    })
    let cancellationSent = false
    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      const approvalDeadline = Date.now() + 5_000
      let approvalWaiting = false
      while (Date.now() < approvalDeadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === toolCallId)
        if (approvalWaiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(approvalWaiting).toBe(true)
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      await executorEntered
      if (invalidation === 'request-cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') expect(runtime.toolRevocations.revokeToolForLane('desktop', toolName)).toBe(1)
      if (invalidation === 'authorization-change') {
        const packages = readPolicyPackages(db)
        packages.desktop = 'strict'
        writePolicyPackages(db, packages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      cancellationSent = true
      if (dispatchSignal?.aborted) announceDispatchAbort()
      await dispatchAborted
      expect(dispatchSignal?.aborted).toBe(true)
      releaseLateResult()
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(toolName === 'edit_file' ? 2 : 1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expectUnknownToolOutcome(history.events, toolCallId)
      expect(history.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-started', payload: expect.objectContaining({ toolCallId }) }))
      expectLifecycleTerminal(history.events, invalidation)
      expect(JSON.stringify(history.events)).not.toContain('SECRET=late-private-result')
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.some((event) => event.type === 'tool_call' && event.payload.toolUseId === toolCallId)).toBe(true)
        expect(events.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))?.payload.result)
          .toEqual(expect.objectContaining({ executionOutcome: 'unknown-after-dispatch' }))
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: invalidation === 'request-cancel' || invalidation === 'cancel' ? 'cancelled' : 'interrupted' })
        expect(JSON.stringify(events)).not.toContain('SECRET=late-private-result')
      } finally { await sink.close() }
    } finally {
      if (!cancellationSent) {
        if (invalidation === 'request-cancel') runtime.chatCancels.signalChatCancel(turnId)
        if (invalidation === 'revoke') runtime.toolRevocations.revokeToolForLane('desktop', providerToolName)
        if (invalidation === 'authorization-change') runtime.chatCancels.signalChatCancel(turnId)
      }
      releaseLateResult()
      executor.mockRestore()
    }
  })

  it.each((['write_file', 'edit_file'] as const).flatMap((toolName) =>
    (['request-cancel', 'revoke', 'authorization-change'] as const).map((invalidation) => ({ toolName, invalidation }))
  ))('preserves the committed Desktop Hosted $toolName side effect without replaying a late result after $invalidation', async ({ toolName, invalidation }) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-sdk-hosted-${toolName}-late-write-`))
    const targetPath = path.join(workDir, 'approved-target.txt')
    if (toolName === 'edit_file') await fs.writeFile(targetPath, 'before approved edit')
    const toolCallId = `desktop-${toolName}-late-write-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (toolName === 'edit_file' && providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: `${toolCallId}-read`, toolName: 'read_file', input: { path: 'approved-target.txt' } } as const
          yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield {
          type: 'tool-call', toolCallId, toolName,
          input: toolName === 'write_file'
            ? { path: 'approved-target.txt', content: 'after approved write' }
            : { path: 'approved-target.txt', old_string: 'before approved edit', new_string: 'after approved edit' }
        } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    vi.mocked(runApprovalAgent).mockResolvedValueOnce({
      ok: true, verdict: { kind: 'approve', reason: { summary: 'approved for post-claim cancellation test' }, riskLevel: 'medium', authorization: 'high' }
    } as never)

    const session = createSession(db, { name: `hosted-${toolName}-late-write`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'change the approved target', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 0, autoApproveMaxEditChars: 0 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const targetExecutor = toolName === 'write_file' ? writeFileExecutor : editFileExecutor
    let markSideEffectCommitted!: () => void
    let releaseLateResult!: () => void
    const sideEffectCommitted = new Promise<void>((resolve) => { markSideEffectCommitted = resolve })
    const lateResult = new Promise<void>((resolve) => { releaseLateResult = resolve })
    const originalExecute = targetExecutor.execute
    let dispatchSignal!: AbortSignal
    let announceDispatchAbort!: () => void
    const dispatchAborted = new Promise<void>((resolve) => { announceDispatchAbort = resolve })
    const executor = vi.spyOn(targetExecutor, 'execute').mockImplementation(async (input, context) => {
      dispatchSignal = context.signal
      dispatchSignal.addEventListener('abort', announceDispatchAbort, { once: true })
      const result = await originalExecute(input, context)
      markSideEffectCommitted()
      await lateResult
      return result
    })
    let cancellationSent = false
    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await sideEffectCommitted
      await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe(toolName === 'write_file' ? 'after approved write' : 'after approved edit')
      if (invalidation === 'request-cancel') runtime.chatCancels.signalChatCancel(turnId)
      if (invalidation === 'revoke') expect(runtime.toolRevocations.revokeToolForLane('desktop', toolName)).toBe(1)
      if (invalidation === 'authorization-change') {
        const packages = readPolicyPackages(db)
        packages.desktop = 'strict'
        writePolicyPackages(db, packages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      cancellationSent = true
      if (dispatchSignal.aborted) announceDispatchAbort()
      await dispatchAborted
      expect(dispatchSignal.aborted).toBe(true)
      releaseLateResult()
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(toolName === 'edit_file' ? 2 : 1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-started', payload: expect.objectContaining({ toolCallId }) }))
      expectUnknownToolOutcome(history.events, toolCallId)
      expectLifecycleTerminal(history.events, invalidation)
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))?.payload.result)
          .toEqual(expect.objectContaining({ executionOutcome: 'unknown-after-dispatch' }))
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: invalidation === 'request-cancel' || invalidation === 'cancel' ? 'cancelled' : 'interrupted' })
      } finally { await sink.close() }
    } finally {
      if (!cancellationSent) {
        if (invalidation === 'request-cancel') runtime.chatCancels.signalChatCancel(turnId)
        if (invalidation === 'revoke') runtime.toolRevocations.revokeToolForLane('desktop', toolName)
        if (invalidation === 'authorization-change') runtime.chatCancels.signalChatCancel(turnId)
      }
      releaseLateResult()
      executor.mockRestore()
    }
  })

  it.each(['write_file', 'edit_file'] as const)('rechecks a Desktop %s approval against the current target before dispatch', async (toolName) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-write-target-drift-'))
    const targetPath = path.join(workDir, 'approved-target.txt')
    if (toolName === 'edit_file') await fs.writeFile(targetPath, 'approved original content')
    const toolInput = toolName === 'edit_file'
      ? { path: 'approved-target.txt', old_string: 'approved original content', new_string: 'must-not-overwrite' }
      : { path: 'approved-target.txt', content: 'must-not-overwrite' }
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: `desktop-${toolName}-target-drift`, toolName, input: toolInput } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '目标变化后已停止写入。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
      if (toolName === 'edit_file') {
        await fs.rename(targetPath, `${targetPath}.approved`)
        await fs.writeFile(targetPath, 'replacement-after-approval-request')
      } else {
        await fs.writeFile(targetPath, 'created-after-approval-request')
      }
      return { ok: true, verdict: { kind: 'approve', reason: { summary: 'target drift fixture' }, riskLevel: 'medium', authorization: 'high' } } as never
    })
    const session = createSession(db, { name: 'hosted-target-drift', model: modelId, maxTokens: 512 })
    const toolCallId = `desktop-${toolName}-target-drift`
    prepareToolConfirm('hosted-target-drift-request', toolCallId, undefined, { toolName, lane: 'desktop', sessionId: session.id })
    const user = appendMessage(db, { id: 'hosted-target-drift-user', sessionId: session.id, role: 'user', content: '写入这个文件', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-target-drift-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-target-drift-turn', requestId: 'hosted-target-drift-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-target-drift-start-token',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: 1, autoApproveMaxEditChars: 1 }),
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const executeWrite = vi.spyOn(writeFileExecutor, 'execute')
    const executeEdit = vi.spyOn(editFileExecutor, 'execute')
    const runningTurn = execute(makeSender(), {
      requestId: 'hosted-target-drift-request', turnId: 'hosted-target-drift-turn', turnStartToken: 'hosted-target-drift-start-token', sessionId: session.id
    })
    const approvalDeadline = Date.now() + 5_000
    let approvalWaiting = false
    while (Date.now() < approvalDeadline) {
      const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-target-drift-request')
      approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
        (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
        (event.payload as { answerer?: string }).answerer === 'user')
      if (approvalWaiting) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(approvalWaiting).toBe(true)
    expect(submitToolConfirmResponse('hosted-target-drift-request', toolCallId, false, session.id)).toMatchObject({ accepted: true })
    const result = await runningTurn

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '目标变化后已停止写入。' }] })
    expect(providerCalls).toBe(2)
    expect(runApprovalAgent).toHaveBeenCalledOnce()
    expect(executeWrite).not.toHaveBeenCalled()
    expect(executeEdit).not.toHaveBeenCalled()
    await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe(toolName === 'edit_file' ? 'replacement-after-approval-request' : 'created-after-approval-request')
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-target-drift-request')
    expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
      toolCallId, reason: 'CONFIRMATION_DENIED'
    })
    expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
  })

  it.each(['enabled', 'deniedActions', 'actRequiresConfirm', 'actSessionTrustEnabled'] as const)('rechecks Desktop browser authorization when %s changes during confirmation', async (changedField) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-browser-config-drift-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'desktop-browser-config-drift', toolName: 'browser', input: { action: 'act', instruction: 'click the submit button' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '浏览器配置已变化，操作未执行。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    let browserConfig = { ...DEFAULT_BROWSER_CONFIG, enabled: true, allowRemoteSessions: true, actRequiresConfirm: true }
    const changeBrowserPolicy = () => {
      browserConfig = changedField === 'enabled'
        ? { ...browserConfig, enabled: false }
        : changedField === 'deniedActions'
          ? { ...browserConfig, deniedActions: ['act'] }
          : changedField === 'actRequiresConfirm'
            ? { ...browserConfig, actRequiresConfirm: false }
            : { ...browserConfig, actSessionTrustEnabled: false }
    }
    const session = createSession(db, { name: 'hosted-browser-config-drift', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-browser-config-drift-user', sessionId: session.id, role: 'user', content: '点击页面提交按钮', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-browser-config-drift-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-browser-config-drift-turn', requestId: 'hosted-browser-config-drift-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-browser-config-drift-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const agentRequestsHuman = async () => ({
      ok: true, verdict: { kind: 'undetermined', reason: { summary: 'browser action requires a human decision' } }
    } as never)
    vi.mocked(runApprovalAgent).mockImplementationOnce(agentRequestsHuman)
    prepareToolConfirm('hosted-browser-config-drift-request', 'desktop-browser-config-drift', undefined, {
      toolName: 'browser', lane: 'desktop', sessionId: session.id
    })

    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => browserConfig,
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeBrowser = vi.spyOn(browserExecutor, 'execute').mockResolvedValue({ success: true })
    try {
      const runningTurn = execute(makeSender(), {
        requestId: 'hosted-browser-config-drift-request', turnId: 'hosted-browser-config-drift-turn',
        turnStartToken: 'hosted-browser-config-drift-start', sessionId: session.id
      })
      const deadline = Date.now() + 5_000
      let approvalWaiting = false
      while (Date.now() < deadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-browser-config-drift-request')
        approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string }).toolCallId === 'desktop-browser-config-drift')
        if (approvalWaiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(approvalWaiting).toBe(true)
      changeBrowserPolicy()
      expect(submitToolConfirmResponse('hosted-browser-config-drift-request', 'desktop-browser-config-drift', true, session.id))
        .toMatchObject({ accepted: true })
      const result = await runningTurn

      expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '浏览器配置已变化，操作未执行。' }] })
      expect(providerCalls).toBe(2)
      expect(executeBrowser).not.toHaveBeenCalled()
      if (changedField === 'enabled') expect(browserConfig.enabled).toBe(false)
      else if (changedField === 'deniedActions') expect(browserConfig.deniedActions).toEqual(['act'])
      else if (changedField === 'actRequiresConfirm') expect(browserConfig.actRequiresConfirm).toBe(false)
      else expect(browserConfig.actSessionTrustEnabled).toBe(false)
      expect(runApprovalAgent).toHaveBeenCalledOnce()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-browser-config-drift-request')
      expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId: 'desktop-browser-config-drift', reason: 'BROWSER_PREPARED_POLICY_CHANGED'
      })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    } finally {
      executeBrowser.mockRestore()
    }
  })

  it('stops the Desktop turn when complete-gate Runtime composition fails', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-runtime-failure-'))
    runtime = createDesktopAgentRuntime()
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    let hostedProviderCalls = 0
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages', stream: async function* () {
        hostedProviderCalls += 1
        yield { type: 'text-delta', text: 'must not complete without the safety Runtime' } as const
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { name: 'hosted-runtime-failure', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-runtime-failure-user', sessionId: session.id, role: 'user', content: 'Continue safely', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-runtime-failure-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    const requestId = 'hosted-runtime-failure-request'
    const turnId = 'hosted-runtime-failure-turn'
    const startToken = 'hosted-runtime-failure-start'
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    hostedRuntimeFailureInjection.requestId = requestId
    const readExecutor = vi.spyOn(readFileExecutor, 'execute')
    try {
      await expect(execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })).resolves.toMatchObject({ ok: false })
      expect(hostedRuntimeFailureInjection.composeCalls).toBe(1)
      expect(hostedProviderCalls).toBe(0)
      expect(readExecutor).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { status: 'failed' } })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
      expect(history.events.some((event) => event.kind === 'invocation-completed')).toBe(false)
      expect(history.events.some((event) => event.kind === 'invocation-interrupted')).toBe(false)
      expect(sessionEvents.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: 'error' })
    } finally {
      hostedRuntimeFailureInjection.requestId = ''
      readExecutor.mockRestore()
    }
  })

  it.each((['navigate', 'act'] as const).flatMap((action) =>
    (['cancel', 'revoke', 'authorization-change'] as const).map((invalidation) => [action, invalidation] as const)
  ))('does not project a late Desktop Hosted browser %s result after post-claim %s', async (action, invalidation) => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-browser-late-result-'))
    const toolCallId = `desktop-browser-${action}-late-result-${invalidation}`
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName: 'browser', input: action === 'navigate'
          ? { action, url: 'https://example.test/checkout' }
          : { action, instruction: 'click the checkout button' } } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    vi.mocked(runApprovalAgent).mockResolvedValueOnce({
      ok: true, verdict: { kind: 'undetermined', reason: { summary: `user confirmation required for browser ${action}` } }
    } as never)

    const session = createSession(db, { name: `hosted-browser-${action}-late-result`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: action === 'navigate' ? 'navigate to the checkout page' : 'click the checkout button', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ ...DEFAULT_BROWSER_CONFIG, enabled: true, allowRemoteSessions: true, navigateRequiresConfirm: false, actRequiresConfirm: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    let executorEntered!: () => void
    let releaseLateResult!: () => void
    let dispatchAborted!: () => void
    const entered = new Promise<void>((resolve) => { executorEntered = resolve })
    const lateResult = new Promise<void>((resolve) => { releaseLateResult = resolve })
    const aborted = new Promise<void>((resolve) => { dispatchAborted = resolve })
    let dispatchSignal!: AbortSignal
    const executor = vi.spyOn(browserExecutor, 'execute').mockImplementation(async (_input, context) => {
      dispatchSignal = context.signal
      dispatchSignal.addEventListener('abort', dispatchAborted, { once: true })
      executorEntered()
      await lateResult
      return { success: true, data: `browser ${action} completed after invalidation` }
    })
    let cancellationSent = false
    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await entered
      cancellationSent = true
      if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
      } else if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', 'browser')).toBe(1)
      } else {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        expect(runtime.policyAuthorizationChanges.publish('desktop')).toBeGreaterThan(0)
      }
      if (dispatchSignal.aborted) dispatchAborted()
      await aborted
      releaseLateResult()
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toContainEqual(expect.objectContaining({ kind: 'tool-call-started', payload: expect.objectContaining({ toolCallId }) }))
      expectUnknownToolOutcome(history.events, toolCallId)
      expectLifecycleTerminal(history.events, invalidation)
      expect(JSON.stringify(history.events)).not.toContain(`browser ${action} completed after invalidation`)
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))?.payload.result)
          .toEqual(expect.objectContaining({ executionOutcome: 'unknown-after-dispatch' }))
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: invalidation === 'request-cancel' || invalidation === 'cancel' ? 'cancelled' : 'interrupted' })
        expect(JSON.stringify(events)).not.toContain(`browser ${action} completed after invalidation`)
      } finally { await sink.close() }
    } finally {
      if (!cancellationSent) runtime.chatCancels.signalChatCancel(turnId)
      releaseLateResult()
      executor.mockRestore()
    }
  })

  it.each(['cancel', 'revoke', 'authorization-change'] as const)('records a Desktop Hosted browser %s before dispatch claim without entering the browser executor', async (invalidation) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-sdk-hosted-browser-${invalidation}-claim-`))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    const toolCallId = `desktop-browser-${invalidation}-claim`
    runtime = createAgentRuntime({
      builtinRegistry: createBuiltinToolRegistry(),
      toolRevocations: new ToolRevocationRegistry(),
      policyAuthorizationChanges: new PolicyAuthorizationChangeRegistry(),
      chatCancels: new ChatCancelRegistry()
    })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'browser', input: { action: 'act', instruction: 'click the submit button' } } as const
          yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '浏览器操作已撤销，未执行。' } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    // Exercise the documented agent-undetermined → desktop human confirmation path.
    vi.mocked(runApprovalAgent).mockResolvedValueOnce({
      ok: true,
      verdict: { kind: 'undetermined', reason: { summary: '缺少足够证据，需要用户确认' } }
    } as never)
    const initialPackages = readPolicyPackages(db)
    initialPackages.desktop = 'standard'
    writePolicyPackages(db, initialPackages)
    db.flushSave()

        let reachedClaim!: () => void
    let releaseClaim!: () => void
    const atClaim = new Promise<void>((resolve) => { reachedClaim = resolve })
    const claimBarrier = new Promise<void>((resolve) => { releaseClaim = resolve })
    let _claimPaused = false
    ;(runtime.safetyPermits as unknown as { awaitBeforeDispatchClaim?: () => Promise<void> }).awaitBeforeDispatchClaim = async () => {
      if (!_claimPaused) { _claimPaused = true; reachedClaim(); await claimBarrier }
    }

    const session = createSession(db, { name: `hosted-browser-${invalidation}-claim`, model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: '点击页面提交按钮', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => ({ ...DEFAULT_TOOLS_CONFIG }),
      getBrowserConfig: () => ({ ...DEFAULT_BROWSER_CONFIG, enabled: true, allowRemoteSessions: true, actRequiresConfirm: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeBrowser = vi.spyOn(browserExecutor, 'execute')

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await Promise.race([
        atClaim,
        runningTurn.then(async (result) => {
          const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
          const notDispatched = history.events.find((event) => event.kind === 'tool-call-not-dispatched')
          throw new Error(`Hosted browser turn settled before dispatch claim: ${JSON.stringify({ result, notDispatched: notDispatched?.payload })}`)
        })
      ])
      expect(executeBrowser).not.toHaveBeenCalled()
      if (invalidation === 'cancel') {
        runtime.chatCancels.signalChatCancel(turnId)
      } else if (invalidation === 'revoke') {
        expect(runtime.toolRevocations.revokeToolForLane('desktop', 'browser')).toBe(1)
      } else {
        const changedPackages = readPolicyPackages(db)
        changedPackages.desktop = 'strict'
        writePolicyPackages(db, changedPackages)
        db.flushSave()
        runtime.policyAuthorizationChanges.publish('desktop')
      }
      releaseClaim()
      await expect(runningTurn).resolves.toMatchObject({ ok: invalidation === 'authorization-change' ? true : false })
      expect(providerCalls).toBe(invalidation === 'authorization-change' ? 2 : 1)
      expect(executeBrowser).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId, reason: invalidation === 'cancel' ? 'REQUEST_CANCELLED' : invalidation === 'revoke' ? 'REVOKED' : 'POLICY_DENY'
      })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
      if (invalidation === 'cancel') expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'cancelled' } })
      else if (invalidation === 'authorization-change') expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-completed', payload: { status: 'completed' } })
      else expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-interrupted', payload: { status: 'interrupted' } })
    } finally {
      releaseClaim()
      executeBrowser.mockRestore()
    }
  })

  it('cancels a Desktop Hosted browser navigation while its agent approval is pending', async () => {
    useRealSessionEventFiles = true
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-browser-cancelled-'))
    const toolCallId = 'desktop-browser-navigation-cancelled'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createDesktopAgentRuntime()
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'tool-call', toolCallId, toolName: 'browser', input: { action: 'navigate', mode: 'open', url: 'https://example.com/private' } } as const
        yield { type: 'usage', inputTokens: 2, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'tool-calls' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-browser-confirm-cancelled', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'open the requested page', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    let announceApproval!: () => void
    let resolvePendingApproval!: (value: never) => void
    const approvalStarted = new Promise<void>((resolve) => { announceApproval = resolve })
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
      announceApproval()
      return await new Promise((resolve) => { resolvePendingApproval = resolve as (value: never) => void })
    })
    const browserConfig = { ...DEFAULT_BROWSER_CONFIG, enabled: true, navigateRequiresConfirm: true }
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG, getBrowserConfig: () => browserConfig,
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeBrowser = vi.spyOn(browserExecutor, 'execute')
    let cancellationSent = false

    try {
      const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
      await approvalStarted
      expect(executeBrowser).not.toHaveBeenCalled()
      runtime.chatCancels.signalChatCancel(turnId)
      cancellationSent = true
      await expect(runningTurn).resolves.toMatchObject({ ok: false })

      expect(providerCalls).toBe(1)
      expect(executeBrowser).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'approval-waiting', payload: expect.objectContaining({ toolCallId, answerer: 'agent' }) }),
        expect.objectContaining({ kind: 'approval-resolved', payload: expect.objectContaining({ toolCallId, approved: false, outcome: 'cancelled' }) }),
        expect.objectContaining({ kind: 'tool-call-not-dispatched', payload: expect.objectContaining({ toolCallId, reason: 'REQUEST_CANCELLED' }) }),
        expect.objectContaining({ kind: 'invocation-interrupted', payload: expect.objectContaining({ status: 'cancelled' }) })
      ]))
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
      const sink = getSessionEventSink(workDir, session.id, session.createdAt)
      try {
        const events = await readSessionEvents(sink.eventsPath)
        expect(events.find((event) => event.type === 'turn_end')?.payload).toMatchObject({ turnId, reason: 'cancelled' })
        expect(events.some((event) => event.type === 'tool_result' && event.payload.toolUseId === toolCallId && !('diagnosticType' in event.payload))).toBe(false)
      } finally { await sink.close() }
    } finally {
      if (!cancellationSent) runtime.chatCancels.signalChatCancel(turnId)
      resolvePendingApproval?.({ ok: true, verdict: { kind: 'approve', reason: { summary: 'cancelled fixture cleanup' }, riskLevel: 'low', authorization: 'low' } } as never)
      executeBrowser.mockRestore()
    }
  })

  it.each(['write_file', 'edit_file'] as const)('rechecks a Desktop %s approval when its auto-approval threshold changes while waiting', async (toolName) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-write-config-drift-'))
    const targetPath = path.join(workDir, 'approved-target.txt')
    if (toolName === 'edit_file') await fs.writeFile(targetPath, 'original content to edit')
    const toolCallId = `desktop-${toolName}-config-drift`
    const toolInput = toolName === 'edit_file'
      ? { path: 'approved-target.txt', old_string: 'original content to edit', new_string: 'must not use stale threshold' }
      : { path: 'approved-target.txt', content: 'must not use stale threshold' }
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        const proposingEdit = toolName === 'edit_file' && providerCalls === 2
        if (toolName === 'edit_file' && providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: `${toolCallId}-prime-read`, toolName: 'read_file', input: { path: 'approved-target.txt' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        if (providerCalls === 1 || proposingEdit) {
          yield { type: 'tool-call', toolCallId, toolName, input: toolInput } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '配置变化后已停止写入。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    let autoApproveThreshold = 1
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => {
      autoApproveThreshold = 1_000
      return { ok: true, verdict: { kind: 'approve', reason: { summary: 'threshold changed during confirmation' }, riskLevel: 'medium', authorization: 'high' } } as never
    })
    const requestId = `hosted-${toolName}-config-drift-request`
    const turnId = `hosted-${toolName}-config-drift-turn`
    const startToken = `hosted-${toolName}-config-drift-start`
    const session = createSession(db, { name: `hosted-${toolName}-config-drift`, model: modelId, maxTokens: 512 })
    if (toolName === 'edit_file') {
      prepareToolConfirm(requestId, toolCallId, undefined, { toolName, lane: 'desktop', sessionId: session.id })
    }
    const user = appendMessage(db, { id: `${requestId}-user`, sessionId: session.id, role: 'user', content: '写入这个文件', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${requestId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => toolName === 'edit_file'
        ? { ...DEFAULT_TOOLS_CONFIG, autoApproveMaxEditChars: autoApproveThreshold }
        : { ...DEFAULT_TOOLS_CONFIG, autoApproveMaxBytes: autoApproveThreshold },
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeWrite = vi.spyOn(writeFileExecutor, 'execute')
    const executeEdit = vi.spyOn(editFileExecutor, 'execute')
    const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })

    try {
      if (toolName === 'edit_file') {
        const deadline = Date.now() + 5_000
        let approvalWaiting = false
        while (Date.now() < deadline) {
          const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
          approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
            (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
            (event.payload as { answerer?: string }).answerer === 'user')
          if (approvalWaiting) break
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        expect(approvalWaiting).toBe(true)
        expect(submitToolConfirmResponse(requestId, toolCallId, false, session.id)).toMatchObject({ accepted: true })
      }
      const result = await runningTurn
      expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '配置变化后已停止写入。' }] })
      expect(providerCalls).toBe(toolName === 'edit_file' ? 3 : 2)
      expect(runApprovalAgent).toHaveBeenCalledOnce()
      expect(executeWrite).not.toHaveBeenCalled()
      expect(executeEdit).not.toHaveBeenCalled()
      if (toolName === 'write_file') await expect(fs.access(targetPath)).rejects.toMatchObject({ code: 'ENOENT' })
      else await expect(fs.readFile(targetPath, 'utf8')).resolves.toBe('original content to edit')
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId, reason: toolName === 'write_file' ? 'FACTS_CHANGED' : 'CONFIRMATION_DENIED'
      })
      expect(history.events.some((event) =>
        (event.kind === 'tool-call-started' || event.kind === 'tool-call-finished') &&
        (event.payload as { toolCallId?: string }).toolCallId === toolCallId
      )).toBe(false)
    } finally {
      executeWrite.mockRestore()
      executeEdit.mockRestore()
    }
  })

  it('rechecks a Hosted sensitive read after the approved file identity changes while confirmation is pending', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-read-identity-drift-'))
    const targetPath = path.join(workDir, '.env')
    await fs.writeFile(targetPath, 'SECRET=before')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'desktop-read-identity-drift', toolName: 'read_file', input: { path: '.env' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '确认期间文件发生变化，已停止读取。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { id: 'hosted-read-identity-drift-session', name: 'hosted-read-identity-drift', model: modelId, maxTokens: 512 })
    const requestId = 'hosted-read-identity-drift-request'
    const toolCallId = 'desktop-read-identity-drift'
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName: 'read_file', lane: 'desktop', sessionId: session.id })
    const user = appendMessage(db, { id: 'hosted-read-identity-drift-user', sessionId: session.id, role: 'user', content: '读取环境配置', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-read-identity-drift-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-read-identity-drift-turn', requestId: 'hosted-read-identity-drift-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-read-identity-drift-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeRead = vi.spyOn(readFileExecutor, 'execute')

    const runningTurn = execute(makeSender(), {
      requestId: 'hosted-read-identity-drift-request', turnId: 'hosted-read-identity-drift-turn',
      turnStartToken: 'hosted-read-identity-drift-start', sessionId: session.id
    })

    try {
      const waitForApprovalCount = async (minimum: number) => {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
          const count = history.events.filter((event) => event.kind === 'approval-waiting' &&
            (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
            (event.payload as { answerer?: string }).answerer === 'user').length
          if (count >= minimum) return count
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        return 0
      }
      expect(await waitForApprovalCount(1)).toBeGreaterThanOrEqual(1)
      await fs.rename(targetPath, `${targetPath}.approved`)
      await fs.writeFile(targetPath, 'SECRET=after')
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      expect(await waitForApprovalCount(2)).toBeGreaterThanOrEqual(2)
      expect(submitToolConfirmResponse(requestId, toolCallId, false, session.id)).toMatchObject({ accepted: true })
      const result = await runningTurn
      expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '确认期间文件发生变化，已停止读取。' }] })
      expect(providerCalls).toBe(2)
      expect(executeRead).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-read-identity-drift-request')
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId: 'desktop-read-identity-drift', reason: 'CONFIRMATION_DENIED'
      })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    } finally {
      executeRead.mockRestore()
    }
  })

  it.each(['list_directory', 'grep'] as const)('rechecks a Hosted %s snapshot target after the approved target is replaced', async (toolName) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), `agent-sdk-hosted-${toolName}-read-drift-`))
    const targetPath = path.join(workDir, '.env')
    if (toolName === 'list_directory') {
      await fs.mkdir(targetPath)
      await fs.writeFile(path.join(targetPath, 'before.txt'), 'before')
    } else {
      await fs.writeFile(targetPath, 'before secret')
    }
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: `desktop-${toolName}-read-drift`, toolName, input: toolName === 'list_directory' ? { path: '.env' } : { pattern: 'secret', path: '.env' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '确认期间目录发生变化，已停止读取。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)
    const session = createSession(db, { id: `hosted-${toolName}-read-drift-session`, name: `hosted-${toolName}-read-drift`, model: modelId, maxTokens: 512 })
    const requestId = `hosted-${toolName}-read-drift-request`
    const toolCallId = `desktop-${toolName}-read-drift`
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName, lane: 'desktop', sessionId: session.id })
    const user = appendMessage(db, { id: `hosted-${toolName}-read-drift-user`, sessionId: session.id, role: 'user', content: '读取环境信息', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `hosted-${toolName}-read-drift-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: `hosted-${toolName}-read-drift-turn`, requestId: `hosted-${toolName}-read-drift-request`, sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: `hosted-${toolName}-read-drift-start`,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeDirectory = vi.spyOn(toolName === 'list_directory' ? listDirectoryExecutor : grepExecutor, 'execute')

    const runningTurn = execute(makeSender(), {
      requestId: `hosted-${toolName}-read-drift-request`, turnId: `hosted-${toolName}-read-drift-turn`,
      turnStartToken: `hosted-${toolName}-read-drift-start`, sessionId: session.id
    })

    try {
      const waitForApprovalCount = async (minimum: number) => {
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline) {
          const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
          const count = history.events.filter((event) => event.kind === 'approval-waiting' &&
            (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
            (event.payload as { answerer?: string }).answerer === 'user').length
          if (count >= minimum) return count
          await new Promise((resolve) => setTimeout(resolve, 10))
        }
        return 0
      }
      expect(await waitForApprovalCount(1)).toBeGreaterThanOrEqual(1)
      await fs.rename(targetPath, `${targetPath}.approved`)
      if (toolName === 'list_directory') {
        await fs.mkdir(targetPath)
        await fs.writeFile(path.join(targetPath, 'after.txt'), 'after')
      } else {
        await fs.writeFile(targetPath, 'after secret')
      }
      expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
      expect(await waitForApprovalCount(2)).toBeGreaterThanOrEqual(2)
      expect(submitToolConfirmResponse(requestId, toolCallId, false, session.id)).toMatchObject({ accepted: true })
      const result = await runningTurn
      expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '确认期间目录发生变化，已停止读取。' }] })
      expect(providerCalls).toBe(2)
      expect(executeDirectory).not.toHaveBeenCalled()
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(`hosted-${toolName}-read-drift-request`)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({
        toolCallId: `desktop-${toolName}-read-drift`, reason: 'CONFIRMATION_DENIED'
      })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    } finally {
      executeDirectory.mockRestore()
    }
  })

  it.each([
    ['timeout', (config: typeof DEFAULT_TOOLS_CONFIG) => ({ ...config, scriptTimeout: 45 })],
    ['JavaScript interpreter', (config: typeof DEFAULT_TOOLS_CONFIG) => ({
      ...config,
      scriptInterpreterPaths: { ...config.scriptInterpreterPaths, javascript: '/definitely/missing/agent-sdk-node' }
    })]
  ])('rechecks a Desktop run_script approval when the %s changes while waiting', async (_setting, changeToolsConfig) => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-script-config-drift-'))
    const markerPath = path.join(workDir, 'script-must-not-start.txt')
    const toolCallId = 'desktop-run-script-config-drift'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'run_script', input: { language: 'javascript', code: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'started')` } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: '脚本配置在确认期间变化，未执行。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    let toolsConfig = { ...DEFAULT_TOOLS_CONFIG, scriptTimeout: 30 }
    let resolveAgentApproval!: (value: never) => void
    vi.mocked(runApprovalAgent).mockImplementationOnce(async () => await new Promise((resolve) => {
      resolveAgentApproval = resolve as (value: never) => void
    }))

    const session = createSession(db, { name: 'hosted-script-config-drift', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: 'run the requested script', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => toolsConfig,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    const executeScript = vi.spyOn(runScriptExecutor, 'execute')

    const runningTurn = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
    try {
      const deadline = Date.now() + 5_000
      let approvalWaiting = false
      while (Date.now() < deadline) {
        const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
        approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
          (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
          (event.payload as { answerer?: string }).answerer === 'agent')
        if (approvalWaiting) break
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(approvalWaiting).toBe(true)
      toolsConfig = changeToolsConfig(toolsConfig)
      resolveAgentApproval({ ok: true, verdict: { kind: 'approve', reason: { summary: 'script configuration drift fixture' }, riskLevel: 'medium', authorization: 'high' } } as never)
      const result = await runningTurn
      expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: '脚本配置在确认期间变化，未执行。' }] })
      expect(providerCalls).toBe(2)
      expect(executeScript).not.toHaveBeenCalled()
      await expect(fs.access(markerPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId })
      expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    } finally { executeScript.mockRestore() }
  })

  it('rechecks a Desktop run_shell approval when ShellConfig tightens the timeout while waiting', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-shell-config-drift-'))
    const toolCallId = 'desktop-run-shell-config-drift'
    const requestId = `${toolCallId}-request`
    const turnId = `${toolCallId}-turn`
    const startToken = `${toolCallId}-start`
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const route = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted', contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens, reasoning: MODEL_BASELINE[modelId]!.reasoning
    })
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId: route.routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId, toolName: 'run_shell', input: { command: 'echo drift-marker > drift.txt' } } as const
          yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'ShellConfig 在确认期间收紧超时，命令未执行。' } as const
        yield { type: 'usage', inputTokens: 3, outputTokens: 2 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const registerProvider = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === route.routeId ? route.routeId : registerProvider(profile, provider)
    setDefaultAgentRuntime(runtime)
    // 前提修复（非断言语义）：当前基线 read-only 命令经 shell-precheck-auto-allow 直通，
    // 「等待用户确认」不会发生，测试会挂死在审批等待上。改用 workdir 内写入命令
    // （desktop 默认 write-execute-ask）恢复确认前提；断言「命令未执行」的语义不变。
    let shellConfig = { enabled: true, shellDefaultTimeoutSec: 30, maxInlineOutputBytes: 1024, rules: [] as Array<{ id: string; pattern: string; decision: 'allow' | 'deny' | 'ask' }> }
    const session = createSession(db, { name: 'hosted-shell-config-drift', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: `${toolCallId}-user`, sessionId: session.id, role: 'user', content: '请执行请求的命令', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: `${toolCallId}-assistant`, sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId, requestId, sessionId: session.id, userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken,
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'en-US' }
    })
    prepareToolConfirm(requestId, toolCallId, undefined, { toolName: 'run_shell', lane: 'desktop', sessionId: session.id })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => workDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => shellConfig,
      getWikiConfig: () => ({}), getAppDatabase: () => db, getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const executeShell = vi.spyOn(runShellExecutor, 'executePreparedShellExecutionWithHostFallback')
      .mockResolvedValue({ success: true, data: 'unexpected shell dispatch' } as never)
    const execution = execute(makeSender(), { requestId, turnId, turnStartToken: startToken, sessionId: session.id })
    const deadline = Date.now() + 5_000
    let approvalWaiting = false
    while (Date.now() < deadline) {
      const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
      approvalWaiting = history.events.some((event) => event.kind === 'approval-waiting' &&
        (event.payload as { toolCallId?: string; answerer?: string }).toolCallId === toolCallId &&
        (event.payload as { answerer?: string }).answerer === 'user')
      if (approvalWaiting) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(approvalWaiting).toBe(true)
    shellConfig = { ...shellConfig, shellDefaultTimeoutSec: 1 }
    expect(submitToolConfirmResponse(requestId, toolCallId, true, session.id)).toMatchObject({ accepted: true })
    const result = await execution
    if (!result.ok) throw new Error(`Desktop shell config drift caller failed: ${JSON.stringify(result)}`)
    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'ShellConfig 在确认期间收紧超时，命令未执行。' }] })
    expect(providerCalls).toBe(2)
    expect(executeShell).not.toHaveBeenCalled()
    const history = await new SqliteAgentHistory(getDbConnection(db)).read(requestId)
    expect(history.events.find((event) => event.kind === 'tool-call-not-dispatched')?.payload).toMatchObject({ toolCallId, reason: 'PREPARED_RECHECK_FAILED' })
    expect(history.events.some((event) => event.kind === 'tool-call-started' || event.kind === 'tool-call-finished')).toBe(false)
    executeShell.mockRestore()
  })

  it('continues Hosted tool dispatch when its critical tool_call ledger projection fails', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-ledger-failure-'))
    await fs.writeFile(path.join(workDir, 'note.txt'), 'must not be read after ledger failure')
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'hosted-ledger-failure-read', toolName: 'read_file', input: { path: 'note.txt' } } as const
          yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        yield { type: 'text-delta', text: 'unexpectedly continued after ledger failure' } as const
        yield { type: 'usage', inputTokens: 1, outputTokens: 1 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-ledger-failure', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-ledger-failure-user', sessionId: session.id, role: 'user', content: 'read the note', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-ledger-failure-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-ledger-failure-turn', requestId: 'hosted-ledger-failure-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-ledger-failure-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })

    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    failNextSessionEventType = 'tool_call'

    const result = await execute(makeSender(), {
      requestId: 'hosted-ledger-failure-request', turnId: 'hosted-ledger-failure-turn',
      turnStartToken: 'hosted-ledger-failure-start', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: true, content: [{ type: 'text', text: 'unexpectedly continued after ledger failure' }] })
    expect(providerCalls).toBe(2)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-ledger-failure-request')
    expect(history.events.map((event) => event.kind)).toContain('model-response-committed')
    expect(history.events.map((event) => event.kind)).toContain('tool-call-started')
    expect(history.events.map((event) => event.kind)).toContain('tool-call-finished')
    expect(history.events.map((event) => event.kind)).not.toContain('tool-call-not-dispatched')
    expect(history.events.at(-1)?.kind).toBe('invocation-completed')
    expect(sessionEvents.map((event) => event.type)).not.toContain('tool_call')
  })

  it('keeps the canonical Hosted response when its request_usage sidecar projection fails', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-usage-failure-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        yield { type: 'text-delta', text: 'response whose usage cannot be projected' } as const
        yield { type: 'usage', inputTokens: 4, outputTokens: 3 } as const
        yield { type: 'finish', reason: 'stop' } as const
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-usage-failure', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-usage-failure-user', sessionId: session.id, role: 'user', content: 'answer briefly', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-usage-failure-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-usage-failure-turn', requestId: 'hosted-usage-failure-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-usage-failure-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })
    failNextSessionEventType = 'request_usage'

    await execute(makeSender(), {
      requestId: 'hosted-usage-failure-request', turnId: 'hosted-usage-failure-turn',
      turnStartToken: 'hosted-usage-failure-start', sessionId: session.id
    })

    expect(providerCalls).toBe(1)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-usage-failure-request')
    expect(history.events.map((event) => event.kind)).toContain('model-response-committed')
    expect(history.events.at(-1)?.kind).toBe('invocation-completed')
    expect(sessionEvents.map((event) => event.type)).not.toContain('request_usage')
  })

  it('returns the last accepted provider usage when a later Hosted request fails', async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-sdk-hosted-last-valid-usage-'))
    const modelId = Object.entries(MODEL_BASELINE).find(([, baseline]) => baseline.sourceProvider === 'anthropic')![0]
    seedTrustedModel(db, modelId)
    const endpoint = 'https://hosted.example.test'
    const routeId = createDesktopAnthropicRouteProfile({
      modelId, endpoint, credentialRef: 'llm-service:svc-hosted',
      contextWindow: MODEL_BASELINE[modelId]!.maximumContext,
      maxOutputTokens: MODEL_BASELINE[modelId]!.maxTokens,
      reasoning: MODEL_BASELINE[modelId]!.reasoning
    }).routeId
    runtime = createAgentRuntime({ builtinRegistry: createBuiltinToolRegistry() })
    runtime.modelProviders.register({ routeId, protocol: 'anthropic-messages', dialect: 'anthropic-messages-2023-06-01', adapterVersion: 'pi-ai@0.87.1', modelId, endpoint }, {
      providerId: 'pi-ai-anthropic-messages',
      stream: async function* () {
        providerCalls += 1
        if (providerCalls === 1) {
          yield { type: 'tool-call', toolCallId: 'last-valid-usage-read', toolName: 'read_file', input: { path: 'missing.txt' } } as const
          yield { type: 'usage', inputTokens: 1000, outputTokens: 50 } as const
          yield { type: 'finish', reason: 'tool-calls' } as const
          return
        }
        throw new Error('provider disconnected after tool response')
      }
    })
    const register = runtime.modelProviders.register.bind(runtime.modelProviders)
    runtime.modelProviders.register = (profile, provider) => profile.routeId === routeId ? routeId : register(profile, provider)
    setDefaultAgentRuntime(runtime)

    const session = createSession(db, { name: 'hosted-last-valid-usage', model: modelId, maxTokens: 512 })
    const user = appendMessage(db, { id: 'hosted-last-valid-usage-user', sessionId: session.id, role: 'user', content: 'read a missing file', timestamp: 1, status: 'sent' })
    const assistant = appendMessage(db, { id: 'hosted-last-valid-usage-assistant', sessionId: session.id, role: 'assistant', content: '', timestamp: 2, status: 'streaming' })
    createPersistedTurn(db, {
      turnId: 'hosted-last-valid-usage-turn', requestId: 'hosted-last-valid-usage-request', sessionId: session.id,
      userMessageId: user.message.id, assistantMessageId: assistant.message.id,
      contextBoundarySequence: user.sequence, state: 'prepared', startToken: 'hosted-last-valid-usage-start',
      executionConfig: { lane: 'desktop', model: modelId, baseUrl: endpoint, llmServiceId: 'svc-hosted', system: 'system', maxTokens: 512, enableThinking: false, locale: 'zh-CN' }
    })
    const execute = registerClaudeStreamHandlers(ipcMain, {
      getApiKey: async () => 'test-key', getWorkDir: () => workDir, resolveWorkDirForSession: () => workDir, getUserDataPath: () => hostedTestUserDataDir,
      getToolsConfig: () => DEFAULT_TOOLS_CONFIG,
      getBrowserConfig: () => ({ enabled: false, allowRemoteSessions: false }),
      getShellConfig: () => ({ enabled: false, shellDefaultTimeoutSec: 300, maxInlineOutputBytes: 1024, rules: [] }),
      getWikiConfig: () => ({}), getAppDatabase: () => db,
      getBrowserDetectContext: () => ({ workDir }),
      turnRuntime: { bindRequest: vi.fn(), consumeForRequest: vi.fn() } as never
    })

    const result = await execute(makeSender(), {
      requestId: 'hosted-last-valid-usage-request', turnId: 'hosted-last-valid-usage-turn',
      turnStartToken: 'hosted-last-valid-usage-start', sessionId: session.id
    })

    expect(result).toMatchObject({ ok: false, usage: { input_tokens: 1000, output_tokens: 50, cacheSemantics: 'additive' } })
    expect(providerCalls).toBe(2)
    const history = await new SqliteAgentHistory(getDbConnection(db)).read('hosted-last-valid-usage-request')
    expect(history.events.at(-1)).toMatchObject({ kind: 'invocation-failed', payload: { usage: { inputTokens: 1000, outputTokens: 50 } } })
  })



})
