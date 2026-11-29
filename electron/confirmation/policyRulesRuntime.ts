import { createHash } from 'node:crypto'
import type { ExecutionLane, PolicyRule } from '../../src/shared/confirmation/types'
import { DEFAULT_POLICY_RULES } from '../../src/shared/policy/defaultRules'
import {
  DEFAULT_POLICY_PACKAGES,
  normalizePolicyPackages,
  resolvePolicyRules,
  resolveImPolicyRulesForVersion,
  isPolicyPackage,
  validateRuleOverride,
  type PolicyPackage,
  type PolicyPackageMap
} from '../../src/shared/policy/policyPackages'
import { intersectPolicyRulesWithFloor } from '../../src/shared/policy/policyFloor'
import { getConfigValue, setConfigValue, type AppDatabase, getDbConnection } from '../database'
import { PolicyRuleStore } from './policyRuleStore'
import { readImPolicySnapshot, readPolicyBehaviorSnapshot } from './imPolicyStore'

/** 套餐映射持久化 key（configs 表 key-value，JSON）。 */
export const POLICY_PACKAGES_CONFIG_KEY = 'config.policyPackages'
/** 安全审计保留天数持久化 key（默认 180，设置页可调，§5.6-1）。 */
export const SECURITY_AUDIT_RETENTION_CONFIG_KEY = 'config.securityAuditRetentionDays'
/** 被「不启用」的系统保护规则 id 集合持久化 key（可切换的禁止类规则，§7）。 */
export const DISABLED_POLICY_RULE_IDS_CONFIG_KEY = 'config.disabledPolicyRuleIds'

export const DEFAULT_SECURITY_AUDIT_RETENTION_DAYS = 180

function desktopSnapshot(db: AppDatabase): import('./imPolicyStore').PolicyBehaviorSnapshot | null {
  try {
    return readPolicyBehaviorSnapshot(getDbConnection(db), 'desktop', { supportedBehaviorVersions: ['desktop-v1'] })
  } catch { return null }
}

export function readPolicyPackages(db: AppDatabase): PolicyPackageMap {
  const raw = getConfigValue(db, POLICY_PACKAGES_CONFIG_KEY)
  let normalized = { ...DEFAULT_POLICY_PACKAGES }
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      normalized = normalizePolicyPackages(parsed)
      // M2 告警（评审低项）：伪造/不可用档位被收敛 standard 时留痕（shared 模块无日志依赖，告警在装配侧落）
      for (const lane of ['desktop', 'wechat', 'feishu', 'automation'] as const) {
        if (parsed[lane] !== undefined && parsed[lane] !== normalized[lane]) {
          void import('../agentLogger/agentLogger').then((m) =>
            m.logAgentEvent('warn', 'policy.package.normalized', {
              detail: `policy package for lane ${lane} normalized: ${String(parsed[lane])} -> ${normalized[lane]}`,
              timestamp: Date.now()
            })
          )
        }
      }
    } catch { /* invalid legacy package config falls back to defaults */ }
  }
  const snapshot = desktopSnapshot(db)
  if (snapshot && isPolicyPackage(snapshot.snapshot.selectedPackage)) normalized.desktop = snapshot.snapshot.selectedPackage
  return normalized
}

export function readDesktopPolicyRevision(db: AppDatabase): number {
  return desktopSnapshot(db)?.revision ?? 0
}

export function readDesktopPolicyOverrides(db: AppDatabase): Array<{ ruleId: string; action: PolicyRule['action'] }> {
  const snapshot = desktopSnapshot(db)
  const raw = snapshot?.snapshot.ruleOverrides
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
  return Object.entries(raw).flatMap(([ruleId, action]) => {
    const validation = validateRuleOverride(DEFAULT_POLICY_RULES, ruleId, action, 'desktop')
    return validation.ok ? [{ ruleId, action: action as PolicyRule['action'] }] : []
  })
}

export function readDesktopMigratedLegacyDisabledRuleIds(db: AppDatabase): string[] {
  const snapshot = desktopSnapshot(db)?.snapshot.migratedLegacyDisabledRuleIds
  if (!Array.isArray(snapshot)) return []
  const known = new Set(DEFAULT_POLICY_RULES.map((rule) => rule.id))
  return [...new Set(snapshot.filter((id): id is string => typeof id === 'string' && known.has(id)))]
}

export function writePolicyPackages(db: AppDatabase, packages: PolicyPackageMap): void {
  setConfigValue(db, POLICY_PACKAGES_CONFIG_KEY, JSON.stringify(packages))
}

