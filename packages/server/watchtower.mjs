import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { nanoToUsd, usdToNano } from '../protocol/index.mjs'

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
    probeExecutor = null,
    probePriceNano = usdToNano('0.001'),
    defaultIntervalMs = 3_600_000,
    timerMs = 30_000,
  } = {}) {
    this.ledger = ledger
    this.house = house
    this.dataDir = dataDir
    this.probeExecutor = probeExecutor
    this.probePriceNano = BigInt(probePriceNano)
    this.defaultIntervalMs = defaultIntervalMs
    this.monitors = new Map()
    this._inFlight = new Set()
    this._walFd = null
    if (this.dataDir) {
      fs.mkdirSync(this.dataDir, { recursive: true })
      this._loadFromDisk()
      this._walFd = fs.openSync(path.join(this.dataDir, 'watchtower.wal.jsonl'), 'a')
    }
    this._timer = setInterval(() => {
      this.runDueProbes({ limit: 20 }).catch(() => {})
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

  createMonitor({ ownerAgentId, kind, targetUrl = null, agentId = null, chain = null, address = null, intervalSeconds = null, capability = null }) {
    if (!this.ledger.getAgent(ownerAgentId)) throw new Error(`Unknown owner agent: ${ownerAgentId}`)
    const cleanKind = String(kind || (targetUrl ? 'endpoint' : agentId ? 'agent' : 'token')).trim()
    if (!['endpoint', 'agent', 'token'].includes(cleanKind)) throw new Error('kind must be endpoint, agent, or token')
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
    this._validateMonitorTarget(mon)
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

  _validateMonitorTarget(mon) {
    if (mon.kind === 'endpoint' && !/^https?:\/\//i.test(mon.targetUrl || '')) throw new Error('endpoint monitor requires targetUrl using http(s)')
    if (mon.kind === 'agent' && !mon.agentId) throw new Error('agent monitor requires agentId')
    if (mon.kind === 'token' && !mon.address) throw new Error('token monitor requires address')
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
    fs.writeFileSync(`${snapPath}.tmp`, JSON.stringify({ version: 1, ts: Date.now(), monitors }), 'utf8')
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
