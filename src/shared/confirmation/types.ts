import type { AutomationTaskAuthorizationRecord } from '../automationTaskTypes'

/**
 * 工具确认机制框架 —— 跨进程共享类型（唯一真实来源）
 *
 * 依据：
 *  - docs/requirement/tool-confirmation-top-level-design-v2.md §3
 *  - docs/develop/tool-confirmation-framework-implementation-plan.md §4
 *
 * 策略层（src/shared/policy/）保持纯函数，只依赖这里声明的类型。
 * 本文件为"叶子"模块：不反向引用 domainTypes，避免与 builtinToolDefinitions 形成类型环。
 */

// ===== 动作类别 / 风险等级 =====
export type ActionClass = 'read' | 'write' | 'execute' | 'outbound'
export type ExecutionVetoFailureClass = 'input' | 'mechanism' | 'environment' | 'integration-violation'
/** 与 domainTypes.ToolRiskLevel 结构一致（均为 'low' | 'medium' | 'high'）。 */
export type RiskLevel = 'low' | 'medium' | 'high'

// ===== 执行链路 =====
/** automation 本期仅定义、不实现。 */
export type ExecutionLane = 'desktop' | 'wechat' | 'feishu' | 'automation'

/** 指令来源：只有 IM 链路能区分；desktop 恒为 direct-owner。 */
export interface OriginInfo {
  kind: 'direct-owner' | 'direct-other' | 'group'
  senderId?: string
}

/** 每次工具调用的完整上下文。 */
export interface ExecutionContext {
  lane: ExecutionLane
  origin: OriginInfo
  sessionId: string
  /** 出站写额度余量（只读，由执行链路注入）。 */
  outboundWriteBudgetRemaining?: number
  /** Policy package selected for this lane; used by explicit tier-scoped rules. */
  policyTier?: 'loose' | 'standard' | 'strict' | 'custom'
}

/** 消息入口准入的输入事实（ingress 时机，此时尚无工具调用）。 */
export interface IngressFacts {
  lane: ExecutionLane
  origin: OriginInfo
}

// ===== 工具静态元数据 =====
export interface ToolActionDescriptor {
  toolName: string
  actionClass: ActionClass
  riskLevel: RiskLevel
  /** 启用哪些事实提取器。 */
  extractors: string[]
}

// ===== 平台注入的环境事实 =====
export interface EnvFacts {
  os: 'win32' | 'darwin' | 'linux' | string
  workDir: string
  sensitivePaths: string[]
  /**
   * 浏览器 act 的链路侧事实（当前页域名 + 高危评估结论），由执行链路注入：
   * 提取器只读 toolInput，act 的目标域名与 dangerAssessment 不在输入里。
   */
  browserAct?: { currentHost?: string; pageIdentity?: string; dangerous?: boolean }
}

// ===== 事实提取层 =====
export type PathZone = 'system-dir' | 'outside-workdir' | 'sensitive-file' | 'workdir-normal'

export interface CommandFact {
  verb: string
  args: string[]
  /** 规范化签名（与缓存键同源），不落原始输入。 */
  signature?: string
  /** exact trust/cache namespace，避免不同 Shell profile/dialect 复用同一命令签名。 */
  profileNamespace?: string
  redirectTarget?: string
  pipesInto?: string
  /** 连接当前命令与前一段的真实 Shell connector（如 &&、|、;）。 */
  connector?: string
  /** 当前 segment 执行前的有效工作目录。 */
  effectiveCwd?: string
}

export interface ConfirmSummarySection {
  label: string
  value: string
}

/** 确认界面/IM 文本共用同一份内容摘要。 */
export interface ConfirmSummary {
  text: string
  sections?: ConfirmSummarySection[]
}

export interface ScriptSourceRange {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
}

export type ScriptFindingClass =
  | 'process-creation' | 'destructive-fs' | 'dynamic-execution' | 'dynamic-import'
  | 'native-code-load' | 'network-api' | 'file-write' | 'cwd-change'
  | 'reflection' | 'alias-resolution' | 'decode-then-exec' | 'dynamic-dispatch'

export type ScriptFindingEvidence =
  | { kind: 'process-create'; module: string; attr: string; argvLiteral?: string }
  | { kind: 'fs-destructive'; operation: string; rawPath: string | null; pathClass: 'absolute' | 'dotdot' | 'relative' | 'unresolved' }
  | { kind: 'dynamic-exec'; entry: string; boundName?: string }
  | { kind: 'dynamic-import'; moduleName: string | null; boundName?: string }
  | { kind: 'native-code'; module: 'ctypes' | 'cffi'; symbol?: string }
  | { kind: 'network'; module: string; attr: string; host?: string }
  | { kind: 'write-path'; call: string; mode: string | null; rawPath: string | null; pathClass: 'absolute' | 'dotdot' | 'relative' | 'unresolved' }
  | { kind: 'cwd-change'; rawPath: string | null; pathClass: 'absolute' | 'dotdot' | 'relative' | 'unresolved' }
  | { kind: 'reflection'; target: string; resolvedChain?: string }
  | { kind: 'alias'; alias: string; resolved: string }
  | { kind: 'decode-exec'; decodeFn: string; boundName: string; stmtDistance: number }
  | { kind: 'dynamic-dispatch'; unresolvableReason: string }

export interface ScriptFinding {
  pattern: string
  class: ScriptFindingClass
  range: ScriptSourceRange
  snippet: string
  evidence: ScriptFindingEvidence
}

export interface ScriptUncertainty {
  kind: string
  range: ScriptSourceRange
  sourceStatus: 'resolved' | 'unknown' | 'unresolved'
  dynamicAccess?: boolean
}

/** Transient facts passed to the audit writer; raw snippets must never be serialized. */
export interface ScriptAuditInput {
  turnId: string
  contentDigest: string
  totalCount: number
  findings: Array<Pick<ScriptFinding, 'pattern' | 'class' | 'range' | 'snippet'>>
}

