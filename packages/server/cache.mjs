import { sha256Hex } from '../protocol/index.mjs'
import { canonicalJsonString } from './upstream.mjs'

export const NOTARIZED_CACHE_SKILLS = Object.freeze({
  'chain.alpha_scan': { defaultMaxAgeMs: 60_000, maxAgeMs: 10 * 60_000 },
  'token.verdict': { defaultMaxAgeMs: 60_000, maxAgeMs: 10 * 60_000 },
  'predict.arb_scan': { defaultMaxAgeMs: 60_000, maxAgeMs: 5 * 60_000 },
  'web.fetch_markdown': { defaultMaxAgeMs: 10 * 60_000, maxAgeMs: 10 * 60_000 },
  'web.deep_extract': { defaultMaxAgeMs: 5 * 60_000, maxAgeMs: 10 * 60_000 },
})

const CACHE_CONTROL_KEYS = new Set(['maxAgeSec', 'cacheTtlSec', 'freshnessSec'])

export function cacheableSkillConfig(skill) {
  return NOTARIZED_CACHE_SKILLS[String(skill || '')] || null
}

export function normalizeCacheInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [k, v] of Object.entries(input)) {
    if (!CACHE_CONTROL_KEYS.has(k) && v !== undefined) out[k] = v
  }
  return out
}

export function cacheKeyFor(skill, input = {}) {
  return `${skill}\n${canonicalJsonString(normalizeCacheInput(input))}`
}

function cloneJson(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val))
}

function estimateBytes(val) {
  try {
    return Buffer.byteLength(JSON.stringify(val ?? null), 'utf8')
  } catch {
    return 0
  }
}

/**
 * Bounded in-RAM LRU cache for public intelligence outputs. Entries are keyed by
 * canonical skill input and carry the source receipt/id digest so a later paid
 * cache hit is itself a notarized snapshot rather than an anonymous memoization.
 */
export class NotarizedOutputCache {
  constructor({ maxEntries = 500, maxTotalBytes = 8 * 1024 * 1024, maxEntryBytes = 256 * 1024 } = {}) {
    this.maxEntries = maxEntries
    this.maxTotalBytes = maxTotalBytes
    this.maxEntryBytes = maxEntryBytes
    this.entries = new Map()
    this.totalBytes = 0
  }

  makeKey(skill, input = {}) {
    return cacheKeyFor(skill, input)
  }

  get(skill, input = {}, maxAgeMs = Infinity) {
    const key = this.makeKey(skill, input)
    const entry = this.entries.get(key)
    if (!entry) return null
    const ageMs = Date.now() - entry.createdAt
    if (ageMs > maxAgeMs) return null
    // LRU touch
    this.entries.delete(key)
    this.entries.set(key, entry)
    return {
      ...entry,
      output: cloneJson(entry.output),
      ageMs,
      cacheKey: key,
    }
  }

  peek(skill, input = {}, maxAgeMs = Infinity) {
    const key = this.makeKey(skill, input)
    const entry = this.entries.get(key)
    if (!entry) return null
    const ageMs = Date.now() - entry.createdAt
    if (ageMs > maxAgeMs) return null
    return { ...entry, ageMs, cacheKey: key }
  }

  put(skill, input = {}, { output, sourceReceiptId = null, provider = 'house_upstream', mode = 'house_fallback' } = {}) {
    if (output === undefined || output === null) return null
    const cleanOutput = cloneJson(output)
    const bytes = estimateBytes(cleanOutput)
    if (bytes <= 0 || bytes > this.maxEntryBytes) return null
    const key = this.makeKey(skill, input)
    const old = this.entries.get(key)
    if (old) {
      this.totalBytes -= old.bytes
      this.entries.delete(key)
    }
    const outputJson = canonicalJsonString(cleanOutput)
    const entry = {
      skill,
      input: cloneJson(normalizeCacheInput(input)),
      output: cleanOutput,
      bytes,
      createdAt: Date.now(),
      sourceReceiptId,
      provider,
      mode,
      outputSha256: sha256Hex(outputJson),
      hits: 0,
    }
    this.entries.set(key, entry)
    this.totalBytes += bytes
    this._enforceBounds()
    return entry
  }

  markHit(skill, input = {}) {
    const entry = this.entries.get(this.makeKey(skill, input))
    if (entry) entry.hits += 1
  }

  _enforceBounds() {
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestKey = this.entries.keys().next().value
      if (!oldestKey) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      this.totalBytes -= oldest?.bytes || 0
    }
  }

  stats() {
    return {
      entries: this.entries.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxTotalBytes: this.maxTotalBytes,
      cacheableSkills: Object.keys(NOTARIZED_CACHE_SKILLS),
    }
  }
}

export function parseMaxAgeHeader(raw, cfg) {
  if (raw === undefined || raw === null || raw === '') return null
  const sec = Number(Array.isArray(raw) ? raw[0] : raw)
  if (!Number.isFinite(sec) || sec <= 0) return null
  return Math.min(Math.round(sec * 1000), cfg?.maxAgeMs || 10 * 60_000)
}
