import fs from 'fs/promises'
import os from 'os'
import path from 'path'
import type { Stats } from 'fs'
import type { AutomationRunOutputScope, TargetBinding } from '../src/shared/automationTaskTypes'
import type { EnvFacts, ExecutionLane, PathZone } from '../src/shared/confirmation/types'
import { matchMountAnchor, type MountAnchor } from './confirmation/extractors/mountAnchors'
import { matchesAutomationRunOutputWriteTarget, matchesBoundOutputWriteTarget } from './butler/taskOutputDirectory'

/** 规范化相对路径参数（统一 `/` 分隔符，去掉 leading slash） */
export function normalizeRelPathInput(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
}

/** 防止路径穿越：resolved 必须落在 basePath 之下（含 Windows 大小写/分隔符） */
export function resolveSafePath(basePath: string, relativePath: string): string {
  const base = path.resolve(basePath)
  const resolved = path.isAbsolute(relativePath) || isWindowsAbsolute(relativePath)
    ? path.resolve(relativePath)
    : path.resolve(base, normalizeRelPathInput(relativePath))
  const rel = path.relative(base, resolved)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('路径超出工作目录范围')
  }
  return resolved
}

function assertInsideBase(baseReal: string, candidateReal: string): void {
  const rel = path.relative(baseReal, candidateReal)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('路径超出工作目录范围')
  }
}

/** 解析 realpath 后再次校验仍在工作目录内（用于跟符号链接；读路径使用） */
export async function resolveSafePathReal(basePath: string, relativePath: string): Promise<string> {
  const resolved = resolveSafePath(basePath, relativePath)
  try {
    const baseReal = await fs.realpath(path.resolve(basePath))
    const targetReal = await fs.realpath(resolved)
    assertInsideBase(baseReal, targetReal)
    return targetReal
  } catch (e) {
    if (e instanceof Error && e.message.includes('路径超出')) throw e
    return resolved
  }
}

function isAbsolutePathInput(p: string): boolean {
  return path.isAbsolute(p) || path.win32.isAbsolute(p) || /^\\\\/.test(p)
}

/**
 * 解析落在 workDir 内的路径：相对路径走 resolveSafePathReal；
 * 绝对路径直接校验包含关系（不得再当相对路径二次拼接，否则会剥掉前导 `/` 后嵌套出 Users/...）。
 */
export async function resolveSafeWorkDirPath(workDir: string, pathInput: string): Promise<string> {
  const trimmed = pathInput.trim()
  if (!trimmed) throw new Error('路径超出工作目录范围')

  if (!isAbsolutePathInput(trimmed)) {
    return resolveSafePathReal(workDir, trimmed)
  }

  const base = path.resolve(workDir)
  const resolved = path.resolve(trimmed)
  assertInsideBase(base, resolved)

  try {
    const baseReal = await fs.realpath(base)
    const targetReal = await fs.realpath(resolved)
    assertInsideBase(baseReal, targetReal)
    return targetReal
  } catch (e) {
    if (e instanceof Error && e.message.includes('路径超出')) throw e
    return resolved
  }
}

/** 读类工具允许的附加只读根；每个根仍经过 realpath 校验，且不影响写入路径策略。 */
export async function resolveSafeReadPath(workDir: string, pathInput: string, extraRoots: string[] = []): Promise<string> {
  try {
    return await resolveSafeWorkDirPath(workDir, pathInput)
  } catch (error) {
    const trimmed = pathInput.trim()
    if (!isAbsolutePathInput(trimmed)) throw error
    const candidate = path.resolve(trimmed)
    for (const root of extraRoots) {
      try {
        const rootReal = await fs.realpath(path.resolve(root))
        const candidateReal = await fs.realpath(candidate)
        assertInsideBase(rootReal, candidateReal)
        return candidateReal
      } catch (rootError) {
        if (rootError instanceof Error && rootError.message.includes('路径超出')) continue
      }
    }
    throw error
  }
}

export type SafeWriteTarget = {
  /** 词法解析后的目标绝对路径（不跟随符号链接） */
  targetPath: string
  /** 最近存在父目录的 realpath */
  parentReal: string
  /** 目标是否已存在且为普通文件 */
  existed: boolean
  /** 已存在目标的 lstat 快照（用于后续 identity 比对） */
  existingStat: Stats | null
}