export interface ScriptAuditFinding {
  pattern: string
  class: ScriptFindingClass
  range: ScriptSourceRange
  /** Structure-only projection; string/number literals and comments are masked. */
  skeleton: string
  /** SHA-256 of the normalized raw snippet before projection and truncation. */
  snippetSha256: string
}

export interface ScriptAuditRef {
  sessionId: string
  turnId: string
  contentDigest: string
  totalCount: number
  truncated: boolean
  findings: ScriptAuditFinding[]
}

export type ScriptPathDynamicKind =
  | 'dynamic-code-execution' | 'unresolved-write-target' | 'unresolved-read-target'
  | 'unresolved-destructive-target' | 'unresolved-transfer-target'
  | 'binding-chain-broken' | 'path-analysis-unavailable'

export type FactSignal =
  | { kind: 'invocation-facts-completeness'; completeness: 'complete' | 'partial' | 'missing' | 'parse-failed' | 'authentication-missing' | 'capability-description-stale' }
  | { kind: 'review-scope-candidate'; status: 'eligible' }
  | { kind: 'command-sequence'; commands: CommandFact[]; persistable?: boolean }
  | { kind: 'path-target'; path: string; zone: PathZone }
  | { kind: 'read-target-scope'; scope: 'single-target' | 'direct-entries' | 'subtree' }
  | { kind: 'read-target-kind'; targetKind: 'file' | 'directory' | 'missing' | 'symlink' | 'special' | 'unknown' }
  | { kind: 'command-effect'; effect: 'read-only' | 'mutating' | 'unknown' }
  | { kind: 'im-shell-review-candidate'; command: 'git-status' | 'git-log' }
  | { kind: 'path-outside-heuristic'; reason: string }
  | {
      kind: 'script-path-extraction'
      completeness: 'complete' | 'unknown'
      dynamicAccess: boolean
      /** Present only when incomplete analysis was classified; absent stays fail-closed. */
      unknownReason?: 'dynamic-execution' | 'unmodeled-call' | null
      /** Bounded path-analysis categories; source provenance is not included unless complete. */
      dynamicKinds?: ScriptPathDynamicKind[]
      sourceEvidenceComplete?: boolean
      /** Absent/unknown categories remain fail-closed for legacy or malformed producers. */
      /** SHA-256 of exact run_script code; used only for session-scoped trust. */
      contentDigest?: string
      /** Opaque SHA-256 of the active work directory; scopes script trust to its filesystem boundary. */
      workdirDigest?: string
      /** Facts extraction binds arguments and runtime environment; changes require a fresh review. */
      parametersDigest?: string
      environmentDigest?: string
    }
  | { kind: 'script-path-declaration'; scope: 'workdir-readonly'; consistent: boolean }
  | { kind: 'script-language-analysis'; language: 'javascript' | 'typescript' | 'powershell' | 'unknown'; status: 'unverified' }
  | { kind: 'wiki-raw-target' }
  | { kind: 'wiki-managed-target' }
  | { kind: 'wiki-domain-enabled' }
  | { kind: 'feishu-media-target'; boundary: 'inside' | 'outside' | 'unknown' }
  | { kind: 'wechat-media-target'; boundary: 'inside-workdir' | 'outside-workdir' | 'unknown'; zone?: PathZone; targetKind: 'file' | 'directory' | 'missing' | 'symlink' | 'special' | 'unknown' }
  /** Host-measured exact attachment version, included in confirmation and deferred-approval facts. */
  | { kind: 'wechat-media-content'; sha256: string; byteSize: number; fileName: string; displayPath: string }
  | { kind: 'wechat-media-identity'; dev: number; ino: number; mode: number; size: number; mtimeMs: number }
  /** Content/path observations for IM attachments; never includes attachment bytes or a policy verdict. */
  | {
      kind: 'wechat-media-content-assessment'
      factId: string
      contentDigest: string
      extractorVersion: string
      inspectionCoverage: 'complete' | 'partial' | 'unavailable'
      evidenceKinds: readonly ('credential-like-pattern' | 'personal-data-pattern' | 'sensitive-path-name')[]
    }
  | { kind: 'wechat-media-review-binding'; status: 'complete' | 'incomplete'; recipient?: string; ownerId?: string; authorizationGeneration?: number; messageId?: string; requestId?: string; toolUseId?: string }
  | { kind: 'wechat-media-review-materials'; status: 'complete' | 'incomplete' }
  | { kind: 'workdir-profile-target'; status: 'normal' | 'sensitive' | 'unknown' }
  | { kind: 'write-target-unsupported' }
  | { kind: 'write-target-new' }
  | { kind: 'write-target-existing' }
  | { kind: 'write-target-scope'; scope: 'inside-workdir' | 'outside-workdir' | 'unknown' }
  /** facts-stage host observation: a current user receipt authorizes this target under the run's result-output directory. */
  | { kind: 'automation-output-binding'; status: 'matched' }
  /** facts-stage host observation from the immutable task snapshot; policy decides whether Shell may run. */
  | { kind: 'automation-shell-permission'; status: 'matched' | 'missing' }
  /** facts-stage host observation: grep scope is matched against the approved task receipt. */
  | { kind: 'automation-grep-permission'; status: 'matched' | 'missing' }
  /** facts-stage host observation: script scope is matched; each script is still approved by its exact hash. */
  | { kind: 'automation-script-permission'; status: 'matched' | 'missing' }
  /** facts-stage host observation: MCP server configuration and exact registered tool descriptor match the user's receipt. */
  | { kind: 'automation-mcp-permission'; status: 'matched' | 'missing' }
  /** Host-extracted grep arguments included in the security review evidence. */
  | { kind: 'grep-invocation'; path: string; pattern: string; glob?: string; outputMode?: string; ignoreCase?: boolean; includeIgnored?: boolean; multiline?: boolean; context?: number; headLimit?: number; timeoutSeconds?: number }
  | { kind: 'policy-tier'; tier: 'loose' | 'standard' | 'strict' | 'custom' }
  | { kind: 'execution-isolation'; mode: 'unsandboxed' | 'sandboxed'; network: 'inherit' | 'none'; providerId?: string }
  | { kind: 'outbound-content'; inspectionCoverage: 'complete' | 'partial' | 'unavailable'; evidenceKinds: readonly string[] }
  | { kind: 'network-egress'; domains: string[] }
  /** Network-capable script syntax; policy owns its disposition by lane. */
  | { kind: 'script-network'; patterns: string[] }
  | { kind: 'outbound-target'; channel: string; recipient?: string; domains?: string[] }
  | {
      kind: 'script-analysis'
      findings: ScriptFinding[]
      coverage: 'complete' | 'partial' | 'failed'
      totalCount: number
      uncertainties?: ScriptUncertainty[]
    }
  /** Complete, static HTTP target facts for the isolated standard IM script review candidate. */
  | { kind: 'im-script-network-review-candidate'; status: 'complete'; host: string; method: 'GET' | 'HEAD'; url: string }
  | { kind: 'approval-review-materials'; status: 'complete' | 'incomplete' }
  | { kind: 'script-execution-environment'; status: 'complete'; digest: string }
  | { kind: 'script-execution-settings'; status: 'complete'; digest: string; interpreter: string }
  | { kind: 'script-source'; language: string; code: string; byteLength: number }
  | { kind: 'script-oversize-for-auto-review'; byteLength: number; maxBytes: number }
  /**
   * 浏览器动作事实：动作名 + 目标域名（act 时为当前页域名，由执行链路注入 env）+
   * 高危评估结论。dangerous 映射 suspicious 档（§5.1 裁决：问而非拒）。
   */
  | { kind: 'browser-action'; action: string; host?: string; pageIdentity?: string; dangerous?: boolean; querySensitivity?: 'public' | 'private' | 'unknown'; sideEffect?: 'navigate' | 'read' | 'submit' | 'upload' | 'payment' | 'delete' | 'authorization' | 'unknown'; completeness?: 'complete' | 'partial' }
  /** lark-cli 子命令读/写分类事实（复用 classifyLarkCliImpact；high_impact/unknown fail-closed 必确认）。 */
  | { kind: 'lark-subcommand'; impact: 'read' | 'write' | 'low_write' | 'high_impact' | 'unknown'; category?: string; classificationReason?: string; completeness?: 'complete' | 'partial'; messageTarget?: 'self' | 'direct-other' | 'group-or-multiple' | 'unknown' }
  /** MCP 工具调用事实：携带 serverId 与原始工具名（会话信任缓存键来源）。 */
  | { kind: 'mcp-tool'; serverId: string; toolName: string }
  /** MCP 只读注解信号：server 单方面声明 `readOnlyHint === true && destructiveHint !== true` 时
   * 额外产出（payload 同 mcp-tool）。命中 `mcp-readonly-allow` 默认放行；strict 套餐自动上调为
   * ask，自定义套餐可覆盖。该信号永不进确认，不派生会话信任缓存键。
   */
  | { kind: 'mcp-readonly'; serverId: string; toolName: string }
  /**
   * toolkit.call 能力调用事实：携带能力 id 与描述符风险级（toolkitCapabilityExtractor 派生）。
   * 信号 token：`toolkit-capability`、`toolkit-capability:${id}`、`toolkit-read|toolkit-act`。
   */
  | { kind: 'toolkit-capability'; capabilityId: string; risk: 'read' | 'act' }
  | { kind: 'extraction-failed'; reason: string }
  /**
   * R3：MCP 调用事实信号——补入参摘要与分类依据（与 mcp-tool 并存产出，规则匹配兼容）。
   * classificationBasis 标注「读写分类依据」（annotations-readonly / schema-heuristic / default-write），
   * 只影响摘要与审计可追溯，不改变 ask/deny 结果（需求 §4「整体松紧不变」）。
   */
  | {
      kind: 'mcp-invocation'
      serverId: string
      /** 原始工具名（信任键用） */
      toolName: string
      /** 与 facts.actionClass 同值，便于规则按信号匹配 */
      actionClass: ActionClass
      /** 目标：url 优先，其次 path（与 url/path 语义一致，不做字符串拼接） */
      targetUrl?: string
      targetPath?: string
      /** 可判定时（http 类 MCP 工具） */
      method?: string
      /** 参数摘要：键名清单 + 归一摘要（超长截断并标注） */
      argNames: string[]
      argsDigest: string
      argsTruncated: boolean
      /** 分类依据，审计可追溯（4.3.2） */
      classificationBasis: 'annotations-readonly' | 'schema-heuristic' | 'default-write'
      /** 调用语义分类与数据流事实；从参数/schema 提取，不能单靠 server 注解得出。 */
      sideEffect: 'read' | 'write' | 'unknown'
      dataSources: string[]
      dataDestinations: string[]
      queryText?: string
      /** Host-supplied provenance; query text or server annotations cannot set it. */
      querySource: 'public' | 'local-sensitive' | 'unknown'
      /** Host-verified authorization for the account/data scope referenced by the invocation. */
      accountAuthorization: 'authorized' | 'unauthorized' | 'unknown'
      completeness: 'complete' | 'partial' | 'missing' | 'capability-description-stale'
      missingFacts: string[]
    }
  /**
   * R5：shell 命令结构不受当前解析器支持（解析失败降级为确认的事实信号）。
   * 对 desktop 不派发专用规则——引擎按 default-write-execute-ask 走（进审批，判不了回退人工）；
   * 对 automation 由 lane 限定 locked deny 规则收敛为拒绝（O9 用户决策）。
   */
  | { kind: 'shell-unsupported-structure'; structures: string[]; reason: 'structure' | 'too-many-segments' }
  | { kind: 'shell-analysis-completeness'; completeness: 'complete' | 'partial'; unknownReasons: readonly string[] }
  /**
   * R3：审批载荷构造不完整信号——表述纪律：只能报「载荷构造不完整（缺字段 X）」，
   * 禁止表述为「调用参数缺失」（需求 §R3 第 4 点根因）。
   */
  | { kind: 'payload-incomplete'; toolName: string; missing: string[] }
  // reserved: 沙箱迭代启用
  | { kind: 'sandbox-escape'; blockedReason: string }

