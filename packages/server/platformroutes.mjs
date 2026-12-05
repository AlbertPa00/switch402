import {
  buildSignedEip3009PaymentHeader,
  nanoToUsd,
  signEd25519,
  usdToNano,
  usdcAtomicToNano,
} from '../protocol/index.mjs'
import { cacheableSkillConfig, parseMaxAgeHeader } from './cache.mjs'
import { AgentKvStore, kvCanonicalMessage } from './kv.mjs'
import { assertSafePublicUrl } from './upstream.mjs'
import { renderWatchtowerBadgeSvg } from './watchtower.mjs'

const BATCH_SKILLS = new Set([
  'token.verdict',
  'chain.alpha_scan',
  'predict.arb_scan',
  'web.fetch_markdown',
  'web.search',
  'market.quote',
])
const KV_READ_PRICE_NANO = usdToNano('0.0002')
const KV_WRITE_PRICE_NANO = usdToNano('0.001')
const BATCH_SCREEN_PRICE_NANO = usdToNano('0.001')
const BADGE_VERIFY_CACHE = new Map()
const BADGE_CACHE_MAX = 500
const PROXY_PASSTHROUGH_FEE_NANO = usdToNano('0.0005')
const PROXY_MIN_CLEARING_FEE_NANO = usdToNano('0.0005')
const PROXY_MAX_RESPONSE_BYTES = 512_000
const BASE_USDC_LOWER = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'

function pickProxyPolicyCap(subKey, hostname) {
  if (!subKey) return 'proxy:x402'
  const domainCap = `proxy:${String(hostname || '').toLowerCase()}`
  const matchesDomain = (subKey.allowedCapabilities || []).some((pat) => {
    if (pat === domainCap) return true
    if (pat.startsWith('proxy:') && pat.endsWith('*')) return domainCap.startsWith(pat.slice(0, -1))
    return false
  })
  return matchesDomain ? domainCap : 'proxy:x402'
}

function sanitizeProxyHeaders(rawHeaders) {
  const blocked = new Set(['host', 'authorization', 'cookie', 'payment-signature', 'x-payment', 'content-length', 'connection'])
  const out = {}
  if (rawHeaders && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
    for (const [k, v] of Object.entries(rawHeaders)) {
      const low = String(k).toLowerCase()
      if (!blocked.has(low) && typeof v === 'string') out[k] = v.slice(0, 1024)
    }
  }
  return out
}

async function readLimitedResponse(resp, maxBytes = PROXY_MAX_RESPONSE_BYTES) {
  const buf = Buffer.from(await resp.arrayBuffer())
  const truncated = buf.length > maxBytes
  const text = buf.subarray(0, maxBytes).toString('utf8')
  const ct = String(resp.headers.get('content-type') || '').toLowerCase()
  let parsedJson = null
  if (ct.includes('json') || text.trim().startsWith('{') || text.trim().startsWith('[')) {
    try {
      parsedJson = JSON.parse(text)
    } catch {
      parsedJson = null
    }
  }
  return { text, json: parsedJson, truncated, contentType: ct || 'text/plain' }
}

function decodeX402ChallengeFromResponse(resp, payloadData) {
  const hdr = resp.headers.get('payment-required')
  if (hdr) {
    try {
      return JSON.parse(Buffer.from(hdr, 'base64').toString('utf8'))
    } catch {
      // fall through to JSON body
    }
  }
  if (payloadData?.json && Array.isArray(payloadData.json.accepts)) return payloadData.json
  return null
}

