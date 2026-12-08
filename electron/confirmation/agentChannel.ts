import { createHash } from 'node:crypto'
import {
  SCRIPT_AUTO_REVIEW_MAX_BYTES,
  type ApprovalCluePack,
  type ApprovalInvocation,
  type ApprovalInvocationResult,
  type ConfirmAnswererPolicy,
  type ConfirmOutcome,
  type ConfirmRequest,
  type ConfirmationChannel,
  type ExecutionLane
} from '../../src/shared/confirmation/types'
import { signalChatCancel } from '../chatCancelRegistry'
import { AGENT_TURN_TIMEOUT_ABORT_REASON } from '../../packages/agent-sdk/src/turn'
import type { AuditSink } from './audit'
import type { ApprovalAdmissionLike } from '../runtime/agentRuntime'

function renderCommandSequence(parts: ReadonlyArray<{ text: string; connector?: string }>): string {
  const kept = parts.filter((p) => p.text)
  return kept.map((p, i) => (i === 0 ? p.text : `${p.connector ?? '&&'} ${p.text}`)).join(' ')
}

/** 审批调用默认超时上界（方案 §12-2 取值 30s）；req.timeoutMs / policy.timeoutMs 可覆盖，必须有上界。 */
export const DEFAULT_AGENT_APPROVAL_TIMEOUT_MS = 30_000

/** P1-E(c)：线索包 [命令] 字段最多列出的子命令条数（超出以总数标注，保持有界）。 */
export const CLUE_COMMAND_MAX = 5
/** Script evidence is bounded; any loss of evidence requires a human decision. */
const SCRIPT_EVIDENCE_MAX_FINDINGS = 16
const SCRIPT_EVIDENCE_MAX_BYTES = 24 * 1024
const SCRIPT_EVIDENCE_MAX_SNIPPET_CHARS = 2_000

/**
 * P1-4 修复：递归兜底以「审批会话」为作用域（同调用树语义），不再是全局计数——
 * 审批执行链（approvalAgent）创建内部会话后标记，收敛后解除；只有确认请求本身
 * 来自**进行中的审批内部会话**（即豁免失效、gate 守卫被绕过的场景）才算递归。
 * 不同会话/不同 lane 的并发审批互不影响，审计归因不再失真。
 */
const activeApprovalSessions = new Set<string>()

export function markApprovalSessionActive(sessionId: string): void {
  activeApprovalSessions.add(sessionId)
}

export function unmarkApprovalSessionActive(sessionId: string): void {
  activeApprovalSessions.delete(sessionId)
}

let invocationSeq = 0

/**
 * 「拿不到裁决」四条语义严格分立（§5.2）：agent-deny=模型判定拒绝 / timeout=超出时间上界 /
 * cancelled=外部主动中断 / unavailable=拿不到准入位或模型与会话失败。
 * 取消不再混入 unavailable——审计可按 cause 还原真实成因。
 */
function summaryFor(cause: 'timeout' | 'unavailable' | 'unparsable' | 'config-error' | 'cancelled'): string {
  switch (cause) {
    case 'timeout':
      return '安全审批超时，已按拒绝处理。可改用只读方式完成，或缩小操作范围后重试。'
    case 'unparsable':
      return '安全审批输出无法解析，已按拒绝处理。'
    case 'config-error':
      return '安全审批配置不可用，已按拒绝处理。'
    case 'cancelled':
      return '安全审批已被取消，本次操作未执行。'
    default:
      return '安全审批服务暂不可用，已按拒绝处理。请改用只读方式或稍后重试。'
  }
}

/**
 * 从事实信号提取结构化线索（方案 §12-1：目标路径 / 命令 / URL），不给全量会话。
 * P1-E(c)（D7）：[命令] 覆盖全部子命令（前 N 条 + 总数标注，有界）——
 * 旧实现只取 commands[0]，真正触发 high 风险的后续子命令（如 whoami）不进线索包。
 */