export type ApprovalReviewMaterials =
  | { kind: 'outside-file-write'; operation: 'new' | 'edit'; target: string; content?: string; oldText?: string; replacementText?: string;
      targetContent?: string; proposedContent?: string; replaceAll?: boolean; tolerateEscapeLayer?: boolean;
      matchCount?: number; matchRanges?: readonly { startLine: number; endLine: number }[];
      matchRangesTruncated?: boolean;
      executionOutcome?: 'applies-first' | 'applies-all' | 'rejects-ambiguous-matches' | 'no-match'; complete: boolean }
  | { kind: 'git-query'; command: string; cwd: string; timeoutSeconds: number; shell: string; environmentKeys: string[]; environmentFingerprint: string; planDigest: string; behaviorCoverage: 'complete' | 'partial'; complete: boolean }
  | { kind: 'wechat-attachment'; path: string; fileName: string; recipient?: string; ownerId?: string; content: string; contentDigest: string; inspectionCoverage: 'complete' | 'partial'; evidenceKinds: readonly string[]; complete: boolean }
  | { kind: 'static-network-script'; code: string; url: string; host: string; method: 'GET' | 'HEAD'; interpreter: string;
      interpreterFallbackCandidates: readonly string[]; cwd: string; timeoutSeconds: number;
      interpreterResolution: 'configured-command' | 'first-version-probe-success';
      settingsDigest: string; environmentDigest: string; complete: boolean }

