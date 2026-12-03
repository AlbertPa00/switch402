import { nanoToUsd, signEd25519, usdToNano } from '../protocol/index.mjs'
import { cacheableSkillConfig, parseMaxAgeHeader } from './cache.mjs'
import { renderWatchtowerBadgeSvg } from './watchtower.mjs'

const BATCH_SKILLS = new Set(['chain.alpha_scan', 'web.fetch_markdown', 'market.quote'])
const KV_READ_PRICE_NANO = usdToNano('0.0002')
const KV_WRITE_PRICE_NANO = usdToNano('0.001')
const BATCH_SCREEN_PRICE_NANO = usdToNano('0.001')

function cachedPriceNano(house, skill) {
  const full = house.estimateHouseBuyerNano(skill)
  return (full + 1n) / 2n
}

function getPathValue(obj, path) {
  let cur = obj
  for (const part of String(path || '').split('.')) {
    if (!part) return undefined
    cur = cur?.[part]
  }
  return cur
}

function parseLiteral(raw) {
  const s = String(raw).trim()
  if (/^".*"$/.test(s) || /^'.*'$/.test(s)) return s.slice(1, -1)
  if (s === 'true') return true
  if (s === 'false') return false
  if (s === 'null') return null
  const n = Number(s)
  return Number.isFinite(n) ? n : s
}

export function parseBatchFilter(expr) {
  if (expr === undefined || expr === null || expr === '') return null
  if (typeof expr === 'object') {
    if (expr.path && expr.op) return { path: String(expr.path), op: String(expr.op), value: expr.value }
    const key = Object.keys(expr)[0]
    const val = key ? expr[key] : null
    if (key && val && typeof val === 'object') {
      const opKey = Object.keys(val)[0]
      const opMap = { gte: '>=', gt: '>', lte: '<=', lt: '<', eq: '==', ne: '!=' }
      if (opMap[opKey]) return { path: key, op: opMap[opKey], value: val[opKey] }
    }
    throw new Error('onlyFullChargeWhere must be a string like "safetyScore >= 70" or {path,op,value}')
  }
  const m = String(expr).trim().match(/^([A-Za-z0-9_.-]+)\s*(>=|<=|==|!=|>|<)\s*(.+)$/)
  if (!m) throw new Error('Invalid onlyFullChargeWhere filter; use e.g. "safetyScore >= 70"')
  return { path: m[1], op: m[2], value: parseLiteral(m[3]) }
}

export function evaluateBatchFilter(filter, output) {
  if (!filter) return true
  const left = getPathValue(output, filter.path)
  const right = filter.value
  switch (filter.op) {
    case '>=': return Number(left) >= Number(right)
    case '<=': return Number(left) <= Number(right)
    case '>': return Number(left) > Number(right)
    case '<': return Number(left) < Number(right)
    case '==': return left === right || String(left) === String(right)
    case '!=': return left !== right && String(left) !== String(right)
    default: return false
  }
}

function screeningProjection(skill, output = {}) {
  if (skill === 'chain.alpha_scan') {
    return {
      safetyScore: output.safetyScore ?? null,
      momentumScore: output.momentumScore ?? null,
      alphaVerdict: output.alphaVerdict ?? null,
      riskLevel: output.riskLevel ?? null,
    }
  }
  if (skill === 'web.fetch_markdown') {
    return {
      url: output.url ?? null,
      title: output.title ?? null,
      markdownChars: String(output.markdown || '').length,
    }
  }
  return {
    symbol: output.symbol ?? null,
    midUsd: output.midUsd ?? null,
    spreadBps: output.spreadBps ?? null,
    change24hPct: output.change24hPct ?? null,
  }
}

