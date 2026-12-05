import { logShellAgentEvent } from './shellAgentLogger'
import {
  classifyShellCommand,
  parseSimpleShellCommand,
  type ShellQuickClassification
} from './shellQuickClassifier'
import {
  canShowShellTrustOption,
  matchesTrustedCommand
} from './shellCommandTrust'
import type { ShellAnalysisResult } from './shellTypes'
import type { ShellConfig, ShellSecurityHints } from '../../src/shared/domainTypes'
import { adaptLegacyShellConfig, type LegacyShellPolicyInput } from './legacyShellPolicyAdapter'
import { profileForPlatform } from './shellProfiles'

export type RunShellPrecheckResult =
  | {
      ok: false
      error: string
      auditReason: string
      validatorId?: string
      denyType?: 'strong' | 'weak'
    }
  | { ok: true; analysis: ShellAnalysisResult; legacyAutoAllowEligible: boolean; legacyPolicy: LegacyShellPolicyInput; hints: ShellSecurityHints }

function classificationToAnalysis(command: string, cls: ShellQuickClassification): ShellAnalysisResult {
  const verdict = cls.disposition === 'hard-blocked' ? 'deny' : cls.disposition === 'read-only' ? 'allow' : 'ask'
  return {
    verdict,
    ...(cls.validatorId ? { validatorId: cls.validatorId } : {}),
    ...(cls.denyType ? { denyType: cls.denyType } : {}),
    ...(cls.denyReason ? { denyReason: cls.denyReason } : {}),
    segments: cls.argv.length ? [command.trim()] : [],
    pathVerdict: {
      decision: verdict,
      violations: [],
      warnings: [],
      outsideWorkDirRisk: cls.outsideWorkDirRisk,
      requiresRiskAck: cls.hasMetasyntax
    },
    shellSecurityHints: {
      requiresRiskAck: cls.hasMetasyntax || cls.outsideWorkDirRisk,
      outsideWorkDirRisk: cls.outsideWorkDirRisk,
      warnings: [],
      ...(cls.validatorId ? { validatorId: cls.validatorId } : {}),
      ...(cls.denyType ? { denyType: cls.denyType } : {})
    }
  }
}

export async function precheckRunShellTool(args: {
  command: string
  workDir: string
  userDataDir: string
  shellConfig?: ShellConfig | null
  /** P2 端口化：trusted-command 记账写经端口注入（真相类，不允许静默停写）。 */
  shellPrecheck?: { touchTrustedCommand: (command: string) => void } | null
  analysis?: ShellAnalysisResult
  classification?: ShellQuickClassification
}): Promise<RunShellPrecheckResult> {
  const classification = args.classification ?? classifyShellCommand(args.command, process.platform)
  const analysis = args.analysis ?? classificationToAnalysis(args.command, classification)

  if (analysis.verdict === 'unsupported' && analysis.unsupportedReason === 'too-many-segments') {
    return {
      ok: false,
      error: analysis.denyReason ?? '命令段数过多，无法进行安全分析，已拒绝执行',
      auditReason: analysis.denyReason ?? 'too_many_segments',
      denyType: 'strong'
    }
  }
  if (analysis.verdict === 'deny') {
    return {
      ok: false,
      error: analysis.denyReason ?? '命令未通过安全检查，已拒绝执行',
      auditReason: analysis.denyReason ?? 'security_deny',
      validatorId: analysis.validatorId,
      denyType: analysis.denyType ?? 'strong'
    }
  }

  const profile = profileForPlatform(process.platform)
  const legacyPolicy = adaptLegacyShellConfig(args.command, analysis.segments, args.shellConfig, `${profile.id}:${profile.dialect}`)
  if (legacyPolicy.permissionDecision === 'deny') {
    return {
      ok: false,
      error: '命令命中已配置的拒绝规则，已拒绝执行',
      auditReason: 'legacy_rule_deny',
      validatorId: legacyPolicy.matchedRuleId,
      denyType: 'strong'
    }
  }
  const parsedCommand = parseSimpleShellCommand(args.command)
  const legacyAutoAllowEligible = parsedCommand.persistable && !parsedCommand.hasMetasyntax &&
    !analysis.shellSecurityHints.requiresRiskAck &&
    (legacyPolicy.permissionDecision === 'allow' || legacyPolicy.trustedCacheKeys.length > 0)
  if (legacyAutoAllowEligible && matchesTrustedCommand(args.command, args.shellConfig?.trustedCommands)) {
    args.shellPrecheck?.touchTrustedCommand(args.command)
  }
  const hints: ShellSecurityHints = {
    requiresRiskAck: analysis.shellSecurityHints.requiresRiskAck,
    outsideWorkDirRisk: analysis.shellSecurityHints.outsideWorkDirRisk,
    warnings: analysis.shellSecurityHints.warnings,
    scannedPaths: analysis.shellSecurityHints.scannedPaths,
    violationCodes: analysis.shellSecurityHints.violationCodes,
    validatorId: analysis.shellSecurityHints.validatorId,
    denyType: analysis.shellSecurityHints.denyType,
    securityWarning: analysis.shellSecurityHints.securityWarning,
    canTrust: canShowShellTrustOption(analysis, args.command)
  }

  return {
    ok: true,
    analysis,
    legacyAutoAllowEligible,
    legacyPolicy,
    hints
  }
}

export function logShellSecurityDeny(args: {
  requestId: string
  sessionId: string
  command: string
  reason: string
  validatorId?: string
  denyType?: 'strong' | 'weak'
  violationCodes?: string[]
}): void {
  logShellAgentEvent('info', 'shell.security.deny', {
    requestId: args.requestId,
    sessionId: args.sessionId,
    command: args.command,
    reason: args.reason,
    validatorId: args.validatorId,
    denyType: args.denyType ?? 'strong',
    userAction: 'blocked',
    violationCodes: args.violationCodes
  })
}

export function logShellPathConfirm(args: {
  requestId: string
  sessionId: string
  command: string
  outcome: 'confirm' | 'reject'
  hints: ShellSecurityHints
}): void {
  const event = args.outcome === 'confirm' ? 'shell.path.confirm' : 'shell.path.reject'
  logShellAgentEvent('info', event, {
    requestId: args.requestId,
    sessionId: args.sessionId,
    command: args.command,
    warnings: args.hints.warnings,
    violationCodes: args.hints.violationCodes,
    validatorId: args.hints.validatorId,
    denyType: args.hints.denyType,
    userAction: args.outcome === 'confirm' ? 'confirmed' : 'cancelled'
  })
}

export function logShellWeakDenyOutcome(args: {
  requestId: string
  sessionId: string
  command: string
  outcome: 'confirm' | 'reject'
  hints: ShellSecurityHints
}): void {
  logShellAgentEvent('info', 'shell.security.deny', {
    requestId: args.requestId,
    sessionId: args.sessionId,
    command: args.command,
    validatorId: args.hints.validatorId,
    reason: args.hints.securityWarning,
    denyType: args.hints.denyType ?? 'weak',
    userAction: args.outcome === 'confirm' ? 'confirmed' : 'cancelled',
    violationCodes: args.hints.violationCodes
  })
}
