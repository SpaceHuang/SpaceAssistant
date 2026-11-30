import { describe, expect, it, vi } from 'vitest'
import { createTempDatabase } from '../database/testHelpers'
import { getDbConnection } from '../database/sqliteStore'
import { createSession } from '../database/operations'
import { commitImPolicySnapshot } from '../confirmation/imPolicyStore'
import { createDeferredTodoStore } from '../confirmation/deferredTodoStore'
import { createDeferredEnvelopeStore } from '../confirmation/deferredEnvelopeStore'
import { createDeferredApprovalNotificationDelivery } from './deferredApprovalNotificationDelivery'
import { createDeferredPolicyReevaluation } from './deferredPolicyReevaluation'

function setup() {
  const temp = createTempDatabase('deferred-policy-reevaluation-')
  const db = temp.db
  commitImPolicySnapshot(getDbConnection(db), { policyBehaviorVersion: 'im-standard-v2',
    snapshot: { selectedPackage: 'standard' }, updatedAt: 1, eventId: 'policy-reevaluation-seed' })
  const todoStore = createDeferredTodoStore(db)
  const sessionId = createSession(db, { name: 'deferred-policy-reevaluation-session' }).id
  const rule = { ruleId: 'old-ask', factsHash: 'a'.repeat(64) }
  const now = Date.now()
  const todo = todoStore.create({ todoId: 'reeval-todo', invocationId: 'reeval-invocation', channel: 'feishu',
    identityKey: 'reeval-chat', ownerId: 'reeval-owner', authorizationEpoch: 4, rule,
    workflowId: 'workflow', taskId: 'task', stepId: 'step', planRevision: 1, originSessionId: sessionId,
    createdAt: now, expiresAt: now + 60_000, policyBehaviorVersion: 'im-standard-v2', policyRevision: 1, policyEpoch: 1 }).todo
  const intentStore = (() => { const _ts = createDeferredTodoStore(db); return { prepare: () => undefined, linkTodo: () => undefined, commitCheckpoint: (inv: string, cp: { checkpointId: string; workflowRevision: number }, now?: number) => _ts.setCheckpoint(inv, cp, now), get: (inv: string) => { const t = _ts.findByInvocation(inv); return t ? { ...t, state: t.checkpointId ? "checkpoint_committed" : "todo_linked" } : null }, authorizeResume: (inv: string) => _ts.authorizeResume(inv) } })()
  intentStore.prepare({ invocationId: todo.invocationId, envelopeInvocationId: todo.invocationId,
    sessionId: todo.originSessionId, workflowId: todo.workflowId, taskId: todo.taskId, stepId: todo.stepId, planRevision: todo.planRevision })
  intentStore.linkTodo(todo.invocationId, todo.todoId)
  intentStore.commitCheckpoint(todo.invocationId, { checkpointId: 'reeval-checkpoint', workflowRevision: 2 })
  const envelopeStore = createDeferredEnvelopeStore(db)
  envelopeStore.put({ invocationId: todo.invocationId, requestId: 'reeval-request', turnId: 'reeval-turn', toolCallId: 'reeval-call',
    toolName: 'write_file', canonicalArgs: { path: 'doc.txt', content: 'safe' }, contentVersions: { taskRevision: 1 },
    executionContext: { toolName: 'write_file', toolInput: { path: 'doc.txt', content: 'safe' }, workflowId: todo.workflowId,
      taskId: todo.taskId, stepId: todo.stepId, planRevision: todo.planRevision, messageId: 'source-message',
      ruleId: rule.ruleId, factsHash: rule.factsHash, policyBehaviorVersion: 'im-standard-v2', policyRevision: 1, policyEpoch: 1 } })
  const send = vi.fn().mockResolvedValueOnce({ messageId: 'notice-v1' }).mockResolvedValueOnce({ messageId: 'notice-v2' })
  const notificationDelivery = createDeferredApprovalNotificationDelivery({ db, todoStore, intentStore,
    adapter: { send }, allocateShortCode: vi.fn().mockReturnValueOnce('31').mockReturnValueOnce('32'), audit: vi.fn() })
  return { temp, db, todoStore, todo, envelopeStore, notificationDelivery, send, now, rule }
}

async function invalidate(stores: ReturnType<typeof setup>) {
  await stores.notificationDelivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
    channel: 'feishu', identityKey: stores.todo.identityKey, ownerId: stores.todo.ownerId,
    authorizationEpoch: stores.todo.authorizationEpoch, rule: stores.rule, safeActionSummary: '修改文档',
    userDelegation: '请审核', untrustedMaterial: '' })
  commitImPolicySnapshot(getDbConnection(stores.db), { expectedRevision: 1, policyBehaviorVersion: 'im-standard-v2',
    snapshot: { selectedPackage: 'custom', ruleOverrides: { 'mcp-tool-ask': 'ask' } }, updatedAt: stores.now + 1,
    eventId: 'policy-reevaluation-change' })
}