export function deriveClueExtras(facts: ConfirmRequest['facts']): Partial<ApprovalCluePack> {
  const extras: Partial<ApprovalCluePack> = {}
  for (const s of facts.signals) {
    if (s.kind === 'path-target' && !extras.targetPath) extras.targetPath = s.path
    if (s.kind === 'script-path-extraction' && s.contentDigest && s.parametersDigest && s.environmentDigest && !extras.scriptApprovalBinding) {
      extras.scriptApprovalBinding = {
        sha256: s.contentDigest,
        parametersSha256: s.parametersDigest,
        environmentSha256: s.environmentDigest,
        ...(facts.extractorVersion ? { extractorVersion: facts.extractorVersion } : {})
      }
    }
    if (s.kind === 'grep-invocation' && !extras.grepQuery) {
      const options = [
        s.glob ? `glob=${s.glob}` : undefined,
        s.outputMode ? `output_mode=${s.outputMode}` : undefined,
        s.ignoreCase !== undefined ? `ignore_case=${s.ignoreCase}` : undefined,
        s.includeIgnored !== undefined ? `include_ignored=${s.includeIgnored}` : undefined,
        s.multiline !== undefined ? `multiline=${s.multiline}` : undefined,
        s.context !== undefined ? `context=${s.context}` : undefined,
        s.headLimit !== undefined ? `head_limit=${s.headLimit}` : undefined,
        s.timeoutSeconds !== undefined ? `timeout=${s.timeoutSeconds}` : undefined
      ].filter((value): value is string => Boolean(value))
      extras.grepQuery = `path=${s.path}; pattern=${s.pattern}${options.length ? `; ${options.join('; ')}` : ''}`
    }
    if (s.kind === 'command-sequence' && !extras.command && s.commands.length > 0) {
      const rendered = renderCommandSequence(
        s.commands.slice(0, CLUE_COMMAND_MAX).map((cmd) => ({
          text: [cmd.verb, ...cmd.args].join(' '),
          connector: cmd.connector
        }))
      )
      extras.command =
        s.commands.length > CLUE_COMMAND_MAX ? `${rendered} （共 ${s.commands.length} 条）` : rendered
      const files = s.commands.flatMap((cmd) => (cmd.redirectTarget ? [cmd.redirectTarget] : []))
      if (files.length > 0) extras.involvedFiles = files
    }
    if (s.kind === 'network-egress' && !extras.url && s.domains.length > 0) extras.url = s.domains[0]
    // R3：MCP 调用事实 → 线索包（url 优先，其次 path；附脱敏入参摘要）
    if (s.kind === 'script-source') {
      extras.scriptSource = { language: s.language, code: s.code, byteLength: s.byteLength }
    }
    if (s.kind === 'mcp-invocation') {
      if (!extras.url && s.targetUrl) extras.url = s.targetUrl
      if (!extras.targetPath && !extras.url && s.targetPath) extras.targetPath = s.targetPath
      if (!extras.argsDigest && s.argsDigest) extras.argsDigest = s.argsDigest
    }
  }
  if (facts.toolName === 'run_shell' && !extras.command && facts.summary?.text?.trim()) {
    extras.command = facts.summary.text.trim()
  }
  const scriptAnalysis = facts.signals.find((signal) => signal.kind === 'script-analysis')
  const pathExtraction = facts.signals.find((signal) => signal.kind === 'script-path-extraction')
  const scriptDigest = extras.scriptApprovalBinding?.sha256
  if (scriptAnalysis?.findings !== undefined && scriptDigest) {
    const coverage = scriptAnalysis.coverage ?? 'failed'
    let truncated = scriptAnalysis.totalCount !== undefined && scriptAnalysis.totalCount > scriptAnalysis.findings.length
    const findings: NonNullable<ApprovalCluePack['scriptEvidence']>['findings'] = []
    for (const finding of scriptAnalysis.findings) {
      const boundedSnippet = Array.from(finding.snippet).slice(0, SCRIPT_EVIDENCE_MAX_SNIPPET_CHARS).join('')
      const complete = boundedSnippet.trim().length > 0 && boundedSnippet.length === finding.snippet.length
      const projected = {
        pattern: finding.pattern,
        class: finding.class,
        range: { ...finding.range },
        snippet: complete ? boundedSnippet : null,
        evidence: structuredClone(finding.evidence),
        status: complete ? 'complete' as const : 'insufficient' as const
      }
      if (findings.length >= SCRIPT_EVIDENCE_MAX_FINDINGS || Buffer.byteLength(JSON.stringify([...findings, projected]), 'utf8') > SCRIPT_EVIDENCE_MAX_BYTES) {
        truncated = true
        break
      }
      findings.push(projected)
      if (!complete) truncated = true
    }
    if (findings.length < scriptAnalysis.findings.length) truncated = true
    extras.scriptEvidence = {
      coverage,
      totalCount: scriptAnalysis.totalCount ?? scriptAnalysis.findings.length,
      truncated,
      contentDigest: scriptDigest,
      sufficiency: coverage === 'complete' && !truncated && findings.length === scriptAnalysis.findings.length && findings.every((finding) => finding.status === 'complete')
        && !(pathExtraction?.kind === 'script-path-extraction' && pathExtraction.dynamicKinds?.includes('unresolved-write-target') && pathExtraction.sourceEvidenceComplete !== true)
        ? 'sufficient'
        : 'undetermined',
      findings
    }
  }
  return extras
}

