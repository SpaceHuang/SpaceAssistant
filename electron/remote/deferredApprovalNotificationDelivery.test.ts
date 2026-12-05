import { describe, expect, it, vi } from 'vitest'
import { createTempDatabase } from '../database/testHelpers'
import { getDbConnection, openDatabase } from '../database'
import { createDeferredTodoStore } from '../confirmation/deferredTodoStore'
import { createDeferredApprovalNotificationDelivery } from './deferredApprovalNotificationDelivery'
import { commitImPolicySnapshot } from '../confirmation/imPolicyStore'

function seed(db: ReturnType<typeof openDatabase>) {
  commitImPolicySnapshot(getDbConnection(db), { policyBehaviorVersion: 'im-standard-v2',
    snapshot: { selectedPackage: 'standard' }, updatedAt: 1, eventId: 'deferred-notification-policy-seed' })
  const todoStore = createDeferredTodoStore(db)
  const now = Date.now()
  const todo = todoStore.create({ todoId: 'delivery-todo', invocationId: 'delivery-invocation', channel: 'feishu',
    identityKey: 'delivery-chat', ownerId: 'delivery-owner', authorizationEpoch: 8,
    rule: { ruleId: 'write', factsHash: 'b'.repeat(64) }, workflowId: 'workflow', taskId: 'task', stepId: 'step', planRevision: 3,
    originSessionId: 'delivery-session', createdAt: now, expiresAt: now + 60_000 }).todo
  const intentStore = (() => { const _ts = createDeferredTodoStore(db); return { prepare: () => undefined, linkTodo: () => undefined, commitCheckpoint: (inv: string, cp: { checkpointId: string; workflowRevision: number }, now?: number) => _ts.setCheckpoint(inv, cp, now), get: (inv: string) => { const t = _ts.findByInvocation(inv); return t ? { ...t, state: t.checkpointId ? "checkpoint_committed" : "todo_linked" } : null }, authorizeResume: (inv: string) => _ts.authorizeResume(inv) } })()
  intentStore.prepare({ invocationId: todo.invocationId, envelopeInvocationId: todo.invocationId, sessionId: todo.originSessionId,
    workflowId: todo.workflowId, taskId: todo.taskId, stepId: todo.stepId, planRevision: todo.planRevision })
  intentStore.linkTodo(todo.invocationId, todo.todoId)
  intentStore.commitCheckpoint(todo.invocationId, { checkpointId: 'delivery-checkpoint', workflowRevision: 4 })
  return { todoStore, intentStore, todo, now }
}

const safeContent = { safeActionSummary: '更新项目说明', safeTargetSummary: '工作区内目标', impactSummary: 'write, high impact',
  reasonSummary: 'confirm-every-time', userDelegation: '请更新项目说明。', untrustedMaterial: 'raw command and token are omitted' }
const scope = { channel: 'feishu' as const, identityKey: 'delivery-chat', ownerId: 'delivery-owner', authorizationEpoch: 8 }

