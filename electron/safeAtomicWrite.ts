import { randomBytes } from 'crypto'
import fs from 'fs/promises'
import fsc from 'fs'
import path from 'path'
import type { Stats } from 'fs'
import type { FileHandle } from 'fs/promises'

/** 应用专属临时文件前缀；初始化时只清理该前缀的遗留普通文件 */
export const SAFE_WRITE_TEMP_PREFIX = '.sa-wtmp-'

export type FileIdentity = {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  nlink: number
}

export function identityFromStat(st: Stats): FileIdentity {
  return {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    nlink: typeof st.nlink === 'number' ? st.nlink : 1
  }
}

export function identitiesMatch(a: FileIdentity, b: FileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.nlink === b.nlink
  )
}

/** FileHandle.write may return partial bytesWritten — loop until the full buffer is written. */
export async function writeAllBytes(
  fh: FileHandle,
  data: Buffer | string,
  position?: number
): Promise<void> {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data
  let offset = 0
  let pos = position
  while (offset < buf.length) {
    const result =
      pos === undefined
        ? await fh.write(buf, offset, buf.length - offset)
        : await fh.write(buf, offset, buf.length - offset, pos)
    if (result.bytesWritten <= 0) {
      throw new Error('写入返回 0 字节，无法完成完整写入')
    }
    offset += result.bytesWritten
    if (pos !== undefined) {
      pos += result.bytesWritten
    }
  }
}

function assertRegularFileSingleLink(st: Stats, label: string): void {
  if (st.isSymbolicLink()) {
    throw new Error(`${label}是符号链接，拒绝写入`)
  }
  if (!st.isFile()) {
    throw new Error(`${label}不是普通文件`)
  }
  if (typeof st.nlink === 'number' && st.nlink > 1) {
    throw new Error(`${label}是硬链接，拒绝写入`)
  }
}

function openFlagsReadNoFollow(): number {
  const c = fsc.constants
  let flags = c.O_RDONLY
  if (typeof c.O_NOFOLLOW === 'number') {
    flags |= c.O_NOFOLLOW
  }
  return flags
}

/**
 * 在已验证父目录内清理应用专属前缀的遗留普通文件（非目录、非符号链接）。
 */
export async function cleanupSafeWriteTemps(parentDir: string): Promise<void> {
  try {
    const parentLstat = await fs.lstat(parentDir)
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory() || await fs.realpath(parentDir) !== parentDir) return
    const entries = await fs.readdir(parentDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.name.startsWith(SAFE_WRITE_TEMP_PREFIX)) continue
      const candidate = path.join(parentDir, entry.name)
      try {
        const st = await fs.lstat(candidate)
        if (!st.isSymbolicLink() && st.isFile()) await fs.unlink(candidate)
      } catch {
        // Ignore entries concurrently removed before unlink.
      }
    }
  } catch {
    return
  }
}

export type SafeAtomicWriteOptions = {
  /** 目标绝对路径（词法，来自 resolveSafeWriteTarget） */
  targetPath: string
  /** 最近存在父目录 realpath */
  parentReal: string
  body: string | Buffer
  /** 覆盖已有文件时，读取时捕获的 identity；新文件为 null */
  expectedIdentity: FileIdentity | null
  /** Permit 写入时绑定的最近已存在目录 identity。 */
  expectedParentIdentity?: { dev: number; ino: number; mode: number }
  signal?: AbortSignal
  /** Re-read the committed bytes through the opened handle before reporting success. */
  verifyCommittedContent?: boolean
}

export class SafeAtomicWriteUncertainError extends Error {
  constructor(cause?: unknown) {
    super(cause === undefined
      ? '原子写入 worker 未返回提交结果，目标文件状态未知'
      : '原子写入已提交但许可父目录复核失败，目标文件状态未知')
    this.name = 'SafeAtomicWriteUncertainError'
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause
  }
}

/** Windows 瞬时锁（杀软/索引器短暂持住 rename/link 目标）下的有界重试；仅针对瞬时拒绝类错误码。 */
export async function withTransientLockRetry<T>(op: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  let lastError: unknown
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await op()
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code
      if (code !== 'EPERM' && code !== 'EACCES') throw e
      lastError = e
    }
    throwIfAborted(signal)
    await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt))
  }
  throw lastError
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error('用户取消执行')
    err.name = 'AbortError'
    throw err
  }
}

/**
 * 受控原子写入：
 * - 在已验证父目录创建随机临时文件（wx + O_NOFOLLOW）
 * - 完整写入 + FileHandle.sync()
 * - 新文件：fs.link(temp, target)；覆盖：校验 identity 后 rename
 * - 任一步失败关闭句柄并删除临时文件
 */
