export const CURRENT_SCHEMA_VERSION = 1

import type { BrowserDependencyToolError } from './browserTypes'
import type { AppLocale } from './locale'
import { getBuiltinToolMetadata } from './builtinToolMetadata'
import { WIKI_VOCABULARY_PREFIX } from './wikiConstants'

export type { AppLocale }

export type MessageRole = 'user' | 'assistant' | 'system'

export type MessageStatus = 'sending' | 'sent' | 'queued' | 'streaming' | 'completed' | 'failed' | 'cancelled'

/** Host verified source identity for a persisted cross-session input; never inferred from message text. */
export type AgentSessionInputSource = Readonly<{
  version: 1
  kind: 'agent-session'
  ownerSessionId: string
  requestId: string
  targetSessionId: string
  messageId: string
  payloadSha256: string
  authorizationBinding: Readonly<Record<string, unknown>>
  executionApproval?: Readonly<Record<string, unknown>>
  admission?: Readonly<Record<string, unknown>>
}>
export type AgentSessionExecutionApproval = Readonly<{
  version: 1
  originDigest: string
  decisionTraceRef: string
  permitRef: string
  ownerSessionId: string
  targetSessionId: string
  targetGeneration: string
  workDirProfileId: string
  requestId: string
  messageId: string
  queueScope: 'desktop'
  payloadDigest: string
  policyRevision: string
  authorizationGeneration: string
  runtimeGeneration: string
  approvedAt: number
}>
export type AgentSessionExecutionFinalCheckFacts = Readonly<{
  source: AgentSessionInputSource
  approval: AgentSessionExecutionApproval
  originDigest: string
  approvalDigest: string
  targetGeneration: string
}>
export type AgentInputNotExecutedReason = 'sender-revoked' | 'authorized-cancel' | 'target-unavailable' | 'policy-rejected' | 'start-failed'
export type AgentInputSettlement =
  | Readonly<{ kind: 'queued'; targetSessionId: string; messageId: string }>
  | Readonly<{ kind: 'claimed'; turnId: string; turnState: string }>
  | Readonly<{ kind: 'turn-terminal'; turnId: string; outcome: string; occurredAt: number }>
  | Readonly<{ kind: 'not-executed'; reason: AgentInputNotExecutedReason; occurredAt: number }>
  | Readonly<{ kind: 'source-gap' }>

export type ToolRiskLevel = 'low' | 'medium' | 'high'

export type ToolCallStatus = 'calling' | 'confirming' | 'executing' | 'completed' | 'failed' | 'rejected'


export interface ToolsConfig {
  enabled: boolean
  allowedTools: string[]
  deniedTools: string[]
  pythonPath: string
  scriptInterpreterPaths?: Partial<Record<'javascript' | 'typescript' | 'powershell', string>>
  scriptTimeout: number
  fileCheckpointingEnabled: boolean
  maxFileSnapshots: number
  grepTimeoutSec: number
  /** grep 是否搜索被 Git 忽略（.gitignore 等）的路径；默认 false。仅追加 --no-ignore-vcs，不解除敏感排除（R6） */
  grepSearchGitignored: boolean
  autoApproveMaxBytes?: number
  autoApproveMaxEditChars?: number
  /** 云端兼容开关：允许经交叉校验的 workdir-readonly 脚本声明免确认。默认关闭。 */
  allowDeclaredPathScopeScripts?: boolean
  /** MCP 工具延迟加载档位（FR5）。灰度计划：交付构建默认 'off'（= 现状全量注入），真机验收通过后单独提交切 'auto'（§9）。 */
  mcpDeferredLoading?: 'auto' | 'always' | 'off'
  /** auto 档 eager/deferred 判定的 schema 字节总量阈值（D4），默认 16 KiB；与既有单工具 schema 上限（MCP_TOOL_SCHEMA_MAX_BYTES）数值撞车但含义无关。 */
  mcpDeferredSchemaBudgetBytes?: number
}

/** MCP 延迟加载的默认判定阈值（FR5：16 KiB，见 mcpTypes.ts 单工具上限的消歧说明 §6.7）。 */
export const MCP_DEFERRED_SCHEMA_BUDGET_BYTES_DEFAULT = 16 * 1024

export const DEFAULT_TOOLS_CONFIG: ToolsConfig = {
  enabled: true,
  allowedTools: [],
  deniedTools: [],
  pythonPath: 'python',
  scriptInterpreterPaths: { javascript: 'node', typescript: 'node', powershell: '' },
  scriptTimeout: 300,
  fileCheckpointingEnabled: true,
  maxFileSnapshots: 100,
  grepTimeoutSec: 60,
  grepSearchGitignored: false,
  autoApproveMaxBytes: 256 * 1024,
  autoApproveMaxEditChars: 64 * 1024,
  // 应用决策（2026-10-02，真机验收遵循度 100% 后用户拍板）：默认恒定始终延迟（always 语义），
  // 设置页不提供三档选择；'off' 保留为配置级回退路径（mergeToolsConfig 可覆盖），auto 档机制保留但不暴露 UI
  mcpDeferredLoading: 'always'
}

export function mergeToolsConfig(partial?: Partial<ToolsConfig> | null): ToolsConfig {
  if (!partial || typeof partial !== 'object') return { ...DEFAULT_TOOLS_CONFIG }
  return { ...DEFAULT_TOOLS_CONFIG, ...partial }
}

export interface BrowserConfig {
  enabled: boolean
  env: 'LOCAL' | 'BROWSERBASE'
  allowedDomains: string[]
  trustedDomains: string[]
  allowHttp: boolean
  headless: boolean
  stagehandModel: string
  reuseActiveLlmProfile: boolean
  actionTimeoutSec: number
  idleTimeoutSec: number
  maxOutputChars: number
  maxInferencesPerRequest: number
  navigateRequiresConfirm: boolean
  actRequiresConfirm: boolean
  deniedActions: string[]
  allowRemoteSessions: boolean
  captureSubdir: string
  rateLimitEnabled: boolean
  rateLimitMinIntervalMs: number
  rateLimitPerMinute: number
  rateLimitPerHour: number
  rateLimitPerDomainPerMinute: number
  rateLimitMode: 'wait' | 'reject'
  rateLimitMaxWaitSec: number
  /** act 操作的会话级信任开关（默认 true） */
  actSessionTrustEnabled: boolean
  /** act 操作的持久化信任域名列表（跨会话生效） */
  actTrustedDomains: string[]
  /** act instruction 高风险关键词（命中则强制确认，不享受信任） */
  actHighRiskKeywords: string[]
}