/**
 * 受控写入路径解析：词法边界 → 逐段 lstat（拒 symlink/非目录）→
 * 工作目录根与最近存在父目录 realpath 包含校验。
 * 目标已存在时必须是普通文件。
 * 返回的 targetPath 落在 parentReal 之下（与读路径 realpath 键一致）。
 */
export async function resolveSafeWriteTarget(
  basePath: string,
  relativePath: string
): Promise<SafeWriteTarget> {
  const base = path.resolve(basePath)
  const lexicalTarget = resolveSafePath(base, relativePath)

  let baseLstat: Stats
  try {
    baseLstat = await fs.lstat(base)
  } catch {
    throw new Error('工作目录不可用')
  }
  if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) {
    throw new Error('工作目录不可用')
  }

  const baseReal = await fs.realpath(base)

  const relFromBase = path.relative(base, lexicalTarget)
  const segments = relFromBase.split(path.sep).filter(Boolean)
  let walked = base
  let nearestExistingParent = base
  let nearestExistingParentReal = baseReal

  const toCanonical = (lexical: string): string => {
    const suffix = path.relative(nearestExistingParent, lexical)
    return path.join(nearestExistingParentReal, suffix)
  }

  for (let i = 0; i < segments.length; i++) {
    const isLast = i === segments.length - 1
    walked = path.join(walked, segments[i]!)
    let st: Stats
    try {
      st = await fs.lstat(walked)
    } catch (e: unknown) {
      const code = e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : ''
      if (code === 'ENOENT') {
        if (!isLast) {
          break
        }
        const targetPath = toCanonical(lexicalTarget)
        assertInsideBase(baseReal, path.dirname(targetPath) === nearestExistingParentReal
          ? nearestExistingParentReal
          : path.dirname(targetPath))
        // 确保目标本身在 baseReal 内
        assertInsideBase(baseReal, targetPath)
        return {
          targetPath,
          parentReal: nearestExistingParentReal,
          existed: false,
          existingStat: null
        }
      }
      throw new Error('路径组件无法判定')
    }

    if (st.isSymbolicLink()) {
      throw new Error('路径包含符号链接，拒绝写入')
    }
    if (isLast) {
      if (!st.isFile()) {
        throw new Error('写入目标必须是普通文件')
      }
      if (typeof st.nlink === 'number' && st.nlink > 1) {
        throw new Error('拒绝写入硬链接目标')
      }
      const targetPath = toCanonical(lexicalTarget)
      assertInsideBase(baseReal, targetPath)
      return {
        targetPath,
        parentReal: nearestExistingParentReal,
        existed: true,
        existingStat: st
      }
    }
    if (!st.isDirectory()) {
      throw new Error('路径组件不是目录')
    }
    nearestExistingParent = walked
    nearestExistingParentReal = await fs.realpath(walked)
    assertInsideBase(baseReal, nearestExistingParentReal)
  }

  const targetPath = toCanonical(lexicalTarget)
  assertInsideBase(baseReal, targetPath)
  return {
    targetPath,
    parentReal: nearestExistingParentReal,
    existed: false,
    existingStat: null
  }
}

// ---------------------------------------------------------------------------
// 统一敏感路径规则与路径区域/目标事实探测（原 shellSensitivePaths / readPathFacts / writePathFacts / pathClassifier）
// ---------------------------------------------------------------------------

export type ShellPathPlatform = 'win32' | 'posix' | 'darwin'
export type ReadTargetKind = 'file' | 'directory' | 'missing' | 'symlink' | 'special' | 'unknown'
export type WriteTargetKind = 'file' | 'directory' | 'missing' | 'symlink' | 'hardlink' | 'special' | 'unknown'
export type WritePathIdentity = { dev: number; ino: number; mode: number; size: number; mtimeMs: number; nlink: number }
export type { MountAnchor } from './confirmation/extractors/mountAnchors'

export type ReadPathFact = {
  rawPath: string
  normalizedPath: string
  zone: PathZone
  targetKind: ReadTargetKind
  resolvedKind?: 'file' | 'directory' | 'special'
  identity?: { dev: number; ino: number; mode: number; size: number; mtimeMs: number }
  scope?: 'single-target' | 'direct-entries-snapshot'
  /** wiki 挂载命中时的 workDir 相对词汇路径（审批卡片/审计/信号判定用） */
  vocabularyPath?: string
  /** wiki 挂载命中时的包含判定基准（= realBase）；写范围分类以此为根 */
  scopeBase?: string
}

