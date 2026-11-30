import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { App, ConfigProvider } from 'antd'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { SecuritySettingsTab } from './ToolsSecuritySettingsTab'
import configReducer from '../../store/configSlice'
import { changeAppLocale } from '../../i18n/localeSync'
import type { SecuritySettingsModelPayload } from '../../../shared/confirmation/settingsCenter'
import { DEFAULT_BROWSER_CONFIG } from '../../../shared/domainTypes'
import { DEFAULT_POLICY_RULES } from '../../../shared/policy/defaultRules'
import { LANE_PROFILES } from '../../../shared/policy/policyPackages'
import { useTypedTranslation } from '../../i18n/useTypedTranslation'

const MODEL: SecuritySettingsModelPayload = {
  packages: { desktop: 'standard', wechat: 'standard', feishu: 'standard', automation: 'standard' },
  audit: { retentionDays: 180, haveAuditLog: true },
  rules: [
    {
      id: 'im-write-ask',
      when: 'invocation',
      action: 'ask',
      defaultAction: 'ask',
      enabled: true,
      locked: false,
      reason: '远程链路写本地文件默认需要确认',
      overridden: false,
      lanes: ['wechat', 'feishu']
    },
    {
      id: 'remote-shell-disabled',
      when: 'invocation',
      action: 'deny',
      defaultAction: 'deny',
      enabled: true,
      locked: true,
      reason: 'SHELL_REMOTE_DISABLED',
      overridden: false,
      lanes: ['wechat', 'feishu']
    },
    {
      id: 'script-clean-allow-desktop',
      when: 'invocation',
      action: 'allow',
      defaultAction: 'allow',
      enabled: true,
      locked: false,
      reason: '桌面 clean 脚本免确认',
      overridden: false,
      lanes: ['desktop']
    },
    {
      // 通用 ask 规则：desktop standard 下生效动作为「自动」（渲染端 effectiveActionFor 计算）
      id: 'mcp-tool-ask',
      when: 'invocation',
      action: 'ask',
      defaultAction: 'ask',
      enabled: true,
      locked: false,
      reason: 'MCP 工具调用需确认',
      overridden: false
    },
    {
      id: 'shell-precheck-auto-allow',
      when: 'invocation',
      action: 'auto-evaluator',
      defaultAction: 'auto-evaluator',
      enabled: true,
      locked: false,
      reason: 'shell 预检判定可跳过确认',
      overridden: false
    },
    {
      id: 'universal-no-lane',
      when: 'invocation',
      action: 'ask',
      defaultAction: 'ask',
      enabled: true,
      locked: false,
      reason: '无 lane 限定的通用规则应出现在每个链路 Tab',
      overridden: false
    }
  ]
}

function renderTab(overrides?: {
  browser?: typeof DEFAULT_BROWSER_CONFIG
  onBrowserChange?: (next: typeof DEFAULT_BROWSER_CONFIG) => void
}) {
  const store = configureStore({ reducer: { config: configReducer } })
  render(
    <Provider store={store}>
      <ConfigProvider>
        <App>
          <SecuritySettingsTab
            active
            browser={overrides?.browser ?? DEFAULT_BROWSER_CONFIG}
            onBrowserChange={overrides?.onBrowserChange ?? (() => {})}
          />
        </App>
      </ConfigProvider>
    </Provider>
  )
}

/** 切到指定链路 Tab 并等待其规则表出现。 */
async function openLaneTab(name: string) {
  fireEvent.click(await screen.findByRole('tab', { name }))
  await waitFor(() => expect(screen.getAllByRole('tabpanel').some((panel) => panel.getAttribute('aria-hidden') === 'false')).toBe(true))
  return screen.getAllByRole('tabpanel').find((panel) => panel.getAttribute('aria-hidden') === 'false')!
}

