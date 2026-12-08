/**
 * 桌面链路 fail-open-to-user：回退触发判定（desktop-fail-open-to-user-plan.md §4.4）。
 *
 * 完整判定式（实现层的唯一入口，§4 矩阵描述去向、本判定决定是否进入回退路径）：
 *
 *   可回退 = lane === 'desktop'                              // ① 链路：回退仅装配在桌面
 *     && channelOutcome.answererKind === 'agent'             // ② 来源：主回答者确为 agent（评审 v3 B1）
 *     && cause ∈ { unavailable, timeout, agent-undetermined } // ③ 类别：环境失败或有效的「判不了」裁决
 *     && !chatSignal.aborted                                 // ④ 中止守卫之一（评审 v3 B2）
 *     && !sharedApprovalRecoveryFailed                       // ④ 中止守卫之二
 *
 * 判定数据化（§4：判定表放在通道层，不放提示词、不进规则集）。
 * 判据：环境/运行时问题或 Agent 明确无法判定 → 转人工；产品契约 / 结构性拒绝 → 保持 deny；批准/拒绝等有效裁决 → 不回退。
 */
import type { ConfirmOutcome, ConfirmOutcomeCause, ExecutionLane } from '../../src/shared/confirmation/types'
import { createHostTranslator } from '../i18n/hostTranslate'
import type { AppLocale } from '../../src/shared/locale'

/**
 * §4 矩阵可回退格（R5 加第三格）：unavailable / timeout = 环境 / 运行时失败；
 * agent-undetermined = 审批 Agent 的有效裁决「判不了」（机器结论可回退，agent-deny 永不回退）。
 */
export const FALLBACK_ELIGIBLE_CAUSES = ['unavailable', 'timeout', 'agent-undetermined'] as const

export type FallbackEligibleCause = (typeof FALLBACK_ELIGIBLE_CAUSES)[number]

export function isFallbackEligibleCause(cause: ConfirmOutcomeCause): cause is FallbackEligibleCause {
  return (FALLBACK_ELIGIBLE_CAUSES as readonly string[]).includes(cause)
}

export interface FallbackDecisionInput {
  lane: ExecutionLane
  channelOutcome: ConfirmOutcome
  /**
   * 判定时刻的 chatSignal.aborted。回退判定位于主通道 request 之后，既有中止检查
   * 覆盖不到这个窗口：Skill v2.1 后用户点停止以 cause='cancelled' 结算（③ 已挡），
   * 但租约恢复失败路径 failApprovalGroup('unavailable') 的 settle 仍命中③——本守卫
   * 与 sharedApprovalRecoveryFailed 一起构成与结算值无关的显式中止防线。
   */
  chatAborted: boolean
  /** failApprovalGroup 首句置位，一个条件覆盖全部中止来源（用户取消 / 审批组失败 / 租约恢复失败）。 */
  sharedApprovalRecoveryFailed: boolean
}

export function shouldFallbackToUser(input: FallbackDecisionInput): boolean {
  if (input.lane !== 'desktop') return false
  const outcome = input.channelOutcome
  if (outcome.kind === 'approved-with-action') return false
  // ② 普通 ask 的 DesktopChannel outcome（经 mapToolOutcome）与 DenyChannel outcome 均不携带
  //    answererKind，只有 AgentChannel 恒携带 'agent'——普通 ask 卡超时不得再弹一张卡。
  if (outcome.answererKind !== 'agent') return false
  if (!isFallbackEligibleCause(outcome.cause)) return false
  if (input.chatAborted) return false
  if (input.sharedApprovalRecoveryFailed) return false
  return true
}

const REASON_KEYS: Record<FallbackEligibleCause, string> = {
  unavailable: 'notification.approvalFallbackReasonUnavailable',
  timeout: 'notification.approvalFallbackReasonTimeout',
  'agent-undetermined': 'notification.approvalFallbackReasonUndetermined'
}

const translators = new Map<AppLocale, ReturnType<typeof createHostTranslator>>()

/** 解析回退原因短文案；资源不可达时 hostTranslate 退化为键名（fail-visible），不抛错。 */
export function approvalFallbackReasonFor(cause: FallbackEligibleCause, locale?: AppLocale): string {
  const resolved = locale ?? 'zh-CN'
  let translate = translators.get(resolved)
  if (!translate) {
    translate = createHostTranslator({ locale: resolved })
    translators.set(resolved, translate)
  }
  return translate({ key: REASON_KEYS[cause] })
}
