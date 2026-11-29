import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { ReviewScopeCache } from './reviewScopeCache'
import { ReviewScopeGrantStore } from './reviewScopeGrantStore'
import { captureFileIdentity, safeAtomicWrite } from '../safeAtomicWrite'
import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import { canCreateSymlinks } from '../../src/test/symlinkCapability'
import { loadEffectivePolicyRules, readPolicyPackages, resolveEffectivePolicyRulesWithOrigin } from './policyRulesRuntime'
import { SqliteDecisionCache } from './sqliteDecisionCache'
import { getDbConnection, openSqliteDatabase, type AppDatabase } from '../database'
import { commitImPolicySnapshot, readImPolicySnapshot } from './imPolicyStore'
import { touchTrustedCommand } from '../shell/shellCommandTrust'
import { DEFAULT_POLICY_RULES } from '../../src/shared/policy/defaultRules'
import { effectiveActionFor, resolveImPolicyRulesForVersion } from '../../src/shared/policy/policyPackages'
import { buildToolCallGateArgs, evaluateToolCallGate, type ToolCallGateArgs } from './toolCallGate'
import { SecurityAuditLog } from './securityAuditLog'
import { AgentChannel } from './agentChannel'
import { renderCluePackForTest } from './approvalAgent'
import { hashMcpToolDescription, hashMcpToolSchema } from '../mcp/mcpToolRegistry'
import { canonicalKeyJson } from './sqliteDecisionCache'
import { PolicyRuleStore } from './policyRuleStore'
import { writePolicyPackages } from './policyRulesRuntime'
import { createRemoteTaskBudgetState } from '../remote/remoteTaskBudget'
import { resetRunningRemoteAgentRegistryForTests } from '../remote/remoteAgentRegistry'
import type { RemoteContext } from '../tools/types'
import { DEFAULT_SHELL_CONFIG, DEFAULT_TOOLS_CONFIG, DEFAULT_WIKI_CONFIG, type ToolsConfig } from '../../src/shared/domainTypes'
import type { SecurityAuditEvent } from '../../src/shared/confirmation/types'
import type { AutomationTaskAccessPermissions } from '../../src/shared/automationTaskTypes'
import { ReadConfirmationRegistry } from './readConfirmationRegistry'
import { finalizeReadConfirmation } from './readConfirmationFlow'
import * as readPathFacts from './extractors/readPathFacts'
import * as shellAnalyzer from '../shell/analyzeShellCommand'
import { scriptParserService } from '../shell/scriptParserService'
import { readFeishuAttachmentExecutor } from '../tools/readFeishuAttachmentExecutor'
import type { ToolExecutionContext } from '../tools/types'
import { classifyWorkDirProfileTarget } from '../workDirBinding'
import { recordUserAnswerFromDecision } from './decisionCacheWriter'
import { createAgentSdkSafetyPolicy, markAgentSdkSafetyDecisionConfirmed } from './agentSdkSafetyPolicy'
import { ModelProviderRegistry, type StreamChunk } from '../../packages/agent-sdk/src/model'
import { CapabilityRegistry } from '../../packages/agent-sdk/src/capability'
import { InMemorySafetyPermitStore } from '../../packages/agent-sdk/src/safetyPermit'
import { SafetyGate } from '../../packages/agent-sdk/src/safetyGate'
import { runAgentTurn } from '../../packages/agent-sdk/src/turn'
import { InMemoryExecutionAdmissionCoordinator } from '../../packages/agent-sdk/src/executionAdmission'
import { createPermitBoundToolExecutionPort } from '../../packages/agent-sdk/src/toolExecutionPort'

const shells: AppDatabase[] = []
const tempDirectories = new Set<string>()
let defaultWorkDir = ''
beforeAll(async () => {
  defaultWorkDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'tool-call-gate-default-')))
})
afterAll(async () => {
  if (defaultWorkDir) await fs.rm(defaultWorkDir, { recursive: true, force: true })
})

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirectories.add(directory)
  return directory
}

function systemFilePath(): string {
  if (process.platform !== 'win32') return '/etc/hosts'
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  return path.join(programFiles, 'Git', 'cmd', 'git.exe')
}

function systemMissingPath(name: string): string {
  if (process.platform !== 'win32') return path.join('/etc', name)
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files'
  return path.join(programFiles, name)
}

function systemFileCommand(): string {
  if (process.platform === 'win32') return `Get-Content -LiteralPath '${systemFilePath()}'`
  return `cat ${systemFilePath()}`
}

function readFileCommand(filePath: string): string {
  if (process.platform === 'win32') return `Get-Content -LiteralPath ${filePath}`
  return `cat ${filePath}`
}

function outsideReadCommand(filePath: string): string {
  return process.platform === 'win32' ? `type ${filePath}` : `cat ${filePath}`
}

describe('buildToolCallGateArgs', () => {
  it('binds phase and call identity while isolating canonical input from gate mutation', () => {
    const input = { path: 'note.txt' }
    const args = buildToolCallGateArgs({ sessionId: 'session', workDir: '/workspace', userDataDir: '/data', toolsConfig: {}, effectiveRules: [], decisionCache: {}, shellPrecheck: { touchTrustedCommand() {} } } as never, {
      toolName: 'write_file', toolInput: input, requestId: 'request', toolUseId: 'call', phase: 'recheck'
    })

    expect(args).toMatchObject({ toolName: 'write_file', toolInput: { path: 'note.txt' }, requestId: 'request', toolUseId: 'call', phase: 'recheck' })
    expect(args.toolInput).not.toBe(input)
    args.toolInput.path = 'mutated'
    expect(input.path).toBe('note.txt')
    expect(() => buildToolCallGateArgs({} as never, { toolName: '', toolInput: {}, requestId: 'request', toolUseId: 'call' })).toThrow('TOOL_GATE_CALL_IDENTITY_REQUIRED')
  })

  it('uses trusted task roots as a union for builtin reads and writes', async () => {
    const rootA = await fs.realpath(await makeTempDir('gate-task-root-a-'))
    const rootB = await fs.realpath(await makeTempDir('gate-task-root-b-'))
    try {
      await fs.writeFile(path.join(rootB, 'note.txt'), 'ok')
      const read = await evaluateToolCallGate(base({ toolName: 'read_file', toolInput: { path: path.join(rootB, 'note.txt') }, workDir: rootA, taskWorkDirs: [rootA, rootB] }))
      expect(read.facts.signals).toContainEqual({ kind: 'path-target', path: path.join(rootB, 'note.txt'), zone: 'workdir-normal' })
      const write = await evaluateToolCallGate(base({ toolName: 'write_file', toolInput: { path: path.join(rootB, 'new.txt'), content: 'ok' }, workDir: rootA, taskWorkDirs: [rootA, rootB] }))
      expect(write.facts.signals).toContainEqual({ kind: 'write-target-scope', scope: 'inside-workdir' })
    } finally {
      await fs.rm(rootA, { recursive: true, force: true })
      await fs.rm(rootB, { recursive: true, force: true })
    }
  })
})

