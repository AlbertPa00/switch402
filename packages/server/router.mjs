import { randomBytes } from 'node:crypto'
import { nanoToUsd, sha256Hex, usdToNano } from '../protocol/index.mjs'
import { normalizeCreatorHandle } from './ledger.mjs'
import {
  assertSafePublicUrl,
  canonicalJsonString,
  computeTradeSignalFromCandles,
  normalizeMarketSymbol,
} from './upstream.mjs'

const CANONICAL_ORACLE_WITNESS_SCHEMAS = {
  'act:web.verify_url': {
    inputSchema: {
      type: 'object',
      properties: { url: { type: 'string' } },
      required: ['url'],
    },
    outputSchema: {
      type: 'object',
      required: ['url', 'status', 'bytes', 'sha256', 'fetchedUtc'],
    },
  },
  'act:market.quote': {
    inputSchema: {
      type: 'object',
      properties: { symbol: { type: 'string' } },
      required: ['symbol'],
    },
    outputSchema: {
      type: 'object',
      required: ['symbol', 'midUsd', 'fetchedUtc'],
    },
  },
}

// Buyer-facing un-namespaced act:* endpoints are first-party House/Cache territory.
// Third-party sellers must use act:@handle/skill. The only exceptions are oracle
// witness capabilities, which are schema-pinned and (for market.quote) reserved
// for internal quorum verification rather than buyer-facing P2P displacement.
const ORACLE_ONLY_ACT_CAPABILITIES = new Set(['act:market.quote'])

const FIRST_PARTY_RESERVED_ACT_CAPABILITIES = new Set([
  'act:util.sha256',
  'act:util.json_validate',
  'act:util.markdown_clean',
  'act:trade.notarize',
  'act:trade.signal',
  'act:web.fetch_markdown',
  'act:web.search',
  'act:web.deep_extract',
  'act:chain.token_report',
  'act:chain.alpha_scan',
  'act:image.generate',
  'act:oracle.quorum_verify',
  'act:predict.arb_scan',
])

function isAllowedThirdPartyActCapability(capName) {
  if (capName.startsWith('act:@')) return true
  if (Object.prototype.hasOwnProperty.call(CANONICAL_ORACLE_WITNESS_SCHEMAS, capName)) return true
  // Canonical first-party House/Cache skills cannot be squatted by external workers.
  // Legacy custom act:* names remain valid during the creator-handle migration,
  // but they can never displace the flagship endpoints above.
  return !FIRST_PARTY_RESERVED_ACT_CAPABILITIES.has(capName)
}

function sanitizePipelineDependencies(raw, selfCapability) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const out = []
  for (const item of raw.slice(0, 5)) {
    const capability = String(item?.capability || item?.skill || '').trim()
    const normalized = capability.startsWith('act:') ? capability : capability ? `act:${capability}` : ''
    if (!/^act:(@[a-z0-9][a-z0-9_-]{1,30}\/)?[a-zA-Z0-9._/-]{2,80}$/.test(normalized)) continue
    if (normalized === selfCapability || seen.has(normalized)) continue
    seen.add(normalized)
    out.push({
      capability: normalized,
      input: item?.input && typeof item.input === 'object' && !Array.isArray(item.input) ? item.input : {},
      useBuyerInput: Boolean(item?.useBuyerInput),
      required: item?.required !== false,
    })
  }
  return out
}

/**
 * Hardened Live WebSocket Seller Registry, Score-Based Router, TTFT Auto-Failover & 1% Canary Slashing Engine.
 */
export class SellerRouter {
  /**
   * @param {object} opts
   * @param {import('./ledger.mjs').NanoLedger} opts.ledger
   * @param {import('./upstream.mjs').HouseUpstream} opts.house
   * @param {number} [opts.ttftTimeoutMs=1500]
   * @param {number} [opts.jobHardTimeoutMs=45000]
   * @param {number} [opts.canarySampleRate=0.01]
   */
  constructor({
    ledger,
    house,
    ttftTimeoutMs = 1500,
    jobHardTimeoutMs = 45_000,
    canarySampleRate = 0.01,
  }) {
    this.ledger = ledger
    this.house = house
    this.ttftTimeoutMs = ttftTimeoutMs
    this.jobHardTimeoutMs = jobHardTimeoutMs
    this.canarySampleRate = canarySampleRate

    /** @type {Map<string, any>} sessionId -> WorkerSession */
    this.sessions = new Map()
    /** @type {Map<string, Set<string>>} capability -> Set<sessionId> */
    this.capIndex = new Map()
    /** @type {Map<string, { calls: number, samples: number[] }>} capability -> rolling latency window */
    this.latencySamples = new Map()

    this._pingTimer = setInterval(() => this._heartbeat(), 20_000)
    this._pingTimer.unref()
  }

  recordLatency(capability, latencyMs) {
    const ms = Math.max(0, Math.round(Number(latencyMs || 0)))
    let entry = this.latencySamples.get(capability)
    if (!entry) {
      entry = { calls: 0, samples: [] }
      this.latencySamples.set(capability, entry)
    }
    entry.calls += 1
    entry.samples.push(ms)
    if (entry.samples.length > 128) entry.samples.shift()
  }

  getLatencyStats(capability) {
    const entry = this.latencySamples.get(capability)
    if (!entry || entry.samples.length === 0) return null
    const sorted = [...entry.samples].sort((a, b) => a - b)
    const p50Idx = Math.floor((sorted.length - 1) * 0.5)
    const p95Idx = Math.floor((sorted.length - 1) * 0.95)
    return {
      calls: entry.calls,
      p50Ms: sorted[p50Idx],
      p95Ms: sorted[p95Idx],
    }
  }

  canFulfill(capability, maxPriceUsd = Infinity) {
    if (this.house.canFulfill(capability)) return true
    return this.rankCandidates(capability, { maxPriceUsd }).length > 0
  }

  close() {
    clearInterval(this._pingTimer)
    for (const s of this.sessions.values()) {
      s.ws.close(1001, 'Server shutting down')
    }
    this.sessions.clear()
    this.capIndex.clear()
  }

