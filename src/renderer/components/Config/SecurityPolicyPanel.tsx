import { useEffect, useState } from 'react'
import { Alert, App, Button, Select, Space, Table, Tabs, Tag } from 'antd'
import type { PolicyAction, PolicyRule } from '../../../shared/confirmation/types'
import type {
  SecuritySettingsModelPayload,
  SecuritySettingsRuleView
} from '../../../shared/confirmation/settingsCenter'
import type { PolicyPackage } from '../../../shared/policy/policyPackages'
import { IM_STANDARD_BEHAVIOR_DIFF_IDS } from '../../../shared/policy/imPolicyBehavior'
import {
  LANE_PROFILES,
  effectiveActionFor,
  imEffectiveActionFor,
  isPolicyPackage,
  resolvePolicyRules
} from '../../../shared/policy/policyPackages'
import { ConfigSettingsStack } from './ConfigField'
import { configModalSelectPopupClassNames } from './configModalUi'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

/** IM 是共享策略域；微信 lane 仅作为现有规则目录的兼容视图键。 */
const LANES: Array<'desktop' | 'wechat'> = ['desktop', 'wechat']

/** 区 1：策略套餐 + 规则覆盖（custom 套餐可编辑每条规则动作）。 */
export function SecurityPolicyPanel({
  model,
  onModelChange
}: {
  model: SecuritySettingsModelPayload | null
  onModelChange: () => void
}) {
  const { message, modal } = App.useApp()
  const { t } = useTypedTranslation('config')
  const [imPackageOverride, setImPackageOverride] = useState<PolicyPackage | null>(null)
  const [imPolicyVersion, setImPolicyVersion] = useState<string | null>(null)
  const [imRuleOverrides, setImRuleOverrides] = useState<Record<string, string>>({})
  const [imMigratedLegacyDisabledRuleIds, setImMigratedLegacyDisabledRuleIds] = useState<string[]>([])
  const [savingRuleIds, setSavingRuleIds] = useState<Set<string>>(() => new Set())

  const actionLabel = (action: PolicyAction): string =>
    action === 'deny'
      ? t('toolsSecurity.policy.actionDeny')
      : action === 'allow'
        ? t('toolsSecurity.policy.actionAllow')
        : action === 'auto-evaluator'
          ? t('toolsSecurity.policy.actionAutoShort')
          : action === 'confirm-every-time'
            ? t('toolsSecurity.policy.actionConfirmEveryTime')
            : t('toolsSecurity.policy.actionAsk')

  const ruleReason = (rule: SecuritySettingsRuleView): string => {
    const baseRuleId = rule.id.startsWith('scope-') ? rule.id.replace(/^scope-(strict|loose)-/, '') : rule.id
    const reasonKey = `toolsSecurity.policy.ruleReasons.${baseRuleId}`
    switch (rule.id) {
      case 'remote-browser-disabled':
        return t('toolsSecurity.policy.remoteBrowserDisabledReason')
      case 'remote-outbound-budget-pause-wechat':
      case 'remote-outbound-budget-pause-lark':
        return t('toolsSecurity.policy.remoteOutboundBudgetExhaustedReason')
      default:
        return t(reasonKey as never)
    }
  }

  const effectiveImAction = (
    pkg: PolicyPackage,
    rule: Pick<PolicyRule, 'id' | 'action' | 'locked'>,
    override?: PolicyAction
  ): PolicyAction => imPolicyVersion === 'im-standard-v2'
    ? imEffectiveActionFor('im', pkg, rule, pkg === 'custom' ? override : undefined)
    : (pkg === 'custom' ? (override as PolicyAction | undefined) : undefined) ?? rule.action

  const applyImSnapshot = (snapshot: Record<string, unknown>) => {
    if (isPolicyPackage(snapshot.selectedPackage)) setImPackageOverride(snapshot.selectedPackage)
    setImRuleOverrides(snapshot.ruleOverrides && typeof snapshot.ruleOverrides === 'object' && !Array.isArray(snapshot.ruleOverrides)
      ? snapshot.ruleOverrides as Record<string, string> : {})
    setImMigratedLegacyDisabledRuleIds(Array.isArray(snapshot.migratedLegacyDisabledRuleIds)
      ? [...new Set(snapshot.migratedLegacyDisabledRuleIds.filter((id): id is string => typeof id === 'string'))] : [])
  }

  const refreshImPolicy = async () => {
    const latest = await window.api.securityReadPolicyForLane({ lane: 'wechat' })
    setImPolicyVersion(latest.policyBehaviorVersion)
    applyImSnapshot(latest.snapshot)
    return latest
  }

  const switchImStandard = () => {
    const behaviorDiffLabels = {
      'mcp-public-read-auto': t('toolsSecurity.policy.behaviorDiffs.mcpPublicReadAuto'),
      'low-risk-browser-and-feishu-auto': t('toolsSecurity.policy.behaviorDiffs.lowRiskBrowserAndFeishuAuto'),
      'sensitive-write-and-external-outbound-manual': t('toolsSecurity.policy.behaviorDiffs.sensitiveWriteAndExternalOutboundManual')
    }
    modal.confirm({
      title: t('toolsSecurity.policy.switchToCurrentStandardTitle'),
      content: (
        <div>
          <p>{t('toolsSecurity.policy.switchToCurrentStandardIntro')}</p>
          <ul>
            {IM_STANDARD_BEHAVIOR_DIFF_IDS.map((id) => (
              <li key={id}>{behaviorDiffLabels[id]}</li>
            ))}
          </ul>
          <p>{t('toolsSecurity.policy.switchToCurrentStandardGateNote')}</p>
        </div>
      ),
      okText: t('toolsSecurity.policy.switchToCurrentStandardConfirm'),
      cancelText: t('toolsSecurity.policy.switchToCurrentStandardCancel'),
      onOk: async () => {
        try {
          const current = await window.api.securityReadPolicyForLane({ lane: 'wechat' })
          const result = await window.api.securityWritePolicy({
            lane: 'wechat', expectedRevision: current.revision,
            change: { kind: 'switch-to-standard', userChoiceConfirmed: true, displayedDiffs: IM_STANDARD_BEHAVIOR_DIFF_IDS }
          })
          if (result.status === 'conflict') {
            await refreshImPolicy()
            message.error(t('toolsSecurity.policy.saveConflict'))
            return
          }
          if (result.status !== 'committed') {
            message.error(t('toolsSecurity.policy.saveFailed'))
            return
          }
          await refreshImPolicy()
          onModelChange()
          message.success(t('toolsSecurity.policy.switchToCurrentStandardSuccess'))
        } catch {
          message.error(t('toolsSecurity.policy.saveFailed'))
        }
      }
    })
  }

  useEffect(() => {
    void refreshImPolicy().catch(() => {
      // Keep the legacy read-only model visible if snapshot loading fails.
    })
  }, [])

  const writePolicy = async (
    lane: 'desktop' | 'wechat',
    change:
      | { kind: 'package'; package: PolicyPackage }
      | { kind: 'rule-override'; ruleId: string; action: 'deny' | 'allow' | 'ask' | 'auto-evaluator' }
      | { kind: 'rule-reset'; ruleId: string }
  ): Promise<boolean> => {
    if (lane === 'desktop') return false
    try {
      const current = await window.api.securityReadPolicyForLane({ lane })
      const result = await window.api.securityWritePolicy({ lane, expectedRevision: current.revision, change })
      if (result.status === 'conflict') {
        await refreshImPolicy()
        onModelChange()
        message.error(t('toolsSecurity.policy.saveConflict'))
        return false
      }
      if (result.status !== 'committed' && result.status !== 'already-migrated') return false
      if (change.kind === 'package') setImPackageOverride(change.package)
      if (change.kind === 'rule-override') setImRuleOverrides((current) => ({ ...current, [change.ruleId]: change.action }))
      if (change.kind === 'rule-override' || change.kind === 'rule-reset') {
        setImMigratedLegacyDisabledRuleIds((current) => current.filter((id) => id !== change.ruleId))
      }
      if (change.kind === 'rule-reset') setImRuleOverrides((current) => {
        const next = { ...current }
        delete next[change.ruleId]
        return next
      })
      return true
    } catch {
      message.error(t('toolsSecurity.policy.saveFailed'))
      return false
    }
  }

  const laneLabel = (lane: (typeof LANES)[number]): string =>
    lane === 'desktop'
      ? t('toolsSecurity.policy.laneDesktop')
      : t('toolsSecurity.policy.laneImRemote')

  const changePackage = (lane: (typeof LANES)[number], pkg: PolicyPackage) => {
    const apply = async () => {
      if (lane === 'wechat') {
        if (!(await writePolicy(lane, { kind: 'package', package: pkg }))) return
        setImPackageOverride(pkg)
        onModelChange()
        return
      }
      const res = await window.api.securitySetPolicyPackage({ lane, package: pkg, expectedRevision: model?.policyRevisions?.desktop ?? 0 })
      if (!res.ok) {
        if (res.error === 'POLICY_REVISION_CONFLICT') {
          onModelChange()
          message.error(t('toolsSecurity.policy.saveConflict'))
          return
        }
        message.error(t('toolsSecurity.policy.saveFailed'))
        return
      }
      onModelChange()
    }
    if (pkg === 'loose' && model?.packages[lane] !== 'loose') {
      modal.confirm({
        title: t('toolsSecurity.policy.packageLoose'),
        content: t('toolsSecurity.policy.looseHint'),
        onOk: () => void apply()
      })
      return
    }
    void apply()
  }

  const changeRuleAction = (
    lane: (typeof LANES)[number],
    rule: SecuritySettingsRuleView,
    action: 'deny' | 'allow' | 'ask' | 'auto-evaluator'
  ) => {
    setSavingRuleIds((current) => new Set(current).add(rule.id))
    void (async () => {
      try {
        if (lane === 'wechat') {
          if (!(await writePolicy(lane, { kind: 'rule-override', ruleId: rule.id, action }))) return
          onModelChange()
          message.success(t('toolsSecurity.policy.saveSuccess'))
          return
        }
        const current = await window.api.securityReadPolicyForLane({ lane: 'desktop' })
        const res = await window.api.securitySetRuleOverride({ ruleId: rule.id, action, lane, expectedRevision: current.revision })
        if (!res.ok) {
          if (res.error === 'POLICY_REVISION_CONFLICT') {
            onModelChange()
            message.error(t('toolsSecurity.policy.saveConflict'))
            return
          }
          message.error(t('toolsSecurity.policy.saveFailed'))
          return
        }
        onModelChange()
        message.success(t('toolsSecurity.policy.saveSuccess'))
      } catch {
        message.error(t('toolsSecurity.policy.saveFailed'))
      } finally {
        setSavingRuleIds((current) => { const next = new Set(current); next.delete(rule.id); return next })
      }
    })()
  }

  const changeRuleActionGuarded = (
    lane: (typeof LANES)[number],
    rule: SecuritySettingsRuleView,
    action: 'deny' | 'allow' | 'ask' | 'auto-evaluator'
  ) => {
    if (action === 'auto-evaluator' && rule.action !== 'auto-evaluator') {
      modal.confirm({
        title: t('tools.file.autoApprove.confirmTitle'),
        content: (
          <div>
            <p>{t('tools.file.autoApprove.confirmMessage')}</p>
            <p>{t('tools.file.autoApprove.confirmWarning')}</p>
          </div>
        ),
        okText: t('tools.file.autoApprove.confirmOk'),
        cancelText: t('tools.file.autoApprove.confirmCancel'),
        onOk: () => changeRuleAction(lane, rule, action)
      })
      return
    }
    changeRuleAction(lane, rule, action)
  }

  const resetRule = (lane: (typeof LANES)[number], rule: SecuritySettingsRuleView) => {
    setSavingRuleIds((current) => new Set(current).add(rule.id))
    void (async () => {
      try {
        if (lane === 'wechat') {
          if (!(await writePolicy(lane, { kind: 'rule-reset', ruleId: rule.id }))) return
          onModelChange()
          message.success(t('toolsSecurity.policy.saveSuccess'))
          return
        }
        const current = await window.api.securityReadPolicyForLane({ lane: 'desktop' })
        const res = await window.api.securityRemoveRuleOverride({ ruleId: rule.id, expectedRevision: current.revision })
        if (!res.ok && res.error === 'POLICY_REVISION_CONFLICT') {
          onModelChange()
          message.error(t('toolsSecurity.policy.saveConflict'))
          return
        }
        if (!res.ok) { message.error(t('toolsSecurity.policy.saveFailed')); return }
        onModelChange()
        message.success(t('toolsSecurity.policy.saveSuccess'))
      } catch {
        message.error(t('toolsSecurity.policy.saveFailed'))
      } finally {
        setSavingRuleIds((current) => { const next = new Set(current); next.delete(rule.id); return next })
      }
    })()
  }

  const packageHint = (pkg: PolicyPackage): string | null => {
    if (pkg === 'strict') return t('toolsSecurity.policy.strictHint')
    if (pkg === 'standard') return t('toolsSecurity.policy.standardHint')
    if (pkg === 'loose') return t('toolsSecurity.policy.looseHint')
    if (pkg === 'custom') return t('toolsSecurity.policy.customHint')
    return null
  }

  const scopeView = (rule: PolicyRule, lane: (typeof LANES)[number]): SecuritySettingsRuleView => ({
    id: rule.id,
    when: rule.when,
    action: rule.action,
    defaultAction: rule.action,
    enabled: true,
    locked: false,
    reason: rule.reason,
    overridden: false,
    lanes: [lane]
  })

  const rulesForLane = (lane: (typeof LANES)[number]): SecuritySettingsRuleView[] => {
    const views = model?.rules ?? []
    const hasImOverride = (ruleId: string) => Object.prototype.hasOwnProperty.call(imRuleOverrides, ruleId)
    const lanePackage = lane === 'wechat'
      ? imPackageOverride ?? model?.packages.wechat ?? 'standard'
      : model?.packages[lane] ?? 'standard'
    const laneRules = lane === 'wechat'
      ? views.map((view) => ({ ...view, action: view.defaultAction ?? view.action, userOverride: false }))
      : lane === 'desktop' && lanePackage !== 'custom'
        ? views.map((view) => ({ ...view, action: view.defaultAction ?? view.action, userOverride: false }))
        : views
    const packages = lane === 'wechat'
      ? { ...model?.packages, wechat: lanePackage }
      : model?.packages
    const effective = resolvePolicyRules({ lane, packages, rules: laneRules as PolicyRule[] })
    return effective
      .map((r) => {
        const view = views.find((v) => v.id === r.id) ?? scopeView(r, lane)
        if (lane !== 'wechat') {
          return lane === 'desktop' && lanePackage !== 'custom'
            ? {
                ...view,
                action: r.action as SecuritySettingsRuleView['action'],
                defaultAction: view.defaultAction ?? view.action
              }
            : view
        }
        const imCustomActive = lanePackage === 'custom'
        const isImOverridden = imCustomActive && hasImOverride(r.id)
        return {
          ...view,
          action: (isImOverridden ? imRuleOverrides[r.id] : r.action) as SecuritySettingsRuleView['action'],
          defaultAction: (view.defaultAction ?? view.action) as SecuritySettingsRuleView['action'],
          overridden: isImOverridden,
          migratedFromLegacyDisabled: imCustomActive && imMigratedLegacyDisabledRuleIds.includes(r.id)
        }
      })
      .filter((r) => !r.lanes || r.lanes.includes(lane))
  }

  const renderRulesTable = (lane: (typeof LANES)[number]) => (
    <Table<SecuritySettingsRuleView>
      size="small"
      pagination={false}
      rowKey="id"
      dataSource={rulesForLane(lane)}
      columns={[
        {
          title: t('toolsSecurity.policy.ruleColumn'),
          render: (_, r) => (
            <span>
              <code className="config-tool-row__id">{r.id}</code>
              <div className="config-field__hint">{ruleReason(r)}</div>
              {r.capabilities?.length ? (
                <div className="config-field__hint">
                  {t('toolsSecurity.policy.applicableCapabilities')}: {r.capabilities.join(', ')}
                </div>
              ) : null}
            </span>
          )
        },
        {
          title: t('toolsSecurity.policy.defaultColumn'),
          width: 150,
          render: (_, r) => {
            const defaultAction = r.defaultAction ?? r.action
            const approvalFrequency = defaultAction === 'confirm-every-time'
              ? t('toolsSecurity.policy.approvalEveryTime')
              : defaultAction === 'ask'
                ? t('toolsSecurity.policy.approvalWhenMatched')
                : defaultAction === 'auto-evaluator'
                  ? t('toolsSecurity.policy.approvalByAgent')
                  : t('toolsSecurity.policy.approvalNotRequired')
            return <span>{actionLabel(defaultAction)}<div className="config-field__hint">{approvalFrequency}</div></span>
          }
        },
        {
          title: t('toolsSecurity.policy.whenColumn'),
          width: 100,
          render: (_, r) =>
            r.when === 'invocation'
              ? t('toolsSecurity.policy.whenInvocation')
              : r.when === 'exposure'
                ? t('toolsSecurity.policy.whenExposure')
                : t('toolsSecurity.policy.whenIngress')
        },
        {
          title: t('toolsSecurity.policy.actionColumn'),
          width: 140,
          render: (_, r) => {
            const pkg = lane === 'wechat'
              ? imPackageOverride ?? model?.packages.wechat ?? 'standard'
              : model?.packages[lane] ?? 'standard'
            const imAction = lane === 'wechat'
              ? effectiveImAction(
                  pkg,
                  { id: r.id, action: r.defaultAction ?? r.action, locked: r.locked },
                  pkg === 'custom' ? (imRuleOverrides[r.id] as PolicyRule['action'] | undefined) : undefined
                )
              : null
            if (pkg !== 'custom') {
              return <span>{actionLabel(imAction ?? effectiveActionFor(lane, pkg, { id: r.id, action: r.action, locked: r.locked }))}</span>
            }
            const editableAction = r.action === 'confirm-every-time' ? 'ask' : r.action
            const options = LANE_PROFILES[lane].availableActions
            return (
              <Select
                size="small"
                value={editableAction}
                style={{ width: '100%' }}
                classNames={configModalSelectPopupClassNames}
                options={options.map((v) => ({ value: v, label: actionLabel(v) }))}
                loading={savingRuleIds.has(r.id)}
                disabled={savingRuleIds.has(r.id)}
                onChange={(v) => changeRuleActionGuarded(lane, r, v as 'deny' | 'allow' | 'ask' | 'auto-evaluator')}
              />
            )
          }
        },
        {
          title: t('toolsSecurity.policy.stateColumn'),
          width: 140,
          render: (_, r) => (
            <Space size={4}>
              {r.migratedFromLegacyDisabled ? <Tag color="blue">{t('toolsSecurity.policy.migratedFromLegacyDisabled')}</Tag> : null}
              {r.overridden ? <Tag color="orange">{t('toolsSecurity.policy.overriddenTag')}</Tag> : null}
              {r.overridden ? (
                <Button size="small" type="link" loading={savingRuleIds.has(r.id)} disabled={savingRuleIds.has(r.id)} onClick={() => resetRule(lane, r)}>
                  {t('toolsSecurity.policy.reset')}
                </Button>
              ) : null}
            </Space>
          )
        }
      ]}
    />
  )

  return (
    <ConfigSettingsStack>
      <p className="config-field__hint">{t('toolsSecurity.policy.hint')}</p>
      <Tabs
        items={LANES.map((lane) => {
          const pkg = lane === 'wechat'
            ? imPackageOverride ?? model?.packages.wechat ?? 'standard'
            : model?.packages[lane] ?? 'standard'
          const hint = lane !== 'wechat'
            ? packageHint(pkg)
            : imPolicyVersion === 'im-standard-v2'
              ? t('toolsSecurity.policy.imStandardHint')
              : t('toolsSecurity.policy.imLegacyHint')
          return {
            key: lane,
            label: laneLabel(lane),
            children: (
              <ConfigSettingsStack>
                {lane === 'wechat' && imPolicyVersion !== 'im-standard-v2' ? (
                  <Alert
                    type="info"
                    showIcon
                    message={t('toolsSecurity.policy.currentStandardAvailable')}
                    description={(
                      <Space direction="vertical" align="start">
                        <span>{t('toolsSecurity.policy.currentStandardAvailableHint')}</span>
                        <Button onClick={switchImStandard}>{t('toolsSecurity.policy.switchToCurrentStandard')}</Button>
                      </Space>
                    )}
                  />
                ) : null}
                <div className="config-policy-selector">
                  <div className="config-policy-selector__head">
                    <span className="config-policy-selector__label">
                      {t('toolsSecurity.policy.packageLabel')}
                    </span>
                    <span className="config-policy-selector__meta">
                      {t('toolsSecurity.policy.packageSelectHint')}
                    </span>
                  </div>
                  <Select
                    value={pkg}
                    className="config-policy-selector__select"
                    classNames={configModalSelectPopupClassNames}
                    options={LANE_PROFILES[lane].availablePackages.map((v) => ({
                      value: v,
                      label:
                        v === 'strict'
                          ? t('toolsSecurity.policy.packageStrict')
                          : v === 'standard'
                            ? t('toolsSecurity.policy.packageStandard')
                            : v === 'loose'
                              ? t('toolsSecurity.policy.packageLoose')
                              : t('toolsSecurity.policy.packageCustom')
                    }))}
                    onChange={(v) => changePackage(lane, v)}
                  />
                  {hint ? (
                    <p className={`config-field__hint${pkg === 'loose' ? ' config-field__hint--warn' : ''}`}>
                      {hint}
                    </p>
                  ) : null}
                </div>
                {renderRulesTable(lane)}
              </ConfigSettingsStack>
            )
          }
        })}
      />
    </ConfigSettingsStack>
  )
}