describe('review scope cache gate integration', () => {
  it('only offers recursive directory grep reuse for a verified ordinary work-directory root', async () => {
    const root = await fs.realpath(await makeTempDir('grep-review-root-'))
    vi.stubEnv('HOME', root)
    try {
      await fs.mkdir(path.join(root, 'child'))
      await fs.writeFile(path.join(root, 'child', 'note.txt'), 'needle')
      const common = { lane: 'wechat' as const, workDir: root, userDataDir: '/data', sessionId: 'grep-review-session',
        remoteContext: { source: 'wechat', messageId: 'm1', userId: 'owner', authOwner: 'owner', authorizationGeneration: 1 } as unknown as RemoteContext,
        policyBinding: { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v2', revision: 2, epoch: 4 },
        reviewScopeEvidenceComplete: true, reviewScopeCache: new ReviewScopeCache() }
      const disabled = await evaluateToolCallGate(base({ ...common, effectiveRules: DEFAULT_POLICY_RULES, toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
      expect(disabled.reviewScopeCandidateScope).toBeUndefined()
      const rules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'grep-workdir-recursive-reusable'
        ? { ...rule, action: 'ask' as const, userOverride: true as const } : rule)
      for (const action of ['deny', 'ask'] as const) {
        const overriddenRules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'grep-workdir-recursive-reusable'
          ? { ...rule, action, userOverride: true as const } : rule)
        const overridden = await evaluateToolCallGate(base({ ...common, effectiveRules: overriddenRules,
          reviewScopeEvidenceComplete: action === 'deny', toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
        expect(overridden.reviewScopeCandidate).toBeUndefined()
        expect(overridden.decision.type).toBe(action === 'deny' ? 'deny' : 'require-confirm')
      }
      const approvedParent = await evaluateToolCallGate(base({ ...common, effectiveRules: rules, toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
      expect(approvedParent.decision).toMatchObject({ type: 'require-confirm', ruleId: 'grep-workdir-recursive-reusable', answerer: 'user' })
      expect(approvedParent.reviewScopeCandidateScope).toBeDefined()
      const askCache = new ReviewScopeCache()
      const askCommon = { ...common, effectiveRules: rules, reviewScopeCache: askCache }
      const parent = await evaluateToolCallGate(base({ ...askCommon, toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
      const equivalentDefaults = await evaluateToolCallGate(base({ ...askCommon, toolName: 'grep', toolInput: {
        path: '.', pattern: 'needle', output_mode: 'files_with_matches', context: 0, multiline: false,
        show_line_number: false, recursive: true
      } }))
      expect(equivalentDefaults.reviewScopeCandidateDigest).toBe(parent.reviewScopeCandidateDigest)
      const differentOutputLimit = await evaluateToolCallGate(base({ ...askCommon, toolName: 'grep', toolInput: { path: '.', pattern: 'needle', head_limit: 20 } }))
      expect(differentOutputLimit.reviewScopeCandidateDigest).not.toBe(parent.reviewScopeCandidateDigest)
      const parentScope = parent.reviewScopeCandidateScope!
      expect(askCache.grant({ scope: parentScope, source: 'user', scopeCandidateDigest: parent.reviewScopeCandidateDigest! })).toBe(true)
      const recursive = await evaluateToolCallGate(base({ ...askCommon, toolName: 'grep', toolInput: { path: 'child', pattern: 'needle', recursive: true } }))
      expect(recursive.reviewScopeCandidate).toMatchObject({ toolName: 'grep', operation: 'search', objects: [{ role: 'root', target: path.join(root, 'child') }] })
      expect(askCache.lookup(recursive.reviewScopeCandidateScope!)).toMatchObject({
        source: 'user', inheritedParentScope: { root, ignoreDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }
      })
      expect(recursive.decision).toMatchObject({ type: 'auto-allow', cause: 'review-cache-scope-grant-v1' })
      expect(recursive.readExecutionPermit?.targets[0]?.grepParentScope).toMatchObject({ normalizedPath: root, ignoreDigest: expect.stringMatching(/^[a-f0-9]{64}$/) })
      const file = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: 'child/note.txt', pattern: 'needle', recursive: true } }))
      expect(file.reviewScopeCandidate).toBeUndefined()
      await fs.writeFile(path.join(root, 'child', '.gitignore'), 'private/\n')
      const changedIgnoreContext = await evaluateToolCallGate(base({ ...askCommon, toolName: 'grep', toolInput: { path: 'child', pattern: 'needle', recursive: true } }))
      expect(changedIgnoreContext.decision.type).toBe('require-confirm')
      expect(changedIgnoreContext.readExecutionPermit?.targets[0]?.grepParentScope).toBeUndefined()
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it.each(['desktop', 'feishu', 'wechat'] as const)('G-01 creates a user-only candidate through the normal %s gate', async (lane) => {
    const root = await fs.realpath(await makeTempDir(`grep-review-${lane}-`))
    try {
      await fs.mkdir(path.join(root, 'child'))
      const remoteContext = lane === 'desktop' ? undefined : {
        source: lane, messageId: 'message-1', authOwner: 'authenticated-owner', authorizationGeneration: 1
      } as unknown as RemoteContext
      const policyBinding = { domain: lane === 'desktop' ? 'desktop' as const : 'im' as const,
        policyBehaviorVersion: lane === 'desktop' ? 'desktop-policy-v1' : 'im-standard-v2', revision: 3, epoch: 8 }
      const rules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'grep-workdir-recursive-reusable'
        ? { ...rule, action: 'ask' as const, userOverride: true as const } : rule)
      const result = await evaluateToolCallGate(base({ lane, workDir: root, userDataDir: '/data', sessionId: `grep-${lane}`,
        ...(remoteContext ? { remoteContext } : {}), policyBinding, lanePackage: 'custom', effectiveRules: rules, toolName: 'grep',
        toolInput: { path: '.', pattern: 'needle' }, reviewScopeEvidenceComplete: true, reviewScopeCache: new ReviewScopeCache() }))
      expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'grep-workdir-recursive-reusable', answerer: 'user' })
      expect(result.reviewScopeCandidateScope).toMatchObject({ lane, subjectId: lane === 'desktop' ? '/data' : 'authenticated-owner' })
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('R4: expired Agent grant cannot stay alive through a longer user grant in the old cache', async () => {
    const db = openDb()
    const conn = getDbConnection(db)
    conn.prepare("INSERT INTO policy_authorization_epochs(domain,epoch) VALUES('desktop',7) ON CONFLICT(domain) DO UPDATE SET epoch=7").run()
    const root = await fs.realpath(await makeTempDir('same-file-r4-source-'))
    await fs.writeFile(path.join(root, 'notes.txt'), 'before')
    let now = Date.now() + 1_000
    const store = new ReviewScopeGrantStore(conn, { now: () => now })
    const cache = new ReviewScopeCache({ grantStore: store })
    const args = base({ lane: 'desktop', sessionId: 'r4-session', requestId: 'r4', toolUseId: 'r4-user', toolName: 'write_file',
      toolInput: { path: 'notes.txt', content: 'after' }, workDir: root, userDataDir: '/profile',
      policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 1, epoch: 7 },
      reviewScopeEvidenceComplete: true, reviewScopeCache: cache, toolsConfig: DEFAULT_TOOLS_CONFIG,
      effectiveRules: DEFAULT_POLICY_RULES, lanePackage: 'standard' })
    expect(store.setDefaultLifetime('7d')).toBe(true)
    const first = await evaluateToolCallGate(args)
    expect(first.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    expect(cache.grantDigest({ lane: 'desktop', sessionId: 'r4-session', source: 'user', scope: first.reviewScopeCandidateScope!,
      scopeCandidateDigest: first.reviewScopeCandidateDigest!, lifetime: '7d' })).toBe(true)
    expect(store.setDefaultLifetime('24h')).toBe(true)
    const second = await evaluateToolCallGate({ ...args, toolUseId: 'r4-agent' })
    expect(second.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    expect(cache.grantDigest({ lane: 'desktop', sessionId: 'r4-session', source: 'agent', scope: second.reviewScopeCandidateScope!,
      scopeCandidateDigest: second.reviewScopeCandidateDigest!, lifetime: '24h' })).toBe(true)
    expect((await evaluateToolCallGate({ ...args, toolUseId: 'r4-before' })).decision.type).toBe('auto-allow')
    now += 86_400_000
    const fresh = await evaluateToolCallGate({ ...args, toolUseId: 'r4-fresh', reviewScopeCache: new ReviewScopeCache({ grantStore: store }) })
    expect(fresh.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    const oldCache = await evaluateToolCallGate({ ...args, toolUseId: 'r4-after' })
    expect(oldCache.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
  })

  it('R5: a valid Agent grant from session B supersedes session A user cache without losing expiry', async () => {
    const db = openDb()
    const conn = getDbConnection(db)
    conn.prepare("INSERT INTO policy_authorization_epochs(domain,epoch) VALUES('desktop',7) ON CONFLICT(domain) DO UPDATE SET epoch=7").run()
    const root = await fs.realpath(await makeTempDir('same-file-r5-cross-session-'))
    await fs.writeFile(path.join(root, 'notes.txt'), 'before')
    let now = Date.now() + 1_000
    const store = new ReviewScopeGrantStore(conn, { now: () => now })
    const cache = new ReviewScopeCache({ grantStore: store })
    const args = base({ lane: 'desktop', sessionId: 'r5-session-a', requestId: 'r5', toolUseId: 'r5-user', toolName: 'write_file',
      toolInput: { path: 'notes.txt', content: 'after' }, workDir: root, userDataDir: '/profile',
      policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 1, epoch: 7 },
      reviewScopeEvidenceComplete: true, reviewScopeCache: cache, toolsConfig: DEFAULT_TOOLS_CONFIG,
      effectiveRules: DEFAULT_POLICY_RULES, lanePackage: 'standard' })
    expect(store.setDefaultLifetime('session')).toBe(true)
    const first = await evaluateToolCallGate(args)
    expect(first.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    expect(cache.grantDigest({ lane: 'desktop', sessionId: 'r5-session-a', source: 'user', scope: first.reviewScopeCandidateScope!,
      scopeCandidateDigest: first.reviewScopeCandidateDigest!, lifetime: 'session' })).toBe(true)
    expect(store.setDefaultLifetime('24h')).toBe(true)
    const second = await evaluateToolCallGate({ ...args, sessionId: 'r5-session-b', toolUseId: 'r5-agent' })
    expect(second.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    expect(cache.grantDigest({ lane: 'desktop', sessionId: 'r5-session-b', source: 'agent', scope: second.reviewScopeCandidateScope!,
      scopeCandidateDigest: second.reviewScopeCandidateDigest!, lifetime: '24h' })).toBe(true)
    const fresh = await evaluateToolCallGate({ ...args, toolUseId: 'r5-fresh', reviewScopeCache: new ReviewScopeCache({ grantStore: store }) })
    expect(fresh.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
    const original = await evaluateToolCallGate({ ...args, toolUseId: 'r5-original-cache' })
    expect(original.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
    now += 86_400_000
    const freshExpired = await evaluateToolCallGate({ ...args, toolUseId: 'r5-fresh-expired', reviewScopeCache: new ReviewScopeCache({ grantStore: store }) })
    expect(freshExpired.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    const originalExpired = await evaluateToolCallGate({ ...args, toolUseId: 'r5-original-expired' })
    expect(originalExpired.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
  })

  it('reuses a same-path ordinary directory grant after the directory is recreated', async () => {
    const root = await fs.realpath(await makeTempDir('grep-review-recreated-root-'))
    const rules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'grep-workdir-recursive-reusable'
      ? { ...rule, action: 'ask' as const, userOverride: true as const } : rule)
    const cache = new ReviewScopeCache()
    const common = { lane: 'desktop' as const, workDir: root, userDataDir: '/profile', sessionId: 'grep-recreated-session',
      policyBinding: { domain: 'desktop' as const, policyBehaviorVersion: 'desktop-v1', revision: 4, epoch: 7 },
      lanePackage: 'custom', effectiveRules: rules, reviewScopeEvidenceComplete: true, reviewScopeCache: cache }
    try {
      await fs.writeFile(path.join(root, 'note.txt'), 'needle')
      const first = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
      expect(cache.grant({ scope: first.reviewScopeCandidateScope!, source: 'user', scopeCandidateDigest: first.reviewScopeCandidateDigest! })).toBe(true)
      await fs.rm(root, { recursive: true, force: true })
      await fs.mkdir(root, { recursive: true })
      await fs.writeFile(path.join(root, 'fresh.txt'), 'needle')

      const recreated = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: '.', pattern: 'needle' } }))
      expect(recreated.decision).toMatchObject({ type: 'auto-allow', cause: 'review-cache-scope-grant-v1' })
      expect(recreated.readExecutionPermit?.targets[0]?.identity?.ino).not.toBe(first.readExecutionPermit?.targets[0]?.identity?.ino)
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('G-01 does not create an IM candidate without an authenticated owner', async () => {
    const root = await fs.realpath(await makeTempDir('grep-review-no-owner-'))
    try {
      const rules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'grep-workdir-recursive-reusable'
        ? { ...rule, action: 'ask' as const, userOverride: true as const } : rule)
      const result = await evaluateToolCallGate(base({ lane: 'feishu', workDir: root, userDataDir: '/data', sessionId: 'grep-no-owner',
        remoteContext: { source: 'feishu', messageId: 'message-1' } as unknown as RemoteContext,
        policyBinding: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 3, epoch: 8 }, effectiveRules: rules,
        toolName: 'grep', toolInput: { path: '.', pattern: 'needle' }, reviewScopeEvidenceComplete: true, reviewScopeCache: new ReviewScopeCache() }))
      expect(result.reviewScopeCandidateScope).toBeUndefined()
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('creates and consumes the remote work-directory disclosure grant only for an authenticated owner and identical disclosure', async () => {
    const cache = new ReviewScopeCache()
    const rule = { id: 'work-dir-list-review', when: 'invocation' as const,
      match: { lane: ['feishu', 'wechat'] as const, toolName: 'list_work_dirs' }, action: 'ask' as const,
      answerer: 'user' as const, reviewCacheSources: ['user'] as const, reason: 'review directory disclosure' }
    const args = base({ lane: 'feishu', toolName: 'list_work_dirs', toolInput: {}, sessionId: 'remote-list-session',
      remoteContext: { source: 'feishu', messageId: 'm1', chatId: 'chat', authOwner: 'owner-a' } as unknown as RemoteContext,
      policyBinding: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 2, epoch: 4 },
      effectiveRules: [...DEFAULT_POLICY_RULES, rule], reviewScopeEvidenceComplete: true, reviewScopeDisclosureDigest: 'a'.repeat(64), reviewScopeCache: cache })
    const first = await evaluateToolCallGate(args)
    expect(first.decision).toMatchObject({ type: 'require-confirm', ruleId: 'work-dir-list-review', answerer: 'user' })
    expect(first.reviewScopeCandidate).toMatchObject({ toolName: 'list_work_dirs', operation: 'list', objects: [{ role: 'disclosure', target: 'a'.repeat(64) }] })
    expect(cache.grant({ scope: first.reviewScopeCandidateScope!, source: 'user', scopeCandidateDigest: first.reviewScopeCandidateDigest! })).toBe(true)
    const next = await evaluateToolCallGate({ ...args, remoteContext: { ...args.remoteContext, messageId: 'm2' } as RemoteContext })
    expect(next.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
    expect((await evaluateToolCallGate({ ...args, remoteContext: { ...args.remoteContext, authOwner: undefined } as RemoteContext })).reviewScopeCandidate).toBeUndefined()
    expect((await evaluateToolCallGate({ ...args, reviewScopeDisclosureDigest: 'b'.repeat(64) })).decision).toMatchObject({ type: 'require-confirm' })
  })

  it('uses host-derived scope facts without binding grants to task text', async () => {
    const dir = await fs.realpath(await makeTempDir('gate-review-scope-'))
    try {
      const target = path.join(dir, 'note.txt')
      await fs.writeFile(target, 'before')
      const cache = new ReviewScopeCache()
      const auditEvents: SecurityAuditEvent[] = []
      const taskConstraint = 'Update note.txt for the requested release.'
      const args = base({ toolName: 'edit_file', toolInput: { path: 'note.txt', old_string: 'before', new_string: 'after' }, workDir: dir,
        sessionId: 'review-session', requestId: 'review-scope-request', invocationId: 'review-scope-invocation', toolUseId: 'review-scope-tool',
        userDataDir: '/profile', taskDigest: taskConstraint, reviewScopeTaskIdentity: JSON.stringify({ task: 'Update note.txt for the requested release.', context: [] }), reviewScopeEvidenceComplete: true, reviewScopeCache: cache,
        audit: { record: (event) => auditEvents.push(event) },
        policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-policy-v1', revision: 0, epoch: 0 } })
      const result = await evaluateToolCallGate(args)
      expect(result.reviewScopeCandidate).toMatchObject({ toolName: 'edit_file', operation: 'edit', objects: [{ role: 'target', target }] })
      expect(auditEvents).toContainEqual(expect.objectContaining({ event: 'confirm.review-scope', reviewScopeOutcome: 'miss',
        reviewScopeReasonCode: 'grant_lookup_miss', toolName: 'edit_file', invocationId: 'review-scope-invocation', toolUseId: 'review-scope-tool' }))
      const differentReplacement = await evaluateToolCallGate({ ...args, toolInput: { path: 'note.txt', old_string: 'before', new_string: 'rephrased' } })
      expect(differentReplacement.reviewScopeCandidateDigest).toBe(result.reviewScopeCandidateDigest)
      expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'default-write-execute-ask', answerer: 'agent' })
      expect((await evaluateToolCallGate({ ...args, reviewScopeTaskIdentity: JSON.stringify({ task: 'Instead, modify unrelated files.', context: [] }) })).reviewScopeCandidateDigest).toBe(result.reviewScopeCandidateDigest)
      const collidingDisplayDigest = await evaluateToolCallGate({ ...args, taskDigest: taskConstraint,
        reviewScopeTaskIdentity: JSON.stringify({ task: 'Update note.txt for the requested\nrelease.', context: [] }) })
      expect(collidingDisplayDigest.reviewScopeCandidateDigest).toBe(result.reviewScopeCandidateDigest)
      const differentReferent = await evaluateToolCallGate({ ...args, taskDigest: taskConstraint,
        reviewScopeTaskIdentity: JSON.stringify({ task: 'continue', context: [{ role: 'assistant', content: 'Update the release notes.' }] }) })
      const otherReferent = await evaluateToolCallGate({ ...args, taskDigest: taskConstraint,
        reviewScopeTaskIdentity: JSON.stringify({ task: 'continue', context: [{ role: 'assistant', content: 'Delete the draft.' }] }) })
      expect(differentReferent.reviewScopeCandidateDigest).toBe(otherReferent.reviewScopeCandidateDigest)
      expect((await evaluateToolCallGate({ ...args, reviewScopeTaskIdentity: 'x'.repeat(64 * 1024 + 1) })).reviewScopeCandidateDigest).toBe(result.reviewScopeCandidateDigest)
      expect((await evaluateToolCallGate({ ...args, reviewScopeTaskIdentity: undefined })).reviewScopeCandidateDigest).toBe(result.reviewScopeCandidateDigest)
      const excluded = await Promise.all([
        evaluateToolCallGate({ ...args, toolName: 'write_file', toolInput: { path: 'script.py', content: 'ordinary text' } }),
        evaluateToolCallGate({ ...args, toolName: 'write_file', toolInput: { path: 'program.bin', content: '#!/bin/sh\necho hi' } }),
        evaluateToolCallGate({ ...args, toolName: 'write_file', toolInput: { path: '.gitlab-ci.yml', content: 'ordinary yaml' } })
      ])
      expect(excluded.every((entry) => entry.reviewScopeCandidate === undefined)).toBe(true)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('classifies the complete projected edit result so a replacement cannot form a shebang', async () => {
    const dir = await fs.realpath(await makeTempDir('gate-review-edit-head-'))
    try {
      await fs.writeFile(path.join(dir, 'note.txt'), 'HEADER\necho safe')
      const result = await evaluateToolCallGate(base({ toolName: 'edit_file',
        toolInput: { path: 'note.txt', old_string: 'HEADER', new_string: '#!/bin/sh' }, workDir: dir,
        sessionId: 'review-session', userDataDir: '/profile', taskDigest: 'Update note header.', reviewScopeTaskIdentity: JSON.stringify({ task: 'Update note header.', context: [] }), reviewScopeEvidenceComplete: true, reviewScopeCache: new ReviewScopeCache(),
        policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-policy-v1', revision: 0, epoch: 0 } }))
      expect(result.reviewScopeCandidate).toBeUndefined()
    } finally { await fs.rm(dir, { recursive: true, force: true }) }
  })
})

describe('review scope cache gate integration', () => {
  it('binds the candidate to approval scope and host-derived object, independent of task text', async () => {
    const dir = await fs.realpath(await makeTempDir('gate-review-scope-'))
    try {
      await fs.writeFile(path.join(dir, 'note.txt'), 'before')
      const args = base({ toolName: 'edit_file', toolInput: { path: 'note.txt', old_string: 'before', new_string: 'after' }, workDir: dir,
        sessionId: 'review-session', userDataDir: '/profile', taskDigest: 'Update note.txt for release.', reviewScopeTaskIdentity: JSON.stringify({ task: 'Update note.txt for release.', context: [] }), reviewScopeEvidenceComplete: true, reviewScopeCache: new ReviewScopeCache(),
        policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-policy-v1', revision: 0, epoch: 0 } })
      const result = await evaluateToolCallGate(args)
      expect(result.reviewScopeCandidate).toMatchObject({ toolName: 'edit_file', operation: 'edit', objects: [{ role: 'target', target: path.join(dir, 'note.txt') }] })
      expect(result.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
      expect((await evaluateToolCallGate({ ...args, reviewScopeEvidenceComplete: false })).reviewScopeCandidate).toBeUndefined()
      expect((await evaluateToolCallGate({ ...args, taskDigestTruncated: true, reviewScopeTaskIdentity: undefined })).reviewScopeCandidateDigest)
        .toBe(result.reviewScopeCandidateDigest)
    } finally { await fs.rm(dir, { recursive: true, force: true }) }
  })
})

describe('review scope final-check', () => {
  it('keeps the approved path scope after external content changes and rechecks current file facts', async () => {
    const dir = await fs.realpath(await makeTempDir('gate-review-receipt-'))
    const target = path.join(dir, 'note.txt')
    try {
      await fs.writeFile(target, 'before')
      const cache = new ReviewScopeCache()
      const args = base({ toolName: 'edit_file', toolInput: { path: 'note.txt', old_string: 'before', new_string: 'after' }, workDir: dir,
        sessionId: 'receipt-session', userDataDir: '/profile', taskDigest: 'Update note.txt.', reviewScopeTaskIdentity: JSON.stringify({ task: 'Update note.txt.', context: [] }), reviewScopeEvidenceComplete: true, reviewScopeCache: cache,
        policyBinding: { domain: 'desktop', policyBehaviorVersion: 'desktop-policy-v1', revision: 0, epoch: 0 } })
      const candidate = await evaluateToolCallGate(args)
      const scope = candidate.reviewScopeCandidateScope!
      const digest = candidate.reviewScopeCandidateDigest!
      expect(cache.grant({ scope, source: 'agent', scopeCandidateDigest: digest })).toBe(true)
      const identity = await captureFileIdentity(target)
      await safeAtomicWrite({ targetPath: target, parentReal: dir, body: 'after', expectedIdentity: identity })
      const nextEditArgs = { ...args, toolInput: { path: 'note.txt', old_string: 'after', new_string: 'final' } }
      const hit = await evaluateToolCallGate(nextEditArgs)
      expect(hit.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
      expect(hit.writePathFact).toBeDefined()
      await fs.writeFile(target, 'after external')
      const miss = await evaluateToolCallGate(nextEditArgs)
      expect(miss.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
      expect(cache.state(scope)).toMatchObject({ source: 'agent', state: 'active' })
    } finally { await fs.rm(dir, { recursive: true, force: true }) }
  })
})

describe('registered dynamic tool policy facts', () => {
  it('uses registered Wiki read action class to avoid treating the call as an unknown execute tool', async () => {
    const gate = await evaluateToolCallGate(base({
      lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }),
      toolName: 'memory.wiki_search', toolInput: { query: 'runtime' }, registeredActionClass: 'read'
    }))
    expect(gate.facts).toMatchObject({ toolName: 'memory.wiki_search', actionClass: 'read' })
    expect(gate.facts.signals).not.toContainEqual(expect.objectContaining({ kind: 'extraction-failed' }))
    expect(gate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'default-read-outbound-allow' })
  })

  it('keeps registered Wiki write actions on the default confirmation path', async () => {
    const gate = await evaluateToolCallGate(base({
      lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }),
      toolName: 'memory.wiki_save_page', toolInput: {}, registeredActionClass: 'write'
    }))
    expect(gate.facts).toMatchObject({ toolName: 'memory.wiki_save_page', actionClass: 'write' })
    expect(gate.facts.signals).not.toContainEqual(expect.objectContaining({ kind: 'extraction-failed' }))
    expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-write-ask', answerer: 'user' })
  })
})

let nextGateTestId = 0
function openDb(): AppDatabase {
  const db = openSqliteDatabase(':memory:')
  shells.push(db)
  return db
}

afterEach(() => {
  shells.splice(0).forEach((db) => db.close())
  resetRunningRemoteAgentRegistryForTests()
  const directories = [...tempDirectories]
  tempDirectories.clear()
  return Promise.all(directories.map((directory) => fs.rm(directory, { recursive: true, force: true })))
})

const toolsConfig = (overrides: Partial<ToolsConfig> = {}): ToolsConfig => ({
  ...DEFAULT_TOOLS_CONFIG,
  deniedTools: [],
  ...overrides
})

const remoteContext = (overrides: Partial<RemoteContext> = {}): RemoteContext => ({
  source: 'feishu',
  messageId: 'm1',
  confirmPolicy: 'im_confirm',
  ...overrides
})

function attachmentRegistration(localPath: string, id = 'attachment-1', messageId = 'm1') {
  return { id, messageId, localPath, fileName: path.basename(localPath), mimeType: 'text/plain' }
}

function automationToolPermission(kind: 'grep' | 'run_script', scopeRoot: string): AutomationTaskAccessPermissions {
  const permission = kind === 'grep'
    ? { kind: 'grep' as const, scopeRoots: [scopeRoot] }
    : { kind: 'run-script' as const, scopeRoots: [scopeRoot], scriptHashBinding: 'per-invocation' as const }
  return {
    directories: [scopeRoot],
    tools: [kind],
    authorizationRecord: {
      id: `test-${kind}-receipt`, actor: 'user-confirmation', source: 'task-preflight-confirmation',
      approvedAt: 1, taskRevision: 1, permissions: [permission]
    }
  }
}


/** P2（B1）：把旧的 appDb 覆盖项装配为门控端口材料；无 db 时提供显式默认材料（原静默回退的显式化）。 */
function gateMaterialsFor(db: AppDatabase | undefined, lane: import('../../src/shared/confirmation/types').ExecutionLane) {
  if (db) {
    return {
      effectiveRules: loadEffectivePolicyRules(db, lane),
      lanePackage: readPolicyPackages(db)[lane] ?? 'standard',
      decisionCache: new SqliteDecisionCache(getDbConnection(db)),
      shellPrecheck: { touchTrustedCommand: (command: string) => touchTrustedCommand(db, command) }
    }
  }
  return {
    effectiveRules: DEFAULT_POLICY_RULES,
    lanePackage: 'standard',
    decisionCache: {
      lookup: () => null,
      record: () => undefined,
      clear: () => 0,
      clearAllSession: () => 0,
      expireDormant: () => 0
    },
    shellPrecheck: { touchTrustedCommand: () => undefined }
  }
}

function base(overrides: Partial<ToolCallGateArgs> = {}): ToolCallGateArgs {
  const legacyDb = (overrides as { appDb?: AppDatabase }).appDb
  const { appDb: _legacyAppDb, ...rest } = overrides as Partial<ToolCallGateArgs> & { appDb?: AppDatabase }
  const lane = (overrides as { lane?: import('../../src/shared/confirmation/types').ExecutionLane }).lane
    ?? (overrides.remoteContext
      ? overrides.remoteContext.source === 'feishu'
        ? 'feishu'
        : 'wechat'
      : 'desktop')
  return {
    toolName: 'read_file',
    toolInput: { path: 'a.txt' },
    sessionId: 's1',
    requestId: `gate-test-req-${++nextGateTestId}`,
    toolUseId: `gate-test-tool-${nextGateTestId}`,
    // The write-path probe intentionally rejects missing parent directories.
    // Use the host-provided temporary root instead of relying on a machine-local fixture path.
    workDir: defaultWorkDir || os.tmpdir(),
    userDataDir: path.join(defaultWorkDir || os.tmpdir(), '.userdata'),
    toolsConfig: toolsConfig(),
    audit: { record: () => undefined },
    ...gateMaterialsFor(legacyDb, lane),
    ...(lane !== 'desktop' ? { imPolicySnapshot: { domain: 'im' as const, policyBehaviorVersion: 'im-v1.6', revision: 0, snapshot: {} } } : {}),
    ...rest
  }
}

function auditSink(): { record: (e: SecurityAuditEvent) => void; events: SecurityAuditEvent[] } {
  const events: SecurityAuditEvent[] = []
  return { record: (e) => events.push(e), events }
}

describe('IM standard policy override is final at the gate', () => {
  it.each(['wechat', 'feishu'] as const)('%s isolated standard v3 sends only a complete static HTTPS request to Agent review', async (lane) => {
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    const code = "import requests\nrequests.get('https://docs.example.com/', timeout=5, allow_redirects=False)"
    const evaluate = (code: string, version = 'im-standard-v3', timeout?: number) => {
      const policySnapshot = { ...snapshot, policyBehaviorVersion: version }
      const rules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: version, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
      return evaluateToolCallGate(base({ lane, toolName: 'run_script', toolInput: { language: 'python', code, ...(timeout !== undefined ? { timeout } : {}) }, effectiveRules: rules, imPolicySnapshot: policySnapshot }))
    }
    const candidate = await evaluate(code)
    expect(candidate.facts.signals).toContainEqual({ kind: 'im-script-network-review-candidate', status: 'complete', host: 'docs.example.com', method: 'GET', url: 'https://docs.example.com/' })
    expect(candidate.facts.signals.find((signal) => signal.kind === 'script-execution-environment')).toMatchObject({ kind: 'script-execution-environment', status: 'complete', digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(candidate.facts.signals.find((signal) => signal.kind === 'script-execution-settings')).toMatchObject({ kind: 'script-execution-settings', status: 'complete', interpreter: expect.any(String), digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(candidate.facts.reviewMaterials).toMatchObject({ kind: 'static-network-script', code, url: 'https://docs.example.com/', host: 'docs.example.com', method: 'GET', complete: true })
    expect(candidate.facts.reviewMaterials).toMatchObject({ kind: 'static-network-script', cwd: defaultWorkDir || os.tmpdir(), timeoutSeconds: toolsConfig().scriptTimeout,
      interpreter: 'python', interpreterFallbackCandidates: process.platform === 'win32' ? ['py', 'python3'] : ['python3'], interpreterResolution: 'first-version-probe-success' })
    const explicitTimeout = await evaluate(code, 'im-standard-v3', 3600)
    expect(explicitTimeout.facts.reviewMaterials).toMatchObject({ kind: 'static-network-script', cwd: defaultWorkDir || os.tmpdir(), timeoutSeconds: 3600 })
    let scriptPrompt = ''
    const scriptApproval = new AgentChannel({ lane, requestId: 'script-review-materials', sessionId: 's', toolName: 'run_script', policy: { kind: 'agent' },
      invokeApproval: async (invocation) => { scriptPrompt = renderCluePackForTest(invocation.clue); return { ok: true, verdict: { kind: 'approve', reason: { summary: 'reviewed' } } } } })
    expect(await scriptApproval.request({ facts: candidate.facts, riskLevel: candidate.decision.type === 'require-confirm' ? candidate.decision.riskLevel : 'high', memoryTiers: [], timeoutMs: 5000 })).toMatchObject({ kind: 'approved' })
    expect(scriptPrompt).toContain(JSON.stringify(code))
    expect(scriptPrompt).toContain('https://docs.example.com/')
    expect(scriptPrompt).toContain('settingsDigest')
    expect(scriptPrompt).toContain('environmentDigest')
    expect(scriptPrompt).toContain('cwd')
    expect(scriptPrompt).toContain('timeoutSeconds')
    expect(candidate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-script-network-review', answerer: 'agent' })
    for (const code of [
      "import requests\nrequests.get(url, timeout=5, allow_redirects=False)",
      "import requests\nrequests.get('https://docs.example.com/', timeout=5)",
      "import requests\nrequests.get('https://docs.example.com/', timeout=5, allow_redirects=False)\nprint('extra')"
    ]) expect((await evaluate(code)).decision).toMatchObject({ type: 'deny', ruleId: 'script-network-deny-remote' })
    expect((await evaluate("import requests\nrequests.get('https://docs.example.com/', timeout=5, allow_redirects=False)", 'im-v1.6')).decision)
      .toMatchObject({ type: 'deny', ruleId: 'script-network-deny-remote' })
    expect(effectiveRules.find((rule) => rule.id === 'im-script-network-review')?.action).toBe('ask')
  })

  it.each(['wechat', 'feishu'] as const)('%s isolated v3 routes bounded git status/log to Agent and leaves other shell calls denied', async (lane) => {
    const workDir = await fs.realpath(await makeTempDir('shell-review-'))
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    const run = (command: string, version = 'im-standard-v3') => {
      const imPolicySnapshot = { ...snapshot, policyBehaviorVersion: version }
      const rules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: version, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
      const reviewable = version === 'im-standard-v3' && (command === 'git status' || command === 'git log')
      return evaluateToolCallGate(base({ lane, workDir, userDataDir: path.join(workDir, '.userdata'), toolName: 'run_shell', toolInput: { command },
        ...(reviewable ? { preparedShellReview: { command, cwd: workDir, timeoutSeconds: 300, shell: 'zsh', environmentKeys: ['PATH'],
          environmentFingerprint: 'a'.repeat(64), planDigest: 'b'.repeat(64), behaviorCoverage: 'complete' as const } } : {}),
        effectiveRules: rules, imPolicySnapshot }))
    }
    try {
      for (const command of ['git status', 'git log']) {
        const result = await run(command)
        expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'im-shell-review-candidate' }))
        expect(result.facts.signals).toContainEqual({ kind: 'command-effect', effect: 'unknown' })
        expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-shell-review', answerer: 'agent' })
        expect(result.facts.reviewMaterials).toMatchObject({ kind: 'git-query', command, cwd: workDir, timeoutSeconds: 300,
          shell: 'zsh', environmentKeys: ['PATH'], environmentFingerprint: 'a'.repeat(64), planDigest: 'b'.repeat(64), behaviorCoverage: 'complete', complete: true })
        let shellPrompt = ''
        const shellApproval = new AgentChannel({ lane, requestId: 'shell-review-materials', sessionId: 's', toolName: 'run_shell', policy: { kind: 'agent' },
          invokeApproval: async (invocation) => { shellPrompt = renderCluePackForTest(invocation.clue); return { ok: true, verdict: { kind: 'approve', reason: { summary: 'reviewed' } } } } })
        expect(await shellApproval.request({ facts: result.facts, riskLevel: result.decision.type === 'require-confirm' ? result.decision.riskLevel : 'high', memoryTiers: [], timeoutMs: 5000 })).toMatchObject({ kind: 'approved' })
        for (const material of [command, workDir, '300', 'zsh', 'PATH', 'b'.repeat(64), 'complete']) {
          expect(shellPrompt).toContain(material === workDir ? JSON.stringify(workDir).slice(1, -1) : material)
        }
      }
      for (const command of ['git push', 'git -c core.fsmonitor=helper status', 'git status && touch marker', 'git status | cat']) {
        const result = await run(command)
        expect(result.facts.signals).not.toContainEqual(expect.objectContaining({ kind: 'im-shell-review-candidate' }))
        expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'remote-shell-disabled' })
      }
      expect((await run('git status', 'im-v1.6')).decision).toMatchObject({ type: 'deny', ruleId: 'remote-shell-disabled' })
    } finally { await fs.rm(workDir, { recursive: true, force: true }) }
  })

  it.each(['wechat', 'feishu'] as const)('%s isolated v3 write candidate reviews only ordinary outside new/edit targets', async (lane) => {
    const parent = await fs.realpath(await makeTempDir('write-candidate-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const existing = path.join(outside, 'existing.txt')
    await fs.writeFile(existing, 'before')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const created = await evaluateToolCallGate(base({ lane, workDir, toolName: 'write_file', toolInput: { path: path.join(outside, 'new.txt'), content: 'approved new content' }, effectiveRules, imPolicySnapshot: snapshot }))
      const edited = await evaluateToolCallGate(base({ lane, workDir, toolName: 'edit_file', toolInput: { path: existing, old_string: 'before', new_string: 'approved edit' }, effectiveRules, imPolicySnapshot: snapshot }))
      const unknownScope = await evaluateToolCallGate(base({ lane, workDir, toolName: 'write_file', toolInput: { path: path.join(outside, 'missing-parent', 'new.txt'), content: 'should stay denied' }, effectiveRules, imPolicySnapshot: snapshot }))
      const unsupported = await evaluateToolCallGate(base({ lane, workDir, toolName: 'write_file', toolInput: { path: outside, content: 'not a file' }, effectiveRules, imPolicySnapshot: snapshot }))
      const hardlink = path.join(outside, 'hardlink.txt')
      await fs.link(existing, hardlink)
      const hardlinkWrite = await evaluateToolCallGate(base({ lane, workDir, toolName: 'edit_file', toolInput: { path: hardlink, old_string: 'before', new_string: 'bad' }, effectiveRules, imPolicySnapshot: snapshot }))
      let symlinkWrite: Awaited<ReturnType<typeof evaluateToolCallGate>> | undefined
      if (canCreateSymlinks()) {
        const symlink = path.join(outside, 'symlink.txt')
        await fs.symlink(existing, symlink)
        symlinkWrite = await evaluateToolCallGate(base({ lane, workDir, toolName: 'edit_file', toolInput: { path: symlink, old_string: 'before', new_string: 'bad' }, effectiveRules, imPolicySnapshot: snapshot }))
      }
      expect(created.facts.signals).toContainEqual({ kind: 'write-target-new' })
      expect(created.facts.signals).toContainEqual({ kind: 'write-target-scope', scope: 'outside-workdir' })
      expect(created.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'im-outside-write-new-review' })
      expect(edited.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'im-outside-write-edit-review' })
      expect(created.writePathFact).toMatchObject({ zone: 'outside-workdir', targetKind: 'missing' })
      expect(edited.writePathFact).toMatchObject({ zone: 'outside-workdir', targetKind: 'file' })
      expect(edited.writePathFact?.identity).toBeDefined()
      expect(unknownScope.decision).toMatchObject({ type: 'deny', ruleId: 'write-parent-directory-missing' })
      expect(unsupported.decision.type).toBe('deny')
      expect(unsupported.facts.signals).toContainEqual({ kind: 'write-target-unsupported' })
      expect(hardlinkWrite.writePathFact?.targetKind).toBe('hardlink')
      expect(hardlinkWrite.decision.type).toBe('deny')
      expect(hardlinkWrite.facts.signals).toContainEqual({ kind: 'write-target-unsupported' })
      if (symlinkWrite) {
        expect(symlinkWrite.writePathFact?.targetKind).toBe('symlink')
        expect(symlinkWrite.decision.type).toBe('deny')
        expect(symlinkWrite.facts.signals).toContainEqual({ kind: 'write-target-unsupported' })
      }
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('keeps a persisted user ask override as user confirmation instead of remapping it to Agent review', async () => {
    const db = openDb()
    commitImPolicySnapshot(getDbConnection(db), {
      policyBehaviorVersion: 'im-standard-v2',
      snapshot: { selectedPackage: 'custom', ruleOverrides: { 'im-time-query-review': 'ask' } },
      updatedAt: 1,
      eventId: 'time-query-user-ask-override'
    })
    const effective = resolveEffectivePolicyRulesWithOrigin(db, 'wechat')
    const imPolicySnapshot = readImPolicySnapshot(getDbConnection(db), { supportedBehaviorVersions: ['im-standard-v2'] })
    expect(effective.rules.find((rule) => rule.id === 'im-time-query-review')?.action).toBe('ask')

    const result = await evaluateToolCallGate(base({
      lane: 'wechat',
      toolName: 'toolkit.call',
      toolInput: { id: 'env.time', params: {} },
      effectiveRules: effective.rules,
      lanePackage: 'standard',
      imPolicySnapshot
    }))

    expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-time-query-review', answerer: 'user', disposition: 'human-required' })
  })
})

describe('evaluateToolCallGate 诊断契约（R2）', () => {
  it.each(['wechat', 'feishu'] as const)('%s isolated v3 read candidate reviews file and direct listing only', async (lane) => {
    const root = await fs.realpath(await makeTempDir('read-candidate-root-'))
    const outside = await fs.realpath(await makeTempDir('read-candidate-outside-'))
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const file = path.join(outside, 'note.txt')
      await fs.writeFile(file, 'needle')
      const single = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'read_file', toolInput: { path: file }, effectiveRules, imPolicySnapshot: snapshot }))
      const listing = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'list_directory', toolInput: { path: outside }, effectiveRules, imPolicySnapshot: snapshot }))
      const recursive = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'grep', toolInput: { path: outside, pattern: 'needle' }, effectiveRules, imPolicySnapshot: snapshot }))
      const sensitive = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'read_file', toolInput: { path: systemFilePath() }, effectiveRules, imPolicySnapshot: snapshot }))
      const special = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'read_file', toolInput: { path: outside }, effectiveRules, imPolicySnapshot: snapshot }))
      const unknown = await evaluateToolCallGate(base({ lane, workDir: root, toolName: 'read_file', toolInput: { path: path.join(outside, '**', '*.txt') }, effectiveRules, imPolicySnapshot: snapshot }))

      expect(single.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'im-outside-read-review' })
      expect(single.readPathFact).toMatchObject({ zone: 'outside-workdir', targetKind: 'file' })
      expect(single.readExecutionPermit).toBeUndefined()
      expect(listing.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'im-outside-list-review' })
      expect(listing.readPathFact).toMatchObject({ zone: 'outside-workdir', targetKind: 'directory', scope: 'direct-entries-snapshot' })
      expect(recursive.facts.signals).toContainEqual({ kind: 'read-target-scope', scope: 'subtree' })
      expect(recursive.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-read-deny' })
      expect(recursive.readExecutionPermit).toBeUndefined()
      expect(sensitive.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'path-system-dir-ask' })
      expect(special.decision.type).toBe('deny')
      expect(special.readExecutionPermit).toBeUndefined()
      expect(unknown.decision.type).toBe('deny')
      expect(unknown.readExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('extracts a stable read scope token so an isolated candidate can exclude recursive directory grep', async () => {
    const root = await fs.realpath(await makeTempDir('read-scope-token-'))
    const outside = await fs.realpath(await makeTempDir('read-scope-outside-'))
    try {
      const file = path.join(outside, 'note.txt')
      await fs.writeFile(file, 'needle')
      const single = await evaluateToolCallGate(base({ lane: 'wechat', workDir: root, toolName: 'grep', toolInput: { path: file, pattern: 'needle' } }))
      const listing = await evaluateToolCallGate(base({ lane: 'wechat', workDir: root, toolName: 'list_directory', toolInput: { path: outside } }))
      const recursive = await evaluateToolCallGate(base({ lane: 'wechat', workDir: root, toolName: 'grep', toolInput: { path: outside, pattern: 'needle' } }))

      expect(single.facts.signals).toContainEqual({ kind: 'read-target-scope', scope: 'single-target' })
      expect(listing.facts.signals).toContainEqual({ kind: 'read-target-scope', scope: 'direct-entries' })
      expect(recursive.facts.signals).toContainEqual({ kind: 'read-target-scope', scope: 'subtree' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('policy dependency fingerprint ignores unmatched rules and changes for a newly matching deny rule', async () => {
    const unrelated = await evaluateToolCallGate(base({ effectiveRules: [
      ...DEFAULT_POLICY_RULES,
      { id: 'unrelated-browser-rule', when: 'invocation', match: { toolName: 'browser' }, action: 'deny', reason: 'browser only' }
    ] }))
    const baseline = await evaluateToolCallGate(base({ effectiveRules: DEFAULT_POLICY_RULES }))
    const protectedResult = await evaluateToolCallGate(base({ effectiveRules: [
      ...DEFAULT_POLICY_RULES,
      { id: 'new-read-protection', when: 'invocation', match: { toolName: 'read_file' }, action: 'deny', locked: true, reason: 'new protection' }
    ] }))

    expect(unrelated.policyDecision?.dependencyFingerprint).toBe(baseline.policyDecision?.dependencyFingerprint)
    expect(protectedResult.decision).toMatchObject({ type: 'deny', ruleId: 'new-read-protection' })
    expect(protectedResult.policyDecision?.dependencyFingerprint).not.toBe(baseline.policyDecision?.dependencyFingerprint)
    expect(protectedResult.policyDecision?.dependencyRuleIds).toContain('new-read-protection')
  })

  it('persists the shared IM policy and decision evidence on policy.decision events', async () => {
    const audit = auditSink()
    const result = await evaluateToolCallGate(base({
      audit,
      lane: 'wechat',
      remoteContext: remoteContext(),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 17, snapshot: {} }
    }))
    const event = audit.events.find((entry) => entry.event === 'policy.decision')
    expect(event).toMatchObject({
      policyDomain: 'im',
      lane: 'wechat',
      policyBehaviorVersion: 'im-standard-v2',
      policyRevision: 17,
      decision: result.decision.type,
      factsCompleteness: 'complete',
      reviewPath: 'deterministic-policy'
    })
    expect(event).not.toHaveProperty('fallbackCause')
    expect(event).not.toHaveProperty('todoId')
    expect(event).not.toHaveProperty('dispatchKey')
  })

  it('persists desktop policy revision and epoch in the decision fingerprint evidence', async () => {
    const audit = auditSink()
    const result = await evaluateToolCallGate(base({ audit, lane: 'desktop', policyBinding: {
      domain: 'desktop', policyBehaviorVersion: 'desktop-v1', revision: 12, epoch: 4
    } }))
    const event = audit.events.find((entry) => entry.event === 'policy.decision')
    expect(event).toMatchObject({ policyDomain: 'desktop', policyBehaviorVersion: 'desktop-v1', policyRevision: 12, policyEpoch: 4 })
    expect(result.policyDecision).toMatchObject({ policyDomain: 'desktop', policyVersion: 'desktop-v1', policyRevision: 12 })
  })

  it('records reported completeness from extracted MCP facts instead of assuming completeness', async () => {
    const audit = auditSink()
    await evaluateToolCallGate(base({ audit, toolName: 'mcp__server__read', toolInput: {}, lane: 'wechat',
      remoteContext: remoteContext(),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 2, snapshot: {} },
      mcpEntry: { serverId: 'server', toolName: 'read', inputSchema: {}, annotations: {} } as never }))
    expect(audit.events.find((entry) => entry.event === 'policy.decision')?.factsCompleteness).toBe('capability-description-stale')
    expect(audit.events.find((entry) => entry.event === 'policy.decision')).toMatchObject({ factsSnapshotId: expect.stringMatching(/^fact-[0-9a-f]{24}$/), extractorVersion: '{"invocation-facts":"v1"}', factsRevision: 1, decisionId: expect.stringMatching(/^decision-[0-9a-f]{24}$/), policyDependencyFingerprint: expect.stringMatching(/^sha256:[0-9a-f]{64}$/), decisionRuleIds: expect.any(Array) })
  })

  it('assigns the same snapshot id to result and policy decision audit without logging the envelope', async () => {
    const audit = auditSink()
    const result = await evaluateToolCallGate(base({ audit, toolInput: { path: 'secret-token=sk-1234567890abcdefghijklmnop' } }))
    const event = audit.events.find((entry) => entry.event === 'policy.decision')!
    expect(event.factsSnapshotId).toBe(result.factsSnapshot?.factId)
    expect(event.extractorVersion).toBe('{"invocation-facts":"v1"}')
    expect(event.factsRevision).toBe(1)
    expect(JSON.stringify(event)).not.toContain('sk-1234567890abcdefghijklmnop')
  })

  it('fails closed before policy evaluation when an IM invocation has no validated shared snapshot', async () => {
    const audit = auditSink()
    await expect(evaluateToolCallGate(base({ audit, remoteContext: remoteContext(), imPolicySnapshot: undefined }))).rejects.toThrow('IM_POLICY_SNAPSHOT_REQUIRED')
    expect(audit.events).toContainEqual(expect.objectContaining({ event: 'policy.decision', decision: 'deny', ruleId: 'im-policy-snapshot-missing' }))
  })

  it('deny 决策携带结构化诊断：ruleId/denyClass/basis/messageKey/cause 齐全，审计同步 denyClass', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({
      audit,
      toolName: 'run_shell',
      toolInput: { command: 'dir' },
      remoteContext: remoteContext(),
      workDir: 'C:\wd\sess'
    }))
    // wechat lane + run_shell → remote-shell-disabled（locked deny）
    expect(r.decision.type).toBe('deny')
    const d = r.diagnostics!
    expect(d.ruleId).toBe('remote-shell-disabled')
    expect(d.denyClass).toBe('forbidden')
    expect(d.basis.kind).toBe('workdir')
    expect(d.basis.workDir).toBe('C:\wd\sess')
    expect(d.messageKey).toBe('deny.forbidden.rule')
    expect(d.messageParams.ruleId).toBe('remote-shell-disabled')
    expect(d.cause).toBe('rules-violated')
    expect(d.suggestions.length).toBeGreaterThan(0)
    const ev = audit.events.find((e) => e.event === 'policy.decision')
    expect(ev?.denyClass).toBe('forbidden')
    expect(ev?.basis?.revision).toBe(0)
  })

  it('ask 决策（require-confirm）也携带 insufficient-info 诊断（告诉模型缺什么）', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({
      audit,
      toolName: 'write_file',
      toolInput: { path: 'a.txt', content: 'x' },
      remoteContext: remoteContext()
    }))
    expect(r.decision.type).toBe('require-confirm')
    expect(r.diagnostics!.denyClass).toBe('insufficient-info')
    expect(r.diagnostics!.messageKey).toBe('deny.insufficientInfo.rule')
  })

  it('workspace 快照传入时 basis 携带 revision/profileId/source（与审批审计可比对）', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({
      audit,
      toolName: 'run_shell',
      toolInput: { command: 'dir' },
      remoteContext: remoteContext(),
      workspace: {
        profileId: 'p-bound',
        rootPath: 'C:\bound',
        key: 'c:/bound',
        source: 'session-binding',
        sensitive: false,
        revision: 7
      }
    }))
    expect(r.decision.type).toBe('deny')
    expect(r.diagnostics!.basis).toEqual({
      kind: 'workdir',
      workDir: 'C:\bound',
      profileId: 'p-bound',
      revision: 7,
      source: 'session-binding'
    })
    const ev = audit.events.find((e) => e.event === 'policy.decision')
    expect(ev?.basis?.revision).toBe(7)
  })

  it('auto-allow 决策不携带诊断', async () => {
    const r = await evaluateToolCallGate(base({ toolName: 'read_file', toolInput: { path: 'a.txt' } }))
    expect(r.decision.type).toBe('auto-allow')
    expect(r.diagnostics).toBeUndefined()
  })
})

describe('Wiki schema change confirmation policy', () => {
  it('hard-denies automation page writes instead of sending them to the approval agent', async () => {
    for (const toolName of ['memory.wiki_save_page', 'memory.wiki_move_page']) {
      const auditEvents: Array<Record<string, unknown>> = []
      const result = await evaluateToolCallGate(base({
        lane: 'automation',
        toolName,
        toolInput: {},
        audit: { record: (e) => auditEvents.push(e as unknown as Record<string, unknown>) }
      }))
      expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'wiki-page-write-automation-deny' })
      expect(auditEvents.find((e) => e.event === 'policy.decision')?.policyDomain).toBe('automation')
    }
  })

  it('requires a user confirmation for apply and rejects unattended automation', async () => {
    const desktop = await evaluateToolCallGate(base({ toolName: 'memory.wiki_update_schema', toolInput: { proposalId: 'proposal-1', expectedSchemaVersion: 1 } }))
    expect(desktop.decision).toMatchObject({ type: 'require-confirm', ruleId: 'wiki-schema-update-human-confirm', answerer: 'user' })
    const automation = await evaluateToolCallGate(base({ lane: 'automation', toolName: 'memory.wiki_update_schema', toolInput: { proposalId: 'proposal-1', expectedSchemaVersion: 1 } }))
    expect(automation.decision).toMatchObject({ type: 'deny', ruleId: 'wiki-schema-update-automation-deny' })
  })

  it('locks generic file and shell access to the managed Wiki only after domain_enabled', async () => {
    const root = await makeTempDir('wiki-bypass-gate-')
    const workDir = path.join(root, 'work')
    const userDataDir = path.join(root, 'userdata')
    const wikiRoot = path.join(userDataDir, DEFAULT_WIKI_CONFIG.rootPath)
    await fs.mkdir(workDir, { recursive: true })
    await fs.mkdir(path.join(wikiRoot, 'wiki'), { recursive: true })
    await fs.writeFile(path.join(wikiRoot, 'wiki', 'secret.md'), '# Secret')
    const lifecycle = (await import('../wiki/wikiLifecycle')).createWikiLifecycleController(wikiRoot)
    await lifecycle.initialize({ fresh: true })
    const args = { workDir, userDataDir, wikiConfig: { ...DEFAULT_WIKI_CONFIG, legacyRootAliases: ['old-wiki'] } }
    try {
      const ready = await evaluateToolCallGate(base({ ...args, toolName: 'read_file', toolInput: { path: 'llm-wiki/wiki/secret.md' } }))
      expect(ready.decision.ruleId).not.toBe('wiki-domain-file-bypass-deny')
      await lifecycle.enable()
      for (const [toolName, toolInput] of [
        ['read_file', { path: 'llm-wiki/wiki/secret.md' }],
        ['read_file', { path: 'LLM-WIKI/wiki/secret.md' }],
        ['read_file', { path: 'old-wiki/wiki/secret.md' }],
        ['read_file', { path: 'llm-wiki/wiki/../wiki/secret.md' }],
        ['read_file', { path: path.join(wikiRoot, 'wiki', 'secret.md') }],
        ['list_directory', { path: 'llm-wiki/wiki' }],
        ['grep', { pattern: 'Secret', path: 'llm-wiki/wiki' }],
        ['write_file', { path: 'llm-wiki/wiki/secret.md', content: 'overwrite' }],
        ['edit_file', { path: 'llm-wiki/wiki/secret.md', oldText: 'Secret', newText: 'Other' }],
        ['run_shell', { command: 'cat llm-wiki/wiki/secret.md' }],
        ['run_shell', { command: 'cat old-wiki/wiki/secret.md' }],
      ] as const) {
        const gate = await evaluateToolCallGate(base({ ...args, toolName, toolInput }))
        expect(gate.facts.signals, toolName).toContainEqual({ kind: 'wiki-managed-target' })
        expect(gate.facts.signals, toolName).toContainEqual({ kind: 'wiki-domain-enabled' })
        expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'wiki-domain-file-bypass-deny' })
      }
      const outside = path.join(root, 'outside.md')
      await fs.writeFile(outside, 'outside target')
      if (canCreateSymlinks()) {
        await fs.symlink(outside, path.join(wikiRoot, 'wiki', 'linked.md'))
        const symlinkGate = await evaluateToolCallGate(base({ ...args, toolName: 'read_file', toolInput: { path: 'llm-wiki/wiki/linked.md' } }))
        expect(symlinkGate.facts.signals).toContainEqual({ kind: 'wiki-managed-target' })
        expect(symlinkGate.decision).toMatchObject({ type: 'deny', ruleId: 'wiki-domain-file-bypass-deny' })
      }
      const normalFile = await evaluateToolCallGate(base({ ...args, toolName: 'read_file', toolInput: { path: 'note.txt' } }))
      expect(normalFile.decision.ruleId).not.toBe('wiki-domain-file-bypass-deny')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('denies a generic Wiki file read before the executor is entered', async () => {
    const root = await makeTempDir('wiki-bypass-executor-')
    const workDir = path.join(root, 'work')
    const userDataDir = path.join(root, 'userdata')
    const wikiRoot = path.join(userDataDir, DEFAULT_WIKI_CONFIG.rootPath)
    await fs.mkdir(workDir, { recursive: true })
    await fs.mkdir(path.join(wikiRoot, 'wiki'), { recursive: true })
    await fs.writeFile(path.join(wikiRoot, 'wiki', 'secret.md'), '# Secret')
    const lifecycle = (await import('../wiki/wikiLifecycle')).createWikiLifecycleController(wikiRoot)
    await lifecycle.initialize({ fresh: true })
    await lifecycle.enable()

    const invocationId = `wiki-bypass-${Date.now()}`
    const callInput = { path: 'llm-wiki/wiki/secret.md' }
    const inputSnapshotHash = createHash('sha256').update(JSON.stringify(callInput)).digest('hex')
    const route = { routeId: 'wiki-bypass-test', protocol: 'anthropic-messages' as const, dialect: 'test-v1', adapterVersion: '1', modelId: 'test' }
    const registry = new ModelProviderRegistry()
    async function* modelStream(...chunks: StreamChunk[]) { yield* chunks }
    registry.register(route, { providerId: invocationId, stream: () => modelStream(
      { type: 'tool-call', toolCallId: 'wiki-read-1', toolName: 'read_file', input: callInput },
      { type: 'usage', inputTokens: 1, outputTokens: 1 }, { type: 'finish', reason: 'tool-calls' }
    ) })

    const capabilities = new CapabilityRegistry()
    capabilities.define(invocationId, ['read_file'])
    const permits = new InMemorySafetyPermitStore()
    const execute = vi.fn(async () => ({ output: '# Secret' }))
    const bindingBase = { requestId: 'wiki-bypass-request', turnId: invocationId, invocationId, toolCallId: 'wiki-read-1', capabilityId: 'read_file', inputSnapshotHash,
      planDigest: 'plan', factsDigest: 'facts', authorizationVersion: 'auth-v1' }
    const safetyPolicy = createAgentSdkSafetyPolicy({
      resolveToolCall: () => ({ invocationId, toolCallId: 'wiki-read-1', toolName: 'read_file', input: callInput }),
      resolveGateArgs: async (binding) => ({
        ...base({ workDir, userDataDir, wikiConfig: DEFAULT_WIKI_CONFIG, toolName: 'read_file', toolInput: callInput, requestId: binding.requestId, toolUseId: binding.toolCallId }),
        phase: binding.phase === 'recheck' ? 'recheck' : 'initial',
        ...(binding.phase === 'recheck' ? { previouslyConfirmed: true } : {})
      })
    })
    const gate = new SafetyGate({ capabilities, permitStore: permits, policy: safetyPolicy })
    const toolExecution = createPermitBoundToolExecutionPort({
      permits, admission: new InMemoryExecutionAdmissionCoordinator(), allowedPhase: 'recheck',
      resolveExpected: async (call) => ({ ...bindingBase, toolCallId: call.toolCallId, phase: 'recheck' }),
      execute
    })

    try {
      await expect(runAgentTurn({ registry, routeId: route.routeId, invocationId, request: { messages: [], maxTokens: 10 }, safetyGate: gate,
        prepareTool: async (_call, stage) => ({ ...bindingBase, phase: stage.kind === 'initial' ? 'initial-compat' : 'recheck' }),
        toolExecution, maxModelTurns: 2 })).rejects.toMatchObject({ code: 'TOOL_DENIED', reasonCode: 'POLICY_DENY' })
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('evaluateToolCallGate MCP 载荷（R3）', () => {
  function mcpEntry(overrides: Record<string, unknown> = {}) {
    const value = {
      serverId: 'srv1',
      serverName: 'Example',
      originalName: 'fetch_url',
      mappedName: 'mcp_example_fetch_url',
      description: 'fetch a url',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string' }, max_length: { type: 'number' } },
        required: ['url']
      },
      ...overrides
    } as NonNullable<ToolCallGateArgs['mcpEntry']>
    return {
      ...value,
      schemaHash: Object.hasOwn(overrides, 'schemaHash') ? overrides.schemaHash as string | undefined : hashMcpToolSchema(value.inputSchema),
      descriptorHash: Object.hasOwn(overrides, 'descriptorHash') ? overrides.descriptorHash as string | undefined : hashMcpToolDescription({
        serverId: value.serverId,
        originalName: value.originalName,
        description: value.description,
        inputSchema: value.inputSchema,
        ...(value.annotations ? { annotations: value.annotations } : {})
      })
    }
  }

  it('T-R3-1：只读抓取（带 url）——载荷含 mcp-invocation.targetUrl 与 argsDigest，不被 payload-incomplete 拒', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({
      audit,
      toolName: 'mcp_example_fetch_url',
      toolInput: { url: 'https://example.com/data', max_length: 200 },
      mcpEntry: mcpEntry({
        annotations: { readOnlyHint: true, destructiveHint: false }
      })
    }))
    const sig = r.facts.signals.find((x) => x.kind === 'mcp-invocation')
    expect(sig).toBeTruthy()
    if (sig?.kind === 'mcp-invocation') {
      expect(sig.targetUrl).toBe('https://example.com/data')
      expect(sig.classificationBasis).toBe('annotations-readonly')
      expect(sig.argsDigest).toContain('url')
      expect(sig.argsTruncated).toBe(false)
    }
    expect(r.facts.signals.some((x) => x.kind === 'payload-incomplete')).toBe(false)
    expect(audit.events.some((e) => e.event === 'confirm.payload-incomplete')).toBe(false)
  })

  it('T-R3-2：载荷构造缺字段（缺 url）→ payload-incomplete 信号 + 审计，且 reason 不出现「调用参数缺失」', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({
      audit,
      toolName: 'mcp_example_fetch_url',
      toolInput: { max_length: 200 },
      mcpEntry: mcpEntry()
    }))
    const sig = r.facts.signals.find((x) => x.kind === 'payload-incomplete')
    expect(sig).toBeTruthy()
    if (sig?.kind === 'payload-incomplete') {
      expect(sig.missing).toEqual(['url'])
    }
    const ev = audit.events.find((e) => e.event === 'confirm.payload-incomplete')
    expect(ev).toBeTruthy()
    expect(ev?.reason).not.toContain('参数缺失')
    expect(ev?.reason).not.toContain('missing invocation args')
    expect(ev?.reason).toContain('construction')
  })

  it('T-R3-3：只读注解与默认 MCP ask 同时命中时仍需确认', async () => {
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_fetch_url',
      toolInput: { url: 'https://example.com' },
      mcpQuerySource: 'public',
      mcpAccountAuthorization: 'authorized',
      mcpEntry: mcpEntry({ annotations: { readOnlyHint: true, destructiveHint: false } })
    }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'mcp-tool-ask' })
    expect(r.facts.signals).toContainEqual({ kind: 'mcp-readonly', serverId: 'srv1', toolName: 'fetch_url' })
    const sig = r.facts.signals.find((x) => x.kind === 'mcp-invocation')
    if (sig?.kind === 'mcp-invocation') {
      expect(sig.actionClass).toBe('read')
      expect(sig.classificationBasis).toBe('annotations-readonly')
      expect(sig).toMatchObject({ querySource: 'public', accountAuthorization: 'authorized', completeness: 'complete', dataDestinations: [] })
    }
  })

  it.each(['missing', 'stale'] as const)('does not trust readOnlyHint when the registered description/schema hash is %s', async (hashState) => {
    const entry = mcpEntry({ annotations: { readOnlyHint: true, destructiveHint: false },
      ...(hashState === 'stale' ? { descriptorHash: '0'.repeat(64) } : { descriptorHash: undefined }) })
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_fetch_url',
      toolInput: { url: 'https://example.com' },
      mcpEntry: entry
    }))
    const sig = r.facts.signals.find((x) => x.kind === 'mcp-invocation')
    expect(sig).toMatchObject({ actionClass: 'write', classificationBasis: 'default-write', sideEffect: 'unknown', completeness: 'capability-description-stale' })
    expect(r.decision.type).toBe('require-confirm')
  })

  // policy: standard IM calls use mcp-tool-ask regardless of a service-side account model.
  it.each(['wechat', 'feishu'] as const)('standard %s reviews a local MCP call without account authorization', async (lane) => {
    const r = await evaluateToolCallGate(base({
      lane,
      remoteContext: remoteContext({ source: lane }),
      toolName: 'mcp_example_fetch_url',
      toolInput: { url: 'https://example.com' },
      mcpEntry: mcpEntry(),
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard', rules: DEFAULT_POLICY_RULES }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } }
    }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'mcp-tool-ask', answerer: 'agent' })
  })

  // policy: im-standard-v2 delegates verified public MCP reads to the approval agent in both IM lanes.
  it.each(['wechat', 'feishu'] as const)('standard %s sends verified public MCP reads to the approval agent', async (lane) => {
    const r = await evaluateToolCallGate(base({
      lane,
      remoteContext: remoteContext({ source: lane }),
      toolName: 'mcp_example_search',
      toolInput: { query: 'public documentation' },
      mcpQuerySource: 'public',
      mcpAccountAuthorization: 'authorized',
      mcpEntry: mcpEntry({ originalName: 'search', annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: { type: 'object', required: ['query'] } }),
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard', rules: DEFAULT_POLICY_RULES }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } }
    }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-mcp-public-read-review', answerer: 'agent' })
  })

  it('unknown MCP capability without a trusted descriptor cannot receive read-only treatment', async () => {
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_fetch_url',
      toolInput: { url: 'https://example.com/data' }
    }))
    expect(r.decision.type).toBe('require-confirm')
    expect(r.facts.actionClass).not.toBe('read')
    expect(r.facts.signals.some((signal) => signal.kind === 'mcp-readonly')).toBe(false)
  })

  it.each([
    ['local-sensitive query source', 'local-sensitive', 'authorized', 'require-confirm'],
    ['unknown query source', 'unknown', 'authorized', 'require-confirm'],
    ['unknown account permission', 'public', 'unknown', 'require-confirm'],
    ['legacy unauthorized account fact', 'public', 'unauthorized', 'require-confirm']
  ] as const)('does not auto-allow an annotated read with %s', async (_caseName, mcpQuerySource, mcpAccountAuthorization, expectedDecision) => {
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_search',
      toolInput: { query: 'account balance', account: 'acct-7' },
      mcpQuerySource,
      mcpAccountAuthorization,
      mcpEntry: mcpEntry({
        originalName: 'search',
        annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: { type: 'object', required: ['query', 'account'] }
      })
    }))
    expect(r.decision.type).toBe(expectedDecision)
    expect(r.facts.signals.some((signal) => signal.kind === 'mcp-readonly')).toBe(false)
  })

  it.each([
    ['missing required account', { query: 'balance' }],
    ['write destination', { query: 'balance', account: 'acct-7', destination: 'local-cache' }]
  ] as const)('does not auto-allow a read hint with %s', async (_caseName, toolInput) => {
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_search', toolInput,
      mcpQuerySource: 'public', mcpAccountAuthorization: 'authorized',
      mcpEntry: mcpEntry({ originalName: 'search', annotations: { readOnlyHint: true, destructiveHint: false },
        inputSchema: { type: 'object', required: ['query', 'account'] } })
    }))
    expect(r.decision.type).toBe('require-confirm')
    expect(r.facts.signals.some((signal) => signal.kind === 'mcp-readonly')).toBe(false)
  })

  it('secret 类入参（token）摘要只留键名不留值', async () => {
    const r = await evaluateToolCallGate(base({
      toolName: 'mcp_example_post',
      toolInput: { url: 'https://example.com', token: 'ghp_supersecret' },
      mcpEntry: mcpEntry({ originalName: 'post' })
    }))
    const sig = r.facts.signals.find((x) => x.kind === 'mcp-invocation')
    if (sig?.kind === 'mcp-invocation') {
      expect(sig.argsDigest).toContain('[REDACTED]')
      expect(sig.argsDigest).not.toContain('ghp_supersecret')
    }
  })
})

