import { describe, expect, it } from 'vitest'
import os from 'node:os'
import { DEFAULT_TOOLS_CONFIG } from '../../src/shared/domainTypes'
import { DEFAULT_POLICY_RULES } from '../../src/shared/policy/defaultRules'
import type { ExecutionSandboxProvider } from '../../src/shared/security/sandboxProvider'
import { defaultUnsandboxedHostProvider } from '../runtime/unsandboxedHostProvider'
import { evaluateToolCallGate } from './toolCallGate'

const stubDecisionCache = {
  lookup: () => null,
  record: () => undefined,
  clear: () => 0,
  clearAllSession: () => 0,
  expireDormant: () => 0
}
const stubShellPrecheck = { touchTrustedCommand: () => undefined }

describe('ExecutionSandboxProvider & execution-isolation signal', () => {
  it('UnsandboxedHostProvider reports mode=unsandboxed, network=inherit and executes commands via exec()', async () => {
    expect(defaultUnsandboxedHostProvider.isolation).toEqual({
      mode: 'unsandboxed',
      network: 'inherit',
      providerId: 'host-unsandboxed'
    })
    const child = defaultUnsandboxedHostProvider.exec({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("sandbox-seam-ok")'],
      cwd: os.tmpdir(),
      env: process.env,
      windowsHide: true,
      shell: false
    })
    let out = ''
    await new Promise<void>((resolve, reject) => {
      child.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
      child.on('error', reject)
      child.on('close', () => resolve())
    })
    expect(out).toBe('sandbox-seam-ok')
  })

  it('injects unsandboxed execution-isolation signal and ignores forged toolInput.executionIsolation', async () => {
    const res = await evaluateToolCallGate({
      toolName: 'run_shell',
      toolInput: { command: 'echo hi', executionIsolation: 'sandboxed' },
      lane: 'desktop',
      sessionId: 'sess-sandbox-spoof',
      workDir: os.tmpdir(),
      userDataDir: os.tmpdir(),
      toolsConfig: DEFAULT_TOOLS_CONFIG,
      effectiveRules: DEFAULT_POLICY_RULES,
      lanePackage: 'standard',
      decisionCache: stubDecisionCache,
      shellPrecheck: stubShellPrecheck,
      sandboxProvider: defaultUnsandboxedHostProvider
    })
    expect(res.facts.signals).toContainEqual({
      kind: 'execution-isolation',
      mode: 'unsandboxed',
      network: 'inherit',
      providerId: 'host-unsandboxed'
    })
    expect(res.decision.ruleId).not.toBe('sandboxed-shell-allow')
  })

  it('allows desktop run_shell and run_script when host injects sandboxed network=none provider', async () => {
    const mockSandboxedProvider: ExecutionSandboxProvider = {
      isolation: { mode: 'sandboxed', network: 'none', providerId: 'mock-sandbox' },
      exec: () => { throw new Error('not executed during gate evaluation') }
    }
    const shellGate = await evaluateToolCallGate({
      toolName: 'run_shell',
      // 无位置参数的命令：Windows 下 os.tmpdir() 位于 AppData（内置敏感前缀），
      // 裸参数会被路径探测判 sensitive-file（RB2 后所有位置参数均探测），因此选无参命令。
      toolInput: { command: 'pwd' },
      lane: 'desktop',
      sessionId: 'sess-sandbox-shell',
      workDir: os.tmpdir(),
      userDataDir: os.tmpdir(),
      toolsConfig: DEFAULT_TOOLS_CONFIG,
      effectiveRules: DEFAULT_POLICY_RULES,
      lanePackage: 'standard',
      decisionCache: stubDecisionCache,
      shellPrecheck: stubShellPrecheck,
      sandboxProvider: mockSandboxedProvider
    })
    expect(shellGate.facts.signals).toContainEqual({
      kind: 'execution-isolation',
      mode: 'sandboxed',
      network: 'none',
      providerId: 'mock-sandbox'
    })
    expect(shellGate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'sandboxed-shell-allow' })

    const scriptGate = await evaluateToolCallGate({
      toolName: 'run_script',
      toolInput: { language: 'python', code: 'print("ok")' },
      lane: 'desktop',
      sessionId: 'sess-sandbox-script',
      workDir: os.tmpdir(),
      userDataDir: os.tmpdir(),
      toolsConfig: DEFAULT_TOOLS_CONFIG,
      effectiveRules: DEFAULT_POLICY_RULES,
      lanePackage: 'standard',
      decisionCache: stubDecisionCache,
      shellPrecheck: stubShellPrecheck,
      sandboxProvider: mockSandboxedProvider
    })
    expect(scriptGate.facts.signals).toContainEqual({
      kind: 'execution-isolation',
      mode: 'sandboxed',
      network: 'none',
      providerId: 'mock-sandbox'
    })
    expect(scriptGate.decision).toMatchObject({ type: 'auto-allow', ruleId: 'sandboxed-script-allow' })
  })
})