export async function executeOutboundX402Proxy({ req, ctx, agent, origin, targetUrl, methodName, headersIn, bodyIn, maxPriceUsd }) {
  const { ledger } = ctx
  let parsedUrl
  let loopbackAllowed = false
  try {
    parsedUrl = await isLoopbackAllowed(targetUrl, ctx.allowLoopbackInspectorForTest)
    const host = parsedUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    loopbackAllowed = Boolean(ctx.allowLoopbackInspectorForTest && (host === '127.0.0.1' || host === '::1' || host === 'localhost'))
  } catch (err) {
    return { status: 400, body: { error: err.message } }
  }

  const ceilingUsd = Math.min(Math.max(Number(maxPriceUsd ?? 0.1), 0.0005), 2.0)
  const ceilingNano = usdToNano(ceilingUsd.toFixed(6))
  const upperMethod = String(methodName || 'GET').toUpperCase()
  if (!['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(upperMethod)) {
    return { status: 400, body: { error: `Unsupported proxy HTTP method: ${upperMethod}` } }
  }

  const outboundHeaders = sanitizeProxyHeaders(headersIn)
  const hasJsonBody = bodyIn !== undefined && bodyIn !== null && upperMethod !== 'GET'
  if (hasJsonBody && !outboundHeaders['Content-Type'] && !outboundHeaders['content-type']) {
    outboundHeaders['Content-Type'] = typeof bodyIn === 'string' ? 'text/plain' : 'application/json'
  }
  const outboundBody = hasJsonBody ? (typeof bodyIn === 'string' ? bodyIn : JSON.stringify(bodyIn)) : undefined
  const policyCap = pickProxyPolicyCap(req?._authSubKey, parsedUrl.hostname)

  if (req?._authSubKey) {
    try {
      ledger.assertSubKeyPolicy(req._authSubKey.id, [policyCap], PROXY_PASSTHROUGH_FEE_NANO)
    } catch (err) {
      return { status: err.statusCode || 403, body: { error: err.message, subKeyId: req._authSubKey.id } }
    }
  }

  const startedAt = Date.now()
  const originParsed = new URL(origin)
  const isSameOrigin =
    parsedUrl.origin === originParsed.origin &&
    parsedUrl.pathname !== '/v1/proxy' &&
    !parsedUrl.pathname.startsWith('/x402/')

  if (isSameOrigin) {
    const rawAuth = req?.headers?.authorization ? String(req.headers.authorization) : ''
    let selfResp
    try {
      selfResp = await fetch(parsedUrl.href, {
        method: upperMethod,
        headers: {
          ...outboundHeaders,
          'X-Max-Price-Usd': String(ceilingUsd),
          ...(rawAuth ? { Authorization: rawAuth } : {}),
        },
        ...(outboundBody !== undefined ? { body: outboundBody } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      })
    } catch (err) {
      return { status: 502, body: { error: `Same-origin proxy forward failed: ${err.message}` } }
    }
    const selfData = await readLimitedResponse(selfResp)
    if (selfResp.status < 200 || selfResp.status >= 300) {
      return {
        status: selfResp.status,
        body: selfData.json ?? { error: selfData.text || `HTTP ${selfResp.status}` },
      }
    }
    const latencyMs = Date.now() - startedAt
    const outPayload = selfData.json ?? selfData.text
    const costUsd = selfResp.headers.get('x-switch402-cost-usd') || selfData.json?.costUsd || '0.000000'
    const receiptId = selfResp.headers.get('x-switch402-receipt') || selfData.json?.receiptId || null
    const receiptUrl = selfResp.headers.get('x-switch402-receipt-url') || selfData.json?.receiptUrl || null
    return {
      status: 200,
      body: {
        ok: true,
        mode: 'proxy_internal_settled',
        targetUrl: parsedUrl.href,
        upstreamStatus: selfResp.status,
        receiptId,
        receiptUrl,
        costUsd,
        upstreamPaidUsd: costUsd,
        clearingFeeUsd: '0.000000',
        latencyMs,
        output: outPayload,
      },
      headers: {
        ...(receiptId ? { 'X-Switch402-Receipt': receiptId } : {}),
        ...(receiptUrl ? { 'X-Switch402-Receipt-Url': receiptUrl } : {}),
        'X-Switch402-Cost-Usd': costUsd,
      },
    }
  }

  let upstreamResp
  try {
    upstreamResp = await fetch(parsedUrl.href, {
      method: upperMethod,
      headers: outboundHeaders,
      ...(outboundBody !== undefined ? { body: outboundBody } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(12_000),
    })
  } catch (err) {
    return { status: 502, body: { error: `Upstream proxy fetch failed: ${err.message}` } }
  }

  const initialData = await readLimitedResponse(upstreamResp)
  if (upstreamResp.status >= 200 && upstreamResp.status < 300) {
    const rsv = ledger.reserve(agent.id, PROXY_PASSTHROUGH_FEE_NANO, 'call', req?._authSubKey?.id || null)
    if (!rsv) {
      return { status: 402, body: { error: 'Insufficient balance ($0.000500 passthrough fee)', topupUrl: `${origin}/topup?agent=${agent.id}` } }
    }
    const latencyMs = Date.now() - startedAt
    const settlement = ledger.settlePlatformService({
      reservationId: rsv,
      buyerId: agent.id,
      capability: 'proxy.passthrough',
      grossNano: PROXY_PASSTHROUGH_FEE_NANO,
      units: 1,
      latencyMs,
    })
    const outPayload = initialData.json ?? initialData.text
    ledger.attachReceiptProof(settlement.receiptId, { input: { url: parsedUrl.href, method: upperMethod }, output: outPayload })
    const receiptUrl = `${origin}/v1/receipts/${settlement.receiptId}`
    return {
      status: 200,
      body: {
        ok: true,
        mode: 'proxy_direct',
        targetUrl: parsedUrl.href,
        upstreamStatus: upstreamResp.status,
        receiptId: settlement.receiptId,
        receiptUrl,
        costUsd: nanoToUsd(settlement.grossNano, 6),
        upstreamPaidUsd: '0.000000',
        clearingFeeUsd: nanoToUsd(settlement.grossNano, 6),
        latencyMs,
        output: outPayload,
      },
    }
  }

  if (upstreamResp.status !== 402) {
    return {
      status: 502,
      body: {
        error: `Upstream returned HTTP ${upstreamResp.status} (expected 200 or 402)`,
        upstreamStatus: upstreamResp.status,
        upstreamBody: initialData.json ?? initialData.text.slice(0, 500),
      },
    }
  }

  const challenge = decodeX402ChallengeFromResponse(upstreamResp, initialData)
  const accepts = Array.isArray(challenge?.accepts) ? challenge.accepts : []
  const reqItem = accepts.find((a) => {
    if (!a || a.scheme !== 'exact' || String(a.network || '') !== 'eip155:8453') return false
    const assetLow = String(a.asset || '').toLowerCase()
    return assetLow === BASE_USDC_LOWER || loopbackAllowed
  })
  if (!reqItem || !reqItem.payTo || !reqItem.amount) {
    return { status: 422, body: { error: 'Upstream 402 did not offer a supported exact Base USDC requirement', accepts } }
  }

  const upstreamNano = usdcAtomicToNano(reqItem.amount)
  if (upstreamNano <= 0n || upstreamNano > ceilingNano) {
    return {
      status: 402,
      body: {
        error: `Upstream x402 price ($${nanoToUsd(upstreamNano, 6)}) exceeds maxPriceUsd ceiling ($${ceilingUsd.toFixed(6)}) — nothing charged`,
        upstreamPriceUsd: nanoToUsd(upstreamNano, 6),
        maxPriceUsd: ceilingUsd,
      },
    }
  }

  const pctFee = (upstreamNano * 300n) / 10_000n
  const clearingFeeNano = pctFee > PROXY_MIN_CLEARING_FEE_NANO ? pctFee : PROXY_MIN_CLEARING_FEE_NANO
  const totalBuyerNano = upstreamNano + clearingFeeNano

  if (req?._authSubKey) {
    try {
      ledger.assertSubKeyPolicy(req._authSubKey.id, [policyCap], totalBuyerNano)
    } catch (err) {
      return { status: err.statusCode || 403, body: { error: err.message, subKeyId: req._authSubKey.id } }
    }
  }

  const reservationId = ledger.reserve(agent.id, totalBuyerNano, 'call', req?._authSubKey?.id || null)
  if (!reservationId) {
    return {
      status: 402,
      body: {
        error: `Insufficient balance ($${nanoToUsd(totalBuyerNano, 6)} needed for upstream + 3% clearing fee)`,
        requiredUsd: nanoToUsd(totalBuyerNano, 6),
        topupUrl: `${origin}/topup?agent=${agent.id}`,
      },
    }
  }

  let paymentHeader
  try {
    if (ctx.customOutboundX402Payer) {
      paymentHeader = await ctx.customOutboundX402Payer({ requirement: reqItem, resource: challenge?.resource || { url: parsedUrl.href }, targetUrl: parsedUrl.href })
    } else if (ctx.proxySignerKey) {
      paymentHeader = buildSignedEip3009PaymentHeader({
        privateKeyHex: ctx.proxySignerKey,
        requirement: reqItem,
        resource: challenge?.resource || { url: parsedUrl.href },
      })
    } else {
      ledger.releaseReservation(reservationId)
      return {
        status: 503,
        body: {
          error: 'External outbound hot-wallet signer is in standby on this node; returning verified x402 pre-flight quote ($0 charged)',
          code: 'outbound_signer_standby',
          chargedUsd: '0.000000',
          quote: {
            targetUrl: parsedUrl.href,
            network: reqItem.network,
            payTo: reqItem.payTo,
            upstreamPriceUsd: nanoToUsd(upstreamNano, 6),
            clearingFeeUsd: nanoToUsd(clearingFeeNano, 6),
            totalBuyerUsd: nanoToUsd(totalBuyerNano, 6),
          },
        },
      }
    }
  } catch (err) {
    ledger.releaseReservation(reservationId)
    return { status: 502, body: { error: `Failed to sign outbound x402 payment: ${err.message}` } }
  }

  let paidResp
  try {
    paidResp = await fetch(parsedUrl.href, {
      method: upperMethod,
      headers: { ...outboundHeaders, 'PAYMENT-SIGNATURE': paymentHeader },
      ...(outboundBody !== undefined ? { body: outboundBody } : {}),
      redirect: 'manual',
      signal: AbortSignal.timeout(20_000),
    })
  } catch (err) {
    ledger.releaseReservation(reservationId)
    return { status: 502, body: { error: `Paid upstream x402 call failed: ${err.message}` } }
  }

  const paidData = await readLimitedResponse(paidResp)
  if (paidResp.status < 200 || paidResp.status >= 300) {
    ledger.releaseReservation(reservationId)
    return {
      status: 502,
      body: {
        error: `Upstream rejected x402 settlement with HTTP ${paidResp.status} — buyer NOT charged`,
        upstreamStatus: paidResp.status,
        upstreamBody: paidData.json ?? paidData.text.slice(0, 500),
      },
    }
  }

  const latencyMs = Date.now() - startedAt
  const settlement = ledger.settleHouse({
    reservationId,
    buyerId: agent.id,
    capability: 'proxy.x402',
    wholesaleNano: upstreamNano,
    buyerTotalOverrideNano: totalBuyerNano,
    units: 1,
    latencyMs,
  })
  const upstreamPaymentResponse = paidResp.headers.get('payment-response') || null
  const outPayload = paidData.json ?? paidData.text
  ledger.attachReceiptProof(settlement.receiptId, {
    input: { url: parsedUrl.href, method: upperMethod, maxPriceUsd: ceilingUsd },
    output: outPayload,
    publicSummary: { targetHost: parsedUrl.hostname, upstreamStatus: paidResp.status, upstreamPaidUsd: nanoToUsd(upstreamNano, 6) },
  })
  const receiptUrl = `${origin}/v1/receipts/${settlement.receiptId}`
  return {
    status: 200,
    body: {
      ok: true,
      mode: 'proxy_x402_settled',
      targetUrl: parsedUrl.href,
      upstreamStatus: paidResp.status,
      receiptId: settlement.receiptId,
      receiptUrl,
      costUsd: nanoToUsd(settlement.grossNano, 6),
      upstreamPaidUsd: nanoToUsd(upstreamNano, 6),
      clearingFeeUsd: nanoToUsd(settlement.grossNano - upstreamNano, 6),
      ...(upstreamPaymentResponse ? { upstreamPaymentResponse } : {}),
      latencyMs,
      output: outPayload,
    },
    headers: {
      'X-Switch402-Receipt': settlement.receiptId,
      'X-Switch402-Receipt-Url': receiptUrl,
      'X-Switch402-Cost-Usd': nanoToUsd(settlement.grossNano, 6),
    },
  }
}

async function handleOutboundX402Proxy({ req, res, ctx, helpers, agent, origin, targetUrl, methodName, headersIn, bodyIn, maxPriceUsd }) {
  const out = await executeOutboundX402Proxy({ req, ctx, agent, origin, targetUrl, methodName, headersIn, bodyIn, maxPriceUsd })
  helpers.sendJson(res, out.status, out.body, out.headers || {})
  return true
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
  if (skill === 'predict.arb_scan') {
    return {
      crossVenueCount: Array.isArray(output.crossVenueMatches) ? output.crossVenueMatches.length : 0,
      multiOutcomeCount: Array.isArray(output.multiOutcomeArbs) ? output.multiOutcomeArbs.length : 0,
      wideSpreadCount: Array.isArray(output.wideSpreadOpportunities) ? output.wideSpreadOpportunities.length : 0,
    }
  }
  if (skill === 'web.search') {
    return {
      resultCount: Array.isArray(output.results) ? output.results.length : 0,
      topUrl: output.results?.[0]?.url ?? null,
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

async function isLoopbackAllowed(targetUrl, allowLoopbackForTest) {
  const parsed = new URL(targetUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost'
  if (allowLoopbackForTest && isLoopback) return parsed
  await assertSafePublicUrl(targetUrl)
  return parsed
}

function setBadgeCache(key, value) {
  if (BADGE_VERIFY_CACHE.has(key)) BADGE_VERIFY_CACHE.delete(key)
  else if (BADGE_VERIFY_CACHE.size >= BADGE_CACHE_MAX) {
    const oldest = BADGE_VERIFY_CACHE.keys().next().value
    if (oldest) BADGE_VERIFY_CACHE.delete(oldest)
  }
  BADGE_VERIFY_CACHE.set(key, value)
}

export function signKvPayload(ledger, agentId, ser) {
  const canonicalMessage = kvCanonicalMessage(agentId, ser)
  return {
    signature: signEd25519(ledger.receiptSigner.privateJwk, canonicalMessage),
    canonicalMessage,
  }
}

/**
 * Growth/economy routes kept outside the already-large core router:
 * x402 stream passes, KV state, batch scans, watchtower monitors, and badges.
 * Returns true when the request was handled.
 */
export async function handlePlatformRoutes(req, res, ctx, helpers) {
  const { ledger, payments, router, kvStore, watchtower, notarizedCache, house } = ctx
  const origin = payments.publicOrigin
  const url = new URL(req.url || '/', origin)
  const pathname = url.pathname
  const method = (req.method || 'GET').toUpperCase()
  const clientIp = helpers.getClientIp(req)

  // Universal Outbound x402 Clearinghouse (`POST /v1/proxy` and `GET /x402/<url>`).
  if (method === 'POST' && pathname === '/v1/proxy') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      const challenge = payments.buildX402Challenge({
        pathAndQuery: '/v1/sessions/x402?amountUsd=0.25',
        name: 'proxy_session_seed',
        method: 'POST',
        description: 'Universal Outbound x402 Proxy requires Authorization: Bearer <ag_live_or_ag_sub_key>. Seed a keyless session first at POST /v1/sessions/x402.',
        requiredNano: usdToNano('0.25'),
      })
      helpers.sendJson(
        res,
        401,
        {
          error: 'POST /v1/proxy requires Authorization: Bearer <ag_live_or_ag_sub_key>. Keyless agents: mint an ag_sub_* pass at POST /v1/sessions/x402.',
          topupUrl: `${origin}/topup`,
          sessionEndpoint: `${origin}/v1/sessions/x402?amountUsd=0.25`,
          accepts: challenge.body.accepts,
        },
        { 'WWW-Authenticate': 'Bearer realm="switch406"' }
      )
      return true
    }
    const body = await helpers.readJsonBody(req)
    if (!body.url) {
      helpers.sendJson(res, 400, { error: 'Missing target "url" in POST /v1/proxy' })
      return true
    }
    return handleOutboundX402Proxy({
      req,
      res,
      ctx,
      helpers,
      agent,
      origin,
      targetUrl: String(body.url),
      methodName: body.method || 'POST',
      headersIn: body.headers || {},
      bodyIn: body.body,
      maxPriceUsd: body.maxPriceUsd ?? 0.1,
    })
  }

  if (method === 'GET' && pathname.startsWith('/x402/') && pathname.length > 6) {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, {
        error: 'GET /x402/<url> requires Authorization: Bearer <ag_live_or_ag_sub_key>. Mint one at POST /v1/sessions/x402.',
        topupUrl: `${origin}/topup`,
      })
      return true
    }
    let targetUrl = ''
    try {
      const idx = req.url.indexOf('/x402/')
      const rawTail = idx >= 0 ? req.url.slice(idx + 6) : pathname.slice(6)
      const qIdx = rawTail.indexOf('?')
      const urlPart = qIdx >= 0 ? rawTail.slice(0, qIdx) : rawTail
      targetUrl = decodeURIComponent(urlPart)
      if (!/^https?:\/\//i.test(targetUrl)) targetUrl = `https://${targetUrl}`
    } catch {
      helpers.sendJson(res, 400, { error: 'Malformed target URL in /x402/<url>' })
      return true
    }
    return handleOutboundX402Proxy({
      req,
      res,
      ctx,
      helpers,
      agent,
      origin,
      targetUrl,
      methodName: 'GET',
      headersIn: {},
      bodyIn: undefined,
      maxPriceUsd: url.searchParams.get('maxPriceUsd') ?? 0.05,
    })
  }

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

    const verification = await payments.verifyX402({
      paymentHeader: String(paymentSig),
      challengePayload: challenge.body,
      targetAgentId: null,
    })
    if (!verification.ok) {
      helpers.sendJson(res, 402, { error: verification.error }, challenge.headers)
      return true
    }

    let sessionAccount = null
    let sub = null
    let credit = null
    try {
      sessionAccount = ledger.createSessionAccount({ name: 'x402 stream pass' })
      const ttlHours = Math.min(Math.max(Number(body.ttlHours || 24), 1), 168)
      sub = ledger.createSubKey({
        parentAgentId: sessionAccount.agentId,
        label: 'x402 stream pass',
        maxPerCallUsd: body.maxPerCallUsd ?? null,
        maxDailyUsd: amountNum.toFixed(6),
        allowedCapabilities: ['*'],
        ttlHours,
      })
      credit = await payments.settleX402Payment(verification)
      if (!credit.ok) throw new Error(credit.error)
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
      if (!verification.settled) payments.abandonX402Payment(verification)
      if (!credit?.ok && sessionAccount && sub) {
        try {
          ledger.revokeSubKey({ parentAgentId: sessionAccount.agentId, subKeyId: sub.subKeyId })
        } catch {}
      }
      helpers.sendJson(res, 502, {
        error: verification.settled
          ? `x402 payment settled but session creation failed: ${err.message}`
          : `x402 payment was NOT settled; session creation failed: ${err.message}`,
      })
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
      AgentKvStore.validatePath(namespace, key)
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
      const itemStart = Date.now()
      const input = item.input || {}
      const cfg = cacheableSkillConfig(item.skill)
      const capability = `act:${item.skill}`
      let cacheHit = null
      if (cfg) {
        const maxAgeMs = parseMaxAgeHeader(maxAgeHeader, cfg) || cfg.defaultMaxAgeMs
        cacheHit = notarizedCache.get(item.skill, input, maxAgeMs)
      }
      try {
        let output
        let cacheState = 'bypass'
        let providerId = 'house_upstream'
        let p2pSellerId = null
        let p2pPriceNano = 0n
        const fullPrice = house.estimateHouseBuyerNano(item.skill)
        if (cacheHit) {
          output = cacheHit.output
          cacheState = 'hit'
          providerId = cacheHit.provider || 'switch406_cache'
        } else {
          const p2pCands = !filter
            ? router.rankCandidates(capability, {
                excludeAgents: new Set([authResult.buyerId]),
                maxPriceUsd: Number(nanoToUsd(fullPrice, 6)),
              })
            : []
          if (p2pCands.length > 0) {
            for (const { session, cap } of p2pCands) {
              try {
                const wRes = await router._dispatchWorkerJob(session, cap, input, { stream: false })
                output = wRes.result
                providerId = session.agentId
                p2pSellerId = session.agentId
                p2pPriceNano = cap.priceNano
                break
              } catch {
                session.emaSuccess *= 0.7
              }
            }
          }
          if (output === undefined) {
            output = (await house.executeSkill(item.skill, input)).output
            if (cfg) cacheState = 'miss'
          }
        }
        const itemLatencyMs = Date.now() - itemStart
        router.recordLatency(capability, itemLatencyMs)
        const matched = evaluateBatchFilter(filter, output)
        const chargeNano = p2pSellerId
          ? p2pPriceNano
          : filter && !matched
            ? BATCH_SCREEN_PRICE_NANO
            : fullPrice
        return {
          index,
          skill: item.skill,
          ok: true,
          matched,
          cache: cacheState,
          provider: providerId,
          p2pSellerId,
          chargeNano,
          latencyMs: itemLatencyMs,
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
    const p2pResults = results.filter((r) => r.ok && r.p2pSellerId && r.chargeNano > 0n)
    const platformChargeNano = results.reduce(
      (sum, r) => sum + (r.p2pSellerId ? 0n : BigInt(r.chargeNano)),
      0n
    )
    const totalChargeNano = results.reduce((sum, r) => sum + BigInt(r.chargeNano), 0n)
    const latencyMs = Date.now() - startedAt

    let settlement = null
    if (totalChargeNano > 0n) {
      const subKeyId = req._authSubKey?.id || null
      if (p2pResults.length > 0) {
        ledger.releaseReservation(authResult.reservationId)
        for (const pr of p2pResults) {
          const itemRsv = ledger.reserve(authResult.buyerId, pr.chargeNano, 'call', subKeyId)
          if (itemRsv) {
            const p2pSettle = ledger.settleP2P({
              reservationId: itemRsv,
              buyerId: authResult.buyerId,
              sellerId: pr.p2pSellerId,
              capability: `act:${pr.skill}`,
              grossNano: pr.chargeNano,
              units: 1,
              latencyMs: pr.latencyMs || latencyMs,
            })
            if (!settlement) settlement = p2pSettle
          }
        }
        if (platformChargeNano > 0n) {
          const remRsv = ledger.reserve(authResult.buyerId, platformChargeNano, 'call', subKeyId)
          settlement = ledger.settlePlatformService({
            reservationId: remRsv,
            buyerId: authResult.buyerId,
            capability: 'batch.signal_gated',
            grossNano: platformChargeNano,
            units: results.filter((r) => r.ok && !r.p2pSellerId).length,
            latencyMs,
          })
        }
      } else {
        settlement = ledger.settlePlatformService({
          reservationId: authResult.reservationId,
          buyerId: authResult.buyerId,
          capability: 'batch.signal_gated',
          grossNano: totalChargeNano,
          units: results.filter((r) => r.ok).length,
          latencyMs,
        })
      }
      if (settlement?.receiptId) {
        ledger.attachReceiptProof(settlement.receiptId, {
          input: { items: items.map((i) => ({ skill: i.skill, input: i.input || {} })), onlyFullChargeWhere: body.onlyFullChargeWhere ?? null },
          output: results.map((r) => ({ index: r.index, skill: r.skill, ok: r.ok, matched: r.matched, error: r.error || null })),
        })
      }
      for (const r of results) {
        if (r.ok && r.fullOutputForCache && !r.p2pSellerId && cacheableSkillConfig(r.skill)) {
          notarizedCache.put(r.skill, items[r.index].input || {}, {
            output: r.fullOutputForCache,
            sourceReceiptId: settlement?.receiptId || null,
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
        costUsd: nanoToUsd(totalChargeNano, 6),
        reservedUsd: nanoToUsd(reserveNano, 6),
        screeningFeeUsd: '0.001000',
        onlyFullChargeWhere: body.onlyFullChargeWhere ?? null,
        latencyMs,
        items: results.map((r) => {
          const { chargeNano, ...rest } = r
          return { ...rest, chargeUsd: nanoToUsd(chargeNano, 6) }
        }),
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
      const created = await watchtower.createMonitor({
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

  // Programmable autonomous webhook triggers (`/v1/triggers`).
  if (pathname === '/v1/triggers' && method === 'GET') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    helpers.sendJson(res, 200, { triggers: watchtower.listTriggersForAgent(agent.id), pricePerEvalUsd: '0.001000' })
    return true
  }

  if (pathname === '/v1/triggers' && method === 'POST') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    if (req._authSubKey) {
      try {
        ledger.assertSubKeyPolicy(req._authSubKey.id, ['platform:watchtower'], watchtower.triggerEvalPriceNano)
      } catch (err) {
        helpers.sendJson(res, err.statusCode || 403, { error: err.message, subKeyId: req._authSubKey.id })
        return true
      }
    }
    const body = await helpers.readJsonBody(req)
    try {
      const created = await watchtower.createTrigger({
        ownerAgentId: agent.id,
        kind: body.kind,
        webhookUrl: body.webhookUrl,
        targetUrl: body.targetUrl || body.url || null,
        query: body.query || body.q || null,
        minEdgePct: body.minEdgePct,
        chain: body.chain,
        address: body.address,
        maxSafetyScore: body.maxSafetyScore,
        intervalSeconds: body.intervalSeconds,
        fireOnInitial: body.fireOnInitial,
      })
      const evaluated = await watchtower.evaluateTrigger(created.id)
      helpers.sendJson(res, 201, { ok: true, trigger: evaluated })
    } catch (err) {
      helpers.sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return true
  }

  const trgRunMatch = pathname.match(/^\/v1\/triggers\/([^/]+)\/run$/)
  if (trgRunMatch && method === 'POST') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    const triggerId = decodeURIComponent(trgRunMatch[1])
    const existing = watchtower.triggers.get(triggerId)
    if (!existing || existing.ownerAgentId !== agent.id) {
      helpers.sendJson(res, 404, { error: `Unknown trigger: ${triggerId}` })
      return true
    }
    const evaluated = await watchtower.evaluateTrigger(triggerId)
    helpers.sendJson(res, 200, { ok: true, trigger: evaluated })
    return true
  }

  const trgDelMatch = pathname.match(/^\/v1\/triggers\/([^/]+)$/)
  if (trgDelMatch && method === 'DELETE') {
    const agent = helpers.authenticateBearer(req, ledger)
    if (!agent) {
      helpers.sendJson(res, 401, { error: 'Missing or invalid Authorization bearer key' })
      return true
    }
    try {
      helpers.sendJson(res, 200, { ok: true, trigger: watchtower.deactivateTrigger(agent.id, decodeURIComponent(trgDelMatch[1])) })
    } catch (err) {
      helpers.sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return true
  }

  // Public embeddable SVG badges.
  if (method === 'GET' && pathname === '/badge/x402.svg') {
    const targetUrl = String(url.searchParams.get('url') || '').trim()
    let state
    if (!targetUrl) {
      state = { state: 'unmonitored', color: '#64748b', label: 'Switch406', message: 'unmonitored' }
    } else {
      const mon = watchtower.findBadgeMonitor({ kind: 'endpoint', targetUrl })
      if (mon && mon.active && mon.lastProbeAt) {
        state = watchtower.getBadgeStateForMonitor(mon)
      } else {
        let matchedOrigin = false
        try {
          const parsedTarget = new URL(targetUrl)
          const parsedOrigin = new URL(origin)
          matchedOrigin = parsedTarget.origin === parsedOrigin.origin && /^\/(v1\/(act|fast|sessions\/x402|chat\/completions|images\/generations|proxy)|s\/@)/.test(parsedTarget.pathname)
        } catch {
          matchedOrigin = false
        }
        if (matchedOrigin) {
          state = { state: 'verified', color: '#22c55e', label: 'Switch406 x402', message: 'verified · Base USDC' }
        } else {
          const cacheKey = targetUrl.toLowerCase()
          const cached = BADGE_VERIFY_CACHE.get(cacheKey)
          const now = Date.now()
          if (cached && now - cached.ts < (cached.verified ? 3_600_000 : 300_000)) {
            state = cached.verified
              ? { state: 'verified', color: '#22c55e', label: 'Switch406 x402', message: 'verified · 402 compliant' }
              : { state: 'unverified', color: '#64748b', label: 'Switch406 x402', message: 'unverified' }
          } else {
            let verified = false
            try {
              await isLoopbackAllowed(targetUrl, ctx.allowLoopbackInspectorForTest)
              if (helpers.consumeIpRateWindow(ctx.publicFunnelLimits, `badge:${clientIp}`, 20)) {
                let probe = await fetch(targetUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: '{}',
                  redirect: 'manual',
                  signal: AbortSignal.timeout(4_000),
                })
                if (probe.status === 405) {
                  probe = await fetch(targetUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(4_000) })
                }
                if (probe.status === 402) {
                  const hasHdr = Boolean(probe.headers.get('payment-required'))
                  let hasJson = false
                  if (!hasHdr) {
                    const txt = await probe.text().catch(() => '')
                    try {
                      const j = JSON.parse(txt)
                      hasJson = Boolean(j?.x402Version || (Array.isArray(j?.accepts) && j.accepts.length > 0))
                    } catch {
                      hasJson = false
                    }
                  }
                  verified = hasHdr || hasJson
                }
              }
            } catch {
              verified = false
            }
            setBadgeCache(cacheKey, { verified, ts: now })
            state = verified
              ? { state: 'verified', color: '#22c55e', label: 'Switch406 x402', message: 'verified · 402 compliant' }
              : { state: 'unverified', color: '#64748b', label: 'Switch406 x402', message: 'unverified' }
          }
        }
      }
    }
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