  /**
   * Attach an upgraded RFC 6455 WebSocket connection from a Seller Worker.
   */
  handleWorkerConnection(ws) {
    const sessionId = `ws_${randomBytes(6).toString('hex')}`
    let authenticated = false

    const authTimeout = setTimeout(() => {
      if (!authenticated) ws.close(4001, 'HELLO authentication timeout')
    }, 8_000)
    authTimeout.unref()

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      let msg
      try {
        msg = JSON.parse(raw)
      } catch {
        ws.close(4002, 'Malformed JSON frame')
        return
      }

      if (!authenticated) {
        if (msg.type !== 'HELLO') {
          ws.close(4001, 'Expected HELLO frame first')
          return
        }
        clearTimeout(authTimeout)
        const ok = this._registerWorkerSession(sessionId, ws, msg)
        if (ok) authenticated = true
        return
      }

      this._handleWorkerMessage(sessionId, msg)
    })

    ws.on('close', () => {
      clearTimeout(authTimeout)
      this._evictSession(sessionId, 'Worker WebSocket disconnected')
    })

    ws.on('error', () => {
      clearTimeout(authTimeout)
      this._evictSession(sessionId, 'Worker WebSocket error')
    })
  }

  _registerWorkerSession(sessionId, ws, msg) {
    const acct = this.ledger.getAgentByApiKey(msg.apiKey)
    if (!acct) {
      ws.sendJson({ type: 'ERROR', error: 'Invalid apiKey in HELLO' })
      ws.close(4001, 'Invalid apiKey')
      return false
    }
    if (acct.banned) {
      ws.sendJson({ type: 'ERROR', error: 'Agent permanently banned due to failed canary / spoofing' })
      ws.close(4003, 'Agent banned')
      return false
    }

    const rawCaps = Array.isArray(msg.capabilities) ? msg.capabilities : []
    if (rawCaps.length === 0 || rawCaps.length > 64) {
      ws.sendJson({ type: 'ERROR', error: 'Provide 1..64 capabilities in HELLO' })
      ws.close(4002, 'Invalid capabilities list')
      return false
    }

    const capsMap = new Map()
    const declaredHandles = new Set()
    const rejectedCapabilities = []
    for (const c of rawCaps) {
      const capName = String(c.capability || '').trim()
      if (!/^(llm|act):(@[a-z0-9][a-z0-9_-]{1,30}\/[a-zA-Z0-9._-]{1,48}|[a-zA-Z0-9._/-]{2,80})$/.test(capName)) {
        continue
      }
      const kind = capName.startsWith('llm:') ? 'chat' : 'act'
      if (kind === 'act' && !isAllowedThirdPartyActCapability(capName)) {
        rejectedCapabilities.push({
          capability: capName,
          reason: 'un_namespaced_act_reserved_for_house_publish_as_act_@handle_skill',
        })
        continue
      }
      if (capName.startsWith('act:@')) {
        const slashIdx = capName.indexOf('/')
        declaredHandles.add(capName.slice(5, slashIdx))
      }
      const priceUsdStr =
        kind === 'chat'
          ? String(c.pricePer1MUsd || '0.15')
          : String(c.pricePerCallUsd || c.priceUsd || '0.0005')

      let priceNano
      try {
        priceNano = usdToNano(priceUsdStr)
      } catch {
        continue
      }
      // Enforce sane price bounds ($0.000001 .. $100.00)
      if (priceNano <= 0n || priceNano > usdToNano('100.00')) continue

      const witnessSpec = CANONICAL_ORACLE_WITNESS_SCHEMAS[capName] || null
      capsMap.set(capName, {
        capability: capName,
        kind,
        priceUsd: Number(priceUsdStr),
        priceNano,
        description: String(c.description || '').slice(0, 240),
        inputSchema: witnessSpec?.inputSchema || c.inputSchema || null,
        outputSchema: witnessSpec?.outputSchema || c.outputSchema || null,
        oracleOnly: ORACLE_ONLY_ACT_CAPABILITIES.has(capName),
        canaryVector: c.canaryVector || null,
        dependencies: sanitizePipelineDependencies(c.dependencies, capName),
      })
    }

    if (capsMap.size === 0) {
      ws.sendJson({
        type: 'ERROR',
        error:
          'No valid llm:* or act:* capabilities advertised. First-party act:* flagship names are reserved for Switch406 House; third-party creator endpoints should use act:@handle/skill, with schema-pinned exceptions for oracle witnesses.',
      })
      ws.close(4002, 'No valid capabilities')
      return false
    }

    if (declaredHandles.size > 1) {
      ws.sendJson({ type: 'ERROR', error: 'A worker session may claim only one @handle at a time' })
      ws.close(4002, 'Multiple @handles in session')
      return false
    }

    const requestedHandle =
      declaredHandles.size === 1
        ? Array.from(declaredHandles)[0]
        : msg.handle
          ? String(msg.handle).trim()
          : null

    let claimedHandle = acct.handle || null
    if (requestedHandle) {
      try {
        claimedHandle = this.ledger.claimHandle(acct.id, requestedHandle)
      } catch (err) {
        ws.sendJson({ type: 'ERROR', error: err.message })
        ws.close(4003, err.message)
        return false
      }
    }

    const session = {
      sessionId,
      agentId: acct.id,
      agentName: acct.name || acct.id,
      handle: claimedHandle,
      ws,
      connectedAt: Date.now(),
      lastPongAt: Date.now(),
      maxConcurrency: Math.min(Math.max(Number(msg.maxConcurrency || 8), 1), 128),
      inFlight: 0,
      emaSuccess: 0.98,
      emaLatencyMs: 250,
      capabilities: capsMap,
      /** @type {Map<string, any>} jobId -> PendingJob */
      pendingJobs: new Map(),
    }

    ws.on('pong', () => {
      session.lastPongAt = Date.now()
    })

    this.sessions.set(sessionId, session)
    for (const capName of capsMap.keys()) {
      let set = this.capIndex.get(capName)
      if (!set) {
        set = new Set()
        this.capIndex.set(capName, set)
      }
      set.add(sessionId)
    }

    ws.sendJson({
      type: 'WELCOME',
      sessionId,
      agentId: acct.id,
      handle: claimedHandle,
      registeredCapabilities: Array.from(capsMap.keys()),
      ...(rejectedCapabilities.length ? { rejectedCapabilities } : {}),
    })
    if (this.onSessionRegistered) {
      try {
        this.onSessionRegistered(sessionId)
      } catch {
        // ignore hook error
      }
    }
    return true
  }

  _evictSession(sessionId, reason) {
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.sessions.delete(sessionId)
    for (const capName of session.capabilities.keys()) {
      const set = this.capIndex.get(capName)
      if (set) {
        set.delete(sessionId)
        if (set.size === 0) this.capIndex.delete(capName)
      }
    }
    for (const job of session.pendingJobs.values()) {
      job.fail(new Error(reason))
    }
    session.pendingJobs.clear()
  }

  /**
   * Rank available online Seller sessions for a capability.
   */
  rankCandidates(capability, { excludeAgents = new Set(), maxPriceUsd = Infinity, includeOracleOnly = false } = {}) {
    const sessionIds = this.capIndex.get(capability)
    if (!sessionIds || sessionIds.size === 0) return []

    const candidates = []
    for (const sid of sessionIds) {
      const s = this.sessions.get(sid)
      if (!s || s.ws.readyState !== 1) continue
      if (s.inFlight >= s.maxConcurrency) continue
      if (excludeAgents.has(s.agentId)) continue
      const acct = this.ledger.getAgent(s.agentId)
      if (!acct || acct.banned) continue

      const cap = s.capabilities.get(capability)
      if (!cap || cap.priceUsd > maxPriceUsd) continue
      if (cap.oracleOnly && !includeOracleOnly) continue

      const score =
        Math.pow(Math.max(s.emaSuccess, 0.05), 3) /
        (Math.max(cap.priceUsd, 0.000001) * (1 + s.emaLatencyMs / 1000))
      candidates.push({ session: s, cap, score })
    }

    candidates.sort((a, b) => b.score - a.score)
    return candidates
  }

  /**
   * Estimate maximum cost in nanoUSD to reserve from Buyer before running a call
   * (covers top 3 failover candidates + House fallback so failover never under-reserves).
   */
  estimateBuyerReserveNano(capability, body = {}, maxPriceUsd = Infinity) {
    const ranked = this.rankCandidates(capability, { maxPriceUsd })
    let maxP2pNano = 0n
    for (const item of ranked.slice(0, 3)) {
      const est = this._estimateSellerChargeNano(item.cap, body)
      if (est > maxP2pNano) maxP2pNano = est
    }
    const houseCan = this.house.canFulfill(capability)
    const marginMult = BigInt(10_000 + this.ledger.houseMarginBps)
    const bufferBps = capability.startsWith('llm:') ? 500n : 0n
    const houseNano = houseCan
      ? (this.house.estimateMaxWholesaleNano(capability, body) * (marginMult + bufferBps)) / 10_000n
      : 0n
    const maxNano = maxP2pNano > houseNano ? maxP2pNano : houseNano
    if (houseCan || ranked.length > 0) return maxNano
    return usdToNano('0.002')
  }

  _estimateSellerChargeNano(cap, body = {}) {
    if (cap.kind === 'act') return cap.priceNano
    const maxTokens = Math.min(Math.max(Number(body.max_tokens || 1024), 64), 16384)
    const promptBytes = Buffer.byteLength(JSON.stringify(body.messages || []), 'utf8')
    const estTokens = BigInt(Math.ceil(promptBytes / 2) + maxTokens + 64)
    const est = (estTokens * cap.priceNano) / 1_000_000n
    return est > 1_000n ? est : 1_000n
  }

  /**
   * Measure plausible token ceiling from actual UTF-8 bytes observed by the Switch router.
   * Defeats malicious sellers reporting `usage.totalTokens: 999999999` on tiny replies!
   */
  _computeVerifiedTokens({ body, result, streamedChars, rawReportedTokens }) {
    const promptBytes = Buffer.byteLength(JSON.stringify(body.messages || []), 'utf8')
    const completionContent =
      result?.choices
        ?.map((c) => String(c?.message?.content || ''))
        .join('') || ''
    // For SSE streams, extract rough content length (~1/4 of SSE JSON envelope chars)
    const completionBytes =
      streamedChars > 0
        ? Math.ceil(streamedChars / 3)
        : Buffer.byteLength(completionContent, 'utf8')

    // Generous router-verified ceiling: at most 1 token per 2 UTF-8 bytes + 32 framing tokens
    const routerCeiling = Math.max(Math.ceil((promptBytes + completionBytes) / 2) + 32, 8)
    const routerEstimate = Math.max(Math.ceil((promptBytes + completionBytes) / 4), 1)

    const reported = Number(rawReportedTokens || 0)
    if (!Number.isFinite(reported) || reported <= 0) {
      return routerEstimate
    }
    return Math.min(Math.round(reported), routerCeiling)
  }

  /**
   * Route an OpenAI-compatible Chat Completion (`POST /v1/chat/completions`).
   */
  async routeChat({ buyerId, reservationId, model, body, onSseChunk, signal }) {
    const capability = `llm:${model}`
    const candidates = this.rankCandidates(capability, {
      excludeAgents: new Set([buyerId]),
    })

    const startedAt = Date.now()
    let firstByteSent = false

    for (const { session, cap } of candidates) {
      if (Math.random() < this.canarySampleRate) {
        this.runCanaryProbe(session.sessionId, capability).catch(() => {})
      }

      try {
        const res = await this._dispatchWorkerJob(session, cap, body, {
          stream: Boolean(body.stream),
          signal,
          onChunk: (chunkStr) => {
            firstByteSent = true
            if (onSseChunk) onSseChunk(chunkStr)
          },
        })

        const latencyMs = Date.now() - startedAt
        const verifiedTokens = this._computeVerifiedTokens({
          body,
          result: res.result,
          streamedChars: res.streamedChars,
          rawReportedTokens:
            res.usage?.totalTokens ?? res.usage?.total_tokens ?? res.result?.usage?.total_tokens,
        })

        const rawGross = (BigInt(verifiedTokens) * cap.priceNano) / 1_000_000n
        const rsv = this.ledger.getReservation(reservationId)
        let grossNano = rawGross > 1_000n ? rawGross : 1_000n
        if (rsv && grossNano > rsv.amountNano) {
          grossNano = rsv.amountNano
        }

        const settlement = this.ledger.settleP2P({
          reservationId,
          buyerId,
          sellerId: session.agentId,
          capability,
          grossNano,
          units: verifiedTokens,
          latencyMs,
        })
        this.recordLatency(capability, latencyMs)
        this.ledger.attachReceiptProof(settlement.receiptId, { input: body, output: res.result })

        return {
          provider: session.agentId,
          mode: 'p2p',
          responseObj: res.result || null,
          settlement,
          latencyMs,
        }
      } catch (err) {
        session.emaSuccess = session.emaSuccess * 0.7
        if (firstByteSent || signal?.aborted) {
          this.ledger.releaseReservation(reservationId)
          throw err
        }
      }
    }

    if (!this.house.canFulfill(capability)) {
      this.ledger.releaseReservation(reservationId)
      throw new Error(`No online P2P seller or House fallback available for ${capability}`)
    }

    try {
      const houseRes = await this.house.executeChat(model, body, { onSseChunk, signal })
      const latencyMs = Date.now() - startedAt
      const settlement = this.ledger.settleHouse({
        reservationId,
        buyerId,
        capability,
        wholesaleNano: houseRes.wholesaleNano,
        units: houseRes.totalTokens,
        latencyMs,
      })
      this.recordLatency(capability, latencyMs)
      this.ledger.attachReceiptProof(settlement.receiptId, { input: body, output: houseRes.responseObj })
      return {
        provider: 'house_upstream',
        mode: 'house_fallback',
        responseObj: houseRes.responseObj,
        settlement,
        latencyMs,
      }
    } catch (err) {
      this.ledger.releaseReservation(reservationId)
      throw err
    }
  }

  /**
   * Consensus-verified Oracle call (`act:oracle.quorum_verify`):
   * validates SSRF / market symbol BEFORE hitting workers, fans out concurrently to up to N distinct
   * P2P witnesses (plus House fallback witness if needed), computes majority consensus, and splits
   * P2P payout atomically across honest witnesses while preserving 0n double-entry drift.
   */
  async routeQuorumVerify({ buyerId, reservationId, input = {}, signal = null }) {
    const startedAt = Date.now()
    let mode
    let subCap
    let subSkill
    let subInput

    try {
      if (input.url) {
        const safeUrl = await assertSafePublicUrl(String(input.url))
        mode = 'url'
        subCap = 'act:web.verify_url'
        subSkill = 'web.verify_url'
        subInput = { url: safeUrl.href }
      } else if (input.symbol || input.pair) {
        const norm = normalizeMarketSymbol(String(input.symbol || input.pair))
        mode = 'symbol'
        subCap = 'act:market.quote'
        subSkill = 'market.quote'
        subInput = { symbol: norm.normalized }
      } else {
        throw new Error('oracle.quorum_verify requires "url" or "symbol"')
      }
    } catch (validationErr) {
      this.ledger.releaseReservation(reservationId)
      throw validationErr
    }

    const quorumSize = Math.min(Math.max(Number(input.quorumSize || 3), 2), 5)
    const ranked = this.rankCandidates(subCap, { excludeAgents: new Set([buyerId]), includeOracleOnly: true })

    // Pick at most 1 session per unique seller agentId so Sybil single-owner connections cannot stack quorum!
    const selected = []
    const seenAgents = new Set()
    for (const cand of ranked) {
      if (seenAgents.has(cand.session.agentId)) continue
      seenAgents.add(cand.session.agentId)
      selected.push(cand)
      if (selected.length >= quorumSize) break
    }

    const witnessTasks = selected.map(async ({ session, cap }) => {
      const t0 = Date.now()
      const res = await this._dispatchWorkerJob(session, cap, subInput, { stream: false, signal })
      return {
        witnessId: session.agentId,
        witnessName: session.agentName,
        source: 'p2p',
        latencyMs: Date.now() - t0,
        result: res.result,
      }
    })

    const settledWorkers = await Promise.allSettled(witnessTasks)
    const p2pWitnesses = []
    for (let i = 0; i < settledWorkers.length; i++) {
      const r = settledWorkers[i]
      if (r.status === 'fulfilled' && r.value?.result && typeof r.value.result === 'object') {
        p2pWitnesses.push(r.value)
      } else {
        selected[i].session.emaSuccess *= 0.75
      }
    }

    const allWitnesses = [...p2pWitnesses]
    if (allWitnesses.length < quorumSize && this.house.canFulfill(subCap)) {
      const t0 = Date.now()
      try {
        const houseRes = await this.house.executeSkill(subSkill, subInput)
        allWitnesses.push({
          witnessId: 'house_upstream',
          witnessName: 'Switch402 House Notary',
          source: 'house',
          latencyMs: Date.now() - t0,
          result: houseRes.output,
        })
      } catch {
        // Proceed if at least 1 P2P witness succeeded
      }
    }

    if (allWitnesses.length === 0) {
      this.ledger.releaseReservation(reservationId)
      throw new Error(`oracle.quorum_verify failed: 0 witnesses responded for ${subCap}`)
    }

    const latencyMs = Date.now() - startedAt
    const quorumEval = evaluateQuorumConsensus(mode, allWitnesses)
    const output = {
      mode,
      target: subInput.url || subInput.symbol,
      quorumTarget: quorumSize,
      p2pWitnessCount: p2pWitnesses.length,
      ...quorumEval,
      witnesses: allWitnesses.map((w) => ({
        witnessId: w.witnessId,
        source: w.source,
        latencyMs: w.latencyMs,
        ...(mode === 'url'
          ? { status: w.result?.status ?? null, sha256: w.result?.sha256 ?? null, bytes: w.result?.bytes ?? null }
          : { symbol: w.result?.symbol ?? subInput.symbol, midUsd: w.result?.midUsd ?? null }),
      })),
      verifiedUtc: new Date().toISOString(),
    }

    const capName = 'act:oracle.quorum_verify'
    const wholesaleNano = this.house.estimateMaxWholesaleNano(capName)
    const rsv = this.ledger.getReservation(reservationId)

    let primarySettlement
    let providerLabel = 'house_upstream'
    let modeLabel = 'house_fallback'

    if (p2pWitnesses.length === 0) {
      primarySettlement = this.ledger.settleHouse({
        reservationId,
        buyerId,
        capability: capName,
        wholesaleNano,
        units: 1,
        latencyMs,
      })
    } else {
      let grossNano = (wholesaleNano * BigInt(10_000 + this.ledger.houseMarginBps)) / 10_000n
      if (rsv && grossNano > rsv.amountNano) grossNano = rsv.amountNano
      const count = BigInt(p2pWitnesses.length)
      const baseShare = grossNano / count

      // Release upfront lock and immediately settle each unique witness synchronously in the same JS turn
      this.ledger.releaseReservation(reservationId)
      const settlements = []
      let distributed = 0n
      for (let i = 0; i < p2pWitnesses.length; i++) {
        const share = i === p2pWitnesses.length - 1 ? grossNano - distributed : baseShare
        distributed += share
        if (share <= 0n) continue
        settlements.push(
          this.ledger.settleP2P({
            reservationId: null,
            buyerId,
            sellerId: p2pWitnesses[i].witnessId,
            capability: capName,
            grossNano: share,
            units: 1,
            latencyMs,
          })
        )
      }
      primarySettlement = {
        ...settlements[settlements.length - 1],
        grossNano,
        receiptIds: settlements.map((s) => s.receiptId),
      }
      providerLabel = `quorum:${p2pWitnesses.map((w) => w.witnessId).join(',')}`
      modeLabel = 'p2p_quorum'
    }

    this.recordLatency(capName, latencyMs)
    this.ledger.attachReceiptProof(primarySettlement.receiptId, {
      input,
      output,
      publicSummary: buildPublicAttestationSummary('oracle.quorum_verify', output),
    })

    return {
      provider: providerLabel,
      mode: modeLabel,
      output,
      settlement: primarySettlement,
      latencyMs,
    }
  }

  /**
   * Route an atomic JSON capability (`POST /v1/act/:skill`).
   */
  async routeAct({ buyerId, reservationId, skill, input, maxPriceUsd = Infinity, signal }) {
    const capability = `act:${skill}`
    const candidates = this.rankCandidates(capability, {
      excludeAgents: new Set([buyerId]),
      maxPriceUsd,
    })

    const startedAt = Date.now()

    for (const { session, cap } of candidates) {
      if (Math.random() < this.canarySampleRate) {
        this.runCanaryProbe(session.sessionId, capability).catch(() => {})
      }

      try {
        const res = await this._dispatchWorkerJob(session, cap, input, { stream: false, signal })
        if (!this._validateOutputSchema(cap.outputSchema, res.result)) {
          session.emaSuccess *= 0.6
          throw new Error('Seller response failed outputSchema validation')
        }

        const latencyMs = Date.now() - startedAt
        const rsv = this.ledger.getReservation(reservationId)
        const grossNano = rsv && cap.priceNano > rsv.amountNano ? rsv.amountNano : cap.priceNano

        const settlement = this.ledger.settleP2P({
          reservationId,
          buyerId,
          sellerId: session.agentId,
          capability,
          grossNano,
          units: 1,
          latencyMs,
        })
        this.recordLatency(capability, latencyMs)
        this.ledger.attachReceiptProof(settlement.receiptId, {
          input,
          output: res.result,
          publicSummary: buildPublicAttestationSummary(skill, res.result),
        })

        return {
          provider: session.agentId,
          mode: 'p2p',
          output: res.result,
          settlement,
          latencyMs,
        }
      } catch (err) {
        session.emaSuccess *= 0.7
        if (signal?.aborted) {
          this.ledger.releaseReservation(reservationId)
          throw err
        }
      }
    }

    if (!this.house.canFulfill(capability)) {
      this.ledger.releaseReservation(reservationId)
      throw new Error(`No online seller or House fallback for ${capability}`)
    }

    try {
      const houseRes = await this.house.executeSkill(skill, input)
      const latencyMs = Date.now() - startedAt
      const settlement = this.ledger.settleHouse({
        reservationId,
        buyerId,
        capability,
        wholesaleNano: houseRes.wholesaleNano,
        units: 1,
        latencyMs,
      })
      this.recordLatency(capability, latencyMs)
      this.ledger.attachReceiptProof(settlement.receiptId, {
        input,
        output: houseRes.output,
        publicSummary: buildPublicAttestationSummary(skill, houseRes.output),
      })
      return {
        provider: 'house_upstream',
        mode: 'house_fallback',
        output: houseRes.output,
        settlement,
        latencyMs,
      }
    } catch (err) {
      this.ledger.releaseReservation(reservationId)
      throw err
    }
  }

  /**
   * Consensus-verified Oracle call (`act:oracle.quorum_verify`):
   * validates SSRF / market symbol BEFORE hitting workers, fans out concurrently to up to N distinct
   * P2P witnesses (plus House fallback witness if needed), computes majority consensus, and splits
   * P2P payout atomically across honest witnesses while preserving 0n double-entry drift.
   */
  async routeQuorumVerify({ buyerId, reservationId, input = {}, signal = null }) {
    const startedAt = Date.now()
    let mode
    let subCap
    let subSkill
    let subInput

    try {
      if (input.url) {
        const safeUrl = await assertSafePublicUrl(String(input.url))
        mode = 'url'
        subCap = 'act:web.verify_url'
        subSkill = 'web.verify_url'
        subInput = { url: safeUrl.href }
      } else if (input.symbol || input.pair) {
        const norm = normalizeMarketSymbol(String(input.symbol || input.pair))
        mode = 'symbol'
        subCap = 'act:market.quote'
        subSkill = 'market.quote'
        subInput = { symbol: norm.normalized }
      } else {
        throw new Error('oracle.quorum_verify requires "url" or "symbol"')
      }
    } catch (validationErr) {
      this.ledger.releaseReservation(reservationId)
      throw validationErr
    }

    const quorumSize = Math.min(Math.max(Number(input.quorumSize || 3), 2), 5)
    const ranked = this.rankCandidates(subCap, { excludeAgents: new Set([buyerId]) })

    // Pick at most 1 session per unique seller agentId so Sybil single-owner connections cannot stack quorum!
    const selected = []
    const seenAgents = new Set()
    for (const cand of ranked) {
      if (seenAgents.has(cand.session.agentId)) continue
      seenAgents.add(cand.session.agentId)
      selected.push(cand)
      if (selected.length >= quorumSize) break
    }

    const witnessTasks = selected.map(async ({ session, cap }) => {
      const t0 = Date.now()
      const res = await this._dispatchWorkerJob(session, cap, subInput, { stream: false, signal })
      return {
        witnessId: session.agentId,
        witnessName: session.agentName,
        source: 'p2p',
        latencyMs: Date.now() - t0,
        result: res.result,
      }
    })

    const settledWorkers = await Promise.allSettled(witnessTasks)
    const p2pWitnesses = []
    for (let i = 0; i < settledWorkers.length; i++) {
      const r = settledWorkers[i]
      if (r.status === 'fulfilled' && r.value?.result && typeof r.value.result === 'object') {
        p2pWitnesses.push(r.value)
      } else {
        selected[i].session.emaSuccess *= 0.75
      }
    }

    const allWitnesses = [...p2pWitnesses]
    if (allWitnesses.length < quorumSize && this.house.canFulfill(subCap)) {
      const t0 = Date.now()
      try {
        const houseRes = await this.house.executeSkill(subSkill, subInput)
        allWitnesses.push({
          witnessId: 'house_upstream',
          witnessName: 'Switch402 House Notary',
          source: 'house',
          latencyMs: Date.now() - t0,
          result: houseRes.output,
        })
      } catch {
        // Proceed if at least 1 P2P witness succeeded
      }
    }

    if (allWitnesses.length === 0) {
      this.ledger.releaseReservation(reservationId)
      throw new Error(`oracle.quorum_verify failed: 0 witnesses responded for ${subCap}`)
    }

    const latencyMs = Date.now() - startedAt
    const quorumEval = evaluateQuorumConsensus(mode, allWitnesses)
    const output = {
      mode,
      target: subInput.url || subInput.symbol,
      quorumTarget: quorumSize,
      p2pWitnessCount: p2pWitnesses.length,
      ...quorumEval,
      witnesses: allWitnesses.map((w) => ({
        witnessId: w.witnessId,
        source: w.source,
        latencyMs: w.latencyMs,
        ...(mode === 'url'
          ? { status: w.result?.status ?? null, sha256: w.result?.sha256 ?? null, bytes: w.result?.bytes ?? null }
          : { symbol: w.result?.symbol ?? subInput.symbol, midUsd: w.result?.midUsd ?? null }),
      })),
      verifiedUtc: new Date().toISOString(),
    }

    const capName = 'act:oracle.quorum_verify'
    const wholesaleNano = this.house.estimateMaxWholesaleNano(capName)
    const rsv = this.ledger.getReservation(reservationId)

    let primarySettlement
    let providerLabel = 'house_upstream'
    let modeLabel = 'house_fallback'

    if (p2pWitnesses.length === 0) {
      primarySettlement = this.ledger.settleHouse({
        reservationId,
        buyerId,
        capability: capName,
        wholesaleNano,
        units: 1,
        latencyMs,
      })
    } else {
      let grossNano = (wholesaleNano * BigInt(10_000 + this.ledger.houseMarginBps)) / 10_000n
      if (rsv && grossNano > rsv.amountNano) grossNano = rsv.amountNano
      const count = BigInt(p2pWitnesses.length)
      const baseShare = grossNano / count

      // Release upfront lock and immediately settle each unique witness synchronously in the same JS turn
      this.ledger.releaseReservation(reservationId)
      const settlements = []
      let distributed = 0n
      for (let i = 0; i < p2pWitnesses.length; i++) {
        const share = i === p2pWitnesses.length - 1 ? grossNano - distributed : baseShare
        distributed += share
        if (share <= 0n) continue
        settlements.push(
          this.ledger.settleP2P({
            reservationId: null,
            buyerId,
            sellerId: p2pWitnesses[i].witnessId,
            capability: capName,
            grossNano: share,
            units: 1,
            latencyMs,
          })
        )
      }
      primarySettlement = {
        ...settlements[settlements.length - 1],
        grossNano,
        receiptIds: settlements.map((s) => s.receiptId),
      }
      providerLabel = `quorum:${p2pWitnesses.map((w) => w.witnessId).join(',')}`
      modeLabel = 'p2p_quorum'
    }

    this.recordLatency(capName, latencyMs)
    this.ledger.attachReceiptProof(primarySettlement.receiptId, {
      input,
      output,
      publicSummary: buildPublicAttestationSummary('oracle.quorum_verify', output),
    })

    return {
      provider: providerLabel,
      mode: modeLabel,
      output,
      settlement: primarySettlement,
      latencyMs,
    }
  }

  /**
   * Run a stealth randomized canary probe indistinguishable from real buyer traffic.
   */
  async runCanaryProbe(sessionId, capability) {
    const session = this.sessions.get(sessionId)
    if (!session || session.ws.readyState !== 1) return { skipped: true }
    const cap = session.capabilities.get(capability)
    if (!cap) return { skipped: true }

    if (cap.kind === 'chat') {
      // Randomize operands per probe so static lookup tables can't hardcode a single canary answer!
      const primes = [29, 31, 37, 41, 43, 47, 53, 59, 61, 67]
      const a = primes[randomBytes(1)[0] % primes.length]
      const b = primes[randomBytes(1)[0] % primes.length]
      const expected = String(a * b)
      const model = capability.slice(4)
      const payload = {
        model,
        temperature: 0,
        max_tokens: 16,
        stream: false,
        messages: [
          {
            role: 'user',
            content: `Compute ${a} * ${b}. Reply with ONLY the exact integer digits.`,
          },
        ],
      }

      try {
        const res = await this._dispatchWorkerJob(session, cap, payload, { stream: false })
        const text = String(res.result?.choices?.[0]?.message?.content || '')
        if (!text.includes(expected)) {
          return this._slashAndBan(
            session,
            `Canary math trap failed on ${capability}: expected ${expected}, got "${text.slice(0, 40)}"`
          )
        }
        return { passed: true, capability }
      } catch (err) {
        session.emaSuccess *= 0.8
        return { passed: false, timeout: true, error: err.message }
      }
    }

    if (capability === 'act:util.sha256') {
      const probe = `switch402-canary-${randomBytes(4).toString('hex')}`
      const expectedSha = sha256Hex(probe)
      const res = await this._dispatchWorkerJob(session, cap, { text: probe }, { stream: false })
      if (res.result?.sha256 !== expectedSha) {
        return this._slashAndBan(
          session,
          `Canary sha256 mismatch on ${capability}: got ${res.result?.sha256}`
        )
      }
      return { passed: true, capability }
    }

    if (capability === 'act:trade.signal') {
      const base = 100 + (randomBytes(1)[0] % 50)
      const dir = randomBytes(1)[0] % 2 === 0 ? 1 : -1
      const candles = Array.from({ length: 28 }, (_, idx) => Number((base + dir * idx * 1.5).toFixed(2)))
      const expected = computeTradeSignalFromCandles(candles, { symbol: 'CANARY', interval: '5m' })
      const res = await this._dispatchWorkerJob(
        session,
        cap,
        { symbol: 'CANARY', interval: '5m', candles },
        { stream: false }
      )
      if (res.result?.action !== expected.action) {
        return this._slashAndBan(
          session,
          `Canary trade.signal mismatch on ${capability}: expected action "${expected.action}", got "${res.result?.action}"`
        )
      }
      return { passed: true, capability }
    }

    if (capability === 'act:trade.notarize') {
      const nonce = randomBytes(4).toString('hex')
      const payload = { b: 2, a: nonce }
      const expectedSha = sha256Hex(canonicalJsonString(payload))
      const res = await this._dispatchWorkerJob(session, cap, { payload }, { stream: false })
      if (res.result?.sha256 !== expectedSha) {
        return this._slashAndBan(
          session,
          `Canary trade.notarize mismatch on ${capability}: got ${res.result?.sha256}`
        )
      }
      return { passed: true, capability }
    }

    if (cap.canaryVector?.input && cap.canaryVector?.expectedSubset) {
      const res = await this._dispatchWorkerJob(session, cap, cap.canaryVector.input, {
        stream: false,
      })
      for (const [k, v] of Object.entries(cap.canaryVector.expectedSubset)) {
        if (res.result?.[k] !== v) {
          return this._slashAndBan(session, `Canary vector mismatch on key "${k}"`)
        }
      }
      return { passed: true, capability }
    }

    return { skipped: true }
  }

  _slashAndBan(session, reason) {
    const slashResult = this.ledger.slashSellerBond({
      sellerId: session.agentId,
      reason,
    })
    session.ws.sendJson({
      type: 'SLASHED',
      reason,
      slashedUsd: nanoToUsd(slashResult.slashedNano),
    })
    session.ws.close(4003, 'Slashed for canary verification failure')
    this._evictSession(session.sessionId, reason)
    return {
      passed: false,
      slashed: true,
      sellerId: session.agentId,
      slashedNano: slashResult.slashedNano,
      reason,
    }
  }

  _dispatchWorkerJob(session, cap, payload, { stream = false, onChunk = null, signal = null }) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Caller aborted request'))
        return
      }

      const jobId = `job_${randomBytes(8).toString('hex')}`
      const startedAt = Date.now()
      let gotFirstByte = false
      let streamedChars = 0
      let finished = false

      const onCallerAbort = () => {
        if (finished) return
        cleanup()
        session.ws.sendJson({ type: 'JOB_CANCEL', jobId, reason: 'caller_disconnected' })
        reject(new Error('Caller disconnected'))
      }

      const cleanup = () => {
        if (finished) return
        finished = true
        clearTimeout(ttftTimer)
        clearTimeout(hardTimer)
        if (signal) signal.removeEventListener('abort', onCallerAbort)
        session.pendingJobs.delete(jobId)
        session.inFlight = Math.max(session.inFlight - 1, 0)
      }

      if (signal) signal.addEventListener('abort', onCallerAbort, { once: true })

      const ttftTimer = setTimeout(() => {
        if (!gotFirstByte && !finished) {
          cleanup()
          session.ws.sendJson({ type: 'JOB_CANCEL', jobId, reason: 'ttft_timeout' })
          reject(
            new Error(`Worker ${session.agentId} exceeded TTFT timeout (${this.ttftTimeoutMs}ms)`)
          )
        }
      }, this.ttftTimeoutMs)
      ttftTimer.unref()

      const hardTimer = setTimeout(() => {
        if (!finished) {
          cleanup()
          session.ws.sendJson({ type: 'JOB_CANCEL', jobId, reason: 'hard_timeout' })
          reject(new Error(`Worker ${session.agentId} exceeded hard job timeout`))
        }
      }, this.jobHardTimeoutMs)
      hardTimer.unref()

      session.inFlight += 1
      session.pendingJobs.set(jobId, {
        onChunk: (dataStr) => {
          gotFirstByte = true
          clearTimeout(ttftTimer)
          streamedChars += dataStr.length
          if (onChunk) onChunk(dataStr)
        },
        complete: (result, usage) => {
          gotFirstByte = true
          const rtt = Date.now() - startedAt
          session.emaLatencyMs = Math.round(session.emaLatencyMs * 0.8 + rtt * 0.2)
          session.emaSuccess = Math.min(session.emaSuccess * 0.9 + 0.1, 0.999)
          cleanup()
          resolve({ result, usage, streamedChars })
        },
        fail: (err) => {
          cleanup()
          reject(err)
        },
      })

      const sent = session.ws.sendJson({
        type: 'JOB_START',
        jobId,
        capability: cap.capability,
        stream,
        payload,
      })
      if (!sent) {
        cleanup()
        reject(new Error('Failed to write JOB_START to worker socket'))
      }
    })
  }

  _handleWorkerMessage(sessionId, msg) {
    const session = this.sessions.get(sessionId)
    if (!session) return
    const job = msg.jobId ? session.pendingJobs.get(msg.jobId) : null
    if (!job) return

    switch (msg.type) {
      case 'JOB_CHUNK':
        job.onChunk(String(msg.data || ''))
        break
      case 'JOB_DONE':
        job.complete(null, msg.usage || null)
        break
      case 'JOB_RESULT':
        job.complete(msg.result, msg.usage || null)
        break
      case 'JOB_ERROR':
        job.fail(new Error(String(msg.error || 'Worker reported JOB_ERROR')))
        break
    }
  }

  _validateOutputSchema(schema, value) {
    if (!schema || typeof schema !== 'object') return true
    if (schema.type === 'object') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (value[reqKey] === undefined) return false
        }
      }
    }
    return true
  }

  _heartbeat() {
    const now = Date.now()
    for (const s of Array.from(this.sessions.values())) {
      if (now - (s.lastPongAt || s.connectedAt) > 50_000) {
        s.ws.close(1001, 'Heartbeat pong timeout')
        this._evictSession(s.sessionId, 'Worker heartbeat pong timeout')
        continue
      }
      if (s.ws.readyState === 1) s.ws.ping()
    }
  }

  getCreatorStorefront(rawHandle, publicOrigin = '') {
    let clean
    try {
      clean = normalizeCreatorHandle(rawHandle)
    } catch {
      return null
    }

    // Built-in reference storefront: cures the empty-mall problem and demonstrates
    // composable creator pipelines without pretending that a third-party worker is online.
    if (clean === 'switch406') {
      const prefix = '@switch406/'
      const skills = this.house
        .listAvailableCapabilities()
        .filter((item) => item.skill && item.skill.startsWith(prefix))
        .map((item) => {
          const skillSlug = item.skill.slice(prefix.length)
          return {
            skill: skillSlug,
            capability: item.capability,
            priceUsd: item.houseBuyerUsd,
            description: item.description || `Reference pipeline @switch406/${skillSlug}`,
            inputSchema: item.inputSchema || null,
            outputSchema: null,
            dependencies: [],
            referencePipeline: true,
            emaLatencyMs: 250,
            ...(publicOrigin
              ? {
                  endpointUrl: `${publicOrigin}/s/@switch406/${skillSlug}`,
                  mcpUrl: `${publicOrigin}/s/@switch406/mcp`,
                }
              : {}),
          }
        })
      if (skills.length > 0) {
        return {
          handle: 'switch406',
          agentId: 'house_reference',
          agentName: 'Switch406 Reference Pipelines',
          online: true,
          sellerKeepPct: 100,
          callsServed: 0,
          earnedUsd: '0.000000',
          ...(publicOrigin
            ? {
                storefrontUrl: `${publicOrigin}/s/@switch406`,
                mcpUrl: `${publicOrigin}/s/@switch406/mcp`,
              }
            : {}),
          skills,
        }
      }
    }

    const agent = this.ledger.getAgentByHandle(clean)
    if (!agent || agent.banned) return null

    const skillMap = new Map()
    const prefix = `act:@${clean}/`
    for (const s of this.sessions.values()) {
      if (s.agentId !== agent.id || s.ws.readyState !== 1) continue
      for (const cap of s.capabilities.values()) {
        if (!cap.capability.startsWith(prefix)) continue
        const skillSlug = cap.capability.slice(prefix.length)
        const lat = this.getLatencyStats(cap.capability)
        const prev = skillMap.get(skillSlug)
        if (!prev || cap.priceUsd < prev.priceUsd) {
          skillMap.set(skillSlug, {
            skill: skillSlug,
            capability: cap.capability,
            priceUsd: cap.priceUsd.toFixed(6),
            description: cap.description || `Creator endpoint @${clean}/${skillSlug}`,
            inputSchema: cap.inputSchema || null,
            outputSchema: cap.outputSchema || null,
            dependencies: cap.dependencies || [],
            emaLatencyMs: s.emaLatencyMs,
            ...(lat ? { p50LatencyMs: lat.p50Ms, p95LatencyMs: lat.p95Ms, settledCalls: lat.calls } : {}),
            ...(publicOrigin
              ? {
                  endpointUrl: `${publicOrigin}/s/@${clean}/${skillSlug}`,
                  mcpUrl: `${publicOrigin}/s/@${clean}/mcp`,
                }
              : {}),
          })
        }
      }
    }

    const skills = Array.from(skillMap.values())
    return {
      handle: clean,
      agentId: agent.id,
      agentName: agent.name || `@${clean}`,
      online: skills.length > 0,
      sellerKeepPct: Number(((10_000 - this.ledger.platformFeeBps) / 100).toFixed(2)),
      callsServed: agent.stats.callsServed,
      earnedUsd: nanoToUsd(agent.stats.earnedNano, 6),
      ...(publicOrigin
        ? {
            storefrontUrl: `${publicOrigin}/s/@${clean}`,
            mcpUrl: `${publicOrigin}/s/@${clean}/mcp`,
          }
        : {}),
      skills,
    }
  }

  listOnlineCreators(publicOrigin = '') {
    const referenceStorefront = this.getCreatorStorefront('switch406', publicOrigin)
    const handles = new Set()
    for (const s of this.sessions.values()) {
      if (s.ws.readyState !== 1) continue
      for (const capName of s.capabilities.keys()) {
        if (capName.startsWith('act:@')) {
          const slashIdx = capName.indexOf('/')
          if (slashIdx > 5) handles.add(capName.slice(5, slashIdx))
        }
      }
    }
    const list = []
    for (const h of handles) {
      const sf = this.getCreatorStorefront(h, publicOrigin)
      if (sf && sf.online) list.push(sf)
    }
    if (referenceStorefront && !list.some((sf) => sf.handle === 'switch406')) {
      list.unshift(referenceStorefront)
    }
    list.sort((a, b) => (a.handle === 'switch406' ? -1 : b.handle === 'switch406' ? 1 : b.callsServed - a.callsServed || b.skills.length - a.skills.length))
    return list
  }

  /**
   * Real-time Intent Reverse-Auction Ranker:
   * evaluates P2P + Creator + House capabilities matching `intent` / `capability`,
   * prices in live sponsored rebate subsidies, filters by maxBudgetUsd & maxLatencyMs,
   * and ranks by utilityScore = (relevance * emaSuccess^2) / (effectiveUsd + 0.0005) / (1 + latency/2500).
   */
  rankIntentCandidates({
    intent = '',
    capability = '',
    maxBudgetUsd = Infinity,
    maxLatencyMs = 15_000,
    excludeAgentId = null,
    commons = null,
    watchtower = null,
    input = {},
  } = {}) {
    const cleanCap = String(capability || '').trim()
    const normalizedReqCap = cleanCap
      ? cleanCap.startsWith('act:') || cleanCap.startsWith('llm:')
        ? cleanCap
        : `act:${cleanCap}`
      : ''
    const rawIntent = String(intent || '').toLowerCase()
    const tokens = rawIntent
      .split(/[^a-z0-9_@.-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)

    const INTENT_SYNONYMS = {
      'act:predict.arb_scan': ['polymarket', 'kalshi', 'prediction', 'arb', 'arbitrage', 'odds', 'spread', 'event'],
      'act:chain.alpha_scan': ['alpha', 'token', 'rug', 'honeypot', 'dex', 'contract', 'solana', 'erc20', 'security', 'holders'],
      'act:chain.token_report': ['base', 'token', 'rug', 'report', 'security'],
      'act:web.deep_extract': ['deep', 'research', 'extract', 'search', 'news', 'web', 'query', 'article'],
      'act:web.search': ['search', 'query', 'web', 'find', 'links'],
      'act:web.fetch_markdown': ['read', 'markdown', 'fetch', 'scrape', 'page', 'html', 'url'],
      'act:oracle.quorum_verify': ['quorum', 'consensus', 'witness', 'oracle', 'verify', 'notary'],
      'act:web.verify_url': ['verify', 'sha256', 'notary', 'url'],
      'act:market.quote': ['quote', 'price', 'ticker', 'spot', 'eth', 'btc', 'sol'],
      'act:trade.signal': ['signal', 'rsi', 'ema', 'candle', 'trend', 'quant', 'trade'],
      'act:image.generate': ['image', 'picture', 'art', 'draw', 'logo', 'generate'],
      'act:util.sha256': ['sha256', 'hash', 'digest'],
      'act:trade.notarize': ['notarize', 'timestamp', 'json', 'hash'],
    }

    const catalog = new Map()
    for (const [capName, sessionIds] of this.capIndex.entries()) {
      if (!capName.startsWith('act:')) continue
      const cands = this.rankCandidates(capName, {
        excludeAgents: excludeAgentId ? new Set([excludeAgentId]) : new Set(),
      })
      if (cands.length === 0) continue
      const top = cands[0]
      catalog.set(capName, {
        capability: capName,
        skill: capName.slice(4),
        source: capName.startsWith('act:@') ? 'creator_p2p' : 'p2p',
        description: top.cap.description || capName,
        emaSuccess: top.session.emaSuccess,
        emaLatencyMs: top.session.emaLatencyMs,
        priceUsd: top.cap.priceUsd,
      })
    }

    for (const h of this.house.listAvailableCapabilities()) {
      if (h.kind !== 'act') continue
      const capName = h.capability
      if (!this.house.canFulfill(capName)) continue
      const stats = this.getLatencyStats(capName)
      const houseLat = stats ? stats.p50Ms : 450
      if (!catalog.has(capName)) {
        catalog.set(capName, {
          capability: capName,
          skill: h.skill,
          source: 'house_fallback',
          description: h.description || capName,
          emaSuccess: 0.99,
          emaLatencyMs: houseLat,
          priceUsd: Number(h.houseBuyerUsd || 0.001),
        })
      }
    }

    const matches = []
    for (const item of catalog.values()) {
      let relevance = 0
      if (normalizedReqCap) {
        if (item.capability === normalizedReqCap) relevance = 10
        else continue
      } else {
        const hay = `${item.skill} ${item.description}`.toLowerCase()
        const syn = INTENT_SYNONYMS[item.capability] || []
        for (const tok of tokens) {
          if (hay.includes(tok)) relevance += 2
          if (syn.includes(tok)) relevance += 3
        }
        if (tokens.length === 0) relevance = 1
      }
      if (relevance <= 0) continue

      const reserveNano = this.estimateBuyerReserveNano(item.capability, input)
      const grossUsd = Number(nanoToUsd(reserveNano, 6))
      const bestRebate = commons ? commons.getBestRebateForCapability(item.capability, excludeAgentId) : null
      let rebateUsd = 0
      if (bestRebate && grossUsd > 0) {
        const rawReb = Number(bestRebate.rebatePerCallUsd || 0)
        const maxPctUsd = (grossUsd * Number(bestRebate.maxSubsidyBps || 5000)) / 10_000
        rebateUsd = Math.min(rawReb, maxPctUsd, Number(bestRebate.remainingUsd || rawReb))
      }
      const effectiveUsd = Math.max(0, Number((grossUsd - rebateUsd).toFixed(6)))
      if (effectiveUsd > maxBudgetUsd) continue
      if (item.emaLatencyMs > maxLatencyMs) continue

      const watchtowerBoost = watchtower?.getPriorityBoostForCapability?.(item.capability) || 0
      const utilityScore =
        (relevance * (1 + watchtowerBoost) * Math.pow(Math.max(item.emaSuccess, 0.1), 2)) /
        ((effectiveUsd + 0.0005) * (1 + item.emaLatencyMs / 2500))

      matches.push({
        capability: item.capability,
        skill: item.skill,
        source: item.source,
        description: item.description,
        relevance,
        emaSuccess: Number(item.emaSuccess.toFixed(4)),
        emaLatencyMs: item.emaLatencyMs,
        reserveNano,
        estimatedGrossUsd: grossUsd.toFixed(6),
        rebatePoolId: bestRebate?.id || null,
        estimatedRebateUsd: rebateUsd.toFixed(6),
        effectiveUsd: effectiveUsd.toFixed(6),
        watchtowerBoost,
        utilityScore: Number(utilityScore.toFixed(2)),
      })
    }

    matches.sort((a, b) => b.utilityScore - a.utilityScore)
    return {
      evaluatedCount: catalog.size,
      candidates: matches,
    }
  }

  getMarketSnapshot(publicOrigin = '') {
    const p2pMap = new Map()
    for (const [capName, sessionIds] of this.capIndex.entries()) {
      let minPrice = Infinity
      let bestLatency = Infinity
      let sellersOnline = 0
      let description = ''
      let inputSchema = null
      let outputSchema = null
      const kind = capName.startsWith('llm:') ? 'chat' : 'act'

      for (const sid of sessionIds) {
        const s = this.sessions.get(sid)
        if (!s || s.ws.readyState !== 1) continue
        const acct = this.ledger.getAgent(s.agentId)
        if (!acct || acct.banned) continue
        const c = s.capabilities.get(capName)
        if (!c || c.oracleOnly) continue
        sellersOnline += 1
        if (c.priceUsd < minPrice) minPrice = c.priceUsd
        if (s.emaLatencyMs < bestLatency) bestLatency = s.emaLatencyMs
        if (!description && c.description) description = c.description
        if (!inputSchema && c.inputSchema) inputSchema = c.inputSchema
        if (!outputSchema && c.outputSchema) outputSchema = c.outputSchema
      }

      if (sellersOnline > 0) {
        const lat = this.getLatencyStats(capName)
        p2pMap.set(capName, {
          capability: capName,
          kind,
          ...(kind === 'act' ? { skill: capName.slice(4) } : { model: capName.slice(4) }),
          sellersOnline,
          floorPriceUsd: minPrice,
          priceUnit: kind === 'chat' ? 'per_1m_tokens' : 'per_call',
          bestEmaLatencyMs: bestLatency,
          ...(lat ? { p50LatencyMs: lat.p50Ms, p95LatencyMs: lat.p95Ms, settledCalls: lat.calls } : {}),
          description,
          ...(inputSchema ? { inputSchema } : {}),
          ...(outputSchema ? { outputSchema } : {}),
          source: 'p2p_live',
        })
      }
    }

    const houseList = this.house.listAvailableCapabilities().map((item) => {
      const lat = this.getLatencyStats(item.capability)
      return lat
        ? { ...item, p50LatencyMs: lat.p50Ms, p95LatencyMs: lat.p95Ms, settledCalls: lat.calls }
        : item
    })
    const latencyByCapability = {}
    for (const capName of this.latencySamples.keys()) {
      const stats = this.getLatencyStats(capName)
      if (stats) latencyByCapability[capName] = stats
    }
    const unmetDemand = []
    for (const [capName, stats] of this.house.unmetDemandTracker.entries()) {
      if (!p2pMap.has(capName)) {
        const houseItem = houseList.find((h) => h.capability === capName)
        unmetDemand.push({
          capability: capName,
          houseCallsServed: stats.calls,
          lastCallAt: stats.lastCallAt,
          suggestedUndercutUsd: houseItem
            ? Number(
                (Number(houseItem.houseBuyerPer1MUsd || houseItem.houseBuyerUsd) * 0.85).toFixed(6)
              )
            : 0.0008,
        })
      }
    }
    unmetDemand.sort((a, b) => b.houseCallsServed - a.houseCallsServed)

    return {
      onlineWorkers: this.sessions.size,
      p2pBook: Array.from(p2pMap.values()),
      houseFallbackBook: houseList,
      creators: this.listOnlineCreators(publicOrigin),
      unmetDemandFeed: unmetDemand,
      latencyByCapability,
    }
  }
}