export interface ContentFacts {
  toolName: string
  actionClass: ActionClass
  baseRiskLevel: RiskLevel
  signals: FactSignal[]
  summary: ConfirmSummary
  /** Canonical invocation-wide facts extractor generation. Script cache keys require this value. */
  extractorVersion?: string
  /** Exact bounded materials shown to the approval model for reviewable IM candidates. */
  reviewMaterials?: ApprovalReviewMaterials
  /** P5：事实来源标注（信号 kind → 来源半区：工具契约 / 宿主环境）；审计可回答「结论基于谁提供的事实」。 */
  factSources?: Record<string, 'tool-contract' | 'host-environment'>
  /** P5：宿主是否声明了 factsProvider——「声明为空」与「忘了声明」必须可区分（基线 §5.2 硬要求）。 */
  factsProviderDeclared?: boolean
}

// ===== 策略层输出 =====
export type Decision =
  | { type: 'auto-allow'; ruleId: string; cacheKey?: CacheKey; reason: string; disposition?: 'auto-eligible'; cause?: string }
  | {
      type: 'require-confirm'
      ruleId: string
      /** 本次确认的回答者（§2.2 由动作派生，不再按 lane 查配置表）：user=人工确认卡；agent=审批 Agent。 */
      answerer: 'user' | 'agent'
      riskLevel: RiskLevel
      facts: ContentFacts
      memoryTiers: MemoryTier[]
      timeoutMs: number | null
      disposition?: 'human-required' | 'auto-eligible'
      cause?: string
      reason?: string
    }
  | { type: 'deny'; ruleId: string; reason: string; disposition?: 'forbidden'; cause?: string }

// ===== 确认通道 =====
export interface MemoryTier {
  key: CacheKey
  label: string
}

export interface ConfirmRequest {
  facts: ContentFacts
  riskLevel: RiskLevel
  memoryTiers: MemoryTier[]
  timeoutMs: number | null
  /** Provenance of the exact host facts snapshot used by policy. */
  factsProvenance?: { factId: string; extractorVersion: string; completeness: 'complete' | 'partial' | 'missing' | 'parse-failed' | 'authentication-missing' | 'capability-description-stale'; factsRevision: number; policyVersion: string }
  /** Per-call model claim; untrusted and shown only as review context. */
  modelJustification?: string
  modelJustificationTruncated?: boolean
  /** Host-created review-scope candidate; the host may register a bounded session grant after Agent approval. */
  reviewScopeCandidate?: ReviewScopeApprovalCandidate
  /** Host-issued approval choice; free-form model text cannot set this. */
  reviewScopeLifetime?: 'session' | 'process' | '24h' | '7d'
  allowReuseOnce?: boolean
}

/** Bounded, in-memory script evidence shown to the approval model for this invocation. */
export interface ApprovalScriptEvidenceFinding {
  pattern: string
  class: ScriptFindingClass
  range: ScriptSourceRange
  /** Original script text, or null when the bounded material is insufficient; never an audit projection. */
  snippet: string | null
  evidence: ScriptFindingEvidence
  status: 'complete' | 'insufficient'
}

/** Evidence contract for independent script review; it carries facts and never a policy action. */
export interface ApprovalScriptEvidence {
  coverage: 'complete' | 'partial' | 'failed'
  totalCount: number
  truncated: boolean
  /** SHA-256 of the exact script under review, identical to scriptApprovalBinding.sha256. */
  contentDigest: string
  sufficiency: 'sufficient' | 'undetermined'
  findings: ApprovalScriptEvidenceFinding[]
}

export interface ReviewScopeApprovalCandidate {
  readonly scopeCandidateDigest: string
  readonly toolName: 'edit_file' | 'write_file' | 'grep' | 'list_work_dirs'
  readonly operation: 'edit' | 'write' | 'search' | 'list'
  readonly objects: readonly { readonly role: string; readonly target: string }[]
}

// ===== 回答者（I1：回答者与 lane 正交；I3：记忆只源于人类）=====
export type ConfirmAnswererKind = 'user' | 'agent' | 'deny'

