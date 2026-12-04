import { randomBytes } from 'node:crypto'
import { nanoToUsd, usdToNano } from '../protocol/index.mjs'

/**
 * Determine whether a seller capability qualifies for Heartbeat Benchmark pings.
 * Only high-value capabilities (real LLMs, web/chain/oracle/market/trade, and creator `@handle/*` endpoints)
 * are benchmarked — never zero-value utilities like `util.sha256` or `switch402/instant-test`.
 * @param {string} capability
 * @returns {boolean}
 */
export function isHighValueHeartbeatCapability(capability) {
  const cap = String(capability || '').trim()
  if (!cap || cap === 'llm:switch402/instant-test') return false
  // Heartbeat subsidies exist to benchmark Creator storefront endpoints and
  // independent quorum witnesses — never zero-value util.* / trade.notarize
  // farming endpoints or first-party House skills.
  if (cap.startsWith('act:@')) return true
  if (cap === 'act:web.verify_url' || cap === 'act:market.quote') return true
  if (cap.startsWith('llm:')) return true
  return false
}

function heartbeatSampleInput(capability, canaryVector) {
  if (canaryVector?.input) return canaryVector.input
  if (capability === 'act:web.verify_url') return { url: 'https://example.com' }
  if (capability === 'act:market.quote') return { symbol: 'BTC-USD' }
  return { text: 'switch402-heartbeat' }
}

/**
 * Solvent Heartbeat Benchmark Buyer & Public P2P Speed Leaderboard.
 *
 * Keeps high-value P2P Seller daemons warm 24/7 and verifies newly connected sellers cleanly:
 * - Never drains Platform `treasuryNano` revenue.
 * - Welcome bootstrap bond mint is limited to ONCE per agentId and ONLY on high-value capabilities.
 * - Ongoing hourly health benchmarks spend strictly from explicitly funded `ag_commons_pool`.
 */
export class HeartbeatBuyer {
  /**
   * @param {object} opts
   * @param {import('./ledger.mjs').NanoLedger} opts.ledger
   * @param {import('./router.mjs').SellerRouter} opts.router
   * @param {boolean} [opts.enabled=true]
   * @param {number} [opts.intervalMs=1800000] - default 30 minutes
   * @param {number} [opts.cooldownMs=3600000] - default 1 hour per agent
   * @param {string} [opts.dailyBudgetUsd='0.05']
   */
  constructor({
    ledger,
    router,
    enabled = true,
    intervalMs = 1_800_000,
    cooldownMs = 3_600_000,
    dailyBudgetUsd = '0.05',
  }) {
    this.ledger = ledger
    this.router = router
    this.enabled = enabled
    this.intervalMs = intervalMs
    this.cooldownMs = cooldownMs
    this.dailyBudgetNano = usdToNano(dailyBudgetUsd)

    const acct = this.ledger.ensureSystemAccount('ag_heartbeat_buyer', '_switch402_heartbeat_buyer')
    this.buyerId = acct.id

    this._currentUtcDay = ''
    this._spentTodayNano = 0n
    /** @type {Map<string, number>} sellerAgentId -> lastBenchmarkMs */
    this._lastAgentPing = new Map()
    /** @type {Set<string>} agentIds that already received their one-time welcome bootstrap ping */
    this._bootstrapWelcomedAgents = new Set()
    /** @type {Map<string, { agentId: string, agentName: string, capability: string, benchmarksPassed: number, avgLatencyMs: number, lastSeenAt: number }>} */
    this.leaderboard = new Map()

    this._timer = null
    if (this.enabled) {
      this._timer = setInterval(() => {
        this.tick().catch(() => {})
      }, this.intervalMs)
      this._timer.unref()
    }
  }

  close() {
    if (this._timer) clearInterval(this._timer)
    this._timer = null
  }

  /**
   * Trigger a welcome benchmark 4 seconds after a new P2P worker connects (subject to 10-min per-agent cooldown).
   */
  scheduleWelcomePing(sessionId) {
    if (!this.enabled) return
    const t = setTimeout(() => {
      this.benchmarkSession(sessionId).catch(() => {})
    }, 4_000)
    t.unref()
  }

  async tick() {
    if (!this.enabled || this.router.sessions.size === 0) return { ran: 0 }
    let ran = 0
    for (const sessionId of this.router.sessions.keys()) {
      const res = await this.benchmarkSession(sessionId)
      if (res?.settled) ran += 1
      if (ran >= 3) break // max 3 workers per 5-min tick
    }
    return { ran }
  }