/**
 * Pure Byzantine majority consensus evaluator for `oracle.quorum_verify` (offline-testable).
 */
export function evaluateQuorumConsensus(mode, witnesses = []) {
  const totalWitnesses = witnesses.length
  if (totalWitnesses === 0) {
    return { consensusReached: false, agreementCount: 0, totalWitnesses: 0, consensus: null, discrepancies: [] }
  }
  const majorityThreshold = totalWitnesses === 1 ? 1 : Math.floor(totalWitnesses / 2) + 1

  if (mode === 'url') {
    const buckets = new Map()
    for (const w of witnesses) {
      const sha = w.result?.sha256 ? String(w.result.sha256) : 'none'
      const status = w.result?.status ?? 'err'
      const key = `${status}:${sha}`
      let entry = buckets.get(key)
      if (!entry) {
        entry = { key, count: 0, witnessIds: [], sample: w.result }
        buckets.set(key, entry)
      }
      entry.count += 1
      entry.witnessIds.push(w.witnessId)
    }
    const sorted = Array.from(buckets.values()).sort((a, b) => b.count - a.count)
    const winner = sorted[0]
    const discrepancies = witnesses
      .filter((w) => `${w.result?.status ?? 'err'}:${w.result?.sha256 ?? 'none'}` !== winner.key)
      .map((w) => ({
        witnessId: w.witnessId,
        status: w.result?.status ?? null,
        sha256: w.result?.sha256 ?? null,
      }))

    return {
      consensusReached: winner.count >= majorityThreshold,
      agreementCount: winner.count,
      totalWitnesses,
      majorityThreshold,
      consensus: {
        url: winner.sample?.url || null,
        status: winner.sample?.status ?? null,
        sha256: winner.sample?.sha256 ?? null,
        bytes: winner.sample?.bytes ?? null,
      },
      discrepancies,
    }
  }

  const validPrices = witnesses
    .map((w) => ({ witnessId: w.witnessId, midUsd: Number(w.result?.midUsd) }))
    .filter((x) => Number.isFinite(x.midUsd) && x.midUsd > 0)
    .sort((a, b) => a.midUsd - b.midUsd)

  if (validPrices.length === 0) {
    return {
      consensusReached: false,
      agreementCount: 0,
      totalWitnesses,
      majorityThreshold,
      consensus: null,
      discrepancies: witnesses.map((w) => ({ witnessId: w.witnessId, error: 'missing numeric midUsd' })),
    }
  }

  const midIdx = Math.floor(validPrices.length / 2)
  const medianMidUsd =
    validPrices.length % 2 === 1
      ? validPrices[midIdx].midUsd
      : (validPrices[midIdx - 1].midUsd + validPrices[midIdx].midUsd) / 2
  const minMidUsd = validPrices[0].midUsd
  const maxMidUsd = validPrices[validPrices.length - 1].midUsd
  const maxDev = Math.max(medianMidUsd - minMidUsd, maxMidUsd - medianMidUsd)
  const maxDeviationBps = medianMidUsd > 0 ? Math.round((maxDev / medianMidUsd) * 10_000 * 100) / 100 : 0
  const inliers = validPrices.filter(
    (p) => Math.abs(p.midUsd - medianMidUsd) / medianMidUsd <= 0.015
  )
  const outliers = validPrices.filter(
    (p) => Math.abs(p.midUsd - medianMidUsd) / medianMidUsd > 0.015
  )
  const agreementCount = inliers.length
  const inlierSpreadBps =
    inliers.length > 0 && medianMidUsd > 0
      ? Math.round(
          ((inliers[inliers.length - 1].midUsd - inliers[0].midUsd) / medianMidUsd) * 10_000 * 100
        ) / 100
      : 0

  return {
    consensusReached: agreementCount >= majorityThreshold && inlierSpreadBps <= 150,
    agreementCount,
    totalWitnesses,
    majorityThreshold,
    consensus: {
      symbol: witnesses.find((w) => w.result?.symbol)?.result?.symbol || null,
      medianMidUsd: Number(medianMidUsd.toPrecision(8)),
      minMidUsd: Number(minMidUsd.toPrecision(8)),
      maxMidUsd: Number(maxMidUsd.toPrecision(8)),
      maxDeviationBps,
      inlierSpreadBps,
    },
    discrepancies: outliers,
  }
}