function signKvPayload(ledger, agentId, ser) {
  const canonical = [
    'switch406-kv-v1',
    agentId,
    ser.namespace,
    ser.key,
    String(ser.version),
    ser.valueSha256,
    '',
  ].join('\n')
  // expiresAt is part of the canonical payload; splice it in at the exact schema position.
  const withExpiry = canonical.replace(/\n$/, `\n${ser.expiresAt}`)
  return {
    signature: signEd25519(ledger.receiptSigner.privateJwk, withExpiry),
    canonicalMessage: withExpiry,
  }
}

async function settleZeroUpstreamCall({ req, res, helpers, ctx, pathname, method, capabilityName, reserveNano, policyCapabilities, description, input, output, latencyMs = 0 }) {
  const { ledger, payments } = ctx
  const authResult = await helpers.resolveBuyerAndReserve({
    req,
    res,
    ledger,
    payments,
    pathAndQuery: pathname,
    capabilityName,
    method,
    description,
    reserveNano,
    policyCapabilities,
  })
  if (!authResult) return null
  try {
    const settlement = ledger.settlePlatformService({
      reservationId: authResult.reservationId,
      buyerId: authResult.buyerId,
      capability: capabilityName,
      grossNano: reserveNano,
      units: 1,
      latencyMs,
    })
    ledger.attachReceiptProof(settlement.receiptId, { input, output })
    return { authResult, settlement }
  } catch (err) {
    ledger.releaseReservation(authResult.reservationId)
    throw err
  }
}

/**
 * Growth/economy routes kept outside the already-large core router:
 * x402 stream passes, KV state, batch scans, watchtower monitors, and badges.
 * Returns true when the request was handled.
 */
