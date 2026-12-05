export type ExecutionIsolationMode = 'unsandboxed' | 'sandboxed'
export type ExecutionSandboxNetworkMode = 'inherit' | 'none'

export interface ExecutionIsolationMetadata {
  readonly mode: ExecutionIsolationMode
  readonly network: ExecutionSandboxNetworkMode
  readonly providerId: string
}

export interface SandboxExecRequest {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string | undefined>
  readonly stdio?: unknown
  readonly windowsHide?: boolean
  readonly shell?: boolean
  readonly detached?: boolean
}

export interface SandboxChildProcessLike {
  readonly pid?: number
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null
  readonly stdin: { write(chunk: string | Buffer): unknown; end(): unknown } | null
  on(event: string, listener: (...args: any[]) => void): unknown
  once(event: string, listener: (...args: any[]) => void): unknown
  kill(signal?: string | number): boolean
}

export interface ExecutionSandboxProvider {
  readonly isolation: ExecutionIsolationMetadata
  exec(request: SandboxExecRequest): SandboxChildProcessLike
}