export function readSecurityAuditRetentionDays(db: AppDatabase): number {
  const raw = getConfigValue(db, SECURITY_AUDIT_RETENTION_CONFIG_KEY)
  const n = raw ? Number(raw) : Number.NaN
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SECURITY_AUDIT_RETENTION_DAYS
}

export function writeSecurityAuditRetentionDays(db: AppDatabase, days: number): void {
  setConfigValue(db, SECURITY_AUDIT_RETENTION_CONFIG_KEY, String(Math.floor(days)))
}

/** 读取被「不启用」（关闭）的系统保护规则 id 集合；缺省为空数组。 */
export function readDisabledPolicyRuleIds(db: AppDatabase): string[] {
  const raw = getConfigValue(db, DISABLED_POLICY_RULE_IDS_CONFIG_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((v): v is string => typeof v === 'string')
  } catch {
    return []
  }
}

/** 写回被「不启用」的系统保护规则 id 集合（去重、保序）。 */
export function writeDisabledPolicyRuleIds(db: AppDatabase, ids: string[]): void {
  const nonToggleableLockedIds = new Set(DEFAULT_POLICY_RULES.filter((rule) => rule.locked && rule.action !== 'deny').map((rule) => rule.id))
  const uniq = Array.from(new Set(ids)).filter((id) => !nonToggleableLockedIds.has(id))
  setConfigValue(db, DISABLED_POLICY_RULE_IDS_CONFIG_KEY, JSON.stringify(uniq))
}

/**
 * 按链路加载生效规则集 + 当前档位（toolCallGate 装配 deps.transform 用）。
 * desktop standard 的「自动」变换在此生效；恒等 lane（standard 无变换）返回 DEFAULT_POLICY_RULES 引用。
 */
/** 规则来源（P3：审计能回答「我设的 allow 为什么没生效」）。 */
export type PolicyRuleOriginSource = 'builtin' | 'package' | 'user-override' | 'migration'

export interface PolicyRuleOrigin {
  source: PolicyRuleOriginSource
  /** 被遮蔽规则的痕迹（哪条被哪条盖住）。 */
  shadowed?: Array<{ source: PolicyRuleOriginSource }>
}

/**
 * policy stage: resolve the persisted shared IM snapshot for both decision trace and production
 * ingress/exposure loaders. Callers are resolveEffectivePolicyRulesWithOrigin/loadLanePolicyContext;
 * boundary coverage lives in policyRulesRuntime.test.ts (snapshot writer → loader → ingress guard).
 */
function imSnapshotContext(db: AppDatabase, lane: 'wechat' | 'feishu'):
  | { rules: PolicyRule[]; origins: Record<string, PolicyRuleOrigin>; pkg: PolicyPackage }
  | null {
  try {
    const snapshot = readImPolicySnapshot(getDbConnection(db), { supportedBehaviorVersions: ['im-v1.6', 'im-standard-v2'] })
    if (snapshot.policyBehaviorVersion !== 'im-v1.6' && snapshot.policyBehaviorVersion !== 'im-standard-v2') return null
    const legacyPackages = snapshot.snapshot.legacySelectedPackages && typeof snapshot.snapshot.legacySelectedPackages === 'object' &&
      !Array.isArray(snapshot.snapshot.legacySelectedPackages)
      ? snapshot.snapshot.legacySelectedPackages as Record<string, unknown> : {}
    const pkg = isPolicyPackage(snapshot.snapshot.selectedPackage)
      ? snapshot.snapshot.selectedPackage
      : isPolicyPackage(legacyPackages[lane]) ? legacyPackages[lane] as PolicyPackage : 'standard'
    const rawOverrides = snapshot.snapshot.ruleOverrides
    const overrides = rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
      ? rawOverrides as Record<string, unknown> : {}
    const validatedOverrides = Object.entries(overrides).flatMap(([ruleId, action]) => {
      const validation = validateRuleOverride(DEFAULT_POLICY_RULES, ruleId, action, lane)
      return validation.ok ? [{ ruleId, action: action as PolicyRule['action'] }] : []
    })
    const packageRules = snapshot.policyBehaviorVersion === 'im-standard-v2'
      ? resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg, rules: DEFAULT_POLICY_RULES })
      : resolvePolicyRules({ lane, packages: { ...DEFAULT_POLICY_PACKAGES, [lane]: pkg }, overrides: [], rules: DEFAULT_POLICY_RULES })
    const activeOverrideIds = new Set(pkg === 'custom' ? validatedOverrides.map(({ ruleId }) => ruleId) : [])
    // Resolve from the frozen package rules and apply custom actions only while custom is selected.
    // Always create a lane-local array before annotating actions; DEFAULT_POLICY_RULES is shared.
    const resolved = resolvePolicyRules({ lane, packages: { ...DEFAULT_POLICY_PACKAGES, [lane]: 'custom' },
      overrides: pkg === 'custom' ? validatedOverrides : [], rules: packageRules })
    const rules: PolicyRule[] = resolved.map((rule): PolicyRule => activeOverrideIds.has(rule.id)
      ? { ...rule, userOverride: true as const } : rule)
    const baseById = new Map(DEFAULT_POLICY_RULES.map((rule) => [rule.id, rule]))
    const origins: Record<string, PolicyRuleOrigin> = {}
    for (const rule of rules) {
      if (activeOverrideIds.has(rule.id)) origins[rule.id] = { source: 'user-override', shadowed: [{ source: 'builtin' }] }
      else if (baseById.get(rule.id)?.action !== rule.action) origins[rule.id] = { source: 'package', shadowed: [{ source: 'builtin' }] }
      else origins[rule.id] = { source: 'builtin' }
    }
    return { rules, origins, pkg }
  } catch {
    return null
  }
}

