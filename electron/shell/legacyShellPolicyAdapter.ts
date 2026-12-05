import type { CacheKey } from '../../src/shared/confirmation/types'
import type { ShellConfig, ShellRule, TrustedShellCommand } from '../../src/shared/domainTypes'
import { matchesTrustedCommand, parseSimpleShellCommand } from './shellCommandTrust'

export interface LegacyShellPolicyInput {
  readonly permissionDecision: 'allow' | 'deny' | 'ask'
  readonly matchedRuleId?: string
  readonly trustedCacheKeys: readonly CacheKey[]
}

function matchGlob(pattern: string, command: string): boolean {
  const p = pattern.trim()
  if (p.endsWith('*')) return command.startsWith(p.slice(0, -1))
  if (p.startsWith('*') && p.endsWith('*')) return command.includes(p.slice(1, -1))
  if (p.includes('*')) {
    let idx = 0
    for (const part of p.split('*')) {
      if (!part) continue
      const found = command.indexOf(part, idx)
      if (found < 0) return false
      idx = found + part.length
    }
    return true
  }
  return command === p || command.startsWith(p + ' ')
}

function matchLegacyUserRule(command: string, segments: readonly string[], rules?: readonly ShellRule[]): { decision: 'allow' | 'deny' | 'ask'; matchedRuleId?: string } {
  const cmd = command.trim()
  const score = (d: string) => (d === 'deny' ? 0 : d === 'ask' ? 1 : 2)
  const ordered = [...(rules ?? [])].sort((a, b) => score(a.decision) - score(b.decision))
  for (const rule of ordered) {
    const pat = rule.pattern.includes(':') ? rule.pattern.split(':').slice(1).join(':') : rule.pattern
    const targets = segments.length ? [...segments, cmd] : [cmd]
    if (targets.some((t) => (pat.includes('|') || pat.includes('*') ? matchGlob(pat, t.trim()) : t.trim() === pat || t.trim().startsWith(pat + ' ')) || matchGlob(rule.pattern, t.trim()))) {
      return { decision: rule.decision, matchedRuleId: rule.id }
    }
  }
  return { decision: 'ask' }
}

/**
 * Legacy ShellRule/trustedCommands 的唯一迁移适配器。
 * 只生成 decide() 可消费的输入，不返回 skipConfirm、verdict 或最终授权结论。
 */
export function adaptLegacyShellPolicy(args: {
  command: string
  segments: readonly string[]
  rules?: readonly ShellRule[]
  trustedCommands?: readonly TrustedShellCommand[]
  profileNamespace?: string
}): LegacyShellPolicyInput {
  const permission = matchLegacyUserRule(args.command, args.segments, args.rules)
  const trustedCacheKeys: CacheKey[] = []
  if (args.trustedCommands?.length && matchesTrustedCommand(args.command, [...args.trustedCommands])) {
    const parsed = parseSimpleShellCommand(args.command)
    if (parsed.persistable && !parsed.hasMetasyntax) {
      const signature = args.profileNamespace ? `${args.profileNamespace}:${parsed.normalized}` : parsed.normalized
      trustedCacheKeys.push({ kind: 'shell-command', verb: signature, level: 'exact' })
    }
  }
  return {
    permissionDecision: permission.decision,
    ...(permission.matchedRuleId ? { matchedRuleId: permission.matchedRuleId } : {}),
    trustedCacheKeys
  }
}

/** Compile only the legacy user rules; deny remains policy input and never becomes skip-confirm. */
export function adaptLegacyShellConfig(
  command: string,
  segments: readonly string[],
  config?: ShellConfig | null,
  profileNamespace?: string
): LegacyShellPolicyInput {
  return adaptLegacyShellPolicy({
    command,
    segments,
    rules: config?.rules,
    trustedCommands: config?.trustedCommands,
    ...(profileNamespace ? { profileNamespace } : {})
  })
}
