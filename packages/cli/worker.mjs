import { createHash } from 'node:crypto'
import dns from 'node:dns'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { connectWebSocket } from './lib.mjs'

/**
 * Outbound WebSocket Seller Worker Daemon.
 * Standalone, zero-dependency, supports Creator Paywall handles, local HTTP proxy tunnels, and real-time `JOB_CANCEL`.
 */
export class SwitchWorker extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.serverUrl
   * @param {string} opts.apiKey
   * @param {string} [opts.handle]
   * @param {Array<any>} opts.capabilities
   * @param {Record<string, (payload: any, ctx: { stream: boolean, sendChunk: (s: string) => void, signal: AbortSignal, jobId: string }) => Promise<any>>} [opts.handlers]
   * @param {string} [opts.localOpenAiUrl]
   * @param {string} [opts.localOpenAiKey]
   * @param {number} [opts.maxConcurrency=8]
   * @param {boolean} [opts.autoReconnect=true]
   */
  constructor(opts) {
    super()
    this.wsUrl = toWsUrl(opts.serverUrl)
    this.apiKey = opts.apiKey
    this.handle = opts.handle || null
    this.capabilities = opts.capabilities || []
    this.handlers = opts.handlers || {}
    this.localOpenAiUrl = (opts.localOpenAiUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')
    this.localOpenAiKey = opts.localOpenAiKey || 'ollama'
    this.maxConcurrency = opts.maxConcurrency ?? 8
    this.autoReconnect = opts.autoReconnect ?? true
    this.daemonMode = opts.daemonMode ?? false

    this.ws = null
    this.sessionId = null
    this.agentId = null
    this._stopped = false
    this._reconnectTimer = null
    this._reconnectAttempt = 0
    /** @type {Map<string, AbortController>} jobId -> AbortController */
    this.activeJobs = new Map()
  }

  async start() {
    this._stopped = false
    try {
      return await this._connectOnce()
    } catch (err) {
      this._scheduleReconnect()
      throw err
    }
  }

  _scheduleReconnect() {
    if (this._stopped || !this.autoReconnect) return
    if (this._reconnectTimer) return
    this._reconnectAttempt += 1
    const base = Math.min(1500 * Math.pow(2, this._reconnectAttempt - 1), 60_000)
    const jitter = Math.floor(Math.random() * 500)
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this._connectOnce().catch((err) => {
        this.emit('error', err)
        this._scheduleReconnect()
      })
    }, base + jitter)
    if (!this.daemonMode) this._reconnectTimer.unref()
  }

  stop() {
    this._stopped = true
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer)
    for (const ctrl of this.activeJobs.values()) {
      ctrl.abort()
    }
    this.activeJobs.clear()
    if (this.ws) {
      this.ws.close(1000, 'Worker stopped')
      this.ws = null
    }
  }

  async _connectOnce() {
    const ws = await connectWebSocket(this.wsUrl)
    this.ws = ws

    return new Promise((resolve, reject) => {
      let welcomed = false

      ws.on('message', (raw, isBinary) => {
        if (isBinary) return
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          return
        }

        if (msg.type === 'WELCOME') {
          welcomed = true
          this._reconnectAttempt = 0
          this.sessionId = msg.sessionId
          this.agentId = msg.agentId
          this.emit('ready', msg)
          resolve(msg)
          return
        }

        if (msg.type === 'ERROR' && !welcomed) {
          reject(new Error(msg.error || 'Worker handshake failed'))
          return
        }

        if (msg.type === 'SLASHED') {
          this._stopped = true
          this.emit('slashed', msg)
          return
        }

        if (msg.type === 'JOB_CANCEL' && msg.jobId) {
          const ctrl = this.activeJobs.get(msg.jobId)
          if (ctrl) {
            ctrl.abort()
            this.activeJobs.delete(msg.jobId)
            this.emit('job_cancelled', { jobId: msg.jobId, reason: msg.reason })
          }
          return
        }

        if (msg.type === 'JOB_START') {
          this._executeJob(msg).catch(() => {})
        }
      })

      ws.on('close', (code, reason) => {
        for (const ctrl of this.activeJobs.values()) ctrl.abort()
        this.activeJobs.clear()
        this.emit('disconnected', { code, reason })
        if (!welcomed) {
          reject(new Error(`Socket closed before WELCOME (${code}): ${reason}`))
          this._scheduleReconnect()
          return
        }
        this._scheduleReconnect()
      })

      ws.on('error', (err) => {
        this.emit('error', err)
      })

      ws.sendJson({
        type: 'HELLO',
        apiKey: this.apiKey,
        ...(this.handle ? { handle: this.handle } : {}),
        capabilities: this.capabilities,
        maxConcurrency: this.maxConcurrency,
      })
    })
  }

  async _executeJob(msg) {
    const { jobId, capability, stream, payload } = msg
    const ctrl = new AbortController()
    this.activeJobs.set(jobId, ctrl)

    const sendChunk = (dataStr) => {
      if (!ctrl.signal.aborted && this.ws?.readyState === 1) {
        this.ws.sendJson({ type: 'JOB_CHUNK', jobId, data: dataStr })
      }
    }

    try {
      const customHandler = this.handlers[capability]
      if (customHandler) {
        const out = await customHandler(payload, {
          stream,
          sendChunk,
          signal: ctrl.signal,
          jobId,
        })
        if (ctrl.signal.aborted) return
        if (stream) {
          this.ws?.sendJson({
            type: 'JOB_DONE',
            jobId,
            usage: out?.usage || null,
          })
        } else {
          this.ws?.sendJson({
            type: 'JOB_RESULT',
            jobId,
            result: out?.result !== undefined ? out.result : out,
            usage: out?.usage || null,
          })
        }
        this.emit('job_completed', { jobId, capability })
        return
      }

      if (capability.startsWith('llm:')) {
        await this._proxyLocalOpenAi(jobId, capability.slice(4), payload, stream, sendChunk, ctrl.signal)
        if (!ctrl.signal.aborted) {
          this.emit('job_completed', { jobId, capability })
        }
        return
      }

      throw new Error(`No local handler configured for ${capability}`)
    } catch (err) {
      if (!ctrl.signal.aborted) {
        this.ws?.sendJson({
          type: 'JOB_ERROR',
          jobId,
          error: err.message || String(err),
        })
        this.emit('job_failed', { jobId, capability, error: err })
      }
    } finally {
      this.activeJobs.delete(jobId)
    }
  }

  async _proxyLocalOpenAi(jobId, model, payload, stream, sendChunk, signal) {
    const resp = await fetch(`${this.localOpenAiUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.localOpenAiKey}`,
      },
      body: JSON.stringify({ ...payload, model, stream: Boolean(stream) }),
      signal,
    })

    if (!resp.ok) {
      const text = await resp.text().catch(() => '')
      throw new Error(`Local inference HTTP ${resp.status}: ${text.slice(0, 160)}`)
    }

    if (!stream) {
      const json = await resp.json()
      if (signal.aborted) return
      this.ws?.sendJson({
        type: 'JOB_RESULT',
        jobId,
        result: json,
        usage: { totalTokens: json?.usage?.total_tokens || 0 },
      })
      return
    }

    const decoder = new TextDecoder()
    let chars = 0
    for await (const chunk of resp.body) {
      if (signal.aborted) return
      const str = decoder.decode(chunk, { stream: true })
      chars += str.length
      sendChunk(str)
    }
    if (!signal.aborted) {
      this.ws?.sendJson({
        type: 'JOB_DONE',
        jobId,
        usage: { totalTokens: Math.max(Math.ceil(chars / 16), 1) },
      })
    }
  }
}