/**
 * 带来源的生效规则解析（P3）：规则集与 loadEffectivePolicyRules 同判，
 * 额外携带每条生效规则的来源维度与被遮蔽痕迹。
 * （合并适配：回答者由动作派生后不再有 answererKind 套餐约束，standard 恒等快路径全 lane 一致。）
 */
export function resolveEffectivePolicyRulesWithOrigin(
  db: AppDatabase,
  lane: ExecutionLane
): { rules: PolicyRule[]; origins: Record<string, PolicyRuleOrigin>; disabledRuleIds: string[] } {
  const origins: Record<string, PolicyRuleOrigin> = {}
  if (lane === 'desktop') {
    const snapshot = desktopSnapshot(db)
    if (snapshot) {
      const rawOverrides = snapshot.snapshot.ruleOverrides && typeof snapshot.snapshot.ruleOverrides === 'object' && !Array.isArray(snapshot.snapshot.ruleOverrides)
        ? snapshot.snapshot.ruleOverrides as Record<string, unknown> : {}
      const overrides = Object.entries(rawOverrides).flatMap(([ruleId, action]) => {
        const validation = validateRuleOverride(DEFAULT_POLICY_RULES, ruleId, action, 'desktop')
        return validation.ok ? [{ ruleId, action: action as PolicyRule['action'] }] : []
      })
      const pkg = isPolicyPackage(snapshot.snapshot.selectedPackage) ? snapshot.snapshot.selectedPackage : 'standard'
      const rules = resolvePolicyRules({ lane, packages: { desktop: pkg }, overrides: pkg === 'custom' ? overrides : [], rules: DEFAULT_POLICY_RULES })
      for (const rule of rules) origins[rule.id] = overrides.some((override) => override.ruleId === rule.id) && pkg === 'custom'
        ? { source: 'user-override' } : { source: 'builtin' }
      return { rules, origins, disabledRuleIds: [] }
    }
  }
  if (lane === 'wechat' || lane === 'feishu') {
    const context = imSnapshotContext(db, lane)
    if (context) return { rules: context.rules, origins: context.origins, disabledRuleIds: [] }
  }
  const packages = readPolicyPackages(db)
  const pkg = packages[lane] ?? 'standard'
  const baseRules = DEFAULT_POLICY_RULES
  const overrides = pkg === 'custom' ? new PolicyRuleStore(getDbConnection(db)).listOverrides() : []
  const resolved = resolvePolicyRules({ lane, packages, overrides, rules: baseRules })
  const overrideById = new Map(overrides.map((o) => [o.ruleId, o]))
  const baseById = new Map(baseRules.map((r) => [r.id, r]))
  const resolvedWithUserOverrides = overrides.length === 0
    ? resolved
    : resolved.map((rule) => overrideById.has(rule.id) ? { ...rule, userOverride: true as const } : rule)
  for (const rule of resolvedWithUserOverrides) {
    const override = overrideById.get(rule.id)
    if (override) {
      origins[rule.id] = { source: 'user-override', shadowed: [{ source: 'builtin' }] }
    } else if (baseById.get(rule.id)?.action !== rule.action) {
      // 档位范围条目（scope-*，S1 偏差 15）改变了默认动作来源
      origins[rule.id] = { source: 'package', shadowed: [{ source: 'builtin' }] }
    } else {
      origins[rule.id] = { source: 'builtin' }
    }
  }
  return { rules: resolvedWithUserOverrides, origins, disabledRuleIds: [] }
}

