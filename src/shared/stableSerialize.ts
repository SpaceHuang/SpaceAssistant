/**
 * Deterministic JSON-like serialization with sorted object keys for hashing and cache keys.
 */
export interface StableSerializeOptions {
  /** Reject non-JSON primitives/non-finite numbers and omit object keys with `undefined` values. */
  strictJson?: boolean
}

export function stableSerialize(value: unknown, options?: StableSerializeOptions): string {
  if (options?.strictJson) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') {
      return JSON.stringify(value)
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return JSON.stringify(value)
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => stableSerialize(item, options)).join(',')}]`
    }
    if (value && typeof value === 'object') {
      const record = value as Record<string, unknown>
      return `{${Object.keys(record)
        .sort()
        .filter((key) => record[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key], options)}`)
        .join(',')}}`
    }
    throw new Error('POLICY_DEPENDENCY_NON_JSON')
  }

  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map((item) => stableSerialize(item)).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableSerialize(record[key])}`)
    .join(',')}}`
}
