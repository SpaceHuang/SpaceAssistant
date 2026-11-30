import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process'
import type {
  ExecutionIsolationMetadata,
  ExecutionSandboxProvider,
  SandboxExecRequest
} from '../../src/shared/security/sandboxProvider'

export class UnsandboxedHostProvider implements ExecutionSandboxProvider {
  readonly isolation: ExecutionIsolationMetadata = {
    mode: 'unsandboxed',
    network: 'inherit',
    providerId: 'host-unsandboxed'
  }

  exec(request: SandboxExecRequest): ChildProcess {
    return spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: request.env,
      ...(request.stdio !== undefined ? { stdio: request.stdio as StdioOptions } : {}),
      ...(request.windowsHide !== undefined ? { windowsHide: request.windowsHide } : {}),
      ...(request.shell !== undefined ? { shell: request.shell } : {}),
      ...(request.detached !== undefined ? { detached: request.detached } : {})
    })
  }
}

export function createUnsandboxedHostProvider(): ExecutionSandboxProvider {
  return new UnsandboxedHostProvider()
}

export const defaultUnsandboxedHostProvider: ExecutionSandboxProvider = new UnsandboxedHostProvider()