export const DEFAULT_BROWSER_CONFIG: BrowserConfig = {
  enabled: true,
  env: 'LOCAL',
  allowedDomains: [],
  trustedDomains: [],
  allowHttp: true,
  headless: true,
  stagehandModel: '',
  reuseActiveLlmProfile: true,
  actionTimeoutSec: 90,
  idleTimeoutSec: 1800,
  maxOutputChars: 50000,
  maxInferencesPerRequest: 8,
  navigateRequiresConfirm: true,
  actRequiresConfirm: true,
  deniedActions: [],
  allowRemoteSessions: false,
  captureSubdir: 'browser-captures',
  rateLimitEnabled: true,
  rateLimitMinIntervalMs: 1000,
  rateLimitPerMinute: 20,
  rateLimitPerHour: 200,
  rateLimitPerDomainPerMinute: 10,
  rateLimitMode: 'wait',
  rateLimitMaxWaitSec: 30,
  actSessionTrustEnabled: true,
  actTrustedDomains: [],
  actHighRiskKeywords: [
    '支付', '付款', '转账', '结账',
    'checkout', 'pay', 'payment', 'transfer',
    '提交订单', '确认订单',
    'place order', 'submit order', 'confirm order',
    '删除', '移除', '清空',
    'delete', 'remove', 'clear', 'destroy',
    '登录', '登出', '注销',
    'login', 'logout', 'sign in', 'sign out', 'register', '注册',
    '上传', '下载', 'upload', 'download',
    '安装', '卸载', 'install', 'uninstall'
  ]
}

export function mergeBrowserConfig(partial?: Partial<BrowserConfig> | null): BrowserConfig {
  if (!partial || typeof partial !== 'object') return { ...DEFAULT_BROWSER_CONFIG }
  return {
    ...DEFAULT_BROWSER_CONFIG,
    ...partial,
    allowedDomains: Array.isArray(partial.allowedDomains)
      ? [...partial.allowedDomains]
      : DEFAULT_BROWSER_CONFIG.allowedDomains,
    trustedDomains: Array.isArray(partial.trustedDomains)
      ? [...partial.trustedDomains]
      : DEFAULT_BROWSER_CONFIG.trustedDomains,
    deniedActions: Array.isArray(partial.deniedActions)
      ? [...partial.deniedActions]
      : DEFAULT_BROWSER_CONFIG.deniedActions,
    rateLimitEnabled: partial.rateLimitEnabled ?? DEFAULT_BROWSER_CONFIG.rateLimitEnabled,
    rateLimitMinIntervalMs:
      partial.rateLimitMinIntervalMs ?? DEFAULT_BROWSER_CONFIG.rateLimitMinIntervalMs,
    rateLimitPerMinute: partial.rateLimitPerMinute ?? DEFAULT_BROWSER_CONFIG.rateLimitPerMinute,
    rateLimitPerHour: partial.rateLimitPerHour ?? DEFAULT_BROWSER_CONFIG.rateLimitPerHour,
    rateLimitPerDomainPerMinute:
      partial.rateLimitPerDomainPerMinute ?? DEFAULT_BROWSER_CONFIG.rateLimitPerDomainPerMinute,
    rateLimitMode: partial.rateLimitMode ?? DEFAULT_BROWSER_CONFIG.rateLimitMode,
    rateLimitMaxWaitSec: partial.rateLimitMaxWaitSec ?? DEFAULT_BROWSER_CONFIG.rateLimitMaxWaitSec,
    actSessionTrustEnabled:
      partial.actSessionTrustEnabled ?? DEFAULT_BROWSER_CONFIG.actSessionTrustEnabled,
    actTrustedDomains: Array.isArray(partial.actTrustedDomains)
      ? [...partial.actTrustedDomains]
      : DEFAULT_BROWSER_CONFIG.actTrustedDomains,
    actHighRiskKeywords: Array.isArray(partial.actHighRiskKeywords)
      ? [...partial.actHighRiskKeywords]
      : DEFAULT_BROWSER_CONFIG.actHighRiskKeywords
  }
}

export type ShellRuleDecision = 'allow' | 'deny' | 'ask'

export interface ShellRule {
  id: string
  pattern: string
  decision: ShellRuleDecision
  note?: string
}

export interface ShellSecurityHints {
  requiresRiskAck: boolean
  outsideWorkDirRisk: boolean
  warnings?: string[]
  scannedPaths?: string[]
  violationCodes?: string[]
  validatorId?: string
  denyType?: 'strong' | 'weak'
  securityWarning?: string
  /** 是否可在确认卡勾选「信任此命令」 */
  canTrust?: boolean
}

/** How trailing (post-fixed-prefix) argv tokens are authorized. */
export type TrustedShellTrailingArgv = 'plain-tokens' | 'exact'

/** Provenance of a trust entry (which channel/UI created it). */
export type TrustedShellSource = 'desktop' | 'im-feishu' | 'im-wechat' | 'manual'

/**
 * Status for entries that could not be stored in the structured (v2) form:
 * - `converted-pending-review`: a legacy prefix that parses to a simple command; kept for the
 *   user to re-confirm, but MUST NOT authorize skip until reviewed.
 * - `invalid`: legacy prefix containing metasyntax / not tokenizable; never authorizes.
 */
export type TrustedShellLegacyStatus = 'converted-pending-review' | 'invalid'

/**
 * Structured (schemaVersion 2) trusted shell command. Authorization is token-boundary based
 * (executable + fixedArgvPrefix), so `npm test` never authorizes `npm testing`.
 * Legacy v1 entries only carried `command` (a startsWith prefix); those are read but require
 * conversion + review before they can skip confirmation again.
 */
export interface TrustedShellCommand {
  id: string
  /** 2 = structured. Absent / 1 = legacy prefix entry. */
  schemaVersion?: number
  executable?: string
  fixedArgvPrefix?: string[]
  trailingArgv?: TrustedShellTrailingArgv
  source?: TrustedShellSource
  createdAt: number
  lastUsedAt?: number
  expired?: boolean
  legacyStatus?: TrustedShellLegacyStatus
  /** Legacy prefix / normalized display string (kept for read + UI rendering). */
  command?: string
}