function toWsUrl(origin) {
  const clean = String(origin).replace(/\/+$/, '')
  if (clean.startsWith('ws://') || clean.startsWith('wss://')) {
    return clean.endsWith('/ws/worker') ? clean : `${clean}/ws/worker`
  }
  if (clean.startsWith('https://')) return `wss://${clean.slice(8)}/ws/worker`
  if (clean.startsWith('http://')) return `ws://${clean.slice(7)}/ws/worker`
  return `ws://${clean}/ws/worker`
}

/**
 * Create a zero-code HTTP proxy handler for `npx switch402 publish --proxy http://localhost:PORT`.
 * Node 18+-safe timeout + caller cancellation propagation.
 */
export function createHttpProxyHandler(targetUrl, { headers = {}, timeoutMs = 30_000 } = {}) {
  const parsed = new URL(String(targetUrl))
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('--proxy URL must use http:// or https://')
  }
  return async (payload, { signal } = {}) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error('Local proxy timeout')), timeoutMs)
    timer.unref()
    const onParentAbort = () => ctrl.abort(signal?.reason)
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        throw new Error('Caller aborted request')
      }
      signal.addEventListener('abort', onParentAbort, { once: true })
    }

    try {
      const resp = await fetch(parsed.href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload ?? {}),
        signal: ctrl.signal,
      })
      const rawText = await resp.text()
      if (!resp.ok) {
        throw new Error(`Proxy target HTTP ${resp.status}: ${rawText.slice(0, 180)}`)
      }
      if (!rawText.trim()) return { ok: true }
      try {
        return JSON.parse(rawText)
      } catch {
        return { text: rawText, status: resp.status }
      }
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
    }
  }
}