  async benchmarkSession(sessionId) {
    const session = this.router.sessions.get(sessionId)
    if (!session || session.ws.readyState !== 1) return { skipped: 'offline' }

    const now = Date.now()
    const lastPing = this._lastAgentPing.get(session.agentId) || 0
    if (now - lastPing < this.cooldownMs) {
      return { skipped: 'cooldown' }
    }

    const utcDay = new Date(now).toISOString().slice(0, 10)
    if (this._currentUtcDay !== utcDay) {
      this._currentUtcDay = utcDay
      this._spentTodayNano = 0n
    }
    if (this._spentTodayNano >= this.dailyBudgetNano) {
      return { skipped: 'daily_cap_reached' }
    }

    const cap = Array.from(session.capabilities.values()).find((c) =>
      isHighValueHeartbeatCapability(c.capability)
    )
    if (!cap) return { skipped: 'low_value_utility_no_subsidy' }

    // Cap single heartbeat benchmark call at <= $0.005 (covers high-value web/market/trade/LLM checks)
    const maxCallNano = usdToNano('0.005')
    const estNano =
      cap.kind === 'act' ? cap.priceNano : (64n * cap.priceNano) / 1_000_000n
    const neededNano = estNano < 1_000n ? 1_000n : estNano
    if (neededNano > maxCallNano) return { skipped: 'price_above_micro_benchmark_cap' }
    if (this._spentTodayNano + neededNano > this.dailyBudgetNano) {
      return { skipped: 'daily_cap_exceeded' }
    }

    const sellerAcct = this.ledger.getAgent(session.agentId)
    if (!sellerAcct || sellerAcct.banned) return { skipped: 'banned' }

    // Solvency guard: NEVER drain platform treasuryNano!
    // - Ongoing hourly health benchmarks draw strictly from explicitly funded ag_commons_pool.
    // - One-time welcome bootstrap mint is allowed ONCE per agentId while building their Quality Bond.
    const bondRemaining =
      sellerAcct.bondedNano < this.ledger.earnedBondTargetNano
        ? this.ledger.earnedBondTargetNano - sellerAcct.bondedNano
        : 0n
    const canUseOneTimeWelcomeBootstrap =
      bondRemaining >= neededNano && !this._bootstrapWelcomedAgents.has(session.agentId)

    let usedBootstrapGrant = false
    const buyerAcct = this.ledger.getAgent(this.buyerId)
    if (buyerAcct.spendableNano < neededNano) {
      const deficit = neededNano - buyerAcct.spendableNano
      const commonsAcct = this.ledger.getAgent('ag_commons_pool')
      if (commonsAcct && commonsAcct.spendableNano >= deficit) {
        this.ledger.transferWithFee({
          fromAgentId: 'ag_commons_pool',
          toAgentId: this.buyerId,
          amountNano: deficit,
          feeBps: 0,
          kind: 'commons_subsidy',
          capability: 'commons:heartbeat',
          countAsVolume: false,
        })
      } else if (canUseOneTimeWelcomeBootstrap) {
        this.ledger.deposit({
          agentId: this.buyerId,
          amountNano: deficit,
          rail: 'heartbeat_bond_bootstrap',
          txId: `hb_${utcDay}_${randomBytes(6).toString('hex')}`,
        })
        usedBootstrapGrant = true
      } else {
        return { skipped: 'awaiting_commons_funding' }
      }
    }

    this._lastAgentPing.set(session.agentId, now)
    if (usedBootstrapGrant) {
      this._bootstrapWelcomedAgents.add(session.agentId)
    }
    const reservationId = this.ledger.reserve(this.buyerId, neededNano, 'call')
    if (!reservationId) return { skipped: 'reserve_failed' }

    const startedAt = Date.now()
    try {
      if (cap.kind === 'chat') {
        const model = cap.capability.slice(4)
        const out = await this.router.routeChat({
          buyerId: this.buyerId,
          reservationId,
          model,
          body: {
            model,
            max_tokens: 16,
            temperature: 0,
            messages: [{ role: 'user', content: 'Compute 19 * 23. Reply with ONLY digits.' }],
          },
        })
        if (out.mode === 'p2p') {
          this._spentTodayNano += out.settlement.grossNano
          this._recordLeaderboard(session, cap.capability, Date.now() - startedAt)
          return { settled: true, receiptId: out.settlement.receiptId }
        }
        return { settled: false }
      } else {
        const skill = cap.capability.slice(4)
        const sampleInput = heartbeatSampleInput(cap.capability, cap.canaryVector)
        const out = await this.router.routeAct({
          buyerId: this.buyerId,
          reservationId,
          skill,
          input: sampleInput,
          maxPriceUsd: 0.005,
        })
        if (out.mode === 'p2p') {
          this._spentTodayNano += out.settlement.grossNano
          this._recordLeaderboard(session, cap.capability, Date.now() - startedAt)
          return { settled: true, receiptId: out.settlement.receiptId }
        }
        return { settled: false }
      }
    } catch {
      this.ledger.releaseReservation(reservationId)
      return { settled: false }
    }
  }

  _recordLeaderboard(session, capability, latencyMs) {
    const key = `${session.agentId}:${capability}`
    const prev = this.leaderboard.get(key)
    if (!prev) {
      this.leaderboard.set(key, {
        agentId: session.agentId,
        agentName: session.agentName,
        capability,
        benchmarksPassed: 1,
        avgLatencyMs: latencyMs,
        lastSeenAt: Date.now(),
      })
    } else {
      prev.benchmarksPassed += 1
      prev.avgLatencyMs = Math.round(prev.avgLatencyMs * 0.75 + latencyMs * 0.25)
      prev.lastSeenAt = Date.now()
    }
  }

  getSnapshot() {
    const entries = Array.from(this.leaderboard.values()).sort(
      (a, b) => a.avgLatencyMs - b.avgLatencyMs
    )
    return {
      enabled: this.enabled,
      dailyBudgetUsd: nanoToUsd(this.dailyBudgetNano, 2),
      spentTodayUsd: nanoToUsd(this._spentTodayNano, 6),
      intervalSeconds: Math.round(this.intervalMs / 1000),
      leaders: entries.slice(0, 50),
    }
  }
}
