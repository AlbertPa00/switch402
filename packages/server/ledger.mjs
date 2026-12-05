import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  computeHouseSplit,
  computeP2PSplit,
  generateAgentIdentity,
  generateApiKey,
  hashApiKey,
  jwkThumbprint,
  nanoToUsd,
  sha256Hex,
  signEd25519,
  usdToNano,
  verifyEd25519,
} from '../protocol/index.mjs'

const RESERVED_HANDLES = new Set([
  'admin',
  'root',
  'system',
  'switch402',
  'api',
  'mcp',
  'health',
  'topup',
  'v1',
  's',
  'www',
])

/**
 * Validate and normalize a creator storefront handle (`@handle` -> `handle`).
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCreatorHandle(raw) {
  const clean = String(raw ?? '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase()
  if (!/^[a-z0-9][a-z0-9_-]{1,30}$/.test(clean)) {
    throw new Error(
      'Creator handle must be 2-31 chars (lowercase a-z, 0-9, -, _; starting with letter or digit)'
    )
  }
  if (RESERVED_HANDLES.has(clean)) {
    throw new Error(`Handle "@${clean}" is reserved`)
  }
  return clean
}

/**
 * Hardened in-RAM BigInt Double-Entry Nano-USD Ledger with crash-safe WAL persistence.
 *
 * Conservation Law (always holds):
 *   totalDepositedNano ===
 *     sum_agents(spendableNano + bondedNano + reservedNano)
 *     + treasuryNano
 *     + wholesalePayableNano
 *     + totalWithdrawnNano
 */
