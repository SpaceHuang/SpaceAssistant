import { describe, expect, it } from 'vitest'
import type { EnvFacts } from '../../../src/shared/confirmation/types'
import { classifyPath, classifyPathWithSymlink } from '../../pathSecurity'
import { extractBrowserSignals } from './browserDomainExtractor'
import { extractOutboundTarget, extractLarkSubcommand } from './outboundExtractors'
import { runExtractors } from './runExtractors'
import { classifyShellCommand, parseSimpleShellCommand } from '../../shell/shellQuickClassifier'

const env: EnvFacts = {
  os: 'win32',
  workDir: 'C:\\work',
  sensitivePaths: ['C:\\work\\secrets', '/root/.ssh']
}

function signalKinds(signals: { kind: string }[]): string[] {
  return signals.map((s) => s.kind)
}

describe('shellQuickClassifier extractor adapter', () => {
  it('emits read-only / unknown command effects via runExtractors', () => {
    const read = runExtractors({ toolName: 'run_shell', actionClass: 'execute', riskLevel: 'high', extractors: ['command-sequence'] }, { command: 'cat report.txt' }, { os: 'darwin', workDir: '/workspace', sensitivePaths: [] })
    expect(read.signals).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'command-effect', effect: 'read-only' }),
      expect.objectContaining({ kind: 'shell-analysis-completeness', completeness: 'complete', unknownReasons: [] })
    ]))
    const unknown = runExtractors({ toolName: 'run_shell', actionClass: 'execute', riskLevel: 'high', extractors: ['command-sequence'] }, { command: 'echo "unterminated' }, { os: 'darwin', workDir: '/workspace', sensitivePaths: [] })
    expect(unknown.signals).toContainEqual(expect.objectContaining({ kind: 'command-effect', effect: 'unknown' }))
    expect(unknown.signals).toContainEqual(expect.objectContaining({ kind: 'shell-analysis-completeness', completeness: 'partial' }))
    expect(classifyShellCommand('git -c core.fsmonitor=helper status', 'linux').commandEffect).toBe('unknown')
    expect(classifyShellCommand('git status', 'linux').commandEffect).toBe('unknown')
  })

  it('keeps variant-bypass and quote/whitespace normalization intact', () => {
    const a = runExtractors({ toolName: 'run_shell', actionClass: 'execute', riskLevel: 'high', extractors: ['command-sequence'] }, { command: 'ping "baidu.com"' }, env)
    const b = runExtractors({ toolName: 'run_shell', actionClass: 'execute', riskLevel: 'high', extractors: ['command-sequence'] }, { command: '  ping   baidu.com ' }, env)
    const sig = (r: typeof a) => r.signals.filter((s): s is Extract<typeof s, { kind: 'command-sequence' }> => s.kind === 'command-sequence').flatMap((s) => s.commands.map((c) => c.signature))
    expect(sig(a)).toEqual(sig(b))
    expect(parseSimpleShellCommand('ping baidu.com').persistable).toBe(true)
    expect(parseSimpleShellCommand('cd x && cmd').persistable).toBe(false)
    expect(parseSimpleShellCommand('FOO=1 cmd').persistable).toBe(false)
  })
})

describe('pathClassifier', () => {
  it('工作目录内路径归为 workdir-normal', () => {
    expect(classifyPath('a.txt', env)).toBe('workdir-normal')
  })
  it('相对路径超出工作目录归为 outside-workdir', () => {
    expect(classifyPath('..\\..\\secret.txt', env)).toBe('outside-workdir')
  })
  it('敏感路径归为 sensitive-file', () => {
    expect(classifyPath('secrets\\key.pem', env)).toBe('sensitive-file')
  })
  it('系统目录归为 system-dir', () => {
    expect(classifyPath('C:\\Windows\\System32\\x.dll', env)).toBe('system-dir')
  })
  it('Windows drive 与 UNC 路径在非 Windows 主机上仍按 Windows 语义分类', () => {
    expect(classifyPath('C:\\Windows\\System32\\x.dll', env)).toBe('system-dir')
    expect(classifyPath('\\\\server\\share\\secret.txt', env)).toBe('outside-workdir')
  })
  it('POSIX 绝对敏感路径保持 sensitive-file 分类', () => {
    expect(classifyPath('/root/.ssh/id_ed25519', env)).toBe('sensitive-file')
  })
  // 用例模拟 darwin 环境并依赖宿主真实 fs 的 realpath：Windows 宿主上 POSIX 形式路径无法解析（junction 也不适用），由 POSIX 宿主覆盖
  const itDarwinSymlink = process.platform === 'win32' ? it.skip : it
  itDarwinSymlink('解析 symlink 后识别 workdir 外目标', async () => {
    const fs = await import('fs/promises')
    const os = await import('os')
    const path = await import('path')
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'path-classifier-symlink-'))
    try {
      const outside = path.join(root, 'outside')
      const work = path.join(root, 'work')
      await fs.mkdir(outside)
      await fs.mkdir(work)
      await fs.writeFile(path.join(outside, 'secret.txt'), 'secret')
      await fs.symlink(outside, path.join(work, 'link'), 'dir')
      expect(await classifyPathWithSymlink('link/secret.txt', { os: 'darwin', workDir: work, sensitivePaths: [] })).toBe('outside-workdir')
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  })
})

