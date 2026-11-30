import type {
  CacheKey,
  DecisionCacheEntry,
  ExecutionLane,
  OriginInfo
} from '../../src/shared/confirmation/types'
import { getDbConnection, type AppDatabase } from '../database'
import { logAgentEvent } from '../agentLogger/agentLogger'
import { SqliteDecisionCache, canonicalKeyJson } from './sqliteDecisionCache'
import { getSecurityAuditLog, type AuditSink } from './audit'

export interface AuditedDecisionCacheDeps {
  cache: {
    lookup: (key: CacheKey, lane?: ExecutionLane | '*') => DecisionCacheEntry | null
    record: (entry: DecisionCacheEntry) => void
    clear: (key: CacheKey) => number
    clearAll?: () => number
    clearAllSession: () => number
    expireDormant: (now?: number) => number
  }
  audit: AuditSink
  sessionId: string
  lane: ExecutionLane
  origin?: OriginInfo
}

/**
 * 带审计的决策缓存（执行链路侧）：把所有 cache.* 事件（hit/write/clear/expire-dormant/generation-reset）
 * 落安全审计日志，与"写缓存在执行链路"同侧（§5.6-4/§5.6-5）。
 */
export class AuditedDecisionCache {
  constructor(private readonly deps: AuditedDecisionCacheDeps) {}

  lookup(key: CacheKey, lane?: ExecutionLane | '*'): DecisionCacheEntry | null {
    const entry = this.deps.cache.lookup(key, lane ?? this.deps.lane)
    if (entry) {
      this.deps.audit.record({
        ts: Date.now(),
        event: 'cache.hit',
        lane: this.deps.lane,
        sessionId: this.deps.sessionId,
        origin: this.deps.origin,
        cacheKey: canonicalKeyJson(key),
        actor: 'system'
      })
    }
    return entry
  }

  record(entry: DecisionCacheEntry): void {
    this.deps.cache.record(entry)
    this.deps.audit.record({
      ts: Date.now(),
      event: 'cache.write',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      origin: this.deps.origin,
      cacheKey: canonicalKeyJson(entry.key),
      memoryTier: entry.scope,
      actor: entry.source === 'migration' ? 'migration' : 'user'
    })
  }

  clear(key: CacheKey): number {
    const n = this.deps.cache.clear(key)
    this.deps.audit.record({
      ts: Date.now(),
      event: 'cache.clear',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      cacheKey: canonicalKeyJson(key),
      actor: 'user'
    })
    return n
  }

  clearAll(): number {
    const n = this.deps.cache.clearAll?.() ?? 0
    this.deps.audit.record({
      ts: Date.now(),
      event: 'cache.clear',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      cacheKey: '*',
      reason: 'clear-all',
      actor: 'user'
    })
    return n
  }

  clearAllSession(): number {
    const n = this.deps.cache.clearAllSession()
    this.deps.audit.record({
      ts: Date.now(),
      event: 'cache.generation-reset',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      actor: 'system'
    })
    return n
  }

  expireDormant(now = Date.now()): number {
    const n = this.deps.cache.expireDormant(now)
    if (n > 0) {
      this.deps.audit.record({
        ts: Date.now(),
        event: 'cache.expire-dormant',
        lane: this.deps.lane,
        sessionId: this.deps.sessionId,
        actor: 'system'
      })
    }
    return n
  }
}

export interface CacheMaintenanceResult {
  sessionCleared: number
  dormantCleared: number
}

/**
 * 应用启动时的缓存维护（§5.3）：清空会话级条目（等价内存态"进程消亡即失效"），
 * 并清理过期/休眠条目。由调用方在启动流程中调用一次；会话删除时对目标会话清空
 * 会话级条目（`cache.clearLane('*', 'session')`）。
 */
export function runStartupCacheCleanup(cache: {
  clearAllSession: () => number
  expireDormant: (now?: number) => number
}): CacheMaintenanceResult {
  const sessionCleared = cache.clearAllSession()
  const dormantCleared = cache.expireDormant()
  return { sessionCleared, dormantCleared }
}

export function clearSessionScope(cache: Pick<SqliteDecisionCache, 'clearLane'>): number {
  return cache.clearLane('*', 'session')
}

function auditedCache(db: AppDatabase, sessionId: string, lane: ExecutionLane): AuditedDecisionCache {
  return new AuditedDecisionCache({
    cache: new SqliteDecisionCache(getDbConnection(db)),
    audit: getSecurityAuditLog(),
    sessionId,
    lane
  })
}

/** 应用启动：清空会话级条目（等价内存态"进程消亡即失效"）+ 过期/休眠清理。失败不阻塞启动。 */
export function runStartupDecisionCacheCleanup(db: AppDatabase): CacheMaintenanceResult | null {
  try {
    const result = runStartupCacheCleanup(auditedCache(db, 'startup', 'desktop'))
    logAgentEvent('info', 'confirmation.cache.startup_cleanup', {
      sessionCleared: result.sessionCleared,
      dormantCleared: result.dormantCleared
    })
    return result
  } catch (e) {
    logAgentEvent('warn', 'confirmation.cache.startup_cleanup_failed', {
      message: e instanceof Error ? e.message : String(e)
    })
    return null
  }
}

/**
 * 会话删除：清空会话级 decision_cache 条目。
 * scope=session 即"进程级"语义（decision_cache 无 sessionId 维度），按 §5.3 既有语义整体清除。
 */
export function clearDecisionCacheOnSessionDelete(db: AppDatabase, sessionId: string): number {
  const cleared = auditedCache(db, sessionId, 'desktop').clearAllSession()
  if (cleared > 0) {
    logAgentEvent('info', 'confirmation.cache.session_scope_cleared', { sessionId, cleared })
  }
  return cleared
}
