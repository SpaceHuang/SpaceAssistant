import type { ExecutionLane, PolicyAction, PolicyRule } from '../confirmation/types'
import { IM_STANDARD_V3_LOCKED_RULES } from './imStandardV3Rules'

export type PolicyDomain = 'desktop' | 'im' | 'automation'

export type TrustedPolicyOrigin = {
  entry: 'desktop' | 'wechat' | 'feishu' | 'automation'
  lane: ExecutionLane
}

const DOMAIN_BY_ENTRY = {
  desktop: 'desktop',
  wechat: 'im',
  feishu: 'im',
  automation: 'automation'
} as const satisfies Record<TrustedPolicyOrigin['entry'], PolicyDomain>

const LANE_BY_ENTRY = {
  desktop: 'desktop',
  wechat: 'wechat',
  feishu: 'feishu',
  automation: 'automation'
} as const satisfies Record<TrustedPolicyOrigin['entry'], ExecutionLane>

/** Resolve a policy domain only from the entry and lane frozen by trusted ingress. */
export function policyDomainForTrustedOrigin(origin: {
  entry: unknown
  lane: unknown
}): PolicyDomain | null {
  if (typeof origin.entry !== 'string' || typeof origin.lane !== 'string') return null
  if (!Object.hasOwn(DOMAIN_BY_ENTRY, origin.entry)) return null
  const entry = origin.entry as TrustedPolicyOrigin['entry']
  if (LANE_BY_ENTRY[entry] !== origin.lane) return null
  return DOMAIN_BY_ENTRY[entry]
}

export interface PolicyBehaviorResolverInput {
  rules: PolicyRule[]
}

export type PolicyBehaviorResolver = (input: PolicyBehaviorResolverInput) => PolicyRule[]
export type PolicyBehaviorResolvers = Readonly<Record<string, PolicyBehaviorResolver>>

export interface ResolvePolicyBehaviorInput {
  policyBehaviorVersion?: unknown
  rules: PolicyRule[]
  resolvers: PolicyBehaviorResolvers
}

/** Resolve only through the explicitly pinned behavior version; never infer it from storage metadata. */
export function resolvePolicyBehavior(input: ResolvePolicyBehaviorInput): PolicyRule[] {
  const version = input.policyBehaviorVersion
  if (typeof version !== 'string' || version.length === 0) {
    throw new Error('A valid policyBehaviorVersion is required')
  }
  if (!Object.hasOwn(input.resolvers, version)) {
    throw new Error(`Unknown policyBehaviorVersion: ${version}`)
  }
  const resolver = input.resolvers[version]
  if (typeof resolver !== 'function') {
    throw new Error(`No policy behavior resolver registered for version: ${version}`)
  }
  return resolver({ rules: input.rules })
}

export type ImPolicyScenario =
  | 'ordinary-read'
  | 'low-risk-create'
  | 'low-risk-edit'
  | 'ordinary-navigation'
  | 'public-search'
  | 'mcp-execution'
  | 'time-query'
  | 'certified-clean-script'
  | 'ordinary-browser-action'
  | 'low-risk-feishu-write'
  | 'overwrite-delete'
  | 'unknown-write-execute'
  | 'outbound'
  | 'hard-deny'
  | 'human-required'

export type ImPolicyAction = PolicyAction
export type ImPolicyPackage = 'strict' | 'standard' | 'loose' | 'custom'

/** Stable audit identifiers for the user-visible behavior changes when opting into the current IM standard. */
export const IM_STANDARD_BEHAVIOR_DIFF_IDS = [
  'mcp-public-read-auto',
  'low-risk-browser-and-feishu-auto',
  'sensitive-write-and-external-outbound-manual'
] as const

export interface ResolveImPolicyActionInput {
  domain: PolicyDomain
  pkg: ImPolicyPackage
  scenario: ImPolicyScenario
  customAction?: ImPolicyAction
}

type AdjustableScenario = Exclude<ImPolicyScenario, 'hard-deny' | 'human-required'>

