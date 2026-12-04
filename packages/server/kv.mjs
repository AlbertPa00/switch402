import fs from 'node:fs'
import path from 'node:path'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { sha256Hex, signEd25519 } from '../protocol/index.mjs'

const MAX_TTL_SECONDS = 30 * 24 * 3600
const DEFAULT_TTL_SECONDS = 24 * 3600

/** Canonical Ed25519 payload for a serialized KV record (schema switch406-kv-v1). */
export function kvCanonicalMessage(agentId, ser) {
  return [
    'switch406-kv-v1',
    agentId,
    ser.namespace,
    ser.key,
    String(ser.version),
    ser.valueSha256,
    String(ser.expiresAt),
  ].join('\n')
}

function cloneJson(val) {
  return val === undefined ? undefined : JSON.parse(JSON.stringify(val))
}

function jsonBytes(val) {
  return Buffer.byteLength(JSON.stringify(val ?? null), 'utf8')
}

function validNamespace(ns) {
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(String(ns || ''))
}

function validKey(key) {
  return /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(String(key || ''))
}

/**
 * Wallet-scoped encrypted-at-rest KV store for ephemeral agent state and CAS locks.
 * Values are AES-256-GCM encrypted in both snapshot and WAL; plaintext exists only
 * in RAM for the bounded TTL. The server never needs an external Redis/Postgres.
 */
