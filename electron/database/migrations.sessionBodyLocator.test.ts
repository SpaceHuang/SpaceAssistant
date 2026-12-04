import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { createSession } from './operations'
import { createTempDatabase } from './testHelpers'
import { getDbConnection } from './sqliteStore'
import { runMigrations } from './migrations'
import { DB_SCHEMA_VERSION, SCHEMA_META_KEYS } from './schema'
import { appendSqliteAgentHistoryBatchInTransaction } from './agentHistoryStorage'

describe('session body locator schema v117+', () => {
  const databases: ReturnType<typeof createTempDatabase>[] = []
  afterEach(() => { for (const database of databases.splice(0)) database.cleanup() })

  it('creates rebuildable locator state and advances its fence for canonical History writes', () => {
    const database = createTempDatabase('session-body-locator-migration-')
    databases.push(database)
    const session = createSession(database.db, { name: 'locator migration' })
    const conn = getDbConnection(database.db)
    appendSqliteAgentHistoryBatchInTransaction(conn, [{ invocationId: 'pre-migration-history', turnId: 'legacy-turn', sequence: 1,
      schemaVersion: 1, eventId: 'pre-migration-event', idempotencyKey: 'pre-migration-event', kind: 'invocation-context-committed',
      payload: { messages: [{ id: 'pre-migration-message', role: 'assistant', content: 'retained canonical history', timestamp: 1 }] } }], 0,
    { sessionId: session.id })
    conn.prepare('UPDATE schema_meta SET value=? WHERE key=?').run('115', SCHEMA_META_KEYS.schemaVersion)

    runMigrations(conn)

    expect(DB_SCHEMA_VERSION).toBeGreaterThanOrEqual(127)
    expect(conn.prepare('SELECT value FROM schema_meta WHERE key=?').get(SCHEMA_META_KEYS.schemaVersion)).toEqual({ value: String(DB_SCHEMA_VERSION) })
    expect(conn.prepare('SELECT payload_json FROM agent_history_events WHERE event_id=?').get('pre-migration-event'))
      .toMatchObject({ payload_json: expect.stringContaining('retained canonical history') })
    const initial = conn.prepare('SELECT source_revision,status,checkpoint_json FROM session_body_source_state WHERE session_id=?')
      .get(session.id) as { source_revision: number; status: string; checkpoint_json: string | null }
    expect(initial).toMatchObject({ status: 'pending', checkpoint_json: null })
    expect(initial.source_revision).toBeGreaterThanOrEqual(0)
    expect(conn.prepare('SELECT terminal_source_revision,terminal_reducer_spec_version FROM session_body_source_state WHERE session_id=?')
      .get(session.id)).toEqual({ terminal_source_revision: null, terminal_reducer_spec_version: null })

    appendSqliteAgentHistoryBatchInTransaction(conn, [{ invocationId: 'locator-write-invocation', turnId: 'turn', sequence: 1,
      schemaVersion: 1, eventId: 'locator-write-event', idempotencyKey: 'locator-write-event', kind: 'invocation-context-committed',
      payload: { messages: [{ id: 'locator-message', role: 'assistant', content: 'body', timestamp: 1 }] } }], 0,
    { sessionId: session.id })
    const afterWrite = conn.prepare('SELECT source_revision,status,checkpoint_json FROM session_body_source_state WHERE session_id=?')
      .get(session.id) as { source_revision: number; status: string; checkpoint_json: string | null }
    expect(afterWrite.source_revision).toBeGreaterThan(initial.source_revision)
    expect(afterWrite).toMatchObject({ status: 'pending', checkpoint_json: null })

    conn.prepare(`INSERT INTO session_projection_cache(session_id,scope_key,payload_generation,source_identity_json,payload_digest,
      validated_range_json,inline_payload,blob_locator,blob_byte_length,updated_at) VALUES(?,?,?,?,?,'{}','{}',NULL,NULL,1)`)
      .run(session.id, 'paged-body-v1', 'generation-a', '{}', 'a'.repeat(64))
    conn.prepare(`INSERT INTO session_projection_blob_references(session_id,scope_key,payload_generation,locator,byte_length,payload_digest,kind)
      VALUES(?,?,?,?,?,?,?)`).run(session.id, 'paged-body-v1', 'generation-a', 'projection-00000000-0000-4000-8000-000000000001.blob',
        12, 'b'.repeat(64), 'body-block')
    conn.prepare('DELETE FROM session_projection_cache WHERE session_id=? AND scope_key=?').run(session.id, 'paged-body-v1')
    expect(conn.prepare('SELECT 1 FROM session_projection_blob_references WHERE session_id=?').get(session.id)).toBeUndefined()
  })

  it('advances sparse compatibility databases while installing only triggers whose source tables exist', () => {
    const conn = new DatabaseSync(':memory:')
    conn.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta(key,value) VALUES ('schema_version','115');`)

    runMigrations(conn)

    expect(conn.prepare('SELECT value FROM schema_meta WHERE key=?').get(SCHEMA_META_KEYS.schemaVersion))
      .toEqual({ value: String(DB_SCHEMA_VERSION) })
    expect(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_message_body_locator'").get())
      .toBeDefined()
    expect(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='bump_session_body_source_after_history_insert'").get())
      .toBeUndefined()
    conn.close()
  })

  it('adds rejection markers when upgrading an existing v116 locator table', () => {
    const conn = new DatabaseSync(':memory:')
    conn.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO schema_meta(key,value) VALUES ('schema_version','116');
      CREATE TABLE session_body_source_state (
        session_id TEXT PRIMARY KEY NOT NULL, source_revision INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending', checkpoint_json TEXT, updated_at INTEGER NOT NULL
      );`)

    runMigrations(conn)

    expect(conn.prepare('SELECT value FROM schema_meta WHERE key=?').get(SCHEMA_META_KEYS.schemaVersion))
      .toEqual({ value: String(DB_SCHEMA_VERSION) })
    const columns = conn.prepare('PRAGMA table_info(session_body_source_state)').all() as Array<{ name: string }>
    expect(columns.map(({ name }) => name)).toContain('terminal_source_revision')
    expect(columns.map(({ name }) => name)).toContain('terminal_reducer_spec_version')
    conn.close()
  })

  it('repairs duplicate active sync targets and installs uniqueness on target rather than receiver', () => {
    const database = createTempDatabase('runtime-trigger-sync-target-migration-')
    databases.push(database)
    const conn = getDbConnection(database.db)
    conn.exec(`DROP INDEX idx_runtime_triggers_active_sync_target;
      DROP INDEX idx_runtime_triggers_waiting_process_source;
      CREATE UNIQUE INDEX idx_runtime_triggers_active_sync_target ON runtime_triggers(receiver_session_id)
        WHERE state IN ('waiting','matched') AND json_extract(definition_json,'$.condition.type')='session_steps'
          AND json_extract(definition_json,'$.condition.mode')='sync';`)
    const insert = conn.prepare(`INSERT INTO runtime_triggers(id,owner_session_id,receiver_session_id,client_key,definition_json,state,created_at,expires_at,attempts,revision,updated_at)
      VALUES(?,?,?,?,?,'waiting',1,100000,0,1,1)`)
    const definition = (target: string) => JSON.stringify({ version: 1, condition: { type: 'session_steps', targetSessionId: target,
      origin: 'registration', threshold: 1, mode: 'sync', pauseTimeoutMs: 1000, onPauseTimeout: 'continue' }, sourceBaseline: {} })
    insert.run('sync-a-keep', 'owner', 'receiver-a', 'key-a', definition('target-shared'))
    insert.run('sync-z-duplicate', 'owner', 'receiver-b', 'key-b', definition('target-shared'))
    conn.prepare('UPDATE schema_meta SET value=? WHERE key=?').run('122', SCHEMA_META_KEYS.schemaVersion)

    runMigrations(conn)

    expect(conn.prepare('SELECT state,result_json FROM runtime_triggers WHERE id=?').get('sync-a-keep')).toMatchObject({ state: 'waiting' })
    expect(conn.prepare('SELECT state,result_json FROM runtime_triggers WHERE id=?').get('sync-z-duplicate')).toMatchObject({
      state: 'failed', result_json: expect.stringContaining('sync-target-duplicate-migration')
    })
    expect(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_runtime_triggers_waiting_process_source'").get()).toBeDefined()
    const insertActive = (id: string, receiver: string, target: string) => conn.prepare(`INSERT INTO runtime_triggers(
      id,owner_session_id,receiver_session_id,client_key,definition_json,state,created_at,expires_at,attempts,revision,updated_at
      ) VALUES(?,?,?,? ,?,'waiting',2,100000,0,1,2)`).run(id, 'owner', receiver, id, definition(target))
    expect(() => insertActive('sync-target-collision', 'receiver-c', 'target-shared')).toThrow()
    expect(() => insertActive('sync-different-target-same-receiver', 'receiver-a', 'target-other')).not.toThrow()
  })
})