export interface AutoApproveFallback {
  reason: string
  reasonCode: string
}

export type ShellOutputMode = 'plain' | 'terminal'

export interface ShellTerminalScrollback {
  serialized?: string
  ansiText?: string
  plainText?: string
  cols: number
  rows: number
  truncated?: boolean
}

export interface ShellConfig {
  enabled: boolean
  shellDefaultTimeoutSec: number
  executable?: string
  argsPrefix?: string[]
  rules?: ShellRule[]
  maxInlineOutputBytes?: number
  customSensitivePrefixes?: string[]
  /** plain：v1 纯文本；terminal：xterm + scrollback（默认） */
  outputMode?: ShellOutputMode
  trustedCommands?: TrustedShellCommand[]
}

export const DEFAULT_SHELL_CONFIG: ShellConfig = {
  enabled: true,
  shellDefaultTimeoutSec: 300,
  maxInlineOutputBytes: 102400,
  outputMode: 'terminal'
}

export function mergeShellConfig(partial?: Partial<ShellConfig> | null): ShellConfig {
  if (!partial || typeof partial !== 'object') return { ...DEFAULT_SHELL_CONFIG }
  return {
    ...DEFAULT_SHELL_CONFIG,
    ...partial,
    rules: Array.isArray(partial.rules) ? [...partial.rules] : partial.rules,
    argsPrefix: Array.isArray(partial.argsPrefix) ? [...partial.argsPrefix] : partial.argsPrefix,
    customSensitivePrefixes: Array.isArray(partial.customSensitivePrefixes)
      ? [...partial.customSensitivePrefixes]
      : partial.customSensitivePrefixes,
    // Keep raw trustedCommands here; runtime normalizes via shellCommandTrust.normalizeTrustedCommandList
    trustedCommands: Array.isArray(partial.trustedCommands)
      ? [...partial.trustedCommands]
      : partial.trustedCommands
  }
}

export interface SkillsRoutingConfig {
  /** llm：大模型路由（默认）；legacy：保留旧本地匹配（回滚用） */
  mode: 'llm' | 'legacy'
  /** 是否启用 LLM 路由（autoDetect 为 true 且 mode 为 llm 时生效） */
  enabled: boolean
  /** 可选：路由专用模型 name；空则与会话模型相同 */
  model?: string
  /** 路由上下文策略 */
  context: 'none' | 'last_user_turn' | 'last_n_turns'
  contextTurns?: number
  contextMaxChars?: number
  timeoutMs?: number
  /** 是否在 catalog 中附带 triggers（默认 false） */
  includeTriggersInCatalog?: boolean
}

export const DEFAULT_SKILLS_ROUTING_CONFIG: SkillsRoutingConfig = {
  mode: 'llm',
  enabled: true,
  context: 'last_user_turn',
  contextTurns: 2,
  contextMaxChars: 2000,
  timeoutMs: 15000,
  includeTriggersInCatalog: false
}

export function mergeSkillsRoutingConfig(partial?: Partial<SkillsRoutingConfig> | null): SkillsRoutingConfig {
  if (!partial || typeof partial !== 'object') return { ...DEFAULT_SKILLS_ROUTING_CONFIG }
  return { ...DEFAULT_SKILLS_ROUTING_CONFIG, ...partial }
}

export interface SkillsConfig {
  autoDetect: boolean
  maxConcurrent: number
  disabled: string[]
  alwaysLoad: string[]
  routing: SkillsRoutingConfig
}

export const DEFAULT_SKILLS_CONFIG: SkillsConfig = {
  autoDetect: true,
  maxConcurrent: 5,
  disabled: [],
  alwaysLoad: [],
  routing: { ...DEFAULT_SKILLS_ROUTING_CONFIG }
}

export function mergeSkillsConfig(partial?: Partial<SkillsConfig> | null): SkillsConfig {
  if (!partial || typeof partial !== 'object') {
    return { ...DEFAULT_SKILLS_CONFIG, routing: { ...DEFAULT_SKILLS_ROUTING_CONFIG } }
  }
  return {
    ...DEFAULT_SKILLS_CONFIG,
    ...partial,
    disabled: Array.isArray(partial.disabled) ? [...partial.disabled] : DEFAULT_SKILLS_CONFIG.disabled,
    alwaysLoad: Array.isArray(partial.alwaysLoad) ? [...partial.alwaysLoad] : DEFAULT_SKILLS_CONFIG.alwaysLoad,
    routing: mergeSkillsRoutingConfig(partial.routing)
  }
}

export type SkillActivationSource = 'manual' | 'alwaysLoad' | 'llm' | 'feishu' | 'legacy' | 'wiki-trigger'

export interface SkillRouteRecentMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface SkillRouteResult {
  skills: SkillDefinition[]
  meta: {
    sources: Record<string, SkillActivationSource>
    llmRecommended?: string[]
    routingFailed?: boolean
    routingError?: string
    durationMs: number
    routingRequestId?: string
  }
}

export interface SkillMeta {
  name: string
  description: string
  triggers: string[]
  version: string
  author: string
}

export type SkillScope = 'project' | 'user' | 'builtin'

/** 产品内置 Skill（由应用自动安装/管理，不在设置页 Skill 列表展示） */
export const PRODUCT_BUILTIN_SKILL_NAMES = [WIKI_VOCABULARY_PREFIX, 'browser-setup-guide', 'shell-setup-guide'] as const

/** 一次性聊天启动意图，消费后清空 */
export interface ChatLaunchIntent {
  skillName: 'browser-setup-guide'
  initialUserMessage: string
  source: 'browser-settings-repair'
  metadata?: Record<string, unknown>
}

export const BROWSER_SETUP_REPAIR_INITIAL_MESSAGE =
  '请帮我检查并修复网络访问（browser 工具）所需的浏览器依赖。'

export const BROWSER_SETUP_REPAIR_SESSION_NAME = '网络访问修复'

export function isProductBuiltinSkill(name: string): boolean {
  return (PRODUCT_BUILTIN_SKILL_NAMES as readonly string[]).includes(name)
}