/**
 * P2-3 AgentChannel：把一次审批 Agent 调用包装为 ConfirmOutcome（I1 回答者位置）。
 * - 不产生 memory（I3：裁决永不落缓存，返回值类型上就不含 memory）；
 * - fail-closed（I4）：超时 / 失败 / 不可解析一律 rejected，cause 与 agent-deny 可区分；
 * - I5 深度计数兜底：审批进行中再进入确认 → 立即 rejected(cause=recursion-blocked)；
 * - 审计 confirm.request / confirm.outcome 成对，actor='agent' + actorRef + latencyMs（审计五问）。
 */
export class AgentChannel implements ConfirmationChannel {
  /** 每次 attempt 独立持有取消/收敛出口；禁止并发 request 互相覆盖。 */
  private readonly inflight = new Map<
    string,
    {
      settle: (r: ApprovalInvocationResult | { ok: false; cause: 'cancelled'; summary?: string }) => void
      cancel: () => void
    }
  >()

  constructor(
    private readonly deps: {
      lane: ExecutionLane
      requestId: string
      turnId?: string
      sessionId: string
      toolName: string
      toolUseId?: string
      policy: ConfirmAnswererPolicy
      /** 已声明的任务（D，可信证据）：装配方从外层任务上下文透传；缺省 = 无任务上下文。 */
      taskDigest?: string
      taskDigestTruncated?: boolean
      /** Exact host task/context identity. Used only as a host completeness prerequisite, never shown as authority. */
      reviewScopeTaskIdentity?: string
      /** Positive host attestation that the task and selected reference excerpt reached the reviewer intact. */
      reviewScopeEvidenceComplete?: boolean
      /** 前序对话只解析当前任务指代；审批器必须视为不可信材料。 */
      conversationContext?: string
      /** Confirmed permission receipt frozen by the host in this automation run snapshot. */
      taskAuthorizationRecord?: import('../../src/shared/automationTaskTypes').AutomationTaskAuthorizationRecord
      audit?: AuditSink
      invokeApproval: (inv: ApprovalInvocation) => Promise<ApprovalInvocationResult>
      /** 安全审批专属容量池；不占用普通 Agent turn 的 application admission 名额。 */
      approvalAdmission?: ApprovalAdmissionLike
      deadlineAt?: number
    }
  ) {}

