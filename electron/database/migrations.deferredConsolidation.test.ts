import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { runMigrations } from './migrations'
import { DB_SCHEMA_VERSION } from './schema'
import { openSqliteDatabase } from './sqliteStore'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function seedV127Tables(conn: DatabaseSync): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', '127');

    CREATE TABLE IF NOT EXISTS deferred_todos (
      todo_id TEXT PRIMARY KEY NOT NULL,
      invocation_id TEXT NOT NULL UNIQUE,
      channel TEXT NOT NULL,
      identity_key TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      authorization_epoch INTEGER NOT NULL,
      rule_id TEXT NOT NULL,
      facts_hash TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      origin_session_id TEXT NOT NULL,
      track_id TEXT,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      policy_behavior_version TEXT,
      policy_revision INTEGER,
      policy_epoch INTEGER
    );

    CREATE TABLE IF NOT EXISTS deferred_todo_capacity_reservations (
      reservation_id TEXT PRIMARY KEY NOT NULL,
      invocation_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      identity_key TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS security_action_intents (
      invocation_id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      plan_revision INTEGER NOT NULL,
      envelope_invocation_id TEXT NOT NULL,
      todo_id TEXT,
      checkpoint_id TEXT,
      checkpoint_workflow_revision INTEGER,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS security_action_intent_outbox (
      outbox_id TEXT PRIMARY KEY NOT NULL,
      invocation_id TEXT NOT NULL,
      action TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deferred_execution_results (
      todo_id TEXT PRIMARY KEY NOT NULL,
      invocation_id TEXT NOT NULL UNIQUE,
      dispatch_key TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL,
      result_json TEXT,
      dispatch_started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deferred_completion_outbox (
      outbox_id TEXT PRIMARY KEY NOT NULL,
      todo_id TEXT NOT NULL UNIQUE,
      invocation_id TEXT NOT NULL UNIQUE,
      dispatch_key TEXT NOT NULL,
      result_json TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS policy_deferred_todos (
      todo_id TEXT PRIMARY KEY NOT NULL,
      domain TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `)
}

describe('migrations v127 -> v128 deferred approval table consolidation', () => {
  it('creates pre-migration backup file before upgrading an on-disk v127 database', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-mig-bak-'))
    tempDirs.push(dir)
    const dbPath = path.join(dir, 'spaceassistant-data.db')
    const rawConn = new DatabaseSync(dbPath)
    seedV127Tables(rawConn)
    rawConn.prepare(`INSERT INTO deferred_todos(
      todo_id,invocation_id,channel,identity_key,owner_id,authorization_epoch,rule_id,facts_hash,
      workflow_id,task_id,step_id,plan_revision,origin_session_id,state,created_at,expires_at,updated_at
    ) VALUES('todo-1','inv-1','feishu','id-1','owner-1',1,'rule-1','hash-1','wf-1','task-1','step-1',1,'sess-1','pending',100,999999,100)`).run()
    rawConn.close()

    const db = openSqliteDatabase(dbPath)
    db.close()

    const backupPath = `${dbPath}.bak-pre-v127`
    expect(fs.existsSync(backupPath)).toBe(true)
    const backupConn = new DatabaseSync(backupPath)
    expect((backupConn.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value: string }).value).toBe('127')
    expect(backupConn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='security_action_intents'").get()).toBeDefined()
    backupConn.close()
  })

  it('losslessly migrates checkpoint and outbox state into 7 consolidated tables', () => {
    const conn = new DatabaseSync(':memory:')
    seedV127Tables(conn)
    conn.prepare(`INSERT INTO deferred_todos(
      todo_id,invocation_id,channel,identity_key,owner_id,authorization_epoch,rule_id,facts_hash,
      workflow_id,task_id,step_id,plan_revision,origin_session_id,state,created_at,expires_at,updated_at
    ) VALUES('todo-1','inv-1','feishu','id-1','owner-1',1,'rule-1','hash-1','wf-1','task-1','step-1',1,'sess-1','pending',100,999999,100)`).run()
    conn.prepare(`INSERT INTO security_action_intents(
      invocation_id,session_id,workflow_id,task_id,step_id,plan_revision,envelope_invocation_id,todo_id,checkpoint_id,checkpoint_workflow_revision,state,created_at,updated_at
    ) VALUES('inv-1','sess-1','wf-1','task-1','step-1',1,'inv-1','todo-1','ckpt-1',3,'checkpoint_committed',100,110)`).run()
    conn.prepare(`INSERT INTO deferred_execution_results(
      todo_id,invocation_id,dispatch_key,state,result_json,dispatch_started_at,updated_at
    ) VALUES('todo-1','inv-1','dk-1','completion_outboxed','{"ok":true}',100,120)`).run()
    conn.prepare(`INSERT INTO deferred_completion_outbox(
      outbox_id,todo_id,invocation_id,dispatch_key,result_json,state,created_at,updated_at
    ) VALUES('ob-1','todo-1','inv-1','dk-1','{"ok":true}','pending',120,120)`).run()
    conn.prepare(`INSERT INTO policy_deferred_todos(todo_id,domain,status) VALUES('todo-1','im','invalidated')`).run()

    runMigrations(conn)

    expect(DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(128)
    const ver = conn.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value: string }
    expect(Number(ver.value)).toBeGreaterThanOrEqual(128)

    const todo = conn.prepare('SELECT checkpoint_id,checkpoint_workflow_revision,state FROM deferred_todos WHERE todo_id=?').get('todo-1') as {
      checkpoint_id: string | null; checkpoint_workflow_revision: number | null; state: string
    }
    expect(todo).toEqual({ checkpoint_id: 'ckpt-1', checkpoint_workflow_revision: 3, state: 'invalidated' })

    const execRes = conn.prepare('SELECT outbox_state FROM deferred_execution_results WHERE todo_id=?').get('todo-1') as { outbox_state: string | null }
    expect(execRes.outbox_state).toBe('pending')

    for (const retired of [
      'deferred_todo_capacity_reservations',
      'security_action_intents',
      'security_action_intent_outbox',
      'deferred_completion_outbox',
      'policy_deferred_todos'
    ]) {
      expect(conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(retired)).toBeUndefined()
    }
    conn.close()
  })

  it('rolls back entire v127 -> v128 migration on mid-migration exception leaving v127 intact', () => {
    const conn = new DatabaseSync(':memory:')
    seedV127Tables(conn)
    conn.prepare(`INSERT INTO deferred_todos(
      todo_id,invocation_id,channel,identity_key,owner_id,authorization_epoch,rule_id,facts_hash,
      workflow_id,task_id,step_id,plan_revision,origin_session_id,state,created_at,expires_at,updated_at
    ) VALUES('todo-1','inv-1','feishu','id-1','owner-1',1,'rule-1','hash-1','wf-1','task-1','step-1',1,'sess-1','pending',100,999999,100)`).run()
    conn.prepare(`INSERT INTO security_action_intents(
      invocation_id,session_id,workflow_id,task_id,step_id,plan_revision,envelope_invocation_id,todo_id,checkpoint_id,checkpoint_workflow_revision,state,created_at,updated_at
    ) VALUES('inv-1','sess-1','wf-1','task-1','step-1',1,'inv-1','todo-1','ckpt-1',3,'checkpoint_committed',100,110)`).run()
    conn.exec(`CREATE TRIGGER abort_v128_backfill BEFORE UPDATE ON deferred_todos
      BEGIN SELECT RAISE(ABORT, 'simulated-v128-failure'); END;`)

    expect(() => runMigrations(conn)).toThrow(/simulated-v128-failure/)

    const ver = conn.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value: string }
    expect(ver.value).toBe('127')
    expect(conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='security_action_intents'").get()).toBeDefined()
    conn.close()
  })
})