describe('SecuritySettingsTab（§7 五区）', () => {
  beforeEach(async () => {
    await changeAppLocale('zh-CN')
    window.api = {
      ...window.api,
      securityGetSettingsModel: vi.fn().mockResolvedValue(MODEL),
      securityReadPolicyForLane: vi.fn().mockResolvedValue({
        domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5, snapshot: { selectedPackage: 'standard' }
      }),
      securityWritePolicy: vi.fn().mockResolvedValue({ status: 'committed', revision: 6 }),
      securitySetPolicyPackage: vi.fn().mockResolvedValue({ ok: true }),
      securitySetRuleOverride: vi.fn().mockResolvedValue({ ok: true }),
      securityRemoveRuleOverride: vi.fn().mockResolvedValue({ ok: true, removed: 1 }),
      securityListDecisionCache: vi.fn().mockResolvedValue([
        {
          id: 'c1',
          key: { kind: 'shell-command', verb: 'git status', level: 'exact' },
          decision: 'allow',
          lane: '*',
          scope: 'persistent',
          createdAt: 1,
          lastHitAt: 1,
          hitCount: 2,
          source: 'user-confirm'
        }
      ]),
      securityClearDecisionCache: vi.fn().mockResolvedValue({ ok: true, cleared: 1 }),
      securityQueryAudit: vi.fn().mockResolvedValue([]),
      securityGetAuditRetention: vi.fn().mockResolvedValue(180),
      securitySetAuditRetention: vi.fn().mockResolvedValue({ ok: true })
    } as typeof window.api
  })

  it('English rule rows localize every visible default rule reason', async () => {
    await changeAppLocale('en-US')
    const allDesktopRules = DEFAULT_POLICY_RULES.map((rule) => ({
      id: rule.id, when: rule.when, action: rule.action, defaultAction: rule.action,
      enabled: true, locked: rule.locked ?? false, reason: rule.reason, overridden: false,
      ...(rule.match?.lane ? { lanes: [...rule.match.lane] } : {})
    }))
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({ ...MODEL, rules: allDesktopRules })
    try {
      renderTab()
      await waitFor(() => expect(screen.getByRole('table').querySelectorAll('tbody tr').length).toBeGreaterThan(0))
      const rendered = screen.getByRole('table').textContent ?? ''
      expect(rendered).not.toMatch(/[\u3400-\u9fff]/)
    } finally {
      await changeAppLocale('zh-CN')
    }
  })

  it('IM 套餐写入共同策略快照并携带读取到的 revision', { timeout: 20000 }, async () => {
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 5, snapshot: { selectedPackage: 'custom' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const packageSelect = (await within(panel).findAllByRole('combobox'))[0]!
    fireEvent.mouseDown(packageSelect)
    fireEvent.click(await screen.findByText('严格'))
    await waitFor(() => {
      expect(window.api.securityWritePolicy).toHaveBeenCalledWith({
        lane: 'wechat', expectedRevision: 5, change: { kind: 'package', package: 'strict' }
      })
    })
    expect(window.api.securitySetPolicyPackage).not.toHaveBeenCalledWith({ lane: 'wechat', package: 'strict' })
  })

  it('旧版 IM 策略必须展示差异并经用户确认后切换新版标准', { timeout: 20000 }, async () => {
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 5, snapshot: { selectedPackage: 'standard' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    fireEvent.click(await within(panel).findByRole('button', { name: '查看变化并切换' }))
    expect(await screen.findByText(/公开网页抓取等已分类的只读 MCP 调用/)).toBeTruthy()
    expect(screen.getByText(/标准策略会按规则把适合自动审核的操作交给审核 Agent/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '我已查看变化，确认切换' }))
    await waitFor(() => {
      expect(window.api.securityWritePolicy).toHaveBeenCalledWith({
        lane: 'wechat', expectedRevision: 5,
        change: {
          kind: 'switch-to-standard', userChoiceConfirmed: true,
          displayedDiffs: [
            'mcp-public-read-auto',
            'low-risk-browser-and-feishu-auto',
            'sensitive-write-and-external-outbound-manual'
          ]
        }
      })
    })
  })

  it('IM 套餐展示共同快照中的选择值，不被旧设置模型覆盖', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL, packages: { ...MODEL.packages, wechat: 'standard' }
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 8, snapshot: { selectedPackage: 'strict' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    await waitFor(() => expect(within(panel).getByText('严格')).toBeTruthy())
  })

  it('does not show a stale release-gate warning from an old IM policy snapshot', { timeout: 20000 }, async () => {
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 8,
      snapshot: { selectedPackage: 'standard', enabled: false, disabledReason: 'rollback_required' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    expect(await within(panel).findByText('标准')).toBeTruthy()
    expect(within(panel).queryByText(/异步人工审批通知尚未启用/)).toBeNull()
    expect(within(panel).queryByText(/安全关闭或回退状态仍生效/)).toBeNull()
  })

  it('does not describe asynchronous approval as disabled when reading legacy snapshot fields', { timeout: 20000 }, async () => {
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 8,
      snapshot: { selectedPackage: 'standard', enabled: false }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    expect(await within(panel).findByText('标准')).toBeTruthy()
    expect(within(panel).queryByText(/异步人工审批通知尚未启用/)).toBeNull()
  })

  it('共同快照 revision 冲突时说明需刷新重试', { timeout: 20000 }, async () => {
    await changeAppLocale('en-US')
    window.api.securityWritePolicy = vi.fn().mockResolvedValue({ status: 'conflict', currentRevision: 9 })
    renderTab()
    const panel = await openLaneTab('Remote IM')
    const packageSelect = (await within(panel).findAllByRole('combobox'))[0]!
    fireEvent.mouseDown(packageSelect)
    fireEvent.click(await screen.findByText('Strict'))
    expect(await screen.findByText('The policy changed elsewhere. Refresh and try again.')).toBeTruthy()
  })

  it('渲染各区标题（策略套餐/确认记忆/安全审计）并加载模型/记忆/审计', { timeout: 20000 }, async () => {
    renderTab()
    expect(await screen.findByText('策略套餐')).toBeTruthy()
    expect(screen.getByText('确认记忆管理')).toBeTruthy()
    expect(screen.getByText('安全审计记录')).toBeTruthy()
    await waitFor(() => {
      expect(window.api.securityGetSettingsModel).toHaveBeenCalled()
      expect(window.api.securityListDecisionCache).toHaveBeenCalled()
      expect(window.api.securityQueryAudit).toHaveBeenCalled()
    })
    // 记忆条目摘要展示
    expect(await screen.findByText('git status')).toBeTruthy()
  })

  it('act 会话级信任开关渲染在确认记忆区，切换时调用 onBrowserChange', { timeout: 20000 }, async () => {
    const onBrowserChange = vi.fn()
    renderTab({ browser: { ...DEFAULT_BROWSER_CONFIG, actSessionTrustEnabled: true }, onBrowserChange })
    expect(await screen.findByText('启用 act 会话级信任')).toBeTruthy()
    const row = screen.getByText('启用 act 会话级信任').closest('.config-field')!
    const sw = row.querySelector('.ant-switch')!
    expect(sw.className).toContain('ant-switch-checked')
    fireEvent.click(sw)
    await waitFor(() => {
      expect(onBrowserChange).toHaveBeenCalledWith(
        expect.objectContaining({ actSessionTrustEnabled: false })
      )
    })
  })

  it('act 高风险关键词编辑区渲染在确认记忆区，保存时解析逗号分隔并调用 onBrowserChange', { timeout: 20000 }, async () => {
    const onBrowserChange = vi.fn()
    renderTab({ onBrowserChange })
    // 记忆区在 Collapse 中，默认未展开，先点开
    fireEvent.click(await screen.findByText('确认记忆管理'))
    const label = await screen.findByText('高风险关键词')
    const field = label.closest('.config-field')!
    // 展开编辑区
    fireEvent.click(within(field as HTMLElement).getByRole('button', { name: '点击展开详情' }))
    const textarea = within(field as HTMLElement).getByPlaceholderText('逗号分隔，如：支付, 转账, 删除')
    fireEvent.change(textarea, { target: { value: '支付, 转账, 删除' } })
    fireEvent.click(within(field as HTMLElement).getByRole('button', { name: /保\s*存/ }))
    await waitFor(() => {
      expect(onBrowserChange).toHaveBeenCalledWith(
        expect.objectContaining({ actHighRiskKeywords: ['支付', '转账', '删除'] })
      )
    })
    // 恢复默认
    fireEvent.click(within(field as HTMLElement).getByRole('button', { name: '恢复默认' }))
    await waitFor(() => {
      expect(onBrowserChange).toHaveBeenCalledWith(
        expect.objectContaining({ actHighRiskKeywords: DEFAULT_BROWSER_CONFIG.actHighRiskKeywords })
      )
    })
  })

  it('关键词可清空为 0 个（空串不回退为旧值，保存为空列表）', { timeout: 20000 }, async () => {
    const onBrowserChange = vi.fn()
    renderTab({ onBrowserChange })
    fireEvent.click(await screen.findByText('确认记忆管理'))
    const label = await screen.findByText('高风险关键词')
    const field = label.closest('.config-field')!
    fireEvent.click(within(field as HTMLElement).getByRole('button', { name: '点击展开详情' }))
    const textarea = within(field as HTMLElement).getByPlaceholderText('逗号分隔，如：支付, 转账, 删除')
    fireEvent.change(textarea, { target: { value: '' } })
    // 清空后输入框保持为空，不得回显旧关键词
    expect((textarea as HTMLTextAreaElement).value).toBe('')
    fireEvent.click(within(field as HTMLElement).getByRole('button', { name: /保\s*存/ }))
    await waitFor(() => {
      expect(onBrowserChange).toHaveBeenCalledWith(expect.objectContaining({ actHighRiskKeywords: [] }))
    })
  })

  it('策略套餐区只提供桌面与共享 IM 两个区域', { timeout: 20000 }, async () => {
    renderTab()
    expect(await screen.findByRole('tab', { name: '桌面' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'IM 远程' })).toBeTruthy()
    expect(screen.queryByRole('tab', { name: '微信' })).toBeNull()
    expect(screen.queryByRole('tab', { name: '飞书' })).toBeNull()
    const panel = await screen.findByRole('tabpanel')
    expect(await within(panel).findByText('script-clean-allow-desktop')).toBeTruthy()
    expect(within(panel).getByText('universal-no-lane')).toBeTruthy()
    expect(within(panel).queryByText('im-write-ask')).toBeNull()
    expect(within(panel).queryByText('remote-shell-disabled')).toBeNull()
    // 已移除独立的「链路硬约束」主开关
    expect(within(panel).queryByText('链路硬约束')).toBeNull()
  })

  it('IM 远程策略页不显示重复且容易误读的能力许可概览', { timeout: 20000 }, async () => {
    renderTab()
    const panel = await openLaneTab('IM 远程')
    expect(within(panel).queryByText('IM 能力支持与策略许可')).toBeNull()
    expect(within(panel).queryByText('本地文件写入')).toBeNull()
    expect(within(panel).queryByText('飞书资源写入')).toBeNull()
    expect(within(panel).getByText('im-write-ask')).toBeTruthy()
  })

  it('IM 远程 Tab 在 custom 套餐下允许配置原 locked 规则动作', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL, packages: { ...MODEL.packages, wechat: 'custom' }
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5,
      snapshot: { selectedPackage: 'custom', ruleOverrides: {}, migratedLegacyDisabledRuleIds: ['remote-shell-disabled'] }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    expect(await within(panel).findByText('im-write-ask')).toBeTruthy()
    expect(within(panel).getByText('remote-shell-disabled')).toBeTruthy()
    const ruleRow = within(panel).getByText('remote-shell-disabled').closest('tr')!
    expect(ruleRow.querySelector('.ant-switch')).toBeNull()
    expect(within(ruleRow as HTMLElement).getByRole('combobox')).toBeTruthy()
    expect(within(ruleRow as HTMLElement).getByText('由旧停用设置迁移')).toBeTruthy()
    // 桌面规则不出现在微信 Tab
    expect(within(panel).queryByText('script-clean-allow-desktop')).toBeNull()
  })

  it('IM 原 locked 规则动作通过共同快照保存并遵守 revision', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL, packages: { ...MODEL.packages, wechat: 'custom' }
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5,
      snapshot: { selectedPackage: 'custom', ruleOverrides: {} }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const ruleRow = (await within(panel).findByText('im-write-ask')).closest('tr')!
    const selector = within(ruleRow as HTMLElement).getByRole('combobox')
    fireEvent.mouseDown(selector)
    fireEvent.click((await within(document.body).findAllByText('直接执行')).at(-1)!)
    await waitFor(() => {
      expect(window.api.securityWritePolicy).toHaveBeenCalledWith({
        lane: 'wechat', expectedRevision: 5,
        change: { kind: 'rule-override', ruleId: 'im-write-ask', action: 'allow' }
      })
    })
  })

  it('IM 规则展示只读取 IM 覆盖，不继承桌面动作或恢复默认状态', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL, rules: MODEL.rules.map((rule) => rule.id === 'mcp-tool-ask' ? { ...rule, action: 'deny', overridden: true } : rule)
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5, snapshot: { selectedPackage: 'custom', ruleOverrides: {} }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const row = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    expect(row.querySelector('.ant-select-selection-item')?.textContent).toContain('人工批准')
    expect(within(row as HTMLElement).queryByRole('button', { name: '恢复默认' })).toBeNull()
  })

  it('IM 覆盖动作显示对应的恢复默认入口', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue(MODEL)
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5,
      snapshot: { selectedPackage: 'custom', ruleOverrides: { 'mcp-tool-ask': 'deny' } }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const row = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    expect(row.querySelector('.ant-select-selection-item')?.textContent).toContain('禁止')
    expect(within(row as HTMLElement).getByRole('button', { name: '恢复默认' })).toBeTruthy()
  })

  it('切换套餐调用 securitySetPolicyPackage（standard 无二次确认）', { timeout: 20000 }, async () => {
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const select = (await within(panel).findAllByRole('combobox'))[0]!
    fireEvent.mouseDown(select)
    fireEvent.click(await screen.findByText('严格'))
    await waitFor(() => {
      expect(window.api.securitySetPolicyPackage).toHaveBeenCalledWith({ lane: 'desktop', package: 'strict', expectedRevision: 0 })
    })
  })

  it('非自定义链路的规则动作不可编辑（桌面 standard 只读）', { timeout: 20000 }, async () => {
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const row = (await within(panel).findByText('script-clean-allow-desktop')).closest('tr')!
    // 规则行内不渲染可选的动作 Select（仅纯文本），或 Select 处于禁用态
    const select = row.querySelector('.ant-select')
    if (select) expect(select.className).toContain('ant-select-disabled')
    else expect(within(row as HTMLElement).queryByRole('combobox')).toBeNull()
  })

  it('共享 IM 自定义套餐修改规则通过版本化策略快照写入', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, wechat: 'custom' }
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5, snapshot: { selectedPackage: 'custom' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const ruleRow = (await within(panel).findByText('im-write-ask')).closest('tr')!
    const select = ruleRow.querySelector('.ant-select-selector')!
    fireEvent.mouseDown(select)
    const options = await screen.findAllByText(/直接执行|Execute directly/)
    fireEvent.click(options[options.length - 1]!)
    await waitFor(() => {
      expect(window.api.securityWritePolicy).toHaveBeenCalledWith({
        lane: 'wechat', expectedRevision: 5, change: { kind: 'rule-override', ruleId: 'im-write-ask', action: 'allow' }
      })
    })
  })
})

