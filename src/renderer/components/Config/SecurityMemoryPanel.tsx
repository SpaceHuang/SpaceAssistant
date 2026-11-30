import { useCallback, useEffect, useMemo, useState } from 'react'
import { App, Button, Input, Space, Table } from 'antd'
import type { BrowserConfig } from '../../../shared/domainTypes'
import { DEFAULT_BROWSER_CONFIG } from '../../../shared/domainTypes'
import type { DecisionCacheEntry } from '../../../shared/confirmation/types'
import { ConfigField, ConfigSettingsStack, ConfigSwitchRow } from './ConfigField'
import { groupMemoryEntries, memoryEntrySummary } from './toolsSecurityFormat'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

function formatTs(ts: number): string {
  return ts > 0 ? new Date(ts).toLocaleString() : '—'
}

/** 区 4：确认记忆管理（decision_cache 统一列表，按档位分组，支持清除）。 */
export function SecurityMemoryPanel({
  active,
  browser,
  onBrowserChange
}: {
  active: boolean
  browser: BrowserConfig
  onBrowserChange: (next: BrowserConfig) => void
}) {
  const { message, modal } = App.useApp()
  const { t } = useTypedTranslation('config')
  const { t: tCommon } = useTypedTranslation('common')
  const [entries, setEntries] = useState<DecisionCacheEntry[]>([])
  const [actKeywordsOpen, setActKeywordsOpen] = useState(false)
  const [actKeywordsDraft, setActKeywordsDraft] = useState<string | null>(null)

  const saveActKeywords = () => {
    const list = (actKeywordsDraft ?? browser.actHighRiskKeywords.join(', '))
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    onBrowserChange({ ...browser, actHighRiskKeywords: list })
    setActKeywordsDraft(null)
  }

  const resetActKeywords = () => {
    onBrowserChange({ ...browser, actHighRiskKeywords: [...DEFAULT_BROWSER_CONFIG.actHighRiskKeywords] })
    setActKeywordsDraft(null)
  }

  const reload = useCallback(async () => {
    try {
      setEntries(await window.api.securityListDecisionCache())
    } catch {
      /* 读取失败保持现状 */
    }
  }, [])

  useEffect(() => {
    if (active) void reload()
  }, [active, reload])

  const groups = useMemo(() => groupMemoryEntries(entries), [entries])

  const clearOne = (entry: DecisionCacheEntry) => {
    void (async () => {
      await window.api.securityClearDecisionCache({ key: entry.key })
      await reload()
    })()
  }

  const clearAll = () => {
    modal.confirm({
      title: t('toolsSecurity.memory.clearAllConfirmTitle'),
      content: t('toolsSecurity.memory.clearAllConfirmContent', { count: entries.length }),
      onOk: async () => {
        const res = await window.api.securityClearDecisionCache({})
        message.success(t('toolsSecurity.memory.cleared', { count: res.cleared }))
        await reload()
      }
    })
  }

  return (
    <ConfigSettingsStack>
      <ConfigSwitchRow
        label={t('toolsSecurity.memory.actSessionTrustLabel')}
        hint={t('toolsSecurity.memory.actSessionTrustHint')}
        checked={browser.actSessionTrustEnabled}
        onChange={(v) => onBrowserChange({ ...browser, actSessionTrustEnabled: v })}
      />
      <ConfigField
        label={t('toolsSecurity.memory.actHighRiskKeywordsLabel')}
        hint={t('toolsSecurity.memory.actHighRiskKeywordsHint')}
      >
        <Button type="link" size="small" onClick={() => setActKeywordsOpen((v) => !v)}>
          {actKeywordsOpen ? t('browser.detectCollapse') : t('browser.detectExpandHint')}
        </Button>
        {actKeywordsOpen ? (
          <Space direction="vertical" style={{ width: '100%' }}>
            <Input.TextArea
              value={actKeywordsDraft ?? browser.actHighRiskKeywords.join(', ')}
              placeholder={t('toolsSecurity.memory.actHighRiskKeywordsPlaceholder')}
              onChange={(e) => setActKeywordsDraft(e.target.value)}
              autoSize={{ minRows: 2, maxRows: 6 }}
            />
            <Space>
              <Button size="small" onClick={saveActKeywords}>
                {t('toolsSecurity.memory.actHighRiskKeywordsSave')}
              </Button>
              <Button size="small" onClick={resetActKeywords}>
                {t('toolsSecurity.memory.actHighRiskKeywordsReset')}
              </Button>
            </Space>
          </Space>
        ) : null}
      </ConfigField>
      <div className="config-skill-section-header">
        <Space size="small">
          <Button size="small" onClick={() => void reload()}>
            {t('toolsSecurity.audit.refresh')}
          </Button>
          <Button size="small" danger disabled={entries.length === 0} onClick={clearAll}>
            {t('toolsSecurity.memory.clearAll')}
          </Button>
        </Space>
      </div>
      <p className="config-field__hint">{t('toolsSecurity.memory.hint')}</p>
      {groups.length === 0 ? (
        <p className="config-field__hint">{t('toolsSecurity.memory.empty')}</p>
      ) : (
        groups.map((group) => (
          <div key={group.id} className="config-shell-section">
            <p className="config-field__hint">
              {group.scope === 'persistent'
                ? t('toolsSecurity.memory.scopePersistent')
                : t('toolsSecurity.memory.scopeSession')}
              {' · '}
              {t(group.tierKey)}
            </p>
            <Table<DecisionCacheEntry>
              size="small"
              pagination={false}
              rowKey="id"
              dataSource={group.entries}
              columns={[
                {
                  title: t('toolsSecurity.memory.columnSummary'),
                  render: (_, r) => memoryEntrySummary(r.key)
                },
                {
                  title: t('toolsSecurity.memory.columnLane'),
                  width: 90,
                  render: (_, r) => (r.lane === '*' ? t('toolsSecurity.memory.laneAll') : r.lane)
                },
                {
                  title: t('toolsSecurity.memory.columnHits'),
                  dataIndex: 'hitCount',
                  width: 70
                },
                {
                  title: t('toolsSecurity.memory.columnCreated'),
                  width: 170,
                  render: (_, r) => formatTs(r.createdAt)
                },
                {
                  title: '',
                  width: 70,
                  render: (_, r) => (
                    <Button size="small" type="link" danger onClick={() => clearOne(r)}>
                      {tCommon('delete')}
                    </Button>
                  )
                }
              ]}
            />
          </div>
        ))
      )}
    </ConfigSettingsStack>
  )
}