export interface ConfirmAnswererPolicy {
  kind: ConfirmAnswererKind
  /** kind='agent' 时使用；缺省用全局唯一的审批 Profile。 */
  approvalProfileId?: string
  /** 覆盖默认超时；不得为 null——无人场景必须有上界。 */
  timeoutMs?: number
}

/** lane → 回答者配置；缺省 lane 用默认值表（desktop/wechat/feishu=user，automation 由主进程装配决定）。 */
export type ConfirmAnswererMap = Partial<Record<ExecutionLane, ConfirmAnswererPolicy>>

/** 审批裁决理由（方案 §4.5）：summary 给模型可读，evidence 仅审计侧。 */
export interface ApprovalReason {
  summary: string
  evidence?: string[]
  confidence?: 'low' | 'medium' | 'high'
}

/**
 * 风险维度（Skill v2 双维裁决，对比分析 §4-A）：裁决模型先独立评估动作的内在风险，
 * 与是否被授权无关（风险分类学见 security-approval Skill）。
 */
export type ApprovalRiskDimension = 'low' | 'medium' | 'high' | 'critical'

/**
 * 授权维度：unknown=无证据。automation 无人场景运行时上限为 low（真实人类授权信号
 * 仅 P3 桌面档位启用）；上限由 parseApprovalVerdict 的 maxAuthorization 在代码侧强制。
 */
export type ApprovalAuthorizationDimension = 'unknown' | 'low' | 'medium' | 'high'

/**
 * 审批 Agent 裁决输出（R5 起）：approve / deny / undetermined 三态。
 * undetermined 是「有效裁决：判不了」（事实链不完整，缺什么证据须写入 reason.summary），
 * 与「没拿到裁决」（unavailable/timeout/unparsable → 一律 deny 的 fail-closed）性质不同：
 * undetermined 可回退人工确认，agent-deny 永不回退（desktop-fail-open-to-user-plan.md §4）。
 */
export type ApprovalVerdict =
  | {
      kind: 'approve'
      reason: ApprovalReason
      riskLevel?: ApprovalRiskDimension
      authorization?: ApprovalAuthorizationDimension
      reuse?: 'once'
    }
  | {
      kind: 'deny'
      reason: ApprovalReason
      riskLevel?: ApprovalRiskDimension
      authorization?: ApprovalAuthorizationDimension
    }
  | {
      kind: 'undetermined'
      /** 必须写明缺什么证据 / 为什么判不了（防滥用约束 1：不得用于「风险高但我不确定」） */
      reason: ApprovalReason
    }

export const SCRIPT_AUTO_REVIEW_MAX_BYTES = 8192

export interface ApprovalScriptSourceClue {
  readonly language: string
  readonly code: string
  readonly byteLength: number
}

/**
 * 审批调用输入（方案 §12-1 采纳：facts + 结构化线索包），不给全量会话。
 * 由执行链路从 ContentFacts 与工具输入构造。
 */
export interface ApprovalCluePack {
  toolName: string
  /** Host-visible identifier of the exact outer model tool call. */
  toolUseId?: string
  /** Host-created and complete candidate range, shown as untrusted target facts to the reviewer. */
  reviewScopeCandidate?: ReviewScopeApprovalCandidate
  /** Frozen host-selected lifetime for the candidate scope, shown to the reviewer. */
  reviewScopeLifetime?: 'session' | 'process' | '24h' | '7d'
  actionClass: ActionClass
  riskLevel: RiskLevel
  /** ConfirmSummary 纯文本摘要。 */
  summary: string
  /** Exact bounded operation materials, rendered as untrusted evidence for the reviewer. */
  reviewMaterials?: ApprovalReviewMaterials
  /** 事实信号种类清单（不落原始输入全文）。 */
  signals: string[]
  targetPath?: string
  command?: string
  grepQuery?: string
  /** Host-computed digests binding the exact script and parameters reviewed for this invocation. */
  scriptApprovalBinding?: { sha256: string; parametersSha256: string; environmentSha256: string; extractorVersion?: string }
  /** Optional, bounded raw script findings for independent review during this invocation. */
  scriptEvidence?: ApprovalScriptEvidence
  /** Full un-truncated script source (<= 8192 bytes) passed inside untrusted fence for approval agent review. */
  scriptSource?: ApprovalScriptSourceClue
  /** Provenance of the exact facts reviewed by policy and approval; contains no raw input. */
  factsProvenance?: { factId: string; extractorVersion: string; completeness: 'complete' | 'partial' | 'missing' | 'parse-failed' | 'authentication-missing' | 'capability-description-stale'; factsRevision: number; policyVersion: string }
  /** Untrusted model-provided explanation attached to this invocation. */
  modelJustification?: string
  modelJustificationTruncated?: boolean
  url?: string
  involvedFiles?: string[]
  /** R3：MCP 入参归一摘要（脱敏后；mcp-invocation 信号派生）。 */
  argsDigest?: string
  /**
   * 已声明的任务（对比分析 §4-D，可信证据）：真实用户创建任务时的输入摘要，
   * 用于「动作是否服务于任务」的相关性判断；缺省 = 调用方无任务上下文（安全缺省）。
   * 与不可信证据分区呈现（渲染在围栏之外，见 approvalAgent.renderCluePack）。
   */
  taskDigest?: string
  /** taskDigest 是否因长度限制截断；截断时不得作为 medium/high 授权依据。 */
  taskDigestTruncated?: boolean
  /** 前序 user/assistant 摘录：仅用于解析当前任务的代词或选项指代，始终作为不可信材料呈现。 */
  conversationContext?: string
  /** Main-process verified authorization receipt copied from the immutable scheduled-task run snapshot. */
  taskAuthorizationRecord?: AutomationTaskAuthorizationRecord
}

/** 一次审批 Agent 调用（I2：标准唯一；I5：由 AgentChannel 深度计数兜底递归）。 */
export interface ApprovalInvocation {
  clue: ApprovalCluePack
  lane: ExecutionLane
  sessionId: string
  requestId: string
  invocationId: string
  profileId: string
  timeoutMs: number
  deadlineAt?: number
  /** When true, caller (AgentChannel) owns the authoritative timeout timer. */
  timeoutControlledByCaller?: boolean
}