describe('生效动作与动作域（P2：显示=实际，动作域按 lane）', () => {
  it('桌面非自定义套餐显示套餐动作，同时保留休眠覆盖的恢复入口', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, desktop: 'standard' },
      rules: MODEL.rules.map((rule) => rule.id === 'mcp-tool-ask'
        ? { ...rule, action: 'deny', defaultAction: 'ask', overridden: true }
        : rule)
    })
    await changeAppLocale('zh-CN')
    renderTab()
    const panel = await openLaneTab('桌面')
    const row = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    expect(within(row as HTMLElement).getByText(/自动/)).toBeTruthy()
    expect(within(row as HTMLElement).getByRole('button', { name: '恢复默认' })).toBeTruthy()
  })

  it('逐条显示默认动作对应的审批频率说明', { timeout: 20000 }, async () => {
    const scopedRules = [
      { id: 'default-every-time', when: 'invocation', action: 'confirm-every-time', defaultAction: 'confirm-every-time', enabled: true, locked: true,
        reason: 'always confirm', overridden: false },
      { id: 'default-ask-frequency', when: 'invocation', action: 'ask', defaultAction: 'ask', enabled: true, locked: false,
        reason: 'ask when matched', overridden: false },
      { id: 'default-auto-frequency', when: 'invocation', action: 'auto-evaluator', defaultAction: 'auto-evaluator', enabled: true, locked: false,
        reason: 'agent review', overridden: false },
      { id: 'default-allow-frequency', when: 'invocation', action: 'allow', defaultAction: 'allow', enabled: true, locked: false,
        reason: 'direct by default', overridden: false }
    ]
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({ ...MODEL, packages: { ...MODEL.packages, desktop: 'standard' }, rules: scopedRules })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    expect(within((await within(panel).findByText('default-every-time')).closest('tr')!).getByText('每次操作都需真人确认')).toBeTruthy()
    expect(within((await within(panel).findByText('default-ask-frequency')).closest('tr')!).getByText('命中规则时请求人工批准')).toBeTruthy()
    expect(within((await within(panel).findByText('default-auto-frequency')).closest('tr')!).getByText('交由安全审核 Agent 评估')).toBeTruthy()
    expect(within((await within(panel).findByText('default-allow-frequency')).closest('tr')!).getByText('默认不要求审批')).toBeTruthy()
  })

  it('英文界面显示本地化的默认审批频率说明', async () => {
    await changeAppLocale('en-US')
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({ ...MODEL, rules: [
      { id: 'default-every-time', when: 'invocation', action: 'confirm-every-time', defaultAction: 'confirm-every-time', enabled: true, locked: true,
        reason: 'always confirm', overridden: false }
    ] })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    expect(within((await within(panel).findByText('default-every-time')).closest('tr')!).getByText('Human confirmation is required every time')).toBeTruthy()
  })

  it('IM 规则显示 shared resolver 的四种最终动作和各自适用能力', { timeout: 20000 }, async () => {
    const scopedRules = [
      { id: 'im-low-risk-create', when: 'invocation', action: 'ask', defaultAction: 'ask', enabled: true, locked: false,
        reason: 'low risk create', overridden: false, lanes: ['wechat', 'feishu'], capabilities: ['write_file'] },
      { id: 'im-direct-read', when: 'invocation', action: 'allow', defaultAction: 'allow', enabled: true, locked: false,
        reason: 'ordinary read', overridden: false, lanes: ['wechat', 'feishu'], capabilities: ['read_file'] },
      { id: 'im-human-confirm', when: 'invocation', action: 'confirm-every-time', defaultAction: 'confirm-every-time', enabled: true, locked: true,
        reason: 'human required', overridden: false, lanes: ['wechat', 'feishu'], capabilities: ['run_script'] }
    ] as unknown as SecuritySettingsModelPayload['rules']
    await changeAppLocale('zh-CN')
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({ ...MODEL, rules: [...MODEL.rules, ...scopedRules] })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5, snapshot: { selectedPackage: 'standard' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const directReadRow = (await within(panel).findByText('im-direct-read')).closest('tr')!
    expect(within(directReadRow).getAllByText(/直接执行|Execute directly/).length).toBeGreaterThan(0)
    expect((await within(panel).findAllByText(/直接执行|Execute directly/)).length).toBeGreaterThan(0)
    expect((await within(panel).findAllByText(/人工批准|Manual approval/)).length).toBeGreaterThan(0)
    const writeRow = (await within(panel).findByText('im-low-risk-create')).closest('tr')!
    expect(within(writeRow).getByText(/自动审核|Automatic review/)).toBeTruthy()
    expect(within(writeRow).getByText(/write_file/)).toBeTruthy()
  })

  it('IM 标准套餐的公开只读 MCP 规则显示自动审核', async () => {
    const rule = DEFAULT_POLICY_RULES.find((entry) => entry.id === 'im-mcp-public-read-review')!
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL, rules: [...MODEL.rules, { id: rule.id, when: rule.when, action: rule.action,
        defaultAction: rule.action, enabled: true, locked: false, reason: rule.reason,
        overridden: false, lanes: ['wechat', 'feishu'] }]
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const row = (await within(panel).findByText('im-mcp-public-read-review')).closest('tr')!
    expect(within(row).getByText('自动审核')).toBeTruthy()
  })

  it('标准套餐桌面：mcp-tool-ask 行显示「自动审核」（ask 经 effectiveActionFor 变换）且只读', { timeout: 20000 }, async () => {
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const row = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    expect(within(row as HTMLElement).getAllByText(/自动审核|Automatic review/).length).toBeGreaterThan(0)
    // 非 custom 档只读：不渲染动作 Select
    expect(within(row as HTMLElement).queryByRole('combobox')).toBeNull()
  })

  it('自定义套餐桌面：动作域 4 态（含「自动审核」），选「自动审核」二次确认后写规则覆盖（B2）', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, desktop: 'custom' }
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 5, snapshot: { selectedPackage: 'custom' }
    })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const row = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    const select = within(row as HTMLElement).getByRole('combobox')
    fireEvent.mouseDown(select)
    const options = await screen.findAllByText(/自动审核|Automatic review/)
    fireEvent.click(options[options.length - 1]!)
    // 自动审核 = 开启自动审批：保留二次确认
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认开启' }))
    await waitFor(() => {
      expect(window.api.securitySetRuleOverride).toHaveBeenCalledWith({
        ruleId: 'mcp-tool-ask',
        action: 'auto-evaluator',
        lane: 'desktop',
        expectedRevision: 5
      })
    })
  })

  it('自定义套餐桌面：shell-precheck-auto-allow 行动作域含「自动审核」（desktop availableActions）', { timeout: 20000 }, async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, desktop: 'custom' }
    })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const row = (await within(panel).findByText('shell-precheck-auto-allow')).closest('tr')!
    const select = within(row as HTMLElement).getByRole('combobox')
    expect(select.closest('.ant-select')!.className).not.toContain('ant-select-disabled')
    expect(within(row as HTMLElement).getAllByText(/自动审核|Automatic review/).length).toBeGreaterThan(0)
  })

  it.each([
    { locale: 'zh-CN', askLabel: '人工批准', allowLabel: '直接执行' },
    { locale: 'en-US', askLabel: 'Manual approval', allowLabel: 'Execute directly' }
  ])('自定义套餐桌面：confirm-every-time 在 $locale 映射为可编辑动作并保存', { timeout: 20000 }, async ({ locale, askLabel, allowLabel }) => {
    await changeAppLocale(locale)
    const setRuleOverride = vi.fn().mockResolvedValue({ ok: true })
    window.api.securitySetRuleOverride = setRuleOverride
    const humanConfirmRule = {
      id: 'desktop-human-confirm-label',
      when: 'invocation',
      action: 'confirm-every-time',
      defaultAction: 'confirm-every-time',
      enabled: true,
      locked: true,
      reason: '需要真人逐次确认',
      overridden: false,
      lanes: ['desktop']
    } as unknown as SecuritySettingsModelPayload['rules'][number]
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, desktop: 'custom' },
      rules: [...MODEL.rules, humanConfirmRule]
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 5, snapshot: { selectedPackage: 'custom' }
    })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    const row = (await within(panel).findByText('desktop-human-confirm-label')).closest('tr')!
    const select = within(row as HTMLElement).getByRole('combobox')
    expect(within(row as HTMLElement).getByText(askLabel)).toBeTruthy()
    expect(within(row as HTMLElement).queryByText(/^confirm-every-time$/)).toBeNull()
    fireEvent.mouseDown(select)
    fireEvent.click((await within(document.body).findAllByText(allowLabel)).at(-1)!)
    await waitFor(() => {
      expect(setRuleOverride).toHaveBeenCalledWith({
        ruleId: 'desktop-human-confirm-label', action: 'allow', lane: 'desktop', expectedRevision: 5
      })
    })
  })

  it('自定义套餐逐条覆盖：适用的每条默认规则均可编辑且显示完整动作域', { timeout: 120000 }, async () => {
    const rules = DEFAULT_POLICY_RULES.filter((rule) => !rule.match?.lane || rule.match.lane.includes('desktop')).map((rule) => ({
      id: rule.id,
      when: rule.when,
      action: rule.action,
      defaultAction: rule.action,
      enabled: true,
      locked: rule.locked === true,
      reason: rule.reason,
      overridden: false,
      ...(rule.match?.lane ? { lanes: rule.match.lane } : {})
    }))

    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, desktop: 'custom' },
      rules
    })
    renderTab()
    const panel = await screen.findByRole('tabpanel')
    for (const rule of rules) {
      const row = (await within(panel).findByText(rule.id)).closest('tr')!
      const selector = within(row as HTMLElement).getByRole('combobox')
      expect(selector.closest('.ant-select')!.className, rule.id).not.toContain('ant-select-disabled')
      expect(within(row as HTMLElement).getAllByText(/^(禁止|直接执行|人工批准|自动审核)$/).length).toBeGreaterThan(0)
      fireEvent.mouseDown(selector.closest('.ant-select-selector')!)
      await waitFor(() => {
        const optionLabels = Array.from(document.querySelectorAll('.ant-select-item-option-content')).map((option) => option.textContent?.trim()).slice(-4)
        expect(optionLabels).toEqual(['禁止', '直接执行', '人工批准', '自动审核'])
      })
      fireEvent.mouseDown(selector.closest('.ant-select-selector')!)
    }
    expect(within(panel).getAllByRole('combobox')).toHaveLength(rules.length + 1) // 套餐选择器 + 每条适用规则
    expect(LANE_PROFILES.desktop.availableActions).toEqual(['deny', 'allow', 'ask', 'auto-evaluator'])
  })

  it('IM 自定义套餐逐条覆盖：适用的每条默认规则均可编辑且显示完整动作域', { timeout: 180000 }, async () => {
    const rules = DEFAULT_POLICY_RULES.filter((rule) => !rule.match?.lane || rule.match.lane.includes('wechat')).map((rule) => ({
      id: rule.id,
      when: rule.when,
      action: rule.action,
      defaultAction: rule.action,
      enabled: true,
      locked: rule.locked === true,
      reason: rule.reason,
      overridden: false,
      ...(rule.match?.lane ? { lanes: rule.match.lane } : {})
    }))
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      packages: { ...MODEL.packages, wechat: 'custom' },
      rules
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 5,
      snapshot: { selectedPackage: 'custom', ruleOverrides: {} }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    for (const rule of rules) {
      const row = (await within(panel).findByText(rule.id)).closest('tr')!
      if (rule.id === 'remote-browser-disabled') {
        expect(within(row as HTMLElement).getByText('远程会话未启用浏览器工具')).toBeTruthy()
      }
      if (rule.id === 'remote-outbound-budget-pause-wechat') {
        expect(within(row as HTMLElement).getByText('远程出站消息发送预算已用尽')).toBeTruthy()
      }
      const selector = within(row as HTMLElement).getByRole('combobox')
      expect(selector.closest('.ant-select')!.className, rule.id).not.toContain('ant-select-disabled')
      fireEvent.mouseDown(selector.closest('.ant-select-selector')!)
      await waitFor(() => {
        const optionLabels = Array.from(document.querySelectorAll('.ant-select-item-option-content')).map((option) => option.textContent?.trim()).slice(-3)
        expect(optionLabels).toEqual(['禁止', '直接执行', '人工批准'])
      })
      fireEvent.mouseDown(selector.closest('.ant-select-selector')!)
    }
    expect(within(panel).getAllByRole('combobox')).toHaveLength(rules.length + 1)
    expect(LANE_PROFILES.wechat.availableActions).toEqual(['deny', 'allow', 'ask'])
  })

  it('旧版 IM 策略显示 IM 专属说明，不复用桌面标准套餐文案', async () => {
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1,
      snapshot: { selectedPackage: 'standard' }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    expect(within(panel).getByText('当前 IM 远程仍保留升级前的策略行为；查看上方规则变化后，可选择切换到新版标准策略。')).toBeTruthy()
    expect(within(panel).queryByText(/标准：桌面普通出站/)).toBeNull()
  })

  it('IM 非 custom 套餐不继承桌面覆盖也不应用残余 imRuleOverrides', async () => {
    window.api.securityGetSettingsModel = vi.fn().mockResolvedValue({
      ...MODEL,
      rules: MODEL.rules.map((rule) =>
        rule.id === 'mcp-tool-ask' ? { ...rule, action: 'allow', overridden: true } : rule
      )
    })
    window.api.securityReadPolicyForLane = vi.fn().mockResolvedValue({
      domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 2,
      snapshot: { selectedPackage: 'standard', ruleOverrides: { 'im-write-ask': 'allow', 'mcp-tool-ask': 'allow' } }
    })
    renderTab()
    const panel = await openLaneTab('IM 远程')
    const writeRow = (await within(panel).findByText('im-write-ask')).closest('tr')!
    expect(within(writeRow as HTMLElement).getByText('人工批准')).toBeTruthy()
    expect(within(writeRow as HTMLElement).queryByText('已覆盖')).toBeNull()
    const mcpRow = (await within(panel).findByText('mcp-tool-ask')).closest('tr')!
    expect(within(mcpRow as HTMLElement).queryByText('已覆盖')).toBeNull()
  })

  it('审计筛选事件列表对齐 SecurityAuditEventKind（含 execution-veto 与 deferred-approval）', async () => {
    const { AUDIT_EVENT_KINDS } = await import('./SecurityAuditPanel')
    expect(AUDIT_EVENT_KINDS).toContain('policy.execution-veto')
    expect(AUDIT_EVENT_KINDS).toContain('deferred-approval.pending')
    expect(AUDIT_EVENT_KINDS).toContain('deferred-approval.result')
  })
})
