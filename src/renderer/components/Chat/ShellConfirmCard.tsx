import { useMemo, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import type { ToolCallRecord } from '../../../shared/domainTypes'
import type { ToolConfirmHandler } from '../../../shared/toolConfirm'
import { runShellJustificationForDisplay } from '../../../shared/runShellJustification'
import { ConfirmCardDecision } from './ConfirmCardDecision'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

type Props = {
  record: ToolCallRecord
  workDir?: string
  onConfirm: ToolConfirmHandler
}

export function ShellConfirmCard({ record, workDir, onConfirm }: Props) {
  const { t } = useTypedTranslation('chat')
  const [trustChecked, setTrustChecked] = useState(false)
  const [memoryTier, setMemoryTier] = useState<number | null>(null)
  const emptyLabel = t('tool.empty')

  const commandPreviewLines = (command: string): string[] => {
    if (!command) return [emptyLabel]
    const lines = command.split('\n')
    return lines.length > 0 ? lines : [emptyLabel]
  }

  const command = typeof record.input.command === 'string' ? record.input.command : ''
  const description = typeof record.input.description === 'string' ? record.input.description.trim() : ''
  const timeout = typeof record.input.timeout === 'number' ? record.input.timeout : undefined
  const justification = typeof record.input.justification === 'string' ? runShellJustificationForDisplay(record.input.justification.trim()) : ''
  const justificationTruncated = record.input._justificationTruncated === true
  const hints = record.shellSecurityHints
  const requiresRiskAck = hints?.requiresRiskAck === true
  const securityWarning = hints?.securityWarning?.trim()
  const warnings = hints?.warnings ?? []
  const canTrust = hints?.canTrust === true
  const allowLabel = requiresRiskAck ? t('confirm.shell.allowWithRisk') : t('confirm.shell.allow')
  const commandLines = useMemo(() => commandPreviewLines(command), [command, emptyLabel])
  const commandHead = commandLines[0]?.trim()
  const hasCommandHead = Boolean(commandHead && commandHead !== emptyLabel)
  const actionSummary = requiresRiskAck
    ? hasCommandHead
      ? commandHead!
      : t('confirm.shell.defaultTitle')
    : description
      ? t('confirm.shell.executeTitle')
      : hasCommandHead
        ? commandHead!
        : t('confirm.shell.executeTitle')
  const memoryTierOptions = (record.memoryTiers ?? []).map((mt, i) => ({ label: mt.label, tier: i + 1 }))
  const executionIsolation =
    record.input.executionIsolation === 'sandboxed' || record.input.executionIsolation === 'unsandboxed'
      ? record.input.executionIsolation
      : undefined
  const isolationBadge =
    executionIsolation === 'sandboxed'
      ? t('confirm.isolation.sandboxed')
      : executionIsolation === 'unsandboxed'
        ? t('confirm.isolation.unsandboxed')
        : undefined

  const handleConfirm: ToolConfirmHandler = (approved, options) => {
    const sel = memoryTier
    const selected = approved && sel != null ? { memoryTierOptionId: sel } : {}
    if (approved && trustChecked && canTrust && command.trim()) {
      onConfirm(approved, { ...options, trustCommand: command.trim(), ...selected })
      return
    }
    onConfirm(approved, { ...options, ...selected })
  }

  return (
    <div className={`write-confirm-card shell-confirm-card${requiresRiskAck ? ' shell-confirm-card--risk' : ''}`}>
      <ConfirmCardDecision
        actionSummary={actionSummary}
        allowLabel={allowLabel}
        denyLabel={t('confirm.shell.deny')}
        onConfirm={handleConfirm}
        badges={
          requiresRiskAck || isolationBadge ? (
            <>
              {requiresRiskAck ? (
                <span className="write-confirm-card__stat write-confirm-card__stat--risk">{t('confirm.shell.highRisk')}</span>
              ) : null}
              {isolationBadge ? <span className="write-confirm-card__stat">{isolationBadge}</span> : null}
            </>
          ) : undefined
        }
        memoryTierOptions={memoryTierOptions}
        memoryTier={memoryTier}
        onMemoryTierChange={setMemoryTier}
      >
        <div className="write-confirm-card__subject shell-confirm-card__subject">
          {description ? (
            <p className="write-confirm-card__subject-note shell-confirm-card__description">{description}</p>
          ) : null}
          {securityWarning ? (
            <div className="shell-confirm-card__alert" role="alert">
              <AlertTriangle size={14} strokeWidth={2} className="shell-confirm-card__alert-icon" aria-hidden />
              <div className="shell-confirm-card__alert-content">
                {securityWarning.split('\n').map((line, i) =>
                  line.trim() ? (
                    i === 0 ? (
                      <span key={`sw-${i}`} className="shell-confirm-card__alert-title">
                        {line}
                      </span>
                    ) : (
                      <p key={`sw-${i}`} className="shell-confirm-card__security-warning-line">
                        {line}
                      </p>
                    )
                  ) : (
                    <br key={`sw-${i}`} />
                  )
                )}
              </div>
            </div>
          ) : warnings.length > 0 ? (
            <div className="shell-confirm-card__alert" role="alert">
              <AlertTriangle size={14} strokeWidth={2} className="shell-confirm-card__alert-icon" aria-hidden />
              <div className="shell-confirm-card__alert-content">
                <span className="shell-confirm-card__alert-title">{t('confirm.shell.pathSecurityWarning')}</span>
                <ul className="shell-confirm-card__warnings">
                  {warnings.map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            </div>
          ) : null}
          {justification ? (
            <section className="shell-confirm-card__justification" aria-label={t('confirm.shell.justification')}>
              <strong>{t('confirm.shell.justification')}</strong>
              {justificationTruncated ? <span> · {t('confirm.shell.justificationTruncated')}</span> : null}
              <div style={{ whiteSpace: 'pre-wrap' }}>{justification}</div>
            </section>
          ) : null}
          <pre className="write-confirm-card__subject-value write-confirm-card__subject-value--code shell-confirm-card__command">
            {commandLines.map((line, i) => (
              <code key={`cmd-${i}`} className="shell-confirm-card__command-line">
                {line || ' '}
              </code>
            ))}
          </pre>
          {workDir || timeout !== undefined ? (
            <div className="shell-confirm-card__meta">
              {workDir ? (
                <span className="shell-confirm-card__meta-item">
                  <span className="shell-confirm-card__meta-key">cwd</span>
                  <span className="shell-confirm-card__meta-value">{workDir}</span>
                </span>
              ) : null}
              {timeout !== undefined ? (
                <span className="shell-confirm-card__meta-item">
                  <span className="shell-confirm-card__meta-key">timeout</span>
                  <span className="shell-confirm-card__meta-value">{timeout}s</span>
                </span>
              ) : null}
            </div>
          ) : null}
          {canTrust ? (
            <label className="write-confirm-card__trust-option">
              <span className="write-confirm-card__trust-control">
                <input
                  type="checkbox"
                  checked={trustChecked}
                  onChange={(e) => setTrustChecked(e.target.checked)}
                />
              </span>
              <span className="write-confirm-card__trust-label">{t('toolCall.confirm.trustThisCommand')}</span>
            </label>
          ) : null}
        </div>
      </ConfirmCardDecision>
    </div>
  )
}