export type WritePathFact = {
  rawPath: string
  normalizedPath: string
  zone: PathZone
  targetKind: WriteTargetKind
  parentReal: string
  parentIdentity: WritePathIdentity
  identity?: WritePathIdentity
  /** wiki 挂载命中时的 workDir 相对词汇路径（与 Agent 入参逐字一致） */
  vocabularyPath?: string
  /** wiki 挂载命中时的包含判定基准（= realBase）；写范围分类以此为根 */
  scopeBase?: string
}

export type PathProbeInput = {
  rawPath: string
  workDir: string
  /** Task-scoped roots; when present classification uses their union. */
  workDirs?: readonly string[]
  userDataDir: string
  homeDir: string
  customSensitivePrefixes: readonly string[]
  /** wiki 挂载锚点（gate 以 resolveWikiMount 结果构造；缺省 = 行为与现状逐字节一致） */
  mountAnchors?: readonly MountAnchor[]
  /** wiki 启用时 gate 传入的敏感根豁免（仅含共享库子树；豁免优先） */
  sensitiveRootExemptions?: readonly string[]
}

export type WritePathProbeInput = PathProbeInput

export class ReadPathProbeError extends Error {
  readonly failureClass = 'environment' as const
  readonly caseId = 'read-path-probe-environment-error' as const

  constructor(readonly code: string) {
    super('读取目标事实探测失败')
    this.name = 'ReadPathProbeError'
  }
}

export class WritePathProbeError extends Error {
  readonly failureClass = 'environment' as const
  readonly caseId: string

  constructor(readonly code: string, caseId = 'write-path-probe-environment-error') {
    super('写入目标事实探测失败')
    this.name = 'WritePathProbeError'
    this.caseId = caseId
  }
}

function expandHome(p: string, home: string, platform: ShellPathPlatform): string {
  const pp = platform === 'win32' ? path.win32 : path.posix
  if (p.startsWith('~/') || p === '~') {
    return pp.join(home, p.slice(1))
  }
  if (platform === 'win32' && p.startsWith('%USERPROFILE%')) {
    const rest = p.slice('%USERPROFILE%'.length).replace(/^[/\\]/, '')
    return path.win32.join(home, rest)
  }
  return p
}

export function getBuiltinSensitivePrefixes(
  userDataDir?: string,
  platform: ShellPathPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix',
  homeDir = os.homedir()
): string[] {
  const pp = platform === 'win32' ? path.win32 : path.posix
  const prefixes: string[] = [
    pp.join(homeDir, '.ssh'),
    pp.join(homeDir, '.gnupg'),
    pp.join(homeDir, '.env')
  ]
  if (platform === 'win32') {
    prefixes.push(pp.join(homeDir, 'AppData', 'Roaming'))
    prefixes.push(pp.join('C:', 'Windows'))
  } else if (platform === 'darwin') {
    prefixes.push(pp.join(homeDir, 'Library'))
  }
  if (userDataDir) prefixes.push(userDataDir)
  return prefixes.map((p) => pp.normalize(expandHome(p, homeDir, platform)).toLowerCase())
}

export function getEffectiveSensitivePrefixes(
  userDataDir?: string,
  customPrefixes: readonly string[] = [],
  platform: ShellPathPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix',
  homeDir = os.homedir()
): string[] {
  const pp = platform === 'win32' ? path.win32 : path.posix
  return [...new Set([
    ...getBuiltinSensitivePrefixes(userDataDir, platform, homeDir),
    ...customPrefixes.map((prefix) => pp.normalize(expandHome(prefix, homeDir, platform)).toLowerCase())
  ])]
}