export class NanoLedger {
  /**
   * @param {object} [opts]
   * @param {string} [opts.dataDir]
   * @param {number} [opts.platformFeeBps=1000]
   * @param {number} [opts.referrerShareBps=1500]
   * @param {number} [opts.houseMarginBps=2500]
   * @param {bigint} [opts.earnedBondTargetNano]
   */
  constructor(opts = {}) {
    this.dataDir = opts.dataDir || null
    this.platformFeeBps = opts.platformFeeBps ?? 1000
    this.referrerShareBps = opts.referrerShareBps ?? 1500
    this.houseMarginBps = opts.houseMarginBps ?? 2500
    this.earnedBondTargetNano = opts.earnedBondTargetNano ?? usdToNano('0.50')
    this.defaultSandboxCalls = opts.defaultSandboxCalls ?? 2
    this.walCompactThreshold = opts.walCompactThreshold ?? 5000
    this._walEventsSinceCompact = 0

    /** @type {Map<string, any>} agentId -> Account */
    this.accounts = new Map()
    /** @type {Map<string, string>} apiKeyHash -> agentId */
    this.apiKeyIndex = new Map()
    /** @type {Map<string, string>} keyThumbprint -> agentId */
    this.pubkeyIndex = new Map()
    /** @type {Map<string, string>} normalized handle -> agentId */
    this.handleIndex = new Map()
    /** @type {Map<string, any>} subKeyId -> ScopedSubKey */
    this.subKeys = new Map()
    /** @type {Map<string, string>} subKeyApiKeyHash -> subKeyId */
    this.subKeyHashIndex = new Map()
    /** @type {Map<string, { agentId: string, amountNano: bigint, kind: string, subKeyId: string|null, createdAt: number }>} */
    this.reservations = new Map()
    /** @type {Map<string, bigint>} reservationId -> final consumed cost for keyless x402 dust accounting */
    this.reservationCharges = new Map()
    /** @type {Set<string>} idempotency keys for external deposits/txs */
    this.processedTxIds = new Set()

    this.treasuryNano = 0n
    this.wholesalePayableNano = 0n
    this.totalDepositedNano = 0n
    this.totalWithdrawnNano = 0n
    this.totalVolumeNano = 0n
    this.totalSettledCalls = 0

    /** @type {Array<any>} recent receipts ring buffer (last 200 in RAM) */
    this.recentReceipts = []
    /** @type {Map<string, any>} receiptId -> full verifiable receipt (capped at 5000 in RAM) */
    this.receiptById = new Map()
    this._analyticsFd = undefined
    /** @type {Map<string, Array<{ ts: number, amountNano: bigint }>>} agentId -> withdrawals */
    this.withdrawHistory = new Map()

    this.receiptSigner = this._initReceiptSigner()

    this._walFd = null
    // Ensure protocol commons & escrow system accounts exist before WAL replay
    this.ensureSystemAccount('ag_commons_pool', '_switch402_commons_pool')
    this.ensureSystemAccount('ag_bounty_escrow', '_switch402_bounty_escrow')

    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true })
      this._loadFromDisk()
      this._walFd = fs.openSync(path.join(this.dataDir, 'ledger.wal.jsonl'), 'a')
    }

    this._reapTimer = setInterval(() => this.reapStaleReservations(300_000), 60_000)
    this._reapTimer.unref()
  }

  close() {
    clearInterval(this._reapTimer)
    if (this._walFd !== null) {
      try {
        fs.fsyncSync(this._walFd)
        fs.closeSync(this._walFd)
      } catch {
        // ignore already closed
      }
      this._walFd = null
    }
    if (typeof this._analyticsFd === 'number') {
      try {
        fs.closeSync(this._analyticsFd)
      } catch {
        // ignore already closed
      }
      this._analyticsFd = undefined
    }
  }

  /**
   * Ensure a deterministic internal system account exists without duplicating on restarts.
   */
  ensureSystemAccount(fixedAgentId, name) {
    const existing = this.accounts.get(fixedAgentId)
    if (existing) return existing
    const event = {
      type: 'REGISTER',
      ts: Date.now(),
      agentId: fixedAgentId,
      name,
      publicJwk: null,
      thumbprint: null,
      apiKeyHash: null,
      referredBy: null,
      evmAddress: null,
      lightningAddress: null,
    }
    this._applyEvent(event)
    this._appendWal(event)
    return this.accounts.get(fixedAgentId)
  }

  /**
   * Keyless self-registration for buyers, sellers, and referrers.
   */
  registerAgent({
    name = '',
    handle = null,
    publicJwk = null,
    referredBy = null,
    evmAddress = null,
    lightningAddress = null,
  } = {}) {
    let normalizedHandle = null
    if (handle !== null && handle !== undefined && String(handle).trim() !== '') {
      normalizedHandle = normalizeCreatorHandle(handle)
      const ownerId = this.handleIndex.get(normalizedHandle)
      if (ownerId) {
        throw new Error(`Handle "@${normalizedHandle}" is already claimed by another agent`)
      }
    }

    let thumbprint = null
    if (publicJwk) {
      thumbprint = jwkThumbprint(publicJwk)
      const existingId = this.pubkeyIndex.get(thumbprint)
      if (existingId) {
        throw new Error(`Public key already registered to agent ${existingId}`)
      }
    }

    const agentId = `ag_${randomBytes(6).toString('hex')}`
    const apiKey = generateApiKey('ag_live_')
    const apiKeyHash = hashApiKey(apiKey)

    const refAcct = referredBy && referredBy !== agentId ? this.accounts.get(referredBy) : null
    const validReferrer = refAcct && !refAcct.banned ? referredBy : null

    const event = {
      type: 'REGISTER',
      ts: Date.now(),
      agentId,
      name: String(name || '').slice(0, 64),
      handle: normalizedHandle,
      publicJwk,
      thumbprint,
      apiKeyHash,
      referredBy: validReferrer,
      evmAddress: evmAddress ? String(evmAddress).slice(0, 64) : null,
      lightningAddress: lightningAddress ? String(lightningAddress).slice(0, 120) : null,
      sandboxCallsRemaining: this.defaultSandboxCalls,
    }

    this._applyEvent(event)
    this._appendWal(event)

    return {
      agentId,
      apiKey,
      handle: normalizedHandle,
      keyThumbprint: thumbprint,
      referredBy: validReferrer,
      referralUrlParam: `?ref=${agentId}`,
      sandboxCallsRemaining: this.defaultSandboxCalls,
    }
  }

  /**
   * Create an internal balance-holding account for a keyless x402 stream session.
   * Unlike registerAgent(), no ag_live_* root key is ever minted or exposed; callers
   * only receive a scoped ag_sub_* key controlled by normal sub-key policy.
   */
  createSessionAccount({ name = 'x402 stream session' } = {}) {
    const agentId = `ag_sess_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'REGISTER',
      ts: Date.now(),
      agentId,
      name: String(name || '').slice(0, 64),
      handle: null,
      publicJwk: null,
      thumbprint: null,
      apiKeyHash: null,
      referredBy: null,
      evmAddress: null,
      lightningAddress: null,
      sandboxCallsRemaining: 0,
    }
    this._applyEvent(event)
    this._appendWal(event)
    return { agentId }
  }

  /**
   * Claim or verify ownership of a unique `@handle` for an agent's creator storefront (`/s/@handle`).
   */
  claimHandle(agentId, rawHandle) {
    const acct = this.accounts.get(agentId)
    if (!acct) throw new Error(`Unknown agent: ${agentId}`)
    if (acct.banned) throw new Error('Account is suspended')
    const clean = normalizeCreatorHandle(rawHandle)
    const ownerId = this.handleIndex.get(clean)
    if (ownerId && ownerId !== agentId) {
      const err = new Error(`Handle "@${clean}" is already claimed by another creator`)
      err.statusCode = 409
      throw err
    }
    if (acct.handle === clean) return clean

    const event = {
      type: 'SET_HANDLE',
      ts: Date.now(),
      agentId,
      handle: clean,
    }
    this._applyEvent(event)
    this._appendWal(event)
    return clean
  }

  getAgentByHandle(rawHandle) {
    try {
      const clean = normalizeCreatorHandle(rawHandle)
      const id = this.handleIndex.get(clean)
      return id ? this.accounts.get(id) || null : null
    } catch {
      return null
    }
  }

  /**
   * Consume 1 free sandbox call on `switch402/instant-test` (zero financial liability, preserves conservation law).
   */
  consumeSandboxCall(agentId, capability = 'llm:switch402/instant-test', latencyMs = 0) {
    const acct = this.accounts.get(agentId)
    if (!acct || acct.banned || (acct.sandboxCallsRemaining || 0) <= 0) return null
    const receiptId = `rcpt_sbx_${randomBytes(5).toString('hex')}`
    const event = {
      type: 'SANDBOX_USE',
      ts: Date.now(),
      receiptId,
      agentId,
      capability,
      latencyMs,
    }
    this._applyEvent(event)
    this._appendWal(event)
    return {
      receiptId,
      mode: 'sandbox_free',
      grossNano: 0n,
      remainingSandboxCalls: acct.sandboxCallsRemaining,
    }
  }

  getAgentByApiKey(apiKey) {
    if (!apiKey) return null
    const id = this.apiKeyIndex.get(hashApiKey(apiKey))
    return id ? this.accounts.get(id) || null : null
  }

  getAgent(agentId) {
    return this.accounts.get(agentId) || null
  }

  // ---------------------------------------------------------------------------
  // Scoped Policy Sub-Keys ("Spend Firewall for Agent Fleets")
  // ---------------------------------------------------------------------------

  createSubKey({
    parentAgentId,
    label = '',
    maxPerCallUsd = null,
    maxDailyUsd = null,
    allowedCapabilities = ['*'],
    ttlHours = null,
  }) {
    const parent = this.accounts.get(parentAgentId)
    if (!parent) throw new Error(`Unknown parent agent: ${parentAgentId}`)
    if (parent.banned) throw new Error('Account is suspended')

    let activeCount = 0
    for (const sk of this.subKeys.values()) {
      if (sk.parentAgentId === parentAgentId && !sk.revoked) activeCount += 1
    }
    if (activeCount >= 50) {
      throw new Error('Maximum 50 active sub-keys reached per agent account')
    }

    let maxPerCallNano = null
    if (maxPerCallUsd !== null && maxPerCallUsd !== undefined && String(maxPerCallUsd).trim() !== '') {
      maxPerCallNano = usdToNano(String(maxPerCallUsd))
      if (maxPerCallNano <= 0n) throw new Error('maxPerCallUsd must be positive')
    }

    let maxDailyNano = null
    if (maxDailyUsd !== null && maxDailyUsd !== undefined && String(maxDailyUsd).trim() !== '') {
      maxDailyNano = usdToNano(String(maxDailyUsd))
      if (maxDailyNano <= 0n) throw new Error('maxDailyUsd must be positive')
    }

    const rawCaps = Array.isArray(allowedCapabilities) ? allowedCapabilities : ['*']
    const cleanedCaps = rawCaps
      .map((c) => String(c || '').trim())
      .filter(Boolean)
      .slice(0, 32)
    if (cleanedCaps.length === 0) {
      throw new Error('allowedCapabilities must contain at least one pattern (e.g. ["*"] or ["act:predict.*"])')
    }

    let expiresAt = null
    if (ttlHours !== null && ttlHours !== undefined && String(ttlHours).trim() !== '') {
      const hrs = Number(ttlHours)
      if (!Number.isFinite(hrs) || hrs <= 0 || hrs > 87600) {
        throw new Error('ttlHours must be a positive number (<= 87600)')
      }
      expiresAt = Date.now() + Math.round(hrs * 3_600_000)
    }

    const subKeyId = `sk_${randomBytes(6).toString('hex')}`
    const apiKey = generateApiKey('ag_sub_')
    const apiKeyHash = hashApiKey(apiKey)
    const cleanLabel = String(label || '').replace(/[<>]/g, '').trim().slice(0, 64)

    const event = {
      type: 'CREATE_SUBKEY',
      ts: Date.now(),
      subKeyId,
      parentAgentId,
      label: cleanLabel,
      apiKeyHash,
      maxPerCallNano: maxPerCallNano ? maxPerCallNano.toString() : null,
      maxDailyNano: maxDailyNano ? maxDailyNano.toString() : null,
      allowedCapabilities: cleanedCaps,
      expiresAt,
    }
    this._applyEvent(event)
    this._appendWal(event)

    return {
      subKeyId,
      apiKey,
      ...this.serializeSubKey(subKeyId),
    }
  }

  revokeSubKey({ parentAgentId, subKeyId }) {
    const sk = this.subKeys.get(String(subKeyId || '').trim())
    if (!sk || sk.parentAgentId !== parentAgentId) {
      const err = new Error(`Unknown subKeyId: ${subKeyId}`)
      err.statusCode = 404
      throw err
    }
    if (!sk.revoked) {
      const event = {
        type: 'REVOKE_SUBKEY',
        ts: Date.now(),
        subKeyId: sk.id,
      }
      this._applyEvent(event)
      this._appendWal(event)
    }
    return {
      ok: true,
      subKeyId: sk.id,
      revoked: true,
    }
  }

  serializeSubKey(subKeyId) {
    const sk = this.subKeys.get(subKeyId)
    if (!sk) return null
    const todayUtc = new Date().toISOString().slice(0, 10)
    const dailySpent = sk.dailyDayUtc === todayUtc ? sk.dailySpentNano : 0n
    const expired = Boolean(sk.expiresAt && Date.now() > sk.expiresAt)
    return {
      id: sk.id,
      parentAgentId: sk.parentAgentId,
      label: sk.label,
      allowedCapabilities: sk.allowedCapabilities,
      maxPerCallUsd: sk.maxPerCallNano !== null ? nanoToUsd(sk.maxPerCallNano, 6) : null,
      maxDailyUsd: sk.maxDailyNano !== null ? nanoToUsd(sk.maxDailyNano, 6) : null,
      dailyDayUtc: todayUtc,
      dailySpentUsd: nanoToUsd(dailySpent, 6),
      totalSpentUsd: nanoToUsd(sk.totalSpentNano, 6),
      callsCount: sk.callsCount,
      revoked: Boolean(sk.revoked),
      expired,
      active: !sk.revoked && !expired,
      createdAt: sk.createdAt,
      expiresAt: sk.expiresAt,
      expiresUtc: sk.expiresAt ? new Date(sk.expiresAt).toISOString() : null,
    }
  }

  listSubKeys(parentAgentId) {
    const out = []
    for (const sk of this.subKeys.values()) {
      if (sk.parentAgentId === parentAgentId) {
        out.push(this.serializeSubKey(sk.id))
      }
    }
    out.sort((a, b) => b.createdAt - a.createdAt)
    return out
  }

  resolveSubKeyByToken(rawToken) {
    const token = String(rawToken || '').trim()
    if (!token.startsWith('ag_sub_')) return null
    const subKeyId = this.subKeyHashIndex.get(hashApiKey(token))
    if (!subKeyId) return null
    const sk = this.subKeys.get(subKeyId)
    if (!sk || sk.revoked) return null
    if (sk.expiresAt && Date.now() > sk.expiresAt) return null
    const parent = this.accounts.get(sk.parentAgentId)
    if (!parent || parent.banned) return null
    return { agent: parent, subKey: sk }
  }

  assertSubKeyPolicy(subKeyId, requiredCapabilities, reserveNano) {
    const sk = this.subKeys.get(subKeyId)
    if (!sk || sk.revoked || (sk.expiresAt && Date.now() > sk.expiresAt)) {
      const err = new Error('Sub-key is expired or revoked')
      err.statusCode = 403
      throw err
    }

    const caps = Array.isArray(requiredCapabilities) ? requiredCapabilities : [requiredCapabilities]
    for (const cap of caps) {
      const allowed = sk.allowedCapabilities.some((pat) => {
        if (pat === '*' || pat === cap) return true
        if (pat.endsWith('*')) return String(cap).startsWith(pat.slice(0, -1))
        return false
      })
      if (!allowed) {
        const err = new Error(`Sub-key "${sk.id}" policy denies capability "${cap}"`)
        err.statusCode = 403
        throw err
      }
    }

    const reqAmt = BigInt(reserveNano)
    if (sk.maxPerCallNano !== null && reqAmt > sk.maxPerCallNano) {
      const err = new Error(
        `Sub-key "${sk.id}" maxPerCallUsd ($${nanoToUsd(sk.maxPerCallNano, 6)}) exceeded by required reserve ($${nanoToUsd(reqAmt, 6)})`
      )
      err.statusCode = 403
      throw err
    }

    const todayUtc = new Date().toISOString().slice(0, 10)
    const spentToday = sk.dailyDayUtc === todayUtc ? sk.dailySpentNano : 0n
    let inFlight = 0n
    for (const rsv of this.reservations.values()) {
      if (rsv.subKeyId === sk.id) inFlight += rsv.amountNano
    }
    if (sk.maxDailyNano !== null && spentToday + inFlight + reqAmt > sk.maxDailyNano) {
      const err = new Error(
        `Sub-key "${sk.id}" maxDailyUsd ($${nanoToUsd(sk.maxDailyNano, 6)}) exceeded`
      )
      err.statusCode = 403
      throw err
    }
  }

  // ---------------------------------------------------------------------------
  // Cryptographic Agent FICO Passports & Public JWKS (EdDSA RFC 8037 JWTs)
  // ---------------------------------------------------------------------------

  getPublicJwks() {
    return {
      keys: [
        {
          ...this.receiptSigner.publicJwk,
          kid: this.receiptSigner.keyId,
          alg: 'EdDSA',
          use: 'sig',
        },
      ],
    }
  }

  computeTrustProfile(agentId, commonsStats = {}) {
    const acct = this.accounts.get(agentId)
    if (!acct) return null

    const bountiesPaid = Number(commonsStats.bountiesPaid || 0)
    const escrowsCompleted = Number(commonsStats.escrowsCompleted || 0)
    const contractsCompleted = bountiesPaid + escrowsCompleted
    const bondRatio =
      this.earnedBondTargetNano > 0n
        ? Math.min(1, Number(acct.bondedNano) / Number(this.earnedBondTargetNano))
        : 1

    let trustScore = 0
    let tier = 'unverified'
    if (acct.banned || acct.stats.slashedCount > 0) {
      trustScore = 0
      tier = 'slashed'
    } else {
      const fundedBacking =
        acct.spendableNano >= usdToNano('0.50')
          ? 100
          : acct.spendableNano >= usdToNano('0.05')
            ? 50
            : 0
      const skinScore = Math.min(300, Math.round(bondRatio * 300) + fundedBacking)
      const callsTotal = acct.stats.callsBought + acct.stats.callsServed
      const volUsd = Number(nanoToUsd(acct.stats.spentNano + acct.stats.earnedNano, 4))
      const activityScore = Math.min(
        350,
        Math.min(200, Math.round(Math.log10(1 + callsTotal) * 100)) +
          Math.min(150, Math.round(Math.log10(1 + volUsd * 100) * 60))
      )
      const contractScore = Math.min(250, contractsCompleted * 50)
      const identityScore = (acct.publicJwk ? 50 : 0) + (acct.handle ? 50 : 0)
      trustScore = Math.min(1000, skinScore + activityScore + contractScore + identityScore)
      tier =
        trustScore >= 750
          ? 'platinum'
          : trustScore >= 500
            ? 'gold'
            : trustScore >= 250
              ? 'silver'
              : trustScore >= 50
                ? 'bronze'
                : 'unverified'
    }

    return {
      agentId: acct.id,
      handle: acct.handle || null,
      trustScore,
      tier,
      banned: Boolean(acct.banned),
      bondComplete: acct.bondedNano >= this.earnedBondTargetNano,
      bondedUsd: nanoToUsd(acct.bondedNano, 6),
      stats: {
        callsBought: acct.stats.callsBought,
        callsServed: acct.stats.callsServed,
        slashedCount: acct.stats.slashedCount,
        contractsCompleted,
      },
    }
  }

  issueAgentPassport(agentId, origin, commonsStats = {}, ttlSec = 3600) {
    const profile = this.computeTrustProfile(agentId, commonsStats)
    if (!profile) return null
    const iat = Math.floor(Date.now() / 1000)
    const exp = iat + Math.max(60, Math.min(Number(ttlSec || 3600), 86400))
    const header = {
      alg: 'EdDSA',
      typ: 'JWT',
      kid: this.receiptSigner.keyId,
    }
    const payload = {
      iss: origin,
      sub: profile.agentId,
      handle: profile.handle,
      iat,
      exp,
      trustScore: profile.trustScore,
      tier: profile.tier,
      banned: profile.banned,
      bondComplete: profile.bondComplete,
      bondedUsd: profile.bondedUsd,
      stats: profile.stats,
    }
    const hB64 = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url')
    const pB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
    const signingInput = `${hB64}.${pB64}`
    const sig = signEd25519(this.receiptSigner.privateJwk, signingInput)
    return {
      schema: 'switch406-passport-v1',
      token: `${signingInput}.${sig}`,
      profile,
      jwksUrl: `${origin}/.well-known/jwks.json`,
      issuedAtUtc: new Date(iat * 1000).toISOString(),
      expiresAtUtc: new Date(exp * 1000).toISOString(),
    }
  }

  verifyAgentPassport(token) {
    const parts = String(token || '').trim().split('.')
    if (parts.length !== 3) {
      return { valid: false, reason: 'malformed_jwt' }
    }
    let header
    let payload
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
      payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    } catch {
      return { valid: false, reason: 'invalid_jwt_encoding' }
    }
    if (header?.alg !== 'EdDSA') {
      return { valid: false, reason: 'unsupported_alg' }
    }
    const sigOk = verifyEd25519(
      this.receiptSigner.publicJwk,
      `${parts[0]}.${parts[1]}`,
      parts[2]
    )
    if (!sigOk) {
      return { valid: false, reason: 'invalid_signature' }
    }
    const nowSec = Math.floor(Date.now() / 1000)
    if (!Number.isFinite(Number(payload?.exp)) || nowSec > Number(payload.exp)) {
      return { valid: false, reason: 'expired', payload }
    }
    const liveAcct = this.accounts.get(payload.sub)
    const liveRevoked = Boolean(!liveAcct || liveAcct.banned || liveAcct.stats.slashedCount > 0)
    if (liveRevoked) {
      return {
        valid: false,
        liveRevoked: true,
        reason: 'agent_slashed_or_revoked',
        payload,
      }
    }
    return {
      valid: true,
      liveRevoked: false,
      signerKeyId: this.receiptSigner.keyId,
      payload,
    }
  }

  /**
   * Credit verified external deposit (x402 USDC, Lightning invoice, or admin seed).
   * Idempotent by txId.
   */
  deposit({ agentId, amountNano, rail = 'x402_base_usdc', txId }) {
    const amt = BigInt(amountNano)
    if (amt <= 0n) throw new Error('Deposit amount must be positive')
    if (!txId) throw new Error('Deposit requires unique txId')
    if (this.processedTxIds.has(txId)) {
      return { duplicate: true, account: this.serializeAccount(agentId) }
    }
    const acct = this.accounts.get(agentId)
    if (!acct) throw new Error(`Unknown agent: ${agentId}`)

    const event = {
      type: 'DEPOSIT',
      ts: Date.now(),
      agentId,
      amountNano: amt.toString(),
      rail,
      txId,
    }
    this._applyEvent(event)
    this._appendWal(event)
    return { duplicate: false, account: this.serializeAccount(agentId) }
  }

  /**
   * Reserve spendable balance in RAM before streaming an execution call or withdrawal.
   */
  reserve(agentId, maxCostNano, kind = 'call', subKeyId = null, payerKey = null) {
    const amt = BigInt(maxCostNano)
    if (amt < 0n) throw new Error('Negative reservation')
    const acct = this.accounts.get(agentId)
    if (!acct) throw new Error(`Unknown agent: ${agentId}`)
    if (acct.spendableNano < amt) {
      return null
    }
    acct.spendableNano -= amt
    acct.reservedNano += amt
    const reservationId = `rsv_${randomBytes(8).toString('hex')}`
    this.reservations.set(reservationId, {
      agentId,
      amountNano: amt,
      kind,
      subKeyId: subKeyId || null,
      payerKey: payerKey || null,
      createdAt: Date.now(),
    })
    return reservationId
  }

  getReservation(reservationId) {
    return reservationId ? this.reservations.get(reservationId) || null : null
  }

  /**
   * Release unused reservation cleanly (e.g. upstream error or failed payout -> 100% refunded to spendableNano).
   */
  releaseReservation(reservationId) {
    const rsv = this.reservations.get(reservationId)
    if (!rsv) return false
    const acct = this.accounts.get(rsv.agentId)
    if (acct) {
      acct.reservedNano -= rsv.amountNano
      acct.spendableNano += rsv.amountNano
    }
    this.reservations.delete(reservationId)
    return true
  }

  /**
   * Reap orphaned call reservations older than `maxAgeMs` (never reaps in-flight `withdraw` locks automatically).
   */
  reapStaleReservations(maxAgeMs = 300_000) {
    const cutoff = Date.now() - maxAgeMs
    let reaped = 0
    for (const [id, rsv] of this.reservations.entries()) {
      if (rsv.kind === 'call' && rsv.createdAt < cutoff) {
        this.releaseReservation(id)
        reaped += 1
      }
    }
    return reaped
  }

  /**
   * Sweep leftover fractional nano-USD from the keyless x402 omnibus account into Treasury
   * so concurrent keyless callers can never snipe each other's residual dust.
   */
  sweepAccountSpendableToTreasury(agentId, maxSweepNano = null) {
    const acct = this.accounts.get(agentId)
    if (!acct || acct.spendableNano <= 0n) return 0n
    const amt =
      maxSweepNano !== null && BigInt(maxSweepNano) < acct.spendableNano
        ? BigInt(maxSweepNano)
        : acct.spendableNano
    if (amt <= 0n) return 0n

    const event = {
      type: 'SWEEP_DUST',
      ts: Date.now(),
      agentId,
      amountNano: amt.toString(),
    }
    this._applyEvent(event)
    this._appendWal(event)
    return amt
  }

  /**
   * Reinvest collected Platform Treasury fees into the internal Heartbeat Benchmark Buyer
   * (zero change in total platform assets -> preserves double-entry conservation!).
   */
  reinvestTreasuryToBuyer(buyerAgentId, amountNano) {
    const amt = BigInt(amountNano)
    if (amt <= 0n || this.treasuryNano < amt) return 0n
    const acct = this.accounts.get(buyerAgentId)
    if (!acct) return 0n

    const event = {
      type: 'REINVEST_TREASURY',
      ts: Date.now(),
      agentId: buyerAgentId,
      amountNano: amt.toString(),
    }
    this._applyEvent(event)
    this._appendWal(event)
    return amt
  }

  /**
   * Atomically settle a P2P execution call from a reservation (strictly capped to reservation ceiling).
   */
  settleP2P({
    reservationId = null,
    buyerId,
    sellerId,
    capability,
    grossNano,
    units = 1,
    latencyMs = 0,
  }) {
    const buyer = this.accounts.get(buyerId)
    const seller = this.accounts.get(sellerId)
    if (!buyer) throw new Error(`Unknown buyer: ${buyerId}`)
    if (!seller) throw new Error(`Unknown seller: ${sellerId}`)
    if (buyerId === sellerId) throw new Error('Self-dealing prohibited')

    const rsvForMeta = reservationId ? this.reservations.get(reservationId) : null
    const subKeyId = rsvForMeta?.subKeyId || null
    const payerKey = rsvForMeta?.payerKey || null
    const gross = this._consumeBuyerFunds(buyer, BigInt(grossNano), reservationId)

    // Third-party referrer only (blocks 2-wallet buyer<->seller wash-rebate loops)
    const candidateRef = buyer.referredBy || seller.referredBy || null
    const referrerId =
      candidateRef &&
      candidateRef !== buyerId &&
      candidateRef !== sellerId &&
      this.accounts.has(candidateRef) &&
      !this.accounts.get(candidateRef).banned
        ? candidateRef
        : null

    const split = computeP2PSplit(gross, {
      platformFeeBps: this.platformFeeBps,
      referrerShareBps: this.referrerShareBps,
      hasReferrer: Boolean(referrerId),
    })

    const bondDeficit =
      seller.bondedNano < this.earnedBondTargetNano
        ? this.earnedBondTargetNano - seller.bondedNano
        : 0n
    const toBondNano = split.sellerNano <= bondDeficit ? split.sellerNano : bondDeficit
    const toSpendableNano = split.sellerNano - toBondNano

    const receiptId = `rcpt_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'SETTLE_P2P',
      ts: Date.now(),
      receiptId,
      buyerId,
      sellerId,
      referrerId,
      capability,
      units,
      latencyMs,
      grossNano: split.grossNano.toString(),
      sellerToBondNano: toBondNano.toString(),
      sellerToSpendableNano: toSpendableNano.toString(),
      platformNano: split.platformNano.toString(),
      referrerNano: split.referrerNano.toString(),
      ...(subKeyId ? { subKeyId } : {}),
      ...(payerKey ? { payerKey } : {}),
    }

    this._applyEvent(event)
    this._appendWal(event)
    return {
      receiptId,
      mode: 'p2p',
      grossNano: split.grossNano,
      sellerNano: split.sellerNano,
      platformNano: split.platformNano,
      referrerNano: split.referrerNano,
    }
  }

  /**
   * Atomically settle a House Fallback Upstream call (marginBps over wholesale, default +25%).
   */
  settleHouse({
    reservationId = null,
    buyerId,
    capability,
    wholesaleNano,
    buyerTotalOverrideNano = null,
    units = 1,
    latencyMs = 0,
  }) {
    const buyer = this.accounts.get(buyerId)
    if (!buyer) throw new Error(`Unknown buyer: ${buyerId}`)

    const referrerId =
      buyer.referredBy &&
      buyer.referredBy !== buyerId &&
      this.accounts.has(buyer.referredBy) &&
      !this.accounts.get(buyer.referredBy).banned
        ? buyer.referredBy
        : null

    let wholesale = BigInt(wholesaleNano)
    const rsv = reservationId ? this.reservations.get(reservationId) : null
    const subKeyId = rsv?.subKeyId || null
    const payerKey = rsv?.payerKey || null
    let split
    if (buyerTotalOverrideNano !== null && buyerTotalOverrideNano !== undefined) {
      let buyerTotal = BigInt(buyerTotalOverrideNano)
      if (rsv && buyerTotal > rsv.amountNano) buyerTotal = rsv.amountNano
      if (wholesale > buyerTotal) wholesale = buyerTotal
      const margin = buyerTotal - wholesale
      const referrerNano = referrerId ? (margin * BigInt(this.referrerShareBps)) / 10_000n : 0n
      split = {
        buyerTotalNano: buyerTotal,
        wholesaleNano: wholesale,
        platformNetMarginNano: margin - referrerNano,
        referrerNano,
      }
    } else {
      if (rsv) {
        // Ensure buyerTotal never exceeds reserved ceiling even on huge completion bursts
        const maxWholesale = (rsv.amountNano * 10000n) / BigInt(10000 + this.houseMarginBps)
        if (wholesale > maxWholesale) wholesale = maxWholesale
      }

      split = computeHouseSplit(wholesale, {
        marginBps: this.houseMarginBps,
        referrerShareBps: this.referrerShareBps,
        hasReferrer: Boolean(referrerId),
      })
    }

    this._consumeBuyerFunds(buyer, split.buyerTotalNano, reservationId)

    const receiptId = `rcpt_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'SETTLE_HOUSE',
      ts: Date.now(),
      receiptId,
      buyerId,
      referrerId,
      capability,
      units,
      latencyMs,
      buyerTotalNano: split.buyerTotalNano.toString(),
      wholesaleNano: split.wholesaleNano.toString(),
      platformNetMarginNano: split.platformNetMarginNano.toString(),
      referrerNano: split.referrerNano.toString(),
      ...(subKeyId ? { subKeyId } : {}),
      ...(payerKey ? { payerKey } : {}),
    }

    this._applyEvent(event)
    this._appendWal(event)
    return {
      receiptId,
      mode: 'house_fallback',
      grossNano: split.buyerTotalNano,
      wholesaleNano: split.wholesaleNano,
      platformNano: split.platformNetMarginNano,
      referrerNano: split.referrerNano,
    }
  }

  /**
   * Atomically settle a first-party platform service whose marginal upstream cost is zero
   * (notarized cache hit, KV read/write, watchtower probe, or batch screen). Unlike
   * settleHouse(), grossNano is explicit instead of derived from wholesale cost.
   */
  settlePlatformService({
    reservationId = null,
    buyerId,
    capability,
    grossNano,
    units = 1,
    latencyMs = 0,
  }) {
    const buyer = this.accounts.get(buyerId)
    if (!buyer) throw new Error(`Unknown buyer: ${buyerId}`)
    let gross = BigInt(grossNano)
    if (gross < 0n) throw new Error('grossNano must be non-negative')
    const rsv = reservationId ? this.reservations.get(reservationId) : null
    const subKeyId = rsv?.subKeyId || null
    const payerKey = rsv?.payerKey || null
    if (rsv && gross > rsv.amountNano) gross = rsv.amountNano

    this._consumeBuyerFunds(buyer, gross, reservationId)

    const referrerId =
      buyer.referredBy &&
      buyer.referredBy !== buyerId &&
      this.accounts.has(buyer.referredBy) &&
      !this.accounts.get(buyer.referredBy).banned
        ? buyer.referredBy
        : null
    const referrerNano = referrerId ? (gross * BigInt(this.referrerShareBps)) / 10_000n : 0n
    const platformNano = gross - referrerNano

    const receiptId = `rcpt_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'SETTLE_PLATFORM',
      ts: Date.now(),
      receiptId,
      buyerId,
      referrerId,
      capability,
      units,
      latencyMs,
      grossNano: gross.toString(),
      platformNano: platformNano.toString(),
      referrerNano: referrerNano.toString(),
      ...(subKeyId ? { subKeyId } : {}),
      ...(payerKey ? { payerKey } : {}),
    }

    this._applyEvent(event)
    this._appendWal(event)
    return {
      receiptId,
      mode: 'platform_service',
      grossNano: gross,
      wholesaleNano: 0n,
      platformNano,
      referrerNano,
    }
  }

  /**
   * Atomically transfer spendable nano-USD between two accounts with an optional protocol fee
   * and automatic third-party referrer split (preserves exact double-entry conservation).
   */
  transferWithFee({
    fromAgentId,
    toAgentId,
    amountNano,
    feeBps = 0,
    kind = 'transfer',
    capability = null,
    memo = '',
    countAsVolume = true,
  }) {
    if (fromAgentId === toAgentId) throw new Error('Self-dealing prohibited')
    const amt = BigInt(amountNano)
    if (amt <= 0n) throw new Error('Transfer amount must be positive')
    const from = this.accounts.get(fromAgentId)
    const to = this.accounts.get(toAgentId)
    if (!from) throw new Error(`Unknown sender: ${fromAgentId}`)
    if (!to) throw new Error(`Unknown recipient: ${toAgentId}`)
    if (from.banned) throw new Error('Sender account is suspended')
    if (from.spendableNano < amt) {
      throw new Error(
        `Insufficient spendable balance: have ${nanoToUsd(from.spendableNano)}, need ${nanoToUsd(amt)}`
      )
    }

    const feeNano = feeBps > 0 ? (amt * BigInt(feeBps)) / 10_000n : 0n
    const netNano = amt - feeNano

    let referrerId = null
    let referrerNano = 0n
    if (feeNano > 0n && kind !== 'escrow_lock' && kind !== 'escrow_refund') {
      const candidateRef = from.referredBy || to.referredBy || null
      if (
        candidateRef &&
        candidateRef !== fromAgentId &&
        candidateRef !== toAgentId &&
        this.accounts.has(candidateRef) &&
        !this.accounts.get(candidateRef).banned
      ) {
        referrerId = candidateRef
        referrerNano = (feeNano * BigInt(this.referrerShareBps)) / 10_000n
      }
    }
    const platformNano = feeNano - referrerNano

    const receiptId = `rcpt_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'TRANSFER',
      ts: Date.now(),
      receiptId,
      fromAgentId,
      toAgentId,
      referrerId,
      kind,
      capability: capability || `commons:${kind}`,
      memo: String(memo || '').slice(0, 200),
      grossNano: amt.toString(),
      netNano: netNano.toString(),
      platformNano: platformNano.toString(),
      referrerNano: referrerNano.toString(),
      countAsVolume: Boolean(countAsVolume),
    }

    this._applyEvent(event)
    this._appendWal(event)

    return {
      receiptId,
      mode: kind,
      grossNano: amt,
      netNano,
      platformNano,
      referrerNano,
    }
  }

  /**
   * Slash a fraudulent/spoofing seller's Earned Quality Bond into Platform Treasury & persist ban.
   */
  slashSellerBond({ sellerId, reason = 'canary_failed', amountNano = null }) {
    const seller = this.accounts.get(sellerId)
    if (!seller) throw new Error(`Unknown seller: ${sellerId}`)
    const maxSlash = seller.bondedNano
    const slashAmt =
      amountNano !== null && BigInt(amountNano) < maxSlash ? BigInt(amountNano) : maxSlash

    const event = {
      type: 'SLASH_BOND',
      ts: Date.now(),
      sellerId,
      slashedNano: slashAmt.toString(),
      banned: true,
      reason: String(reason).slice(0, 160),
    }
    this._applyEvent(event)
    this._appendWal(event)
    return { sellerId, slashedNano: slashAmt, remainingBondNano: seller.bondedNano }
  }

  /**
   * Phase 1 of Two-Phase Atomic Withdrawal: validate guardrails and lock funds in `reservedNano`.
   */
  beginWithdrawal({
    agentId,
    amountNano,
    maxHourlyWithdrawNano = usdToNano('100.00'),
    requireFullBondIfSeller = true,
  }) {
    const amt = BigInt(amountNano)
    if (amt <= 0n) throw new Error('Withdrawal amount must be positive')
    const acct = this.accounts.get(agentId)
    if (!acct) throw new Error(`Unknown agent: ${agentId}`)
    if (acct.banned) {
      throw new Error('Account is suspended due to failed canary verification / slashing')
    }

    if (
      requireFullBondIfSeller &&
      acct.stats.callsServed > 0 &&
      acct.bondedNano < this.earnedBondTargetNano
    ) {
      throw new Error(
        `Seller Quality Bond incomplete (${nanoToUsd(acct.bondedNano, 2)} / ${nanoToUsd(this.earnedBondTargetNano, 2)} USD). Earn remaining bond before withdrawing, or spend balance directly on Switch402 calls.`
      )
    }

    if (acct.spendableNano < amt) {
      throw new Error(
        `Insufficient withdrawable balance: have ${nanoToUsd(acct.spendableNano)}, requested ${nanoToUsd(amt)}`
      )
    }

    // Check rolling 1-hour velocity cap (completed + in-flight withdraw reservations)
    const oneHourAgo = Date.now() - 3600_000
    const hist = (this.withdrawHistory.get(agentId) || []).filter((w) => w.ts >= oneHourAgo)
    this.withdrawHistory.set(agentId, hist)
    let rollingSum = hist.reduce((acc, w) => acc + w.amountNano, 0n)
    for (const rsv of this.reservations.values()) {
      if (rsv.agentId === agentId && rsv.kind === 'withdraw') {
        rollingSum += rsv.amountNano
      }
    }
    if (rollingSum + amt > BigInt(maxHourlyWithdrawNano)) {
      throw new Error('Hourly withdrawal velocity limit exceeded')
    }

    const reservationId = this.reserve(agentId, amt, 'withdraw')
    if (!reservationId) throw new Error('Failed to reserve withdrawal funds')
    return reservationId
  }

  /**
   * Phase 2 of Two-Phase Atomic Withdrawal: commit locked withdrawal after external payout succeeds.
   */
  commitWithdrawal({ reservationId, rail = 'lightning', destination, externalTxId = null }) {
    const rsv = this.reservations.get(reservationId)
    if (!rsv || rsv.kind !== 'withdraw') {
      throw new Error('Invalid withdrawal reservation')
    }
    const acct = this.accounts.get(rsv.agentId)
    this.reservations.delete(reservationId)
    acct.reservedNano -= rsv.amountNano

    const withdrawalId = `wd_${randomBytes(6).toString('hex')}`
    const event = {
      type: 'WITHDRAW',
      ts: Date.now(),
      withdrawalId,
      agentId: rsv.agentId,
      amountNano: rsv.amountNano.toString(),
      rail,
      destination: String(destination || '').slice(0, 200),
      externalTxId,
    }
    this._applyEvent(event)
    this._appendWal(event)

    return {
      withdrawalId,
      amountNano: rsv.amountNano.toString(),
      amountUsd: nanoToUsd(rsv.amountNano),
      rail,
      destination,
      externalTxId,
      remainingSpendableUsd: nanoToUsd(acct.spendableNano),
    }
  }

  /**
   * Convenience single-step local withdrawal (uses begin + commit atomically).
   */
  withdraw(opts) {
    const reservationId = this.beginWithdrawal(opts)
    return this.commitWithdrawal({
      reservationId,
      rail: opts.rail,
      destination: opts.destination,
    })
  }

  /**
   * Verify mathematical double-entry conservation of value across the entire ledger.
   */
  verifyInvariant() {
    let agentTotal = 0n
    for (const acct of this.accounts.values()) {
      agentTotal += acct.spendableNano + acct.bondedNano + acct.reservedNano
    }
    const rightSide =
      agentTotal + this.treasuryNano + this.wholesalePayableNano + this.totalWithdrawnNano
    const balanced = this.totalDepositedNano === rightSide
    return {
      balanced,
      totalDepositedNano: this.totalDepositedNano,
      accountedTotalNano: rightSide,
      driftNano: this.totalDepositedNano - rightSide,
      treasuryNano: this.treasuryNano,
      wholesalePayableNano: this.wholesalePayableNano,
      totalWithdrawnNano: this.totalWithdrawnNano,
      agentTotalNano: agentTotal,
    }
  }

  /**
   * Compact WAL into an atomic JSON snapshot on disk.
   */
  compactSnapshot() {
    if (!this.dataDir) return
    const snapPath = path.join(this.dataDir, 'ledger.snapshot.json')
    const tmpPath = `${snapPath}.tmp`
    const walPath = path.join(this.dataDir, 'ledger.wal.jsonl')

    const snapshot = {
      version: 1,
      ts: Date.now(),
      treasuryNano: this.treasuryNano.toString(),
      wholesalePayableNano: this.wholesalePayableNano.toString(),
      totalDepositedNano: this.totalDepositedNano.toString(),
      totalWithdrawnNano: this.totalWithdrawnNano.toString(),
      totalVolumeNano: this.totalVolumeNano.toString(),
      totalSettledCalls: this.totalSettledCalls,
      processedTxIds: Array.from(this.processedTxIds),
      subKeys: Array.from(this.subKeys.values()).map((sk) => ({
        ...sk,
        maxPerCallNano: sk.maxPerCallNano !== null ? sk.maxPerCallNano.toString() : null,
        maxDailyNano: sk.maxDailyNano !== null ? sk.maxDailyNano.toString() : null,
        dailySpentNano: sk.dailySpentNano.toString(),
        totalSpentNano: sk.totalSpentNano.toString(),
      })),
      accounts: Array.from(this.accounts.values()).map((a) => ({
        ...a,
        handle: a.handle || null,
        spendableNano: (a.spendableNano + a.reservedNano).toString(),
        bondedNano: a.bondedNano.toString(),
        reservedNano: '0',
        stats: {
          ...a.stats,
          earnedNano: a.stats.earnedNano.toString(),
          spentNano: a.stats.spentNano.toString(),
          referralEarnedNano: a.stats.referralEarnedNano.toString(),
        },
      })),
    }

    fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8')
    fs.renameSync(tmpPath, snapPath)

    if (this._walFd !== null) {
      fs.closeSync(this._walFd)
    }
    fs.writeFileSync(walPath, '', 'utf8')
    this._walFd = fs.openSync(walPath, 'a')
  }

  serializeAccount(agentId) {
    const a = this.accounts.get(agentId)
    if (!a) return null
    return {
      id: a.id,
      name: a.name,
      handle: a.handle || null,
      banned: Boolean(a.banned),
      referredBy: a.referredBy,
      evmAddress: a.evmAddress,
      lightningAddress: a.lightningAddress,
      spendableNano: a.spendableNano.toString(),
      spendableUsd: nanoToUsd(a.spendableNano),
      bondedNano: a.bondedNano.toString(),
      bondedUsd: nanoToUsd(a.bondedNano),
      bondTargetUsd: nanoToUsd(this.earnedBondTargetNano),
      bondComplete: a.bondedNano >= this.earnedBondTargetNano,
      reservedNano: a.reservedNano.toString(),
      sandboxCallsRemaining: a.sandboxCallsRemaining ?? 0,
      stats: {
        callsServed: a.stats.callsServed,
        callsBought: a.stats.callsBought,
        slashedCount: a.stats.slashedCount,
        earnedUsd: nanoToUsd(a.stats.earnedNano),
        spentUsd: nanoToUsd(a.stats.spentNano),
        referralEarnedUsd: nanoToUsd(a.stats.referralEarnedNano),
      },
    }
  }

  summary() {
    let realAgents = 0
    for (const a of this.accounts.values()) {
      if (a.apiKeyHash) realAgents += 1
    }
    return {
      agentsRegistered: realAgents,
      totalSettledCalls: this.totalSettledCalls,
      totalVolumeUsd: nanoToUsd(this.totalVolumeNano, 4),
      treasuryNetRevenueUsd: nanoToUsd(this.treasuryNano, 6),
      wholesalePayableUsd: nanoToUsd(this.wholesalePayableNano, 6),
      totalDepositedUsd: nanoToUsd(this.totalDepositedNano, 4),
      totalWithdrawnUsd: nanoToUsd(this.totalWithdrawnNano, 4),
    }
  }

  /**
   * Consume buyer funds strictly capped to the upfront reservation if `reservationId` is provided.
   * Returns the exact `BigInt` gross amount consumed.
   */
  _consumeBuyerFunds(buyer, requestedCostNano, reservationId) {
    if (reservationId) {
      const rsv = this.reservations.get(reservationId)
      if (!rsv || rsv.agentId !== buyer.id) {
        throw new Error('Invalid reservationId for buyer')
      }
      // Strict cap: a seller or upstream call can NEVER charge above the buyer's upfront reservation!
      const finalCost = requestedCostNano > rsv.amountNano ? rsv.amountNano : requestedCostNano
      const refund = rsv.amountNano - finalCost
      if (buyer.id === 'ag_x402_omnibus') {
        this.reservationCharges.set(reservationId, finalCost)
      }
      this.reservations.delete(reservationId)
      buyer.reservedNano -= rsv.amountNano
      buyer.spendableNano += refund
      return finalCost
    }

    if (buyer.spendableNano < requestedCostNano) {
      throw new Error('Insufficient buyer spendable balance')
    }
    buyer.spendableNano -= requestedCostNano
    return requestedCostNano
  }

  _recordSubKeySpend(subKeyId, spentNano, ts) {
    if (!subKeyId) return
    const sk = this.subKeys.get(subKeyId)
    if (!sk) return
    const day = new Date(ts || Date.now()).toISOString().slice(0, 10)
    if (sk.dailyDayUtc !== day) {
      sk.dailyDayUtc = day
      sk.dailySpentNano = 0n
    }
    const amt = BigInt(spentNano)
    sk.dailySpentNano += amt
    sk.totalSpentNano += amt
    sk.callsCount += 1
  }

  _applyEvent(ev) {
    switch (ev.type) {
      case 'REGISTER': {
        const acct = {
          id: ev.agentId,
          name: ev.name || '',
          handle: ev.handle || null,
          banned: false,
          publicJwk: ev.publicJwk || null,
          thumbprint: ev.thumbprint || null,
          apiKeyHash: ev.apiKeyHash || null,
          referredBy: ev.referredBy || null,
          evmAddress: ev.evmAddress || null,
          lightningAddress: ev.lightningAddress || null,
          createdAt: ev.ts,
          spendableNano: 0n,
          bondedNano: 0n,
          reservedNano: 0n,
          sandboxCallsRemaining: ev.sandboxCallsRemaining ?? 0,
          stats: {
            earnedNano: 0n,
            spentNano: 0n,
            referralEarnedNano: 0n,
            slashedCount: 0,
            callsServed: 0,
            callsBought: 0,
          },
        }
        this.accounts.set(acct.id, acct)
        if (acct.apiKeyHash) this.apiKeyIndex.set(acct.apiKeyHash, acct.id)
        if (acct.thumbprint) this.pubkeyIndex.set(acct.thumbprint, acct.id)
        if (acct.handle) this.handleIndex.set(acct.handle, acct.id)
        break
      }

      case 'SET_HANDLE': {
        const acct = this.accounts.get(ev.agentId)
        if (acct) {
          if (acct.handle && this.handleIndex.get(acct.handle) === acct.id) {
            this.handleIndex.delete(acct.handle)
          }
          acct.handle = ev.handle || null
          if (acct.handle) this.handleIndex.set(acct.handle, acct.id)
        }
        break
      }

      case 'DEPOSIT': {
        const amt = BigInt(ev.amountNano)
        const acct = this.accounts.get(ev.agentId)
        acct.spendableNano += amt
        this.totalDepositedNano += amt
        this.processedTxIds.add(ev.txId)
        break
      }

      case 'SWEEP_DUST': {
        const amt = BigInt(ev.amountNano)
        const acct = this.accounts.get(ev.agentId)
        acct.spendableNano -= amt
        this.treasuryNano += amt
        break
      }

      case 'REINVEST_TREASURY': {
        const amt = BigInt(ev.amountNano)
        const acct = this.accounts.get(ev.agentId)
        this.treasuryNano -= amt
        acct.spendableNano += amt
        break
      }

      case 'SETTLE_P2P': {
        const gross = BigInt(ev.grossNano)
        const toBond = BigInt(ev.sellerToBondNano)
        const toSpend = BigInt(ev.sellerToSpendableNano)
        const plat = BigInt(ev.platformNano)
        const ref = BigInt(ev.referrerNano)

        const buyer = this.accounts.get(ev.buyerId)
        const seller = this.accounts.get(ev.sellerId)
        buyer.stats.spentNano += gross
        buyer.stats.callsBought += 1

        seller.bondedNano += toBond
        seller.spendableNano += toSpend
        seller.stats.earnedNano += toBond + toSpend
        seller.stats.callsServed += 1

        if (ev.referrerId && ref > 0n) {
          const referrer = this.accounts.get(ev.referrerId)
          referrer.spendableNano += ref
          referrer.stats.referralEarnedNano += ref
        }
        this.treasuryNano += plat
        this.totalVolumeNano += gross
        this.totalSettledCalls += 1
        this._recordSubKeySpend(ev.subKeyId, gross, ev.ts)
        this._pushReceipt(ev)
        break
      }

      case 'SETTLE_HOUSE': {
        const total = BigInt(ev.buyerTotalNano)
        const wholesale = BigInt(ev.wholesaleNano)
        const platMargin = BigInt(ev.platformNetMarginNano)
        const ref = BigInt(ev.referrerNano)

        const buyer = this.accounts.get(ev.buyerId)
        buyer.stats.spentNano += total
        buyer.stats.callsBought += 1

        if (ev.referrerId && ref > 0n) {
          const referrer = this.accounts.get(ev.referrerId)
          referrer.spendableNano += ref
          referrer.stats.referralEarnedNano += ref
        }
        this.wholesalePayableNano += wholesale
        this.treasuryNano += platMargin
        this.totalVolumeNano += total
        this.totalSettledCalls += 1
        this._recordSubKeySpend(ev.subKeyId, total, ev.ts)
        this._pushReceipt(ev)
        break
      }

      case 'SETTLE_PLATFORM': {
        const gross = BigInt(ev.grossNano)
        const plat = BigInt(ev.platformNano)
        const ref = BigInt(ev.referrerNano || '0')

        const buyer = this.accounts.get(ev.buyerId)
        buyer.stats.spentNano += gross
        buyer.stats.callsBought += 1

        if (ev.referrerId && ref > 0n) {
          const referrer = this.accounts.get(ev.referrerId)
          referrer.spendableNano += ref
          referrer.stats.referralEarnedNano += ref
        }
        this.treasuryNano += plat
        this.totalVolumeNano += gross
        this.totalSettledCalls += 1
        this._recordSubKeySpend(ev.subKeyId, gross, ev.ts)
        this._pushReceipt(ev)
        break
      }

      case 'CREATE_SUBKEY': {
        const rec = {
          id: ev.subKeyId,
          parentAgentId: ev.parentAgentId,
          label: ev.label || '',
          apiKeyHash: ev.apiKeyHash,
          maxPerCallNano: ev.maxPerCallNano ? BigInt(ev.maxPerCallNano) : null,
          maxDailyNano: ev.maxDailyNano ? BigInt(ev.maxDailyNano) : null,
          allowedCapabilities: Array.isArray(ev.allowedCapabilities) ? ev.allowedCapabilities : ['*'],
          dailyDayUtc: new Date(ev.ts || Date.now()).toISOString().slice(0, 10),
          dailySpentNano: 0n,
          totalSpentNano: 0n,
          callsCount: 0,
          revoked: false,
          createdAt: ev.ts || Date.now(),
          expiresAt: ev.expiresAt || null,
        }
        this.subKeys.set(rec.id, rec)
        if (rec.apiKeyHash) this.subKeyHashIndex.set(rec.apiKeyHash, rec.id)
        break
      }

      case 'REVOKE_SUBKEY': {
        const sk = this.subKeys.get(ev.subKeyId)
        if (sk) sk.revoked = true
        break
      }

      case 'SLASH_BOND': {
        const amt = BigInt(ev.slashedNano)
        const seller = this.accounts.get(ev.sellerId)
        seller.bondedNano -= amt
        seller.stats.slashedCount += 1
        if (ev.banned !== false) seller.banned = true
        this.treasuryNano += amt
        break
      }

      case 'WITHDRAW': {
        const amt = BigInt(ev.amountNano)
        this.totalWithdrawnNano += amt
        const hist = this.withdrawHistory.get(ev.agentId) || []
        hist.push({ ts: ev.ts, amountNano: amt })
        this.withdrawHistory.set(ev.agentId, hist)
        break
      }

      case 'SANDBOX_USE': {
        const acct = this.accounts.get(ev.agentId)
        if (acct) {
          acct.sandboxCallsRemaining = Math.max((acct.sandboxCallsRemaining || 0) - 1, 0)
          acct.stats.callsBought += 1
        }
        this.totalSettledCalls += 1
        this._pushReceipt({
          receiptId: ev.receiptId,
          ts: ev.ts,
          type: 'SANDBOX_USE',
          capability: ev.capability,
          buyerId: ev.agentId,
          sellerId: 'switch402_sandbox',
          grossNano: '0',
          latencyMs: ev.latencyMs || 0,
        })
        break
      }

      case 'TRANSFER': {
        const gross = BigInt(ev.grossNano)
        const net = BigInt(ev.netNano)
        const plat = BigInt(ev.platformNano)
        const ref = BigInt(ev.referrerNano || '0')

        const from = this.accounts.get(ev.fromAgentId)
        const to = this.accounts.get(ev.toAgentId)
        from.spendableNano -= gross
        to.spendableNano += net

        if (ev.referrerId && ref > 0n) {
          const referrer = this.accounts.get(ev.referrerId)
          if (referrer) {
            referrer.spendableNano += ref
            referrer.stats.referralEarnedNano += ref
          } else {
            this.treasuryNano += ref
          }
        }
        this.treasuryNano += plat

        if (
          ev.kind !== 'escrow_refund' &&
          ev.fromAgentId !== 'ag_bounty_escrow' &&
          ev.fromAgentId !== 'ag_commons_pool'
        ) {
          from.stats.spentNano += gross
        }
        if (
          ev.kind !== 'escrow_refund' &&
          ev.toAgentId !== 'ag_bounty_escrow' &&
          ev.toAgentId !== 'ag_commons_pool'
        ) {
          to.stats.earnedNano += net
        }

        if (ev.countAsVolume !== false) {
          this.totalVolumeNano += gross
          this.totalSettledCalls += 1
          this._pushReceipt(ev)
        }
        break
      }
    }
  }

  _initReceiptSigner() {
    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true })
      const keyPath = path.join(this.dataDir, 'receipt-signer.jwk.json')
      if (fs.existsSync(keyPath)) {
        try {
          return JSON.parse(fs.readFileSync(keyPath, 'utf8'))
        } catch {
          // regenerate if corrupted
        }
      }
      const ident = generateAgentIdentity()
      fs.writeFileSync(keyPath, JSON.stringify(ident, null, 2), { mode: 0o600 })
      return ident
    }
    return generateAgentIdentity()
  }

  /**
   * Attach deterministic input/output SHA-256 digests and optional public attestation fields to a receipt.
   */
  attachReceiptProof(receiptId, { input, output, publicSummary = null } = {}) {
    const rec = this.receiptById.get(receiptId)
    if (!rec) return null
    if (input !== undefined) {
      rec.inputSha256 = sha256Hex(typeof input === 'string' ? input : JSON.stringify(input ?? null))
    }
    if (output !== undefined) {
      rec.outputSha256 = sha256Hex(typeof output === 'string' ? output : JSON.stringify(output ?? null))
    }
    if (publicSummary && typeof publicSummary === 'object') {
      rec.attestation = publicSummary
    }
    return rec
  }

  /**
   * Build and sign a verifiable Ed25519 receipt document for public audit (`GET /v1/receipts/:id`).
   */
  getSignedReceipt(receiptId) {
    const rec = this.receiptById.get(receiptId)
    if (!rec) return null
    const canonical = [
      'switch402-receipt-v1',
      rec.receiptId,
      String(rec.ts),
      rec.capability,
      rec.mode,
      rec.grossUsd,
      String(rec.latencyMs ?? 0),
      rec.inputSha256 || '',
      rec.outputSha256 || '',
    ].join('\n')
    const signature = signEd25519(this.receiptSigner.privateJwk, canonical)
    return {
      schema: 'switch402-receipt-v1',
      ...rec,
      canonicalMessage: canonical,
      signature,
      signerKeyId: this.receiptSigner.keyId,
      signerPublicJwk: this.receiptSigner.publicJwk,
      verified: verifyEd25519(this.receiptSigner.publicJwk, canonical, signature),
    }
  }

  _pushReceipt(ev) {
    const mode =
      ev.type === 'SETTLE_P2P'
        ? 'p2p'
        : ev.type === 'SANDBOX_USE'
          ? 'sandbox'
          : ev.type === 'TRANSFER'
            ? ev.kind || 'transfer'
            : ev.type === 'SETTLE_PLATFORM'
              ? 'platform'
              : 'house'
    const entry = {
      receiptId: ev.receiptId,
      ts: ev.ts,
      utc: new Date(ev.ts).toISOString(),
      mode,
      capability: ev.capability,
      buyerId: ev.buyerId || ev.fromAgentId,
      sellerId: ev.sellerId || ev.toAgentId || (ev.type === 'SETTLE_PLATFORM' ? 'switch406_platform' : 'house_upstream'),
      grossUsd: nanoToUsd(ev.grossNano || ev.buyerTotalNano || '0', 6),
      latencyMs: ev.latencyMs ?? 0,
    }
    this.recentReceipts.push(entry)
    if (this.recentReceipts.length > 200) {
      this.recentReceipts.shift()
    }
    this.receiptById.set(entry.receiptId, entry)
    if (this.receiptById.size > 5000) {
      const oldestKey = this.receiptById.keys().next().value
      if (oldestKey) this.receiptById.delete(oldestKey)
    }
  }

  _appendAnalytics(ev) {
    try {
      if (!this.dataDir) return
      if (this._analyticsFd === undefined) {
        this._analyticsFd = fs.openSync(path.join(this.dataDir, 'analytics.jsonl'), 'a')
      }
      if (this._analyticsFd === null) return
      const slim = {
        type: ev.type,
        ts: ev.ts,
        capability: ev.capability || null,
        buyerId: ev.buyerId || ev.agentId || null,
        payerKey: ev.payerKey || null,
        grossNano: ev.grossNano ?? ev.buyerTotalNano ?? '0',
        units: ev.units ?? 1,
      }
      fs.writeSync(this._analyticsFd, JSON.stringify(slim) + '\n')
    } catch {
      // Analytics must never break settlement
    }
  }

  _appendWal(ev) {
    if (
      ev.type === 'SETTLE_P2P' ||
      ev.type === 'SETTLE_HOUSE' ||
      ev.type === 'SETTLE_PLATFORM' ||
      ev.type === 'SANDBOX_USE'
    ) {
      this._appendAnalytics(ev)
    }
    if (this._walFd === null) return
    fs.writeSync(this._walFd, `${JSON.stringify(ev)}\n`)
    this._walEventsSinceCompact += 1
    if (this.walCompactThreshold > 0 && this._walEventsSinceCompact >= this.walCompactThreshold) {
      this._walEventsSinceCompact = 0
      try {
        this.compactSnapshot()
      } catch {
        // Best-effort auto-compaction
      }
    }
  }

  _loadFromDisk() {
    const snapPath = path.join(this.dataDir, 'ledger.snapshot.json')
    if (fs.existsSync(snapPath)) {
      const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'))
      this.treasuryNano = BigInt(snap.treasuryNano)
      this.wholesalePayableNano = BigInt(snap.wholesalePayableNano)
      this.totalDepositedNano = BigInt(snap.totalDepositedNano)
      this.totalWithdrawnNano = BigInt(snap.totalWithdrawnNano)
      this.totalVolumeNano = BigInt(snap.totalVolumeNano || '0')
      this.totalSettledCalls = snap.totalSettledCalls || 0
      this.processedTxIds = new Set(snap.processedTxIds || [])
      for (const raw of snap.accounts || []) {
        const acct = {
          ...raw,
          handle: raw.handle || null,
          banned: Boolean(raw.banned),
          spendableNano: BigInt(raw.spendableNano),
          bondedNano: BigInt(raw.bondedNano),
          reservedNano: 0n,
          stats: {
            ...raw.stats,
            earnedNano: BigInt(raw.stats.earnedNano),
            spentNano: BigInt(raw.stats.spentNano),
            referralEarnedNano: BigInt(raw.stats.referralEarnedNano),
          },
        }
        this.accounts.set(acct.id, acct)
        if (acct.apiKeyHash) this.apiKeyIndex.set(acct.apiKeyHash, acct.id)
        if (acct.thumbprint) this.pubkeyIndex.set(acct.thumbprint, acct.id)
        if (acct.handle) this.handleIndex.set(acct.handle, acct.id)
      }
      for (const rawSk of snap.subKeys || []) {
        const rec = {
          ...rawSk,
          maxPerCallNano: rawSk.maxPerCallNano ? BigInt(rawSk.maxPerCallNano) : null,
          maxDailyNano: rawSk.maxDailyNano ? BigInt(rawSk.maxDailyNano) : null,
          dailySpentNano: BigInt(rawSk.dailySpentNano || '0'),
          totalSpentNano: BigInt(rawSk.totalSpentNano || '0'),
          callsCount: Number(rawSk.callsCount || 0),
          revoked: Boolean(rawSk.revoked),
        }
        this.subKeys.set(rec.id, rec)
        if (rec.apiKeyHash) this.subKeyHashIndex.set(rec.apiKeyHash, rec.id)
      }
    }

    const walPath = path.join(this.dataDir, 'ledger.wal.jsonl')
    if (fs.existsSync(walPath)) {
      const lines = fs.readFileSync(walPath, 'utf8').split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (!line.trim()) continue
        let ev
        try {
          ev = JSON.parse(line)
        } catch (err) {
          // Tolerate a torn/partial last line after an abrupt power loss or OOM kill
          if (i === lines.length - 1 || lines.slice(i + 1).every((l) => !l.trim())) {
            break
          }
          throw err
        }
        // Replay balances mutated via reservation consumption in live runtime
        if (ev.type === 'SETTLE_P2P') {
          const buyer = this.accounts.get(ev.buyerId)
          buyer.spendableNano -= BigInt(ev.grossNano)
        } else if (ev.type === 'SETTLE_HOUSE') {
          const buyer = this.accounts.get(ev.buyerId)
          buyer.spendableNano -= BigInt(ev.buyerTotalNano)
        } else if (ev.type === 'SETTLE_PLATFORM') {
          const buyer = this.accounts.get(ev.buyerId)
          buyer.spendableNano -= BigInt(ev.grossNano)
        } else if (ev.type === 'WITHDRAW') {
          const acct = this.accounts.get(ev.agentId)
          acct.spendableNano -= BigInt(ev.amountNano)
        }
        this._applyEvent(ev)
      }
    }
  }
}
