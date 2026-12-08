import { randomUUID } from 'node:crypto'
import type { DeferredTodo, DeferredTodoStatus } from '../../src/shared/confirmation/deferredTodo'
import { getDbConnection, type AppDatabase } from '../database/sqliteStore'
import { appendRemoteTrackEvent, applyRemoteTrackLifecycleEvent } from '../database/remoteTrackStore'
import { recordRemoteTrackRuntimeDiagnostic } from '../database/remoteTrackRuntimeDiagnosticStore'
import { runInTransaction } from '../database/transaction'
import { readImPolicySnapshot } from './imPolicyStore'

export const DEFAULT_DEFERRED_TODO_TTL_MS = 24 * 60 * 60_000
export const DEFAULT_DEFERRED_TODO_SESSION_LIMIT = 5
export const DEFAULT_DEFERRED_TODO_IDENTITY_LIMIT = 10

export interface DeferredTodoCapacityLimits {
  sessionLimit?: number
  identityLimit?: number
}

export type DeferredTodoRecord = DeferredTodo & {
  channel: 'feishu' | 'wechat'
  identityKey: string
  ownerId: string
  authorizationEpoch: number
  rule: { ruleId: string; factsHash: string }
  checkpointId?: string
  checkpointWorkflowRevision?: number
  createdAt: number
  expiresAt: number
  updatedAt: number
}

export type DeferredTodoAuthorization = {
  channel: 'feishu' | 'wechat'
  identityKey: string
  ownerId: string
  authorizationEpoch: number
  originSessionId: string
  rule: { ruleId: string; factsHash: string }
}

export type CreateDeferredTodoInput = Omit<DeferredTodoRecord, 'todoId' | 'status' | 'expiresAt' | 'updatedAt'> & {
  todoId?: string
  status?: 'pending'
  expiresAt?: number
  ttlMs?: number
  updatedAt?: number
}

type TodoRow = {
  todo_id: string; invocation_id: string; channel: 'feishu' | 'wechat'; identity_key: string; owner_id: string
  authorization_epoch: number; rule_id: string; facts_hash: string; workflow_id: string; task_id: string; step_id: string
  plan_revision: number; origin_session_id: string; track_id: string | null; state: DeferredTodoStatus; created_at: number; expires_at: number; updated_at: number
  policy_behavior_version: string | null; policy_revision: number | null; policy_epoch: number | null
  checkpoint_id: string | null; checkpoint_workflow_revision: number | null
}

function rowToTodo(row: TodoRow): DeferredTodoRecord {
  return {
    todoId: row.todo_id, ...(row.track_id ? { trackId: row.track_id } : {}), invocationId: row.invocation_id, channel: row.channel, identityKey: row.identity_key,
    ownerId: row.owner_id, authorizationEpoch: row.authorization_epoch, rule: { ruleId: row.rule_id, factsHash: row.facts_hash },
    workflowId: row.workflow_id, taskId: row.task_id, stepId: row.step_id, planRevision: row.plan_revision,
    originSessionId: row.origin_session_id,
    ...(row.policy_behavior_version !== null ? { policyBehaviorVersion: row.policy_behavior_version } : {}),
    ...(row.policy_revision !== null ? { policyRevision: row.policy_revision } : {}),
    ...(row.policy_epoch !== null ? { policyEpoch: row.policy_epoch } : {}),
    ...(row.checkpoint_id !== null ? { checkpointId: row.checkpoint_id } : {}),
    ...(row.checkpoint_workflow_revision !== null ? { checkpointWorkflowRevision: row.checkpoint_workflow_revision } : {}),
    status: row.state, createdAt: row.created_at, expiresAt: row.expires_at,
    updatedAt: row.updated_at
  }
}

const TODO_COLUMNS = `todo_id,invocation_id,channel,identity_key,owner_id,authorization_epoch,rule_id,facts_hash,
  workflow_id,task_id,step_id,plan_revision,origin_session_id,state,created_at,expires_at,updated_at,track_id,
  policy_behavior_version,policy_revision,policy_epoch,checkpoint_id,checkpoint_workflow_revision`