export function matchSensitive(input: {
  resolvedPath: string
  userDataDir?: string
  homeDir?: string
  platform?: ShellPathPlatform
  builtinPrefixes?: readonly string[]
  customPrefixes?: readonly string[]
}): { sensitive: boolean; matchedBy?: 'builtin' | 'custom' | 'env-name' | 'secrets-directory' } {
  const platform = input.platform ?? (process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix')
  const pp = platform === 'win32' ? path.win32 : path.posix
  const home = input.homeDir ?? os.homedir()
  const normalized = pp.normalize(input.resolvedPath).toLowerCase()
  const builtin = input.builtinPrefixes ?? getBuiltinSensitivePrefixes(input.userDataDir, platform, home)
  const custom = input.customPrefixes ?? []
  const matches = (prefix: string) => {
    const normalizedPrefix = pp.normalize(expandHome(prefix, home, platform)).toLowerCase()
    return normalized === normalizedPrefix || normalized.startsWith(normalizedPrefix + pp.sep)
  }
  if (builtin.some(matches)) return { sensitive: true, matchedBy: 'builtin' }
  if (custom.some(matches)) return { sensitive: true, matchedBy: 'custom' }
  if (normalized.endsWith('.env') || normalized.includes(`${pp.sep}.env.`)) return { sensitive: true, matchedBy: 'env-name' }
  if (normalized.includes(`${pp.sep}secrets${pp.sep}`)) return { sensitive: true, matchedBy: 'secrets-directory' }
  return { sensitive: false }
}

export function isSensitivePath(
  resolvedPath: string,
  userDataDir?: string,
  customPrefixes?: string[],
  platform: ShellPathPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix'
): boolean {
  return matchSensitive({ resolvedPath, userDataDir, customPrefixes, platform }).sensitive
}

export function isProtectedShellPath(
  resolvedPath: string,
  userDataDir?: string,
  customSensitivePrefixes?: string[],
  platform: ShellPathPlatform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix',
  _homeDir?: string
): boolean {
  const posixUserSecret = platform !== 'win32' && /^\/(?:home|Users)\/[^/]+\/\.(?:ssh|aws|gnupg|kube|docker|npmrc|pypirc|git-credentials|netrc)(?:\/|$)/.test(resolvedPath.replace(/\\/g, '/'))
  return isSensitivePath(resolvedPath, userDataDir, customSensitivePrefixes, platform) || isSystemDirectory(resolvedPath) || posixUserSecret
}

function isWindowsAbsolute(value: string): boolean {
  return /^[a-z]:[\\/]/i.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value)
}

