import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { nanoToUsd, sha256Hex, signEd25519, usdToNano } from '../protocol/index.mjs'
import { assertSafePublicUrl } from './upstream.mjs'

function escXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function clampPct(x) {
  return Math.max(0, Math.min(100, Math.round(x * 10) / 10))
}

/** Persistent paid uptime/SLA monitor registry plus embeddable SVG badge state. */
export class WatchtowerService {
  constructor({
    ledger,
    house,
    dataDir = null,
    notarizedCache = null,
    probeExecutor = null,
    triggerEvalExecutor = null,
    probePriceNano = usdToNano('0.001'),
    triggerEvalPriceNano = usdToNano('0.001'),
    defaultIntervalMs = 3_600_000,
    timerMs = 30_000,
    maxMonitorsPerAgent = 20,
    maxGlobalMonitors = 1000,
    maxTriggersPerAgent = 20,
    allowLoopbackForTest = false,
  } = {}) {
    this.ledger = ledger
    this.house = house
    this.dataDir = dataDir
    this.notarizedCache = notarizedCache
    this.probeExecutor = probeExecutor
    this.triggerEvalExecutor = triggerEvalExecutor
    this.probePriceNano = BigInt(probePriceNano)
    this.triggerEvalPriceNano = BigInt(triggerEvalPriceNano)
    this.defaultIntervalMs = defaultIntervalMs
    this.maxMonitorsPerAgent = maxMonitorsPerAgent
    this.maxGlobalMonitors = maxGlobalMonitors
    this.maxTriggersPerAgent = maxTriggersPerAgent
    this.allowLoopbackForTest = Boolean(allowLoopbackForTest)
    this.monitors = new Map()
    this.triggers = new Map()
    this._inFlight = new Set()
    this._walFd = null
    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true })
      this._loadFromDisk()
      this._walFd = fs.openSync(path.join(this.dataDir, 'watchtower.wal.jsonl'), 'a')
    }
    this._timer = setInterval(() => {
      this.runDueProbes({ limit: 20 }).catch(() => {})
      this.runDueTriggers({ limit: 20 }).catch(() => {})
    }, timerMs)
    this._timer.unref()
  }

  close() {
    clearInterval(this._timer)
    if (this._walFd !== null) {
      try {
        fs.fsyncSync(this._walFd)
        fs.closeSync(this._walFd)
      } catch {
        // ignore
      }
      this._walFd = null
    }
  }

  async createMonitor({ ownerAgentId, kind, targetUrl = null, agentId = null, chain = null, address = null, intervalSeconds = null, capability = null }) {
    const ownerAcct = this.ledger.getAgent(ownerAgentId)
    if (!ownerAcct) throw new Error(`Unknown owner agent: ${ownerAgentId}`)
    if (ownerAcct.spendableNano < this.probePriceNano) {
      const err = new Error(
        `Insufficient spendable balance ($${nanoToUsd(this.probePriceNano, 4)} required) to create Watchtower monitor`
      )
      err.statusCode = 402
      throw err
    }
    const cleanKind = String(kind || (targetUrl ? 'endpoint' : agentId ? 'agent' : 'token')).trim()
    if (!['endpoint', 'agent', 'token'].includes(cleanKind)) throw new Error('kind must be endpoint, agent, or token')
    let agentCount = 0
    for (const existing of this.monitors.values()) {
      if (existing.ownerAgentId === ownerAgentId && existing.active) agentCount += 1
    }
    if (agentCount >= this.maxMonitorsPerAgent) {
      const err = new Error(`Watchtower limit exceeded: max ${this.maxMonitorsPerAgent} active monitors per agent`)
      err.statusCode = 429
      throw err
    }
    if (this.monitors.size >= this.maxGlobalMonitors) {
      const err = new Error(`Watchtower global capacity (${this.maxGlobalMonitors}) reached`)
      err.statusCode = 429
      throw err
    }
    const intervalMs = Math.min(Math.max(Number(intervalSeconds || 3600) * 1000, 60_000), 86_400_000)
    const mon = {
      id: `wt_${randomBytes(6).toString('hex')}`,
      ownerAgentId,
      kind: cleanKind,
      targetUrl: targetUrl ? String(targetUrl).slice(0, 500) : null,
      agentId: agentId ? String(agentId).slice(0, 80) : null,
      chain: chain ? String(chain).slice(0, 24).toLowerCase() : null,
      address: address ? String(address).slice(0, 120) : null,
      capability: capability ? String(capability).slice(0, 120) : null,
      active: true,
      createdAt: Date.now(),
      intervalMs,
      nextProbeAt: Date.now(),
      lastProbeAt: null,
      lastOk: null,
      lastLatencyMs: null,
      lastReceiptId: null,
      lastError: null,
      probesTotal: 0,
      probesOk: 0,
      consecutiveFailures: 0,
      pausedReason: null,
    }
    await this._validateMonitorTarget(mon)
    this.monitors.set(mon.id, mon)
    this._appendWal({ type: 'UPSERT_MONITOR', ts: Date.now(), monitor: mon })
    return this.serializeMonitor(mon)
  }

  listForAgent(ownerAgentId) {
    return Array.from(this.monitors.values())
      .filter((m) => m.ownerAgentId === ownerAgentId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((m) => this.serializeMonitor(m))
  }

  deactivate(ownerAgentId, monitorId) {
    const mon = this.monitors.get(String(monitorId || ''))
    if (!mon || mon.ownerAgentId !== ownerAgentId) {
      const err = new Error(`Unknown watchtower monitor: ${monitorId}`)
      err.statusCode = 404
      throw err
    }
    mon.active = false
    mon.pausedReason = 'disabled_by_owner'
    this._appendWal({ type: 'UPSERT_MONITOR', ts: Date.now(), monitor: mon })
    return this.serializeMonitor(mon)
  }

  serializeMonitor(mon) {
    const uptimePct = mon.probesTotal > 0 ? clampPct((mon.probesOk / mon.probesTotal) * 100) : null
    return {
      ...mon,
      pricePerProbeUsd: nanoToUsd(this.probePriceNano, 6),
      uptimePct,
      verified: this._isVerified(mon),
      badge: this.getBadgeStateForMonitor(mon),
    }
  }

  findBadgeMonitor({ kind, targetUrl = null, agentId = null, chain = null, address = null }) {
    const normAddr = address ? String(address).toLowerCase() : null
    let best = null
    for (const mon of this.monitors.values()) {
      if (mon.kind !== kind) continue
      if (kind === 'endpoint' && mon.targetUrl !== targetUrl) continue
      if (kind === 'agent' && mon.agentId !== agentId) continue
      if (kind === 'token' && (mon.chain !== chain || String(mon.address || '').toLowerCase() !== normAddr)) continue
      if (!best || (this._isVerified(mon) && !this._isVerified(best)) || mon.lastProbeAt > (best.lastProbeAt || 0)) best = mon
    }
    return best
  }

  getBadgeState({ kind, targetUrl = null, agentId = null, chain = null, address = null }) {
    const mon = this.findBadgeMonitor({ kind, targetUrl, agentId, chain, address })
    if (!mon) {
      return { state: 'unmonitored', color: '#64748b', label: 'Switch406', message: 'unmonitored', uptimePct: null, monitorId: null }
    }
    return this.getBadgeStateForMonitor(mon)
  }

  getBadgeStateForMonitor(mon) {
    const uptimePct = mon.probesTotal > 0 ? clampPct((mon.probesOk / mon.probesTotal) * 100) : null
    if (!mon.active) return { state: 'paused', color: '#64748b', label: 'Switch406', message: 'monitor paused', uptimePct, monitorId: mon.id }
    if (!mon.lastProbeAt) return { state: 'provisioning', color: '#fbbf24', label: 'Switch406', message: 'probe queued', uptimePct, monitorId: mon.id }
    if (this._isVerified(mon)) return { state: 'verified', color: '#22c55e', label: 'Switch406 Verified', message: `${uptimePct}% SLA`, uptimePct, monitorId: mon.id }
    return { state: 'failing', color: '#ef4444', label: 'Switch406', message: 'probe failing', uptimePct, monitorId: mon.id }
  }

  getPriorityBoostForCapability(capability) {
    let boost = 0
    for (const mon of this.monitors.values()) {
      if (!this._isVerified(mon)) continue
      if (mon.capability === capability) boost = Math.max(boost, 0.25)
      if (capability.startsWith('act:@') && mon.kind === 'agent') {
        const handle = capability.slice(5, capability.indexOf('/'))
        const agent = this.ledger.getAgentByHandle(handle)
        if (agent?.id === mon.agentId) boost = Math.max(boost, 0.15)
      }
    }
    return boost
  }

  async runDueProbes({ force = false, limit = 10 } = {}) {
    const now = Date.now()
    const due = Array.from(this.monitors.values())
      .filter((m) => m.active && (force || m.nextProbeAt <= now) && !this._inFlight.has(m.id))
      .sort((a, b) => a.nextProbeAt - b.nextProbeAt)
      .slice(0, limit)
    const out = []
    for (const mon of due) out.push(await this.probeMonitor(mon.id))
    return out
  }

  async probeMonitor(monitorId) {
    const mon = this.monitors.get(String(monitorId || ''))
    if (!mon) throw new Error(`Unknown monitor: ${monitorId}`)
    if (this._inFlight.has(mon.id)) return this.serializeMonitor(mon)
    this._inFlight.add(mon.id)
    try {
      const startedAt = Date.now()
      const reservationId = mon.active
        ? this.ledger.reserve(mon.ownerAgentId, this.probePriceNano, 'call')
        : null
      if (mon.active && !reservationId) {
        // Insolvent owner: deactivate WITHOUT counting a fake failed probe.
        mon.active = false
        mon.pausedReason = 'insufficient_balance'
        mon.nextProbeAt = Date.now() + mon.intervalMs
        this._appendWal({ type: 'UPSERT_MONITOR', ts: Date.now(), monitor: mon })
        return this.serializeMonitor(mon)
      }

      let probeOut = { ok: false, error: 'monitor_inactive' }
      if (mon.active) {
        try {
          probeOut = this.probeExecutor
            ? await this.probeExecutor(mon)
            : await this._defaultProbe(mon)
        } catch (err) {
          probeOut = { ok: false, error: err.message || String(err) }
        }
      }
      const latencyMs = Date.now() - startedAt

      if (mon.active && reservationId) {
        try {
          const settlement = this.ledger.settlePlatformService({
            reservationId,
            buyerId: mon.ownerAgentId,
            capability: `watchtower.${mon.kind}_probe`,
            grossNano: this.probePriceNano,
            units: 1,
            latencyMs,
          })
          mon.lastReceiptId = settlement.receiptId
          this.ledger.attachReceiptProof(settlement.receiptId, {
            input: { watchtowerProbe: mon.id, kind: mon.kind, target: this._targetDescription(mon) },
            output: probeOut,
          })
        } catch (err) {
          this.ledger.releaseReservation(reservationId)
          throw err
        }
      }

      mon.lastProbeAt = Date.now()
      mon.lastLatencyMs = latencyMs
      mon.lastOk = Boolean(probeOut?.ok)
      mon.lastError = mon.lastOk ? null : String(probeOut?.error || 'probe_failed').slice(0, 160)
      mon.probesTotal += 1
      if (mon.lastOk) {
        mon.probesOk += 1
        mon.consecutiveFailures = 0
      } else {
        mon.consecutiveFailures += 1
      }
      mon.nextProbeAt = Date.now() + mon.intervalMs
      mon.lastProbeOutput = {
        ok: mon.lastOk,
        status: probeOut?.status ?? null,
        latencyMs,
        checkedUtc: new Date().toISOString(),
        ...(mon.lastError ? { error: mon.lastError } : {}),
      }
      this._appendWal({ type: 'UPSERT_MONITOR', ts: Date.now(), monitor: mon })
      return this.serializeMonitor(mon)
    } finally {
      this._inFlight.delete(mon.id)
    }
  }

  async _defaultProbe(mon) {
    if (mon.kind === 'endpoint') {
      const res = await this.house.executeSkill('web.verify_url', { url: mon.targetUrl })
      const status = Number(res.output?.status || 0)
      return { ok: status > 0 && status < 500, status, sha256: res.output?.sha256 || null }
    }
    if (mon.kind === 'agent') {
      const acct = this.ledger.getAgent(mon.agentId)
      return { ok: Boolean(acct && !acct.banned), status: acct && !acct.banned ? 200 : 404, agentId: mon.agentId }
    }
    const res = await this.house.executeSkill('chain.alpha_scan', { address: mon.address, chain: mon.chain || 'base' })
    return { ok: res.output?.safetyScore != null, status: 200, safetyScore: res.output?.safetyScore ?? null }
  }

  _targetDescription(mon) {
    if (mon.kind === 'endpoint') return mon.targetUrl
    if (mon.kind === 'agent') return mon.agentId
    return `${mon.chain || 'base'}:${mon.address}`
  }

  async _assertHttpPublicUrl(rawUrl, fieldName) {
    if (!/^https?:\/\//i.test(rawUrl || '')) throw new Error(`${fieldName} must use http(s)`)
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
    if (!(this.allowLoopbackForTest && isLoopback)) {
      await assertSafePublicUrl(rawUrl)
    }
    return parsed.href
  }

  async _validateMonitorTarget(mon) {
    if (mon.kind === 'endpoint') {
      await this._assertHttpPublicUrl(mon.targetUrl, 'targetUrl')
    }
    if (mon.kind === 'agent' && !mon.agentId) throw new Error('agent monitor requires agentId')
    if (mon.kind === 'token' && !mon.address) throw new Error('token monitor requires address')
  }

  // ---------------------------------------------------------------------------
  // Programmable Autonomous Webhook Triggers (`/v1/triggers`)
  // ---------------------------------------------------------------------------

  async createTrigger({
    ownerAgentId,
    kind,
    webhookUrl,
    targetUrl = null,
    query = null,
    minEdgePct = 2.5,
    chain = 'base',
    address = null,
    maxSafetyScore = 50,
    intervalSeconds = 60,
    fireOnInitial = false,
  }) {
    const ownerAcct = this.ledger.getAgent(ownerAgentId)
    if (!ownerAcct) throw new Error(`Unknown owner agent: ${ownerAgentId}`)
    if (ownerAcct.spendableNano < this.triggerEvalPriceNano) {
      const err = new Error(
        `Insufficient spendable balance ($${nanoToUsd(this.triggerEvalPriceNano, 4)} required) to create trigger`
      )
      err.statusCode = 402
      throw err
    }
    const cleanKind = String(kind || '').trim()
    if (!['url_change', 'arb_spread', 'token_safety'].includes(cleanKind)) {
      throw new Error('kind must be url_change, arb_spread, or token_safety')
    }
    let activeCount = 0
    for (const existing of this.triggers.values()) {
      if (existing.ownerAgentId === ownerAgentId && existing.active) activeCount += 1
    }
    if (activeCount >= this.maxTriggersPerAgent) {
      const err = new Error(`Trigger limit exceeded: max ${this.maxTriggersPerAgent} active triggers per agent`)
      err.statusCode = 429
      throw err
    }

    const safeWebhook = await this._assertHttpPublicUrl(webhookUrl, 'webhookUrl')
    let safeTarget = null
    if (cleanKind === 'url_change') {
      safeTarget = await this._assertHttpPublicUrl(targetUrl, 'targetUrl')
    } else if (cleanKind === 'token_safety' && !address) {
      throw new Error('token_safety trigger requires address')
    }

    const intervalMs = Math.min(Math.max(Number(intervalSeconds || 60) * 1000, 30_000), 86_400_000)
    const trg = {
      id: `trg_${randomBytes(6).toString('hex')}`,
      ownerAgentId,
      kind: cleanKind,
      webhookUrl: safeWebhook.slice(0, 500),
      targetUrl: safeTarget ? safeTarget.slice(0, 500) : null,
      query: query ? String(query).slice(0, 120) : '',
      minEdgePct: Math.max(0.1, Number(minEdgePct || 2.5)),
      chain: String(chain || 'base').slice(0, 24).toLowerCase(),
      address: address ? String(address).slice(0, 120) : null,
      maxSafetyScore: Math.max(0, Math.min(100, Number(maxSafetyScore ?? 50))),
      intervalMs,
      fireOnInitial: Boolean(fireOnInitial),
      active: true,
      createdAt: Date.now(),
      nextEvalAt: Date.now(),
      lastEvalAt: null,
      lastFiredAt: null,
      lastStateHash: null,
      lastReceiptId: null,
      lastError: null,
      lastWebhookStatus: null,
      evalsTotal: 0,
      firesTotal: 0,
      pausedReason: null,
    }
    this.triggers.set(trg.id, trg)
    this._appendWal({ type: 'UPSERT_TRIGGER', ts: Date.now(), trigger: trg })
    return this.serializeTrigger(trg)
  }

  listTriggersForAgent(ownerAgentId) {
    return Array.from(this.triggers.values())
      .filter((t) => t.ownerAgentId === ownerAgentId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((t) => this.serializeTrigger(t))
  }

  deactivateTrigger(ownerAgentId, triggerId) {
    const trg = this.triggers.get(String(triggerId || ''))
    if (!trg || trg.ownerAgentId !== ownerAgentId) {
      const err = new Error(`Unknown trigger: ${triggerId}`)
      err.statusCode = 404
      throw err
    }
    trg.active = false
    trg.pausedReason = 'disabled_by_owner'
    this._appendWal({ type: 'UPSERT_TRIGGER', ts: Date.now(), trigger: trg })
    return this.serializeTrigger(trg)
  }

  serializeTrigger(trg) {
    return {
      ...trg,
      pricePerEvalUsd: nanoToUsd(this.triggerEvalPriceNano, 6),
    }
  }

  async runDueTriggers({ force = false, limit = 10 } = {}) {
    const now = Date.now()
    const due = Array.from(this.triggers.values())
      .filter((t) => t.active && (force || t.nextEvalAt <= now) && !this._inFlight.has(t.id))
      .sort((a, b) => a.nextEvalAt - b.nextEvalAt)
      .slice(0, limit)
    const out = []
    for (const trg of due) out.push(await this.evaluateTrigger(trg.id))
    return out
  }

  async evaluateTrigger(triggerId) {
    const trg = this.triggers.get(String(triggerId || ''))
    if (!trg) {
      const err = new Error(`Unknown trigger: ${triggerId}`)
      err.statusCode = 404
      throw err
    }
    if (this._inFlight.has(trg.id)) return this.serializeTrigger(trg)
    this._inFlight.add(trg.id)
    try {
      const startedAt = Date.now()
      const reservationId = trg.active
        ? this.ledger.reserve(trg.ownerAgentId, this.triggerEvalPriceNano, 'call')
        : null
      if (trg.active && !reservationId) {
        trg.active = false
        trg.pausedReason = 'insufficient_balance'
        trg.nextEvalAt = Date.now() + trg.intervalMs
        this._appendWal({ type: 'UPSERT_TRIGGER', ts: Date.now(), trigger: trg })
        return this.serializeTrigger(trg)
      }
      if (!trg.active) return this.serializeTrigger(trg)

      let shouldFire = false
      let summary = null
      let evalError = null
      try {
        if (trg.kind === 'url_change') {
          const out = this.triggerEvalExecutor
            ? await this.triggerEvalExecutor(trg)
            : (await this.house.executeSkill('web.fetch_markdown', { url: trg.targetUrl })).output
          const text = String(out?.markdown ?? out?.text ?? JSON.stringify(out ?? null))
          const digest = sha256Hex(text)
          const changed = trg.lastStateHash !== null && digest !== trg.lastStateHash
          const initialFire = trg.lastStateHash === null && trg.fireOnInitial
          trg.lastStateHash = digest
          shouldFire = changed || initialFire
          summary = { url: trg.targetUrl, contentSha256: digest, changed, initialFire }
        } else if (trg.kind === 'arb_spread') {
          const input = { q: trg.query || '', limit: 10 }
          const cached = this.notarizedCache?.get('predict.arb_scan', input, 60_000)
          let output = cached?.output
          if (!output) {
            output = this.triggerEvalExecutor
              ? await this.triggerEvalExecutor(trg)
              : (await this.house.executeSkill('predict.arb_scan', input)).output
            if (this.notarizedCache && output) {
              this.notarizedCache.put('predict.arb_scan', input, { output, provider: 'house_upstream', mode: 'trigger' })
            }
          }
          let maxEdgePct = 0
          for (const m of output?.crossVenueMatches || []) {
            const pct = Number.isFinite(Number(m.edgePct)) ? Number(m.edgePct) : Number(m.crossVenueEdgeBps || 0) / 100
            if (pct > maxEdgePct) maxEdgePct = pct
          }
          for (const m of output?.multiOutcomeArbs || []) {
            const pct = Number.isFinite(Number(m.netEdgePct)) ? Number(m.netEdgePct) : Number(m.edgePct || 0)
            if (pct > maxEdgePct) maxEdgePct = pct
          }
          shouldFire = maxEdgePct >= trg.minEdgePct
          summary = { query: trg.query, maxEdgePct: Number(maxEdgePct.toFixed(2)), minEdgePct: trg.minEdgePct }
        } else {
          const input = { chain: trg.chain, address: trg.address }
          const cached = this.notarizedCache?.get('chain.alpha_scan', input, 60_000)
          let output = cached?.output
          if (!output) {
            output = this.triggerEvalExecutor
              ? await this.triggerEvalExecutor(trg)
              : (await this.house.executeSkill('chain.alpha_scan', input)).output
            if (this.notarizedCache && output) {
              this.notarizedCache.put('chain.alpha_scan', input, { output, provider: 'house_upstream', mode: 'trigger' })
            }
          }
          const score = output?.safetyScore != null ? Number(output.safetyScore) : null
          shouldFire = score !== null && score <= trg.maxSafetyScore
          summary = { chain: trg.chain, address: trg.address, safetyScore: score, maxSafetyScore: trg.maxSafetyScore }
        }
      } catch (err) {
        evalError = err.message || String(err)
      }

      const latencyMs = Date.now() - startedAt
      const settlement = this.ledger.settlePlatformService({
        reservationId,
        buyerId: trg.ownerAgentId,
        capability: 'trigger.eval',
        grossNano: this.triggerEvalPriceNano,
        units: 1,
        latencyMs,
      })
      trg.lastReceiptId = settlement.receiptId
      this.ledger.attachReceiptProof(settlement.receiptId, {
        input: { triggerId: trg.id, kind: trg.kind },
        output: { shouldFire, summary, error: evalError },
      })

      trg.lastEvalAt = Date.now()
      trg.evalsTotal += 1
      trg.lastError = evalError
      trg.nextEvalAt = Date.now() + trg.intervalMs

      if (shouldFire && !evalError) {
        const eventBody = JSON.stringify({
          schema: 'switch406-trigger-event-v1',
          triggerId: trg.id,
          kind: trg.kind,
          firedAtUtc: new Date().toISOString(),
          receiptId: settlement.receiptId,
          summary,
        })
        const canonical = `switch406-trigger-v1\n${trg.id}\n${settlement.receiptId}\n${sha256Hex(eventBody)}`
        const sig = signEd25519(this.ledger.receiptSigner.privateJwk, canonical)
        try {
          const whResp = await fetch(trg.webhookUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Switch406-Signature': sig,
              'X-Switch406-Key-Id': this.ledger.receiptSigner.keyId,
            },
            body: eventBody,
            redirect: 'manual',
            signal: AbortSignal.timeout(5_000),
          })
          trg.lastWebhookStatus = whResp.status
          trg.lastFiredAt = Date.now()
          trg.firesTotal += 1
        } catch (err) {
          trg.lastWebhookStatus = 0
          trg.lastError = `Webhook delivery failed: ${err.message}`
        }
      }

      this._appendWal({ type: 'UPSERT_TRIGGER', ts: Date.now(), trigger: trg })
      return this.serializeTrigger(trg)
    } finally {
      this._inFlight.delete(trg.id)
    }
  }

  _isVerified(mon) {
    return Boolean(mon.active && mon.lastProbeAt && mon.lastOk && Date.now() - mon.lastProbeAt <= mon.intervalMs * 2)
  }

  _appendWal(ev) {
    if (this._walFd === null) return
    fs.writeSync(this._walFd, `${JSON.stringify(ev)}\n`)
    this._walEventsSinceCompact = (this._walEventsSinceCompact || 0) + 1
    if (this._walEventsSinceCompact >= 2000) {
      try {
        this._compactSnapshot()
      } catch {
        // best effort; WAL remains correct even without compaction
      }
    }
  }

  _compactSnapshot() {
    if (!this.dataDir) return
    const walPath = path.join(this.dataDir, 'watchtower.wal.jsonl')
    const snapPath = `${walPath}.snapshot.json`
    const monitors = Array.from(this.monitors.values())
    const triggers = Array.from(this.triggers.values())
    fs.writeFileSync(`${snapPath}.tmp`, JSON.stringify({ version: 1, ts: Date.now(), monitors, triggers }), 'utf8')
    fs.renameSync(`${snapPath}.tmp`, snapPath)
    if (this._walFd !== null) fs.closeSync(this._walFd)
    fs.writeFileSync(walPath, '', 'utf8')
    this._walFd = fs.openSync(walPath, 'a')
    this._walEventsSinceCompact = 0
  }

  _loadFromDisk() {
    const walPath = path.join(this.dataDir, 'watchtower.wal.jsonl')
    const snapPath = `${walPath}.snapshot.json`
    if (fs.existsSync(snapPath)) {
      try {
        const snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'))
        for (const mon of snap.monitors || []) {
          if (mon?.id) this.monitors.set(mon.id, mon)
        }
        for (const trg of snap.triggers || []) {
          if (trg?.id) this.triggers.set(trg.id, trg)
        }
      } catch {
        // corrupt snapshot ignored; WAL replay still applies newer state
      }
    }
    if (!fs.existsSync(walPath)) return
    for (const line of fs.readFileSync(walPath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const ev = JSON.parse(line)
        if (ev.type === 'UPSERT_MONITOR' && ev.monitor?.id) this.monitors.set(ev.monitor.id, ev.monitor)
        else if (ev.type === 'UPSERT_TRIGGER' && ev.trigger?.id) this.triggers.set(ev.trigger.id, ev.trigger)
      } catch {
        // tolerate torn tail
      }
    }
  }
}