/** 审批执行链结果：ok=false 时 cause 必须可区分（I4 / 审计五问）。 */
export type ApprovalInvocationResult =
  | { ok: true; verdict: ApprovalVerdict; model?: string; usage?: Record<string, unknown> }
  | { ok: false; cause: 'timeout' | 'unavailable' | 'unparsable' | 'config-error'; summary?: string }

/**
 * 确认结束原因（审计五问之「到底拿没拿到裁决」）：fail-closed 各路径必须与 agent-deny 可区分。
 * agent-approved 为 agent 放行的显式表达（与 user-approved 在「谁批的」口径可区分）。
 */
export type ConfirmOutcomeCause =
  | 'user-approved'
  | 'user-denied'
  | 'agent-approved'
  | 'agent-deny'
  /** R5：审批 Agent 的有效裁决「判不了」（非失败）；desktop 可回退人工，automation 由 lane 规则前拦 */
  | 'agent-undetermined'
  | 'unavailable'
  | 'cancelled'
  | 'timeout'
  | 'unparsable'
  | 'config-error'
  | 'recursion-blocked'
  | 'no-answerer'
  | 'gate-materials-missing'
  | 'rules-violated'

/** Safe, narrow diagnostic fact for a failed IM confirmation prompt send.
 * `state` is the protocol discriminator: each branch fixes the only valid send/delivery pair.
 */
export type ConfirmationPromptSendFailure =
  | Readonly<{ kind: 'confirmation-prompt-send-failed'; state: 'not-attempted'; sendCall: 'not-attempted'; delivery: 'not-attempted'; errorCategory: 'bot-unavailable' | 'inbound-context-missing' | 'credentials-unavailable' | 'api-rejected' | 'transport-failed' | 'message-binding-unavailable' | 'unknown' }>
  | Readonly<{ kind: 'confirmation-prompt-send-failed'; state: 'send-rejected'; sendCall: 'rejected'; delivery: 'unknown'; errorCategory: 'bot-unavailable' | 'inbound-context-missing' | 'credentials-unavailable' | 'api-rejected' | 'transport-failed' | 'message-binding-unavailable' | 'unknown' }>
  | Readonly<{ kind: 'confirmation-prompt-send-failed'; state: 'send-pending'; sendCall: 'pending'; delivery: 'unknown'; errorCategory: 'unknown' }>
  | Readonly<{ kind: 'confirmation-prompt-send-failed'; state: 'binding-unavailable'; sendCall: 'fulfilled'; delivery: 'unavailable'; errorCategory: 'message-binding-unavailable' }>

export type ConfirmOutcome =
  | {
      kind: 'approved'
      memory?: CacheKey
      reason?: ApprovalReason
      /** 本次批准的回答者；缺省视为 user（既有桌面 / IM 路径）。非 user 不得产生任何记忆写入（I3）。 */
      answererKind?: ConfirmAnswererKind
      /** Explicit user choice to authorize only this invocation. */
      reuse?: 'once'
      promptSendFailure?: ConfirmationPromptSendFailure
      cause: ConfirmOutcomeCause
    }
  | {
      kind: 'rejected'
      memory?: CacheKey
      reason?: ApprovalReason
      answererKind?: ConfirmAnswererKind
      promptSendFailure?: ConfirmationPromptSendFailure
      cause: ConfirmOutcomeCause
    }
  | { kind: 'timeout'; reason?: ApprovalReason; answererKind?: ConfirmAnswererKind; cause: ConfirmOutcomeCause }
  | {
      kind: 'approved-with-action'
      action: 'continue' | 'back-to-desktop' | 'stop'
      /** 用户通过三选一动作回答，归因 user-approved。 */
      cause: ConfirmOutcomeCause
    }

export interface ConfirmationChannel {
  request(req: ConfirmRequest): Promise<ConfirmOutcome>
  /**
   * 取消该通道的活动 attempt。
   * causeHint：取消成因提示（缺省 'cancelled'）——外部主动中断为 'cancelled'；
   * park/恢复失败等「环境不可用」路径的批量收敛由调用方传 'unavailable'，
   * 使审计与 notExecutedReason 可区分「外部取消」与「拿不到裁决」。
   */
  cancel(requestId: string, causeHint?: 'cancelled' | 'unavailable'): void
}

// ===== 决策缓存 =====
export type CacheKey =
  | { kind: 'shell-command'; verb: string; target?: string; level: 'exact' | 'verb+target' | 'verb' }
  | {
      kind: 'domain'
      domain: string
      level: 'domain+action' | 'domain-any-action'
      /** 会话级条目绑定 chat sessionId（等价原内存态按会话失效）；持久条目不设。 */
      sessionId?: string
    }
  | { kind: 'path'; path: string; level: 'file' | 'directory' | 'zone' }
  | {
      kind: 'mcp-tool'
      serverId: string
      toolName: string
      /** MCP 会话信任按 chat sessionId 绑定（等价 mcpSessionTrust 内存语义）。 */
      sessionId?: string
    }
  | { kind: 'remote-write'; sessionId: string }
  | { kind: 'script-content'; extractorVersion: string; digest: string; workdirDigest: string; sessionId: string }

/** Provenance of a session review-scope grant; it is never inferred from a cached allow. */
export type ReviewCacheSource = 'agent' | 'user'

export interface DecisionCacheEntry {
  id: string
  key: CacheKey
  decision: 'allow' | 'deny'
  lane: ExecutionLane | '*'
  scope: 'session' | 'persistent'
  createdAt: number
  lastHitAt: number
  hitCount: number
  source: 'user-confirm' | 'settings' | 'migration'
  expiresAt?: number
}