function isAuthorized(todo: DeferredTodoRecord, context: DeferredTodoAuthorization): boolean {
  return todo.channel === context.channel && todo.identityKey === context.identityKey && todo.ownerId === context.ownerId
    && todo.authorizationEpoch === context.authorizationEpoch && todo.originSessionId === context.originSessionId
    && todo.rule.ruleId === context.rule.ruleId
    && todo.rule.factsHash === context.rule.factsHash
}

function validateCreate(input: CreateDeferredTodoInput, expiresAt: number): void {
  const required = [input.todoId, input.invocationId, input.identityKey, input.ownerId, input.rule.ruleId, input.rule.factsHash,
    input.workflowId, input.taskId, input.stepId, input.originSessionId]
  if (required.some((value) => typeof value !== 'string' || value.trim().length === 0)) {
    throw new TypeError('DEFERRED_TODO_IDENTITY_REQUIRED')
  }
  if (!Number.isInteger(input.authorizationEpoch) || input.authorizationEpoch <= 0) {
    throw new TypeError('DEFERRED_TODO_AUTHORIZATION_EPOCH_REQUIRED')
  }
  if (!Number.isInteger(input.planRevision) || input.planRevision <= 0) throw new TypeError('DEFERRED_TODO_PLAN_REVISION_REQUIRED')
  if (input.status !== undefined && input.status !== 'pending') throw new TypeError('DEFERRED_TODO_MUST_START_PENDING')
  if (input.trackId !== undefined && !input.trackId.trim()) throw new TypeError('DEFERRED_TODO_TRACK_ID_INVALID')
  if (!Number.isFinite(input.createdAt) || !Number.isFinite(expiresAt) || expiresAt <= input.createdAt) {
    throw new TypeError('DEFERRED_TODO_TTL_INVALID')
  }
}

