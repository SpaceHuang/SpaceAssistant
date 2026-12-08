import type { ReactNode } from 'react'
import type { ToolConfirmHandler } from '../../../shared/toolConfirm'
import { MemoryTierSelect, type MemoryTierOption } from './MemoryTierSelect'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

type Props = {
  /** 操作类型说明，例如「打开网页」「写入 notes.txt」 */
  actionSummary: string
  allowLabel: string
  denyLabel: string
  onceLabel?: string
  allowOnce?: boolean
  onConfirm: ToolConfirmHandler
  /** 行数、风险、写入等补充标签 */
  badges?: ReactNode
  /** 记忆范围选项（由 ConfirmCardDecision 统一渲染） */
  memoryTierOptions?: MemoryTierOption[]
  memoryTier?: number | null
  onMemoryTierChange?: (tier: number | null) => void
  /** 待确认的主体内容（URL、命令、diff 等），渲染在说明与按钮之间 */
  children?: ReactNode
}

export function ConfirmCardDecision({
  actionSummary,
  allowLabel,
  denyLabel,
  onceLabel,
  allowOnce = false,
  onConfirm,
  badges,
  memoryTierOptions,
  memoryTier = null,
  onMemoryTierChange,
  children
}: Props) {
  const { t } = useTypedTranslation('chat')

  return (
    <>
      <div className="write-confirm-card__intro">
        <p className="write-confirm-card__intro-label">{actionSummary}</p>
        {badges ? <span className="write-confirm-card__intro-badges">{badges}</span> : null}
      </div>
      {children}
      {memoryTierOptions && onMemoryTierChange ? (
        <MemoryTierSelect options={memoryTierOptions} value={memoryTier} onChange={onMemoryTierChange} />
      ) : null}
      <div
        className="write-confirm-card__footer"
        role="group"
        aria-label={t('confirm.decisionAriaLabel', { action: actionSummary })}
      >
        <div className="write-confirm-card__actions">
          <button
            type="button"
            className="write-confirm-card__action write-confirm-card__action--deny"
            onClick={() => onConfirm(false)}
          >
            {denyLabel}
          </button>
          {allowOnce && onceLabel ? <button type="button" className="write-confirm-card__action" onClick={() => onConfirm(true, { reuse: 'once' })}>{onceLabel}</button> : null}
          <button
            type="button"
            className="write-confirm-card__action write-confirm-card__action--allow"
            onClick={() => onConfirm(true)}
          >
            {allowLabel}
          </button>
        </div>
      </div>
    </>
  )
}