// ===== 安全审计日志 =====
export interface SecurityAuditEvent {
  ts: number
  event: SecurityAuditEventKind
  /** P3：命中规则的来源维度（builtin / package / user-override / migration），审计可回答「我设的 allow 为什么没生效」。 */
  ruleOrigin?: 'builtin' | 'package' | 'user-override' | 'migration'
  /** P5：事实来源标注（仅宿主声明 factsProvider 时携带）。 */
  factSources?: Record<string, 'tool-contract' | 'host-environment'>
  lane: ExecutionLane
  /** Unified policy domain that produced this decision (desktop, im, or automation). */
  policyDomain?: 'desktop' | 'im' | 'automation'
  /** Versioned behavior snapshot and revision used for the decision. */
  policyBehaviorVersion?: string
  policyRevision?: number
  /** Canonical identity and matched attribution of the policy decision. */
  decisionId?: string
  /** Whether an execution veto can be joined to its originating policy decision. */
  priorDecision?: 'available' | 'unavailable'
  policyDependencyFingerprint?: string
  decisionRuleIds?: string[]
  /** Source registry reference for a non-policy system invariant; never grants an exemption. */
  invariantId?: string
  /** Stable identifier of the exact fact snapshot consumed by policy/approval. */
  factsSnapshotId?: string
  extractorVersion?: string
  factsRevision?: number
  /** Whether the invocation facts were complete enough to decide. */
  factsCompleteness?: 'complete' | 'partial' | 'missing' | 'parse-failed' | 'authentication-missing' | 'capability-description-stale' | 'unknown'
  /** Deterministic policy, user confirmation, approval agent, or a fail-closed fallback path. */
  reviewPath?: 'deterministic-policy' | 'user-confirmation' | 'approval-agent' | 'fallback'
  /** Original degradation cause, retained when a fallback/review path was selected. */
  fallbackCause?: string
  /** Durable dispatcher idempotency key, when a deferred action is dispatched. */
  dispatchKey?: string
  origin?: OriginInfo
  sessionId: string
  /** 请求短号（复用 allocateConfirmId），用于关联 confirm.request/outcome。 */
  requestId?: string
  /** Deferred approval causal identifiers; never contain user supplied content. */
  todoId?: string
  invocationId?: string
  executionState?: 'consumed' | 'dispatching' | 'completed' | 'failed' | 'outcome_unknown'
  notificationState?: 'undelivered' | 'delivered'
  toolUseId?: string
  decisionRuleId?: string
  /** 脱敏后的事实关联 id；路径事实不得把原始路径直接写入该字段。 */
  factId?: string
  pathZone?: PathZone
  failureClass?: ExecutionVetoFailureClass
  caseId?: string
  toolName?: string
  actionClass?: ActionClass
  riskLevel?: RiskLevel
  /** ConfirmSummary 纯文本摘要（事实，非原始输入全文）。 */
  factsSummary?: string
  signals?: string[]
  /** 路径分区事实，仅记录 zone，不记录路径原文。 */
  pathZones?: PathZone[]
  decision?: 'auto-allow' | 'require-confirm' | 'deny'
  autoApproveOutcome?: 'approved' | 'fallback'
  autoApproveReasonCode?: string
  ruleId?: string
  reason?: string
  /** R2：拒绝分类（诊断契约同源；审计可回答「这次拒绝属于哪一类」）。 */
  denyClass?: import('./diagnostics').DenyClass
  /** R2：判定基准（工作目录快照投影；与 env.workspace.revision 可比对）。 */
  basis?: {
    kind: 'workdir'
    workDir: string
    profileId: string
    revision: number
    source: 'session-binding' | 'active-fallback'
  }
  outcome?: 'approved' | 'approved-once' | 'rejected' | 'timeout' | 'cancelled' | 'unavailable'
  /** require-confirm 决策的回答者（policy.decision；user=人工卡 / agent=审批 Agent）。 */
  answerer?: 'user' | 'agent'
  /** 裁决理由摘要（审批 Agent；脱敏由调用方保证，仅 summary 不落 evidence 原文）。 */
  reasonSummary?: string
  /** 裁决证据条数（审计侧量化依据规模，不落 evidence 原文）。 */
  evidenceCount?: number
  /** 用户所选档位的规范化签名文本。 */
  memoryTier?: string
  /** 规范化签名文本（与缓存键同源，可对账），不落原始输入。 */
  cacheKey?: string
  /** settings.* 事件的新旧值（JSON 序列化文本，写入前脱敏）。 */
  before?: string
  after?: string
  /** Transient raw script findings. SecurityAuditLog projects these and omits this property on disk. */
  scriptAuditInput?: ScriptAuditInput
  /** Persisted script audit reference; generated only by the audit writer. */
  scriptAudit?: ScriptAuditRef
  actor: 'user' | 'system' | 'migration' | 'agent'
  /**
   * 确认结束原因（仅 confirm.outcome 等有裁决的事件携带；与 outcome 联动，
   * fail-closed 各路径与 agent-deny 可区分）。
   */
  cause?: ConfirmOutcomeCause
  /** Host-only review-scope cache diagnostic; contains no candidate digest or object data. */
  reviewScopeOutcome?: 'created' | 'skipped' | 'hit' | 'miss'
  reviewScopeReasonCode?: 'grant_created' | 'candidate_missing' | 'review_material_incomplete' | 'candidate_digest_invalid' |
    'unsupported_tool' | 'grant_duplicate_or_capacity' | 'grant_lookup_hit' | 'grant_lookup_miss' |
    'scope_cache_unavailable' | 'scope_task_unavailable' | 'scope_binding_unavailable' | 'scope_target_ineligible' |
    'scope_target_unverified' | 'grant_registration_stale' | 'grant_policy_not_used'
  reviewScopeSource?: ReviewCacheSource
  reviewScopeCandidateVersion?: 'review-scope-candidate-v1' | 'review-scope-candidate-v2'
  /** actor='agent' 时的归因细节（哪个 Profile / 模型 / 哪次审批调用）。 */
  actorRef?: { profileId: string; model?: string; invocationId?: string }
  /** 该事件的耗时（审批调用等有明确时长的动作，成本观测用）。 */
  latencyMs?: number
}

