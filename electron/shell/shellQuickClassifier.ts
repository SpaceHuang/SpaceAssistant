const READ_ONLY_VERBS = new Set([
  'ls', 'dir', 'pwd', 'whoami', 'which', 'where', 'cat', 'head', 'tail', 'wc',
  'grep', 'rg', 'echo', 'printf', 'file', 'stat', 'du', 'df', 'date', 'tree',
  'comm', 'diff', 'get-childitem', 'gci', 'get-content', 'gc', 'get-location', 'gl'
])
const GIT_READ_SUBCMDS = new Set(['diff', 'show', 'branch', 'rev-parse', 'ls-files'])
const GIT_SAFE_STATUS_LOG_FLAGS = new Set(['--short', '--oneline', '--decorate', '--no-color'])
const FORMAT_CMDS = new Set(['mkfs', 'mkfs.ext2', 'mkfs.ext3', 'mkfs.ext4', 'mkfs.xfs', 'mkdosfs', 'mke2fs', 'mkswap', 'wipefs', 'shred', 'parted', 'fdisk', 'diskpart', 'format'])
const PIPE_TO_SHELL_RE = /\|\s*(sh|bash|zsh|ksh|dash|csh|tcsh|fish|pwsh|powershell|cmd|python|python3|node|perl|ruby|php|eval|iex|Invoke-Expression)\b/i
const DANGEROUS_ENV_RE = /\b(IFS|LD_PRELOAD|LD_AUDIT|LD_LIBRARY_PATH|DYLD_INSERT_LIBRARIES|DYLD_FORCE_FLAT_NAMESPACE|DYLD_LIBRARY_PATH|DYLD_FALLBACK_LIBRARY_PATH)\s*=/
const UNQUOTED_META = new Set(['|', '&', ';', '>', '<', '`', '(', ')', '*', '?', '{', '}', '\r', '\n'])

export type ShellQuickDisposition = 'hard-blocked' | 'read-only' | 'requires-review'
export interface ShellQuickClassification {
  readonly disposition: ShellQuickDisposition
  readonly commandEffect: 'read-only' | 'unknown'
  readonly hasMetasyntax: boolean
  readonly persistable: boolean
  readonly argv: readonly string[]
  readonly validatorId?: string
  readonly denyType?: 'strong' | 'weak'
  readonly denyReason?: string
  readonly isGitStatusOrLogRead?: 'git-status' | 'git-log'
  readonly outsideWorkDirRisk: boolean
}

export function tokenizeShellArgv(command: string): string[] | null {
  if (typeof command !== 'string') return null
  const trimmed = command.trim()
  if (!trimmed) return null
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let quote: '"' | "'" | null = null
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length && ['"', '\\', '$', '`'].includes(trimmed[i + 1]!)) {
        current += trimmed[++i]!
      } else if (ch === quote) quote = null
      else current += ch
      inToken = true
      continue
    }
    if (ch === '\\' && i + 1 < trimmed.length && [' ', '\t', '"', "'", '\\', '$', '`'].includes(trimmed[i + 1]!)) {
      current += trimmed[++i]!
      inToken = true
    } else if (ch === '"' || ch === "'") { quote = ch; inToken = true }
    else if (/\s/.test(ch)) { if (inToken) { tokens.push(current); current = ''; inToken = false } }
    else { current += ch; inToken = true }
  }
  if (quote) return null
  if (inToken) tokens.push(current)
  return tokens.length > 0 ? tokens : null
}

export function commandHasShellMetasyntax(command: string, platform: string = process.platform): boolean {
  if (typeof command !== 'string') return false
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command)) return true
  let quote: '"' | "'" | null = null
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!
    if (quote === "'") {
      if (ch === '\\' && command[i + 1] === "'") return true
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < command.length && ['"', '\\', '$', '`'].includes(command[i + 1]!)) return true
      if (ch === '$') return true
      if (ch === '`' || ch === '*' || ch === '?') return true
      if (ch === '"') quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '\\' && (platform !== 'win32' || (i + 1 < command.length && [' ', '\t', '"', "'", '$', '`', ';', '|', '&', '>', '<', '(', ')'].includes(command[i + 1]!)))) return true
    if (ch === '$' && (command[i + 1] === '(' || command[i + 1] === '{' || /[A-Za-z_]/.test(command[i + 1] ?? ''))) return true
    if (UNQUOTED_META.has(ch)) return true
  }
  return quote !== null
}