export function createDeferredTodoStore(db: AppDatabase, options: { capacity?: unknown; capacityLimits?: DeferredTodoCapacityLimits } = {}) {
  const sessionLimit = options.capacityLimits?.sessionLimit ?? DEFAULT_DEFERRED_TODO_SESSION_LIMIT
  const identityLimit = options.capacityLimits?.identityLimit ?? DEFAULT_DEFERRED_TODO_IDENTITY_LIMIT
  // 压缩换入会整体替换底层 DatabaseSync：连接必须每函数入口现取，禁止工厂期捕获进闭包
  const liveConn = () => getDbConnection(db)

  function find(todoId: string): DeferredTodoRecord | null {
    const conn = liveConn()
    const row = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE todo_id=?`).get(todoId) as TodoRow | undefined
    return row ? rowToTodo(row) : null
  }

  function findByInvocation(invocationId: string): DeferredTodoRecord | null {
    const conn = liveConn()
    const row = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE invocation_id=?`).get(invocationId) as TodoRow | undefined
    return row ? rowToTodo(row) : null
  }

  function isTaskControlRecoveryPending(todo: DeferredTodoRecord): boolean {
    const conn = liveConn()
    const row = conn.prepare(`SELECT 1 FROM im_task_control_operations WHERE session_id=? AND owner_id=? AND workflow_id=? AND task_id=?
      AND state IN ('requested','reconciliation_required') LIMIT 1`)
      .get(todo.originSessionId, todo.ownerId, todo.workflowId, todo.taskId)
    return row !== undefined
  }

  function transition(todoId: string, from: DeferredTodoStatus, to: DeferredTodoStatus, now: number): boolean {
    const conn = liveConn()
    const linked = conn.prepare('SELECT track_id FROM deferred_todos WHERE todo_id=?').get(todoId) as { track_id: string | null } | undefined
    const changed = to === 'invalidated'
      ? conn.prepare('UPDATE deferred_todos SET state=?,policy_behavior_version=NULL,updated_at=? WHERE todo_id=? AND state=?')
          .run(to, now, todoId, from)
      : conn.prepare('UPDATE deferred_todos SET state=?,updated_at=? WHERE todo_id=? AND state=?')
          .run(to, now, todoId, from)
    if (Number(changed.changes) === 1) {
      if (linked?.track_id) {
        conn.prepare(`INSERT INTO remote_track_children(track_id,child_kind,child_id,state,updated_at)
          VALUES(?,'async-todo',?,?,?) ON CONFLICT(track_id,child_kind,child_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`)
          .run(linked.track_id, todoId, to, now)
        conn.prepare('UPDATE remote_tracks SET version=version+1,updated_at=? WHERE track_id=?').run(now, linked.track_id)
        if (from === 'pending' && to === 'dispatching') {
          const track = conn.prepare('SELECT state FROM remote_tracks WHERE track_id=?').get(linked.track_id) as { state: string }
          if (track.state === 'waiting-async-approval') {
            const transition = applyRemoteTrackLifecycleEvent(db, { trackId: linked.track_id,
              eventId: `event:track:${linked.track_id}:todo:${todoId}:resume-accepted`,
              idempotencyKey: `track:${linked.track_id}:todo:${todoId}:resume-accepted`, occurredAt: now,
              event: { type: 'resume-accepted' } })
            if (transition.rejected) throw new Error(`DEFERRED_TODO_TRACK_RESUME_REJECTED:${transition.rejected}`)
          }
        }
      }
      db.save()
    }
    return Number(changed.changes) === 1
  }

  function tryCreate(input: CreateDeferredTodoInput): { ok: true; todo: DeferredTodoRecord; duplicate: boolean } | { ok: false; reason: 'session_limit' | 'identity_limit' } {
      const expiresAt = input.expiresAt ?? input.createdAt + (input.ttlMs ?? DEFAULT_DEFERRED_TODO_TTL_MS)
      validateCreate(input, expiresAt)
      const conn = liveConn()
      let result: { ok: true; todo: DeferredTodoRecord; duplicate: boolean } | { ok: false; reason: 'session_limit' | 'identity_limit' }
      try {
        result = runInTransaction(conn, () => {
        const now = input.updatedAt ?? input.createdAt
        conn.prepare("UPDATE deferred_todos SET state='expired',updated_at=? WHERE state='pending' AND expires_at<=?").run(now, now)
        const prior = findByInvocation(input.invocationId)
        if (prior) {
          const sameBinding = prior.channel === input.channel && prior.identityKey === input.identityKey && prior.ownerId === input.ownerId
            && prior.authorizationEpoch === input.authorizationEpoch && prior.rule.ruleId === input.rule.ruleId
            && prior.rule.factsHash === input.rule.factsHash && prior.workflowId === input.workflowId && prior.taskId === input.taskId
            && prior.stepId === input.stepId && prior.planRevision === input.planRevision && prior.originSessionId === input.originSessionId
            && prior.trackId === input.trackId
          if (!sameBinding) throw new Error('DEFERRED_TODO_INVOCATION_BINDING_CONFLICT')
          return { ok: true as const, todo: prior, duplicate: true }
        }
        const sessionCount = conn.prepare(`SELECT COUNT(*) AS count FROM deferred_todos
          WHERE origin_session_id=? AND identity_key=? AND state IN ('pending','dispatching') AND expires_at>?`)
          .get(input.originSessionId, input.identityKey, now) as { count: number }
        if (sessionCount.count >= sessionLimit) return { ok: false as const, reason: 'session_limit' as const }
        const identityCount = conn.prepare(`SELECT COUNT(*) AS count FROM deferred_todos
          WHERE identity_key=? AND state IN ('pending','dispatching') AND expires_at>?`)
          .get(input.identityKey, now) as { count: number }
        if (identityCount.count >= identityLimit) return { ok: false as const, reason: 'identity_limit' as const }
        const todoId = input.todoId || randomUUID()
        let policyFence: { policyBehaviorVersion: string; policyRevision: number; policyEpoch: number } | undefined
        const hasSharedPolicy = conn.prepare("SELECT 1 FROM policy_behavior_snapshots WHERE domain='im'").get() !== undefined
        if (hasSharedPolicy) {
          const snapshot = readImPolicySnapshot(conn, { supportedBehaviorVersions: ['im-v1.6', 'im-standard-v2'] })
          const epoch = conn.prepare("SELECT epoch FROM policy_authorization_epochs WHERE domain='im'").get() as { epoch: number } | undefined
          if (!epoch || !Number.isSafeInteger(epoch.epoch) || epoch.epoch < 0) throw new Error('IM_POLICY_EPOCH_INVALID')
          policyFence = { policyBehaviorVersion: snapshot.policyBehaviorVersion,
            policyRevision: snapshot.revision, policyEpoch: epoch.epoch }
        }
        conn.prepare(`INSERT INTO deferred_todos(${TODO_COLUMNS}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          todoId, input.invocationId, input.channel, input.identityKey, input.ownerId, input.authorizationEpoch,
          input.rule.ruleId, input.rule.factsHash, input.workflowId, input.taskId, input.stepId, input.planRevision,
          input.originSessionId, 'pending', input.createdAt, expiresAt, now, input.trackId ?? null,
          policyFence?.policyBehaviorVersion ?? null, policyFence?.policyRevision ?? null, policyFence?.policyEpoch ?? null,
          input.checkpointId ?? null, input.checkpointWorkflowRevision ?? null
        )
        if (input.trackId) {
          const track = conn.prepare('SELECT state FROM remote_tracks WHERE track_id=?').get(input.trackId) as { state: string } | undefined
          if (!track || ['completed', 'cancelled', 'expired', 'failed'].includes(track.state)) throw new Error('DEFERRED_TODO_TRACK_NOT_ACTIVE')
          conn.prepare(`INSERT INTO remote_track_children(track_id,child_kind,child_id,state,updated_at)
            VALUES(?,'async-todo',?,'pending',?) ON CONFLICT(track_id,child_kind,child_id) DO UPDATE SET state=excluded.state,updated_at=excluded.updated_at`)
            .run(input.trackId, todoId, now)
          conn.prepare('UPDATE remote_tracks SET version=version+1,updated_at=? WHERE track_id=?').run(now, input.trackId)
          appendRemoteTrackEvent(db, { eventId: `event:track:${input.trackId}:todo:${todoId}:linked`, trackId: input.trackId,
            eventKind: 'track.async_todo.linked', idempotencyKey: `track:${input.trackId}:todo:${todoId}:linked`,
            occurredAt: now, payload: { todoId, invocationId: input.invocationId } })
          const transitionState = (type: 'execution-started' | 'async-approval-pending') => {
            const transition = applyRemoteTrackLifecycleEvent(db, { trackId: input.trackId!,
              eventId: `event:track:${input.trackId}:todo:${todoId}:${type}`,
              idempotencyKey: `track:${input.trackId}:todo:${todoId}:${type}`, occurredAt: now, event: { type } })
            if (transition.rejected) throw new Error(`DEFERRED_TODO_TRACK_LIFECYCLE_REJECTED:${transition.rejected}`)
            return transition.state
          }
          let trackState = track.state
          if (trackState === 'open' || trackState === 'resuming') trackState = transitionState('execution-started')
          if (trackState === 'processing') transitionState('async-approval-pending')
        }
        return { ok: true as const, todo: find(todoId)!, duplicate: false }
        })
      } catch (error) {
        if (input.trackId) {
          const track = conn.prepare('SELECT channel,root_message_id FROM remote_tracks WHERE track_id=?').get(input.trackId) as
            { channel: 'wechat' | 'feishu'; root_message_id: string } | undefined
          if (track) {
            try { recordRemoteTrackRuntimeDiagnostic(db, { channel: track.channel, platformMessageId: track.root_message_id,
              eventKind: 'track-association-write-failed', reasonCode: 'turn-association-write-failed', occurredAt: input.updatedAt ?? input.createdAt }) }
            catch { /* retain the original todo transaction error */ }
          }
        }
        throw error
      }
      if (result.ok && !result.duplicate) db.save()
      return result
  }

  return {
    tryCreate,
    create(input: CreateDeferredTodoInput): { ok: true; todo: DeferredTodoRecord; duplicate: boolean } {
      const result = tryCreate(input)
      if (!result.ok) throw new Error(`DEFERRED_TODO_CAPACITY_EXCEEDED:${result.reason}`)
      return result
    },
    setCheckpoint(invocationId: string, checkpoint: { checkpointId: string; workflowRevision: number }, now = Date.now()): boolean {
      const changed = liveConn().prepare(
        'UPDATE deferred_todos SET checkpoint_id=?,checkpoint_workflow_revision=?,updated_at=? WHERE invocation_id=?'
      ).run(checkpoint.checkpointId, checkpoint.workflowRevision, now, invocationId)
      if (Number(changed.changes) === 1) db.save()
      return Number(changed.changes) === 1
    },
    authorizeResume(invocationId: string): boolean {
      const row = liveConn().prepare(
        "SELECT 1 FROM deferred_todos WHERE invocation_id=? AND checkpoint_id IS NOT NULL AND state IN ('pending','dispatching')"
      ).get(invocationId)
      return row !== undefined
    },
    findByInvocation,

    get(todoId: string, context: DeferredTodoAuthorization, now = Date.now()): DeferredTodoRecord | null {
      const todo = find(todoId)
      if (!todo || !isAuthorized(todo, context)) return null
      if (todo.status === 'pending' && todo.expiresAt <= now) transition(todoId, 'pending', 'expired', now)
      return find(todoId)
    },

    getByInvocation(invocationId: string, context: DeferredTodoAuthorization, now = Date.now()): DeferredTodoRecord | null {
      const todo = findByInvocation(invocationId)
      return todo ? this.get(todo.todoId, context, now) : null
    },

    listInvalidatedByPolicyChange(channel: 'feishu' | 'wechat'): DeferredTodoRecord[] {
      const rows = liveConn().prepare(`SELECT todo_id FROM deferred_todos
        WHERE channel=? AND state='invalidated'
          AND policy_behavior_version IS NOT NULL AND policy_revision IS NOT NULL AND policy_epoch IS NOT NULL
        ORDER BY created_at,todo_id`).all(channel) as Array<{ todo_id: string }>
      return rows.map(({ todo_id }) => find(todo_id)).filter((todo): todo is DeferredTodoRecord => todo !== null)
    },

    completePolicyInvalidation(todoId: string, now = Date.now()): boolean {
      const changed = liveConn().prepare("UPDATE deferred_todos SET state='expired',updated_at=? WHERE todo_id=? AND state='invalidated'")
        .run(now, todoId)
      if (Number(changed.changes) === 1) db.save()
      return Number(changed.changes) === 1
    },

    claimForDispatch(todoId: string, context: DeferredTodoAuthorization, now = Date.now()): DeferredTodoRecord | null {
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const todo = this.get(todoId, context, now)
        if (!todo || todo.status !== 'pending') return null
        if (isTaskControlRecoveryPending(todo)) return null
        if (!transition(todoId, 'pending', 'dispatching', now)) return null
        return find(todoId)
      })
    },

    markConsumed(todoId: string, context: DeferredTodoAuthorization, now = Date.now()): boolean {
      const todo = this.get(todoId, context, now)
      if (!todo || todo.status !== 'dispatching') return false
      return transition(todoId, 'dispatching', 'consumed', now)
    },

    /**
     * final-check outcome: reopen only the stable FRESH_APPROVAL_REQUIRED known-not-dispatched case.
     * The resume coordinator then re-enters current IM policy and replaces the stale owner notice.
     * Boundary coverage: deferredResumeCoordinator.test.ts and deferredImBundleRuntime.test.ts.
     */
    requeueConsumedAfterPolicyChange(todoId: string, now = Date.now()): boolean {
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const todo = find(todoId)
        if (!todo || todo.status !== 'consumed') return false
        const updated = conn.prepare("UPDATE deferred_todos SET state='invalidated',updated_at=? WHERE todo_id=? AND state='consumed'")
          .run(now, todoId)
        if (Number(updated.changes) !== 1) return false
        if (todo.trackId) {
          conn.prepare(`UPDATE remote_track_children SET state='invalidated',updated_at=?
            WHERE track_id=? AND child_kind='async-todo' AND child_id=?`).run(now, todo.trackId, todoId)
          conn.prepare('UPDATE remote_tracks SET version=version+1,updated_at=? WHERE track_id=?').run(now, todo.trackId)
        }
        db.save()
        return true
      })
    },

    invalidate(todoId: string, now = Date.now()): boolean {
      return transition(todoId, 'pending', 'invalidated', now)
    },

    /** Restore a todo invalidated by an IM policy commit only after a caller has re-evaluated its facts. */
    rebindAfterPolicyChange(todoId: string, previous: DeferredTodoAuthorization,
      nextRule: { ruleId: string; factsHash: string }, now = Date.now()): DeferredTodoRecord | null {
      if (![nextRule.ruleId, nextRule.factsHash].every((value) => typeof value === 'string' && value.trim())) return null
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const todo = find(todoId)
        if (!todo || todo.status !== 'invalidated' || !isAuthorized(todo, previous) || todo.expiresAt <= now ||
          !todo.policyBehaviorVersion || typeof todo.policyRevision !== 'number' || !Number.isSafeInteger(todo.policyRevision) ||
          typeof todo.policyEpoch !== 'number' || !Number.isSafeInteger(todo.policyEpoch)) return null
        const snapshot = readImPolicySnapshot(conn, { supportedBehaviorVersions: ['im-v1.6', 'im-standard-v2'] })
        const epoch = conn.prepare("SELECT epoch FROM policy_authorization_epochs WHERE domain='im'").get() as { epoch?: number } | undefined
        if (!epoch || typeof epoch.epoch !== 'number' || !Number.isSafeInteger(epoch.epoch) || snapshot.revision <= todo.policyRevision ||
          !Number.isSafeInteger(snapshot.revision) || snapshot.policyBehaviorVersion.trim() === '') return null
        const changed = conn.prepare(`UPDATE deferred_todos SET state='pending',rule_id=?,facts_hash=?,policy_behavior_version=?,
          policy_revision=?,policy_epoch=?,updated_at=? WHERE todo_id=? AND state='invalidated' AND rule_id=? AND facts_hash=?`)
          .run(nextRule.ruleId, nextRule.factsHash, snapshot.policyBehaviorVersion, snapshot.revision, epoch.epoch,
            now, todoId, previous.rule.ruleId, previous.rule.factsHash)
        if (Number(changed.changes) !== 1) return null
        if (todo.trackId) {
          conn.prepare(`UPDATE remote_track_children SET state='pending',updated_at=?
            WHERE track_id=? AND child_kind='async-todo' AND child_id=?`).run(now, todo.trackId, todoId)
          conn.prepare('UPDATE remote_tracks SET version=version+1,updated_at=? WHERE track_id=?').run(now, todo.trackId)
        }
        db.save()
        return find(todoId)
      })
    },

    invalidateDispatching(todoId: string, now = Date.now()): boolean {
      return transition(todoId, 'dispatching', 'invalidated', now)
    },

    invalidateByScope(scope: { channel: 'feishu' | 'wechat'; identityKey: string; ownerId: string; originSessionId: string }, now = Date.now()): { invalidatedTodoIds: string[]; dispatchingTodoIds: string[] } {
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const rows = conn.prepare(`SELECT todo_id,state FROM deferred_todos WHERE channel=? AND identity_key=? AND owner_id=?
          AND origin_session_id=? AND state IN ('pending','dispatching') ORDER BY created_at,todo_id`)
          .all(scope.channel, scope.identityKey, scope.ownerId, scope.originSessionId) as Array<{ todo_id: string; state: 'pending' | 'dispatching' }>
        const invalidatedTodoIds: string[] = []
        const dispatchingTodoIds: string[] = []
        for (const row of rows) {
          if (row.state === 'dispatching') dispatchingTodoIds.push(row.todo_id)
          else if (transition(row.todo_id, 'pending', 'invalidated', now)) invalidatedTodoIds.push(row.todo_id)
        }
        return { invalidatedTodoIds, dispatchingTodoIds }
      })
    },

    invalidateAssociated(input: {
      originSessionId: string; workflowId: string; taskId: string; throughPlanRevision: number; now?: number
    }): { invalidatedTodoIds: string[]; dispatchingTodoIds: string[] } {
      const now = input.now ?? Date.now()
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const rows = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE origin_session_id=? AND workflow_id=? AND task_id=?
          AND plan_revision<=? AND state IN ('pending','dispatching') ORDER BY created_at,todo_id`)
          .all(input.originSessionId, input.workflowId, input.taskId, input.throughPlanRevision) as TodoRow[]
        const invalidatedTodoIds: string[] = []
        const dispatchingTodoIds: string[] = []
        for (const row of rows) {
          if (row.state === 'dispatching') {
            dispatchingTodoIds.push(row.todo_id)
          } else if (transition(row.todo_id, 'pending', 'invalidated', now)) {
            invalidatedTodoIds.push(row.todo_id)
          }
        }
        return { invalidatedTodoIds, dispatchingTodoIds }
      })
    },

    invalidateOlderAuthorizationEpochs(channel: 'feishu' | 'wechat', currentEpoch: number, now = Date.now()): { invalidatedTodoIds: string[]; dispatchingTodoIds: string[] } {
      if (!Number.isSafeInteger(currentEpoch) || currentEpoch <= 0) throw new TypeError('REMOTE_AUTHORIZATION_EPOCH_INVALID')
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const rows = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE channel=? AND authorization_epoch<?
          AND state IN ('pending','dispatching') ORDER BY created_at,todo_id`).all(channel, currentEpoch) as TodoRow[]
        const invalidatedTodoIds: string[] = []
        const dispatchingTodoIds: string[] = []
        for (const row of rows) {
          if (row.state === 'dispatching') dispatchingTodoIds.push(row.todo_id)
          else if (transition(row.todo_id, 'pending', 'invalidated', now)) invalidatedTodoIds.push(row.todo_id)
        }
        return { invalidatedTodoIds, dispatchingTodoIds }
      })
    },

    invalidateByOriginSession(originSessionId: string, now = Date.now()): { invalidatedTodoIds: string[]; dispatchingTodoIds: string[] } {
      if (!originSessionId.trim()) throw new TypeError('DEFERRED_TODO_SESSION_REQUIRED')
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const rows = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE origin_session_id=? AND state IN ('pending','dispatching') ORDER BY created_at,todo_id`)
          .all(originSessionId) as TodoRow[]
        const invalidatedTodoIds: string[] = []
        const dispatchingTodoIds: string[] = []
        for (const row of rows) {
          if (row.state === 'dispatching') dispatchingTodoIds.push(row.todo_id)
          else if (transition(row.todo_id, 'pending', 'invalidated', now)) invalidatedTodoIds.push(row.todo_id)
        }
        return { invalidatedTodoIds, dispatchingTodoIds }
      })
    },

    invalidateByInvocations(invocationIds: readonly string[], now = Date.now()): { invalidatedInvocationIds: string[]; dispatchingTodoIds: string[] } {
      const uniqueIds = [...new Set(invocationIds.filter((id) => typeof id === 'string' && id.trim()))]
      if (uniqueIds.length === 0) return { invalidatedInvocationIds: [], dispatchingTodoIds: [] }
      const conn = liveConn()
      return runInTransaction(conn, () => {
        const placeholders = uniqueIds.map(() => '?').join(',')
        const rows = conn.prepare(`SELECT ${TODO_COLUMNS} FROM deferred_todos WHERE invocation_id IN (${placeholders}) AND state IN ('pending','dispatching') ORDER BY created_at,todo_id`)
          .all(...uniqueIds) as TodoRow[]
        const invalidatedInvocationIds: string[] = []
        const dispatchingTodoIds: string[] = []
        for (const row of rows) {
          if (row.state === 'dispatching') dispatchingTodoIds.push(row.todo_id)
          else if (transition(row.todo_id, 'pending', 'invalidated', now)) invalidatedInvocationIds.push(row.invocation_id)
        }
        return { invalidatedInvocationIds, dispatchingTodoIds }
      })
    },

    expireDue(now = Date.now()): number {
      const conn = liveConn()
      const rows = conn.prepare(`SELECT todo_id FROM deferred_todos WHERE state='pending' AND expires_at<=?`).all(now) as Array<{ todo_id: string }>
      let expired = 0
      for (const row of rows) if (transition(row.todo_id, 'pending', 'expired', now)) expired += 1
      return expired
    },

    defaultExpiresAt(createdAt: number, ttlMs = DEFAULT_DEFERRED_TODO_TTL_MS): number {
      if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('DEFERRED_TODO_TTL_INVALID')
      return createdAt + ttlMs
    }
  }
}
