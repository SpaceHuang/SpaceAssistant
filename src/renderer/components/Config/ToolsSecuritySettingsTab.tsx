import { useCallback, useEffect, useState } from 'react'
import { App, Collapse, Form, Select } from 'antd'
import type { BrowserConfig } from '../../../shared/domainTypes'
import type { SecuritySettingsModelPayload } from '../../../shared/confirmation/settingsCenter'
import { ConfigSettingsStack } from './ConfigField'
import { SecurityPolicyPanel } from './SecurityPolicyPanel'
import { SecurityMemoryPanel } from './SecurityMemoryPanel'
import { SecurityAuditPanel } from './SecurityAuditPanel'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

type Props = {
  /** 子 Tab 激活时加载即时数据（套餐/记忆/审计）。 */
  active: boolean
  /** act 会话级信任开关（R6：自网络访问页迁入区 4，仍读写 browser 配置）。 */
  browser: BrowserConfig
  onBrowserChange: (next: BrowserConfig) => void
}

/**
 * 「安全策略」设置页：1. 策略套餐与规则列表 2. 确认记忆管理 3. 安全审计记录。
 * 安全策略同时覆盖工具调用和 IM 操作策略，因此作为全局设置页单独展示。
 */
export function SecuritySettingsTab({ active, browser, onBrowserChange }: Props) {
  const { t } = useTypedTranslation('config')
  const { message } = App.useApp()
  const [model, setModel] = useState<SecuritySettingsModelPayload | null>(null)
  const [savingReviewScopeLifetime, setSavingReviewScopeLifetime] = useState(false)

  const reloadModel = useCallback(async () => {
    try {
      setModel(await window.api.securityGetSettingsModel())
    } catch {
      /* 装配失败保持现状 */
    }
  }, [])

  const saveReviewScopeLifetime = useCallback(async (lifetime: 'session' | 'process' | '24h' | '7d') => {
    setSavingReviewScopeLifetime(true)
    try {
      const result = await window.api.securitySetReviewScopeLifetime({ lifetime })
      if (!result.ok) { message.error(result.error); return }
      message.success(t('toolsSecurity.reviewScope.saved'))
      await reloadModel()
    } catch { message.error(t('toolsSecurity.reviewScope.saveFailed')) }
    finally { setSavingReviewScopeLifetime(false) }
  }, [message, reloadModel, t])

  useEffect(() => {
    if (active) void reloadModel()
  }, [active, reloadModel])

  return (
    <ConfigSettingsStack>
      <p className="config-field__hint">{t('toolsSecurity.intro')}</p>
      <Collapse
        ghost
        className="config-security-settings"
        defaultActiveKey={['policy']}
        items={[
          {
            key: 'reviewScope',
            label: t('toolsSecurity.reviewScope.title'),
            children: (
              <Form.Item label={t('toolsSecurity.reviewScope.lifetimeLabel')} extra={t('toolsSecurity.reviewScope.hint')}>
                <Select
                  disabled={savingReviewScopeLifetime}
                  value={model?.reviewScopeLifetime ?? 'session'}
                  onChange={(value: 'session' | 'process' | '24h' | '7d') => void saveReviewScopeLifetime(value)}
                  options={[
                    { value: 'session', label: t('toolsSecurity.reviewScope.session') },
                    { value: 'process', label: t('toolsSecurity.reviewScope.process') },
                    { value: '24h', label: t('toolsSecurity.reviewScope.day') },
                    { value: '7d', label: t('toolsSecurity.reviewScope.week') }
                  ]}
                />
              </Form.Item>
            )
          },
          {
            key: 'policy',
            label: t('toolsSecurity.policy.title'),
            children: (
              <SecurityPolicyPanel
                model={model}
                onModelChange={() => void reloadModel()}
              />
            )
          },
          {
            key: 'memory',
            label: t('toolsSecurity.memory.title'),
            children: <SecurityMemoryPanel active={active} browser={browser} onBrowserChange={onBrowserChange} />,
            forceRender: true
          },
          {
            key: 'audit',
            label: t('toolsSecurity.audit.title'),
            children: <SecurityAuditPanel active={active} model={model} onModelChange={() => void reloadModel()} />,
            forceRender: true
          }
        ]}
      />
    </ConfigSettingsStack>
  )
}
