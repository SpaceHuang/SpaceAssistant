import path from 'node:path'

const QUOTED_LITERAL_RE = /(['"])([^'"\r\n]{1,512})\1/g

function looksLikePathLiteral(token: string): boolean {
  if (!token || /\s{2,}/.test(token)) return false
  if (token.startsWith('http://') || token.startsWith('https://')) return false
  if (path.isAbsolute(token) || /^[A-Za-z]:[\\/]/.test(token)) return true
  if (token.startsWith('./') || token.startsWith('../') || token.startsWith('.\\') || token.startsWith('..\\')) return true
  return (token.includes('/') || token.includes('\\')) && !token.includes('://')
}

/** Lightweight string-literal scanner used solely for butler task preflight root suggestions. */
export function scanScriptPathLiterals(code: string): string[] {
  if (!code.trim()) return []
  const seen = new Set<string>()
  for (const match of code.matchAll(QUOTED_LITERAL_RE)) {
    const literal = match[2]?.trim()
    if (literal && looksLikePathLiteral(literal)) seen.add(literal)
  }
  return [...seen]
}