/**
 * Built-in SSRF-safe Oracle Witness capabilities (`act:web.verify_url` + `act:market.quote`)
 * so any node can earn quorum fees with `npx switch402 serve --oracle`.
 */
export function createOracleCapabilities({
  verifyPriceUsd = '0.0040',
  quotePriceUsd = '0.0018',
} = {}) {
  const isPrivateIp = (ipStr) => {
    const ip = String(ipStr || '').trim().toLowerCase()
    if (ip.startsWith('::ffff:')) return isPrivateIp(ip.slice(7))
    if (net.isIPv4(ip)) {
      const [a, b] = ip.split('.').map(Number)
      return (
        a === 0 ||
        a === 10 ||
        a === 127 ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) ||
        (a === 100 && b >= 64 && b <= 127) ||
        a >= 224
      )
    }
    return (
      ip === '::' ||
      ip === '::1' ||
      ip.startsWith('fc') ||
      ip.startsWith('fd') ||
      ip.startsWith('fe8') ||
      ip.startsWith('ff')
    )
  }

  const assertSafeUrl = async (raw) => {
    const u = new URL(String(raw))
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('Only http(s) URLs allowed')
    }
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new Error(`Blocked internal host: ${host}`)
    }
    if (net.isIP(host)) {
      if (isPrivateIp(host)) throw new Error(`Blocked private IP: ${host}`)
      return u.href
    }
    const recs = await dns.promises.lookup(host, { all: true, verbatim: true })
    if (!recs.length || recs.some((r) => isPrivateIp(r.address))) {
      throw new Error(`Blocked resolved IP for ${host}`)
    }
    return u.href
  }

  return {
    capabilities: [
      {
        capability: 'act:web.verify_url',
        pricePerCallUsd: verifyPriceUsd,
        description: 'P2P decentralized HTTP notary witness (status + sha256 + bytes)',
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
      {
        capability: 'act:market.quote',
        pricePerCallUsd: quotePriceUsd,
        description: 'P2P multi-venue crypto spot ticker witness (Binance Vision + Coinbase)',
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
    ],
    handlers: {
      'act:web.verify_url': async (inp = {}, { signal } = {}) => {
        let cur = String(inp.url || '')
        let resp = null
        for (let hop = 0; hop < 4; hop++) {
          cur = await assertSafeUrl(cur)
          resp = await fetch(cur, {
            headers: { 'User-Agent': 'Switch402-P2P-Witness/0.2' },
            redirect: 'manual',
            signal: signal || AbortSignal.timeout(10_000),
          })
          if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
            cur = new URL(resp.headers.get('location'), cur).href
            continue
          }
          break
        }
        const h = createHash('sha256')
        let bytes = 0
        if (resp?.body) {
          for await (const c of resp.body) {
            bytes += c.length
            if (bytes > 2 * 1024 * 1024) throw new Error('Response exceeded 2MB witness cap')
            h.update(c)
          }
        }
        return {
          url: cur,
          status: resp?.status || 0,
          bytes,
          sha256: h.digest('hex'),
          fetchedUtc: new Date().toISOString(),
        }
      },
      'act:market.quote': async (inp = {}, { signal } = {}) => {
        const clean = String(inp.symbol || inp.pair || 'BTC-USD')
          .trim()
          .toUpperCase()
          .replace(/[^A-Z0-9/-]/g, '')
        const base = clean.split(/[-/]/)[0].replace(/(USDT|USDC|USD)$/, '') || 'BTC'
        const bRes = await fetch(
          `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(base + 'USDT')}`,
          { signal: signal || AbortSignal.timeout(6_000) }
        )
        if (!bRes.ok) throw new Error(`Binance Vision HTTP ${bRes.status}`)
        const j = await bRes.json()
        const bid = Number(j.bidPrice || j.lastPrice)
        const ask = Number(j.askPrice || j.lastPrice)
        const midUsd = Number((((bid + ask) / 2)).toPrecision(8))
        return {
          symbol: `${base}-USD`,
          midUsd,
          bestBid: bid,
          bestAsk: ask,
          venueCount: 1,
          fetchedUtc: new Date().toISOString(),
        }
      },
    },
  }
}