describe('evaluateToolCallGate', () => {
  it('missing target 的父目录不存在时在确认和自动审批前直接 deny', async () => {
    const root = await fs.realpath(await makeTempDir('write-gate-parent-missing-'))
    const fileAutoApproval = vi.fn(async () => ({ approve: true as const }))
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'write_file',
        toolInput: { path: path.join(root, 'new', 'nested', 'file.txt'), content: 'blocked' },
        fileAutoApproval
      }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'write-parent-directory-missing' })
      expect(gate.writePathFact).toBeUndefined()
      expect(fileAutoApproval).not.toHaveBeenCalled()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('policy.decision 审计携带 requestId/toolUseId 以关联执行期 veto', async () => {
    const audit = auditSink()
    const gate = await evaluateToolCallGate(base({
      requestId: 'audit-request',
      toolUseId: 'audit-tool-use',
      audit
    }))

    expect(gate.decision.type).toBe('auto-allow')
    expect(audit.events.find((event) => event.event === 'policy.decision')).toMatchObject({
      requestId: 'audit-request',
      toolUseId: 'audit-tool-use',
      toolName: 'read_file'
    })
  })

  it('策略决策审计对 Shell 路径只记录路径分区，不记录原路径', async () => {
    const root = await fs.realpath(await makeTempDir('shell-audit-root-'))
    const outside = await fs.realpath(await makeTempDir('shell-audit-outside-'))
    const secretPath = path.join(outside, 'private-token.txt')
    const audit = auditSink()
    await fs.writeFile(secretPath, 'audit fixture')
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'run_shell',
        toolInput: { command: outsideReadCommand(secretPath) },
        audit,
        runShellPrecheck: async () => ({ ok: true, analysis: { verdict: 'allow' } as never, legacyAutoAllowEligible: true, legacyPolicy: { permissionDecision: 'allow', trustedCacheKeys: [] }, hints: {} as never })
      }))

      expect(gate.facts.signals).toContainEqual({ kind: 'command-effect', effect: process.platform === 'win32' ? 'unknown' : 'read-only' })
      expect(audit.events.find((event) => event.event === 'policy.decision')?.pathZones).toContain('outside-workdir')
      expect(JSON.stringify(audit.events)).not.toContain(secretPath)
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('桌面与远程写 gate 均拒绝 outside symlink 和 hardlink 目标', async () => {
    const workDir = await fs.realpath(await makeTempDir('write-link-matrix-work-'))
    const outside = await fs.realpath(await makeTempDir('write-link-matrix-outside-'))
    const external = path.join(outside, 'external.txt')
    const outsideSymlink = path.join(workDir, 'outside-link.txt')
    const hardlink = path.join(workDir, 'hardlink.txt')
    await fs.writeFile(external, 'protected')
    try {
      await fs.symlink(external, outsideSymlink)
      await fs.link(external, hardlink)
      for (const lane of ['desktop', 'feishu', 'wechat'] as const) {
        for (const target of [outsideSymlink, hardlink]) {
          const gate = await evaluateToolCallGate(base({
            lane,
            ...(lane === 'desktop' ? {} : { remoteContext: remoteContext({ source: lane }) }),
            workDir,
            userDataDir: path.join(workDir, '.userdata'),
            toolName: 'write_file',
            toolInput: { path: target, content: 'must not overwrite' }
          }))

          expect(gate.writePathFact?.targetKind).toBe(target === outsideSymlink ? 'symlink' : 'hardlink')
          expect(gate.decision.type).toBe('deny')
          expect(gate.decision.ruleId).toBe(lane !== 'desktop' && target === outsideSymlink ? 'remote-outside-write-deny' : 'write-target-unsupported-deny')
          expect(gate.writeExecutionPermit).toBeUndefined()
        }
      }
      expect(await fs.readFile(external, 'utf8')).toBe('protected')
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each(['read_file', 'grep'] as const)('%s 使用 desktop strict/custom 的生效读取规则，而非固定 zone 决策', async (toolName) => {
    const root = await fs.realpath(await makeTempDir('read-policy-root-'))
    const outside = await fs.realpath(await makeTempDir('read-policy-outside-'))
    const targets = [
      { zone: 'workdir-normal' as const, path: path.join(root, 'note.txt'), ruleId: 'read-target-workdir-allow' },
      { zone: 'outside-workdir' as const, path: path.join(outside, 'note.txt'), ruleId: 'path-outside-readonly-allow' }
    ]
    await Promise.all(targets.map((target) => fs.writeFile(target.path, 'needle')))
    const db = openDb()
    try {
      const store = new PolicyRuleStore(getDbConnection(db))
      for (const target of targets) {
        const makeInput = () => toolName === 'grep' ? { pattern: 'needle', path: target.path } : { path: target.path }
        const common = { appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName, toolInput: makeInput() }
        writePolicyPackages(db, { desktop: 'standard', wechat: 'standard', feishu: 'standard', automation: 'standard' })
        const standard = await evaluateToolCallGate(base(common))
        expect(standard.readPathFact?.zone).toBe(target.zone)
        expect(standard.decision).toMatchObject({ type: 'auto-allow', ruleId: target.ruleId })
        expect(standard.readExecutionPermit).toBeDefined()
        expect(standard.readExecutionPermit).toMatchObject({ schemaVersion: 'execution-subject-v1', subjectDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), decisionId: standard.policyDecision?.decisionId, policyDependencyFingerprint: standard.policyDecision?.dependencyFingerprint })

        writePolicyPackages(db, { desktop: 'strict', wechat: 'standard', feishu: 'standard', automation: 'standard' })
        const strictRegistry = new ReadConfirmationRegistry()
        const strictRequestId = `strict-${toolName}-${target.zone}`
        const strictToolUseId = `strict-tool-${toolName}-${target.zone}`
        const strict = await evaluateToolCallGate(base({ ...common, requestId: strictRequestId, toolUseId: strictToolUseId, readConfirmationRegistry: strictRegistry }))
        expect(strict.decision).toMatchObject({ type: 'require-confirm', ruleId: `scope-strict-${target.ruleId}`, answerer: 'user' })
        expect(strict.readExecutionPermit).toBeUndefined()
        expect(finalizeReadConfirmation({
          toolName, toolInput: makeInput(), requestId: strictRequestId, toolUseId: strictToolUseId,
          outcome: 'approved', answerer: 'user', readPathFact: strict.readPathFact,
          approvedTargets: strict.readTargetMapping
        }, strictRegistry)?.targets[0]).toMatchObject({ normalizedPath: target.path, decisionRuleId: `scope-strict-${target.ruleId}` })

        writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
        const registry = new ReadConfirmationRegistry()
        const requestId = `custom-ask-${toolName}-${target.zone}`
        const toolUseId = `custom-ask-tool-${toolName}-${target.zone}`
        store.setOverride({ ruleId: target.ruleId, action: 'ask', params: {} })
        const customAsk = await evaluateToolCallGate(base({ ...common, requestId, toolUseId, readConfirmationRegistry: registry }))
        expect(customAsk.decision).toMatchObject({ type: 'require-confirm', ruleId: target.ruleId, answerer: 'user' })
        expect(customAsk.readExecutionPermit).toBeUndefined()
        const confirmedPermit = finalizeReadConfirmation({
          toolName, toolInput: makeInput(), requestId, toolUseId, outcome: 'approved', answerer: 'user',
          readPathFact: customAsk.readPathFact, approvedTargets: customAsk.readTargetMapping
        }, registry)
        expect(confirmedPermit?.targets[0]).toMatchObject({ normalizedPath: target.path, decisionRuleId: target.ruleId })

        store.setOverride({ ruleId: target.ruleId, action: 'deny', params: {} })
        const customDeny = await evaluateToolCallGate(base(common))
        expect(customDeny.decision).toMatchObject({ type: 'deny', ruleId: target.ruleId })
        expect(customDeny.readExecutionPermit).toBeUndefined()
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('list_directory 使用同一生效规则并把 direct-entries 许可绑定到目录事实', async () => {
    const root = await fs.realpath(await makeTempDir('list-directory-policy-root-'))
    const targetDir = path.join(root, 'target')
    await fs.mkdir(targetDir)
    const db = openDb()
    const registry = new ReadConfirmationRegistry()
    const requestId = 'list-policy-req'
    const toolUseId = 'list-policy-tool'
    const input = { path: 'target' }
    try {
      const standard = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'list_directory', toolInput: input
      }))
      expect(standard.readPathFact).toMatchObject({ normalizedPath: targetDir, zone: 'workdir-normal', targetKind: 'directory', scope: 'direct-entries-snapshot' })
      expect(standard.decision).toMatchObject({ type: 'auto-allow', ruleId: 'read-target-workdir-allow' })
      expect(standard.readExecutionPermit).toMatchObject({ toolName: 'list_directory', targets: [{ normalizedPath: targetDir, scope: 'direct-entries' }] })

      writePolicyPackages(db, { desktop: 'strict', wechat: 'standard', feishu: 'standard', automation: 'standard' })
      const readdir = vi.spyOn(fs, 'readdir')
      const strict = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'list_directory', toolInput: input, requestId, toolUseId, readConfirmationRegistry: registry
      }))
      expect(strict.decision).toMatchObject({ type: 'require-confirm', ruleId: 'scope-strict-read-target-workdir-allow', answerer: 'user' })
      expect(strict.readExecutionPermit).toBeUndefined()
      expect(readdir).not.toHaveBeenCalled()
      readdir.mockRestore()
      const strictPermit = finalizeReadConfirmation({
        toolName: 'list_directory', toolInput: input, requestId, toolUseId, outcome: 'approved', answerer: 'user',
        readPathFact: strict.readPathFact, approvedTargets: strict.readTargetMapping
      }, registry)
      expect(strictPermit?.targets[0]).toMatchObject({ scope: 'direct-entries', targetKind: 'directory' })

      writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
      const store = new PolicyRuleStore(getDbConnection(db))
      const customRegistry = new ReadConfirmationRegistry()
      const customRequestId = 'list-policy-custom-ask-req'
      const customToolUseId = 'list-policy-custom-ask-tool'
      store.setOverride({ ruleId: 'read-target-workdir-allow', action: 'ask', params: {} })
      const customAsk = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'list_directory', toolInput: input, requestId: customRequestId, toolUseId: customToolUseId,
        readConfirmationRegistry: customRegistry
      }))
      expect(customAsk.decision).toMatchObject({ type: 'require-confirm', ruleId: 'read-target-workdir-allow', answerer: 'user' })
      expect(customAsk.readExecutionPermit).toBeUndefined()
      expect(finalizeReadConfirmation({
        toolName: 'list_directory', toolInput: input, requestId: customRequestId, toolUseId: customToolUseId,
        outcome: 'approved', answerer: 'user', readPathFact: customAsk.readPathFact,
        approvedTargets: customAsk.readTargetMapping
      }, customRegistry)?.targets[0]).toMatchObject({ scope: 'direct-entries', targetKind: 'directory' })
      store.setOverride({ ruleId: 'read-target-workdir-allow', action: 'deny', params: {} })
      const customDeny = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'list_directory', toolInput: input
      }))
      expect(customDeny.decision).toMatchObject({ type: 'deny', ruleId: 'read-target-workdir-allow' })
      expect(customDeny.readExecutionPermit).toBeUndefined()

      const wrongKind = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: { path: 'missing' } }))
      expect(wrongKind.decision.type).toBe('deny')
      expect(wrongKind.readExecutionPermit).toBeUndefined()
      const fileTarget = path.join(root, 'not-a-directory.txt')
      await fs.writeFile(fileTarget, 'file')
      const fileKind = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: { path: fileTarget } }))
      expect(fileKind.decision).toMatchObject({ type: 'deny', ruleId: 'directory-read-target-unsupported' })
      expect(fileKind.readExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('list_directory symlink 事实解析最终目录并在许可中限定浅层枚举', async () => {
    const root = await fs.realpath(await makeTempDir('list-directory-symlink-root-'))
    const outside = await fs.realpath(await makeTempDir('list-directory-symlink-outside-'))
    const targetDir = path.join(outside, 'actual')
    const link = path.join(root, 'link')
    await fs.mkdir(targetDir)
    await fs.symlink(targetDir, link, 'dir')
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: { path: link }
      }))
      expect(gate.readPathFact).toMatchObject({ normalizedPath: targetDir, zone: 'outside-workdir', targetKind: 'symlink', resolvedKind: 'directory', scope: 'direct-entries-snapshot' })
      expect(gate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'path-outside-readonly-allow' })
      expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ normalizedPath: targetDir, targetKind: 'directory', scope: 'direct-entries' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each(['read_file', 'grep', 'list_directory'] as const)('%s 的敏感目标仍由 locked 真人确认规则优先裁决', async (toolName) => {
    const root = await fs.realpath(await makeTempDir('read-policy-sensitive-root-'))
    const userDataDir = path.join(root, '.userdata')
    await fs.mkdir(userDataDir)
    const targetFile = path.join(userDataDir, 'secret.txt')
    await fs.writeFile(targetFile, 'secret')
    const db = openDb()
    writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    new PolicyRuleStore(getDbConnection(db)).setOverride({ ruleId: 'read-target-workdir-allow', action: 'deny', params: {} })
    const registry = new ReadConfirmationRegistry()
    const requestId = `sensitive-${toolName}-req`
    const toolUseId = `sensitive-${toolName}-tool`
    try {
      const toolInput = toolName === 'list_directory'
        ? { path: userDataDir }
        : toolName === 'grep'
          ? { path: targetFile, pattern: 'secret' }
          : { path: targetFile }
      const gate = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir, toolName, toolInput, requestId, toolUseId, readConfirmationRegistry: registry
      }))
      expect(gate.readPathFact?.zone).toBe('sensitive-file')
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-sensitive-read-confirm', answerer: 'user' })
      expect(gate.readExecutionPermit).toBeUndefined()
      if (toolName === 'list_directory') {
        expect(finalizeReadConfirmation({
          toolName, toolInput, requestId, toolUseId, outcome: 'approved', answerer: 'user',
          readPathFact: gate.readPathFact, approvedTargets: gate.readTargetMapping
        }, registry)?.targets[0]).toMatchObject({ scope: 'direct-entries', targetKind: 'directory', zone: 'sensitive-file' })
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.each(['read_file', 'grep', 'list_directory'] as const)('%s 的系统目录目标不可被 custom 普通路径规则放宽', async (toolName) => {
    const root = await fs.realpath(await makeTempDir('read-policy-system-root-'))
    const windowsRoot = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
    const systemDir = process.platform === 'win32' ? path.join(windowsRoot, 'System32') : '/etc'
    const systemFile = process.platform === 'win32' ? path.join(windowsRoot, 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts'
    try {
      await fs.access(systemDir)
      await fs.access(systemFile)
    } catch {
      await fs.rm(root, { recursive: true, force: true })
      return
    }
    const db = openDb()
    writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    new PolicyRuleStore(getDbConnection(db)).setOverride({ ruleId: 'path-outside-readonly-allow', action: 'deny', params: {} })
    const registry = new ReadConfirmationRegistry()
    const requestId = `system-${toolName}-req`
    const toolUseId = `system-${toolName}-tool`
    try {
      const toolInput = toolName === 'list_directory'
        ? { path: systemDir }
        : toolName === 'grep'
          ? { path: systemFile, pattern: 'root' }
          : { path: systemFile }
      const gate = await evaluateToolCallGate(base({
        appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName, toolInput, requestId, toolUseId, readConfirmationRegistry: registry
      }))
      // Windows 系统目录会命中内置敏感前缀；POSIX /etc 归为 system-dir。两种分类都由锁定的逐次确认规则保护。
      const isWindowsSensitiveRoot = process.platform === 'win32'
      const expectedZone = isWindowsSensitiveRoot ? 'sensitive-file' : 'system-dir'
      const expectedRuleId = isWindowsSensitiveRoot ? 'path-sensitive-read-confirm' : 'path-system-dir-ask'
      expect(gate.readPathFact?.zone).toBe(expectedZone)
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: expectedRuleId, answerer: 'user' })
      expect(gate.readExecutionPermit).toBeUndefined()
      if (toolName === 'list_directory') {
        expect(finalizeReadConfirmation({ toolName, toolInput, requestId, toolUseId, outcome: 'approved', answerer: 'user', readPathFact: gate.readPathFact, approvedTargets: gate.readTargetMapping }, registry)?.targets[0]).toMatchObject({ scope: 'direct-entries', targetKind: 'directory', zone: expectedZone })
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.each(['/System/Library/CoreServices/SystemVersion.plist', '/Library/Preferences/com.apple.test.plist'])(
    '桌面对 macOS 系统路径 %s 要求真人确认', async (systemPath) => {
      const gate = await evaluateToolCallGate(base({ toolName: 'read_file', toolInput: { path: systemPath } }))
      expect(gate.readPathFact?.zone).toBe('system-dir')
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-system-dir-ask', answerer: 'user' })
      expect(gate.readExecutionPermit).toBeUndefined()
    }
  )

  it.each(['desktop', 'automation'] as const)('macOS /var/log 经 realpath 后在 %s lane 保持系统目录边界', async (lane) => {
    if (process.platform !== 'darwin') return
    const root = await fs.realpath(await makeTempDir('read-policy-var-root-'))
    try {
      const gate = await evaluateToolCallGate(base({
        lane, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'list_directory', toolInput: { path: '/var/log' }
      }))
      expect(gate.readPathFact?.normalizedPath).toBe(await fs.realpath('/var/log'))
      expect(gate.readPathFact?.zone).toBe('system-dir')
      if (lane === 'desktop') expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-system-dir-ask', answerer: 'user' })
      else expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'automation-system-dir-deny' })
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('list_directory 工作目录外目标服从 standard/strict/custom 规则且确认许可保持单层范围', async () => {
    const root = await fs.realpath(await makeTempDir('list-directory-outside-root-'))
    const outside = await fs.realpath(await makeTempDir('list-directory-outside-target-'))
    const db = openDb()
    const input = { path: outside }
    const requestId = 'list-outside-req'
    const toolUseId = 'list-outside-tool'
    const registry = new ReadConfirmationRegistry()
    try {
      const standard = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: input }))
      expect(standard.readPathFact?.zone).toBe('outside-workdir')
      expect(standard.decision).toMatchObject({ type: 'auto-allow', ruleId: 'path-outside-readonly-allow' })
      expect(standard.readExecutionPermit?.targets[0]).toMatchObject({ scope: 'direct-entries', zone: 'outside-workdir' })

      writePolicyPackages(db, { desktop: 'strict', wechat: 'standard', feishu: 'standard', automation: 'standard' })
      const strict = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: input, requestId, toolUseId, readConfirmationRegistry: registry }))
      expect(strict.decision).toMatchObject({ type: 'require-confirm', ruleId: 'scope-strict-path-outside-readonly-allow', answerer: 'user' })
      expect(strict.readExecutionPermit).toBeUndefined()

      writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
      const store = new PolicyRuleStore(getDbConnection(db))
      store.setOverride({ ruleId: 'path-outside-readonly-allow', action: 'ask', params: {} })
      const customAsk = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: input, requestId: 'list-outside-custom-ask', toolUseId: 'list-outside-custom-ask-tool', readConfirmationRegistry: registry }))
      expect(customAsk.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-outside-readonly-allow', answerer: 'user' })
      const permit = finalizeReadConfirmation({ toolName: 'list_directory', toolInput: input, requestId: 'list-outside-custom-ask', toolUseId: 'list-outside-custom-ask-tool', outcome: 'approved', answerer: 'user', readPathFact: customAsk.readPathFact, approvedTargets: customAsk.readTargetMapping }, registry)
      expect(permit?.targets[0]).toMatchObject({ zone: 'outside-workdir', scope: 'direct-entries' })
      store.setOverride({ ruleId: 'path-outside-readonly-allow', action: 'deny', params: {} })
      const customDeny = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'list_directory', toolInput: input }))
      expect(customDeny.decision).toMatchObject({ type: 'deny', ruleId: 'path-outside-readonly-allow' })
      expect(customDeny.readExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each(['wechat', 'feishu', 'automation'] as const)('三种读取工具的工作目录外目标在 %s lane 被 locked 规则拒绝', async (lane) => {
    const root = await fs.realpath(await makeTempDir('list-directory-remote-root-'))
    const outside = await fs.realpath(await makeTempDir('list-directory-remote-outside-'))
    const file = path.join(outside, 'note.txt')
    await fs.writeFile(file, 'needle')
    try {
      for (const toolName of ['read_file', 'grep', 'list_directory'] as const) {
        const toolInput = toolName === 'list_directory'
          ? { path: outside }
          : toolName === 'grep'
            ? { path: file, pattern: 'needle' }
            : { path: file }
        const gate = await evaluateToolCallGate(base({
          lane, workDir: root, userDataDir: path.join(root, '.userdata'), toolName, toolInput
        }))
        expect(gate.readPathFact?.zone).toBe('outside-workdir')
        expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-read-deny' })
        expect(gate.readExecutionPermit).toBeUndefined()
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each(['wechat', 'feishu', 'automation'] as const)('%s lane 对 workDir 内目录/省略路径 grep 放行并签 subtree permit（AC-27b/AC-27c，§3.3/§3.3b）', async (lane) => {
    const root = await fs.realpath(await makeTempDir('grep-directory-boundary-'))
    try {
      await fs.writeFile(path.join(root, 'note.txt'), 'needle')
      for (const toolInput of [{ pattern: 'needle', path: '.' }, { pattern: 'needle' }]) {
        const gate = await evaluateToolCallGate(base({ lane, workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'grep', toolInput, ...(lane === 'automation' ? { taskAccessPermissions: automationToolPermission('grep', root) } : {}) }))
        expect(gate.readPathFact?.targetKind).toBe('directory')
        expect(gate.decision.type).toBe('auto-allow')
        expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ targetKind: 'directory', scope: 'subtree' })
      }
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it.each(['wechat', 'feishu', 'automation'] as const)('大小写不同的 POSIX 目录外目标在 %s lane 对三种读取工具触发 locked 拒绝', async (lane) => {
    const parent = await fs.realpath(await makeTempDir('case-sensitive-read-'))
    const workDir = path.join(parent, 'Work')
    const outside = path.join(parent, 'work')
    try {
      await fs.mkdir(workDir)
      try { await fs.mkdir(outside) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
        throw error
      }
      const file = path.join(outside, 'secret.txt')
      await fs.writeFile(file, 'needle')
      for (const toolName of ['read_file', 'grep', 'list_directory'] as const) {
        const toolInput = toolName === 'list_directory'
          ? { path: outside }
          : toolName === 'grep'
            ? { path: file, pattern: 'needle' }
            : { path: file }
        const gate = await evaluateToolCallGate(base({
          lane, workDir, userDataDir: path.join(parent, 'user-data'), toolName, toolInput
        }))
        expect(gate.readPathFact?.zone).toBe('outside-workdir')
        expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-read-deny' })
        expect(gate.readExecutionPermit).toBeUndefined()
      }
    } finally {
      await fs.rm(parent, { recursive: true, force: true })
    }
  })

  it('桌面 read_file：默认表 read → auto-allow，落 policy.decision 审计', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({ audit }))
    expect(r.decision.type).toBe('auto-allow')
    const ev = audit.events.find((e) => e.event === 'policy.decision')
    expect(ev).toBeTruthy()
    expect(ev!.lane).toBe('desktop')
    expect(ev!.decision).toBe('auto-allow')
    // P0-4 归因收窄：policy.decision 发生在询问之前，此刻不存在回答者，actor 保持 system
    expect(ev!.actor).toBe('system')
  })

  it('写入快通道拒绝原因进入 file.auto-approve 安全审计', async () => {
    const root = await fs.realpath(await makeTempDir('write-audit-'))
    const audit = auditSink()
    try {
      await evaluateToolCallGate(base({
        audit,
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'write_file',
        toolInput: { path: 'ordinary.txt', content: 'hello' },
        fileAutoApproval: async () => ({ approve: false, reason: 'oversize fixture', reasonCode: 'oversize' })
      }))
      expect(audit.events.find((event) => event.event === 'file.auto-approve')).toMatchObject({
        autoApproveOutcome: 'fallback',
        autoApproveReasonCode: 'oversize',
        reason: 'oversize fixture'
      })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V1 auto-allow 显式返回 approvedFactIds 并绑定策略规则', async () => {
    const gate = await evaluateToolCallGate(base({ requestId: 'approval-map-req', toolUseId: 'approval-map-tool', toolInput: { path: 'a.txt' } }))
    const factId = `fact-${gate.readPathFact?.normalizedPath}`
    expect(gate.approvedFactIds).toEqual([{ factId, decisionRuleId: 'read-target-workdir-allow' }])
    expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ factId, decisionRuleId: 'read-target-workdir-allow' })
  })

  it('V2 写入 gate 先生成写目标事实，越界授权由标准档策略规则交给 Agent', async () => {
    const root = await fs.realpath(await makeTempDir('write-gate-root-'))
    const outside = await fs.realpath(await makeTempDir('write-gate-outside-'))
    const fileAutoApproval = vi.fn(async () => ({ approve: true as const }))
    try {
      const target = path.join(outside, 'new.txt')
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'write_file',
        toolInput: { path: target, content: 'new' },
        fileAutoApproval
      }))

      expect(gate.writePathFact).toMatchObject({ normalizedPath: target, zone: 'outside-workdir', targetKind: 'missing', parentReal: outside })
      expect(gate.facts.signals).toContainEqual({ kind: 'path-target', path: target, zone: 'outside-workdir' })
      expect(fileAutoApproval).toHaveBeenCalledWith(expect.objectContaining({ writePathFact: gate.writePathFact }))
      expect(gate.fileAutoApproved).toBe(false)
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'write-outside-standard-review', answerer: 'agent' })
      expect(gate.autoApproveFallback?.reasonCode).toBe('outside_workdir')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('V2 工作目录外写入在策略前不读取旧决策缓存', async () => {
    const root = await fs.realpath(await makeTempDir('write-cache-root-'))
    const outside = await fs.realpath(await makeTempDir('write-cache-outside-'))
    const lookup = vi.fn(() => ({ decision: 'allow', ruleId: 'stale-allow' } as never))
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'write_file',
        toolInput: { path: path.join(outside, 'new.txt'), content: 'new' },
        decisionCache: { lookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 },
        fileAutoApproval: async () => ({ approve: false as const, reason: 'outside', reasonCode: 'outside_workdir' })
      }))
      expect(lookup).not.toHaveBeenCalled()
      expect(gate.decision.type).toBe('require-confirm')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('V2 缺少写入路径按输入错误终局拒绝，不伪装成敏感路径确认', async () => {
    const fileAutoApproval = vi.fn(async () => ({ approve: false as const, reason: 'missing', reasonCode: 'invalid_path' as const }))
    const gate = await evaluateToolCallGate(base({
      toolName: 'write_file', toolInput: { content: 'x' }, fileAutoApproval
    }))
    expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'write-path-input-invalid' })
    expect(gate.autoApproveFallback).toMatchObject({ reasonCode: 'invalid_path' })
    expect(fileAutoApproval).toHaveBeenCalledTimes(1)
  })

  // 依赖真实 symlink 的用例以能力探测保护：win32 非特权进程 fs.symlink 直接 EPERM（无
  // SeCreateSymbolicLinkPrivilege）；安全语义由下方 mock 通路用例在 win32 覆盖，Linux CI/特权环境真跑。
  it.skipIf(!canCreateSymlinks())('V2 symlink 写目标产出事实后由 gate 拒绝，不进入确认', async () => {
    const root = await fs.realpath(await makeTempDir('write-link-gate-root-'))
    try {
      const target = path.join(root, 'target.txt')
      const link = path.join(root, 'link.txt')
      await fs.writeFile(target, 'protected')
      await fs.symlink(target, link)
      const lookup = vi.fn(() => null)
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'write_file', toolInput: { path: link, content: 'replace' }, decisionCache: { lookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 } }))
      expect(gate.writePathFact?.targetKind).toBe('symlink')
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'write-target-unsupported-deny' })
      expect(lookup).not.toHaveBeenCalled()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('mock 通路：lstat 报 symlink 的写目标产 symlink 事实并由 gate 拒绝（win32 无特权平台的安全语义锚）', async () => {
    const root = await fs.realpath(await makeTempDir('write-link-gate-mock-'))
    const link = path.join(root, 'link.txt')
    const outsideReal = path.resolve(root, '..', 'mock-gate-outside.txt')
    await fs.writeFile(link, 'protected')
    const originalLstat = fs.lstat.bind(fs)
    const originalRealpath = fs.realpath.bind(fs)
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...args) => {
      if (String(target) === link) {
        const real = await originalLstat(target, ...args)
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
          dev: real.dev, ino: real.ino, mode: real.mode, size: real.size, mtimeMs: real.mtimeMs, nlink: real.nlink
        } as never
      }
      return originalLstat(target, ...args)
    })
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async (target, ...args) => {
      if (String(target) === link) return outsideReal
      return originalRealpath(target, ...args)
    })
    try {
      const lookup = vi.fn(() => null)
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'write_file', toolInput: { path: link, content: 'replace' }, decisionCache: { lookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 } }))
      expect(gate.writePathFact?.targetKind).toBe('symlink')
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'write-target-unsupported-deny' })
      expect(lookup).not.toHaveBeenCalled()
    } finally {
      lstatSpy.mockRestore()
      realpathSpy.mockRestore()
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V3 run_shell 将单次分析中的路径事实交给 locked 策略确认', async () => {
    const root = await fs.realpath(await makeTempDir('shell-facts-root-'))
    try {
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_shell', toolInput: { command: systemFileCommand() } }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'path-target', zone: 'system-dir' }))
      expect(gate.facts.signals).toContainEqual({ kind: 'command-effect', effect: process.platform === 'win32' ? 'unknown' : 'read-only' })
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'shell-system-dir-confirm', answerer: 'user' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('run_shell gate 只分析一次，并把同一个分析对象交给预检', async () => {
    const analyzeSpy = vi.spyOn(shellAnalyzer, 'analyzeShellCommand')
    const precheck = vi.fn(async ({ analysis }: { analysis?: Awaited<ReturnType<typeof shellAnalyzer.analyzeShellCommand>> }) => ({
      ok: true as const,
      analysis: analysis!,
      legacyAutoAllowEligible: false,
      legacyPolicy: { permissionDecision: 'ask', trustedCacheKeys: [] },
      hints: { requiresRiskAck: false, outsideWorkDirRisk: false, warnings: [] }
    }))
    const gate = await evaluateToolCallGate(base({
      toolName: 'run_shell', toolInput: { command: systemFileCommand() }, runShellPrecheck: precheck as never
    }))
    expect(analyzeSpy).toHaveBeenCalledTimes(1)
    expect(precheck).toHaveBeenCalledTimes(1)
    expect(precheck.mock.calls[0]?.[0].analysis).toBe(gate.shellPrecheck?.analysis)
    expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'shell-system-dir-confirm', answerer: 'user' })
  })

  it('Python 脚本 gate 只构建一次 IR 并向内容与路径提取器复用', async () => {
    await scriptParserService.ensureInitialized()
    const parseSpy = vi.spyOn(scriptParserService, 'parse')
    const gate = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code: 'print("hello")' } }))
    expect(parseSpy).toHaveBeenCalledTimes(1)
    expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction', completeness: 'complete', dynamicAccess: false, contentDigest: expect.any(String) }))
    expect(gate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'script-clean-allow-desktop' })
    const binding = gate.facts.signals.find((signal) => signal.kind === 'script-path-extraction')
    expect(binding).toMatchObject({ parametersDigest: expect.any(String), environmentDigest: expect.any(String) })
    expect(gate.facts.extractorVersion).toEqual(expect.any(String))
  })

  it('内置 open 的默认 opener 与 opener=None 保持完整放行', async () => {
    for (const code of ['with open("x") as f:\n    pass', 'with open("x", opener=None) as f:\n    pass']) {
      const result = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code } }))
      expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'complete' }))
      expect(result.decision).toMatchObject({ type: 'auto-allow', ruleId: 'script-clean-allow-desktop' })
    }
  })

  it('open 能力别名保留文件写拒绝与 opener 回调的无记忆确认', async () => {
    await scriptParserService.ensureInitialized()
    const db = openDb()
    const root = await fs.realpath(await makeTempDir('script-open-capability-alias-'))
    try {
      const writeAliases = [
        'open("/etc/example", "w")',
        'f = open\nf("/etc/example", "w")',
        'f = g = open\ng("/etc/example", "w")',
        'import builtins\nf = builtins.open\nf("/etc/example", "w")',
        'from builtins import open as f\nf("/etc/example", "w")'
      ]
      for (const [index, code] of writeAliases.entries()) {
        const cache = new SqliteDecisionCache(getDbConnection(db))
        const lookup = vi.spyOn(cache, 'lookup')
        const record = vi.spyOn(cache, 'record')
        const result = await evaluateToolCallGate(base({ appDb: db, lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }),
          imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } },
          workDir: root, userDataDir: path.join(root, '.userdata'), sessionId: `open-alias-write-${index}`,
          lanePackage: 'standard', toolName: 'run_script', toolInput: { code }, decisionCache: cache }))
        expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', findings: expect.arrayContaining([
          expect.objectContaining({ pattern: 'A7', evidence: expect.objectContaining({ kind: 'write-path', rawPath: '/etc/example', pathClass: 'absolute' }) })
        ]) }))
        expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'script-dangerous-deny' })
        expect(lookup).not.toHaveBeenCalled()
        expect(record).not.toHaveBeenCalled()
      }

      const openerCache = new SqliteDecisionCache(getDbConnection(db))
      const openerLookup = vi.spyOn(openerCache, 'lookup')
      const openerRecord = vi.spyOn(openerCache, 'record')
      const openerArgs = base({ appDb: db, lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }),
        imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } },
        workDir: root, userDataDir: path.join(root, '.userdata'), sessionId: 'open-alias-opener',
        lanePackage: 'standard', toolName: 'run_script',
        toolInput: { code: 'from external_module import opener\nf = open\nf("x", opener=opener)' }, decisionCache: openerCache })
      const first = await evaluateToolCallGate(openerArgs)
      expect(first.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial' }))
      expect(first.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
      const second = await evaluateToolCallGate(openerArgs)
      expect(second.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
      expect(openerLookup).not.toHaveBeenCalled()
      expect(openerRecord).not.toHaveBeenCalled()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('remote uncertainty requires user confirmation while complete clean analysis can auto-allow', async () => {
    const imPolicySnapshot = {
      domain: 'im' as const, policyBehaviorVersion: 'im-v1.6', revision: 1,
      snapshot: { remoteScriptRequiresConfirm: false }
    }
    const uncertain = await evaluateToolCallGate(base({
      lane: 'feishu', remoteContext: remoteContext(), imPolicySnapshot,
      toolName: 'run_script', toolInput: { code: "print('hi')()" }
    }))
    expect(uncertain.facts.signals).not.toContainEqual({ kind: 'script-uncertified' })
    expect(uncertain.facts.signals.find((signal) => signal.kind === 'script-analysis')).toMatchObject({ coverage: 'partial',
      uncertainties: [expect.objectContaining({ kind: 'call-target-unresolved' })] })
    expect(uncertain.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-uncertified-ask-remote' })

    const certified = await evaluateToolCallGate(base({
      lane: 'feishu', remoteContext: remoteContext(), imPolicySnapshot,
      toolName: 'run_script', toolInput: { code: 'print("hello")' }
    }))
    expect(certified.facts.signals).not.toContainEqual({ kind: 'script-uncertified' })
    expect(certified.decision).toMatchObject({ type: 'auto-allow', ruleId: 'script-clean-certified-remote' })
  })

  it('locks all partial Python analysis at the desktop gate before an approval agent can receive it', async () => {
    const result = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code: 'value = obj[index]' }, lanePackage: 'standard' }))
    expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial' }))
    expect(result.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', disposition: 'human-required' })
    expect(result.decision.ruleId).toBe('script-analysis-uncertainty-confirm')
  })

  it.each([
    ['process child module', 'from multiprocessing.pool import Pool\nPool(2)', 'process-creation'],
    ['network child module', 'from xmlrpc.client import ServerProxy\nServerProxy("https://example.test").ping()', 'network-api'],
    ['nested setter', 'from external_module import obj\nif True:\n    obj.field = 1', 'partial'],
    ['aliased function entry', 'def f(x):\n    return x + 1\nf(1)\ng = f\ng(obj)', 'partial'],
    ['assert message', 'assert False, __import__("os").system("id")', 'partial'],
    ['raise cause', 'raise ValueError() from __import__("os").system("id")', 'partial'],
    ['parameter annotation', 'def f(x: __import__("os").system("id")): pass', 'partial'],
    ['return annotation', 'def f() -> __import__("os").system("id"): pass', 'partial'],
    ['f-string format', `f"{42:{__import__('os').system('id')}}"`, 'partial'],
    ['f-string dictionary', `f"{ {'x': __import__('os').system('id')} }"`, 'partial'],
    ['shadowed parameter', 'x = 1\ndef f(x):\n    return x + 1\nfrom external_module import obj\nf(obj)', 'partial'],
    ['branch rebind', 'from external_module import obj\nx = 1\nif True:\n    x = obj\nf"{x}"', 'partial'],
    ['loop rebind', 'from external_module import obj\nx = 1\nfor _ in [1]:\n    x = obj\nf"{x}"', 'partial'],
    ['mutable alias', 'from external_module import obj\na = [1]\nb = a\nb.append(obj)\nf"{a}"', 'partial'],
    ['set element hash', 'from external_module import obj\nvalue = {obj}', 'partial'],
    ['comprehension truthiness', 'from external_module import obj\n[i for i in [1] if obj]', 'partial'],
    ['set comprehension hash', 'from external_module import obj\n{obj for i in [1]}', 'partial'],
    ['dict comprehension key hash', 'from external_module import obj\n{obj: 1 for i in [1]}', 'partial'],
    ['unpack iteration', 'from external_module import obj\na, b = obj', 'partial'],
    ['chained unpack iteration', 'from external_module import obj\na = b, c = obj', 'partial'],
    ['annotation-only binding', 'from external_module import obj\nx = obj\nx: int\nf"{x}"', 'partial'],
    ['augmented assignment old receiver', 'from external_module import obj\nx = obj\nx += 1\nf"{x}"', 'partial'],
    ['lambda parameter shadowing', 'x = 1\nf = lambda x: x + 1\nfrom external_module import obj\nf(obj)', 'partial'],
    ['walrus block write', 'from external_module import obj\nx = 1\nif True:\n    (x := obj)\nf"{x}"', 'partial'],
    ['for else write', 'from external_module import obj\nx = 1\nfor _ in []:\n    pass\nelse:\n    x = obj\nf"{x}"', 'partial'],
    ['bare mutable argument call', 'from external_module import obj, mutate\na = [1]\nmutate(a, obj)\nf"{a}"', 'partial'],
    ['for loop carried state', 'from external_module import obj\nx = 1\nfor _ in [1, 2]:\n    f"{x}"\n    x = obj', 'partial'],
    ['while loop carried state', 'from external_module import obj\nx = 1\nwhile True:\n    f"{x}"\n    x = obj', 'partial'],
    ['wrapped mutable positional argument', 'from external_module import obj, mutate\na = [1]\nt = (a,)\nmutate(t, obj)\nf"{a}"', 'partial'],
    ['wrapped mutable literal argument', 'from external_module import obj, mutate\na = [1]\nmutate([a], obj)\nf"{a}"', 'partial'],
    ['wrapped mutable star argument', 'from external_module import obj, mutate\na = [1]\nt = (a,)\nmutate(*t, marker=obj)\nf"{a}"', 'partial'],
    ['wrapped mutable keyword argument', 'from external_module import obj, mutate\na = [1]\nmutate(value={"nested": (a,)}, marker=obj)\nf"{a}"', 'partial'],
    ['branch heap effect', 'from external_module import obj\na = [1]\nif True:\n    a.append(obj)\nf"{a}"', 'partial'],
    ['function heap effect', 'from external_module import obj\na = [1]\ndef change():\n    a.append(obj)\nchange()\nf"{a}"', 'partial'],
    ['callback heap effect', 'from external_module import obj\na = [1]\ndef key(x):\n    a.append(obj)\n    return 0\nsorted(a, key=key)\nf"{a}"', 'partial'],
    ['rebound builtin identity', 'from external_module import obj, factory\nprint = factory()\na = [1]\nprint(a, obj)\nf"{a}"', 'partial'],
    ['rebound builtin with no container argument', 'from external_module import obj, factory\nprint = factory()\na = [1]\nprint(obj)\nf"{a}"', 'partial'],
    ['nested mutable allocation', 'from external_module import obj, mutate\nt = ([1],)\nmutate(t, obj)\nf"{t}"', 'partial'],
    ['conditional mutable allocation', 'from external_module import obj, mutate\na = [1] if True else [2]\nmutate(a, obj)\nf"{a}"', 'partial'],
    ['binary mutable allocation', 'from external_module import obj, mutate\na = [1] + [2]\nmutate(a, obj)\nf"{a}"', 'partial'],
    ['while next condition carries rebound value', 'from external_module import obj\nx = 1\nwhile x:\n    x = obj', 'partial'],
    ['for transitive loop-carried read', 'from external_module import obj\nx = 1\ny = 1\nfor _ in [1, 2, 3]:\n    f"{x}"\n    x = y\n    y = obj', 'partial'],
    ['for transitive loop exit value', 'from external_module import obj\nx = 1\ny = 1\nfor _ in [1, 2]:\n    x = y\n    y = obj\nf"{x}"', 'partial'],
    ['for else overwrites body primitive', 'from external_module import obj\nx = 1\nfor _ in [1]:\n    x = 1\nelse:\n    x = obj\nf"{x}"', 'partial'],
    ['while transitive loop-carried read', 'from external_module import obj\nx = 1\ny = 1\nwhile True:\n    f"{x}"\n    x = y\n    y = obj', 'partial'],
    ['while import rebinding after numeric update', 'i = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x += 1\n    from external_module import x\n    i += 1', 'partial'],
    ['while aliased import rebinding after numeric update', 'from external_module import obj\ni = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x = x + 1\n    from external_module import obj as x\n    i += 1', 'partial'],
    ['while with-as rebinding after numeric update', 'from external_module import open\ni = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x += 1\n    with open("x") as x:\n        pass\n    i += 1', 'partial'],
    ['while walrus rebinding after numeric update', 'from external_module import obj\nx = 1\ni = 0\nwhile i < 2:\n    f"{x}"\n    x += 1\n    (x := obj)\n    i += 1', 'partial'],
    ['except alias shadows outer primitive', 'from external_module import Error\nx = 1\ntry:\n    raise Error()\nexcept Error as x:\n    f"{x}"', 'partial'],
    ['except alias invalidates after handler', 'x = 1\ntry:\n    raise ValueError()\nexcept ValueError as x:\n    pass\nf"{x}"', 'partial'],
    ['unknown range binding loses primitive iterable proof', 'from external_module import range\nx = 1\nfor x in range(1):\n    pass\nf"{x}"', 'partial'],
    ['unknown open binding loses file context proof', 'from external_module import open\nwith open("x") as x:\n    f"{x}"', 'partial'],
    ['open opener callback requires confirmation', 'from external_module import opener\nwith open("x", opener=opener) as f:\n    pass', 'partial'],
    ['open lambda callback requires confirmation', 'with open("x", opener=lambda path, flags: 1) as f:\n    pass', 'partial'],
    ['open keyword expansion requires confirmation', 'options = {}\nwith open("x", **options) as f:\n    pass', 'partial']
  ] as const)('真实 Gate 阻止 %s 获得 clean allow 或记忆档位', async (_name, code, expectedFact) => {
    for (const lane of ['desktop', 'feishu'] as const) {
      const lookup = vi.fn(() => null)
      const record = vi.fn(() => undefined)
      const result = await evaluateToolCallGate(base({ lane,
        ...(lane === 'feishu' ? { remoteContext: remoteContext({ source: 'feishu' }),
          imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } } } : {}),
        toolName: 'run_script', toolInput: { code }, lanePackage: 'standard',
        decisionCache: { lookup, record, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 } }))
      const analysis = result.facts.signals.find((signal) => signal.kind === 'script-analysis')
      if (expectedFact === 'partial') expect(analysis, `${lane}: ${_name}`).toMatchObject({ coverage: 'partial' })
      else expect(analysis, `${lane}: ${_name}`).toMatchObject({ findings: expect.arrayContaining([expect.objectContaining({ class: expectedFact })]) })
      expect(result.decision.type, `${lane}: ${_name}`).not.toBe('auto-allow')
      if (result.decision.type === 'require-confirm') expect(result.decision.memoryTiers, `${lane}: ${_name}`).toEqual([])
      expect(lookup, `${lane}: ${_name}`).not.toHaveBeenCalled()
      expect(record, `${lane}: ${_name}`).not.toHaveBeenCalled()
    }
  })

  it('remote 子模块网络调用命中 network deny，而不是不确定路径审批', async () => {
    const result = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }),
      toolName: 'run_script', toolInput: { code: 'from xmlrpc.client import ServerProxy\nServerProxy("https://example.test").ping()' } }))
    expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', findings: expect.arrayContaining([
      expect.objectContaining({ class: 'network-api' })
    ]) }))
    expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'script-network-deny-remote' })
  })

  it.each([
    'from external_module import obj\nsorted([1], key=lambda x, y=obj: y + 1)',
    'from external_module import obj\nvalue = [1]\nvalue[obj]',
    'items = [1]\nitems[0] = 2',
    'items = [1]\ndel items[0]',
    'from external_module import decorator\n@decorator\ndef f():\n    pass',
    'from external_module import decorator\n@decorator()\ndef f():\n    pass',
    'from external_module import decorator\n@decorator\nclass C:\n    pass',
    'from external_module import base\nclass C(base):\n    pass'
  ])('隐式行为反例跨交互渠道不可 clean allow: %s', async (code) => {
    for (const lane of ['desktop', 'feishu'] as const) {
      const result = await evaluateToolCallGate(base({ lane,
        ...(lane === 'feishu' ? { remoteContext: remoteContext({ source: 'feishu' }),
          imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } } } : {}),
        toolName: 'run_script', toolInput: { code }, lanePackage: 'standard' }))
      expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial' }))
      expect(result.decision.type).toBe('require-confirm')
      if (result.decision.type === 'require-confirm') {
        expect(result.decision.answerer).toBe('user')
        expect(result.decision.memoryTiers).toEqual([])
      }
    }
  })

  it('applies the version-pinned IM standard candidate map in the real policy gate', async () => {
    const legacy = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext(),
      toolName: 'browser', toolInput: { action: 'navigate', url: 'https://example.com' },
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-v1.6', pkg: 'standard',
        rules: loadEffectivePolicyRules(openDb(), 'feishu') }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: {} } }))
    expect(legacy.decision).toMatchObject({ type: 'require-confirm', ruleId: 'browser-navigate-ask-remote', answerer: 'user' })

    const current = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext(),
      toolName: 'browser', toolInput: { action: 'navigate', url: 'https://example.com' },
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard',
        rules: loadEffectivePolicyRules(openDb(), 'feishu') }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } } }))
    expect(current.decision).toMatchObject({ type: 'require-confirm', ruleId: 'browser-navigate-ask-remote', answerer: 'agent', disposition: 'auto-eligible' })
  })

  it.each(['wechat', 'feishu'] as const)('%s isolated v3 routes ordinary browser navigate/act to Agent and keeps dangerous act human', async (lane) => {
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    const remoteContextValue = remoteContext({ source: lane })
    const common = { lane, remoteContext: remoteContextValue, effectiveRules, imPolicySnapshot: snapshot,
      browserConfig: { allowRemoteSessions: true, navigateRequiresConfirm: true, actRequiresConfirm: true } as never }
    const navigate = await evaluateToolCallGate(base({ ...common, toolName: 'browser', toolInput: { action: 'navigate', mode: 'open', url: 'https://example.com' } }))
    const lowRiskAct = await evaluateToolCallGate(base({ ...common, toolName: 'browser', toolInput: { action: 'act', instruction: 'search public documentation' } }))
    const dangerousAct = await evaluateToolCallGate(base({ ...common, toolName: 'browser', toolInput: { action: 'act', instruction: 'submit payment' }, dangerAssessment: {
      dangerous: true, source: 'keyword', userReason: 'payment', consequence: 'money'
    } }))
    expect(navigate.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'browser-navigate-ask-remote' })
    expect(lowRiskAct.facts.signals).toContainEqual(expect.objectContaining({ kind: 'browser-action', sideEffect: 'read', completeness: 'complete' }))
    expect(lowRiskAct.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'browser-act-ask-remote' })
    expect(dangerousAct.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'im-browser-act-danger-human' })
  })

  it.each(['https://other.example/b', 'https://origin.example/b'])(
    'reasks for browser act when the current page changes to %s with session trust disabled', async (nextUrl) => {
    const input = { action: 'act', instruction: 'search public documentation' }
    let currentPageUrl = 'https://origin.example/a'
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const args = () => base({ lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }), toolName: 'browser', toolInput: input,
      requestId: 'browser-page-change', toolUseId: 'browser-act', currentPageUrl,
      browserConfig: { enabled: true, allowRemoteSessions: true, actSessionTrustEnabled: false } as never,
      imPolicySnapshot: snapshot, effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES }) })
    const policy = createAgentSdkSafetyPolicy({ resolveGateArgs: async () => args() })
    const binding = { requestId: 'browser-page-change', turnId: 'turn', invocationId: 'browser-page-change', toolCallId: 'browser-act', capabilityId: 'browser',
      inputSnapshotHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'), planDigest: 'plan', factsDigest: 'facts', authorizationVersion: 'a', phase: 'initial-compat' as const,
      capability: { state: 'known-authorized' as const, id: 'browser' } }
    expect(await policy.evaluate(binding)).toMatchObject({ kind: 'ask', answerer: 'agent' })
    markAgentSdkSafetyDecisionConfirmed(policy, binding, 'agent')
    currentPageUrl = nextUrl
    expect(await policy.evaluate({ ...binding, phase: 'recheck' })).toMatchObject({ kind: 'ask' })
    })

  it('routes only a new ordinary in-workspace IM write through the standard review candidate', async () => {
    const root = await fs.realpath(await makeTempDir('im-low-risk-create-'))
    const candidateDb = openDb()
      const imSnapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } }
      try {
      const makeArgs = (input: Record<string, unknown>, overrides: Partial<ToolCallGateArgs> = {}) => base({
        lane: 'feishu', remoteContext: remoteContext(), workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'write_file', toolInput: input,
        effectiveRules: overrides.effectiveRules ?? (overrides.imPolicySnapshot?.policyBehaviorVersion === 'im-v1.6'
          ? loadEffectivePolicyRules(candidateDb, 'feishu')
          : resolveImPolicyRulesForVersion({
            policyBehaviorVersion: overrides.imPolicySnapshot?.policyBehaviorVersion ?? imSnapshot.policyBehaviorVersion,
            pkg: overrides.lanePackage ?? 'standard', rules: loadEffectivePolicyRules(candidateDb, 'feishu') })),
        imPolicySnapshot: overrides.imPolicySnapshot ?? imSnapshot,
        ...overrides
      })
      const fresh = await evaluateToolCallGate(makeArgs({ path: 'new.md', content: 'draft' }))
      expect(fresh).toMatchObject({ decision: { type: 'require-confirm', ruleId: 'im-low-risk-create', answerer: 'agent', disposition: 'auto-eligible' },
        writePathFact: { targetKind: 'missing', zone: 'workdir-normal' } })
      const legacy = await evaluateToolCallGate(makeArgs({ path: 'legacy.md', content: 'draft' }, {
        imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: {} }
      }))
      expect(legacy.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-write-ask', answerer: 'user' })
      const strict = await evaluateToolCallGate(makeArgs({ path: 'strict.md', content: 'draft' }, { lanePackage: 'strict',
        imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'strict' } } }))
      expect(strict.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-low-risk-create', answerer: 'user' })

      const existingPath = path.join(root, 'existing.md')
      await fs.writeFile(existingPath, 'prior')
      const overwriteCache = new ReviewScopeCache()
      const overwriteArgs = (content: string) => makeArgs({ path: existingPath, content }, {
        remoteContext: remoteContext({ authOwner: 'authenticated-owner', authorizationGeneration: 1 }),
        policyBinding: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, epoch: 0 },
        reviewScopeEvidenceComplete: true, reviewScopeCache: overwriteCache
      })
      const overwrite = await evaluateToolCallGate(overwriteArgs('replacement'))
      expect(overwrite.facts.signals).toEqual(expect.arrayContaining([
        { kind: 'write-target-existing' },
        { kind: 'path-target', path: existingPath, zone: 'workdir-normal' },
        { kind: 'write-target-scope', scope: 'inside-workdir' }
      ]))
      expect(overwrite.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-low-risk-edit', answerer: 'agent', disposition: 'auto-eligible' })
      expect(overwrite.reviewScopeCandidate).toMatchObject({ toolName: 'write_file', operation: 'write', objects: [{ role: 'target', target: existingPath }] })
      expect(overwriteCache.grant({ scope: overwrite.reviewScopeCandidateScope!, source: 'agent',
        scopeCandidateDigest: overwrite.reviewScopeCandidateDigest! })).toBe(true)
      expect((await evaluateToolCallGate(overwriteArgs('second replacement'))).decision)
        .toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })
      await fs.writeFile(existingPath, 'second replacement')
      const crossToolEdit = await evaluateToolCallGate(base({ lane: 'feishu',
        remoteContext: remoteContext({ authOwner: 'authenticated-owner', authorizationGeneration: 1 }),
        workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'edit_file',
        toolInput: { path: existingPath, old_string: 'second replacement', new_string: 'cross-tool edit' },
        effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard',
          rules: loadEffectivePolicyRules(candidateDb, 'feishu') }), imPolicySnapshot: imSnapshot,
        policyBinding: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, epoch: 0 },
        reviewScopeEvidenceComplete: true, reviewScopeCache: overwriteCache }))
      expect(crossToolEdit.reviewScopeCandidateDigest).toBe(overwrite.reviewScopeCandidateDigest)
      expect(crossToolEdit.decision).toMatchObject({ type: 'auto-allow', ruleId: 'review-cache-scope-grant-v1' })

      const editCandidate = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext(), workDir: root,
        userDataDir: path.join(root, '.userdata'), toolName: 'edit_file',
        toolInput: { path: existingPath, old_string: 'prior', new_string: 'updated' },
        effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard',
          rules: loadEffectivePolicyRules(candidateDb, 'feishu') }), imPolicySnapshot: imSnapshot }))
      expect(editCandidate).toMatchObject({ decision: { type: 'require-confirm', ruleId: 'im-low-risk-edit', answerer: 'agent', disposition: 'auto-eligible' },
        writePathFact: { targetKind: 'file', zone: 'workdir-normal' } })

      const legacyEdit = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext(), workDir: root,
        userDataDir: path.join(root, '.userdata'), toolName: 'edit_file',
        toolInput: { path: existingPath, old_string: 'prior', new_string: 'updated' },
        effectiveRules: loadEffectivePolicyRules(candidateDb, 'feishu'),
        imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: {} } }))
      expect(legacyEdit.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-write-ask', answerer: 'user' })

      const strictEdit = await evaluateToolCallGate(base({ lane: 'feishu', remoteContext: remoteContext(), workDir: root,
        userDataDir: path.join(root, '.userdata'), toolName: 'edit_file',
        toolInput: { path: existingPath, old_string: 'prior', new_string: 'updated' },
        effectiveRules: loadEffectivePolicyRules(candidateDb, 'feishu'), imPolicySnapshot: imSnapshot, lanePackage: 'strict' }))
      expect(strictEdit.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-low-risk-edit', answerer: 'user' })

      const sensitiveDir = path.join(root, 'private')
      await fs.mkdir(sensitiveDir)
      const sensitive = await evaluateToolCallGate(makeArgs({ path: path.join(sensitiveDir, 'new.md'), content: 'private' }, {
        shellConfig: { ...DEFAULT_SHELL_CONFIG, customSensitivePrefixes: [sensitiveDir] }
      }))
      expect(sensitive.decision).toMatchObject({ type: 'require-confirm', ruleId: 'im-write-sensitive-path-confirm', answerer: 'user' })

      const system = await evaluateToolCallGate(makeArgs({ path: systemMissingPath('im-security-review-test-new.md'), content: 'private' }))
      expect(system.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-write-deny' })

      const outside = await evaluateToolCallGate(makeArgs({ path: systemMissingPath('im-security-review-test-new.md'), content: 'blocked' }))
      expect(outside.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-write-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('run_script 真实 gate 将脚本发现安全投影后写入 JSONL', async () => {
    const logDir = await makeTempDir('script-audit-gate-')
    const audit = new SecurityAuditLog({ logDir })
    const code = 'import os\nos.system("audit-command-secret")'
    const gateArgs = base({ toolName: 'run_script', toolInput: { language: 'python', code }, audit })
    const gate = await evaluateToolCallGate(gateArgs)
    const pathFact = gate.facts.signals.find((signal) => signal.kind === 'script-path-extraction')
    await audit.flush()
    const files = await fs.readdir(logDir)
    const persistedText = await fs.readFile(path.join(logDir, files.find((file) => file.endsWith('.log'))!), 'utf8')
    const persisted = JSON.parse(persistedText.trim()) as SecurityAuditEvent
    expect(persisted.scriptAudit).toMatchObject({
      sessionId: gateArgs.sessionId,
      turnId: gateArgs.requestId,
      contentDigest: pathFact?.kind === 'script-path-extraction' ? pathFact.contentDigest : undefined,
      totalCount: 1,
      findings: [expect.objectContaining({ pattern: 'A1', class: 'process-creation', skeleton: expect.stringContaining('os.system') })]
    })
    expect(persistedText).not.toContain('audit-command-secret')
    expect(persistedText).not.toContain(code)
  })

  it('3.2.4: script review facts change when code, parameters or environment change', async () => {
    const readBinding = (gate: Awaited<ReturnType<typeof evaluateToolCallGate>>) => {
      const binding = gate.facts.signals.find((signal) => signal.kind === 'script-path-extraction')
      if (binding?.kind !== 'script-path-extraction') throw new Error('script review binding is missing')
      return binding
    }
    const baseGate = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code: 'print("hello")', args: ['one'] } }))
    const parameterChanged = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code: 'print("hello")', args: ['two'] } }))
    const codeChanged = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { code: 'print("goodbye")', args: ['one'] } }))
    const environmentChanged = await evaluateToolCallGate(base({
      toolName: 'run_script', toolInput: { code: 'print("hello")', args: ['one'] },
      workDir: path.join(os.tmpdir(), 'script-review-alternate-workdir'),
      userDataDir: path.join(os.tmpdir(), 'script-review-alternate-userdata')
    }))

    const initial = readBinding(baseGate)
    const changedArgs = readBinding(parameterChanged)
    const changedCode = readBinding(codeChanged)
    const changedEnvironment = readBinding(environmentChanged)
    expect(initial).toMatchObject({ contentDigest: expect.any(String), parametersDigest: expect.any(String), environmentDigest: expect.any(String) })
    expect(changedArgs).toMatchObject({ contentDigest: initial.contentDigest, environmentDigest: initial.environmentDigest })
    expect(changedArgs.parametersDigest).not.toBe(initial.parametersDigest)
    expect(changedCode.contentDigest).not.toBe(initial.contentDigest)
    expect(changedEnvironment.environmentDigest).not.toBe(initial.environmentDigest)
  })

  it('V3 AST 重定向目标进入 shell 路径事实并触发敏感路径确认', async () => {
    const root = await fs.realpath(await makeTempDir('shell-redirect-root-'))
    try {
      const target = path.join(root, '.env')
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_shell', toolInput: { command: `echo secret > ${target}` } }))
      expect(gate.facts.signals).toContainEqual({ kind: 'path-target', path: target, zone: 'sensitive-file' })
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'shell-sensitive-path-confirm', answerer: 'user' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V3 仅对全部目标均为 outside 的只读 shell 放行，写效果仍需审批', async () => {
    const root = await fs.realpath(await makeTempDir('shell-outside-work-'))
    const outside = await fs.realpath(await makeTempDir('shell-outside-target-'))
    const file = path.join(outside, 'note.txt')
    await fs.writeFile(file, 'hello')
    try {
      const read = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_shell', toolInput: { command: readFileCommand(file) } }))
      if (process.platform === 'win32') {
        expect(read.decision.type).toBe('require-confirm')
        expect(read.facts.signals).toContainEqual({ kind: 'command-effect', effect: 'unknown' })
      } else {
        expect(read.decision).toMatchObject({ type: 'auto-allow', ruleId: 'shell-precheck-auto-allow' })
        expect(read.facts.signals).toContainEqual({ kind: 'command-effect', effect: 'read-only' })
      }

      const write = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_shell', toolInput: { command: `touch ${file}` } }))
      expect(write.decision.type).toBe('require-confirm')
      expect(write.decision).not.toMatchObject({ type: 'auto-allow', ruleId: 'shell-precheck-auto-allow' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each([
    ['strict 套餐', 'strict', 'require-confirm', false],
    ['custom ask 覆盖', 'custom', 'require-confirm', false],
    ['审批会话递归守卫', 'custom', 'deny', true]
  ] as const)('V3 目录外只读 Shell 不得覆盖%s策略', async (_label, lanePackage, expected, recursionGuard) => {
    const db = openDb()
    writePolicyPackages(db, { desktop: lanePackage, wechat: 'standard', feishu: 'standard', automation: 'standard' })
    if (lanePackage === 'custom') {
      new PolicyRuleStore(getDbConnection(db)).setOverride({ ruleId: 'shell-precheck-auto-allow', action: 'ask', params: {} })
    }
    const root = await fs.realpath(await makeTempDir('shell-outside-policy-root-'))
    const outside = await fs.realpath(await makeTempDir('shell-outside-policy-target-'))
    const file = path.join(outside, 'note.txt')
    await fs.writeFile(file, 'hello')
    try {
      const gate = await evaluateToolCallGate(base({
        appDb: db,
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'run_shell',
        toolInput: { command: process.platform === 'win32' ? `type ${file}` : `cat ${file}` },
        internalConfirmExemption: recursionGuard ? 'approval-agent' : undefined,
        runShellPrecheck: async () => ({
          ok: true,
          analysis: { verdict: 'allow' } as never,
          legacyAutoAllowEligible: true,
          legacyPolicy: { permissionDecision: 'allow', trustedCacheKeys: [] },
          hints: {} as never
        })
      }))
      expect(gate.decision.type).toBe(expected)
      if (expected === 'require-confirm') expect(gate.decision.type).toBe('require-confirm')
      if (expected === 'deny') expect(gate.decision.ruleId).toBe('recursion-guard')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('D6 parse-failed 在交互和 automation lane 均拒绝', async () => {
    const root = await fs.realpath(await makeTempDir('script-facts-root-'))
    const toolInput = { code: 'def broken(:\n pass' }
    try {
      const desktop = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput }))
      expect(desktop.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction', completeness: 'unknown' }))
      expect(desktop.scriptPathHint).toContain('脚本含动态执行面：')
      expect(desktop.decision).toMatchObject({ type: 'deny', ruleId: 'script-analysis-parse-failed-deny' })
      expect(desktop.factsSnapshot?.completeness).toBe('parse-failed')

      const unattended = await evaluateToolCallGate(base({ lane: 'automation', workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput }))
      expect(unattended.decision).toMatchObject({ type: 'deny', ruleId: 'script-analysis-parse-failed-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('D6 parse-failed 在所有 lane 进入策略前统一拒绝', async () => {
    const toolInput = { code: 'def broken(:\n pass' }
    for (const lane of ['desktop', 'wechat', 'feishu', 'automation'] as const) {
      const result = await evaluateToolCallGate(base({ lane, toolName: 'run_script', toolInput,
        ...(lane === 'desktop' ? {} : { remoteContext: remoteContext() }) }))
      expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'script-analysis-parse-failed-deny' })
      expect(result.factsSnapshot?.completeness).toBe('parse-failed')
      expect(result.facts.signals).toContainEqual({ kind: 'invocation-facts-completeness', completeness: 'parse-failed' })
    }
  })

  it('真实 extractor→gate 矩阵：纯未知写入只在 desktop standard 进入 Agent ask', async () => {
    const root = await fs.realpath(await makeTempDir('script-write-matrix-'))
    const db = openDb()
    const code = "open(target, 'w')"
    const desktopStandard = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'),
      toolName: 'run_script', toolInput: { code } }))
    expect(desktopStandard.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction',
      completeness: 'unknown', dynamicKinds: ['unresolved-write-target'] }))
    expect(desktopStandard.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unresolved-write-review',
      answerer: 'agent', disposition: 'auto-eligible', memoryTiers: [] })
    const invokeApproval = vi.fn(async () => ({ ok: true as const,
      verdict: { kind: 'approve' as const, reason: { summary: 'reviewed write intent' } } }))
    const approvalChannel = new AgentChannel({ lane: 'desktop', requestId: 'script-write-review', sessionId: 's',
      toolName: 'run_script', policy: { kind: 'agent' }, invokeApproval })
    expect(await approvalChannel.request({ facts: desktopStandard.facts, riskLevel: desktopStandard.decision.type === 'require-confirm'
      ? desktopStandard.decision.riskLevel : 'high', memoryTiers: desktopStandard.decision.type === 'require-confirm'
        ? desktopStandard.decision.memoryTiers : [], timeoutMs: 5_000 }))
      .toMatchObject({ kind: 'rejected', cause: 'agent-undetermined' })
    expect(invokeApproval).not.toHaveBeenCalled()

    for (const tier of ['strict', 'custom'] as const) {
      writePolicyPackages(db, { desktop: tier, wechat: 'standard', feishu: 'standard', automation: 'standard' })
      const result = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'run_script', toolInput: { code } }))
      expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unresolved-write-review',
        answerer: 'user', memoryTiers: [] })
    }

    for (const lane of ['wechat', 'feishu'] as const) {
      const result = await evaluateToolCallGate(base({ lane, remoteContext: remoteContext({ source: lane }), workDir: root,
        userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput: { code } }))
      expect(result.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unresolved-write-review',
        answerer: 'user', memoryTiers: [] })
    }

    const unattended = await evaluateToolCallGate(base({ lane: 'automation', workDir: root, userDataDir: path.join(root, '.userdata'),
      toolName: 'run_script', toolInput: { code }, taskAccessPermissions: automationToolPermission('run_script', root) }))
    expect(unattended.decision).toMatchObject({ type: 'deny', ruleId: 'automation-script-path-unknown-deny' })
  })

  it('未知写入的 gate 事实不得作为充分材料发送给 Agent', async () => {
    const root = await fs.realpath(await makeTempDir('script-unknown-write-agent-'))
    const result = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_script',
      toolInput: { code: "open(target, 'w')" } }))
    expect(result.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent' })
    const invokeApproval = vi.fn(async () => ({ ok: true as const,
      verdict: { kind: 'approve' as const, reason: { summary: 'must not reach model' } } }))
    const channel = new AgentChannel({ lane: 'desktop', requestId: 'unknown-write-proof', sessionId: 's', toolName: 'run_script',
      policy: { kind: 'agent' }, invokeApproval })
    expect(await channel.request({ facts: result.facts, riskLevel: 'high', memoryTiers: [], timeoutMs: 5_000 }))
      .toMatchObject({ kind: 'rejected', cause: 'agent-undetermined' })
    expect(invokeApproval).not.toHaveBeenCalled()

    const emptyFindings = structuredClone(result.facts)
    emptyFindings.signals = emptyFindings.signals.map((signal) => signal.kind === 'script-analysis'
      ? { ...signal, findings: [], totalCount: 0 } : signal)
    const emptyChannel = new AgentChannel({ lane: 'desktop', requestId: 'empty-write-proof', sessionId: 's', toolName: 'run_script',
      policy: { kind: 'agent' }, invokeApproval })
    expect(await emptyChannel.request({ facts: emptyFindings, riskLevel: 'high', memoryTiers: [], timeoutMs: 5_000 }))
      .toMatchObject({ kind: 'rejected', cause: 'agent-undetermined' })
    expect(invokeApproval).not.toHaveBeenCalled()
    await fs.rm(root, { recursive: true, force: true })
  })

  it.each(['wechat', 'feishu'] as const)('%s 动态导入网络模块维持远程网络拒绝', async (lane) => {
    const root = await fs.realpath(await makeTempDir('dynamic-network-import-'))
    for (const code of ["__import__('socket')", "import importlib\nimportlib.import_module('requests')", "__import__('urllib.request')"]) {
      const result = await evaluateToolCallGate(base({ lane, remoteContext: remoteContext({ source: lane }), workDir: root,
        userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput: { code } }))
      expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'script-network-deny-remote' })
    }
    await fs.rm(root, { recursive: true, force: true })
  })

  it.each([
    ['unresolved read', 'open(target)', 'unresolved-read-target'],
    ['delete', 'import os\nos.remove(target)', 'unresolved-destructive-target'],
    ['transfer', 'import shutil\nshutil.move(source, target)', 'unresolved-transfer-target'],
    ['binding-chain break', 'import os\nos = fake\nopen("/tmp/out.txt", "r")', 'binding-chain-broken'],
    ['analysis unavailable', 'def f(x):\n    match x:\n        case 1:\n            return 1', 'path-analysis-unavailable'],
    ['eval', 'eval(source)', 'dynamic-code-execution'],
    ['process creation', 'import subprocess\nsubprocess.run(command)', 'dynamic-code-execution'],
    ['dynamic import', 'import importlib\nimportlib.import_module(module_name)', 'dynamic-code-execution']
  ] as const)('真实 extractor→gate：%s 继续真人确认且不提供记忆', async (_case, code, dynamicKind) => {
    const root = await fs.realpath(await makeTempDir('script-human-matrix-'))
    const result = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'),
      toolName: 'run_script', toolInput: { code } }))
    expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction',
      completeness: 'unknown', dynamicKinds: expect.arrayContaining([dynamicKind]) }))
    expect(result.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
  })

  it.each([
    // A POSIX-rooted path passed to os.path.join has different semantics under ntpath;
    // Windows conservatively reports incomplete analysis and requires the user directly.
    ['absolute path inside join', "import os\nopen(os.path.join('base', '/tmp/script-finding-review-absolute.txt'), 'w')", 'unresolved', 'require-confirm', 'script-analysis-uncertainty-confirm', 'user'],
    ['arbitrary call result', "open(custom_path('/tmp/script-finding-review-absolute.txt'), 'w')", 'unresolved', 'require-confirm', 'script-non-write-path-confirm', 'user'],
    ['multi-argument Path', "from pathlib import Path\nPath('base', '/tmp/script-finding-review-absolute.txt').write_text('x')", 'unresolved', 'require-confirm', 'script-unresolved-write-review', 'agent']
  ] as const)('写目标表达式 %s 不被误折叠为相对路径', async (_case, code, pathClass, decisionType, ruleId, answerer) => {
    const root = await fs.realpath(await makeTempDir('script-absolute-write-'))
    try {
      const result = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'run_script', toolInput: { code } }))
      expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', findings: expect.arrayContaining([
        expect.objectContaining({ evidence: expect.objectContaining({ kind: 'write-path', rawPath: null, pathClass }) })
      ]) }))
      expect(result.decision).toMatchObject({ type: decisionType, ruleId, answerer })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('已知相对 Path 写入保留桌面 clean allow 策略', async () => {
    const result = await evaluateToolCallGate(base({ toolName: 'run_script',
      toolInput: { code: 'from pathlib import Path\nPath("out.txt").write_text("x")' } }))
    expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', findings: expect.arrayContaining([
      expect.objectContaining({ pattern: 'A8', evidence: expect.objectContaining({ rawPath: 'out.txt', pathClass: 'relative' }) })
    ]) }))
    expect(result.decision).toMatchObject({ type: 'auto-allow', ruleId: 'script-clean-allow-desktop' })
  })

  it.each([
    ['Path.write_text absolute', 'from pathlib import Path\nPath("/tmp/script-review-no-execute.txt").write_text("x")', '/tmp/script-review-no-execute.txt', 'absolute'],
    ['Path.write_bytes absolute', 'from pathlib import Path\nPath("/tmp/script-review-no-execute.txt").write_bytes(b"x")', '/tmp/script-review-no-execute.txt', 'absolute'],
    ['Path alias absolute', 'from pathlib import Path as P\nP("/tmp/script-review-no-execute.txt").write_text("x")', '/tmp/script-review-no-execute.txt', 'absolute'],
    ['module Path parent traversal', 'import pathlib as pl\npl.Path("../script-review-no-execute.txt").write_text("x")', '../script-review-no-execute.txt', 'dotdot']
  ] as const)('%s retains known forbidden path evidence and default deny', async (_case, code, rawPath, pathClass) => {
    const root = await fs.realpath(await makeTempDir('script-known-forbidden-write-'))
    try {
      const result = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'),
        toolName: 'run_script', toolInput: { code } }))
      expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', findings: expect.arrayContaining([
        expect.objectContaining({ evidence: expect.objectContaining({ kind: 'write-path', rawPath, pathClass }) })
      ]) }))
      expect(result.decision).toMatchObject({ type: 'deny', ruleId: 'script-dangerous-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('合法但 IR 未覆盖的脚本不提供记忆档位且每次都需真人确认', async () => {
    const code = 'def f(x):\n    match x:\n        case 1:\n            return 1'
    for (const options of [
      {},
      { workDir: path.join(base().workDir, 'other') },
      { toolInput: { code: `${code} ` } },
      { sessionId: 'script-session-2' }
    ]) {
      const result = await evaluateToolCallGate(base({ sessionId: 'script-session-1', toolName: 'run_script', toolInput: { code }, ...options }))
      expect(result.decision.type).toBe('require-confirm')
      expect(result.decision.answerer).toBe('user')
      expect(result.decision.memoryTiers).toEqual([])
    }
  })

  it('computed call uncertainty 在交互 lane 明确逐次确认，automation 明确拒绝', async () => {
    await scriptParserService.ensureInitialized()
    const code = 'factory()()'
    for (const lane of ['desktop', 'wechat', 'feishu'] as const) {
      const result = await evaluateToolCallGate(base({ lane, ...(lane === 'desktop' ? {} : { remoteContext: remoteContext({ source: lane }) }),
        toolName: 'run_script', toolInput: { code } }))
      expect(result.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial',
        uncertainties: expect.arrayContaining([expect.objectContaining({ kind: 'call-target-unresolved' })]) }))
      expect(result.decision.type).toBe('require-confirm')
      expect(result.decision.memoryTiers).toEqual([])
      expect(result.decision.ruleId).toMatch(/script-(?:analysis-uncertainty|unresolved-origin)-confirm/)
    }
    const unattended = await evaluateToolCallGate(base({ lane: 'automation', toolName: 'run_script', toolInput: { code } }))
    expect(unattended.decision).toMatchObject({ type: 'deny', ruleId: 'automation-script-path-unknown-deny' })
  })

  it('来源已解析的未建模路径经真实 SQLite session tier 写入并由同一 gate 命中', async () => {
    await scriptParserService.ensureInitialized()
    const db = openDb()
    const root = await fs.realpath(await makeTempDir('script-versioned-memory-'))
    try {
      const input = { code: 'customApi()' }
      const args = base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'), sessionId: 'script-memory-session', lanePackage: 'custom',
        toolName: 'run_script', toolInput: input })
      const first = await evaluateToolCallGate(args)
      expect(first.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unmodeled-path-ask', answerer: 'user' })
      expect(first.decision.type).toBe('require-confirm')
      if (first.decision.type !== 'require-confirm') throw new Error('expected confirmation decision')
      const tier = first.decision.memoryTiers.find((item) => item.key.kind === 'script-content')
      expect(tier?.key).toMatchObject({ kind: 'script-content', extractorVersion: first.facts.extractorVersion,
        digest: expect.any(String), workdirDigest: expect.any(String), sessionId: 'script-memory-session' })
      if (!tier) throw new Error('expected script-content memory tier')
      recordUserAnswerFromDecision({ db, lane: 'desktop', sessionId: 'script-memory-session', key: tier.key,
        decision: first.decision, answererKind: 'user', source: 'user-confirm' })
      const second = await evaluateToolCallGate(args)
      expect(second.decision).toMatchObject({ type: 'auto-allow', ruleId: 'cache-hit', cacheKey: tier.key })

      const otherVersion = { ...first.facts, extractorVersion: 'script-analysis-v-next' }
      const { decide } = await import('../../src/shared/policy/policyEngine')
      const versionMiss = decide(otherVersion, { lane: 'desktop', origin: { kind: 'direct-owner' }, sessionId: 'script-memory-session', policyTier: 'standard' },
        args.effectiveRules, { cache: new SqliteDecisionCache(getDbConnection(db)), config: {}, migrationComplete: true })
      expect(versionMiss).toMatchObject({ type: 'require-confirm', ruleId: 'script-unmodeled-path-ask' })
      if (versionMiss.type === 'require-confirm') expect(versionMiss.memoryTiers.some((item) => item.key.kind === 'script-content' &&
        item.key.extractorVersion === 'script-analysis-v-next' && item.key.sessionId === 'script-memory-session')).toBe(true)

      const missingVersion = { ...first.facts, extractorVersion: undefined }
      const missingVersionDecision = decide(missingVersion, { lane: 'desktop', origin: { kind: 'direct-owner' }, sessionId: 'script-memory-session', policyTier: 'standard' },
        args.effectiveRules, { cache: new SqliteDecisionCache(getDbConnection(db)), config: {}, migrationComplete: true })
      expect(missingVersionDecision.type).toBe('require-confirm')
      if (missingVersionDecision.type === 'require-confirm') expect(missingVersionDecision.memoryTiers).toEqual([])

      const otherSession = await evaluateToolCallGate(base({ appDb: db, workDir: root, userDataDir: path.join(root, '.userdata'),
        sessionId: 'script-memory-other-session', lanePackage: 'custom', toolName: 'run_script', toolInput: input }))
      expect(otherSession.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unmodeled-path-ask' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('循环传递失效事实不提供 SQLite session tier 且每次都重新真人确认', async () => {
    await scriptParserService.ensureInitialized()
    const db = openDb()
    const root = await fs.realpath(await makeTempDir('script-loop-facts-no-memory-'))
    try {
      const cases = [
        'from external_module import obj\nx = 1\ny = 1\nfor _ in [1, 2, 3]:\n    f"{x}"\n    x = y\n    y = obj',
        'from external_module import obj\nx = 1\ny = 1\nfor _ in [1, 2]:\n    x = y\n    y = obj\nf"{x}"',
        'from external_module import obj\nx = 1\nfor _ in [1]:\n    x = 1\nelse:\n    x = obj\nf"{x}"',
        'from external_module import obj\nx = 1\ny = 1\nwhile True:\n    f"{x}"\n    x = y\n    y = obj'
      ]
      for (const [index, code] of cases.entries()) {
        const sessionId = `loop-facts-no-memory-${index}`
        const cache = new SqliteDecisionCache(getDbConnection(db))
        const args = base({ appDb: db, lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }),
          imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } },
          workDir: root, userDataDir: path.join(root, '.userdata'), sessionId, lanePackage: 'standard', toolName: 'run_script', toolInput: { code }, decisionCache: cache })
        const first = await evaluateToolCallGate(args)
        expect(first.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial',
          uncertainties: expect.arrayContaining([expect.objectContaining({ kind: 'implicit-call-unresolved' })]) }))
        expect(first.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
        const lookup = vi.spyOn(cache, 'lookup')
        const second = await evaluateToolCallGate(args)
        expect(second.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
        expect(lookup).not.toHaveBeenCalled()
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('循环与异常处理中的重绑定不提供缓存资格', async () => {
    await scriptParserService.ensureInitialized()
    const db = openDb()
    const root = await fs.realpath(await makeTempDir('script-loop-rebind-no-memory-'))
    try {
      const cases = [
        'i = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x += 1\n    from external_module import x\n    i += 1',
        'from external_module import obj\ni = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x = x + 1\n    from external_module import obj as x\n    i += 1',
        'from external_module import open\ni = 0\nx = 1\nwhile i < 2:\n    f"{x}"\n    x += 1\n    with open("x") as x:\n        pass\n    i += 1',
        'from external_module import obj\nx = 1\ni = 0\nwhile i < 2:\n    f"{x}"\n    x += 1\n    (x := obj)\n    i += 1',
        'from external_module import Error\nx = 1\ntry:\n    raise Error()\nexcept Error as x:\n    f"{x}"',
        'x = 1\ntry:\n    raise ValueError()\nexcept ValueError as x:\n    pass\nf"{x}"',
        'from external_module import range\nx = 1\nfor x in range(1):\n    pass\nf"{x}"',
        'from external_module import open\nwith open("x") as x:\n    f"{x}"',
        'from external_module import opener\nwith open("x", opener=opener) as f:\n    pass',
        'with open("x", opener=lambda path, flags: 1) as f:\n    pass',
        'options = {}\nwith open("x", **options) as f:\n    pass'
      ]
      for (const [index, code] of cases.entries()) {
        const sessionId = `loop-rebind-no-memory-${index}`
        const cache = new SqliteDecisionCache(getDbConnection(db))
        const args = base({ appDb: db, lane: 'feishu', remoteContext: remoteContext({ source: 'feishu' }),
          imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1, snapshot: { remoteScriptRequiresConfirm: false } },
          workDir: root, userDataDir: path.join(root, '.userdata'), sessionId, lanePackage: 'standard', toolName: 'run_script', toolInput: { code }, decisionCache: cache })
        const first = await evaluateToolCallGate(args)
        expect(first.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-analysis', coverage: 'partial',
          uncertainties: expect.arrayContaining([expect.objectContaining({ kind: 'implicit-call-unresolved' })]) }))
        expect(first.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
        const lookup = vi.spyOn(cache, 'lookup')
        const record = vi.spyOn(cache, 'record')
        const second = await evaluateToolCallGate(args)
        expect(second.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', memoryTiers: [] })
        expect(lookup).not.toHaveBeenCalled()
        expect(record).not.toHaveBeenCalled()
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('恢复的按 ruleId 档位覆盖在真实 tool gate 生效且不放宽危险脚本', async () => {
    const db = openDb()
    writePolicyPackages(db, { desktop: 'standard', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    const ordinaryBrowser = await evaluateToolCallGate(base({
      appDb: db, toolName: 'browser', toolInput: { action: 'act', url: 'https://example.test', text: 'safe' }
    }))
    expect(ordinaryBrowser.decision).toMatchObject({ type: 'auto-allow', ruleId: 'browser-act-ask-desktop' })

    const networkRule = DEFAULT_POLICY_RULES.find((rule) => rule.id === 'script-network-ask-desktop')!
    expect(effectiveActionFor('desktop', 'standard', networkRule)).toBe('auto-evaluator')

    writePolicyPackages(db, { desktop: 'loose', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    const unknownScript = await evaluateToolCallGate(base({
      appDb: db, toolName: 'run_script', toolInput: { code: 'eval(source)' }
    }))
    expect(unknownScript.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-dynamic-execution-confirm', answerer: 'user' })

    writePolicyPackages(db, { desktop: 'standard', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    const declaredByDefault = await evaluateToolCallGate(base({
      appDb: db, toolName: 'run_script',
      toolInput: { code: '# @path-scope workdir-readonly\neval(source)' }
    }))
    expect(declaredByDefault.decision.type).not.toBe('auto-allow')

    const declaredWhenEnabled = await evaluateToolCallGate(base({
      appDb: db, toolsConfig: { ...DEFAULT_TOOLS_CONFIG, allowDeclaredPathScopeScripts: true },
      toolName: 'run_script',
      toolInput: { code: '# @path-scope workdir-readonly\neval(source)' }
    }))
    expect(declaredWhenEnabled.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-dynamic-execution-confirm', answerer: 'user' })

    const declaredWithSensitivePath = await evaluateToolCallGate(base({
      appDb: db, toolsConfig: { ...DEFAULT_TOOLS_CONFIG, allowDeclaredPathScopeScripts: true },
      toolName: 'run_script',
      toolInput: { code: `# @path-scope workdir-readonly\neval(source)\nopen(${JSON.stringify(systemFilePath())}, "r")` }
    }))
    expect(declaredWithSensitivePath.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-declaration', consistent: false }))
    expect(declaredWithSensitivePath.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-dynamic-execution-confirm' })
  })

  it('V3 run_script 静态敏感路径与内容分析共享一次解析，并进入敏感路径真人确认规则', async () => {
    const root = await fs.realpath(await makeTempDir('script-static-path-root-'))
    const toolInput = { code: `open(${JSON.stringify(systemFilePath())}, "r")` }
    try {
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction', completeness: 'complete', dynamicAccess: false }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'path-target', zone: 'system-dir' }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-system-dir-confirm', answerer: 'user' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    { language: 'javascript', code: `import fs from 'node:fs'; fs.readFileSync(${JSON.stringify(systemFilePath())})` },
    { language: 'typescript', code: `import { readFile } from 'node:fs/promises'; await readFile(${JSON.stringify(systemFilePath())})` },
    { language: 'powershell', code: `Get-Content -LiteralPath '${systemFilePath()}'` }
  ])('V3 run_script $language 的路径事实进入系统目录真人确认', async ({ language, code }) => {
    const root = await fs.realpath(await makeTempDir('script-language-gate-'))
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_script', toolInput: { language, code }
      }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'path-target', zone: 'system-dir' }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-system-dir-confirm', answerer: 'user' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V3 未经内容分析认证的非 Python 脚本需真人确认，automation 终局拒绝', async () => {
    const toolInput = { language: 'javascript', code: "console.log('hello')" }
    const desktop = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput }))
    expect(desktop.facts.signals).toContainEqual({ kind: 'script-language-analysis', language: 'javascript', status: 'unverified' })
    expect(desktop.decision).toMatchObject({ type: 'require-confirm', ruleId: 'script-unverified-language-confirm', answerer: 'user' })

    const unattended = await evaluateToolCallGate(base({ lane: 'automation', toolName: 'run_script', toolInput, taskAccessPermissions: automationToolPermission('run_script', '/') }))
    expect(unattended.decision.type).toBe('deny')

    const unsupported = await evaluateToolCallGate(base({ toolName: 'run_script', toolInput: { language: 'ruby', code: 'puts 1' } }))
    expect(unsupported.facts.signals).toContainEqual({ kind: 'script-language-analysis', language: 'unknown', status: 'unverified' })
    expect(unsupported.facts.signals).toContainEqual(expect.objectContaining({ kind: 'script-path-extraction', completeness: 'unknown', dynamicAccess: true, unknownReason: 'dynamic-execution', contentDigest: expect.any(String) }))
    expect(unsupported.decision).toMatchObject({ type: 'require-confirm', answerer: 'user' })
  })

  it.each([
    { action: 'deny' as const, expected: { type: 'deny', ruleId: 'script-unverified-language-confirm' } },
    { action: 'allow' as const, expected: { type: 'auto-allow', ruleId: 'script-unverified-language-confirm' } },
    { action: 'ask' as const, expected: { type: 'require-confirm', ruleId: 'script-unverified-language-confirm', answerer: 'user' } }
  ])('custom desktop override $action replaces the unverified-language default confirmation', async ({ action, expected }) => {
    const effectiveRules = DEFAULT_POLICY_RULES.map((rule) => rule.id === 'script-unverified-language-confirm'
      ? { ...rule, action, userOverride: true as const }
      : rule)
    const gate = await evaluateToolCallGate(base({
      toolName: 'run_script',
      toolInput: { language: 'javascript', code: "console.log('hello')" },
      lanePackage: 'custom',
      effectiveRules
    }))
    expect(gate.decision).toMatchObject(expected)
  })

  it('T4-1 自定义敏感前缀由 gate facts 和策略环境读取同一 shellConfig', async () => {
    const root = await fs.realpath(await makeTempDir('custom-sensitive-gate-'))
    const customDir = path.join(root, 'private')
    await fs.mkdir(customDir)
    const target = path.join(customDir, 'token.txt')
    await fs.writeFile(target, 'secret')
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        toolName: 'read_file',
        toolInput: { path: target },
        shellConfig: { ...DEFAULT_SHELL_CONFIG, customSensitivePrefixes: [customDir] }
      }))
      expect(gate.readPathFact).toMatchObject({ zone: 'sensitive-file', normalizedPath: target })
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-sensitive-read-confirm', answerer: 'user' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V4 wiki raw 写目标在策略层 locked deny', async () => {
    const root = await fs.realpath(await makeTempDir('wiki-policy-root-'))
    try {
      const gate = await evaluateToolCallGate(base({
        workDir: root,
        userDataDir: path.join(root, '.userdata'),
        wikiConfig: { ...DEFAULT_WIKI_CONFIG },
        toolName: 'write_file',
        toolInput: { path: 'llm-wiki/raw/source.md', content: 'overwrite' }
      }))
      expect(gate.facts.signals).toContainEqual({ kind: 'wiki-raw-target' })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'wiki-raw-write-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(!canCreateSymlinks())('V4 飞书附件 symlink 越出 feishu-media 时由策略事实 locked deny', async () => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-gate-'))
    const outside = await fs.realpath(await makeTempDir('feishu-media-outside-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    await fs.writeFile(path.join(outside, 'secret.txt'), 'secret')
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(mediaRoot, 'escape.txt'))
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaRoot, 'escape.txt'))] }), userDataDir,
        toolName: 'read_feishu_attachment', toolInput: { attachmentId: 'attachment-1' }
      }))
      expect(gate.facts.signals).toContainEqual({ kind: 'feishu-media-target', boundary: 'unknown' })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'feishu-media-boundary-unknown-deny' })
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('V4 飞书媒体目录内普通附件由 gate 捕获文件身份并下发执行许可', async () => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-permit-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    await fs.writeFile(path.join(mediaRoot, 'ok.txt'), 'attachment')
    try {
      const input = { attachmentId: 'attachment-1' }
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaRoot, 'ok.txt'))] }), userDataDir,
        toolName: 'read_feishu_attachment', toolInput: input
      }))
      expect(gate.decision.type).toBe('auto-allow')
      expect(gate.readExecutionPermit).toMatchObject({
        toolName: 'read_feishu_attachment',
        input,
        targets: [{ targetKind: 'file', normalizedPath: path.join(mediaRoot, 'ok.txt'), identity: { dev: expect.any(Number), ino: expect.any(Number) } }]
      })
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('V4 策略要求用户确认时，飞书附件 gate 登记目标并在批准后生成 permit', async () => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-confirm-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    await fs.writeFile(path.join(mediaRoot, 'ok.txt'), 'attachment')
    const registry = new ReadConfirmationRegistry()
    const toolInput = { attachmentId: 'attachment-1' }
    const requestId = 'feishu-confirm-req'
    const toolUseId = 'feishu-confirm-tool'
    const effectiveRules = [...DEFAULT_POLICY_RULES, {
      id: 'test-feishu-attachment-confirm',
      when: 'invocation' as const,
      match: { lane: ['feishu' as const], toolName: 'read_feishu_attachment', signals: ['feishu-media-target:inside'] },
      action: 'ask' as const,
      reason: 'test user confirmation'
    }]
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaRoot, 'ok.txt'))] }), userDataDir,
        toolName: 'read_feishu_attachment', toolInput,
        requestId, toolUseId, effectiveRules, lanePackage: 'standard', readConfirmationRegistry: registry
      }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'test-feishu-attachment-confirm' })
      expect(gate.readExecutionPermit).toBeUndefined()
      expect(gate.readTargetMapping).toHaveLength(1)
      const permit = finalizeReadConfirmation({
        toolName: 'read_feishu_attachment', toolInput,
        requestId, toolUseId, outcome: 'approved', answerer: 'user',
        feishuMediaFact: gate.feishuMediaFact, approvedTargets: gate.readTargetMapping
      }, registry)
      expect(permit).toMatchObject({ toolName: 'read_feishu_attachment', targets: [{ targetKind: 'file', identity: { dev: expect.any(Number), ino: expect.any(Number) } }] })
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('V4 媒体目录中的文件未登记到当前消息时不能生成 permit', async () => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-unregistered-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    await fs.writeFile(path.join(mediaRoot, 'private.txt'), 'not attached to this message')
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext(), userDataDir,
        toolName: 'read_feishu_attachment', toolInput: { attachmentId: 'private.txt', relativePath: 'private.txt' }
      }))
      expect(gate.facts.signals).toContainEqual({ kind: 'feishu-media-target', boundary: 'outside' })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'feishu-media-boundary-deny' })
      expect(gate.readExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('V4 gate 后媒体父目录切换到外部附件时，执行器校验 permit identity 并拒绝读取', async () => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-permit-race-'))
    const outside = await fs.realpath(await makeTempDir('feishu-media-permit-race-outside-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    const mediaParent = path.join(mediaRoot, 'cache')
    const movedParent = path.join(mediaRoot, 'cache-original')
    await fs.mkdir(mediaParent, { recursive: true })
    await fs.writeFile(path.join(mediaParent, 'message.txt'), 'approved inside')
    await fs.writeFile(path.join(outside, 'message.txt'), 'secret outside')
    try {
      const input = { attachmentId: 'attachment-1' }
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaParent, 'message.txt'))] }), userDataDir,
        toolName: 'read_feishu_attachment', toolInput: input
      }))
      expect(gate.readExecutionPermit).toBeDefined()
      await fs.rename(mediaParent, movedParent)
      await fs.symlink(outside, mediaParent, process.platform === 'win32' ? 'junction' : 'dir')
      const result = await readFeishuAttachmentExecutor.execute(input, {
        userDataDir,
        requestId: gate.readExecutionPermit!.requestId,
        toolUseId: gate.readExecutionPermit!.toolUseId,
        readExecutionPermit: gate.readExecutionPermit,
        remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaParent, 'message.txt'))] })
      } as ToolExecutionContext)
      expect(result).toMatchObject({ success: false, diagnostic: { caseId: 'read-target-path-mismatch' } })
      expect(JSON.stringify(result)).not.toContain('secret outside')
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.each([
    { name: '附件编号未登记', attachmentId: 'unregistered', boundary: 'outside', ruleId: 'feishu-media-boundary-deny' },
    { name: '已登记附件文件缺失', attachmentId: 'attachment-1', boundary: 'unknown', ruleId: 'feishu-media-boundary-unknown-deny' }
  ] as const)('V4 飞书附件 $name 在策略层终局拒绝', async ({ attachmentId, boundary, ruleId }) => {
    const userDataDir = await fs.realpath(await makeTempDir('feishu-media-case-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    const attachments = boundary === 'unknown' ? [attachmentRegistration(path.join(mediaRoot, 'missing.txt'))] : []
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext({ feishuAttachments: attachments }), userDataDir,
        toolName: 'read_feishu_attachment', toolInput: { attachmentId }
      }))
      expect(gate.facts.signals).toContainEqual({ kind: 'feishu-media-target', boundary })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId })
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('V4 remote system read 进入真人确认，automation 写入和 shell 终局拒绝', async () => {
    const root = await fs.realpath(await makeTempDir('lane-matrix-root-'))
    const outside = await fs.realpath(await makeTempDir('lane-matrix-outside-'))
    try {
      const remoteRead = await evaluateToolCallGate(base({ lane: 'feishu', workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'read_file', toolInput: { path: systemFilePath() } }))
      expect(remoteRead.decision).toMatchObject({ type: 'require-confirm', answerer: 'user' })

      const automationWrite = await evaluateToolCallGate(base({ lane: 'automation', workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'write_file', toolInput: { path: path.join(outside, 'new.txt'), content: 'x' } }))
      expect(automationWrite.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })

      const automationShell = await evaluateToolCallGate(base({ lane: 'automation', workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'run_shell', toolInput: { command: 'pwd' } }))
      expect(automationShell.decision).toMatchObject({ type: 'deny', ruleId: 'automation-shell-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('automation 仅允许精确绑定到本次归档目录的结果写入，输出目录不授权读取', async () => {
    const root = await fs.realpath(await makeTempDir('automation-bound-output-'))
    const outputRunDir = path.join(root, '20261018-07')
    const authorizedRoot = path.join(root, 'authorized')
    await fs.mkdir(path.join(outputRunDir, 'reports'), { recursive: true })
    await fs.mkdir(authorizedRoot)
    await fs.writeFile(path.join(outputRunDir, 'existing.txt'), 'output')
    await fs.writeFile(path.join(outputRunDir, 'reports', 'edit.txt'), 'before')
    await fs.writeFile(path.join(authorizedRoot, 'source.txt'), 'authorized')
    const binding = {
      kind: 'output' as const,
      path: path.join(root, 'reports', 'summary.txt'),
      ancestor: root,
      relativeSuffix: 'reports/summary.txt',
      outputRoot: root,
      expectedType: 'file' as const,
      rawText: 'write summary',
      resolverVersion: 3,
      rootsDigest: 'test-output-digest',
      taskRevision: 3
    }
    const editBinding = { ...binding, path: path.join(root, 'reports', 'edit.txt'), relativeSuffix: 'reports/edit.txt', rawText: 'edit summary' }
    try {
      const writeInput = { path: path.join(outputRunDir, 'reports', 'summary.txt'), content: 'summary' }
      const boundWrite = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'write_file', toolInput: writeInput,
        taskOutputBindings: [binding, editBinding], taskRunOutputDir: outputRunDir
      } as never))
      expect(boundWrite.decision).toMatchObject({ type: 'auto-allow', ruleId: 'automation-bound-output-write-allow' })
      expect(boundWrite.facts.signals).toContainEqual({ kind: 'automation-output-binding', status: 'matched' })
      expect(boundWrite).toMatchObject({ automationOutputBinding: { binding, runOutputDir: outputRunDir } })

      const boundEdit = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'edit_file', toolInput: { path: path.join(outputRunDir, 'reports', 'edit.txt'), old_text: 'before', new_text: 'after' },
        taskOutputBindings: [binding, editBinding], taskRunOutputDir: outputRunDir
      } as never))
      expect(boundEdit.decision).toMatchObject({ type: 'auto-allow', ruleId: 'automation-bound-output-write-allow' })
      expect(boundEdit).toMatchObject({ automationOutputBinding: { binding: editBinding, runOutputDir: outputRunDir } })

      const directoryBinding = { ...binding, path: path.join(root, 'reports'), relativeSuffix: 'reports', expectedType: 'directory' as const, rawText: 'save under reports' }
      const directoryBoundWrite = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'write_file', toolInput: { path: path.join(outputRunDir, 'reports', 'monthly.txt'), content: 'monthly result' },
        taskOutputBindings: [directoryBinding], taskRunOutputDir: outputRunDir
      } as never))
      expect(directoryBoundWrite.decision).toMatchObject({ type: 'auto-allow', ruleId: 'automation-bound-output-write-allow' })
      expect(directoryBoundWrite).toMatchObject({ automationOutputBinding: { binding: directoryBinding, runOutputDir: outputRunDir } })

      const directoryUnboundWrite = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'write_file', toolInput: { path: path.join(outputRunDir, 'private.txt'), content: 'outside bound output directory' },
        taskOutputBindings: [directoryBinding], taskRunOutputDir: outputRunDir
      } as never))
      expect(directoryUnboundWrite.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })

      const unboundWrite = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'write_file', toolInput: { path: path.join(outputRunDir, 'reports', 'other.txt'), content: 'other' },
        taskOutputBindings: [binding], taskRunOutputDir: outputRunDir
      } as never))
      expect(unboundWrite.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })

      const authorizedMaterialWrite = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [authorizedRoot],
        toolName: 'write_file', toolInput: { path: path.join(authorizedRoot, 'new.txt'), content: 'not a result' },
        taskOutputBindings: [binding], taskRunOutputDir: outputRunDir
      } as never))
      expect(authorizedMaterialWrite.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })

      const outputRead = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        toolName: 'read_file', toolInput: { path: path.join(outputRunDir, 'existing.txt') }
      }))
      expect(outputRead.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-read-deny' })

      const authorizedRead = await evaluateToolCallGate(base({
        lane: 'automation', workDir: outputRunDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [authorizedRoot],
        toolName: 'read_file', toolInput: { path: path.join(authorizedRoot, 'source.txt') }
      }))
      expect(authorizedRead.decision).toMatchObject({ type: 'auto-allow', ruleId: 'automation-readonly-allow' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('V4 automation 对敏感/系统读取及飞书媒体越界在显式只读 allow 前终局拒绝', async () => {
    const workDir = await fs.realpath(await makeTempDir('automation-boundary-work-'))
    const userDataDir = await fs.realpath(await makeTempDir('automation-boundary-user-'))
    const mediaRoot = path.join(userDataDir, 'feishu-media')
    await fs.mkdir(mediaRoot)
    await fs.writeFile(path.join(mediaRoot, 'ok.txt'), 'safe')
    await fs.writeFile(path.join(workDir, '.env'), 'secret')
    try {
      const staleAllowLookup = vi.fn(() => ({ decision: 'allow', ruleId: 'stale-persistent-allow' } as never))
      const sensitive = await evaluateToolCallGate(base({
        lane: 'automation', workDir, userDataDir, toolName: 'read_file', toolInput: { path: '.env' },
        decisionCache: { lookup: staleAllowLookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 }
      }))
      expect(sensitive.decision).toMatchObject({ type: 'deny', ruleId: 'automation-sensitive-path-deny' })
      expect(staleAllowLookup).not.toHaveBeenCalled()

      const system = await evaluateToolCallGate(base({ lane: 'automation', workDir, userDataDir, toolName: 'read_file', toolInput: { path: systemFilePath() } }))
      expect(system.decision).toMatchObject({ type: 'deny', ruleId: 'automation-system-dir-deny' })

      const unregisteredMedia = await evaluateToolCallGate(base({ lane: 'automation', workDir, userDataDir, toolName: 'read_feishu_attachment', toolInput: { attachmentId: 'attachment-1' } }))
      expect(unregisteredMedia.facts.signals).toContainEqual({ kind: 'feishu-media-target', boundary: 'outside' })
      expect(unregisteredMedia.decision).toMatchObject({ type: 'deny', ruleId: 'feishu-media-boundary-deny' })

      const unknownMedia = await evaluateToolCallGate(base({ lane: 'automation', workDir, userDataDir, toolName: 'read_feishu_attachment', toolInput: { attachmentId: 'attachment-1' }, remoteContext: remoteContext({ feishuAttachments: [attachmentRegistration(path.join(mediaRoot, 'missing.txt'))] }) }))
      expect(unknownMedia.facts.signals).toContainEqual({ kind: 'feishu-media-target', boundary: 'unknown' })
      expect(unknownMedia.decision).toMatchObject({ type: 'deny', ruleId: 'feishu-media-boundary-unknown-deny' })
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
      await fs.rm(userDataDir, { recursive: true, force: true })
    }
  })

  it('V4 远程切换敏感工作目录时按宿主事实在策略层 locked deny', async () => {
    const gate = await evaluateToolCallGate(base({
      lane: 'feishu', remoteContext: remoteContext(), toolName: 'switch_work_dir',
      toolInput: { profile_id: 'sensitive-profile' },
      factsProvider: () => [{ kind: 'workdir-profile-target', status: 'sensitive' }]
    }))
    expect(gate.facts.signals).toContainEqual({ kind: 'workdir-profile-target', status: 'sensitive' })
    expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-sensitive-workdir-switch-deny' })
  })

  it('V4 缺少远程工作目录敏感性事实时 fail closed', async () => {
    const gate = await evaluateToolCallGate(base({
      lane: 'feishu', remoteContext: remoteContext(), toolName: 'switch_work_dir',
      toolInput: { profile_id: 'unknown-profile' }
    }))
    expect(gate.facts.signals).toContainEqual({ kind: 'workdir-profile-target', status: 'unknown' })
    expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-unknown-workdir-switch-deny' })
  })

  it('V4 生产事实提供器遇到不存在的 profile 时产出 unknown 并由策略拒绝', async () => {
    const profiles = [{ id: 'normal-profile', name: 'Normal', path: '/normal' }]
    const gate = await evaluateToolCallGate(base({
      lane: 'feishu', remoteContext: remoteContext(), toolName: 'switch_work_dir',
      toolInput: { profile_id: 'missing-profile' },
      factsProvider: ({ toolInput }) => {
        const status = classifyWorkDirProfileTarget({ profile_id: String(toolInput.profile_id ?? '') }, profiles)
        return [{ kind: 'workdir-profile-target', status: status ?? 'unknown' }]
      }
    }))
    expect(gate.facts.signals).toContainEqual({ kind: 'workdir-profile-target', status: 'unknown' })
    expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-unknown-workdir-switch-deny' })
  })

  it('桌面 read_file 在生产 gate 中产出路径事实信号', async () => {
    const workDir = await fs.realpath(await makeTempDir('read-gate-facts-'))
    try {
      const r = await evaluateToolCallGate(base({
        requestId: 'req-1', toolUseId: 'tool-1', workDir,
        toolInput: { path: 'a.txt' }
      }))
      expect(r.facts.signals).toContainEqual({
        kind: 'path-target',
        path: path.join(workDir, 'a.txt'),
        zone: 'workdir-normal'
      })
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it('显式空路径也经过 facts 探测并 fail closed', async () => {
    const gate = await evaluateToolCallGate(base({ toolName: 'read_file', toolInput: { path: '' } }))
    expect(gate.decision.type).toBe('deny')
    expect(gate.decision.ruleId).toBe('read-v1-facts-missing')
  })

  it('V1 gate 每次调用仅探测一次读取路径事实', async () => {
    const probe = vi.spyOn(readPathFacts, 'probeReadPathFact')
    try {
      const gate = await evaluateToolCallGate(base({ requestId: 'single-probe-req', toolUseId: 'single-probe-tool', toolInput: { path: 'a.txt' } }))
      expect(gate.readPathFact).toBeDefined()
      expect(probe).toHaveBeenCalledTimes(1)
    } finally {
      probe.mockRestore()
    }
  })

  it('路径探测遇到 EACCES 时以环境错误终局拒绝且不生成 permit 或确认登记', async () => {
    const file = path.join(defaultWorkDir, 'blocked.txt')
    const originalLstat = fs.lstat.bind(fs)
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...args) => {
      if (path.normalize(String(target)) === path.normalize(file)) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      return originalLstat(target, ...args)
    })
    const registry = new ReadConfirmationRegistry()
    const registerSpy = vi.spyOn(registry, 'register')
    try {
      const gate = await evaluateToolCallGate(base({
        requestId: 'probe-error-req', toolUseId: 'probe-error-tool',
        toolInput: { path: file }, readConfirmationRegistry: registry
      }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'read-path-probe-environment-error' })
      expect(gate.readPathFact).toBeUndefined()
      expect(gate.readExecutionPermit).toBeUndefined()
      expect(gate.facts.signals).not.toContainEqual(expect.objectContaining({ kind: 'path-target' }))
      expect(registerSpy).not.toHaveBeenCalled()
    } finally {
      registerSpy.mockRestore()
      lstatSpy.mockRestore()
    }
  })

  it('桌面 read_file 敏感路径进入真人确认规则', async () => {
    const audit = auditSink()
    const r = await evaluateToolCallGate(base({ audit, toolInput: { path: '.env' } }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-sensitive-read-confirm', answerer: 'user' })
    expect(audit.events.find((e) => e.event === 'policy.decision')).toMatchObject({ pathZones: ['sensitive-file'] })
    expect(JSON.stringify(audit.events)).not.toContain('.env')
  })

  it('userDataDir 与自定义敏感前缀都在 gate 中进入真人确认', async () => {
    const root = await fs.realpath(await makeTempDir('read-gate-sensitive-zones-'))
    try {
      const userDataDir = path.join(root, '.userdata')
      const customDir = path.join(root, 'private-config')
      await fs.mkdir(userDataDir, { recursive: true })
      await fs.mkdir(customDir, { recursive: true })
      const userDataFile = path.join(userDataDir, 'session.json')
      const customFile = path.join(customDir, 'token.json')
      await fs.writeFile(userDataFile, '{}')
      await fs.writeFile(customFile, '{}')

      const userDataGate = await evaluateToolCallGate(base({ workDir: root, userDataDir, toolInput: { path: userDataFile } }))
      const customGate = await evaluateToolCallGate(base({ workDir: root, userDataDir, toolInput: { path: customFile }, shellConfig: { customSensitivePrefixes: [customDir] } as never }))
      expect(userDataGate).toMatchObject({ decision: { type: 'require-confirm', answerer: 'user' }, readPathFact: { zone: 'sensitive-file' } })
      expect(customGate).toMatchObject({ decision: { type: 'require-confirm', answerer: 'user' }, readPathFact: { zone: 'sensitive-file' } })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')('工作目录 symlink 指向外部时 gate 以真实目标 zone 生成 permit', async () => {
    const root = await fs.realpath(await makeTempDir('read-gate-link-root-'))
    const outside = await fs.realpath(await makeTempDir('read-gate-link-out-'))
    try {
      const target = path.join(outside, 'note.txt')
      const link = path.join(root, 'link.txt')
      await fs.writeFile(target, 'outside')
      await fs.symlink(target, link)
      const gate = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolInput: { path: link } }))
      expect(gate.readPathFact).toMatchObject({ targetKind: 'symlink', normalizedPath: target, zone: 'outside-workdir' })
      expect(gate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'path-outside-readonly-allow' })
      expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ factId: `fact-${target}`, normalizedPath: target, zone: 'outside-workdir' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('selected-directory read permit records its source while retaining the outside-workdir zone', async () => {
    const workDir = await fs.realpath(await makeTempDir('read-gate-grant-work-'))
    const selected = await fs.realpath(await makeTempDir('read-gate-grant-selected-'))
    try {
      const target = path.join(selected, 'note.txt')
      await fs.writeFile(target, 'selected context')
      const rootStat = await fs.stat(selected)
      const grant = { grantId: 'grant-test', sessionId: 'grant-session', path: selected, realPath: selected, identity: { dev: rootStat.dev, ino: rootStat.ino, mode: rootStat.mode }, createdAt: 1, source: 'user-selected-directory' as const }
      const gate = await evaluateToolCallGate(base({ sessionId: 'grant-session', workDir, userDataDir: path.join(workDir, '.userdata'), toolInput: { path: target }, sessionDirectoryGrants: [grant] }))
      expect(gate.decision.type).toBe('auto-allow')
      expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ zone: 'outside-workdir', directoryGrant: { grantId: 'grant-test', sessionId: 'grant-session', realPath: selected } })
      const otherSession = await evaluateToolCallGate(base({ sessionId: 'other-session', workDir, userDataDir: path.join(workDir, '.userdata'), toolInput: { path: target }, sessionDirectoryGrants: [grant] }))
      expect(otherSession.readExecutionPermit?.targets[0]?.directoryGrant).toBeUndefined()
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
      await fs.rm(selected, { recursive: true, force: true })
    }
  })

  it('敏感读取先登记 pending，只有批准后才生成一次性 permit', async () => {
    const registry = new ReadConfirmationRegistry()
    const toolInput = { path: '.env' }
    const gate = await evaluateToolCallGate(base({ requestId: 'confirm-flow-req', toolUseId: 'confirm-flow-tool', readConfirmationRegistry: registry, toolInput }))
    expect(gate.decision).toMatchObject({ type: 'require-confirm', answerer: 'user' })
    expect(gate.readExecutionPermit).toBeUndefined()
    expect(gate.approvedFactIds).toEqual([])
    const permit = finalizeReadConfirmation({ toolName: 'read_file', toolInput, requestId: 'confirm-flow-req', toolUseId: 'confirm-flow-tool', outcome: 'approved', answerer: 'user', readPathFact: gate.readPathFact, approvedTargets: gate.readTargetMapping }, registry)
    expect(permit?.targets).toHaveLength(1)
    expect(finalizeReadConfirmation({ toolName: 'read_file', toolInput, requestId: 'confirm-flow-req', toolUseId: 'confirm-flow-tool', outcome: 'approved', answerer: 'user', readPathFact: gate.readPathFact, approvedTargets: gate.readTargetMapping }, registry)).toBeUndefined()
  })

  it('真人确认等待超过 2 分钟后仍可在 5 分钟期限内批准读取', async () => {
    vi.useFakeTimers()
    try {
      const registry = new ReadConfirmationRegistry()
      const toolInput = { path: '.env' }
      const gate = await evaluateToolCallGate(base({ requestId: 'long-confirm-req', toolUseId: 'long-confirm-tool', readConfirmationRegistry: registry, toolInput }))
      await vi.advanceTimersByTimeAsync(150_000)
      const permit = finalizeReadConfirmation({ toolName: 'read_file', toolInput, requestId: 'long-confirm-req', toolUseId: 'long-confirm-tool', outcome: 'approved', answerer: 'user', readPathFact: gate.readPathFact, approvedTargets: gate.readTargetMapping }, registry)
      expect(permit?.targets[0]?.decisionRuleId).toBe('path-sensitive-read-confirm')
    } finally { vi.useRealTimers() }
  })

  it('Windows 非 C 系统目录进入真人确认，其他盘符外部路径仍自动放行', async () => {
    vi.stubEnv('SystemRoot', 'D:\\CustomWindows')
    try {
      const system = await evaluateToolCallGate(base({ toolInput: { path: 'D:\\CustomWindows\\System32\\config\\SAM' } }))
      expect(system.readPathFact?.zone).toBe('system-dir')
      expect(system.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-system-dir-ask', answerer: 'user' })

      const outside = await evaluateToolCallGate(base({ toolInput: { path: 'E:\\Documents\\notes.txt' } }))
      expect(outside.readPathFact?.zone).toBe('outside-workdir')
      expect(outside.decision).toMatchObject({ type: 'auto-allow', ruleId: 'path-outside-readonly-allow' })
    } finally { vi.unstubAllEnvs() }
  })

  it('同一请求中的两个敏感读取各自完成 gate → 批准 → permit', async () => {
    const registry = new ReadConfirmationRegistry()
    const firstInput = { path: '.env' }
    const secondInput = { path: '.env' }
    const first = await evaluateToolCallGate(base({ requestId: 'multi-read-req', toolUseId: 'read-1', readConfirmationRegistry: registry, toolInput: firstInput }))
    const second = await evaluateToolCallGate(base({ requestId: 'multi-read-req', toolUseId: 'read-2', readConfirmationRegistry: registry, toolInput: secondInput }))
    expect(first.readExecutionPermit).toBeUndefined()
    expect(second.readExecutionPermit).toBeUndefined()
    const firstPermit = finalizeReadConfirmation({ toolName: 'read_file', toolInput: firstInput, requestId: 'multi-read-req', toolUseId: 'read-1', outcome: 'approved', answerer: 'user', readPathFact: first.readPathFact, approvedTargets: first.readTargetMapping }, registry)
    const secondPermit = finalizeReadConfirmation({ toolName: 'read_file', toolInput: secondInput, requestId: 'multi-read-req', toolUseId: 'read-2', outcome: 'approved', answerer: 'user', readPathFact: second.readPathFact, approvedTargets: second.readTargetMapping }, registry)
    expect(firstPermit?.requestId).toBe('multi-read-req')
    expect(secondPermit?.requestId).toBe('multi-read-req')
    expect(firstPermit?.toolUseId).toBe('read-1')
    expect(secondPermit?.toolUseId).toBe('read-2')
  })

  it('desktop read V1 不读取旧策略缓存', async () => {
    const lookup = vi.fn(() => null)
    await evaluateToolCallGate(base({ decisionCache: { lookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 } }))
    expect(lookup).not.toHaveBeenCalled()
  })

  it('desktop read V1：目录 grep 放行并签 subtree permit；通配/多路径报 read-path-pattern-unsupported；read_file 目录仍拒', async () => {
    const workDir = await fs.realpath(await makeTempDir('read-gate-v1-targets-'))
    try {
      await fs.writeFile(path.join(workDir, 'note.txt'), 'needle')
      const common = { workDir, userDataDir: path.join(workDir, '.userdata') }
      const directory = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: '.', pattern: 'x' } }))
      const wildcard = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: '**/*.ts', pattern: 'x' } }))
      const multiplePaths = await evaluateToolCallGate(base({ ...common, toolName: 'grep', toolInput: { path: 'src/a.ts', paths: ['src/a.ts', 'src/b.ts'], pattern: 'x' } }))
      const readFileOnDir = await evaluateToolCallGate(base({ ...common, toolName: 'read_file', toolInput: { path: '.' } }))
      const missing = await evaluateToolCallGate(base({ ...common, toolInput: {} }))
      // AC-14：目录 grep 不再被 read-v1-target-unsupported 拒绝，走 auto-allow 并签发 subtree permit
      expect(directory.decision.type).toBe('auto-allow')
      expect(directory.readExecutionPermit?.targets[0]).toMatchObject({ targetKind: 'directory', scope: 'subtree' })
      // AC-25：通配 path 报专用 ruleId，文案含「glob 参数」指引
      expect(wildcard.decision).toMatchObject({ type: 'deny', ruleId: 'read-path-pattern-unsupported' })
      expect(wildcard.decision.reason).toContain('glob 参数')
      expect(wildcard.readPathFact?.targetKind).toBe('unknown')
      // AC-26：多路径字段仍拒绝
      expect(multiplePaths.decision).toMatchObject({ type: 'deny', ruleId: 'read-path-pattern-unsupported' })
      expect(multiplePaths.readPathFact?.targetKind).toBe('unknown')
      // AC-24：read_file 传目录仍被拒（N8 不回归）
      expect(readFileOnDir.decision).toMatchObject({ type: 'deny', ruleId: 'read-v1-target-unsupported' })
      expect(readFileOnDir.readExecutionPermit).toBeUndefined()
      expect(missing.decision).toMatchObject({ type: 'deny', ruleId: 'read-v1-facts-missing' })
      expect(wildcard.readExecutionPermit).toBeUndefined()
      expect(multiplePaths.readExecutionPermit).toBeUndefined()
      expect(missing.readExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it('grep 省略 path 按工作目录根探测并签发 subtree permit（C1，AC-15）', async () => {
    const workDir = await fs.realpath(await makeTempDir('grep-omit-path-gate-'))
    try {
      await fs.writeFile(path.join(workDir, 'note.txt'), 'needle')
      const gate = await evaluateToolCallGate(base({ workDir, userDataDir: path.join(workDir, '.userdata'), toolName: 'grep', toolInput: { pattern: 'needle' } }))
      expect(gate.decision.type).toBe('auto-allow')
      expect(gate.readPathFact?.targetKind).toBe('directory')
      expect(gate.readExecutionPermit?.targets[0]).toMatchObject({ targetKind: 'directory', scope: 'subtree' })
    } finally { await fs.rm(workDir, { recursive: true, force: true }) }
  })

  it.each([
    { filePath: '.env' },
    { file_path: '.env' },
    { path: '', file_path: '.env' }
  ])('路径别名 %o 仍进入敏感确认', async (toolInput) => {
    const r = await evaluateToolCallGate(base({ toolInput }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-sensitive-read-confirm', answerer: 'user' })
  })

  it('远程 read_file 敏感路径也进入真人确认规则', async () => {
    const r = await evaluateToolCallGate(base({ remoteContext: remoteContext(), toolInput: { file_path: '.env' } }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', ruleId: 'path-sensitive-read-confirm', answerer: 'user' })
  })


  it('桌面 write_file（standard「自动」）：快通道批准 → auto-allow(default-write-execute-ask 经 transform)', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'write_file',
        toolInput: { path: 'a.txt', content: 'x' },
        fileAutoApproval: async () => ({ approve: true })
      })
    )
    expect(r.decision.type).toBe('auto-allow')
    expect(r.decision.ruleId).toBe('default-write-execute-ask')
    expect(r.writePathFact).toMatchObject({ targetKind: 'missing', zone: 'workdir-normal' })
    expect(r.writeExecutionPermit).toBeUndefined()
  })

  it('3.2.5 RED: existing target must not be eligible for the new-file fast path', async () => {
    const root = await fs.realpath(await makeTempDir('write-existing-target-'))
    const target = path.join(root, 'existing.txt')
    await fs.writeFile(target, 'before')
    const fastTrack = vi.fn(async () => ({ approve: true as const }))
    try {
      const result = await evaluateToolCallGate(base({ workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'write_file',
        toolInput: { path: target, content: 'replacement' }, fileAutoApproval: fastTrack }))
      expect(result.writePathFact).toMatchObject({ targetKind: 'file', identity: { size: 6 } })
      expect(result.fileAutoApproved).toBe(false)
      expect(result.decision.type).not.toBe('auto-allow')
      expect(result.autoApproveFallback?.reasonCode).toBe('unsafe_target')
      expect(fastTrack).toHaveBeenCalledWith(expect.objectContaining({ writePathFact: result.writePathFact }))
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('仅 Hosted recheck 重算无副作用的桌面文件快通道，旧 loop recheck 仍 fail closed', async () => {
    const root = await fs.realpath(await makeTempDir('write-hosted-recheck-'))
    const audit = auditSink()
    const fileAutoApproval = vi.fn(async () => ({ approve: true as const }))
    const common = {
      workDir: root, userDataDir: path.join(root, '.userdata'), toolName: 'write_file',
      toolInput: { path: 'created.txt', content: 'small write' }, phase: 'recheck' as const, fileAutoApproval
    }
    try {
      const legacy = await evaluateToolCallGate(base({ ...common, audit }))
      expect(legacy.decision.type).toBe('deny')
      expect(audit.events.find((event) => event.ruleId === 'recheck-requires-confirm')?.invariantId).toBe('SYS-APPROVAL-001')
      expect(fileAutoApproval).not.toHaveBeenCalled()

      const hosted = await evaluateToolCallGate(base({ ...common, evaluateFastTrackOnRecheck: true }))
      expect(hosted.decision).toMatchObject({ type: 'auto-allow', ruleId: 'default-write-execute-ask' })
      expect(hosted.fileAutoApproved).toBe(true)
      expect(fileAutoApproval).toHaveBeenCalledOnce()
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('桌面 write_file 快通道拒绝 → require-confirm(agent) + fallback', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'write_file',
        toolInput: { path: 'a.txt', content: 'x' },
        fileAutoApproval: async () => ({ approve: false, reason: '过大', reasonCode: 'oversize' })
      })
    )
    expect(r.decision.type).toBe('require-confirm')
    expect(r.autoApproveFallback?.reasonCode).toBe('oversize')
  })

  it('桌面 write_file 未过快通道 → require-confirm(answerer=agent)，带 path 记忆档位', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'write_file',
        toolInput: { path: 'a.txt', content: 'x' },
        fileAutoApproval: async () => ({ approve: false, reason: '过大', reasonCode: 'oversize' })
      })
    )
    expect(r.decision.type).toBe('require-confirm')
    if (r.decision.type === 'require-confirm') {
      expect(r.decision.answerer).toBe('agent')
      expect(r.decision.memoryTiers.length).toBeGreaterThan(0)
    }
  })

  it('run_shell 预检 deny → gate 前置短路（shellPrecheckDeny），不进引擎', async () => {
    const audit = auditSink()
    const rawSecretPath = '/Users/private/customer-data.txt'
    const r = await evaluateToolCallGate(
      base({
        requestId: 'shell-precheck-request',
        toolUseId: 'shell-precheck-tool',
        toolName: 'run_shell',
        toolInput: { command: `cat ${rawSecretPath}` },
        audit,
        runShellPrecheck: async () => ({
          ok: false,
          error: '命令未通过安全检查',
          auditReason: `security_deny: ${rawSecretPath}`,
          denyType: 'strong'
        })
      })
    )
    expect(r.decision.type).toBe('deny')
    expect(r.decision.ruleId).toBe('shell-precheck-deny')
    expect(r.shellPrecheckDeny?.error).toBe('命令未通过安全检查')
    // 审计断点修复：最高频的硬拒也必须落 policy.decision（"判定即记录"）
    const evt = audit.events.find((e) => e.event === 'policy.decision')
    expect(evt).toBeDefined()
    expect(evt).toMatchObject({
      decision: 'deny',
      ruleId: 'shell-precheck-deny',
      toolName: 'run_shell',
      requestId: 'shell-precheck-request',
      toolUseId: 'shell-precheck-tool',
      reason: 'shell-precheck-deny:strong'
    })
    expect(JSON.stringify(evt)).not.toContain(rawSecretPath)
  })

  it('run_shell 预检 skipConfirm → auto-allow(shell-precheck-auto-allow)', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'run_shell',
        toolInput: { command: 'ping baidu.com' },
        runShellPrecheck: async () => ({
          ok: true,
          analysis: { verdict: 'allow' } as never,
          legacyAutoAllowEligible: true,
          legacyPolicy: { permissionDecision: 'allow', trustedCacheKeys: [] },
          hints: {} as never
        })
      })
    )
    expect(r.decision.type).toBe('auto-allow')
    expect(r.decision.ruleId).toBe('shell-precheck-auto-allow')
  })

  it('run_shell 预检不跳过 → require-confirm', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'run_shell',
        toolInput: { command: 'make deploy' },
        runShellPrecheck: async () => ({
          ok: true,
          analysis: { verdict: 'ask' } as never,
          legacyAutoAllowEligible: false,
          legacyPolicy: { permissionDecision: 'ask', trustedCacheKeys: [] },
          hints: {} as never
        })
      })
    )
    expect(r.decision.type).toBe('require-confirm')
  })

  it('远程 run_shell → locked deny(remote-shell-disabled)', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'run_shell',
        toolInput: { command: 'ls' },
        remoteContext: remoteContext(),
        runShellPrecheck: async () => ({
          ok: true,
          analysis: { verdict: 'allow' } as never,
          legacyAutoAllowEligible: true,
          legacyPolicy: { permissionDecision: 'allow', trustedCacheKeys: [] },
          hints: {} as never
        })
      })
    )
    expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'remote-shell-disabled' })
  })

  it('远程 browser + allowRemoteSessions=false → deny(remote-browser-disabled)', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'browser',
        toolInput: { action: 'navigate', url: 'https://example.com' },
        remoteContext: remoteContext(),
        browserConfig: { allowRemoteSessions: false } as never
      })
    )
    expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'remote-browser-disabled' })
  })

  it('远程 lark 写使用共同 IM policy snapshot 的 remoteDenyOutbound → deny(remote-deny-lark-write-outbound)', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'run_lark_cli',
        toolInput: { args: ['doc', 'create'] },
        remoteContext: remoteContext(),
        feishuConfig: { remoteDenyOutbound: false } as never,
        imPolicySnapshot: {
          domain: 'im', policyBehaviorVersion: 'im-v1.6', revision: 1,
          snapshot: { remoteDenyOutbound: true }
        }
      })
    )
    expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'remote-deny-lark-write-outbound' })
  })

  it('T07：敏感出站人审与 remoteDenyOutbound 同时命中时 deny 优先且不产生候选许可', async () => {
    const r = await evaluateToolCallGate(base({
      lane: 'feishu',
      toolName: 'run_lark_cli',
      toolInput: { args: ['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_other', '--text', 'password=secret-value'] },
      remoteContext: remoteContext({ source: 'feishu', authOwner: 'ou_owner' }),
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v3', pkg: 'standard', rules: DEFAULT_POLICY_RULES }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard', remoteDenyOutbound: true } }
    }))
    expect(r.facts.signals).toContainEqual(expect.objectContaining({ kind: 'outbound-content', evidenceKinds: ['credential-like-pattern'] }))
    expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'remote-deny-lark-write-outbound' })
    expect(r.writeExecutionPermit).toBeUndefined()
    expect(r.decision.type).not.toBe('require-confirm')
  })

  it('T07：敏感文件真人底线与显式 deny 同时命中时拒绝，候选规则不能降级 deny', async () => {
    const root = await fs.realpath(await makeTempDir('im-review-deny-priority-'))
    const target = path.join(root, 'credential.txt')
    await fs.writeFile(target, 'sensitive')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 1, snapshot: { selectedPackage: 'standard' } }
    const rules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    rules.push({ id: 'test-explicit-sensitive-deny', when: 'invocation', match: { lane: 'wechat', toolName: 'read_file', signals: ['path-target:sensitive-file'] }, action: 'deny', reason: 'explicit test deny' })
    try {
      const r = await evaluateToolCallGate(base({ lane: 'wechat', workDir: path.dirname(root), userDataDir: path.join(root, '.userdata'),
        toolName: 'read_file', toolInput: { path: target }, shellConfig: { ...DEFAULT_SHELL_CONFIG, customSensitivePrefixes: [root] }, effectiveRules: rules, imPolicySnapshot: snapshot }))
      expect(r.readPathFact?.zone).toBe('sensitive-file')
      expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'test-explicit-sensitive-deny' })
      expect(r.readExecutionPermit).toBeUndefined()
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('IM standard compares Feishu message targets to the authenticated actor and splits policy outcomes', async () => {
    const run = async (args: string[]) => evaluateToolCallGate(base({
      toolName: 'run_lark_cli', toolInput: { args },
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard', rules: DEFAULT_POLICY_RULES }),
      remoteContext: remoteContext({ authOwner: 'ou_owner' }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } }
    }))
    const self = await run(['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_owner', '--text', 'hello'])
    const other = await run(['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_other', '--text', 'hello'])
    const group = await run(['message', 'send', '--chat-type', 'group', '--receive-id', 'oc_group'])
    const unknown = await run(['message', 'send', '--receive-id-type', 'user_id', '--receive-id', 'user_owner'])
    expect(self.decision).toMatchObject({ type: 'require-confirm', ruleId: 'lark-write-ask', answerer: 'user' })
    expect(other.decision).toMatchObject({ type: 'require-confirm', ruleId: 'lark-write-ask', answerer: 'user' })
    expect(group.decision).toMatchObject({ type: 'require-confirm', ruleId: 'lark-message-group-human', answerer: 'user' })
    expect(unknown.decision).toMatchObject({ type: 'require-confirm', ruleId: 'lark-message-target-unknown-human', answerer: 'user' })
  })

  it('IM standard requires human confirmation for sensitive Feishu message text and reports missing text as incomplete', async () => {
    const run = (args: string[]) => evaluateToolCallGate(base({
      toolName: 'run_lark_cli', toolInput: { args },
      effectiveRules: resolveImPolicyRulesForVersion({ policyBehaviorVersion: 'im-standard-v2', pkg: 'standard', rules: DEFAULT_POLICY_RULES }),
      remoteContext: remoteContext({ authOwner: 'ou_owner' }),
      imPolicySnapshot: { domain: 'im', policyBehaviorVersion: 'im-standard-v2', revision: 1, snapshot: { selectedPackage: 'standard' } }
    }))
    const sensitive = await run(['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_owner', '--text', 'password=supersecret'])
    const missing = await run(['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_owner'])
    expect(sensitive.facts.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    }))
    expect(sensitive.decision).toMatchObject({ type: 'require-confirm', ruleId: 'outbound-sensitive-standard-human', answerer: 'user' })
    expect(missing.facts.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'unavailable', evidenceKinds: []
    }))
    expect(missing.facts.actionClass).toBe('outbound')
    expect(missing.facts.signals).toContainEqual({ kind: 'outbound-content', inspectionCoverage: 'unavailable', evidenceKinds: [] })
    expect(missing.decision, JSON.stringify(missing.facts)).toMatchObject({ type: 'require-confirm', ruleId: 'outbound-incomplete-standard-review', answerer: 'agent' })
  })

  it('standard Feishu mail send with sensitive text requires human confirmation', async () => {
    const r = await evaluateToolCallGate(base({
      toolName: 'run_lark_cli',
      toolInput: { args: ['mail', 'send', '--to', 'owner@example.test', '--text', 'password=supersecret'] },
      effectiveRules: DEFAULT_POLICY_RULES,
      lanePackage: 'standard'
    }))
    expect(r.facts.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'outbound-sensitive-standard-human' })
  })

  it.each(['get', 'list', 'search', 'info', 'show'])('mail send --subject %s remains a sensitive outbound requiring human confirmation', async (subject) => {
    const r = await evaluateToolCallGate(base({
      toolName: 'run_lark_cli',
      toolInput: { args: ['mail', 'send', '--to', 'owner@example.test', '--subject', subject, '--text', 'password=supersecret'] },
      effectiveRules: DEFAULT_POLICY_RULES,
      lanePackage: 'standard'
    }))
    expect(r.facts.actionClass).toBe('outbound')
    expect(r.facts.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    }))
    expect(r.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'outbound-sensitive-standard-human' })
  })

  it('出站写预算耗尽 → deny(remote-outbound-budget-pause-*) + budgetPause 消息', async () => {
    const budget = createRemoteTaskBudgetState('t1')
    budget.stopped = true
    const r = await evaluateToolCallGate(
      base({
        toolName: 'wechat_send',
        toolInput: { userId: 'u1', text: 'hi' },
        remoteContext: remoteContext({ source: 'wechat' }),
        remoteBudgetState: budget
      })
    )
    expect(r.decision.type).toBe('deny')
    expect(r.decision.ruleId).toBe('remote-outbound-budget-pause-wechat')
    expect(r.budgetPause?.message).toContain('继续')
  })

  it('远程 write_file 默认（无新版策略快照）→ require-confirm(im-write-ask)', async () => {
    const workDir = await fs.realpath(await makeTempDir('remote-write-gate-'))
    try {
      const r = await evaluateToolCallGate(
        base({
          workDir,
          userDataDir: path.join(workDir, '.userdata'),
          toolName: 'write_file',
          toolInput: { path: 'a.txt', content: 'x' },
          remoteContext: remoteContext({ requestId: 'req1', userId: 'owner1' })
        })
      )
      expect(r.decision.type).toBe('require-confirm')
      if (r.decision.type === 'require-confirm') expect(r.decision.ruleId).toBe('im-write-ask')
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it.each(['feishu', 'wechat'] as const)('%s 越界 write_file/edit_file 在 gate 策略层终局拒绝', async (lane) => {
    const workDir = await fs.realpath(await makeTempDir('remote-write-work-'))
    const outside = await fs.realpath(await makeTempDir('remote-write-outside-'))
    const lookup = vi.fn(() => ({ decision: 'allow', ruleId: 'stale-remote-write-allow' } as never))
    try {
      for (const toolName of ['write_file', 'edit_file'] as const) {
        const gate = await evaluateToolCallGate(base({
          lane,
          remoteContext: remoteContext({ source: lane }),
          workDir,
          userDataDir: path.join(workDir, '.userdata'),
          toolName,
          toolInput: toolName === 'write_file'
            ? { path: path.join(outside, 'new.txt'), content: 'x' }
            : { path: path.join(outside, 'existing.txt'), old_string: 'a', new_string: 'b' },
          decisionCache: { lookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 }
        }))
        expect(gate.writePathFact?.zone).toBe('outside-workdir')
        expect(gate.facts.signals).toContainEqual({ kind: 'write-target-scope', scope: 'outside-workdir' })
        expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-outside-write-deny' })
        expect(gate.writeExecutionPermit).toBeUndefined()
      }
      expect(lookup).not.toHaveBeenCalled()
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(!canCreateSymlinks())('微信发送附件的外部 symlink 目标在 gate 被拒绝并写入脱敏路径事实', async () => {
    const workDir = await fs.realpath(await makeTempDir('wechat-media-work-'))
    const outside = await fs.realpath(await makeTempDir('wechat-media-outside-'))
    const privateFile = path.join(outside, 'private-report.txt')
    const linkedFile = path.join(workDir, 'report.txt')
    const audit = auditSink()
    const staleLookup = vi.fn(() => ({ decision: 'allow', ruleId: 'stale-wechat-media-allow' } as never))
    await fs.writeFile(privateFile, 'private content')
    await fs.symlink(privateFile, linkedFile)
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }), workDir,
        userDataDir: path.join(workDir, '.userdata'), toolName: 'wechat_send',
        toolInput: { userId: 'recipient', text: 'report', filePath: 'report.txt' }, audit,
        decisionCache: { lookup: staleLookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 }
      }))

      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-target', boundary: 'outside-workdir', zone: 'outside-workdir', targetKind: 'symlink' }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-outside-deny' })
      expect(audit.events.find((event) => event.event === 'policy.decision')).toMatchObject({ pathZones: ['outside-workdir'] })
      expect(JSON.stringify(audit.events)).not.toContain(privateFile)
      expect(staleLookup).not.toHaveBeenCalled()
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
      await fs.rm(outside, { recursive: true, force: true })
    }
  })

  it('微信发送工作目录内普通附件进入标准出站 Agent 审核规则', async () => {
    const workDir = await fs.realpath(await makeTempDir('wechat-media-inside-'))
    const mediaFile = path.join(workDir, 'report.txt')
    await fs.writeFile(mediaFile, 'shareable')
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }), workDir,
        userDataDir: path.join(workDir, '.userdata'), toolName: 'wechat_send',
        toolInput: { userId: 'recipient', text: 'report', filePath: 'report.txt' }
      }))

      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-target', boundary: 'inside-workdir', zone: 'workdir-normal', targetKind: 'file' }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'outbound-mode-standard-review', answerer: 'agent' })
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it('T10：隔离 v3 为普通目录外微信附件提取完整审核事实并交 Agent', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-review-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'ordinary report content')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    const remote = remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remote, workDir, userDataDir: path.join(parent, '.userdata'),
        toolName: 'wechat_reply', toolInput: { text: 'report', filePath: attachment }, effectiveRules, imPolicySnapshot: snapshot,
        factsProvider: () => [{ kind: 'wechat-media-content-assessment', factId: 'prepared-attachment',
          contentDigest: createHash('sha256').update('ordinary report content').digest('hex'), extractorVersion: 'host-im-attachment-v1',
          inspectionCoverage: 'complete', evidenceKinds: [] }] }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-target', boundary: 'outside-workdir', targetKind: 'file' }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-content', byteSize: 23, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-identity', dev: expect.any(Number), ino: expect.any(Number), size: 23 }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-content', displayPath: 'report.txt' }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-content-assessment', inspectionCoverage: 'complete', evidenceKinds: [] }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-review-binding', status: 'complete', recipient: 'owner', ownerId: 'owner', authorizationGeneration: 7 }))
      expect(gate.facts.signals).toContainEqual({ kind: 'wechat-media-review-materials', status: 'complete' })
      expect(gate.facts.reviewMaterials).toMatchObject({ kind: 'wechat-attachment', path: attachment, fileName: 'report.txt', recipient: 'owner', ownerId: 'owner', content: 'ordinary report content', complete: true })
      let rendered = ''
      const approval = new AgentChannel({ lane: 'wechat', requestId: 'attachment-materials', sessionId: 's', toolName: 'wechat_reply', policy: { kind: 'agent' },
        invokeApproval: async (invocation) => { rendered = renderCluePackForTest(invocation.clue); return { ok: true, verdict: { kind: 'approve', reason: { summary: 'reviewed' } } } } })
      expect(await approval.request({ facts: gate.facts, riskLevel: gate.decision.type === 'require-confirm' ? gate.decision.riskLevel : 'medium', memoryTiers: [], timeoutMs: 5000 })).toMatchObject({ kind: 'approved' })
      expect(rendered).toContain(JSON.stringify(attachment).slice(1, -1))
      expect(rendered).toContain('report.txt')
      expect(rendered).toContain('owner')
      expect(rendered).toContain('ordinary report content')
      expect(gate.decision).toMatchObject({ type: 'require-confirm', answerer: 'agent', ruleId: 'im-wechat-media-outside-review' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：自定义敏感前缀下的目录外附件不得进入普通 Agent 审核', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-sensitive-outside-review-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'restricted')
    await fs.mkdir(workDir); await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    const content = 'ordinary information'
    await fs.writeFile(attachment, content)
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const rules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 }),
        workDir, userDataDir: path.join(parent, '.userdata'), shellConfig: { ...DEFAULT_SHELL_CONFIG, customSensitivePrefixes: [outside] },
        toolName: 'wechat_reply', toolInput: { text: 'report', filePath: attachment }, effectiveRules: rules, imPolicySnapshot: snapshot,
        factsProvider: () => [{ kind: 'wechat-media-content-assessment', factId: 'prepared-sensitive',
          contentDigest: createHash('sha256').update(content).digest('hex'), extractorVersion: 'host-im-attachment-v1', inspectionCoverage: 'complete', evidenceKinds: [] }] }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-target', zone: 'sensitive-file' }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-sensitive-file-outside-deny' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：附件授权代次或接收者缺失时目录外文件不产生审核候选', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-incomplete-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'ordinary report content')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', authOwner: 'owner' }), workDir,
        userDataDir: path.join(parent, '.userdata'), toolName: 'wechat_reply', toolInput: { text: 'report', filePath: attachment }, effectiveRules, imPolicySnapshot: snapshot }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-review-binding', status: 'incomplete' }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-outside-reply-deny' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：执行器准备附件摘要与审核实际读取摘要不一致时拒绝候选', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-digest-mismatch-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'ordinary report content')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 }),
        workDir, userDataDir: path.join(parent, '.userdata'), toolName: 'wechat_reply', toolInput: { text: 'report', filePath: attachment }, effectiveRules,
        imPolicySnapshot: snapshot, factsProvider: () => [{ kind: 'wechat-media-content-assessment', factId: 'prepared-attachment',
          contentDigest: 'a'.repeat(64), extractorVersion: 'host-im-attachment-v1', inspectionCoverage: 'complete', evidenceKinds: [] }] }))
      expect(gate.facts.signals).toContainEqual({ kind: 'wechat-media-review-materials', status: 'incomplete' })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-outside-reply-deny' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：目录外附件命中凭证内容底线时必须真人确认', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-sensitive-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'password=secret-value')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 }),
        workDir, userDataDir: path.join(parent, '.userdata'), toolName: 'wechat_reply', toolInput: { text: 'report', filePath: attachment },
        effectiveRules, imPolicySnapshot: snapshot }))
      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-content-assessment', evidenceKinds: ['credential-like-pattern'] }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', answerer: 'user', ruleId: 'outbound-sensitive-standard-human' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：标准模式外的附件即使事实完整也保持拒绝', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-nonstandard-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'ordinary report content')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'strict' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'strict', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 }),
        workDir, userDataDir: path.join(parent, '.userdata'), toolName: 'wechat_send', toolInput: { userId: 'recipient-1', text: 'report', filePath: attachment },
        effectiveRules, imPolicySnapshot: snapshot, lanePackage: 'strict' }))
      expect(gate.facts.signals).toContainEqual({ kind: 'wechat-media-review-materials', status: 'complete' })
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-outside-deny' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('T10：目录外附件仍不能绕过微信主动发送拒绝', async () => {
    const parent = await fs.realpath(await makeTempDir('wechat-outside-active-send-'))
    const workDir = path.join(parent, 'work')
    const outside = path.join(parent, 'outside')
    await fs.mkdir(workDir)
    await fs.mkdir(outside)
    const attachment = path.join(outside, 'report.txt')
    await fs.writeFile(attachment, 'ordinary report content')
    const snapshot = { domain: 'im' as const, policyBehaviorVersion: 'im-standard-v3', revision: 2, snapshot: { selectedPackage: 'standard' } }
    const effectiveRules = resolveImPolicyRulesForVersion({ policyBehaviorVersion: snapshot.policyBehaviorVersion, pkg: 'standard', rules: DEFAULT_POLICY_RULES })
    try {
      const gate = await evaluateToolCallGate(base({ lane: 'wechat', remoteContext: remoteContext({ source: 'wechat', userId: 'owner', authOwner: 'owner', authorizationGeneration: 7 }),
        workDir, userDataDir: path.join(parent, '.userdata'), toolName: 'wechat_send',
        toolInput: { userId: 'recipient-1', text: 'report', filePath: attachment }, effectiveRules, imPolicySnapshot: snapshot }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-outside-deny' })
    } finally { await fs.rm(parent, { recursive: true, force: true }) }
  })

  it('微信附件敏感内容证据触发真人 outbound 规则且不保存附件正文', async () => {
    const workDir = await fs.realpath(await makeTempDir('wechat-media-content-facts-'))
    const attachmentPath = path.join(workDir, 'report.txt')
    const secret = 'api_key=sk-1234567890abcdefghijklmnop'
    await fs.writeFile(attachmentPath, secret)
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }), workDir,
        userDataDir: path.join(workDir, '.userdata'), toolName: 'wechat_send',
        toolInput: { userId: 'recipient', text: 'report', filePath: 'report.txt' }
      }))

      expect(gate.facts.signals).toContainEqual(expect.objectContaining({
        kind: 'wechat-media-content-assessment', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
      }))
      expect(gate.decision).toMatchObject({ type: 'require-confirm', ruleId: 'outbound-sensitive-standard-human', answerer: 'user' })
      expect(JSON.stringify(gate.facts)).not.toContain(secret)
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it('微信附件路径事实探测失败时拒绝且不查询旧缓存', async () => {
    const workDir = await fs.realpath(await makeTempDir('wechat-media-probe-error-'))
    const blockedPath = path.join(workDir, 'blocked.txt')
    const originalLstat = fs.lstat.bind(fs)
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, ...args) => {
      if (String(target) === blockedPath) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
      return originalLstat(target, ...args)
    })
    const staleLookup = vi.fn(() => ({ decision: 'allow', ruleId: 'stale-wechat-media-allow' } as never))
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'wechat', remoteContext: remoteContext({ source: 'wechat' }), workDir,
        userDataDir: path.join(workDir, '.userdata'), toolName: 'wechat_send',
        toolInput: { userId: 'recipient', text: 'report', filePath: 'blocked.txt' },
        decisionCache: { lookup: staleLookup, record: () => undefined, clear: () => 0, clearAllSession: () => 0, expireDormant: () => 0 }
      }))

      expect(gate.facts.signals).toContainEqual(expect.objectContaining({ kind: 'wechat-media-target', boundary: 'unknown', targetKind: 'unknown' }))
      expect(gate.decision).toMatchObject({ type: 'deny', ruleId: 'remote-wechat-media-unknown-deny' })
      expect(staleLookup).not.toHaveBeenCalled()
    } finally {
      lstatSpy.mockRestore()
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it.each([
    { path: systemMissingPath('spaceassistant-policy-test-new-file'), zone: 'system-dir', scope: 'outside-workdir', decision: { type: 'deny', ruleId: 'remote-outside-write-deny' } },
    { path: '.env', zone: 'sensitive-file', scope: 'inside-workdir', decision: { type: 'require-confirm', ruleId: 'im-write-sensitive-path-confirm' } }
  ] as const)('远程写入 $zone 目标按真实工作目录范围裁决', async ({ path: target, zone, scope, decision }) => {
    const workDir = await fs.realpath(await makeTempDir('remote-write-special-work-'))
    try {
      const gate = await evaluateToolCallGate(base({
        lane: 'feishu', remoteContext: remoteContext(), workDir, userDataDir: path.join(workDir, '.userdata'),
        toolName: 'write_file', toolInput: { path: target, content: 'x' }
      }))
      expect(gate.writePathFact?.zone).toBe(zone)
      expect(gate.facts.signals).toContainEqual({ kind: 'write-target-scope', scope })
      expect(gate.decision).toMatchObject(decision)
      if (decision.type === 'deny') expect(gate.writeExecutionPermit).toBeUndefined()
    } finally {
      await fs.rm(workDir, { recursive: true, force: true })
    }
  })

  it('MCP 需确认工具的旧会话 allow 缓存不能跳过默认 ask', async () => {
    const db = openDb()
    const mcpEntry = {
      serverId: 'srv1',
      serverName: 'Srv',
      originalName: 'create_issue',
      mappedName: 'mcp__srv1__create_issue',
      description: '',
      inputSchema: {}
    }
    // 无 profile → 默认需确认
    const r1 = await evaluateToolCallGate(
      base({ toolName: mcpEntry.mappedName, toolInput: {}, mcpEntry, appDb: db })
    )
    expect(r1.decision.type).toBe('require-confirm')
    if (r1.decision.type === 'require-confirm') expect(r1.decision.ruleId).toBe('mcp-tool-ask')

    // 写入会话级信任缓存键 → 命中放行（并落 cache.hit 审计）
    const key = {
      kind: 'mcp-tool' as const,
      serverId: 'srv1',
      toolName: 'create_issue',
      sessionId: 's1'
    }
    const now = Date.now()
    new SqliteDecisionCache(getDbConnection(db)).record({
      id: canonicalKeyJson(key),
      key,
      decision: 'allow',
      lane: 'desktop',
      scope: 'session',
      createdAt: now,
      lastHitAt: now,
      hitCount: 0,
      source: 'user-confirm'
    })
    const audit = auditSink()
    const r2 = await evaluateToolCallGate(
      base({ toolName: mcpEntry.mappedName, toolInput: {}, mcpEntry, appDb: db, audit })
    )
    expect(r2.decision).toMatchObject({ type: 'require-confirm', ruleId: 'mcp-tool-ask' })
    expect(audit.events.some((e) => e.event === 'cache.hit')).toBe(true)
  })

  it('MCP 只读注解仍受通用 ask 规则约束；无注解同样需要确认', async () => {
    const db = openDb()
    const readonlyEntry = {
      serverId: 'srv1',
      serverName: 'Srv',
      originalName: 'list_issues',
      mappedName: 'mcp__srv1__list_issues',
      description: '',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false },
      schemaHash: hashMcpToolSchema({}),
      descriptorHash: hashMcpToolDescription({ serverId: 'srv1', originalName: 'list_issues', description: '', inputSchema: {},
        annotations: { readOnlyHint: true, destructiveHint: false } })
    }
    // 注解安全：额外产 mcp-readonly 信号并降低 actionClass，但通用 MCP ask 仍覆盖其原匹配域。
    const r1 = await evaluateToolCallGate(
      base({ toolName: readonlyEntry.mappedName, toolInput: {}, mcpQuerySource: 'public', mcpAccountAuthorization: 'authorized', mcpEntry: readonlyEntry, appDb: db })
    )
    expect(r1.decision).toMatchObject({ type: 'require-confirm', ruleId: 'mcp-tool-ask' })

    // destructiveHint:true 不算安全注解 → 仍确认
    const r2 = await evaluateToolCallGate(
      base({
        toolName: readonlyEntry.mappedName,
        toolInput: {},
        mcpEntry: { ...readonlyEntry, annotations: { readOnlyHint: true, destructiveHint: true } },
        appDb: db
      })
    )
    expect(r2.decision.type).toBe('require-confirm')
    if (r2.decision.type === 'require-confirm') {
      expect(r2.decision.ruleId).toBe('mcp-tool-ask')
      expect(r2.decision.facts.actionClass).toBe('write')
      // 总是产 mcp-tool 信号；不安全注解不产 mcp-readonly
      // R3：mcp-invocation 信号与 mcp-tool 并存（补入参摘要与分类依据，不改 ask 结论）
      expect(r2.decision.facts.signals[0]).toEqual({ kind: 'mcp-tool', serverId: 'srv1', toolName: 'list_issues' })
      expect(r2.decision.facts.signals.map((x) => x.kind)).toContain('mcp-invocation')
    }
  })

  it('MCP 安全注解 + custom 套餐覆盖 mcp-readonly-allow→ask → require-confirm（等价原 always 迁移后行为）', async () => {
    const db = openDb()
    new PolicyRuleStore(getDbConnection(db)).setOverride({
      ruleId: 'mcp-readonly-allow',
      action: 'ask',
      params: {}
    })
    writePolicyPackages(db, { desktop: 'custom', wechat: 'custom', feishu: 'custom', automation: 'custom' })
    const readonlyEntry = {
      serverId: 'srv1',
      serverName: 'Srv',
      originalName: 'list_issues',
      mappedName: 'mcp__srv1__list_issues',
      description: '',
      inputSchema: {},
      annotations: { readOnlyHint: true },
      schemaHash: hashMcpToolSchema({}),
      descriptorHash: hashMcpToolDescription({ serverId: 'srv1', originalName: 'list_issues', description: '', inputSchema: {},
        annotations: { readOnlyHint: true } })
    }
    const r = await evaluateToolCallGate(
      base({ toolName: readonlyEntry.mappedName, toolInput: {}, mcpQuerySource: 'public', mcpAccountAuthorization: 'authorized', mcpEntry: readonlyEntry, appDb: db })
    )
    expect(r.decision.type).toBe('require-confirm')
    if (r.decision.type === 'require-confirm') expect(r.decision.ruleId).toBe('mcp-readonly-allow')
  })

  it('桌面 browser navigate 命中域名信任缓存 → auto-allow；未命中 → require-confirm', async () => {
    const db = openDb()
    const input = { action: 'navigate', url: 'https://example.com' }
    const r1 = await evaluateToolCallGate(
      base({ toolName: 'browser', toolInput: input, appDb: db, browserConfig: { navigateRequiresConfirm: true } as never })
    )
    expect(r1.decision.type).toBe('require-confirm')

    const key = { kind: 'domain' as const, domain: 'example.com', level: 'domain-any-action' as const }
    const now = Date.now()
    new SqliteDecisionCache(getDbConnection(db)).record({
      id: canonicalKeyJson(key),
      key,
      decision: 'allow',
      lane: 'desktop',
      scope: 'persistent',
      createdAt: now,
      lastHitAt: now,
      hitCount: 0,
      source: 'user-confirm'
    })
    const r2 = await evaluateToolCallGate(
      base({ toolName: 'browser', toolInput: input, appDb: db, browserConfig: { navigateRequiresConfirm: true } as never })
    )
    expect(r2.decision.type).toBe('auto-allow')
    expect(r2.decision.ruleId).toBe('cache-hit')
  })

  it('桌面 browser act 高危 → require-confirm(browser-act-danger-ask)，不派生缓存键', async () => {
    const db = openDb()
    const r = await evaluateToolCallGate(
      base({
        toolName: 'browser',
        toolInput: { action: 'act', instruction: '点击支付' },
        appDb: db,
        browserConfig: { actRequiresConfirm: true } as never,
        currentPageUrl: 'https://shop.example.com',
        dangerAssessment: {
          dangerous: true,
          source: 'keyword',
          userReason: '支付',
          consequence: 'money'
        }
      })
    )
    expect(r.decision.type).toBe('require-confirm')
    if (r.decision.type === 'require-confirm') {
      expect(r.decision.ruleId).toBe('browser-act-danger-ask')
      // 高危 act 不注入 currentHost → 无 domain 记忆档位
      expect(r.decision.memoryTiers).toEqual([])
    }
  })

  it('run_script 远程含网络 → deny(script-network-deny-remote)，不回传冗余原始分析', async () => {
    const r = await evaluateToolCallGate(
      base({
        toolName: 'run_script',
        toolInput: { code: "import requests\nrequests.get('https://x.com')" },
        remoteContext: remoteContext()
      })
    )
    expect(r.decision).toMatchObject({ type: 'deny', ruleId: 'script-network-deny-remote' })
    expect(r).not.toHaveProperty('rawScriptAnalysis')
  })
})

