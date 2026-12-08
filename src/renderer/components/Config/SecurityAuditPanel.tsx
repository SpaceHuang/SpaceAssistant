import { useCallback, useEffect, useState } from 'react'
import { Alert, App, Button, Form, Input, InputNumber, Select, Space, Table } from 'antd'
import type { ExecutionLane, SecurityAuditEvent, SecurityAuditEventKind } from '../../../shared/confirmation/types'
import type { SecuritySettingsModelPayload } from '../../../shared/confirmation/settingsCenter'
import { ConfigSettingsStack } from './ConfigField'
import { configModalSelectPopupClassNames } from './configModalUi'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

export const AUDIT_EVENT_KINDS: readonly Exclude<SecurityAuditEventKind, `migration.${string}`>[] = [
  'policy.decision',
  'policy.execution-veto',
  'file.auto-approve',
  'policy.deny-ingress',
  'policy.deny-exposure',
  'confirm.request',
  'confirm.outcome',
  'confirm.answerer-fallback',
  'confirm.answerer-fallback-to-user',
  'confirm.review-scope',
  'confirm.payload-incomplete',
  'cache.hit',
  'cache.write',
  'cache.clear',
  'cache.expire-dormant',
  'cache.generation-reset',
  'settings.policy-change',
  'settings.tool-toggle',
  'workspace.rebound',
  'workspace.basis-mismatch',
  'budget.exhausted',
  'deferred-approval.pending',
  'deferred-approval.approved',
  'deferred-approval.rejected',
  'deferred-approval.dispatch',
  'deferred-approval.notification',
  'deferred-approval.result'
] as const

function formatTs(ts: number): string {
  return ts > 0 ? new Date(ts).toLocaleString() : '—'
}

/** 区 5：安全审计记录（只读查询 + 保留天数设置）。 */
export function SecurityAuditPanel({
  active,
  model,
  onModelChange
}: {
  active: boolean
  model: SecuritySettingsModelPayload | null
  onModelChange: () => void
}) {
  const { message } = App.useApp()
  const { t } = useTypedTranslation('config')
  const { t: tCommon } = useTypedTranslation('common')
  const [events, setEvents] = useState<SecurityAuditEvent[]>([])
  const [range, setRange] = useState<'all' | 'today' | '7d' | '30d'>('7d')
  const [lane, setLane] = useState<ExecutionLane | undefined>(undefined)
  const [eventKind, setEventKind] = useState<string | undefined>(undefined)
  const [toolName, setToolName] = useState('')
  const [retention, setRetention] = useState<number>(model?.audit.retentionDays ?? 180)

  useEffect(() => {
    if (model) setRetention(model.audit.retentionDays)
  }, [model])

  const query = useCallback(async () => {
    const dayMs = 24 * 3600 * 1000
    const now = Date.now()
    const since =
      range === 'today'
        ? new Date().setHours(0, 0, 0, 0)
        : range === '7d'
          ? now - 7 * dayMs
          : range === '30d'
            ? now - 30 * dayMs
            : undefined
    try {
      setEvents(
        await window.api.securityQueryAudit({
          ...(since != null ? { since } : {}),
          ...(lane ? { lane } : {}),
          ...(eventKind ? { event: eventKind } : {}),
          ...(toolName.trim() ? { toolName: toolName.trim() } : {})
        })
      )
    } catch {
      /* 查询失败保持现状 */
    }
  }, [range, lane, eventKind, toolName])

  useEffect(() => {
    if (active) void query()
  }, [active, query])

  const saveRetention = async () => {
    const res = await window.api.securitySetAuditRetention({ days: retention })
    if (!res.ok) {
      message.error(t('toolsSecurity.policy.saveFailed'))
      return
    }
    message.success(t('toolsSecurity.audit.retentionSaved'))
    onModelChange()
  }

  return (
    <ConfigSettingsStack>
      <div className="config-skill-section-header">
        <Button size="small" onClick={() => void query()}>
          {t('toolsSecurity.audit.refresh')}
        </Button>
      </div>
      <p className="config-field__hint">{t('toolsSecurity.audit.hint')}</p>
      {model && !model.audit.haveAuditLog ? (
        <Alert type="info" showIcon className="config-alert--compact" message={t('toolsSecurity.audit.noLog')} />
      ) : null}
      <Space wrap size="small">
        <Select
          value={range}
          style={{ width: 120 }}
          classNames={configModalSelectPopupClassNames}
          options={[
            { value: 'all', label: t('toolsSecurity.audit.rangeAll') },
            { value: 'today', label: t('toolsSecurity.audit.rangeToday') },
            { value: '7d', label: t('toolsSecurity.audit.range7d') },
            { value: '30d', label: t('toolsSecurity.audit.range30d') }
          ]}
          onChange={setRange}
        />
        <Select
          allowClear
          placeholder={t('toolsSecurity.audit.filterLane')}
          style={{ width: 120 }}
          classNames={configModalSelectPopupClassNames}
          value={lane}
          options={(['desktop', 'wechat', 'feishu', 'automation'] as const).map((v) => ({ value: v, label: v }))}
          onChange={(v) => setLane(v ?? undefined)}
        />
        <Select
          allowClear
          placeholder={t('toolsSecurity.audit.filterEvent')}
          style={{ width: 200 }}
          classNames={configModalSelectPopupClassNames}
          value={eventKind}
          options={AUDIT_EVENT_KINDS.map((v) => ({ value: v, label: v }))}
          onChange={(v) => setEventKind(v ?? undefined)}
        />
        <Input
          allowClear
          placeholder={t('toolsSecurity.audit.filterTool')}
          style={{ width: 160 }}
          value={toolName}
          onChange={(e) => setToolName(e.target.value)}
        />
      </Space>
      <Table<SecurityAuditEvent>
        size="small"
        pagination={{ pageSize: 20, showSizeChanger: false }}
        rowKey={(r) => `${r.ts}-${r.event}-${r.requestId ?? ''}-${r.cacheKey ?? ''}`}
        dataSource={events}
        locale={{ emptyText: t('toolsSecurity.audit.empty') }}
        columns={[
          { title: t('toolsSecurity.audit.columnTime'), width: 170, render: (_, r) => formatTs(r.ts) },
          { title: t('toolsSecurity.audit.columnEvent'), dataIndex: 'event', width: 170 },
          { title: t('toolsSecurity.audit.columnLane'), dataIndex: 'lane', width: 90 },
          {
            title: t('toolsSecurity.audit.columnTool'),
            width: 120,
            render: (_, r) => r.toolName ?? '—'
          },
          {
            title: t('toolsSecurity.audit.columnSummary'),
            render: (_, r) => r.factsSummary ?? r.cacheKey ?? r.reason ?? '—'
          }
        ]}
      />
      <Form.Item label={t('toolsSecurity.audit.retentionLabel')} extra={t('toolsSecurity.audit.retentionHint')}>
        <Space>
          <InputNumber min={1} max={3650} value={retention} onChange={(v) => setRetention(v ?? 180)} />
          <Button onClick={() => void saveRetention()}>{tCommon('save')}</Button>
        </Space>
      </Form.Item>
    </ConfigSettingsStack>
  )
}