function normalizeForZone(value: string, platform: 'win32' | 'posix' = isWindowsAbsolute(value) ? 'win32' : 'posix'): string {
  const resolved = isWindowsAbsolute(value) ? path.win32.normalize(value) : path.posix.normalize(value)
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isUnderPrefix(candidate: string, prefix: string): boolean {
  const platform = isWindowsAbsolute(candidate) || isWindowsAbsolute(prefix) ? 'win32' : 'posix'
  const c = normalizeForZone(candidate, platform)
  const p = normalizeForZone(prefix, platform)
  return c === p || c.startsWith(`${p}/`)
}

function isSystemDirectory(candidate: string): boolean {
  const windowsPath = isWindowsAbsolute(candidate)
  const normalized = normalizeForZone(candidate, windowsPath ? 'win32' : 'posix')
  const standardWindowsRoot = /^[a-z]:\/(windows|program files(?: \(x86\))?|programdata|system32)(\/|$)/
  const configuredWindowsRoots = [process.env.SystemRoot, process.env.windir, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
    .filter((root): root is string => Boolean(root))
  const macPrivateVarSystem = !windowsPath && isUnderPrefix(normalized, '/private/var') && !isUnderPrefix(normalized, '/private/var/folders')
  return /^\/(etc|usr|bin|sbin|lib|var|system|library|System|Library)(\/|$)/.test(normalized) ||
    /^\/private\/etc(\/|$)/.test(normalized) ||
    macPrivateVarSystem ||
    standardWindowsRoot.test(normalized) || configuredWindowsRoots.some((root) => isUnderPrefix(candidate, root))
}

/** 路径 zone 的唯一纯分类入口，读写事实探测共同消费其结果。 */
export function classifyReadPathZone(input: PathProbeInput & { resolvedPath: string }): PathZone {
  const platform = isWindowsAbsolute(input.resolvedPath) ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'posix'
  const workDirs = input.workDirs === undefined ? [input.workDir] : input.workDirs
  const insideWorkDirs = () => workDirs.some((root) => isUnderPrefix(input.resolvedPath, root))
  const exemptedByWikiRoot = (input.sensitiveRootExemptions ?? []).some((prefix) => prefix && isUnderPrefix(input.resolvedPath, prefix))
  if (exemptedByWikiRoot) {
    return isSystemDirectory(input.resolvedPath)
      ? 'system-dir'
      : insideWorkDirs()
        ? 'workdir-normal'
        : 'outside-workdir'
  }
  return matchSensitive({
    resolvedPath: input.resolvedPath,
    userDataDir: input.userDataDir,
    homeDir: input.homeDir,
    platform,
    builtinPrefixes: getBuiltinSensitivePrefixes(input.userDataDir, platform, input.homeDir),
    customPrefixes: input.customSensitivePrefixes
  }).sensitive
    ? 'sensitive-file'
    : isSystemDirectory(input.resolvedPath)
      ? 'system-dir'
      : insideWorkDirs()
        ? 'workdir-normal'
        : 'outside-workdir'
}

export function classifyPath(rawPath: string, env: EnvFacts): PathZone {
  const winPath = env.os === 'win32'
  const resolved = winPath
    ? (path.win32.isAbsolute(rawPath.replace(/\//g, '\\')) ? path.win32.normalize(rawPath.replace(/\//g, '\\')) : path.win32.resolve(env.workDir, rawPath.replace(/\//g, '\\')))
    : (path.posix.isAbsolute(rawPath) ? path.posix.resolve(rawPath) : path.posix.resolve(env.workDir, rawPath))
  const lower = resolved.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
  const isSensitiveEnv = env.sensitivePaths.some((s) => {
    const sen = s.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '').toLowerCase()
    return lower === sen || lower.startsWith(`${sen}/`)
  })
  if (isSensitiveEnv) return 'sensitive-file'
  if (isSystemDirectory(resolved)) return 'system-dir'
  const rel = winPath
    ? path.win32.relative(path.win32.normalize(env.workDir), path.win32.normalize(resolved))
    : path.posix.relative(path.posix.resolve(env.workDir), path.posix.resolve(resolved))
  if (rel.startsWith('..') || (winPath ? path.win32.isAbsolute(rel) : path.posix.isAbsolute(rel))) return 'outside-workdir'
  return 'workdir-normal'
}

export async function classifyPathWithSymlink(rawPath: string, env: EnvFacts): Promise<PathZone> {
  const lexical = classifyPath(rawPath, env)
  const resolved = env.os === 'win32'
    ? path.win32.resolve(env.workDir, rawPath.replace(/\//g, '\\'))
    : path.posix.resolve(env.workDir, rawPath)
  try {
    const real = await fs.realpath(resolved)
    return classifyPath(real, env)
  } catch {
    return lexical
  }
}

export function buildPathSignal(rawPath: string, env: EnvFacts): { kind: 'path-target'; path: string; zone: PathZone } {
  return { kind: 'path-target', path: rawPath, zone: classifyPath(rawPath, env) }
}

function asErrnoCode(error: unknown): string {
  return error && typeof error === 'object' && 'code' in error ? String(error.code) : 'UNKNOWN'
}

function extractWriteIdentity(stat: Stats): WritePathIdentity {
  return { dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs, nlink: stat.nlink }
}

export async function probeReadPathFact(input: PathProbeInput): Promise<ReadPathFact> {
  const anchorHit = matchMountAnchor(input.rawPath, input.workDir, input.mountAnchors)
  const effectiveInput: PathProbeInput = {
    ...input,
    rawPath: anchorHit ? anchorHit.relInBase : input.rawPath,
    workDir: anchorHit ? anchorHit.anchor.base : input.workDir
  }
  const fallbackIfMissing = (error: unknown, fallback: string): string => {
    const code = asErrnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') return fallback
    throw new ReadPathProbeError(code)
  }
  const canonical = async (value: string) => {
    try { return await fs.realpath(value) } catch (error) { return fallbackIfMissing(error, path.posix.resolve(value)) }
  }
  const canonicalPlatformPath = async (value: string) => {
    if (!isWindowsAbsolute(value)) return canonical(value)
    try { return await fs.realpath(value) } catch (error) { return fallbackIfMissing(error, path.win32.normalize(value)) }
  }
  const canonicalInput: PathProbeInput = {
    ...effectiveInput,
    workDir: await canonicalPlatformPath(effectiveInput.workDir),
    userDataDir: await canonicalPlatformPath(effectiveInput.userDataDir),
    homeDir: await canonicalPlatformPath(effectiveInput.homeDir),
    customSensitivePrefixes: await Promise.all(effectiveInput.customSensitivePrefixes.map(canonicalPlatformPath))
  }
  const rawIsWindowsAbsolute = isWindowsAbsolute(canonicalInput.rawPath)
  const pathApi = rawIsWindowsAbsolute
    ? path.win32
    : canonicalInput.rawPath.startsWith('/')
      ? path.posix
      : isWindowsAbsolute(canonicalInput.workDir) ? path.win32 : path.posix
  const lexical = rawIsWindowsAbsolute
    ? path.win32.normalize(canonicalInput.rawPath)
    : pathApi.resolve(canonicalInput.workDir, canonicalInput.rawPath)
  let normalizedPath = lexical
  let targetKind: ReadTargetKind = 'missing'
  let resolvedKind: 'file' | 'directory' | 'special' | undefined
  let stat: Stats | undefined

  try {
    const lstat = await fs.lstat(lexical)
    stat = lstat
    normalizedPath = await fs.realpath(lexical)
    if (lstat.isSymbolicLink()) targetKind = 'symlink'
    else if (lstat.isFile()) targetKind = 'file'
    else if (lstat.isDirectory()) targetKind = 'directory'
    else targetKind = 'special'
    stat = await fs.stat(lexical)
    resolvedKind = stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : 'special'
  } catch (error) {
    const code = asErrnoCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      let parent = pathApi.dirname(lexical)
      while (parent !== pathApi.dirname(parent)) {
        try {
          const realParent = await fs.realpath(parent)
          if (pathApi === path.posix && isWindowsAbsolute(realParent)) break
          normalizedPath = pathApi.join(realParent, pathApi.relative(parent, lexical))
          break
        } catch (parentError) {
          const parentCode = asErrnoCode(parentError)
          if (parentCode !== 'ENOENT' && parentCode !== 'ENOTDIR') throw new ReadPathProbeError(parentCode)
          parent = pathApi.dirname(parent)
        }
      }
    } else {
      throw new ReadPathProbeError(code)
    }
  }

  const zone = classifyReadPathZone({ ...canonicalInput, resolvedPath: normalizedPath })
  return {
    rawPath: input.rawPath,
    normalizedPath,
    zone,
    targetKind,
    ...(resolvedKind ? { resolvedKind } : {}),
    ...(stat ? { identity: { dev: stat.dev, ino: stat.ino, mode: stat.mode, size: stat.size, mtimeMs: stat.mtimeMs } } : {}),
    scope: 'single-target',
    ...(anchorHit ? { vocabularyPath: anchorHit.vocabularyPath, scopeBase: canonicalInput.workDir } : {})
  }
}

export async function classifyWriteTargetScope(normalizedPath: string, workDir: string, workDirs?: readonly string[]): Promise<'inside-workdir' | 'outside-workdir'> {
  const roots = workDirs === undefined ? [workDir] : workDirs
  const windowsPath = isWindowsAbsolute(normalizedPath) || roots.some(isWindowsAbsolute)
  const pathApi = windowsPath ? path.win32 : path
  const target = pathApi.normalize(normalizedPath)
  for (const candidate of roots) {
    const root = windowsPath
      ? pathApi.normalize(candidate)
      : await fs.realpath(candidate).catch(() => pathApi.normalize(candidate))
    const relative = pathApi.relative(root, target)
    if (relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative)) return 'inside-workdir'
  }
  return 'outside-workdir'
}

async function canonicalizeThroughExistingParent(value: string, pathApi: typeof path | typeof path.win32): Promise<string> {
  let candidate = pathApi.resolve(value)
  while (true) {
    try {
      const real = await fs.realpath(candidate)
      return pathApi.join(real, pathApi.relative(candidate, pathApi.resolve(value)))
    } catch (error) {
      const code = asErrnoCode(error)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new WritePathProbeError(code)
      const parent = pathApi.dirname(candidate)
      if (parent === candidate) throw new WritePathProbeError(code)
      candidate = parent
    }
  }
}

async function hasSymlinkComponent(value: string, pathApi: typeof path | typeof path.win32): Promise<boolean> {
  const resolved = pathApi.resolve(value)
  const root = pathApi.parse(resolved).root
  const relative = pathApi.relative(root, resolved)
  let walked = root
  for (const segment of relative.split(pathApi.sep).filter(Boolean)) {
    walked = pathApi.join(walked, segment)
    try {
      if ((await fs.lstat(walked)).isSymbolicLink()) return true
    } catch (error) {
      const code = asErrnoCode(error)
      if (code === 'ENOENT' || code === 'ENOTDIR') return false
      throw new WritePathProbeError(code)
    }
  }
  return false
}

export async function probeWritePathFact(input: WritePathProbeInput): Promise<WritePathFact> {
  const anchorHit = matchMountAnchor(input.rawPath, input.workDir, input.mountAnchors)
  const anchoredInput: WritePathProbeInput = anchorHit
    ? { ...input, rawPath: anchorHit.relInBase, workDir: anchorHit.anchor.base, workDirs: [anchorHit.anchor.base] }
    : input
  const rawPath = anchoredInput.rawPath.trim()
  if (!rawPath) throw new WritePathProbeError('INVALID_PATH')
  const windowsInput = isWindowsAbsolute(rawPath)
  const workDir = windowsInput ? path.win32.normalize(anchoredInput.workDir) : await canonicalizeThroughExistingParent(anchoredInput.workDir, path)
  const userDataDir = windowsInput ? path.win32.normalize(anchoredInput.userDataDir) : await canonicalizeThroughExistingParent(anchoredInput.userDataDir, path)
  const homeDir = windowsInput ? path.win32.normalize(anchoredInput.homeDir) : await canonicalizeThroughExistingParent(anchoredInput.homeDir, path)
  const customSensitivePrefixes = windowsInput
    ? anchoredInput.customSensitivePrefixes
    : await Promise.all(anchoredInput.customSensitivePrefixes.map((prefix) => canonicalizeThroughExistingParent(prefix, path)))
  const pathApi = windowsInput
    ? path.win32
    : rawPath.startsWith('/')
      ? path.posix
      : isWindowsAbsolute(workDir) ? path.win32 : path.posix
  const lexicalPath = pathApi.resolve(workDir, rawPath)
  let normalizedPath = lexicalPath
  let targetKind: WriteTargetKind = 'missing'
  let identity: WritePathIdentity | undefined
  let parentReal: string

  try {
    const targetLstat = await fs.lstat(lexicalPath)
    const realTarget = await fs.realpath(lexicalPath)
    const targetStat = await fs.stat(lexicalPath)
    normalizedPath = realTarget
    targetKind = targetLstat.isSymbolicLink() || await hasSymlinkComponent(lexicalPath, pathApi)
      ? 'symlink'
      : targetStat.isFile()
        ? targetStat.nlink > 1 ? 'hardlink' : 'file'
        : targetStat.isDirectory()
          ? 'directory'
          : 'special'
    identity = extractWriteIdentity(targetStat)
    parentReal = await fs.realpath(path.dirname(realTarget))
  } catch (error) {
    const code = asErrnoCode(error)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new WritePathProbeError(code)
    const symlinkComponent = await hasSymlinkComponent(lexicalPath, pathApi)
    let parent = pathApi.dirname(lexicalPath)
    while (true) {
      try {
        const real = await fs.realpath(parent)
        if (pathApi === path.posix && isWindowsAbsolute(real)) {
          parentReal = parent
          if (symlinkComponent) targetKind = 'symlink'
          break
        }
        parentReal = real
        const suffix = pathApi.relative(parent, lexicalPath)
        normalizedPath = pathApi.join(real, suffix)
        if (symlinkComponent) targetKind = 'symlink'
        break
      } catch (parentError) {
        const parentCode = asErrnoCode(parentError)
        if (parentCode !== 'ENOENT' && parentCode !== 'ENOTDIR') throw new WritePathProbeError(parentCode)
        const next = pathApi.dirname(parent)
        if (pathApi === path.posix && next === '/') {
          parentReal = '/'
          if (symlinkComponent) targetKind = 'symlink'
          break
        }
        if (next === parent) throw new WritePathProbeError(parentCode)
        parent = next
      }
    }
  }

  let parentIdentity: WritePathIdentity
  try {
    parentIdentity = extractWriteIdentity(await fs.stat(parentReal))
  } catch (error) {
    throw new WritePathProbeError(asErrnoCode(error))
  }
  if (targetKind === 'missing' && pathApi.dirname(normalizedPath) !== parentReal) {
    throw new WritePathProbeError('PARENT_DIRECTORY_MISSING', 'write-parent-directory-missing')
  }
  const zone = classifyReadPathZone({
    rawPath,
    resolvedPath: normalizedPath,
    workDir,
    workDirs: anchoredInput.workDirs,
    userDataDir,
    homeDir,
    customSensitivePrefixes,
    sensitiveRootExemptions: anchoredInput.sensitiveRootExemptions
  })
  return {
    rawPath: input.rawPath,
    normalizedPath,
    zone,
    targetKind,
    parentReal,
    parentIdentity,
    ...(identity ? { identity } : {}),
    ...(anchorHit ? { vocabularyPath: anchorHit.vocabularyPath, scopeBase: workDir } : {})
  }
}

export type AutomationOutputBindingAuthorization = {
  binding: Extract<TargetBinding, { kind: 'output' }>
  runOutputDir: string
}

export type ApprovedPathScope = {
  normalizedPath: string
  zone: PathZone
  targetKind: ReadTargetKind | WriteTargetKind
  scope?: 'direct-entries' | 'subtree'
  vocabularyPath?: string
  scopeBase?: string
  decisionRuleId?: string
  lane?: ExecutionLane
  approval?: 'auto-allow' | 'confirmed'
  approvedOutsideWorkdir?: boolean
  grepParentScope?: { normalizedPath: string; ignoreDigest: string; extraExcludeDirNames: string[] }
  automationOutputBinding?: AutomationOutputBindingAuthorization
  automationOutputScope?: AutomationRunOutputScope
  factId?: string
  parentReal?: string
  parentIdentity?: WritePathIdentity
  identity?: WritePathIdentity | { dev: number; ino: number; mode: number; size: number; mtimeMs: number }
}

/**
 * final-check (SYS-AUTOOUTPUT-001): 核验后台定时任务结果写入的持久化授权与目标归档目录边界。
 */
export function validateAutomationOutputWriteTarget(input: {
  toolName: 'write_file' | 'edit_file'
  lane?: ExecutionLane | string
  decisionRuleId?: string
  approval?: 'auto-allow' | 'confirmed'
  target: Pick<WritePathFact, 'normalizedPath' | 'zone' | 'targetKind'> & { parentReal?: string }
  automationOutputBinding?: AutomationOutputBindingAuthorization
  automationOutputScope?: AutomationRunOutputScope
}): { ok: true } | { ok: false; caseId: string } {
  const requiresAutomationOutputAuthorization =
    input.lane === 'automation' || input.decisionRuleId === 'automation-bound-output-write-allow'
  if (requiresAutomationOutputAuthorization && !input.automationOutputBinding && !input.automationOutputScope) {
    return { ok: false, caseId: 'automation-output-binding-missing' }
  }
  if (!requiresAutomationOutputAuthorization && (input.automationOutputBinding || input.automationOutputScope)) {
    return { ok: false, caseId: 'automation-output-binding-unexpected' }
  }
  if (input.automationOutputBinding) {
    const { binding, runOutputDir } = input.automationOutputBinding
    if (
      input.lane !== 'automation' ||
      input.decisionRuleId !== 'automation-bound-output-write-allow' ||
      input.approval !== 'auto-allow' ||
      binding.kind !== 'output' ||
      binding.resolverVersion !== 3
    ) {
      return { ok: false, caseId: 'automation-output-binding-invalid' }
    }
    let targetMatches = false
    try {
      targetMatches = matchesBoundOutputWriteTarget(binding, runOutputDir, input.target.normalizedPath)
    } catch {
      return { ok: false, caseId: 'automation-output-binding-invalid' }
    }
    if (
      !targetMatches ||
      input.target.zone === 'sensitive-file' ||
      input.target.zone === 'system-dir' ||
      (input.target.targetKind !== 'file' && input.target.targetKind !== 'missing') ||
      (input.toolName === 'edit_file' && input.target.targetKind !== 'file')
    ) {
      return { ok: false, caseId: 'automation-output-target-mismatch' }
    }
  }
  if (input.automationOutputScope) {
    if (
      input.lane !== 'automation' ||
      input.decisionRuleId !== 'automation-bound-output-write-allow' ||
      input.approval !== 'auto-allow'
    ) {
      return { ok: false, caseId: 'automation-output-scope-invalid' }
    }
    if (
      !matchesAutomationRunOutputWriteTarget(input.automationOutputScope, {
        ...input.target,
        parentReal: input.target.parentReal ?? path.dirname(input.target.normalizedPath)
      }) ||
      (input.toolName === 'edit_file' && input.target.targetKind !== 'file')
    ) {
      return { ok: false, caseId: 'automation-output-scope-mismatch' }
    }
  }
  return { ok: true }
}