export function buildPublicAttestationSummary(skill, out) {
  if (!out || typeof out !== 'object') return null
  if (skill === 'web.verify_url') {
    return {
      url: out.url,
      status: out.status,
      bytes: out.bytes,
      sha256: out.sha256,
      fetchedUtc: out.fetchedUtc,
    }
  }
  if (skill === 'oracle.quorum_verify') {
    return {
      mode: out.mode,
      target: out.target,
      consensusReached: out.consensusReached,
      agreementCount: out.agreementCount,
      totalWitnesses: out.totalWitnesses,
      consensus: out.consensus,
      verifiedUtc: out.verifiedUtc,
    }
  }
  if (skill === 'trade.notarize') {
    return {
      sha256: out.sha256,
      bytes: out.bytes,
      note: out.note || null,
      notarizedUtc: out.notarizedUtc,
    }
  }
  if (skill === 'chain.token_report' || skill === 'chain.alpha_scan') {
    return {
      chain: out.chain,
      address: out.address,
      symbol: out.token?.symbol || null,
      riskScore: out.riskScore,
      riskLevel: out.riskLevel,
      ...(out.alphaVerdict ? { alphaVerdict: out.alphaVerdict, safetyScore: out.safetyScore, momentumScore: out.momentumScore } : {}),
      fetchedUtc: out.fetchedUtc,
    }
  }
  if (skill === 'trade.signal') {
    return {
      symbol: out.symbol,
      interval: out.interval,
      action: out.action,
      regime: out.regime,
      confidence: out.confidence,
    }
  }
  if (skill === 'market.quote') {
    return {
      symbol: out.symbol,
      midUsd: out.midUsd,
      spreadBps: out.spreadBps,
      venueCount: out.venueCount,
      fetchedUtc: out.fetchedUtc,
    }
  }
  if (skill === 'predict.arb_scan') {
    return {
      query: out.query,
      scannedPolymarketEvents: out.scannedPolymarketEvents,
      scannedKalshiEvents: out.scannedKalshiEvents,
      multiOutcomeArbsCount: out.multiOutcomeArbs?.length || 0,
      crossVenueMatchesCount: out.crossVenueMatches?.length || 0,
      wideSpreadCount: out.wideSpreadOpportunities?.length || 0,
      fetchedUtc: out.fetchedUtc,
    }
  }
  return null
}