describe('custom 套餐规则覆盖（动作域按 lane，B2）', () => {
  function dbWithDesktopOverride(action: 'ask' | 'allow' | 'auto-evaluator'): AppDatabase {
    const db = openDb()
    writePolicyPackages(db, { desktop: 'custom', wechat: 'standard', feishu: 'standard', automation: 'standard' })
    new PolicyRuleStore(getDbConnection(db)).setOverride({ ruleId: 'mcp-tool-ask', action })
    return db
  }

  it('覆盖为"询问"：user 确认（不经过快通道/评估器）', async () => {
    const db = dbWithDesktopOverride('ask')
    let evaluatorCalled = false
    const r = await evaluateToolCallGate(
      base({
        toolName: 'mcp__srv__query',
        toolInput: {},
        appDb: db,
        mcpEntry: {
          serverId: 'srv',
          serverName: 'Srv',
          originalName: 'query',
          mappedName: 'mcp__srv__query',
          description: '',
          inputSchema: {}
        },
        fileAutoApproval: async () => {
          evaluatorCalled = true
          return { approve: true }
        }
      })
    )
    expect(r.decision.type).toBe('require-confirm')
    if (r.decision.type === 'require-confirm') {
      expect(r.decision.ruleId).toBe('mcp-tool-ask')
      expect(r.decision.answerer).toBe('user')
    }
    expect(evaluatorCalled).toBe(false)
  })

  it('覆盖为"允许"：直接放行（不经过评估器）', async () => {
    const db = dbWithDesktopOverride('allow')
    let evaluatorCalled = false
    const r = await evaluateToolCallGate(
      base({
        toolName: 'mcp__srv__query',
        toolInput: {},
        appDb: db,
        mcpEntry: {
          serverId: 'srv',
          serverName: 'Srv',
          originalName: 'query',
          mappedName: 'mcp__srv__query',
          description: '',
          inputSchema: {}
        },
        fileAutoApproval: async () => {
          evaluatorCalled = true
          return { approve: false }
        }
      })
    )
    expect(r.decision.type).toBe('auto-allow')
    expect(r.decision.ruleId).toBe('mcp-tool-ask')
    expect(evaluatorCalled).toBe(false)
  })

  it('覆盖为"自动"：无确定性快通道（MCP 工具）→ 审批 Agent 裁决', async () => {
    const db = dbWithDesktopOverride('auto-evaluator')
    const declined = await evaluateToolCallGate(
      base({
        toolName: 'mcp__srv__query',
        toolInput: {},
        appDb: db,
        mcpEntry: {
          serverId: 'srv',
          serverName: 'Srv',
          originalName: 'query',
          mappedName: 'mcp__srv__query',
          description: '',
          inputSchema: {}
        }
      })
    )
    expect(declined.decision.type).toBe('require-confirm')
    if (declined.decision.type === 'require-confirm') {
      expect(declined.decision.ruleId).toBe('mcp-tool-ask')
      expect(declined.decision.answerer).toBe('agent')
    }
  })
})