const IM_ACTION_MATRIX: Record<ImPolicyPackage, Record<AdjustableScenario, ImPolicyAction>> = {
  strict: {
    'ordinary-read': 'allow', 'low-risk-create': 'ask', 'low-risk-edit': 'ask', 'ordinary-navigation': 'ask', 'public-search': 'ask', 'mcp-execution': 'ask', 'time-query': 'ask', 'certified-clean-script': 'ask', 'ordinary-browser-action': 'ask', 'low-risk-feishu-write': 'ask', 'overwrite-delete': 'ask',
    'unknown-write-execute': 'ask', outbound: 'ask'
  },
  standard: {
    'ordinary-read': 'allow', 'low-risk-create': 'auto-evaluator', 'low-risk-edit': 'auto-evaluator', 'ordinary-navigation': 'auto-evaluator', 'public-search': 'auto-evaluator', 'mcp-execution': 'auto-evaluator', 'time-query': 'auto-evaluator', 'certified-clean-script': 'auto-evaluator', 'ordinary-browser-action': 'auto-evaluator', 'low-risk-feishu-write': 'auto-evaluator', 'overwrite-delete': 'ask',
    'unknown-write-execute': 'auto-evaluator', outbound: 'ask'
  },
  loose: {
    'ordinary-read': 'allow', 'low-risk-create': 'allow', 'low-risk-edit': 'allow', 'ordinary-navigation': 'allow', 'public-search': 'allow', 'mcp-execution': 'ask', 'time-query': 'allow', 'certified-clean-script': 'ask', 'ordinary-browser-action': 'ask', 'low-risk-feishu-write': 'ask', 'overwrite-delete': 'ask',
    'unknown-write-execute': 'ask', outbound: 'ask'
  },
  custom: {
    'ordinary-read': 'allow', 'low-risk-create': 'ask', 'low-risk-edit': 'ask', 'ordinary-navigation': 'ask', 'public-search': 'ask', 'mcp-execution': 'ask', 'time-query': 'ask', 'certified-clean-script': 'ask', 'ordinary-browser-action': 'ask', 'low-risk-feishu-write': 'ask', 'overwrite-delete': 'ask',
    'unknown-write-execute': 'ask', outbound: 'ask'
  }
}

/** Resolve the shared IM action contract; hard deny and human-required floors cannot be relaxed. */
export function resolveImPolicyAction(input: ResolveImPolicyActionInput): ImPolicyAction {
  if (input.domain !== 'im') throw new Error(`Unsupported policy domain: ${input.domain}`)
  if (input.scenario === 'hard-deny') return 'deny'
  if (input.scenario === 'human-required') return 'ask'
  if (input.pkg === 'custom') return input.customAction ?? IM_ACTION_MATRIX.custom[input.scenario]
  return IM_ACTION_MATRIX[input.pkg][input.scenario]
}

const IM_SCENARIO_BY_RULE_ID: Readonly<Record<string, ImPolicyScenario>> = {
  'im-low-risk-create': 'low-risk-create',
  'im-low-risk-edit': 'low-risk-edit',
  'im-write-sensitive-path-confirm': 'human-required',
  'im-write-ask': 'unknown-write-execute',
  'script-review': 'certified-clean-script',
  'browser-act-ask-remote': 'ordinary-browser-action',
  'browser-navigate-ask-remote': 'ordinary-navigation',
  'im-mcp-public-read-review': 'public-search',
  'mcp-tool-ask': 'mcp-execution',
  'im-browser-act-review': 'ordinary-browser-action',
  'im-lark-low-write-review': 'low-risk-feishu-write',
  'im-lark-message-self-review': 'low-risk-feishu-write',
  'im-lark-message-direct-review': 'low-risk-feishu-write',
  'im-time-query-review': 'time-query'
}

/** Map a shared IM rule to the package's effective action; locked and custom rules remain explicit. */
export function imEffectiveActionFor(
  domain: PolicyDomain,
  pkg: ImPolicyPackage,
  rule: { id?: string; action: ImPolicyAction | 'confirm-every-time'; locked?: boolean },
  customAction?: ImPolicyAction
): ImPolicyAction {
  if (domain !== 'im') throw new Error(`Unsupported policy domain: ${domain}`)
  const scenario = rule.id ? IM_SCENARIO_BY_RULE_ID[rule.id] : undefined
  if (scenario === 'human-required') return 'confirm-every-time'
  if (rule.locked || rule.action === 'deny' || rule.action === 'confirm-every-time' || pkg === 'custom') {
    return pkg === 'custom' && customAction ? customAction : rule.action
  }
  if (!scenario) return rule.action
  return resolveImPolicyAction({ domain, pkg, scenario, customAction })
}

export interface ResolveImPolicyRulesForVersionInput {
  policyBehaviorVersion: unknown
  pkg: ImPolicyPackage
  rules: PolicyRule[]
}

/**
 * Resolve IM rules using only the explicitly pinned behavior version.
 * Legacy inputs are already frozen effective rules; v2 applies the current explicit candidate map.
 */