export function resolveEffectiveLanePackage(db: AppDatabase, lane: ExecutionLane): PolicyPackage {
  if (lane === 'desktop') {
    const snapshot = desktopSnapshot(db)
    if (snapshot && isPolicyPackage(snapshot.snapshot.selectedPackage)) return snapshot.snapshot.selectedPackage
  }
  if (lane === 'wechat' || lane === 'feishu') {
    try {
      const snapshot = readImPolicySnapshot(getDbConnection(db), { supportedBehaviorVersions: ['im-v1.6', 'im-standard-v2'] })
      if (snapshot.policyBehaviorVersion === 'im-standard-v2') {
        return isPolicyPackage(snapshot.snapshot.selectedPackage) ? snapshot.snapshot.selectedPackage : 'standard'
      }
    } catch { /* fall back to legacy package map */ }
  }
  return readPolicyPackages(db)[lane] ?? 'standard'
}

export function readCurrentPolicyBinding(db: AppDatabase, lane: ExecutionLane): { domain: 'desktop' | 'im'; policyBehaviorVersion: string; revision: number; epoch: number } | undefined {
  if (lane === 'automation') return undefined
  const domain: 'desktop' | 'im' = lane === 'wechat' || lane === 'feishu' ? 'im' : 'desktop'
  try {
    const conn = getDbConnection(db)
    const snapshot = readPolicyBehaviorSnapshot(conn, domain, {
      supportedBehaviorVersions: domain === 'im' ? ['im-v1.6', 'im-standard-v2'] : ['desktop-v1']
    })
    const epochRow = conn.prepare('SELECT epoch FROM policy_authorization_epochs WHERE domain=?').get(domain) as { epoch: number } | undefined
    if (!epochRow || !Number.isSafeInteger(epochRow.epoch)) return undefined
    return { domain, policyBehaviorVersion: snapshot.policyBehaviorVersion, revision: snapshot.revision, epoch: epochRow.epoch }
  } catch {
    return undefined
  }
}

export function resolveLanePolicyAuthorization(
  db: AppDatabase,
  lane: ExecutionLane,
  options?: { parentFloor?: PolicyRule[]; explicitLanePackage?: PolicyPackage }
): {
  effectiveRules: PolicyRule[]
  lanePackage: PolicyPackage
  policyOrigins: Record<string, PolicyRuleOrigin>
  disabledRuleIds: string[]
  policyBinding?: { domain: 'desktop' | 'im'; policyBehaviorVersion: string; revision: number; epoch: number }
  authorizationVersion: string
} {
  const origin = resolveEffectivePolicyRulesWithOrigin(db, lane)
  const effectiveRules = options?.parentFloor
    ? intersectPolicyRulesWithFloor(origin.rules, options.parentFloor)
    : origin.rules
  const lanePackage = options?.explicitLanePackage ?? resolveEffectiveLanePackage(db, lane)
  const policyBinding = readCurrentPolicyBinding(db, lane)
  const authorizationVersion = createHash('sha256').update(JSON.stringify({
    effectiveRules,
    lanePackage,
    policyOrigins: origin.origins,
    policyBinding
  })).digest('hex')
  return {
    effectiveRules,
    lanePackage,
    policyOrigins: origin.origins,
    disabledRuleIds: origin.disabledRuleIds,
    ...(policyBinding ? { policyBinding } : {}),
    authorizationVersion
  }
}

export function loadLanePolicyContext(db: AppDatabase, lane: ExecutionLane): { rules: PolicyRule[]; pkg: PolicyPackage } {
  return {
    rules: resolveEffectivePolicyRulesWithOrigin(db, lane).rules,
    pkg: resolveEffectiveLanePackage(db, lane)
  }
}

/**
 * 按链路加载生效规则集：统一委托给 resolveEffectivePolicyRulesWithOrigin（单一规则读取源）。
 */
export function loadEffectivePolicyRules(db: AppDatabase, lane: ExecutionLane): PolicyRule[] {
  return resolveEffectivePolicyRulesWithOrigin(db, lane).rules
}

/** 设置页展示用：默认规则 + 当前覆盖合并视图（overridden 标记）。 */
export function listPolicyRulesWithOverrides(db: AppDatabase): Array<{
  rule: PolicyRule
  overridden: boolean
  overrideAction?: PolicyRule['action']
}> {
  const overrides = new PolicyRuleStore(getDbConnection(db)).listOverrides()
  const byId = new Map(overrides.map((o) => [o.ruleId, o]))
  return DEFAULT_POLICY_RULES.map((rule) => {
    const o = byId.get(rule.id)
    return o
      ? { rule: { ...rule, action: o.action }, overridden: true, overrideAction: o.action }
      : { rule, overridden: false }
  })
}

export type { PolicyPackage, PolicyPackageMap }