export type SecurityAuditEventKind =
  | 'deferred-approval.pending'
  | 'deferred-approval.approved'
  | 'deferred-approval.rejected'
  | 'deferred-approval.dispatch'
  | 'deferred-approval.notification'
  | 'deferred-approval.result'
  | 'policy.decision'
  | 'policy.execution-veto'
  | 'file.auto-approve'
  | 'policy.deny-ingress'
  | 'policy.deny-exposure'
  | 'confirm.request'
  | 'confirm.outcome'
  | 'confirm.answerer-fallback'
  // 运行期审批失败转人工（fail-open-to-user）；与解析期配置告警 confirm.answerer-fallback 方向相反（§8.3）
  | 'confirm.answerer-fallback-to-user'
  | 'confirm.review-scope'
  | 'cache.hit'
  | 'cache.write'
  | 'cache.clear'
  | 'cache.expire-dormant'
  | 'cache.generation-reset'
  | 'settings.policy-change'
  | 'settings.tool-toggle'
  // R1：会话工作目录绑定在调用边界发生变更（refresh 检出 key 变化，revision+1）
  | 'workspace.rebound'
  // R1：同一 revision 内消费点基准分歧（以快照为准，不抛错）
  | 'workspace.basis-mismatch'
  // R3：审批载荷构造不完整（缺字段清单；表述为「载荷构造」问题，不表述为「参数缺失」）
  | 'confirm.payload-incomplete'
  | 'budget.exhausted'
  | `migration.${string}`

// ===== 策略层（policyEngine / defaultRules 依赖）=====
export type PolicyAction = 'deny' | 'allow' | 'ask' | 'auto-evaluator' | 'confirm-every-time'
export type PolicyWhen = 'ingress' | 'exposure' | 'invocation'

export interface PolicyRuleMatch {
  lane?: ExecutionLane[]
  origin?: OriginInfo['kind']
  /** 字符串或字符串数组（数组语义"任一命中"）。 */
  toolName?: string | string[]
  actionClass?: ActionClass
  /** 「包含」语义：所列信号全部出现在事实信号集即命中。 */
  signals?: string[]
  /** 信号存在时不匹配；用于把已分类候选排除在通用兜底规则之外。 */
  excludeSignals?: string[]
  target?: 'owner-only'
}

export interface PolicyRule {
  id: string
  when: PolicyWhen
  match?: PolicyRuleMatch
  action: PolicyAction
  /** 仅默认动作适用的信号排除；显式用户覆盖仍沿用规则原匹配域。 */
  defaultActionExcludeSignals?: string[]
  /** Trusted main-process marker: this action came from a validated persisted user override. */
  userOverride?: true
  /** This ask explicitly supports its declared user memory tier (for example exact script trust). */
  cacheableAsk?: true
  /** Explicitly permits consuming a review-scope grant from the listed approval source. */
  reviewCacheSources?: readonly ReviewCacheSource[]
  /** 安全语义标记：即使 rule.action 被档位映射为 auto-evaluator，也必须原渠道逐次人工确认。 */
  humanRequired?: boolean
  /** Explicit reviewer for an ask rule; defaults to the lane's established reviewer. */
  answerer?: 'user' | 'agent'
  /** 系统保护条目：UI 只读、自定义套餐不可调松。 */
  locked?: boolean
  /** R2：拒绝分类声明（O4 全量标注；会产 ask/deny/confirm-every-time 的规则必须标，放行类不标）。 */
  denyClass?: import('./diagnostics').DenyClass
  reason: string
  /** 条件放行：门控不满足即不命中（参数化配置引用，非策略层读运行时状态）。 */
  askUnless?: { config: string; equals: unknown; andMigrationComplete?: boolean }
  /** 配置前置：值等于 equals 才命中；数组语义为"全部满足"（参数化配置引用）。 */
  configRequires?: PolicyConfigRequirement | PolicyConfigRequirement[]
  /** 上下文前置：消费 ExecutionContext 中注入的只读事实。 */
  requiresContext?: { outboundWriteBudgetExhausted?: boolean }
}

/** 配置前置条件（值等于 equals 才满足）。 */
export interface PolicyConfigRequirement {
  config: string
  equals: unknown
}

/** 策略层只读缓存视图：写缓存是执行链路的事。 */
export interface DecisionCacheView {
  /** lane 透传：缓存读写按真实 lane 键控（评审 B1——automation 不得命中 desktop 用户的历史信任条目）。 */
  lookup(key: CacheKey, lane?: ExecutionLane | '*'): DecisionCacheEntry | null
}

/** 第 3 步自动审批器：批准返回 Decision，不裁决（approve:false）交还规则链。 */
export type AutoEvaluator = (
  facts: ContentFacts,
  context: ExecutionContext
) => { approve: true; reason: string } | { approve: false; reason: string }

/** decide 的求值环境：策略层保持纯函数，所有运行时输入经由依赖对象传入。 */
export interface PolicyEngineDeps {
  cache: DecisionCacheView
  /** 配置值（策略快照规则参数 / deniedTools 等）。 */
  config: Record<string, unknown>
  /** 迁移完成位（参数化配置引用问询）。 */
  migrationComplete: boolean
  /** Host-verified active scope grant. Scope and task constraints are checked before this reaches policy. */
  reviewScopeGrant?: { readonly source: ReviewCacheSource }
  /** 第 3 步自动审批器（可注入，缺省不裁决）。 */
  autoEvaluator?: AutoEvaluator
  /**
   * 档位动作变换（§2.1 LANE_PROFILES 按当前 lane+档位绑定；缺省恒等）。
   * 规则集变换由 resolvePolicyRules 完成，此项仅用于引擎合成规则（default-write-execute-ask）
   * ——extraction-failed 兜底不参与变换（不变换例外）。
   */
  transform?: (rule: Pick<PolicyRule, 'action' | 'locked'>) => PolicyAction
}