describe('runExtractors', () => {
  it('run_shell 编排产出 command-sequence 信号', () => {
    const facts = runExtractors(
      { toolName: 'run_shell', actionClass: 'execute', riskLevel: 'high', extractors: ['command-sequence'] },
      { command: 'ping baidu.com' },
      env
    )
    expect(signalKinds(facts.signals)).toContain('command-sequence')
    expect(facts.actionClass).toBe('execute')
    expect(facts.baseRiskLevel).toBe('high')
  })

  it('write_file 编排产出 path-target 信号', () => {
    const facts = runExtractors(
      { toolName: 'write_file', actionClass: 'write', riskLevel: 'medium', extractors: ['path-classifier'] },
      { path: 'secrets\\key.pem', content: 'x' },
      env
    )
    const pt = facts.signals.find((s) => s.kind === 'path-target')
    expect(pt && pt.kind === 'path-target' && pt.zone).toBe('sensitive-file')
  })
})

describe('browserDomainExtractor', () => {
  it('提取 network-egress / outbound-target 域名信号', () => {
    const r = extractBrowserSignals({ action: 'navigate', url: 'https://example.com/a' }, env)
    const ne = r.signals.find((s) => s.kind === 'network-egress')
    expect(ne && ne.kind === 'network-egress' && ne.domains).toEqual(['example.com'])
    expect(r.signals.some((s) => s.kind === 'outbound-target')).toBe(true)
  })

  it('域名可经 decideTool 产出（browser descriptor）', () => {
    const facts = runExtractors(
      { toolName: 'browser', actionClass: 'outbound', riskLevel: 'medium', extractors: ['browser-domain'] },
      { action: 'navigate', url: 'https://example.com' },
      env
    )
    expect(facts.signals.some((s) => s.kind === 'network-egress')).toBe(true)
  })

  it.each([
    { action: 'navigate', url: 'https://example.com/search?q=public', expected: { sideEffect: 'navigate', querySensitivity: 'public' } },
    { action: 'act', instruction: 'search my private account balance', expected: { sideEffect: 'read', querySensitivity: 'private' } },
    { action: 'act', instruction: 'upload the selected file', expected: { sideEffect: 'upload', querySensitivity: 'unknown' } },
    { action: 'act', instruction: 'submit payment and authorize account', expected: { sideEffect: 'payment', querySensitivity: 'private' } },
    { action: 'act', instruction: 'delete this record', expected: { sideEffect: 'delete', querySensitivity: 'unknown' } },
  ] as const)('3.2.7 RED: browser $action action extracts side effect and query sensitivity', ({ action, expected, ...input }) => {
    const r = extractBrowserSignals({ action, ...input }, env)
    expect(r.signals.find((signal) => signal.kind === 'browser-action')).toMatchObject({
      kind: 'browser-action', sideEffect: expected.sideEffect, querySensitivity: expected.querySensitivity
    })
  })
})