export class AgentKvStore {
  constructor({
    dataDir = null,
    maxEntries = 2000,
    maxEntriesPerAgent = 200,
    maxTotalBytes = 1024 * 1024,
    maxValueBytes = 8 * 1024,
    walCompactThreshold = 2000,
  } = {}) {
    this.dataDir = dataDir
    this.maxEntries = maxEntries
    this.maxEntriesPerAgent = maxEntriesPerAgent
    this.maxTotalBytes = maxTotalBytes
    this.maxValueBytes = maxValueBytes
    this.walCompactThreshold = walCompactThreshold
    this.records = new Map()
    this.totalBytes = 0
    this._walEventsSinceCompact = 0
    this._walFd = null
    this.encryptionKey = null

    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true })
      this.encryptionKey = this._loadOrCreateKey()
      this._loadFromDisk()
      this._walFd = fs.openSync(path.join(this.dataDir, 'kv.wal.jsonl'), 'a')
    } else {
      this.encryptionKey = randomBytes(32)
    }

    this._timer = setInterval(() => this.pruneExpired(), 60_000)
    this._timer.unref()
  }

  close() {
    clearInterval(this._timer)
    if (this._walFd !== null) {
      try {
        fs.fsyncSync(this._walFd)
        fs.closeSync(this._walFd)
      } catch {
        // ignore close failure
      }
      this._walFd = null
    }
  }

  static validatePath(namespace, key) {
    if (!validNamespace(namespace)) {
      const err = new Error('KV namespace must be 1-64 chars: lowercase a-z, 0-9, dash or underscore')
      err.statusCode = 400
      throw err
    }
    if (!validKey(key)) {
      const err = new Error('KV key must be 1-128 chars: alphanumeric plus . _ : @ -')
      err.statusCode = 400
      throw err
    }
  }

  static normalizeTtl(raw) {
    if (raw === undefined || raw === null || raw === '') return DEFAULT_TTL_SECONDS
    const ttl = Number(raw)
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_TTL_SECONDS) {
      const err = new Error(`ttlSeconds must be positive and <= ${MAX_TTL_SECONDS} (30 days)`)
      err.statusCode = 400
      throw err
    }
    return Math.floor(ttl)
  }

  storageId(agentId, namespace, key) {
    return `${agentId}\u0000${namespace}\u0000${key}`
  }

  get(agentId, namespace, key) {
    AgentKvStore.validatePath(namespace, key)
    const id = this.storageId(agentId, namespace, key)
    const rec = this.records.get(id)
    if (!rec) return null
    if (rec.expiresAt <= Date.now()) {
      this._deleteRecord(id, 'expired')
      return null
    }
    rec.lastAccessAt = Date.now()
    this.records.delete(id)
    this.records.set(id, rec)
    return this.serializeRecord(rec, { includeValue: true })
  }

  peekVersion(agentId, namespace, key) {
    const id = this.storageId(agentId, namespace, key)
    const rec = this.records.get(id)
    if (!rec || rec.expiresAt <= Date.now()) return 0
    return rec.version
  }

  put({ agentId, namespace, key, value, ttlSeconds = null, ifMatchVersion = null }) {
    AgentKvStore.validatePath(namespace, key)
    if (value === undefined) {
      const err = new Error('PUT /v1/kv requires a JSON "value" field')
      err.statusCode = 400
      throw err
    }
    const sizeBytes = jsonBytes(value)
    if (sizeBytes > this.maxValueBytes) {
      const err = new Error(`KV value exceeds ${this.maxValueBytes} byte limit`)
      err.statusCode = 413
      throw err
    }
    const ttl = AgentKvStore.normalizeTtl(ttlSeconds)
    const id = this.storageId(agentId, namespace, key)
    const existing = this.records.get(id)
    const existingLive = existing && existing.expiresAt > Date.now() ? existing : null
    const currentVersion = existingLive?.version || 0
    if (ifMatchVersion !== null && ifMatchVersion !== undefined && Number(ifMatchVersion) !== currentVersion) {
      const err = new Error(`KV compare-and-swap version mismatch: current version is ${currentVersion}`)
      err.statusCode = 409
      err.currentVersion = currentVersion
      throw err
    }

    const now = Date.now()
    const rec = {
      id,
      agentId,
      namespace,
      key,
      value: cloneJson(value),
      version: currentVersion + 1,
      sizeBytes,
      createdAt: existingLive?.createdAt || now,
      updatedAt: now,
      expiresAt: now + ttl * 1000,
      ttlSeconds: ttl,
      lastAccessAt: now,
    }
    if (existing) {
      this.totalBytes -= existing.sizeBytes
      this.records.delete(id)
    }
    this.records.set(id, rec)
    this.totalBytes += rec.sizeBytes
    this._enforceAgentCap(agentId)
    this._enforceGlobalCaps()
    this._appendWal({
      type: 'PUT_KV',
      ts: now,
      id,
      agentId,
      namespace,
      key,
      valueEnc: this._encryptValue(rec.value),
      version: rec.version,
      sizeBytes: rec.sizeBytes,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      expiresAt: rec.expiresAt,
      ttlSeconds: rec.ttlSeconds,
    })
    return this.serializeRecord(rec, { includeValue: true })
  }

  serializeRecord(rec, { includeValue = false, signerPrivateJwk = null } = {}) {
    const valueJson = JSON.stringify(rec.value ?? null)
    const valueSha256 = sha256Hex(valueJson)
    const out = {
      namespace: rec.namespace,
      key: rec.key,
      version: rec.version,
      sizeBytes: rec.sizeBytes,
      valueSha256,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      expiresAt: rec.expiresAt,
      expiresUtc: new Date(rec.expiresAt).toISOString(),
      ttlRemainingSeconds: Math.max(0, Math.floor((rec.expiresAt - Date.now()) / 1000)),
      ...(includeValue ? { value: cloneJson(rec.value) } : {}),
    }
    if (signerPrivateJwk) {
      const canonical = kvCanonicalMessage(rec.agentId, { ...out, valueSha256 })
      out.signature = signEd25519(signerPrivateJwk, canonical)
      out.canonicalMessage = canonical
    }
    return out
  }

  pruneExpired() {
    const now = Date.now()
    let removed = 0
    for (const [id, rec] of Array.from(this.records.entries())) {
      if (rec.expiresAt <= now) {
        this._deleteRecord(id, 'expired')
        removed += 1
      }
    }
    return removed
  }

  stats() {
    return {
      entries: this.records.size,
      totalBytes: this.totalBytes,
      maxEntries: this.maxEntries,
      maxEntriesPerAgent: this.maxEntriesPerAgent,
      maxTotalBytes: this.maxTotalBytes,
      maxValueBytes: this.maxValueBytes,
      encryptedAtRest: true,
      maxTtlSeconds: MAX_TTL_SECONDS,
    }
  }

  compactSnapshot() {
    if (!this.dataDir) return
    const snapPath = path.join(this.dataDir, 'kv.snapshot.json')
    const tmpPath = `${snapPath}.tmp`
    const walPath = path.join(this.dataDir, 'kv.wal.jsonl')
    const records = []
    for (const rec of this.records.values()) {
      if (rec.expiresAt <= Date.now()) continue
      records.push({
        id: rec.id,
        agentId: rec.agentId,
        namespace: rec.namespace,
        key: rec.key,
        valueEnc: this._encryptValue(rec.value),
        version: rec.version,
        sizeBytes: rec.sizeBytes,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        expiresAt: rec.expiresAt,
        ttlSeconds: rec.ttlSeconds,
      })
    }
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, ts: Date.now(), records }), 'utf8')
    fs.renameSync(tmpPath, snapPath)
    if (this._walFd !== null) fs.closeSync(this._walFd)
    fs.writeFileSync(walPath, '', 'utf8')
    this._walFd = fs.openSync(walPath, 'a')
    this._walEventsSinceCompact = 0
  }

  _enforceAgentCap(agentId) {
    const ownedIds = []
    for (const [id, rec] of this.records.entries()) {
      if (rec.agentId === agentId) ownedIds.push(id)
    }
    const excess = ownedIds.length - this.maxEntriesPerAgent
    for (let i = 0; i < excess; i++) {
      this._deleteRecord(ownedIds[i], 'per_agent_lru')
    }
  }

  _enforceGlobalCaps() {
    while (this.records.size > this.maxEntries || this.totalBytes > this.maxTotalBytes) {
      const oldestId = this.records.keys().next().value
      if (!oldestId) break
      this._deleteRecord(oldestId, 'global_lru')
    }
  }

  _deleteRecord(id, reason) {
    const rec = this.records.get(id)
    if (!rec) return false
    this.records.delete(id)
    this.totalBytes -= rec.sizeBytes
    this._appendWal({ type: 'DELETE_KV', ts: Date.now(), id, reason })
    return true
  }

  _loadOrCreateKey() {
    const keyPath = path.join(this.dataDir, 'kv-encryption.key.json')
    if (fs.existsSync(keyPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(keyPath, 'utf8'))
        const key = Buffer.from(String(parsed.keyBase64 || ''), 'base64')
        if (key.length === 32) return key
      } catch {
        // regenerate corrupt key (old ciphertext becomes undecryptable and is dropped)
      }
    }
    const key = randomBytes(32)
    fs.writeFileSync(keyPath, JSON.stringify({ version: 1, keyBase64: key.toString('base64') }), {
      mode: 0o600,
    })
    return key
  }

  _encryptValue(value) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv)
    const plaintext = Buffer.from(JSON.stringify(value ?? null), 'utf8')
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: ct.toString('base64'),
    }
  }

  _decryptValue(enc) {
    const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, Buffer.from(enc.iv, 'base64'))
    decipher.setAuthTag(Buffer.from(enc.tag, 'base64'))
    const pt = Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()])
    return JSON.parse(pt.toString('utf8'))
  }

  _applyStoredRecord(raw) {
    if (!raw?.id || raw.expiresAt <= Date.now()) return
    try {
      const rec = {
        id: raw.id,
        agentId: raw.agentId,
        namespace: raw.namespace,
        key: raw.key,
        value: this._decryptValue(raw.valueEnc),
        version: Number(raw.version || 1),
        sizeBytes: Number(raw.sizeBytes || 0),
        createdAt: Number(raw.createdAt || raw.updatedAt || Date.now()),
        updatedAt: Number(raw.updatedAt || Date.now()),
        expiresAt: Number(raw.expiresAt),
        ttlSeconds: Number(raw.ttlSeconds || DEFAULT_TTL_SECONDS),
        lastAccessAt: Number(raw.updatedAt || Date.now()),
      }
      const prev = this.records.get(rec.id)
      if (prev) {
        this.totalBytes -= prev.sizeBytes
        this.records.delete(rec.id)
      }
      this.records.set(rec.id, rec)
      this.totalBytes += rec.sizeBytes
    } catch {
      // Undecryptable/corrupt records are dropped rather than crashing the router.
    }
  }

  _appendWal(ev) {
    if (this._walFd === null) return
    fs.writeSync(this._walFd, `${JSON.stringify(ev)}\n`)
    this._walEventsSinceCompact += 1
    if (this.walCompactThreshold > 0 && this._walEventsSinceCompact >= this.walCompactThreshold) {
      try {
        this.compactSnapshot()
      } catch {
        // best effort compaction
      }
    }
  }

  _loadFromDisk() {
    const snapPath = path.join(this.dataDir, 'kv.snapshot.json')
    if (fs.existsSync(snapPath)) {
      try {
        const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'))
        for (const raw of snap.records || []) this._applyStoredRecord(raw)
      } catch {
        // corrupt snapshot is ignored; WAL may still contain newer valid encrypted rows
      }
    }
    const walPath = path.join(this.dataDir, 'kv.wal.jsonl')
    if (fs.existsSync(walPath)) {
      const lines = fs.readFileSync(walPath, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (!line.trim()) continue
        let ev
        try {
          ev = JSON.parse(line)
        } catch (err) {
          if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) break
          throw err
        }
        if (ev.type === 'PUT_KV') this._applyStoredRecord(ev)
        else if (ev.type === 'DELETE_KV') {
          const prev = this.records.get(ev.id)
          if (prev) {
            this.records.delete(ev.id)
            this.totalBytes -= prev.sizeBytes
          }
        }
      }
    }
  }
}