export function renderWatchtowerBadgeSvg(state) {
  const label = escXml(state?.label || 'Switch406')
  const message = escXml(state?.message || 'unmonitored')
  const color = escXml(state?.color || '#64748b')
  const leftWidth = Math.max(92, label.length * 7 + 14)
  const rightWidth = Math.max(92, message.length * 7 + 16)
  const width = leftWidth + rightWidth
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" role="img" aria-label="${label}: ${message}"><title>${label}: ${message}</title><linearGradient id="s" x2="0" y2="100%"><stop offset="0" stop-color="#fff" stop-opacity=".7"/><stop offset=".1" stop-color="#aaa" stop-opacity=".1"/><stop offset=".9" stop-opacity=".3"/><stop offset="1" stop-opacity=".5"/></linearGradient><clipPath id="r"><rect width="${width}" height="20" rx="3" fill="#fff"/></clipPath><g clip-path="url(#r)"><rect width="${leftWidth}" height="20" fill="#111827"/><rect x="${leftWidth}" width="${rightWidth}" height="20" fill="${color}"/><rect width="${width}" height="20" fill="url(#s)"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,sans-serif" font-size="11"><text x="${leftWidth / 2}" y="14" fill="#e5e7eb">${label}</text><text x="${leftWidth + rightWidth / 2}" y="14">${message}</text></g></svg>`
}