export async function handlePlatformRoutes(req, res, ctx, helpers) {
  const { ledger, payments, kvStore, watchtower, notarizedCache, house } = ctx
  const origin = payments.publicOrigin
  const url = new URL(req.url || '/', origin)
  const pathname = url.pathname
  const method = (req.method || 'GET').toUpperCase()
  const clientIp = helpers.getClientIp(req)

  // Keyless x402 -> prepaid ag_sub_* stream session.
  if (method === 'POST' && pathname === '/v1/sessions/x402') {
    if (!helpers.consumeIpRateWindow(ctx.publicFunnelLimits, `x402sess:${clientIp}`, 30)) {
      helpers.sendJson(res, 429, { error: 'Too many x402 session creation attempts from this IP' })
      return true
    }
    const body = await helpers.readJsonBody(req)
    const amountUsd = String(url.searchParams.get('amountUsd') || body.amountUsd || '0.25')
    const amountNum = Number(amountUsd)
    if (!Number.isFinite(amountNum) || amountNum < 0.05 || amountNum > 25) {
      helpers.sendJson(res, 400, { error: 'amountUsd must be between 0.05 and 25.00' })
      return true
    }
    const amountNano = usdToNano(amountNum.toFixed(6))
    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'x402_stream_session',
      method,
      description: `Keyless x402 stream pass: one Base USDC payment mints an ag_sub_* bearer key preloaded with $${amountNum.toFixed(2)}`,
      requiredNano: amountNano,
      inputSchema: {
        type: 'object',
        properties: {
          amountUsd: { type: 'string', description: 'Session balance in USD (default 0.25)' },
          ttlHours: { type: 'number', description: 'Session key lifetime, 1-168 hours' },
        },
      },
      inputExample: { amountUsd: '0.25', ttlHours: 24 },
    })
    const paymentSig = req.headers['payment-signature'] || req.headers['x-payment']
    if (!paymentSig) {
      helpers.sendJson(
        res,
        402,
        {
          ...challenge.body,
          sessionFlow: 'Pay this x402 challenge once; the successful response returns X-Switch402-Session-Key plus sessionKey for zero-latency bearer calls.',
        },
        challenge.headers
      )
      return true
    }

    const credit = await payments.verifyAndCreditX402({
      paymentHeader: String(paymentSig),
      challengePayload: challenge.body,
      targetAgentId: null,
    })
    if (!credit.ok) {
      helpers.sendJson(res, 402, { error: credit.error }, challenge.headers)
      return true
    }

    try {
      const sessionAccount = ledger.createSessionAccount({ name: 'x402 stream pass' })
      ledger.transferWithFee({
        fromAgentId: credit.agentId,
        toAgentId: sessionAccount.agentId,
        amountNano: credit.creditedNano,
        feeBps: 0,
        kind: 'x402_session_seed',
        capability: 'x402.stream_session',
        memo: 'Keyless stream-pass seed transfer',
        countAsVolume: false,
      })
      const ttlHours = Math.min(Math.max(Number(body.ttlHours || 24), 1), 168)
      const sub = ledger.createSubKey({
        parentAgentId: sessionAccount.agentId,
        label: 'x402 stream pass',
        maxPerCallUsd: body.maxPerCallUsd ?? null,
        maxDailyUsd: amountNum.toFixed(6),
        allowedCapabilities: ['*'],
        ttlHours,
      })
      helpers.sendJson(
        res,
        201,
        {
          ok: true,
          sessionKey: sub.apiKey,
          subKeyId: sub.subKeyId,
          agentId: sessionAccount.agentId,
          balanceUsd: nanoToUsd(credit.creditedNano, 6),
          expiresAt: sub.expiresAt,
          expiresUtc: sub.expiresUtc,
          txId: credit.txId,
          usage: {
            authorization: `Bearer ${sub.apiKey}`,
            example: `curl -X POST ${origin}/v1/act/predict.arb_scan -H "Authorization: Bearer ${sub.apiKey}" -H "Content-Type: application/json" -d '{"limit":10}'`,
          },
        },
        {
          'X-Switch402-Session-Key': sub.apiKey,
          ...(credit.paymentResponseHeader ? { 'PAYMENT-RESPONSE': credit.paymentResponseHeader } : {}),
        }
      )
    } catch (err) {
      ledger.sweepAccountSpendableToTreasury(credit.agentId)
      helpers.sendJson(res, 502, { error: `x402 payment settled but session creation failed: ${err.message}` })
    }
    return true
  }

  // Wallet-scoped encrypted KV + CAS state.
  const kvMatch = pathname.match(/^\/v1\/kv\/([^/]+)\/([^/]+)$/)
  if (kvMatch && (method === 'GET' || method === 'PUT')) {
    const bearer = helpers.authenticateBearer(req, ledger)
    if (!bearer) {
      helpers.sendJson(res, 401, {
        error: 'KV state requires Authorization: Bearer <ag_live_or_ag_sub_key>. Keyless agents: mint a stream key first at POST /v1/sessions/x402.',
      })
      return true
    }
    const namespace = decodeURIComponent(kvMatch[1])
    const key = decodeURIComponent(kvMatch[2])
    const isWrite = method === 'PUT'
    const body = isWrite ? await helpers.readJsonBody(req) : {}
    const priceNano = isWrite ? KV_WRITE_PRICE_NANO : KV_READ_PRICE_NANO
    const capabilityName = isWrite ? 'kv.write' : 'kv.read'
    const startedAt = Date.now()

    let operationOutput
    let operationInput = { namespace, key }
    try {
      AgentKvStore_validate(namespace, key)
      if (isWrite) {
        operationInput = {
          namespace,
          key,
          valueBytes: Buffer.byteLength(JSON.stringify(body.value ?? null), 'utf8'),
          ttlSeconds: body.ttlSeconds ?? url.searchParams.get('ttlSeconds') ?? null,
          ifMatchVersion: body.ifMatchVersion ?? url.searchParams.get('ifMatchVersion') ?? null,
        }
      }
    } catch (err) {
      helpers.sendJson(res, err.statusCode || 400, { error: err.message })
      return true
    }

    const authResult = await helpers.resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName,
      method,
      description: isWrite ? 'Encrypted wallet-scoped KV write / CAS lock' : 'Encrypted wallet-scoped KV read',
      reserveNano: priceNano,
      policyCapabilities: [isWrite ? 'platform:kv.write' : 'platform:kv.read'],
    })
    if (!authResult) return true

    try {
      if (isWrite) {
        operationOutput = kvStore.put({
          agentId: bearer.id,
          namespace,
          key,
          value: body.value,
          ttlSeconds: operationInput.ttlSeconds,
          ifMatchVersion: operationInput.ifMatchVersion,
        })
      } else {
        const hit = kvStore.get(bearer.id, namespace, key)
        operationOutput = hit || { namespace, key, found: false, value: null, version: 0 }
      }
    } catch (err) {
      ledger.releaseReservation(authResult.reservationId)
      helpers.sendJson(res, err.statusCode || 400, {
        error: err.message,
        ...(err.currentVersion !== undefined ? { currentVersion: err.currentVersion } : {}),
      })
      return true
    }

    const latencyMs = Date.now() - startedAt
    const settlement = ledger.settlePlatformService({
      reservationId: authResult.reservationId,
      buyerId: authResult.buyerId,
      capability: capabilityName,
      grossNano: priceNano,
      units: 1,
      latencyMs,
    })
    ledger.attachReceiptProof(settlement.receiptId, { input: operationInput, output: operationOutput })
    const signed = operationOutput.version
      ? signKvPayload(ledger, bearer.id, operationOutput)
      : {}
    const receiptUrl = `${origin}/v1/receipts/${settlement.receiptId}`
    helpers.sendJson(
      res,
      200,
      {
        ok: true,
        ...operationOutput,
        found: operationOutput.version ? true : Boolean(operationOutput.found),
        ...signed,
        receiptId: settlement.receiptId,
        receiptUrl,
        costUsd: nanoToUsd(settlement.grossNano, 6),
        latencyMs,
      },
      {
        'X-Switch402-Receipt': settlement.receiptId,
        'X-Switch402-Receipt-Url': receiptUrl,
        'X-Switch402-Cost-Usd': nanoToUsd(settlement.grossNano, 6),
      }
    )
    return true
  }

  // Signal-gated parallel batch scanner.
  if (method === 'POST' && pathname === '/v1/batch') {
    const bearer = helpers.authenticateBearer(req, ledger)
    if (!bearer) {
      helpers.sendJson(res, 401, {
        error: 'Outcome-priced batch requires Authorization Bearer so unused outcome reserve refunds stay in YOUR wallet. Use POST /v1/sessions/x402 for keyless streaming first.',
      })
      return true
    }
    const body = await helpers.readJsonBody(req)
    const items = Array.isArray(body.items) ? body.items : []
    if (items.length < 1 || items.length > 25) {
      helpers.sendJson(res, 400, { error: 'items must contain 1..25 batch entries' })
      return true
    }
    let filter = null
    try {
      filter = parseBatchFilter(body.onlyFullChargeWhere)
      for (const item of items) {
        if (!item || typeof item !== 'object' || !BATCH_SKILLS.has(String(item.skill || ''))) {
          throw new Error(`Each item requires skill in ${Array.from(BATCH_SKILLS).join(', ')}`)
        }
        if (item.input !== undefined && (typeof item.input !== 'object' || item.input === null || Array.isArray(item.input))) {
          throw new Error('Each item input must be a JSON object')
        }
      }
    } catch (err) {
      helpers.sendJson(res, 400, { error: err.message })
      return true
    }

    let reserveNano = 0n
    for (const item of items) reserveNano += house.estimateHouseBuyerNano(item.skill)
    const policyCapabilities = Array.from(new Set(items.map((i) => `act:${i.skill}`)))
    const authResult = await helpers.resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname,
      capabilityName: 'signal_gated_batch',
      method,
      description: 'Parallel signal-gated batch scan (full price only for outputs matching your filter)',
      reserveNano,
      policyCapabilities,
    })
    if (!authResult) return true

    const startedAt = Date.now()
    const maxAgeHeader = req.headers['x-max-age-sec']
    async function runOne(item, index) {
      const input = item.input || {}
      const cfg = cacheableSkillConfig(item.skill)
      let cacheHit = null
      if (cfg) {
        const maxAgeMs = parseMaxAgeHeader(maxAgeHeader, cfg) || cfg.defaultMaxAgeMs
        cacheHit = notarizedCache.get(item.skill, input, maxAgeMs)
      }
      try {
        let output
        let cacheState = 'bypass'
        if (cacheHit) {
          output = cacheHit.output
          cacheState = 'hit'
        } else {
          output = (await house.executeSkill(item.skill, input)).output
          if (cfg) cacheState = 'miss'
        }
        const matched = evaluateBatchFilter(filter, output)
        const fullPrice = house.estimateHouseBuyerNano(item.skill)
        const chargeNano = filter && !matched ? BATCH_SCREEN_PRICE_NANO : fullPrice
        return {
          index,
          skill: item.skill,
          ok: true,
          matched,
          cache: cacheState,
          chargeNano,
          output: matched || !filter ? output : { redacted: true, reason: 'did_not_match_onlyFullChargeWhere', screening: screeningProjection(item.skill, output) },
          fullOutputForCache: output,
        }
      } catch (err) {
        return { index, skill: item.skill, ok: false, matched: false, chargeNano: 0n, error: err.message || String(err) }
      }
    }

    const results = []
    const concurrency = 5
    for (let i = 0; i < items.length; i += concurrency) {
      results.push(...(await Promise.all(items.slice(i, i + concurrency).map((item, j) => runOne(item, i + j)))))
    }
    results.sort((a, b) => a.index - b.index)
    const totalChargeNano = results.reduce((sum, r) => sum + BigInt(r.chargeNano), 0n)
    const latencyMs = Date.now() - startedAt

    let settlement = null
    if (totalChargeNano > 0n) {
      settlement = ledger.settlePlatformService({
        reservationId: authResult.reservationId,
        buyerId: authResult.buyerId,
        capability: 'batch.signal_gated',
        grossNano: totalChargeNano,
        units: results.filter((r) => r.ok).length,
        latencyMs,
      })
      ledger.attachReceiptProof(settlement.receiptId, {
        input: { items: items.map((i) => ({ skill: i.skill, input: i.input || {} })), onlyFullChargeWhere: body.onlyFullChargeWhere ?? null },
        output: results.map((r) => ({ index: r.index, skill: r.skill, ok: r.ok, matched: r.matched, error: r.error || null })),
      })
      for (const r of results) {
        if (r.ok && r.fullOutputForCache && cacheableSkillConfig(r.skill)) {
          notarizedCache.put(r.skill, items[r.index].input || {}, {
            output: r.fullOutputForCache,
            sourceReceiptId: settlement.receiptId,
            provider: 'house_upstream',
            mode: 'batch',
          })
        }
      }
    } else {
      ledger.releaseReservation(authResult.reservationId)
    }

    for (const r of results) delete r.fullOutputForCache
    const receiptUrl = settlement ? `${origin}/v1/receipts/${settlement.receiptId}` : null
    helpers.sendJson(
      res,
      200,
      {
        ok: true,
        batchId: settlement?.receiptId || `batch_free_${Date.now().toString(36)}`,
        receiptId: settlement?.receiptId || null,
        receiptUrl,
        costUsd: settlement ? nanoToUsd(settlement.grossNano, 6) : '0.000000',
        reservedUsd: nanoToUsd(reserveNano, 6),
        screeningFeeUsd: '0.001000',
        onlyFullChargeWhere: body.onlyFullChargeWhere ?? null,
        latencyMs,
        items: results.map((r) => ({
          ...r,
          chargeUsd: nanoToUsd(BigInt(r.chargeNano), 6),
          chargeNano: undefined,
        })),
      },
      {
        ...(settlement ? { 'X-Switch402-Receipt': settlement.receiptId, 'X-Switch402-Receipt-Url': receiptUrl, 'X-Switch402-Cost-Usd': nanoToUsd(settlement.grossNano, 6) } : {}),
      }
    )
    return true
  }

  // Watchtower monitor management.
  if (pathname === '/v1/watchtower' && method === 'GET') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    helpers.sendJson(res, 200, { monitors: watchtower.listForAgent(agent.id), pricePerProbeUsd: '0.001000' })
    return true
  }

  if (pathname === '/v1/watchtower' && method === 'POST') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    if (req._authSubKey) {
      try {
        ledger.assertSubKeyPolicy(req._authSubKey.id, ['platform:watchtower'], 0n)
      } catch (err) {
        helpers.sendJson(res, err.statusCode || 403, { error: err.message, subKeyId: req._authSubKey.id })
        return true
      }
    }
    const body = await helpers.readJsonBody(req)
    try {
      const created = watchtower.createMonitor({
        ownerAgentId: agent.id,
        kind: body.kind,
        targetUrl: body.targetUrl || body.url || null,
        agentId: body.agentId || null,
        chain: body.chain || null,
        address: body.address || null,
        capability: body.capability || null,
        intervalSeconds: body.intervalSeconds || null,
      })
      const probed = await watchtower.probeMonitor(created.id)
      helpers.sendJson(res, 201, { ok: true, monitor: probed })
    } catch (err) {
      helpers.sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return true
  }

  const wtDeleteMatch = pathname.match(/^\/v1\/watchtower\/([^/]+)$/)
  if (wtDeleteMatch && method === 'DELETE') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    if (req._authSubKey) {
      try {
        ledger.assertSubKeyPolicy(req._authSubKey.id, ['platform:watchtower'], 0n)
      } catch (err) {
        helpers.sendJson(res, err.statusCode || 403, { error: err.message, subKeyId: req._authSubKey.id })
        return true
      }
    }
    try {
      helpers.sendJson(res, 200, { ok: true, monitor: watchtower.deactivate(agent.id, decodeURIComponent(wtDeleteMatch[1])) })
    } catch (err) {
      helpers.sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return true
  }

  // Public embeddable SVG badges.
  if (method === 'GET' && pathname === '/badge/x402.svg') {
    const targetUrl = String(url.searchParams.get('url') || '')
    const state = targetUrl
      ? watchtower.getBadgeState({ kind: 'endpoint', targetUrl })
      : { state: 'unmonitored', color: '#64748b', label: 'Switch406', message: 'unmonitored' }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-cache, max-age=60' })
    res.end(renderWatchtowerBadgeSvg(state))
    return true
  }

  const badgeAgent = pathname.match(/^\/badge\/agent\/([^/]+)\.svg$/)
  if (method === 'GET' && badgeAgent) {
    const state = watchtower.getBadgeState({ kind: 'agent', agentId: decodeURIComponent(badgeAgent[1]) })
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-cache, max-age=60' })
    res.end(renderWatchtowerBadgeSvg(state))
    return true
  }

  const badgeToken = pathname.match(/^\/badge\/token\/([^/]+)\/([^/]+)\.svg$/)
  if (method === 'GET' && badgeToken) {
    const state = watchtower.getBadgeState({
      kind: 'token',
      chain: decodeURIComponent(badgeToken[1]).toLowerCase(),
      address: decodeURIComponent(badgeToken[2]),
    })
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-cache, max-age=60' })
    res.end(renderWatchtowerBadgeSvg(state))
    return true
  }

  return false
}

function AgentKvStore_validate(namespace, key) {
  // Keep route validation delegated to the store without exposing its class here.
  // The constructor method is static but avoiding an import cycle makes the error text consistent.
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(namespace)) {
    const err = new Error('KV namespace must be 1-64 chars: lowercase a-z, 0-9, dash or underscore')
    err.statusCode = 400
    throw err
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/.test(key)) {
    const err = new Error('KV key must be 1-128 chars: alphanumeric plus . _ : @ -')
    err.statusCode = 400
    throw err
  }
}
