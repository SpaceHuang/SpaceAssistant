import { describe, expect, it } from 'vitest'
import { DEFAULT_POLICY_RULES } from './defaultRules'
import { effectiveActionFor, LANE_PROFILES } from './policyPackages'
import { imEffectiveActionFor } from './imPolicyBehavior'

describe('恢复档位覆盖的安全 floor', () => {
  it('desktop loose 档对超长脚本保持 locked 确认，不提供档位放行', () => {
    const rule = DEFAULT_POLICY_RULES.find((candidate) => candidate.id === 'script-oversize-human-confirm')
    expect(rule).toBeDefined()
    expect(rule?.locked).toBe(true)
    expect(effectiveActionFor('desktop', 'loose', rule!)).toBe('confirm-every-time')
    expect(effectiveActionFor('wechat', 'loose', rule!)).toBe('confirm-every-time')
  })

  it('按 ruleId 档位动作只影响精确登记的桌面规则', () => {
    expect(effectiveActionFor('desktop', 'standard', { id: 'browser-act-ask-desktop', action: 'ask' })).toBe('allow')
    expect(effectiveActionFor('desktop', 'standard', { id: 'browser-act-danger-ask', action: 'ask' })).toBe('auto-evaluator')
    expect(effectiveActionFor('desktop', 'loose', { id: 'default-write-execute-ask', action: 'ask' })).toBe('allow')
    expect(effectiveActionFor('desktop', 'loose', { id: 'browser-navigate-ask-desktop', action: 'ask' })).toBe('ask')
    expect(effectiveActionFor('wechat', 'loose', { id: 'default-write-execute-ask', action: 'ask' })).toBe('ask')
  })

  it('IM standard 将明确的普通网页导航候选交给 auto-evaluator', () => {
    const navigation = DEFAULT_POLICY_RULES.find((candidate) => candidate.id === 'browser-navigate-ask-remote')
    expect(navigation).toBeDefined()
    expect(imEffectiveActionFor('im', 'standard', navigation!)).toBe('auto-evaluator')
  })

  it('IM standard 将宿主已验证的公开只读检索候选交给 auto-evaluator', () => {
    const publicSearch = { id: 'im-mcp-public-read-review', action: 'ask' as const }
    expect(imEffectiveActionFor('im', 'standard', publicSearch)).toBe('auto-evaluator')
  })

  it('IM standard 将 env.time 报时调用识别为 auto-evaluator 候选', () => {
    const timeQuery = { id: 'im-time-query-review', action: 'ask' as const }
    expect(imEffectiveActionFor('im', 'standard', timeQuery)).toBe('auto-evaluator')
  })

  it('档位动作不能放宽 deny、locked、必须真人确认或 custom', () => {
    expect(effectiveActionFor('desktop', 'loose', { id: 'remote-shell-disabled', action: 'deny', locked: true })).toBe('deny')
    expect(effectiveActionFor('desktop', 'loose', { id: 'script-path-unknown-confirm', action: 'confirm-every-time' })).toBe('confirm-every-time')
    expect(effectiveActionFor('desktop', 'loose', { id: 'script-unverified-language-confirm', action: 'ask', locked: true })).toBe('ask')
    expect(effectiveActionFor('desktop', 'custom', { id: 'default-write-execute-ask', action: 'ask' })).toBe('ask')
  })

  it('沙箱隔离执行规则在无网沙箱信号下自动放行', () => {
    const rule = DEFAULT_POLICY_RULES.find((candidate) => candidate.id === 'sandboxed-script-allow')
    expect(rule).toMatchObject({ action: 'allow' })
    expect(rule?.match?.signals).toContain('execution-isolation:sandboxed')
    expect(rule?.match?.signals).toContain('execution-isolation-network:none')
  })
})