export function normalizeShellSignature(command: string): string {
  const tokens = tokenizeShellArgv(command)
  return tokens ? JSON.stringify(tokens) : command.trim()
}

export function parseSimpleShellCommand(command: string, platform: string = process.platform) {
  const hasMetasyntax = commandHasShellMetasyntax(command, platform)
  const argv = tokenizeShellArgv(command) ?? []
  const persistable = !hasMetasyntax && argv.length > 0 && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]!)
  return {
    argv,
    executable: argv[0] ?? '',
    fixedArgvPrefix: argv.slice(1),
    trailingArgv: 'plain-tokens' as const,
    normalized: argv.length > 0 ? argv.join(' ') : typeof command === 'string' ? command.trim() : '',
    hasMetasyntax,
    persistable
  }
}

export function extractShellPathTokens(command: string): string[] {
  const tokens = tokenizeShellArgv(command) ?? command.trim().split(/\s+/).filter(Boolean)
  const paths = new Set<string>()
  for (const token of tokens.slice(1)) {
    const cleaned = token.replace(/^[<>]+/, '').replace(/^['"]|['"]$/g, '')
    if (!cleaned || ['>', '>>', '<', '2>', '&>', '|', '&&', '||', ';'].includes(cleaned)) continue
    if (cleaned.startsWith('-')) {
      const eqIdx = cleaned.indexOf('=')
      const colonIdx = cleaned.indexOf(':')
      let val: string | undefined
      if (eqIdx > 0) val = cleaned.slice(eqIdx + 1)
      else if (colonIdx > 1) val = cleaned.slice(colonIdx + 1)
      else if (/^-[A-Za-z](?:[\\/~]|\.\.?[\\/])/.test(cleaned)) val = cleaned.slice(2)
      if (!val) continue
      if (/[\\/:~]/.test(val) || val === '.' || val === '..' || val.startsWith('.env') || /\.[A-Za-z0-9]{1,8}$/.test(val)) paths.add(val)
      continue
    }
    const val = cleaned
    paths.add(val)
  }
  return [...paths]
}

function checkHardBlocked(command: string, argv: readonly string[], platform: string): { validatorId: string; denyReason: string; denyType: 'strong' | 'weak' } | null {
  const lower = command.toLowerCase()
  const verb = argv[0]?.toLowerCase().split(/[\\/]/).pop() ?? ''
  if (/\b(sudo|doas|runas)\b/.test(lower)) return { validatorId: 'privilege', denyReason: '禁止提权命令（sudo/doas）', denyType: 'strong' }
  if (/\blark-cli\b/i.test(command)) return { validatorId: 'lark_cli', denyReason: '请使用 run_lark_cli 工具操作飞书', denyType: 'strong' }
  if (/\b(bash|sh|zsh|pwsh|powershell)\s+-i\b/i.test(command)) return { validatorId: 'interactive_shell', denyReason: '不支持交互式 shell', denyType: 'strong' }
  if (PIPE_TO_SHELL_RE.test(command)) return { validatorId: 'pipe_to_shell', denyReason: '检测到危险的远程管道脚本执行', denyType: 'strong' }
  const t = command.trim()
  if (t.endsWith('&') && !t.endsWith('&&') && !t.endsWith('>&') && !t.endsWith('2>')) return { validatorId: 'background_exec', denyReason: '不支持后台执行命令 &', denyType: 'strong' }
  if (/\brm\b/i.test(command) && /(?:^|\s)-(?:[A-Za-z]*[rR]|-recursive)/.test(command)) {
    const fatal = argv.slice(1).some((a) => ['/', '/*', '~', '$HOME', '%USERPROFILE%', 'C:\\', 'C:/'].includes(a) || (platform === 'win32' && /^[A-Za-z]:[\\/]?$/.test(a)))
    if (fatal) return { validatorId: 'dangerous_rm', denyReason: '禁止递归删除根目录或主目录', denyType: 'strong' }
  }
  if (FORMAT_CMDS.has(verb)) return { validatorId: 'disk_format', denyReason: '禁止磁盘格式化命令', denyType: 'strong' }
  if (/\bdd\b.*\b(of=\/dev\/|if=\/dev\/(?:zero|random|urandom))\b/.test(lower)) return { validatorId: 'disk_wipe', denyReason: '禁止磁盘擦除命令', denyType: 'strong' }
  if (DANGEROUS_ENV_RE.test(command)) return { validatorId: 'dangerous_env', denyReason: '禁止设置危险动态链接库注入环境变量', denyType: 'strong' }
  if (command.split(/&&|\|\||[;|]/).length > 50) return { validatorId: 'too_many_segments', denyReason: '命令段数过多，无法进行安全分析，已拒绝执行', denyType: 'strong' }
  return null
}

export function classifyShellCommand(command: string, platform: string = process.platform): ShellQuickClassification {
  const parsed = parseSimpleShellCommand(command, platform)
  const blocked = checkHardBlocked(command, parsed.argv, platform)
  if (blocked) {
    return { disposition: 'hard-blocked', commandEffect: 'unknown', hasMetasyntax: parsed.hasMetasyntax, persistable: false, argv: parsed.argv, outsideWorkDirRisk: true, ...blocked }
  }
  if (parsed.hasMetasyntax || parsed.argv.length === 0) {
    return { disposition: 'requires-review', commandEffect: 'unknown', hasMetasyntax: true, persistable: false, argv: [], outsideWorkDirRisk: true }
  }
  const verb = parsed.argv[0]!.toLowerCase().split(/[\\/]/).pop() ?? ''
  const args = parsed.argv.slice(1)
  if (args.some((a) => a.startsWith('-') && a.includes('\\'))) {
    return { disposition: 'requires-review', commandEffect: 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
  }
  if (verb === 'git') {
    const unsafeFlag = args.some((a) =>
      a === '-c' || a.startsWith('-c') || a === '--config-env' || a.startsWith('--config-env=')
      || a === '-o' || a === '--output' || a.startsWith('--output=')
      || a === '--exec-path' || a.startsWith('--exec-path=') || a === '--ext-diff'
      || a === '--textconv' || a.startsWith('--textconv=')
      || a === '--git-dir' || a.startsWith('--git-dir=') || a === '--work-tree' || a.startsWith('--work-tree='))
    const subIdx = args.findIndex((a) => !a.startsWith('-'))
    const sub = subIdx >= 0 ? args[subIdx]!.toLowerCase() : ''
    if (!unsafeFlag && (sub === 'status' || sub === 'log') && args.filter((_, i) => i !== subIdx).every((a) => GIT_SAFE_STATUS_LOG_FLAGS.has(a))) {
      return { disposition: 'requires-review', commandEffect: 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, isGitStatusOrLogRead: sub === 'status' ? 'git-status' : 'git-log', outsideWorkDirRisk: false }
    }
    if (sub === 'branch') {
      const branchArgs = args.filter((_, i) => i !== subIdx)
      const safeBranch = !unsafeFlag && branchArgs.every((a) => ['--list', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--show-current', '--merged', '--no-merged'].includes(a))
      return { disposition: safeBranch ? 'read-only' : 'requires-review', commandEffect: safeBranch ? 'read-only' : 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
    }
    const readGit = !unsafeFlag && GIT_READ_SUBCMDS.has(sub)
    return { disposition: readGit ? 'read-only' : 'requires-review', commandEffect: readGit ? 'read-only' : 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
  }
  if ((verb === 'rg' || verb === 'grep') && args.some((a) => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob='))) {
    return { disposition: 'requires-review', commandEffect: 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
  }
  if (verb === 'tree' && args.some((a) => a === '-o' || a.startsWith('-o') || a === '--output' || a.startsWith('--output='))) {
    return { disposition: 'requires-review', commandEffect: 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
  }
  const isReadOnly = READ_ONLY_VERBS.has(verb)
  return { disposition: isReadOnly ? 'read-only' : 'requires-review', commandEffect: isReadOnly ? 'read-only' : 'unknown', hasMetasyntax: false, persistable: parsed.persistable, argv: parsed.argv, outsideWorkDirRisk: false }
}