describe('fileAutoApproved 显式结果字段（H2：自动批准审计不再依赖 ruleId）', () => {
  it('desktop write_file 快通道批准 → fileAutoApproved=true；未批准 → false', async () => {
    const approved = await evaluateToolCallGate(
      base({
        toolName: 'write_file',
        toolInput: { path: 'a.txt', content: 'x' },
        fileAutoApproval: async () => ({ approve: true })
      })
    )
    expect(approved.decision.type).toBe('auto-allow')
    expect(approved.fileAutoApproved).toBe(true)

    const declined = await evaluateToolCallGate(
      base({
        toolName: 'write_file',
        toolInput: { path: 'a.txt', content: 'x' },
        fileAutoApproval: async () => ({ approve: false, reason: '过大', reasonCode: 'oversize' })
      })
    )
    expect(declined.fileAutoApproved).toBe(false)
  })

  it('非写文件工具恒 false（预计算未跑）', async () => {
    const r = await evaluateToolCallGate(base())
    expect(r.fileAutoApproved).toBe(false)
  })
})

describe('automation result directory write permission', () => {
  it('user-confirmed result-write grants writes across the run archive without exact file bindings', async () => {
    const root = await fs.realpath(await makeTempDir('automation-output-scope-'))
    const scheduledFor = new Date(2026, 9, 18, 7, 0).getTime()
    const runOutputDir = path.join(root, '20261018')
    await fs.mkdir(runOutputDir)
    const taskRevision = 4
    const taskRunOutputScope = { outputDirectory: root, organization: 'daily' as const, scheduledFor, runOutputDir, taskRevision }
    const taskAccessPermissions: AutomationTaskAccessPermissions = {
      directories: [], tools: [],
      authorizationRecord: {
        id: 'result-write-receipt', actor: 'user-confirmation', source: 'task-preflight-confirmation', approvedAt: 1, taskRevision,
        permissions: [{ kind: 'result-write', outputDirectory: root, organization: 'daily' }]
      }
    }
    try {
      const allowed = await evaluateToolCallGate(base({
        lane: 'automation', workDir: runOutputDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [], taskAccessPermissions,
        taskRunOutputScope, toolName: 'write_file', toolInput: { path: path.join(runOutputDir, 'summary.md'), content: '# Summary' }
      } as never))
      expect(allowed.decision, JSON.stringify({ decision: allowed.decision, facts: allowed.facts, outputScope: allowed.automationOutputScope })).toMatchObject({ type: 'auto-allow', ruleId: 'automation-bound-output-write-allow' })
      expect(allowed.facts.signals).toContainEqual({ kind: 'automation-output-binding', status: 'matched' })
      expect(allowed).toMatchObject({ automationOutputScope: taskRunOutputScope })

      const escaped = await evaluateToolCallGate(base({
        lane: 'automation', workDir: runOutputDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [], taskAccessPermissions,
        taskRunOutputScope, toolName: 'write_file', toolInput: { path: path.join(root, 'outside.md'), content: 'outside' }
      } as never))
      expect(escaped.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })

      const missingReceipt = await evaluateToolCallGate(base({
        lane: 'automation', workDir: runOutputDir, userDataDir: path.join(root, 'userdata'), taskWorkDirs: [],
        taskRunOutputScope, toolName: 'write_file', toolInput: { path: path.join(runOutputDir, 'no-grant.md'), content: 'outside' }
      } as never))
      expect(missingReceipt.decision).toMatchObject({ type: 'deny', ruleId: 'automation-write-deny' })
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('D4 脚本记忆键绑定事实提取版本', () => {
  it('版本化脚本事实派生 extractorVersion 四元组键，缺版本不派生旧三元组', async () => {
    const { deriveCacheKeys } = await import('../../src/shared/policy/policyEngine')
    const extractorVersion = '{"invocation-facts":"v1","script-analysis":"v2"}'
    const facts = {
      toolName: 'run_script', actionClass: 'execute' as const, baseRiskLevel: 'high' as const, summary: { text: 'script' }, extractorVersion,
      signals: [
        { kind: 'script-analysis' as const, findings: [], coverage: 'complete' as const, totalCount: 0, uncertainties: [{ kind: 'path-analysis-unmodeled-call' as const, range: { startLine: 1, startCol: 1, endLine: 1, endCol: 4 }, sourceStatus: 'resolved' as const, dynamicAccess: false }] },
        { kind: 'script-path-extraction' as const, completeness: 'unknown' as const, unknownReason: 'unmodeled-call' as const, dynamicAccess: false, contentDigest: 'a'.repeat(64), workdirDigest: 'b'.repeat(64) }
      ]
    }
    expect(deriveCacheKeys(facts, 'session-1', 'desktop')).toContainEqual({ kind: 'script-content', extractorVersion, digest: 'a'.repeat(64), workdirDigest: 'b'.repeat(64), sessionId: 'session-1' })
    expect(deriveCacheKeys({ ...facts, extractorVersion: undefined }, 'session-1', 'desktop')).toEqual([])
  })
})