  async request(req: ConfirmRequest): Promise<ConfirmOutcome> {
    const profileId = this.deps.policy.approvalProfileId ?? 'approval-default'
    invocationSeq += 1
    const invocationId = `approval-${Date.now()}-${invocationSeq}`
    // 每次 attempt 使用唯一内层 ID，避免同一 AgentChannel 的并发/迟到取消互相串扰。
    const innerRequestId = `${this.deps.requestId}:approval:${invocationId}`

    // ===== I5 兜底：确认请求来自进行中的审批内部会话（豁免失效）→ 立即 fail-closed =====
    if (activeApprovalSessions.has(this.deps.sessionId)) {
      const cause = 'recursion-blocked' as const
      this.deps.audit?.record({
        ts: Date.now(),
        event: 'confirm.outcome',
        lane: this.deps.lane,
        sessionId: this.deps.sessionId,
        requestId: this.deps.requestId,
        toolName: this.deps.toolName,
        outcome: 'rejected',
        cause,
        actor: 'agent',
        actorRef: { profileId, invocationId }
      })
      return {
        kind: 'rejected',
        answererKind: 'agent',
        cause,
        reason: { summary: '安全策略无法完成裁决：审批会话内不允许再进入确认流程，已拒绝。' }
      }
    }

    const clue = {
      toolName: req.facts.toolName,
      ...(this.deps.toolUseId ? { toolUseId: this.deps.toolUseId } : {}),
      actionClass: req.facts.actionClass,
      riskLevel: req.riskLevel,
      summary: req.facts.summary.text,
      ...(req.facts.reviewMaterials ? { reviewMaterials: structuredClone(req.facts.reviewMaterials) } : {}),
      signals: req.facts.signals.map((s) => s.kind),
      ...(req.factsProvenance ? { factsProvenance: { ...req.factsProvenance } } : {}),
      ...deriveClueExtras(req.facts),
      ...(req.reviewScopeCandidate ? { reviewScopeCandidate: structuredClone(req.reviewScopeCandidate) } : {}),
      ...(req.reviewScopeCandidate && req.reviewScopeLifetime ? { reviewScopeLifetime: req.reviewScopeLifetime } : {}),
      ...(req.modelJustification ? { modelJustification: req.modelJustification } : {}),
      ...(req.modelJustificationTruncated ? { modelJustificationTruncated: true } : {}),
      ...(this.deps.taskDigest ? {
        taskDigest: this.deps.taskDigest,
        ...(this.deps.taskDigestTruncated ? { taskDigestTruncated: true } : {})
      } : {}),
      ...(this.deps.conversationContext ? { conversationContext: this.deps.conversationContext } : {}),
      ...(this.deps.taskAuthorizationRecord ? { taskAuthorizationRecord: this.deps.taskAuthorizationRecord } : {})
    }
    // confirm.request 先于 effectiveTimeoutMs 提前返回记录（§5.4 附带缺口补审计）：
    // 该路径属 §4 可回退格，必须留下 agent 侧痕迹，否则回退率分母系统性漏计这类超时。
    this.deps.audit?.record({
      ts: Date.now(),
      event: 'confirm.request',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      requestId: this.deps.requestId,
      toolName: this.deps.toolName,
      riskLevel: req.riskLevel,
      factsSummary: req.facts.summary.text,
      actor: 'agent',
      actorRef: { profileId, invocationId }
    })
    const hasValidScriptSource = Boolean(
      clue.scriptSource
      && clue.scriptSource.byteLength <= SCRIPT_AUTO_REVIEW_MAX_BYTES
      && Buffer.byteLength(clue.scriptSource.code, 'utf8') === clue.scriptSource.byteLength
      && clue.scriptApprovalBinding?.sha256
      && createHash('sha256').update(clue.scriptSource.code, 'utf8').digest('hex') === clue.scriptApprovalBinding.sha256
    )
    const scriptReviewUndetermined = req.facts.toolName === 'run_script' && !hasValidScriptSource
    if (scriptReviewUndetermined) {
      this.deps.audit?.record({
        ts: Date.now(), event: 'confirm.outcome', lane: this.deps.lane,
        sessionId: this.deps.sessionId, requestId: this.deps.requestId, toolName: this.deps.toolName,
        outcome: 'rejected', cause: 'agent-undetermined',
        reasonSummary: '脚本审核证据缺失、不完整或超出预算。', actor: 'agent',
        actorRef: { profileId, invocationId }, latencyMs: 0
      })
      return {
        kind: 'rejected', answererKind: 'agent', cause: 'agent-undetermined',
        reason: { summary: '脚本审核证据缺失、不完整或超出预算，需由人工确认。' }
      }
    }
    const parentRemainingMs = this.deps.deadlineAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, this.deps.deadlineAt - Date.now())
    const effectiveTimeoutMs = Math.min(req.timeoutMs ?? this.deps.policy.timeoutMs ?? DEFAULT_AGENT_APPROVAL_TIMEOUT_MS, parentRemainingMs)
    if (effectiveTimeoutMs <= 0) {
      const startedAt = Date.now()
      this.deps.audit?.record({
        ts: Date.now(),
        event: 'confirm.outcome',
        lane: this.deps.lane,
        sessionId: this.deps.sessionId,
        requestId: this.deps.requestId,
        toolName: this.deps.toolName,
        outcome: 'rejected',
        cause: 'timeout',
        reasonSummary: '审批已超过父任务截止时间。',
        actor: 'agent',
        actorRef: { profileId, invocationId },
        latencyMs: Date.now() - startedAt
      })
      return {
        kind: 'rejected',
        answererKind: 'agent',
        cause: 'timeout',
        reason: { summary: '审批已超过父任务截止时间。' }
      }
    }
    const invocation: ApprovalInvocation = {
      clue,
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      requestId: innerRequestId,
      invocationId,
      profileId,
      // P1-4 通道打通：req.timeoutMs 优先（决策层/回答者配置下发），缺省 30s 上界
      timeoutMs: effectiveTimeoutMs,
      timeoutControlledByCaller: true,
      ...(this.deps.deadlineAt !== undefined ? { deadlineAt: this.deps.deadlineAt } : {})
    }