describe('deferred approval notification delivery reconciliation contract', () => {
  it('recovers an undelivered notification after database reopen without changing todo scope or expiry', async () => {
    const temp = createTempDatabase('approval-notification-reopen-')
    const stores = seed(temp.db)
    const firstAdapter = { send: vi.fn().mockRejectedValue(new Error('offline')) }
    const firstDelivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter: firstAdapter, allocateShortCode: () => '11', audit: vi.fn() })
    await expect(firstDelivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
      ...scope, rule: stores.todo.rule, ...safeContent })).resolves.toMatchObject({ state: 'undelivered', notificationVersion: 1 })
    expect(firstDelivery.list(stores.todo.todoId)).toMatchObject([{ state: 'undelivered', trustedMessageId: null, notificationVersion: 1 }])
    temp.db.close()

    const reopened = openDatabase(temp.dbPath)
    const todoStore = createDeferredTodoStore(reopened)
    const intentStore = (() => { const _ts = createDeferredTodoStore(reopened); return { prepare: () => undefined, linkTodo: () => undefined, commitCheckpoint: (inv: string, cp: { checkpointId: string; workflowRevision: number }, now?: number) => _ts.setCheckpoint(inv, cp, now), get: (inv: string) => { const t = _ts.findByInvocation(inv); return t ? { ...t, state: t.checkpointId ? "checkpoint_committed" : "todo_linked" } : null }, authorizeResume: (inv: string) => _ts.authorizeResume(inv) } })()
    const adapter = { send: vi.fn().mockResolvedValue({ messageId: 'reopened-message' }) }
    const delivery = createDeferredApprovalNotificationDelivery({ db: reopened, todoStore, intentStore, adapter,
      allocateShortCode: () => '12', audit: vi.fn() })
    await expect(delivery.retryForAuthenticatedInbound({ ...scope, now: stores.now + 1 }))
      .resolves.toMatchObject([{ todoId: stores.todo.todoId, state: 'delivered', notificationVersion: 2, messageId: 'reopened-message' }])
    expect(delivery.list(stores.todo.todoId)).toMatchObject([
      { state: 'superseded', notificationVersion: 1, trustedMessageId: null },
      { state: 'delivered', notificationVersion: 2, trustedMessageId: 'reopened-message' }
    ])
    expect(delivery.resolveCurrent({ ...scope, shortCode: '11', now: stores.now + 1 })).toBeNull()
    expect(delivery.resolveCurrent({ ...scope, shortCode: '12', now: stores.now + 1 }))
      .toMatchObject({ notificationVersion: 2, trustedMessageId: 'reopened-message' })
    expect(delivery.isTrustedReplyTarget({ channel: 'feishu', identityKey: scope.identityKey, ownerId: scope.ownerId, messageId: 'reopened-message' })).toBe(true)
    expect(delivery.isTrustedReplyTarget({ channel: 'wechat', identityKey: scope.identityKey, ownerId: scope.ownerId, messageId: 'reopened-message' })).toBe(false)
    expect(delivery.isTrustedReplyTarget({ channel: 'feishu', identityKey: 'other-chat', ownerId: scope.ownerId, messageId: 'reopened-message' })).toBe(false)
    expect(todoStore.get(stores.todo.todoId, { ...scope, originSessionId: stores.todo.originSessionId, rule: stores.todo.rule }, stores.now + 1))
      .toMatchObject({ originSessionId: stores.todo.originSessionId, expiresAt: stores.todo.expiresAt })
    expect(adapter.send).toHaveBeenCalledTimes(1)
    reopened.close()
    temp.cleanup()
  })

  it('retains failed delivery as undelivered and retries only on the same authenticated scope with a rotated code/version', async () => {
    const temp = createTempDatabase('approval-notification-reconcile-')
    const stores = seed(temp.db)
    const adapter = { send: vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ messageId: 'feishu-message-v2' }) }
    const allocateShortCode = vi.fn().mockReturnValueOnce('01').mockReturnValueOnce('02')
    const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter, allocateShortCode, audit: vi.fn() })
    await expect(delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId, ...scope, rule: stores.todo.rule, ...safeContent }))
      .resolves.toMatchObject({ state: 'undelivered', notificationVersion: 1 })
    expect(delivery.list(stores.todo.todoId)).toMatchObject([{ state: 'undelivered', trustedMessageId: null, notificationVersion: 1 }])
    expect(await delivery.retryForAuthenticatedInbound({ ...scope, now: stores.now + 1 }))
      .toMatchObject([{ state: 'delivered', notificationVersion: 2, messageId: 'feishu-message-v2' }])
    await expect(delivery.retryForAuthenticatedInbound({ ...scope, now: stores.now + 2 })).resolves.toEqual([])
    expect(getDbConnection(temp.db).prepare('SELECT COUNT(*) AS count FROM deferred_todos WHERE invocation_id=?')
      .get(stores.todo.invocationId)).toEqual({ count: 1 })
    expect(delivery.list(stores.todo.todoId)).toHaveLength(2)
    expect(adapter.send).toHaveBeenCalledTimes(2)
    expect(allocateShortCode).toHaveBeenCalledTimes(2)
    expect(adapter.send.mock.calls.map(([dto]) => dto.shortCode)).toEqual(['01', '02'])
    expect(adapter.send.mock.calls[1]?.[0]).toMatchObject({ sections: expect.arrayContaining([
      expect.objectContaining({ kind: 'target-summary', text: '工作区内目标' }),
      expect.objectContaining({ kind: 'impact-summary', text: 'write, high impact' }),
      expect.objectContaining({ kind: 'reason-summary', text: 'confirm-every-time' })
    ]) })
    expect(delivery.resolveCurrent({ ...scope, shortCode: '01' })).toBeNull()
    expect(delivery.resolveCurrent({ ...scope, shortCode: '02' })).toMatchObject({
      todoId: stores.todo.todoId, notificationVersion: 2, trustedMessageId: 'feishu-message-v2'
    })
    expect(stores.todoStore.get(stores.todo.todoId, { ...scope, originSessionId: stores.todo.originSessionId, rule: stores.todo.rule })?.expiresAt).toBe(stores.todo.expiresAt)
    temp.db.close()
    temp.cleanup()
  })

  it('replaces a stale policy approval with a fresh notification version bound to the new rule', async () => {
    const temp = createTempDatabase('approval-notification-policy-replacement-')
    const stores = seed(temp.db)
    const adapter = { send: vi.fn().mockResolvedValueOnce({ messageId: 'old-policy-message' }).mockResolvedValueOnce({ messageId: 'new-policy-message' }) }
    const allocateShortCode = vi.fn().mockReturnValueOnce('21').mockReturnValueOnce('22')
    const audit = vi.fn()
    const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter, allocateShortCode, audit })
    await delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
      ...scope, rule: stores.todo.rule, ...safeContent, reasonSummary: 'old-policy-ask' })

    const updatedRule = { ruleId: 'new-policy-ask', factsHash: 'c'.repeat(64) }
    commitImPolicySnapshot(getDbConnection(temp.db), { expectedRevision: 1, policyBehaviorVersion: 'im-standard-v2',
      snapshot: { selectedPackage: 'custom', ruleOverrides: { 'mcp-tool-ask': 'ask' } }, updatedAt: stores.now + 1,
      eventId: 'deferred-notification-policy-update' })
    const rebound = stores.todoStore.rebindAfterPolicyChange(stores.todo.todoId, {
      ...scope, originSessionId: stores.todo.originSessionId, rule: stores.todo.rule
    }, updatedRule, stores.now + 1)
    expect(rebound).toMatchObject({ status: 'pending', rule: updatedRule, policyRevision: 2, policyEpoch: 2 })
    expect(stores.intentStore.get(stores.todo.invocationId)).toMatchObject({ todoId: stores.todo.todoId, state: 'checkpoint_committed' })
    await expect(delivery.replaceAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
      ...scope, rule: updatedRule, replacesNotificationVersion: 1, ...safeContent, reasonSummary: 'new-policy-ask', now: stores.now + 2 }))
      .resolves.toMatchObject({ state: 'delivered', notificationVersion: 2 })

    expect(delivery.list(stores.todo.todoId)).toMatchObject([
      { state: 'superseded', notificationVersion: 1, trustedMessageId: 'old-policy-message', rule: stores.todo.rule },
      { state: 'delivered', notificationVersion: 2, trustedMessageId: 'new-policy-message', rule: updatedRule }
    ])
    expect(delivery.resolveCurrent({ ...scope, shortCode: '21', now: stores.now + 2 })).toBeNull()
    expect(delivery.resolveCurrent({ ...scope, shortCode: '22', now: stores.now + 2 })).toMatchObject({
      todoId: stores.todo.todoId, notificationVersion: 2, rule: updatedRule, trustedMessageId: 'new-policy-message'
    })
    expect(adapter.send.mock.calls[1]?.[0]).toMatchObject({ sections: expect.arrayContaining([
      expect.objectContaining({ kind: 'reason-summary', text: 'new-policy-ask' })
    ]) })
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ event: 'deferred-approval.pending', todoId: stores.todo.todoId }))
    temp.db.close()
    temp.cleanup()
  })

  it.each(['expired', 'dispatching', 'consumed'] as const)(
    'classifies a sent approval target as known when the todo is %s and its authorization epoch is stale',
    async (lifecycle) => {
      const temp = createTempDatabase('approval-notification-target-classification-')
      const stores = seed(temp.db)
      const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
        intentStore: stores.intentStore, adapter: { send: vi.fn().mockResolvedValue({ messageId: 'known-approval-notice' }) },
        allocateShortCode: () => '14', audit: vi.fn() })
      await delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
        ...scope, rule: stores.todo.rule, ...safeContent, now: stores.now })
      const target = { channel: 'feishu' as const, identityKey: scope.identityKey, messageId: 'known-approval-notice' }

      expect(delivery.classifyReplyTarget(target)).toBe('known')
      expect(delivery.classifyReplyTarget({ ...target, messageId: 'ordinary-message' })).toBe('unknown')
      expect(delivery.classifyReplyTarget({ ...target, identityKey: 'other-chat' })).toBe('unknown')

      const todoContext = { ...scope, originSessionId: stores.todo.originSessionId, rule: stores.todo.rule }
      if (lifecycle === 'expired') {
        getDbConnection(temp.db).prepare('UPDATE deferred_todos SET expires_at=? WHERE todo_id=?').run(stores.now - 1, stores.todo.todoId)
        expect(stores.todoStore.get(stores.todo.todoId, todoContext, stores.now)?.status).toBe('expired')
      } else {
        expect(stores.todoStore.claimForDispatch(stores.todo.todoId, todoContext, stores.now + 1)?.status).toBe('dispatching')
        if (lifecycle === 'consumed') expect(stores.todoStore.markConsumed(stores.todo.todoId, todoContext, stores.now + 2)).toBe(true)
      }
      getDbConnection(temp.db).prepare(`UPDATE deferred_approval_notifications SET authorization_epoch=?,expires_at=?
        WHERE todo_id=?`).run(scope.authorizationEpoch - 1, stores.now - 1, stores.todo.todoId)

      expect(delivery.classifyReplyTarget(target)).toBe('known')
      temp.db.close()
      temp.cleanup()
    }
  )

  it.each([
    ['identity mismatch', { ...scope, identityKey: 'other-chat' }],
    ['owner mismatch', { ...scope, ownerId: 'other-owner' }],
    ['authorization epoch mismatch', { ...scope, authorizationEpoch: 9 }]
  ])('does not redeliver for %s', async (_label, wrongScope) => {
    const temp = createTempDatabase('approval-notification-scope-')
    const stores = seed(temp.db)
    const adapter = { send: vi.fn().mockRejectedValue(new Error('offline')) }
    const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter, allocateShortCode: () => '03', audit: vi.fn() })
    await delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId, ...scope, rule: stores.todo.rule, ...safeContent })
    await expect(delivery.retryForAuthenticatedInbound({ ...wrongScope, now: stores.now + 1 })).resolves.toEqual([])
    expect(adapter.send).toHaveBeenCalledTimes(1)
    temp.db.close()
    temp.cleanup()
  })

  it('does not disclose an existing notification state through createAndSend for a mismatched scope', async () => {
    const temp = createTempDatabase('approval-notification-create-scope-')
    const stores = seed(temp.db)
    const adapter = { send: vi.fn().mockResolvedValue({ messageId: 'feishu-message' }) }
    const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter, allocateShortCode: () => '05', audit: vi.fn() })
    await delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
      ...scope, rule: stores.todo.rule, ...safeContent })
    await expect(delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId,
      ...scope, channel: 'wechat', rule: stores.todo.rule, ...safeContent })).resolves.toEqual({ state: 'not_ready' })
    expect(adapter.send).toHaveBeenCalledTimes(1)
    temp.db.close()
    temp.cleanup()
  })

  it('does not retry after todo TTL and never extends its expiry', async () => {
    const temp = createTempDatabase('approval-notification-ttl-')
    const stores = seed(temp.db)
    const adapter = { send: vi.fn().mockRejectedValue(new Error('offline')) }
    const delivery = createDeferredApprovalNotificationDelivery({ db: temp.db, todoStore: stores.todoStore,
      intentStore: stores.intentStore, adapter, allocateShortCode: () => '04', audit: vi.fn() })
    await delivery.createAndSend({ todoId: stores.todo.todoId, invocationId: stores.todo.invocationId, ...scope, rule: stores.todo.rule, ...safeContent })
    await expect(delivery.retryForAuthenticatedInbound({ ...scope, now: stores.todo.expiresAt })).resolves.toEqual([])
    expect(adapter.send).toHaveBeenCalledTimes(1)
    expect(stores.todoStore.get(stores.todo.todoId, { ...scope, originSessionId: stores.todo.originSessionId, rule: stores.todo.rule }, stores.todo.expiresAt)?.expiresAt).toBe(stores.todo.expiresAt)
    temp.db.close()
    temp.cleanup()
  })
})