/** 仅通过手动/依赖恢复链路激活，不参与 LLM Skill 路由 */
export const LLM_ROUTING_EXCLUDED_SKILL_NAMES = ['browser-setup-guide', 'shell-setup-guide'] as const

export function isLlmRoutingExcludedSkill(name: string): boolean {
  return (LLM_ROUTING_EXCLUDED_SKILL_NAMES as readonly string[]).includes(name)
}

export interface SkillDefinition {
  meta: SkillMeta
  content: string
  scope: SkillScope
  directoryPath: string
  filePath: string
  lastModified: number
  totalBytes?: number
  source?: { sourceType: 'github'; sourceUrl: string; owner: string; repo: string; ref: string; subPath: string }
}

/** GitHub Skill 探测候选状态：ok 可安装；invalid 校验不通过；name-conflict 用户级目录已存在同名 */
export type GithubSkillCandidateStatus = 'ok' | 'invalid' | 'name-conflict'

export interface GithubSkillCandidate {
  name: string
  description: string
  /** 相对仓库根的真实目录路径，如 skills/brainstorming */
  subPath: string
  totalBytes: number
  status: GithubSkillCandidateStatus
  /** status !== 'ok' 时的原因（错误码 + 说明） */
  reason?: string
}

/** 安装时被跳过的候选（非法 / 同名未覆盖 / 路径不存在） */
export interface SkippedCandidate {
  subPath: string
  name?: string
  /** 错误码 + 说明，供 UI 翻译展示 */
  reason: string
}

export interface GithubSkillProbeResult {
  repo: { owner: string; repo: string; branch: string; subPath: string }
  candidates: GithubSkillCandidate[]
  /** true = 候选数达到上限被截断 */
  truncated: boolean
  /** true = 目录访问数达到上限被截断 */
  visitedTruncated: boolean
}

export interface GithubInstallResult {
  installed: SkillDefinition[]
  skipped: SkippedCandidate[]
  /** 本次实际被覆盖（既有目录被删除后重装）的 Skill 名称清单 */
  overwritten: string[]
}

export interface SessionSkillsState {
  manualActivated: string[]
  manualDisabled: string[]
}

export const DEFAULT_SESSION_SKILLS_STATE: SessionSkillsState = {
  manualActivated: [],
  manualDisabled: []
}

export function normalizeSessionSkillsState(state?: Partial<SessionSkillsState> | null): SessionSkillsState {
  if (!state || typeof state !== 'object') return { ...DEFAULT_SESSION_SKILLS_STATE }
  return {
    manualActivated: Array.isArray(state.manualActivated) ? [...state.manualActivated] : [],
    manualDisabled: Array.isArray(state.manualDisabled) ? [...state.manualDisabled] : []
  }
}

/** 共享库迁移状态（config.wiki.migration，§10.2；报告结构见 §12.2） */
export type WikiMigrationStateStatus = 'idle' | 'running' | 'completed' | 'failed'

export interface WikiMigrationReport {
  startedAt?: string
  completedAt?: string
  profiles?: Array<{
    workDir: string
    rootDirName: string
    projectId?: string
    status: 'migrated' | 'skipped' | 'failed'
    mergedPageCount?: number
    conflictCount?: number
    error?: string
  }>
  /** 冲突双保留清单：path = 共享库既有页，keptAs = 后合并方保存路径 */
  conflicts?: Array<{ path: string; keptAs: string; sourceProjectId?: string }>
  /** 改名映射表（原词汇路径 → 新词汇路径，§12.3） */
  renames?: Array<{ from: string; to: string }>
  /** 拷入页面总数 */
  mergedPageCount?: number
  /** 冲突双保留数 */
  conflictCount?: number
  /** 同内容跳过页数 */
  skippedPageCount?: number
}

export interface WikiMigrationState {
  status: WikiMigrationStateStatus
  completedAt?: string
  report?: WikiMigrationReport
  legacyRootAliases?: string[]
}

export interface WikiConfig {
  /** 共享库在 userData 下的目录名（D7/D9；不再表示 workDir 内相对路径） */
  rootPath: string
  hideWikiFromFileTree: boolean
  interactiveIngest: boolean
  maxBatchIngest: number
  /** 历史自定义根名词汇表（只读别名，§6.3/§12.2） */
  legacyRootAliases?: string[]
  /** 存量迁移状态持久化（§10.2） */
  migration?: WikiMigrationState
}

export const DEFAULT_WIKI_CONFIG: WikiConfig = {
  rootPath: WIKI_VOCABULARY_PREFIX,
  hideWikiFromFileTree: true,
  interactiveIngest: false,
  maxBatchIngest: 10,
  legacyRootAliases: [],
  migration: { status: 'idle' }
}

const WIKI_MIGRATION_STATUSES: WikiMigrationStateStatus[] = ['idle', 'running', 'completed', 'failed']