    const startedAt = Date.now()
    // 结算类型放宽：外部取消（AgentChannel.cancel）以 cancelled 形态收敛——该取值只在通道层产生，
    // 不进入 ApprovalInvocationResult（审批执行链的结果契约，内层不存在「外部取消」的定义者）
    let result: ApprovalInvocationResult | { ok: false; cause: 'cancelled'; summary?: string }
    try {
      // 有界性（I4）：AgentChannel 为唯一权威超时控制者，到期直接取消内层并结算 timeout
      result = await new Promise<ApprovalInvocationResult | { ok: false; cause: 'cancelled'; summary?: string }>((resolve) => {
        let settled = false
        let approvalRelease: (() => void) | null = null
        const cancelApprovalQueue = () => { this.deps.approvalAdmission?.cancel(innerRequestId) }
        const timer = setTimeout(() => {
          if (settled) return
          signalChatCancel(innerRequestId, AGENT_TURN_TIMEOUT_ABORT_REASON)
          finish({ ok: false, cause: 'timeout' })
        }, invocation.timeoutMs)
        const finish = (r: ApprovalInvocationResult | { ok: false; cause: 'cancelled'; summary?: string }) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          approvalRelease?.()
          approvalRelease = null
          cancelApprovalQueue()
          resolve(r)
        }
        // 安全审批使用独立容量池，不竞争普通 Agent turn 的全局或 lane 名额。
        if (this.deps.approvalAdmission) {
          this.deps.approvalAdmission.acquire({
            requestId: innerRequestId,
            parentTaskId: this.deps.turnId ?? this.deps.requestId,
            deadlineAt: startedAt + invocation.timeoutMs
          }).then((admission) => {
            if (admission.kind !== 'granted') {
              finish({ ok: false, cause: 'unavailable' })
              return
            }
            if (settled) {
              admission.release()
              return
            }
            approvalRelease = admission.release
            this.deps.invokeApproval(invocation).then(
              (r) => finish(r),
              () => finish({ ok: false, cause: 'unavailable' })
            )
          }, () => finish({ ok: false, cause: 'unavailable' }))
        } else {
          this.deps
            .invokeApproval(invocation)
            .then((r) => finish(r), () => finish({ ok: false, cause: 'unavailable' }))
        }
        this.inflight.set(innerRequestId, { settle: finish, cancel: cancelApprovalQueue })
      })
    } finally {
      this.inflight.delete(innerRequestId)
    }
    const latencyMs = Date.now() - startedAt

    const outcome: ConfirmOutcome = !result.ok
      ? {
          kind: 'rejected',
          answererKind: 'agent',
          cause: result.cause,
          reason: { summary: result.summary ?? summaryFor(result.cause) }
        }
      : result.verdict.kind === 'approve'
        ? {
            kind: 'approved',
            answererKind: 'agent',
            cause: 'agent-approved',
            reason: result.verdict.reason,
            ...(result.verdict.reuse === 'once' ? { reuse: 'once' as const } : {}),
          }
        // R5：undetermined 是有效裁决「判不了」——映射为独立 cause（缺此分支会静默退化 agent-deny）
        : result.verdict.kind === 'undetermined'
          ? {
              kind: 'rejected',
              answererKind: 'agent',
              cause: 'agent-undetermined',
              reason: result.verdict.reason
            }
          : {
              kind: 'rejected',
              answererKind: 'agent',
              cause: 'agent-deny',
              reason: result.verdict.reason
            }

    this.deps.audit?.record({
      ts: Date.now(),
      event: 'confirm.outcome',
      lane: this.deps.lane,
      sessionId: this.deps.sessionId,
      requestId: this.deps.requestId,
      toolName: this.deps.toolName,
      outcome: outcome.kind === 'approved' ? 'approved' : 'rejected',
      cause: outcome.cause,
      // 中1（评审）：裁决依据落审计——summary 与证据规模（evidence 原文不落，仅计数）
      ...(outcome.reason ? { reasonSummary: outcome.reason.summary, evidenceCount: outcome.reason.evidence?.length ?? 0 } : {}),
      actor: 'agent',
      actorRef: { profileId, invocationId },
      latencyMs
    })

    // I3：返回值不带 memory——即使内层实现错误地携带，写入断言（P0 第三道闸）也会拒绝
    return outcome
  }

  cancel(requestId: string, causeHint: 'cancelled' | 'unavailable' = 'cancelled'): void {
    // 中断该 AgentChannel 的所有活动 attempt；每个 attempt 都有自己的 requestId。
    // causeHint（§5.2 方案 A）：调用方标注取消成因——park/恢复失败等「环境不可用」路径
    // 由 toolChatLoop 传 'unavailable'，兄弟节点不被误归因为「已取消」；
    // 外部主动取消（缺省）以 'cancelled' 结算。两者仍是 fail-closed（工具不执行），只修原因归属。
    void requestId
    const settlement: ApprovalInvocationResult | { ok: false; cause: 'cancelled'; summary?: string } =
      causeHint === 'unavailable'
        ? { ok: false, cause: 'unavailable', summary: '安全审批无法取得运行资源，本次操作未执行。' }
        : { ok: false, cause: 'cancelled', summary: '安全审批已被取消，本次操作未执行。' }
    for (const [innerRequestId, entry] of this.inflight) {
      signalChatCancel(innerRequestId)
      entry.cancel()
      entry.settle(settlement)
    }
  }
}