describe('outbound / lark 提取器', () => {
  it('wechat_send 接收者 → outbound-target 信号', () => {
    const r = extractOutboundTarget({ userId: 'u1', text: 'hi' })
    const t = r.signals.find((s) => s.kind === 'outbound-target')
    expect(t && t.kind === 'outbound-target' && t.recipient).toBe('u1')
  })

  it('lark 子命令 → outbound-target（读/写分类复用 classifyLarkCliImpact）', () => {
    const r = extractLarkSubcommand({ args: ['message', 'send', '--chat-id', 'oc_x', '--text', 'x'] })
    expect(r.signals.some((s) => s.kind === 'outbound-target')).toBe(true)
    expect(r.summary).toContain('写')
  })

  it('飞书出站正文进入 outbound-content facts，敏感正文产生 credential evidence', () => {
    const r = extractLarkSubcommand({ args: ['message', 'send', '--chat-id', 'oc_x', '--text', 'password=supersecret'] })
    expect(r.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    }))
  })

  it('飞书 mail send 正文进入 outbound-content facts，敏感正文产生 credential evidence', () => {
    const r = extractLarkSubcommand({ args: ['mail', 'send', '--to', 'owner@example.test', '--text', 'password=supersecret'] })
    expect(r.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'complete', evidenceKinds: ['credential-like-pattern']
    }))
  })

  it('飞书 mail send 正文缺失时明确报告检查不可用', () => {
    const r = extractLarkSubcommand({ args: ['mail', 'send', '--to', 'owner@example.test'] })
    expect(r.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'unavailable', evidenceKinds: []
    }))
  })

  it('飞书发送正文缺失时明确报告检查不可用', () => {
    const r = extractLarkSubcommand({ args: ['message', 'send', '--chat-id', 'oc_x'] })
    expect(r.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'unavailable', evidenceKinds: []
    }))
  })

  it('飞书消息带文件附件时将正文检查标记为部分覆盖', () => {
    const r = extractLarkSubcommand({ args: ['message', 'send', '--chat-id', 'oc_x', '--text', 'report', '--file', '/tmp/report.txt'] })
    expect(r.signals).toContainEqual(expect.objectContaining({
      kind: 'outbound-content', inspectionCoverage: 'partial', evidenceKinds: []
    }))
  })

  it('runExtractors 支持 run_lark_cli 的 lark-subcommand', () => {
    const facts = runExtractors(
      { toolName: 'run_lark_cli', actionClass: 'execute', riskLevel: 'high', extractors: ['lark-subcommand'] },
      { args: ['doc', 'get', '--token', 'x'] },
      env
    )
    expect(facts.signals.some((s) => s.kind === 'outbound-target')).toBe(true)
    expect(facts.signals).toContainEqual(expect.objectContaining({ kind: 'lark-subcommand', impact: 'read', category: 'read', completeness: 'complete' }))
  })

  it('run_lark_cli message send facts are classified as outbound actions', () => {
    const facts = runExtractors(
      { toolName: 'run_lark_cli', actionClass: 'execute', riskLevel: 'high', extractors: ['lark-subcommand'] },
      { args: ['message', 'send', '--chat-id', 'oc_x', '--text', 'hello'] }, env
    )
    expect(facts.actionClass).toBe('outbound')
  })

  it('lark message target is compared to host-authenticated Feishu identity, not model-authored identity', () => {
    const descriptor = { toolName: 'run_lark_cli', actionClass: 'execute' as const, riskLevel: 'high' as const, extractors: ['lark-subcommand'] }
    const self = runExtractors(descriptor, { args: ['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_owner'] }, env,
      { trustedFeishuActorOpenId: 'ou_owner' })
    const other = runExtractors(descriptor, { args: ['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_other'] }, env,
      { trustedFeishuActorOpenId: 'ou_owner' })
    const untrusted = runExtractors(descriptor, { args: ['message', 'send', '--receive-id-type', 'open_id', '--receive-id', 'ou_owner'] }, env)
    expect(self.signals).toContainEqual(expect.objectContaining({ kind: 'lark-subcommand', messageTarget: 'self' }))
    expect(other.signals).toContainEqual(expect.objectContaining({ kind: 'lark-subcommand', messageTarget: 'direct-other' }))
    expect(untrusted.signals).toContainEqual(expect.objectContaining({ kind: 'lark-subcommand', messageTarget: 'unknown' }))
  })

  it.each([
    { args: ['doc', 'update', '--token', 'd1'], expected: { impact: 'low_write', category: 'doc_write', completeness: 'complete' } },
    { args: ['api', 'invoke', '--path', '/docs'], expected: { impact: 'unknown', category: 'unknown', completeness: 'partial' } },
    { args: ['doc', 'delete', '--token', 'd1'], expected: { impact: 'high_impact', category: 'delete', completeness: 'complete' } },
    { args: ['message', 'send', '--receive-id', 'ou_1'], expected: { impact: 'low_write', category: 'message', completeness: 'complete' } },
    { args: ['doc', 'permission', 'update', '--token', 'd1'], expected: { impact: 'high_impact', category: 'permission', completeness: 'complete' } }
  ])('3.2.9/3.2.10: lark facts carry the classified impact and completeness', ({ args, expected }) => {
    const facts = runExtractors(
      { toolName: 'run_lark_cli', actionClass: 'execute', riskLevel: 'high', extractors: ['lark-subcommand'] },
      { args }, env
    )
    expect(facts.signals).toContainEqual(expect.objectContaining({ kind: 'lark-subcommand', ...expected }))
  })
})