function normalizeWikiLegacyRootAliases(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function normalizeWikiMigrationState(value: unknown): WikiMigrationState {
  const fallback: WikiMigrationState = { status: 'idle' }
  if (!value || typeof value !== 'object') return fallback
  const raw = value as Partial<WikiMigrationState>
  const status = WIKI_MIGRATION_STATUSES.includes(raw.status as WikiMigrationStateStatus)
    ? (raw.status as WikiMigrationStateStatus)
    : 'idle'
  const normalized: WikiMigrationState = { status }
  if (typeof raw.completedAt === 'string') normalized.completedAt = raw.completedAt
  if (raw.report && typeof raw.report === 'object') normalized.report = raw.report as WikiMigrationReport
  const aliases = normalizeWikiLegacyRootAliases(raw.legacyRootAliases)
  if (aliases.length > 0) normalized.legacyRootAliases = aliases
  return normalized
}

export function mergeWikiConfig(partial?: Partial<WikiConfig> | null): WikiConfig {
  if (!partial || typeof partial !== 'object') return { ...DEFAULT_WIKI_CONFIG }
  // 存量剥离：历史版本可能持久化过 enabled；默认启用后概念已移除，不得回写库
  const { enabled: _legacyEnabled, ...rest } = partial as Partial<WikiConfig> & { enabled?: unknown }
  const merged: WikiConfig = { ...DEFAULT_WIKI_CONFIG, ...rest }
  merged.legacyRootAliases = normalizeWikiLegacyRootAliases(rest.legacyRootAliases)
  merged.migration = normalizeWikiMigrationState(rest.migration)
  return merged
}

export interface FilePaneSectionUiState {
  fileListCollapsed: boolean
  llmWikiCollapsed: boolean
  fileListHeightRatio: number
}

export const DEFAULT_FILE_PANE_SECTION_UI: FilePaneSectionUiState = {
  fileListCollapsed: false,
  llmWikiCollapsed: false,
  fileListHeightRatio: 0.6
}

export interface WikiProjectSummary {
  projectId: string
  displayName: string
  workDir: string
  orphan: boolean
}

export interface WikiBootstrapMigrationPreview {
  manifestHash: string
  resumeRequired: boolean
  files: Array<{ path: string; sha256: string; kind: 'page' | 'legacy-index' | 'legacy-log' | 'raw' }>
  diagnostics: Array<{ code: string; paths: string[]; message: string }>
  changes: Array<{ objectKind: string; relativePath: string; oldHash: string; newHash: string }>
  review: {
    categories: Array<{ legacyName: string; categoryId: string; description: string; status: 'active' | 'deprecated'; parentCategoryId?: string }>
    indexNotes: Array<{ sourcePath: string; targetTitle: string }>
    unclassifiedIndexContent: Array<{ sourcePath: string }>
    readonlyLogArchives: Array<{ sourcePath: string; archivePath: string; sha256: string }>
  }
}

export interface WikiStatus {
  rootPath: string
  initialized: boolean
  pageCount: number
  rawCount: number
  lastLogEntry?: string
  /** 存储已切换为 userData 共享库（v1.12） */
  shared?: boolean
  /** 已登记项目数（wiki_projects 表） */
  projectCount?: number
  /** 仍存在未迁移的旧项目级 Wiki 根（§12.1） */
  pendingLegacyMigration?: boolean
  /** 检测到的存量根目录名（含自定义根） */
  legacyRoots?: string[]
  /** 项目列表（WikiPane raw 节点展示名数据源，v1.12） */
  projects?: WikiProjectSummary[]
  /** 迁移状态持久化镜像（T2.6 报告查看数据源 = config.wiki.migration） */
  migration?: WikiMigrationState
  /** Current domain-tool lifecycle; omitted for legacy roots without a valid bootstrap control plane. */
  domainLifecycle?: 'initializing' | 'domain_ready' | 'domain_enabled' | 'recovery_required'
}

export interface SessionWikiState {
  wikiModeActive: boolean
  archivedQueries: string[]
}

export const DEFAULT_SESSION_WIKI_STATE: SessionWikiState = {
  wikiModeActive: false,
  archivedQueries: []
}

export function normalizeSessionWikiState(state?: Partial<SessionWikiState> | null): SessionWikiState {
  if (!state || typeof state !== 'object') return { ...DEFAULT_SESSION_WIKI_STATE }
  return {
    wikiModeActive: Boolean(state.wikiModeActive),
    archivedQueries: Array.isArray(state.archivedQueries) ? [...state.archivedQueries] : []
  }
}

export interface SkillsCache {
  skills: SkillDefinition[]
  scannedAt: number
  workDir: string
}

export interface SkillActivationLogEntry {
  timestamp: number
  skillNames: string[]
  source: SkillActivationSource | 'auto'
  userInput?: string
  routingRequestId?: string
  llmRecommended?: string[]
  routingFailed?: boolean
  routingError?: string
}

export function builtinToolRiskLevel(name: string): ToolRiskLevel {
  // 读元数据：riskLevel 与既有返回值严格一致（P0 对外行为不变）
  return getBuiltinToolMetadata(name)?.riskLevel ?? 'medium'
}

export function builtinToolNeedsConfirmation(name: string): boolean {
  const meta = getBuiltinToolMetadata(name)
  if (!meta) return false
  return meta.actionClass === 'write' || meta.actionClass === 'execute'
}

export interface AutoApprovedWriteMeta {
  path: string
  stats: 'pending' | 'available' | 'unavailable'
  added?: number
  removed?: number
  bytesWritten?: number
  /** P1-3(a)：不再携带 diff 全文（oldContent/newContent）——渲染层零引用（UI diff 卡片走 confirmDiff 链路），
   *  历史重建白名单投影也一律丢弃；写入全文曾占 events.jsonl/DB 约 10.83 MB/会话（实测 b680b181）。 */
}

export interface ToolCallResultPersisted {
  success: boolean
  executionOutcome?: 'succeeded' | 'known-failure' | 'unknown-after-dispatch' | 'not-dispatched'
  executorEntry?: 'not-entered' | 'entered' | 'unknown'
  executionErrorCode?: string
  invocationDisposition?: 'cancelled' | 'timed-out' | 'authorization-invalidated'
  /** Opaque host audit correlation for the canonical execution record. */
  auditRef?: string
  /** Gate 决策规则 ID，用于串联 policy.decision 与执行结果审计。 */
  decisionRuleId?: string
  data?: unknown
  error?: string
  userMessage?: string
  dependencyRecovery?: BrowserDependencyToolError
  autoApprovedWrite?: AutoApprovedWriteMeta
  /** 已由主进程解析的 MCP 展示投影；不参与模型上下文。 */
  displayData?: import('./mcpToolResultDisplay').McpResultDisplay
  /** 工具未进入执行流程（被授权 / 确认 / 策略 / 预算拦下，或调用整体被放弃），区别于「执行了但失败」（需求 §7.6）。 */
  notExecuted?: true
  /** MCP 延迟加载观测（AD10）：模型未检索（tool_search 未下发 schema）而直接调用的延迟工具标记。
   *  仅落持久化/事件面，不进 wire 面工具结果块（B4）。 */
  deferredUnsurfaced?: true
  /** 未执行的原因码，便于聚合与今后回填区分「未执行」与「执行失败」。
   *  agent_denied：安全审批 Agent 机审拒绝（P1-D，区别于 user_rejected 的真人拒绝）。
   *  agent_undetermined：审批 Agent 有效裁决「判不了」（R5；区别于 agent_denied 的判定拒绝，
   *  统计口径要求两者可分——判定不了率 = agent_undetermined ÷ actor='agent' 的 confirm.outcome）。 */
  notExecutedReason?:
    | 'user_rejected' | 'agent_denied' | 'agent_undetermined' | 'confirm_timeout' | 'remote_read_only'
    | 'authorization_revoked' | 'confirm_cancelled' | 'confirm_unavailable' | 'policy_denied' | 'budget_paused'
    | 'remote_budget_exhausted' | 'not_authorized' | 'unknown_tool'
    | 'model_output_truncated' | 'tool_error_threshold'
}

/** 工具调用记录（持久化到消息中） */
export interface ToolCallRecord {
  id: string
  toolName: string
  input: Record<string, unknown>
  result?: ToolCallResultPersisted
  /** Canonical approval projection; execution status remains independent. */
  approval?: import('./approvalTypes').ApprovalRecord
  status: ToolCallStatus
  riskLevel: ToolRiskLevel
  /** 确认卡片可选的"记忆档位"（由主进程决策引擎下发，无则不展示选择器）。 */
  memoryTiers?: import('./confirmation/types').MemoryTier[]
  /** Only-once same-file approval is offered only for a validated review scope candidate. */
  allowReuseOnce?: boolean
  /** 确认阶段由主进程下发的 diff，仅会话内使用 */
  confirmDiff?: { oldContent: string; newContent: string; oldPath: string }
  /** run_shell 路径/安全警示（确认卡片展示） */
  shellSecurityHints?: ShellSecurityHints
  /** run_script 路径分析未覆盖时的原因提示。 */
  scriptPathHint?: string
  /** 本次 run_script 确认所对应的逐条脚本发现；仅在确认卡消费侧展示。 */
  scriptFindings?: import('./confirmation/types').ScriptFinding[]
  executionIsolation?: 'sandboxed' | 'unsandboxed'
  /** 发现总数；即使消费端折叠列表仍保留完整总数。 */
  scriptFindingTotalCount?: number
  /** 文件 auto 模式回落 diff 时的原因 */
  autoApproveFallback?: AutoApproveFallback
  /**
   * H1：本次确认由审批 Agent 裁决（无 waiter）——渲染端出只读「自动审批中」卡，不渲染交互按钮。
   * §5.8：放宽为 boolean；回退分支发显式 false 清除只读态（恢复人工确认卡可交互）。
   */
  autoAnswerer?: boolean
  /** 用户确认由微信/飞书远程入站完成；桌面只展示等待状态，不注册本地确认 waiter。 */
  remoteConfirmation?: 'wechat' | 'feishu'
  confirmedAt?: number
  startedAt?: number
  completedAt?: number
  duration?: number
  /** run_shell plain 模式实时输出（最近 N 字符） */
  progressOutput?: string
  /** run_shell terminal 模式 base64 raw 增量（executing 内存，完成后清除） */
  progressOutputRaw?: string
  /** raw 字节的编码标签（主进程按当前契约/锁定结果下发），终端回放必须用它解码 */
  progressOutputRawLabel?: string
  progressSeq?: number
  /** run_shell executing 期间用于重启恢复 cleanup 的进程身份；只允许本机 PID。 */
  processPid?: number
  processGroupId?: number
  processOwnerToken?: string
  /** browser act 确认：当前页面 URL */
  currentPageUrl?: string
  /** browser act 危险信息（确认卡片展示） */
  dangerInfo?: BrowserActDangerInfo
  /** 本会话已信任该域名但本次仍需确认 */
  sessionTrustedHint?: true
  /** 反序列化失败等导致的数据损坏标记，重建时生成合成错误占位 */
  corrupted?: boolean
  /** MCP 外部工具来源元数据（服务改名后仍可追溯，不进入模型上下文）。 */
  mcp?: {
    serverId: string
    serverName: string
    originalToolName: string
    description?: string
  }
  /** 应用崩溃中断后由启动清理降级 */
  interrupted?: boolean
}

export type BrowserActDangerInfo = {
  userReason: string
  consequence: 'money' | 'data-loss' | 'account' | 'file' | 'unknown-site' | 'generic'
  source: 'page-effect' | 'target-effect' | 'keyword'
  fillPreview?: { selector: string; method: string; value: string }[]
}

export interface ToolResult {
  data: unknown
  success: boolean
  error?: string
  metadata?: Record<string, unknown>
}

export interface ToolUseData {
  id: string
  toolName: string
  toolType: string
  parameters: Record<string, unknown>
  result?: ToolResult
  status: 'calling' | 'completed' | 'failed'
  timestamp: number
  duration?: number
  metadata?: Record<string, unknown>
}

export interface TimelineSegment {
  content: string
  startTime: number
  endTime?: number
}

export type ThinkingSegment = TimelineSegment

/** Skill 提示（持久化到消息，与工具卡片按 shownAt 交错展示） */
export interface SkillHintRecord {
  id: string
  text: string
  shownAt: number
  /** `status` 用于与 Skill 无关、但需留存在对话记录中的操作状态。旧记录缺省为 skill。 */
  category?: 'skill' | 'status'
  status?: 'continuation-started'
}

export type ContentSegment = TimelineSegment

export interface ThinkingData {
  content: string
  isVisible: boolean
  startTime: number
  endTime?: number
  /** 多轮工具循环中分段思考；缺省时用 content 作为单段 */
  segments?: ThinkingSegment[]
  metadata?: Record<string, unknown>
}

export interface Session {
  id: string
  /** Stable identity for this incarnation of a session ID, used to invalidate session scoped caches. */
  generation: string
  name: string
  preview: string
  model: string
  /** 本次会话使用的 API 服务 id；缺省时按服务列表顺序解析 */
  llmServiceId?: string
  temperature: number
  maxTokens: number
  createdAt: number
  updatedAt: number
  messageCount: number
  skillsState: SessionSkillsState
  metadata: Record<string, unknown>
  schemaVersion: number
  /** 所属工作目录 profile；缺省时视为当前激活目录（向后兼容） */
  workDirProfileId?: string
  /** 固定任务工作目录；automation session 使用它避免活动 Profile 漂移。 */
  fixedWorkDir?: string
  /** 会话归属（偏差 7）；缺省等价 user（历史会话向后兼容） */
  ownership?: import('./sessionOwnership').SessionOwnership
  /** 可见性（偏差 7）；缺省等价 primary */
  visibility?: import('./sessionOwnership').SessionVisibility
  /** Thinking 强度覆盖；缺省 / null = 继承全局 config.thinkingEffort（继承语义，非快照） */
  thinkingEffort?: import('./agent/invocation').AgentReasoningEffort
}

/** 用户消息附带的图片（DB 只存引用，不存 base64） */
export interface ChatImageAttachment {
  id: string
  /** staging 相对 userData 的路径键，如 chat-attachments/{sessionId}/{id}.png */
  stagingKey: string
  fileName: string
  mimeType: string
  byteLength: number
  width?: number
  height?: number
}

/** 可回看的外部 IM 附件元数据；不含临时缓存路径或凭据。 */
export interface ExternalMessageAttachment {
  id: string
  source: 'feishu'
  kind: 'image' | 'file'
  fileName: string
  mimeType?: string
}

export type MessageAttachment = ChatImageAttachment | ExternalMessageAttachment

export function isChatImageAttachment(attachment: MessageAttachment): attachment is ChatImageAttachment {
  return 'stagingKey' in attachment && typeof attachment.stagingKey === 'string'
}

export interface Message {
  id: string
  sessionId: string
  role: MessageRole
  content: string
  timestamp: number
  /** 用户消息附带的图片元数据（无 base64） */
  attachments?: MessageAttachment[]
  /**
   * 该条用户消息的图片 block 已成功送达 API。
   * 为 true 时后续 build 仅输出文本占位，不再 re-hydrate base64。
   */
  imagesDeliveredToApi?: boolean
  toolUse?: ToolUseData
  /** 新版内置工具调用记录；优先于 toolUse 展示 */
  toolCalls?: ToolCallRecord[]
  systemOperations?: SystemOperationRecord[]
  thinking?: ThinkingData
  /** 助手正文分段（与 thinking / toolCalls 按时间线交错展示） */
  contentSegments?: ContentSegment[]
  /** bounded turn display 的规范活动顺序，避免恢复轻量快照时重排工具卡片 */
  activity?: import('./assistantActivityTimeline').AssistantActivityItem[]
  /** Skill 提示（与工具卡片按 shownAt 交错展示；system 消息可仅含此项） */
  skillHints?: SkillHintRecord[]
  status: MessageStatus
  schemaVersion: number
}

export type SystemOperationRecord = Readonly<{
  id: string
  kind: 'context-compaction' | 'provider-retry'
  status: 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled'
  startedAt: number
  completedAt?: number
  beforePercent?: number
  afterPercent?: number
  reason?: 'SUMMARY_TIMEOUT' | 'SUMMARY_INVALID' | 'SUMMARY_UNAVAILABLE' | 'SUMMARY_FAILED' | 'NO_GAIN' | 'UNCOMPRESSIBLE' | 'LATE_DISCARDED'
    | 'REPAIR_ALREADY_COMMITTED' | 'REPAIR_FALLBACK_FULL_EXPAND' | 'REPAIR_ORIGINAL_WINDOW' | 'REPAIR_NEW_SPLIT'
    | 'PROVIDER_RETRY_FAILED' | 'PROVIDER_RETRY_INTERRUPTED' | 'PROVIDER_RETRY_RESULT_UNKNOWN'
  attemptInRequest?: number
  maxAttempts?: number
  plannedWaitMs?: number
  retryAt?: number
}>

export interface ModelEntry {
  /** P4（偏差 6）：模型能力标记——显式 false 表示不支持 thinking（effort 将被降级为 off 并落审计）。缺省视为支持。 */
  supportsThinking?: boolean
  id: string
  name: string
  maximumContext: number
  /** 窗口值的可信来源；fallback 仅为缺少模型元数据时使用的通用兜底。 */
  maximumContextSource?: 'baseline' | 'legacy' | 'user' | 'fallback'
  maxTokens: number
  /** @deprecated 迁移后恒为 false，使用 preferredLanguageModelId */
  isDefault: boolean
  isFast: boolean
  isVision: boolean
  enabled: boolean
}

import type { FeishuConfig, WorkDirProfile } from './feishuTypes'
export type { FeishuConfig, WorkDirProfile } from './feishuTypes'
export { DEFAULT_FEISHU_CONFIG, mergeFeishuConfig } from './feishuTypes'

import type { WeChatConfig } from './wechatTypes'
export type { WeChatConfig } from './wechatTypes'
export { DEFAULT_WECHAT_CONFIG, mergeWeChatConfig } from './wechatTypes'

/** 单套大模型 API 接入配置（不含明文 Key） */
export interface LlmServiceProfile {
  id: string
  name: string
  baseUrl: string
  apiKeyPresent: boolean
  /** 该服务支持的模型 id 列表（引用全局 ModelEntry.id） */
  supportedModelIds?: string[]
  /** 最近一次拉取成功时服务返回的模型 id（=ModelEntry.name）集合；仅成功时更新 */
  fetchedModelIds?: string[]
  /** 最近一次拉取成功的时间戳（ms） */
  fetchedAt?: number
  createdAt?: string
  updatedAt?: string
}

export interface AppConfig {
  /** 界面语言，遵循 BCP 47 标签 */
  locale: AppLocale
  /** 是否已配置 API Key（激活服务的镜像，兼容旧逻辑） */
  apiKeyPresent: boolean
  /** Base URL（激活服务的镜像，兼容旧逻辑） */
  baseUrl: string
  llmServices: LlmServiceProfile[]
  /** @deprecated 迁移自 activeLlmServiceId，只读镜像 */
  activeLlmServiceId: string
  activeLlmServiceIds: string[]
  model: string
  /** @deprecated 等于语言优选 model name，只读镜像 */
  defaultModel: string
  preferredLanguageModelId: string
  preferredFastLanguageModelId: string
  preferredVisionModelId: string
  models: ModelEntry[]
  /** @deprecated 由 thinkingEnabled 迁移而来，迁移后仅作只读镜像，运行时不再消费 */
  thinkingEnabled: boolean
  /** 全局 Thinking 强度（默认值提供者）；会话可按 Session.thinkingEffort 覆盖 */
  thinkingEffort: import('./agent/invocation').AgentReasoningEffort
  /** 自动上下文压缩的触发比例（0.6–0.9）；缺省使用共享默认值 */
  contextCompactionTriggerRatio: number
  workDir: string
  workDirProfiles: WorkDirProfile[]
  activeWorkDirProfileId: string
  /** 多会话并行 LLM 请求上限（设置页可配置） */
  maxParallelChatSessions: number
  tools: ToolsConfig
  skills: SkillsConfig
  wiki: WikiConfig
  feishu: FeishuConfig
  wechat: WeChatConfig
  browser: BrowserConfig
  shell: ShellConfig
}

/** 从 FeishuConfig 移除 Plan 远程字段；幂等 */
export function stripPlanFieldsFromFeishuConfig(feishu: FeishuConfig): FeishuConfig {
  const next = { ...feishu } as FeishuConfig & { remotePlanMode?: unknown; remotePlanKeywords?: unknown }
  delete next.remotePlanMode
  delete next.remotePlanKeywords
  return next as FeishuConfig
}

/** 从 AppConfig 移除遗留 Plan 字段；幂等（兼容旧 DB 读取路径） */
export function stripPlanFieldsFromAppConfig(config: AppConfig & { defaultChatMode?: unknown; plan?: unknown }): AppConfig {
  const next = { ...config }
  delete next.defaultChatMode
  delete next.plan
  next.feishu = stripPlanFieldsFromFeishuConfig(config.feishu)
  return next
}

export interface ProjectMemoryState {
  /** 原始内容（已校验大小） */
  content: string | null
  /** 文件名 */
  fileName: string
  /** 文件大小（字节），用于 UI 展示 */
  fileSize: number
  /** 是否被截断 */
  truncated: boolean
  /** 最后加载时间 */
  loadedAt: number | null
}

export const PROJECT_MEMORY_FILE_NAME = 'SPACEASSISTANT.md'
export const PROJECT_MEMORY_MAX_SIZE = 40960 // 40KB

/** 各 LLM 场景未单独指定 temperature 时的共用默认值 */
export const DEFAULT_LLM_TEMPERATURE = 0.7

/** 自定义模型未填写时的默认上下文 / 输出上限；亦作模型列表未匹配时的输出兜底 */
export const DEFAULT_MODEL_MAX_CONTEXT = 200_000
export const DEFAULT_MODEL_MAX_TOKENS = 64_000

export interface SearchResult {
  id: string
  type: 'session' | 'file'
  title: string
  preview: string
  path?: string
  sessionId?: string
  /** session 类型：用于点击后滚动定位到消息 */
  messageId?: string
}

export type RuntimeTriggerState = 'waiting' | 'matched' | 'completed' | 'cancelled' | 'expired' | 'failed'
export type RuntimeTriggerProjection = RuntimeTriggerState | 'queued' | 'processing' | 'delivery_pending'
export type RuntimeTriggerCondition =
  | Readonly<{ type: 'turn_completed'; targetSessionId: string; turnId: string }>
  | Readonly<{ type: 'session_steps'; targetSessionId: string; origin: 'registration'; threshold: number; mode: 'async' }>
  | Readonly<{ type: 'session_steps'; targetSessionId: string; origin: 'registration'; threshold: number; mode: 'sync'; pauseTimeoutMs: number; onPauseTimeout: 'continue' | 'fail' }>
  | Readonly<{ type: 'process_exit'; managedProcessId: string }>
  | Readonly<{ type: 'im_message'; channel: 'feishu' | 'wechat'; accountId: string; conversationId: string; senderIds?: readonly string[]; bodyContains?: string }>
  | Readonly<{ type: 'agent_session_message'; requestId: string }>
  | Readonly<{ type: 'time'; at: string; taskPrompt: string }>
export type RuntimeTriggerDefinitionV1 = Readonly<{ version: 1; condition: RuntimeTriggerCondition; sourceBaseline: Readonly<Record<string, unknown>> }>
export type RuntimeTriggerFailure = Readonly<{
  code: 'TRIGGER_INVALID' | 'TRIGGER_NOT_FOUND_OR_FORBIDDEN' | 'TRIGGER_CONFLICT' | 'TRIGGER_CAPACITY' | 'TRIGGER_EXPIRED' | 'TRIGGER_TARGET_LOST' | 'TRIGGER_SOURCE_GAP' | 'TRIGGER_DELIVERY_FAILED' | 'TRIGGER_HANDLING_FAILED' | 'TRIGGER_STORAGE_UNAVAILABLE'
  case: string
  currentState?: RuntimeTriggerProjection
  revision?: number
}>
export type RuntimeTriggerRegisterParams = Readonly<{ clientKey: string; receiverSessionId: string; expiresAt: number; condition: RuntimeTriggerCondition }>
export type RuntimeTriggerGetParams = Readonly<{ triggerId: string }>
export type RuntimeTriggerListParams = Readonly<{ cursor?: string; limit?: number }>
export type RuntimeTriggerCancelParams = Readonly<{ triggerId: string; expectedRevision: number }>
export type RuntimeTriggerTargetsParams = Readonly<{ cursor?: string; limit?: number }>
export type RuntimeTriggerDtoV1 = Readonly<{
  triggerId: string
  ownerSessionId: string
  receiverSessionId: string
  clientKey: string
  definition: RuntimeTriggerDefinitionV1
  state: RuntimeTriggerProjection
  createdAt: number
  expiresAt: number
  matchedAt?: number
  messageId?: string
  revision: number
  failure?: RuntimeTriggerFailure
}>
export type RuntimeTriggerPageDto = Readonly<{ items: readonly RuntimeTriggerDtoV1[]; nextCursor?: string }>
export type RuntimeTriggerTargetDto = Readonly<{ kind: 'session' | 'managed-process'; id: string; label: string; status?: string }>
export type RuntimeTriggerTargetsDto = Readonly<{ items: readonly RuntimeTriggerTargetDto[]; nextCursor?: string }>
export type RuntimeTriggerOperationDto = Readonly<{ trigger: RuntimeTriggerDtoV1; replayed?: boolean }>
export type RuntimeTriggerAdmissionV1 = Readonly<{
  version: 1; triggerId: string; requestId: string; receiverSessionId: string; turnId: string; invocationId: string
  contextEventId: string; contextDigest: string; payloadDigest: string; authorizationGeneration: string; policyRevision: string; acceptedAt: number
}>

export interface FileInfo {
  name: string
  path: string
  isDirectory: boolean
  size?: number
  /** 合成的虚拟目录条目（如共享库挂载的根词条目，§7.4-I1；无磁盘实体） */
  virtual?: boolean
}