export function resolveImPolicyRulesForVersion(input: ResolveImPolicyRulesForVersionInput): PolicyRule[] {
  return resolvePolicyBehavior({
    policyBehaviorVersion: input.policyBehaviorVersion,
    rules: input.rules,
    resolvers: {
      'im-v1.6': ({ rules }) => structuredClone(rules),
      'im-standard-v2': ({ rules }) => rules.map((rule) => ({
        ...rule,
        action: imEffectiveActionFor('im', input.pkg, rule)
      })),
      // Candidate resolver is available to isolated tests only. Production snapshot loaders
      // intentionally keep v3 out of their supported-version allowlists until release gates pass.
      'im-standard-v3': ({ rules }) => {
        if (input.pkg !== 'standard') return rules.map((rule) => ({ ...rule, action: imEffectiveActionFor('im', input.pkg, rule) }))
        const unverifiedTargetDenies: PolicyRule[] = (['missing', 'symlink', 'special', 'unknown'] as const).map((targetKind) => ({
          id: `remote-outside-read-${targetKind}-deny`, when: 'invocation',
          match: { lane: ['wechat', 'feishu'], toolName: ['read_file', 'grep', 'list_directory'], actionClass: 'read',
            signals: ['path-target:outside-workdir', `read-target-kind:${targetKind}`] },
          action: 'deny', locked: true, denyClass: 'forbidden', reason: 'Unverified external read targets remain denied'
        }))
        const resolved = rules.map((rule) => {
          const action = imEffectiveActionFor('im', input.pkg, rule)
          if (rule.id === 'remote-shell-disabled') return { ...rule, action, match: { ...rule.match!, excludeSignals: ['im-shell-review-candidate:git-status', 'im-shell-review-candidate:git-log'] } }
          if (rule.id === 'remote-outside-read-deny') return { ...rule, action, match: { ...rule.match!, signals: ['path-target:outside-workdir', 'read-target-scope:subtree'] } }
          if (rule.id === 'remote-outside-write-deny') return { ...rule, action, match: { ...rule.match!, signals: ['write-target-scope:outside-workdir', 'write-target-unsupported'] } }
          if (rule.id === 'remote-wechat-media-outside-deny') return { ...rule, action,
            match: { ...rule.match!, toolName: 'wechat_send', signals: ['wechat-media-target:outside-workdir', 'policy-tier:standard'] } }
          if (rule.id === 'outbound-mode-standard-review') return { ...rule,
            match: { ...rule.match!, excludeSignals: [...(rule.match?.excludeSignals ?? []), 'wechat-media-review-materials:complete'] } }
          return { ...rule, action }
        })
        resolved.push(
          ...IM_STANDARD_V3_LOCKED_RULES,
          { id: 'im-outside-read-review', when: 'invocation', match: { lane: ['wechat', 'feishu'], toolName: ['read_file', 'grep'], actionClass: 'read', signals: ['path-target:outside-workdir', 'read-target-scope:single-target', 'read-target-kind:file'] }, action: 'ask', answerer: 'agent', reason: 'IM directory-external single-file read review' },
          { id: 'im-outside-list-review', when: 'invocation', match: { lane: ['wechat', 'feishu'], toolName: 'list_directory', actionClass: 'read', signals: ['path-target:outside-workdir', 'read-target-scope:direct-entries', 'read-target-kind:directory'] }, action: 'ask', answerer: 'agent', reason: 'IM directory-external direct listing review' },
          { id: 'im-outside-write-new-review', when: 'invocation', match: { lane: ['wechat', 'feishu'], toolName: 'write_file', actionClass: 'write', signals: ['write-target-scope:outside-workdir', 'write-target-new', 'approval-review-materials:complete'], excludeSignals: ['write-target-unsupported', 'path-target:sensitive-file'] }, action: 'ask', answerer: 'agent', reason: 'IM directory-external new file review' },
          { id: 'im-outside-write-edit-review', when: 'invocation', match: { lane: ['wechat', 'feishu'], toolName: 'edit_file', actionClass: 'write', signals: ['write-target-scope:outside-workdir', 'write-target-existing', 'approval-review-materials:complete'], excludeSignals: ['write-target-unsupported', 'path-target:sensitive-file'] }, action: 'ask', answerer: 'agent', reason: 'IM directory-external file edit review' },
          { id: 'im-shell-review', when: 'invocation', match: { lane: ['wechat', 'feishu'], toolName: 'run_shell', actionClass: 'execute', signals: ['im-shell-review-candidate', 'approval-review-materials:complete'] }, action: 'ask', answerer: 'agent', reason: 'IM bounded Git query review' },
          { id: 'im-wechat-media-outside-review', when: 'invocation', match: { lane: ['wechat'], toolName: 'wechat_reply', actionClass: 'outbound', signals: ['wechat-media-target:outside-workdir', 'wechat-media-target-kind:file', 'wechat-media-content-assessment:complete', 'wechat-media-review-binding:complete', 'policy-tier:standard', 'approval-review-materials:complete'], excludeSignals: ['policy-tier:strict', 'policy-tier:loose', 'policy-tier:custom'] }, action: 'ask', answerer: 'agent', reason: 'IM directory-external WeChat attachment review' },
          { id: 'remote-wechat-media-outside-reply-deny', when: 'invocation', match: { lane: ['wechat'], toolName: 'wechat_reply', signals: ['wechat-media-target:outside-workdir', 'policy-tier:standard'], excludeSignals: ['wechat-media-review-materials:complete'] }, action: 'deny', locked: true, denyClass: 'forbidden', reason: 'Incomplete external attachment reviews remain denied' },
          { id: 'remote-wechat-media-outside-nonstandard-deny', when: 'invocation', match: { lane: ['wechat'], toolName: ['wechat_send', 'wechat_reply'], signals: ['wechat-media-target:outside-workdir'], excludeSignals: ['policy-tier:standard'] }, action: 'deny', locked: true, denyClass: 'forbidden', reason: 'Only complete standard attachment candidates can be reviewed' },
          ...unverifiedTargetDenies
        )
        return resolved
      }
    }
  })
}