function createReevaluation(stores: ReturnType<typeof setup>, decision: 'allow' | 'ask' | 'deny') {
  const dispatch = vi.fn(async () => ({ dispatched: true }))
  const wake = vi.fn()
  const reevaluation = createDeferredPolicyReevaluation({
    db: stores.db, channel: 'feishu', todoStore: stores.todoStore, envelopeStore: stores.envelopeStore,
    notificationDelivery: stores.notificationDelivery, enabled: () => true, authorizationEpoch: () => 4,
    ownerAuthorized: () => true, recheckTask: () => true, reauthorize: async () => ({ decision,
      rule: { ruleId: decision === 'ask' ? 'new-ask' : `new-${decision}`, factsHash: 'b'.repeat(64) },
      reasonSummary: `new-${decision}` }), recheck: async (_request, todo, envelope) => ({
        allowed: todo.policyRevision === 2 && envelope.executionContext.policyRevision === 2
      }), dispatch, wake, audit: vi.fn()
  })
  return { reevaluation, dispatch, wake }
}

describe('deferred policy re-evaluation', () => {
  it('rebinds an allow to current policy and dispatches the original todo once', async () => {
    const stores = setup()
    await invalidate(stores)
    const { reevaluation, dispatch } = createReevaluation(stores, 'allow')
    await expect(reevaluation.processInvalidated()).resolves.toEqual([{ todoId: stores.todo.todoId, outcome: 'allow' }])
    expect(stores.todoStore.listInvalidatedByPolicyChange('feishu')).toEqual([])
    expect(stores.todoStore.get(stores.todo.todoId, { channel: 'feishu', identityKey: stores.todo.identityKey,
      ownerId: stores.todo.ownerId, authorizationEpoch: 4, originSessionId: stores.todo.originSessionId,
      rule: { ruleId: 'new-allow', factsHash: 'b'.repeat(64) } })).toMatchObject({ status: 'consumed', policyRevision: 2 })
    expect(dispatch).toHaveBeenCalledOnce()
    stores.db.close(); stores.temp.cleanup()
  })

  it('replaces an ask notice and binds it to the fresh rule/version', async () => {
    const stores = setup()
    await invalidate(stores)
    const { reevaluation, dispatch } = createReevaluation(stores, 'ask')
    await expect(reevaluation.processInvalidated()).resolves.toEqual([{ todoId: stores.todo.todoId, outcome: 'ask' }])
    expect(dispatch).not.toHaveBeenCalled()
    expect(stores.notificationDelivery.list(stores.todo.todoId)).toMatchObject([
      { state: 'superseded', notificationVersion: 1 }, { state: 'delivered', notificationVersion: 2,
        rule: { ruleId: 'new-ask', factsHash: 'b'.repeat(64) } }
    ])
    expect(stores.notificationDelivery.resolveCurrent({ channel: 'feishu', identityKey: stores.todo.identityKey,
      ownerId: stores.todo.ownerId, authorizationEpoch: 4, shortCode: '31' })).toBeNull()
    expect(stores.notificationDelivery.resolveCurrent({ channel: 'feishu', identityKey: stores.todo.identityKey,
      ownerId: stores.todo.ownerId, authorizationEpoch: 4, shortCode: '32' })).toMatchObject({ notificationVersion: 2 })
    stores.db.close(); stores.temp.cleanup()
  })

  it('records a deny completion and never calls the dispatcher', async () => {
    const stores = setup()
    await invalidate(stores)
    const { reevaluation, dispatch, wake } = createReevaluation(stores, 'deny')
    await expect(reevaluation.processInvalidated()).resolves.toEqual([{ todoId: stores.todo.todoId, outcome: 'deny' }])
    expect(dispatch).not.toHaveBeenCalled()
    expect(wake).toHaveBeenCalledWith(stores.todo.originSessionId)
    expect(getDbConnection(stores.db).prepare('SELECT state,result_json FROM deferred_execution_results WHERE todo_id=?')
      .get(stores.todo.todoId)).toMatchObject({ state: 'completion_outboxed', result_json: expect.stringContaining('new-deny') })
    expect(stores.todoStore.listInvalidatedByPolicyChange('feishu')).toEqual([])
    stores.db.close(); stores.temp.cleanup()
  })

  it('reopens a consumed allow when the real pre-dispatch gate demands a fresh ask', async () => {
    const stores = setup()
    await invalidate(stores)
    const dispatch = vi.fn().mockResolvedValueOnce({ dispatched: false, failureCode: 'FRESH_APPROVAL_REQUIRED' })
    const { reevaluation } = createReevaluation(stores, 'allow')
    // Replace only the dispatch adapter, preserving the real policy and todo stores.
    const freshAskReevaluation = createDeferredPolicyReevaluation({
      db: stores.db, channel: 'feishu', todoStore: stores.todoStore, envelopeStore: stores.envelopeStore,
      notificationDelivery: stores.notificationDelivery, enabled: () => true, authorizationEpoch: () => 4,
      ownerAuthorized: () => true, recheckTask: () => true,
      reauthorize: async (_todo, envelope) => envelope.executionContext.policyRevision === 2
        ? { decision: 'allow', rule: { ruleId: 'new-allow', factsHash: 'b'.repeat(64) } }
        : { decision: 'ask', rule: { ruleId: 'late-ask', factsHash: 'c'.repeat(64) } },
      recheck: async () => ({ allowed: true }), dispatch: async () => ({ dispatched: false, failureCode: 'FRESH_APPROVAL_REQUIRED' }),
      maxParallel: 1, scheduleRetry: (_delay, callback) => callback(),
      wake: vi.fn(), audit: vi.fn()
    })
    void reevaluation
    await freshAskReevaluation.processInvalidated()
    await vi.waitFor(() => expect(stores.notificationDelivery.list(stores.todo.todoId)).toHaveLength(2))
    expect(stores.notificationDelivery.list(stores.todo.todoId)).toMatchObject([
      { state: 'superseded', notificationVersion: 1 },
      { state: 'delivered', notificationVersion: 2, rule: { ruleId: 'late-ask' } }
    ])
    expect(stores.todoStore.get(stores.todo.todoId, { channel: 'feishu', identityKey: stores.todo.identityKey,
      ownerId: stores.todo.ownerId, authorizationEpoch: 4, originSessionId: stores.todo.originSessionId,
      rule: { ruleId: 'late-ask', factsHash: 'c'.repeat(64) } })).toMatchObject({ status: 'pending', policyRevision: 2 })
    stores.db.close(); stores.temp.cleanup()
  })

  it('does not dispatch an allow decision when another policy revision commits during reauthorization', async () => {
    const stores = setup()
    await invalidate(stores)
    const dispatch = vi.fn(async () => ({ dispatched: true }))
    const retry = vi.fn()
    const reauthorize = vi.fn(async () => {
      commitImPolicySnapshot(getDbConnection(stores.db), { expectedRevision: 2, policyBehaviorVersion: 'im-standard-v2',
        snapshot: { selectedPackage: 'strict' }, updatedAt: stores.now + 2, eventId: 'policy-reevaluation-race' })
      return { decision: 'allow' as const, rule: { ruleId: 'raced-allow', factsHash: 'c'.repeat(64) } }
    })
    const reevaluation = createDeferredPolicyReevaluation({ db: stores.db, channel: 'feishu', todoStore: stores.todoStore,
      envelopeStore: stores.envelopeStore, notificationDelivery: stores.notificationDelivery, enabled: () => true,
      authorizationEpoch: () => 4, ownerAuthorized: () => true, recheckTask: () => true, reauthorize,
      recheck: async () => ({ allowed: true }), dispatch, maxParallel: 1, scheduleRetry: retry,
      wake: vi.fn(), audit: vi.fn() })
    await expect(reevaluation.processInvalidated()).resolves.toEqual([{ todoId: stores.todo.todoId, outcome: 'stale' }])
    expect(dispatch).not.toHaveBeenCalled()
    expect(retry).toHaveBeenCalledOnce()
    expect(stores.todoStore.listInvalidatedByPolicyChange('feishu')).toHaveLength(1)
    stores.db.close(); stores.temp.cleanup()
  })

  it('reprocesses a newer policy wake that arrives while replacing the approval notice', async () => {
    const stores = setup()
    await invalidate(stores)
    let finishSend!: (value: { messageId: string }) => void
    let markSending!: () => void
    const sending = new Promise<void>((resolve) => { markSending = resolve })
    stores.send.mockReset().mockImplementation(() => new Promise((resolve) => { finishSend = resolve; markSending() }))
    let decision: 'ask' | 'allow' = 'ask'
    const dispatch = vi.fn(async () => ({ dispatched: true }))
    const reevaluation = createDeferredPolicyReevaluation({ db: stores.db, channel: 'feishu', todoStore: stores.todoStore,
      envelopeStore: stores.envelopeStore, notificationDelivery: stores.notificationDelivery, enabled: () => true,
      authorizationEpoch: () => 4, ownerAuthorized: () => true, recheckTask: () => true,
      reauthorize: async () => ({ decision, rule: { ruleId: `new-${decision}`, factsHash: 'b'.repeat(64) } }),
      recheck: async () => ({ allowed: true }), dispatch, maxParallel: 1, wake: vi.fn(), audit: vi.fn() })
    const first = reevaluation.processInvalidated()
    try {
      await sending
      decision = 'allow'
      commitImPolicySnapshot(getDbConnection(stores.db), { expectedRevision: 2, policyBehaviorVersion: 'im-standard-v2',
        snapshot: { selectedPackage: 'custom', ruleOverrides: { 'mcp-tool-ask': 'allow' } }, updatedAt: stores.now + 2,
        eventId: 'change-while-replacement-sends' })
      await reevaluation.processInvalidated()
      finishSend({ messageId: 'replacement-old-policy' })
      await first
      await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
      expect(stores.todoStore.listInvalidatedByPolicyChange('feishu')).toHaveLength(0)
      expect(stores.send).toHaveBeenCalledOnce()
      expect(dispatch).toHaveBeenCalledOnce()
    } finally {
      finishSend?.({ messageId: 'cleanup' })
      await first
      stores.db.close(); stores.temp.cleanup()
    }
  })
})