export async function safeAtomicWrite(opts: SafeAtomicWriteOptions): Promise<FileIdentity> {
  const { targetPath, parentReal, body, expectedIdentity, expectedParentIdentity, signal } = opts
  throwIfAborted(signal)

  const verifyParentIdentity = async () => {
    if (!expectedParentIdentity) return
    const parentLstat = await fs.lstat(parentReal)
    const parentStat = await fs.stat(parentReal)
    if (parentLstat.isSymbolicLink() || !parentStat.isDirectory() || parentStat.dev !== expectedParentIdentity.dev || parentStat.ino !== expectedParentIdentity.ino || parentStat.mode !== expectedParentIdentity.mode || await fs.realpath(parentReal) !== parentReal) {
      throw new Error('写入父目录 identity 已变化，拒绝提交')
    }
  }

  // 确保从 parentReal 到目标的中间目录存在（仅在已验证父目录下创建）
  const targetParent = path.dirname(targetPath)
  if (targetParent !== parentReal && !targetParent.startsWith(parentReal + path.sep) && targetParent !== parentReal) {
    // Windows 大小写：用 path.relative 判断
    const rel = path.relative(parentReal, targetParent)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('写入父目录超出已验证范围')
    }
  }
  if (targetParent !== parentReal) {
    await fs.mkdir(targetParent, { recursive: true })
    // 重新校验中间路径无 symlink（mkdir 后可能被抢占）
    await assertNoSymlinkAlong(parentReal, targetParent)
  }

  await verifyParentIdentity()
  const targetParentLstat = await fs.lstat(targetParent)
  const targetParentHandle = await fs.stat(targetParent)
  if (targetParentLstat.isSymbolicLink() || !targetParentHandle.isDirectory() || await fs.realpath(targetParent) !== targetParent) {
    throw new Error('写入父目录 identity 已变化，拒绝提交')
  }

  const tempPath = path.join(targetParent, `${SAFE_WRITE_TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
  const c = fsc.constants
  const tempFlags = c.O_WRONLY | c.O_CREAT | c.O_EXCL | (typeof c.O_NOFOLLOW === 'number' ? c.O_NOFOLLOW : 0)
  const expectedBuf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  let committed = false
  try {
    const fh = await fs.open(tempPath, tempFlags, 0o600)
    try {
      await writeAllBytes(fh, expectedBuf)
      await fh.sync()
    } finally {
      await fh.close()
    }
    throwIfAborted(signal)

    if (expectedIdentity === null) {
      try {
        await withTransientLockRetry(() => fs.link(tempPath, targetPath), signal)
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error('目标文件已存在，拒绝覆盖新建路径')
        }
        throw err
      }
      await fs.unlink(tempPath).catch(() => {})
      committed = true
    } else {
      const targetFh = await fs.open(targetPath, openFlagsReadNoFollow())
      try {
        const st = await targetFh.stat()
        assertRegularFileSingleLink(st, '目标')
        if (!identitiesMatch(identityFromStat(st), expectedIdentity)) {
          throw new Error('文件在写入前被外部修改或替换，请重新读取后再写入')
        }
      } finally {
        await targetFh.close()
      }
      await withTransientLockRetry(() => fs.rename(tempPath, targetPath), signal)
      committed = true
    }
  } catch (err) {
    if (!committed) await fs.unlink(tempPath).catch(() => {})
    throw err
  }

  let committedIdentity: FileIdentity
  try {
    committedIdentity = await captureFileIdentity(targetPath)
  } catch (error) {
    // The write has committed. Failure to re-open the path can indicate that its parent
    // changed after commit, so report an uncertain outcome instead of a pre-commit error.
    throw new SafeAtomicWriteUncertainError(error)
  }
  if (opts.verifyCommittedContent) {
    try {
      const readFh = await fs.open(targetPath, openFlagsReadNoFollow())
      try {
        const readBack = await readFh.readFile()
        if (!readBack.equals(expectedBuf)) {
          throw new SafeAtomicWriteUncertainError(new Error('write-committed-content-invalid'))
        }
      } finally {
        await readFh.close()
      }
    } catch (error) {
      if (error instanceof SafeAtomicWriteUncertainError) throw error
      throw new SafeAtomicWriteUncertainError(error)
    }
  }
  try {
    await verifyParentIdentity()
  } catch (error) {
    // The commit already happened; surface as uncertain rather than a normal pre-commit failure.
    throw new SafeAtomicWriteUncertainError(error)
  }
  return committedIdentity
}

async function assertNoSymlinkAlong(fromReal: string, toPath: string): Promise<void> {
  const rel = path.relative(fromReal, toPath)
  if (!rel || rel === '') return
  const segments = rel.split(path.sep).filter(Boolean)
  let cur = fromReal
  for (const seg of segments) {
    cur = path.join(cur, seg)
    let st: Stats
    try {
      st = await fs.lstat(cur)
    } catch {
      throw new Error('路径组件无法判定')
    }
    if (st.isSymbolicLink()) {
      throw new Error('路径包含符号链接，拒绝写入')
    }
    if (!st.isDirectory()) {
      throw new Error('路径组件不是目录')
    }
  }
}

/** 从已打开/已读文件捕获 identity，供覆盖写入使用 */
export async function captureFileIdentity(absPath: string): Promise<FileIdentity> {
  const fh = await fs.open(absPath, openFlagsReadNoFollow())
  try {
    const st = await fh.stat()
    assertRegularFileSingleLink(st, '目标')
    return identityFromStat(st)
  } finally {
    await fh.close()
  }
}
