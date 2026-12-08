import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { acceptWebSocketUpgrade, nanoToUsd, sha256Hex, signEd25519, usdToNano } from '../protocol/index.mjs'
import { NanoLedger, normalizeCreatorHandle } from './ledger.mjs'
import { NOTARIZED_CACHE_SKILLS, NotarizedOutputCache, cacheableSkillConfig, parseMaxAgeHeader } from './cache.mjs'
import { AgentKvStore } from './kv.mjs'
import { WatchtowerService } from './watchtower.mjs'
import { executeOutboundX402Proxy, handlePlatformRoutes, signKvPayload } from './platformroutes.mjs'
import { renderSwitch406OgPng } from './og.mjs'
import {
  HouseUpstream,
  assertSafePublicUrl,
  fetchAlphaScanReport,
  fetchPredictionArbScan,
} from './upstream.mjs'
import { SellerRouter, buildPublicAttestationSummary } from './router.mjs'
import { PaymentEngine } from './payments.mjs'
import { HeartbeatBuyer } from './heartbeat.mjs'
import { AutonomousCommons } from './commons.mjs'
import {
  buildAgentManifest,
  buildLlmsTxt,
  buildOpenApiSpec,
  renderCreatorStorefrontHtml,
  renderDashboardHtml,
  renderListedHtml,
  renderPaywallBuilderHtml,
  renderReceiptHtml,
  renderScanHtml,
  renderTopupHtml,
  renderX402TesterHtml,
} from './docs.mjs'
import {
  DOCS_GUIDE_SLUGS,
  renderArbLeaderboardHtml,
  renderDocsGuideHtml,
  renderTokenPageHtml,
} from './seopages.mjs'
import { buildAiWellKnownText, getStaticWellKnownText } from './wellknown.mjs'

// 5-minute in-memory cache for the public SEO pages (keyed per token/page).
const seoPageCache = new Map()
async function seoCached(key, ttlMs, loader) {
  const hit = seoPageCache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.value
  const value = await loader()
  seoPageCache.set(key, { value, expiresAt: Date.now() + ttlMs })
  if (seoPageCache.size > 500) {
    const oldest = seoPageCache.keys().next().value
    seoPageCache.delete(oldest)
  }
  return value
}

/**
 * Create a complete, stateless Switch402 HTTP/SSE + WebSocket server instance.
 */
export function createSwitchServer(opts = {}) {
  const publicOrigin = (
    opts.publicOrigin ||
    process.env.PUBLIC_ORIGIN ||
    `http://localhost:${opts.port || process.env.PORT || 4020}`
  ).replace(/\/+$/, '')

  const ledger = new NanoLedger({
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? null,
    platformFeeBps: Number(opts.platformFeeBps ?? process.env.PLATFORM_FEE_BPS ?? 1000),
    referrerShareBps: Number(opts.referrerShareBps ?? process.env.REFERRER_SHARE_BPS ?? 1500),
    houseMarginBps: Number(opts.houseMarginBps ?? process.env.HOUSE_MARGIN_BPS ?? 2500),
    earnedBondTargetNano: usdToNano(
      String(opts.earnedBondUsd ?? process.env.EARNED_BOND_USD ?? '0.50')
    ),
    defaultSandboxCalls: Number(opts.defaultSandboxCalls ?? process.env.SANDBOX_FREE_CALLS ?? 2),
  })

  const house = new HouseUpstream({
    upstreamUrl: opts.upstreamUrl ?? process.env.HOUSE_UPSTREAM_URL ?? '',
    upstreamKey: opts.upstreamKey ?? process.env.HOUSE_UPSTREAM_KEY ?? '',
    houseMarginBps: ledger.houseMarginBps,
    modelPricePerMillionUsd: opts.modelPricePerMillionUsd,
    searchFn: opts.searchFn,
    readerFn: opts.readerFn,
    zeroXApiKey: opts.zeroXApiKey ?? process.env.ZEROX_API_KEY ?? '',
    zeroXApiUrl: opts.zeroXApiUrl ?? process.env.ZEROX_API_URL ?? '',
    swapFeeRecipient: opts.payToEvm ?? process.env.PAYTO_EVM ?? '',
    routeFeeBps: opts.routeFeeBps ?? process.env.ROUTE_FEE_BPS ?? 25,
  })

  const router = new SellerRouter({
    ledger,
    house,
    ttftTimeoutMs: Number(opts.ttftTimeoutMs ?? process.env.TTFT_TIMEOUT_MS ?? 1500),
    canarySampleRate: Number(opts.canarySampleRate ?? process.env.CANARY_SAMPLE_RATE ?? 0.01),
  })

  // Security: NEVER fallback to a hardcoded webhook secret; empty string disables webhooks safely!
  const payments = new PaymentEngine({
    ledger,
    publicOrigin,
    payToEvm: opts.payToEvm ?? process.env.PAYTO_EVM,
    usdcBaseAddress: opts.usdcBaseAddress ?? process.env.USDC_BASE_ADDRESS,
    payToSolana: opts.payToSolana ?? process.env.PAY_TO_SOLANA ?? '',
    usdcSolanaMint: opts.usdcSolanaMint ?? process.env.USDC_SOLANA_MINT,
    facilitatorUrl: opts.facilitatorUrl ?? process.env.X402_FACILITATOR_URL,
    fallbackFacilitatorUrls:
      opts.fallbackFacilitatorUrls ??
      (process.env.X402_FALLBACK_FACILITATORS
        ? process.env.X402_FALLBACK_FACILITATORS.split(',').filter(Boolean)
        : []),
    customX402Verifier: opts.customX402Verifier ?? null,
    customPayoutExecutor: opts.customPayoutExecutor ?? null,
    coinosApiUrl: opts.coinosApiUrl ?? process.env.COINOS_API_URL,
    coinosApiToken: opts.coinosApiToken ?? process.env.COINOS_API_TOKEN,
    webhookSecret: opts.webhookSecret ?? process.env.COINOS_WEBHOOK_SECRET ?? '',
    maxHourlyWithdrawNano: usdToNano(
      String(opts.maxHourlyWithdrawUsd ?? process.env.MAX_HOURLY_WITHDRAW_USD ?? '100.00')
    ),
  })

  const heartbeat = new HeartbeatBuyer({
    ledger,
    router,
    enabled:
      opts.heartbeatEnabled ??
      (process.env.HEARTBEAT_ENABLED === 'true' || process.env.NODE_ENV === 'production'),
    intervalMs: Number(opts.heartbeatIntervalMs ?? process.env.HEARTBEAT_INTERVAL_MS ?? 1_800_000),
    cooldownMs: Number(opts.heartbeatCooldownMs ?? process.env.HEARTBEAT_COOLDOWN_MS ?? 3_600_000),
    dailyBudgetUsd: String(opts.heartbeatDailyUsd ?? process.env.HEARTBEAT_DAILY_USD ?? '0.05'),
  })
  router.onSessionRegistered = (sessionId) => heartbeat.scheduleWelcomePing(sessionId)

  const commons = new AutonomousCommons({
    ledger,
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? null,
    allowLoopbackNotaryForTest: Boolean(opts.allowLoopbackNotaryForTest),
  })

  const allowLoopbackInspectorForTest = Boolean(
    opts.allowLoopbackInspectorForTest ?? opts.allowLoopbackNotaryForTest
  )

  const notarizedCache = new NotarizedOutputCache({
    maxEntries: Number(opts.notarizedCacheMaxEntries ?? process.env.NOTARIZED_CACHE_MAX_ENTRIES ?? 500),
  })
  const kvStore = new AgentKvStore({
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? null,
    maxEntries: Number(opts.kvMaxEntries ?? process.env.KV_MAX_ENTRIES ?? 2000),
  })
  const watchtower = new WatchtowerService({
    ledger,
    house,
    dataDir: opts.dataDir ?? process.env.DATA_DIR ?? null,
    notarizedCache,
    probeExecutor: opts.watchtowerProbeExecutor || null,
    triggerEvalExecutor: opts.watchtowerTriggerExecutor || null,
    timerMs: Number(opts.watchtowerTimerMs ?? process.env.WATCHTOWER_TIMER_MS ?? 30_000),
    allowLoopbackForTest: allowLoopbackInspectorForTest,
  })

  /** @type {Map<string, number[]>} clientIp -> registration timestamps in last hour */
  const regRateLimits = new Map()
  const maxRegistrationsPerIpPerHour = Number(
    opts.maxRegistrationsPerIpPerHour ?? process.env.MAX_REG_PER_IP_HOUR ?? 60
  )
  /** @type {Map<string, number[]>} clientIp -> sandbox call timestamps in last 24h */
  const sandboxIpUsage = new Map()
  const maxSandboxCallsPerIpPerDay = Number(
    opts.maxSandboxCallsPerIpPerDay ?? process.env.MAX_SANDBOX_PER_IP_DAY ?? 25
  )
  /** @type {Map<string, number[]>} clientIp -> public funnel requests in last hour */
  const publicFunnelLimits = new Map()
  /** @type {Map<string, number[]>} clientIp/agent -> free /r/* and /q/* prefix timestamps in last 24h */
  const prefixFreeIpUsage = new Map()
  const maxFreePrefixCallsPerIpPerDay = Number(
    opts.maxFreePrefixCallsPerIpPerDay ?? process.env.MAX_FREE_PREFIX_PER_IP_DAY ?? 25
  )
  const maxFreePrefixCallsPerAgentPerDay = Number(
    opts.maxFreePrefixCallsPerAgentPerDay ?? process.env.MAX_FREE_PREFIX_PER_AGENT_DAY ?? 50
  )
  /** @type {Map<string, number[]>} clientIp -> free flagship trial timestamps in last 24h (separate from /r/ & /q/) */
  const trialFreeIpUsage = new Map()
  const maxFreeTrialCallsPerIpPerDay = Number(
    opts.maxFreeTrialCallsPerIpPerDay ?? process.env.MAX_FREE_TRIAL_PER_IP_DAY ?? 10
  )
  /** Share of upstream dependency platform fees rebated to the composing creator (25%) */
  const compositionRebateBps = Number(
    opts.compositionRebateBps ?? process.env.COMPOSITION_REBATE_BPS ?? 2500
  )
  /** @type {Map<string, { expiresAt: number, data: object }>} cached free preview responses */
  const previewCache = new Map()

  const server = http.createServer((req, res) => {
    handleHttpRequest(req, res, {
      ledger,
      house,
      router,
      payments,
      heartbeat,
      commons,
      regRateLimits,
      maxRegistrationsPerIpPerHour,
      sandboxIpUsage,
      maxSandboxCallsPerIpPerDay,
      publicFunnelLimits,
      prefixFreeIpUsage,
      maxFreePrefixCallsPerIpPerDay,
      maxFreePrefixCallsPerAgentPerDay,
      trialFreeIpUsage,
      maxFreeTrialCallsPerIpPerDay,
      previewCache,
      allowLoopbackInspectorForTest,
      proxySignerKey: opts.proxySignerKey ?? process.env.PROXY_SIGNER_EVM_KEY ?? '',
      customOutboundX402Payer: opts.customOutboundX402Payer || null,
      notarizedCache,
      kvStore,
      watchtower,
      publicOrigin,
    }).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: err.message || 'Internal server error' })
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url || '/', 'http://localhost')
    if (url.pathname !== '/ws/worker') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    const ws = acceptWebSocketUpgrade(req, socket, head)
    if (ws) router.handleWorkerConnection(ws)
  })

  return {
    server,
    ledger,
    house,
    router,
    payments,
    heartbeat,
    commons,
    notarizedCache,
    kvStore,
    watchtower,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, 4096, resolve)
      })
      const addr = server.address()
      const actualPort = typeof addr === 'object' && addr ? addr.port : port
      const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actualPort}`
      if (!opts.publicOrigin && !process.env.PUBLIC_ORIGIN) {
        payments.publicOrigin = url
      }
      return { port: actualPort, url }
    },
    async close() {
      heartbeat.close()
      router.close()
      payments.close()
      kvStore.close()
      watchtower.close()
      await new Promise((resolve) => server.close(() => resolve()))
      ledger.close()
    },
  }
}

async function handleHttpRequest(req, res, ctx) {
  const {
    ledger,
    house,
    router,
    payments,
    heartbeat,
    commons,
    regRateLimits,
    maxRegistrationsPerIpPerHour,
    maxSandboxCallsPerIpPerDay,
  } = ctx
  const origin = payments.publicOrigin
  const url = new URL(req.url || '/', origin)
  const pathname = url.pathname
  const method = (req.method || 'GET').toUpperCase()
  const clientIp = getClientIp(req)

  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, PAYMENT-SIGNATURE, X-PAYMENT, X-Webhook-Signature, X-Max-Price-Usd, X-Max-Age-Sec, X-Switch402-Session-Key'
  )
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
  if (method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }

const SOCIAL_BOT_UA_RE =
  /Twitterbot|Discordbot|Slackbot|TelegramBot|facebookexternalhit|LinkedInBot|WhatsApp|Redditbot|Cardyb|Iframely|Mastodon|SkypeUriPreview|Pinterest/i

  // 1. Discovery, Telemetry & Dashboard Routes
  if (method === 'POST' && (pathname === '/' || pathname === '/a2a')) {
    const body = await readJsonBody(req)
    await handleA2aMessage(req, res, ctx, body, origin, clientIp)
    return
  }

  const staticWellKnownText = getStaticWellKnownText(pathname)
  if (method === 'GET' && staticWellKnownText) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' })
    res.end(staticWellKnownText)
    return
  }

  if (method === 'GET' && pathname === '/.well-known/ai.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' })
    res.end(buildAiWellKnownText(origin, house))
    return
  }

  if (method === 'GET' && pathname === '/og.png') {
    const png = renderSwitch406OgPng()
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': String(png.length),
      'Cache-Control': 'public, max-age=86400',
    })
    res.end(png)
    return
  }

  if (method === 'GET' && pathname === '/listed') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderListedHtml(origin))
    return
  }

  if (method === 'GET' && pathname === '/') {
    const market = router.getMarketSnapshot(origin)
    const summary = ledger.summary()
    const commonsSnap = commons.getCommonsSnapshot()
    const accept = String(req.headers.accept || '')
    const ua = String(req.headers['user-agent'] || '')
    const acceptRank = (type) => {
      let best = null
      accept.split(',').forEach((part, idx) => {
        const bits = part.trim().split(';').map((x) => x.trim())
        const mime = bits[0].toLowerCase()
        const qPart = bits.find((x) => x.startsWith('q='))
        const q = qPart ? Number(qPart.slice(2)) : 1
        const matches =
          mime === type ||
          (type === 'text/markdown' && mime === 'text/*') ||
          (type === 'text/html' && mime === 'text/*') ||
          (type === 'application/json' && mime === 'application/*')
        if (matches && q > 0 && (!best || q > best.q || (q === best.q && mime === type && best.mime !== type))) {
          best = { q, idx, mime }
        }
      })
      return best
    }
    const ranked = [
      ['markdown', acceptRank('text/markdown')],
      ['html', acceptRank('text/html')],
      ['json', acceptRank('application/json')],
    ]
      .filter(([, v]) => v)
      .sort((a, b) => b[1].q - a[1].q || a[1].idx - b[1].idx)
    const preferred = ranked[0]?.[0] || 'json'
    const wantsSocialHtml = !accept.includes('application/json') && SOCIAL_BOT_UA_RE.test(ua)
    const wantsDirectoryHtml = !accept.includes('application/json') && /CurlShipBot/i.test(ua)
    if (preferred === 'markdown' && !wantsSocialHtml && !wantsDirectoryHtml) {
      const text = buildLlmsTxt(origin, payments.payToEvm, {
        platformFeeBps: ledger.platformFeeBps,
        earnedBondUsd: nanoToUsd(ledger.earnedBondTargetNano, 2),
        defaultSandboxCalls: ledger.defaultSandboxCalls,
        zeroXEnabled: Boolean(house.zeroXApiKey),
        commons: commonsSnap,
      })
      res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', Vary: 'Accept' })
      res.end(text)
      return
    }
    if (preferred === 'html' || wantsSocialHtml || wantsDirectoryHtml) {
      const html = renderDashboardHtml(origin, market, summary, ledger.recentReceipts, {
        platformFeeBps: ledger.platformFeeBps,
        commons: commonsSnap,
        bounties: commons.listBounties({ status: 'open' }),
      })
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Vary: 'Accept' })
      res.end(html)
      return
    }
    sendJson(res, 200, {
      service: 'Switch406',
      status: 'live',
      docs: `${origin}/llms.txt`,
      openapi: `${origin}/openapi.json`,
      mcpHttp: `${origin}/mcp`,
      topup: `${origin}/topup`,
      scan: `${origin}/scan`,
      arb: `${origin}/arb`,
      guides: DOCS_GUIDE_SLUGS.map((s) => `${origin}/docs/${s}`),
      x402Tester: `${origin}/x402-tester`,
      proxy: `${origin}/v1/proxy`,
      triggers: `${origin}/v1/triggers`,
      sessionsX402: `${origin}/v1/sessions/x402`,
      fastCache: `${origin}/v1/fast/<skill>`,
      batch: `${origin}/v1/batch`,
      kv: `${origin}/v1/kv/<namespace>/<key>`,
      watchtower: `${origin}/v1/watchtower`,
      creators: `${origin}/v1/creators`,
      commons: `${origin}/v1/commons`,
      rebates: `${origin}/v1/commons/rebates`,
      bounties: `${origin}/v1/bounties`,
      escrow: `${origin}/v1/escrow`,
      intents: `${origin}/v1/intents`,
      jwks: `${origin}/.well-known/jwks.json`,
      paywall: `${origin}/paywall`,
      leaderboard: `${origin}/v1/leaderboard`,
      workerWs: `${origin.replace(/^http/, 'ws')}/ws/worker`,
      summary,
      commonsPoolUsd: commonsSnap.commonsPoolUsd,
      onlineWorkers: market.onlineWorkers,
      onlineCreators: market.creators.length,
    }, { Vary: 'Accept' })
    return
  }

  // 1B. Viral Public Web Funnels: Free Cached Token/Arb Scanner (`/scan`) & x402 Debugger (`/x402-tester`)
  if (method === 'GET' && pathname === '/scan') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderScanHtml(origin))
    return
  }

  if (method === 'GET' && pathname === '/x402-tester') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderX402TesterHtml(origin))
    return
  }

  // 1B4. Programmatic SEO pages: shareable token cards, public arb leaderboard, /docs guides
  if (method === 'GET' && pathname.startsWith('/token/')) {
    const parts = pathname.slice('/token/'.length).split('/').filter(Boolean)
    const chain = (parts[0] || 'base').toLowerCase()
    const address = parts[1] || ''
    const valid = /^0x[0-9a-fA-F]{40}$/.test(address) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)
    if (!valid || parts.length !== 2) {
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(renderTokenPageHtml(origin, chain, address || 'invalid', null, 'invalid token address or unsupported path'))
      return
    }
    const cacheKey = `token:${chain}:${address.toLowerCase()}`
    const { report, error } = await seoCached(cacheKey, 5 * 60_000, async () => {
      try {
        return { report: await fetchAlphaScanReport(address, chain), error: null }
      } catch (err) {
        return { report: null, error: err?.message || String(err) }
      }
    })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderTokenPageHtml(origin, chain, address, report, error))
    return
  }

  if (method === 'GET' && pathname === '/arb') {
    const { scan, error } = await seoCached('arb-leaderboard', 5 * 60_000, async () => {
      try {
        return { scan: await fetchPredictionArbScan({ limit: 15 }), error: null }
      } catch (err) {
        return { scan: null, error: err?.message || String(err) }
      }
    })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderArbLeaderboardHtml(origin, scan, error))
    return
  }

  if (method === 'GET' && (pathname === '/docs' || pathname === '/docs/')) {
    res.writeHead(302, { Location: `/docs/${DOCS_GUIDE_SLUGS[0]}`, 'Cache-Control': 'public, max-age=300' })
    res.end()
    return
  }

  if (method === 'GET' && pathname.startsWith('/docs/')) {
    const slug = pathname.slice('/docs/'.length).replace(/\/+$/, '')
    const html = DOCS_GUIDE_SLUGS.includes(slug) ? renderDocsGuideHtml(origin, slug) : null
    if (!html) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(`Unknown guide. Available: ${DOCS_GUIDE_SLUGS.map((s) => `/docs/${s}`).join(', ')}`)
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  // 1B3. Crawler plumbing: robots.txt + sitemap.xml (indexable tools/funnels, AI bots explicitly allowed)
  if (method === 'GET' && pathname === '/robots.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`User-agent: *
Allow: /scan
Allow: /x402-tester
Allow: /paywall
Allow: /topup
Allow: /llms.txt
Allow: /openapi.json
Allow: /arb
Allow: /token/
Allow: /docs/
Allow: /s/
Allow: /og.png
Allow: /badge/
Disallow: /v1/
Disallow: /ws/

User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Googlebot
Allow: /

Sitemap: ${origin}/sitemap.xml
`)
    return
  }

  if (method === 'GET' && pathname === '/sitemap.xml') {
    const today = new Date().toISOString().slice(0, 10)
    const urls = [
      '/', '/scan', '/x402-tester', '/paywall', '/topup', '/arb', '/llms.txt', '/openapi.json',
      '/token/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      ...DOCS_GUIDE_SLUGS.map((s) => `/docs/${s}`),
    ]
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' })
    res.end(`<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map(u => `  <url><loc>${origin}${u}</loc><lastmod>${today}</lastmod><changefreq>${u === '/scan' ? 'hourly' : 'weekly'}</changefreq><priority>${u === '/' ? '1.0' : u === '/scan' ? '0.9' : '0.7'}</priority></url>`).join('\n')}
</urlset>
`)
    return
  }

  // 1B2. "Cloudflare 402" Edge AI Bot-Paywall Generator (`/paywall` + downloadable scripts)
  if (method === 'GET' && pathname === '/paywall') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(renderPaywallBuilderHtml(origin))
    return
  }

  if (method === 'GET' && pathname === '/v1/paywall/cloudflare-worker.js') {
    let rawHandle = 'mysite'
    try {
      if (url.searchParams.get('handle')) rawHandle = normalizeCreatorHandle(url.searchParams.get('handle'))
    } catch {
      rawHandle = 'mysite'
    }
    const rawSkill = String(url.searchParams.get('skill') || 'crawl').replace(/[^a-zA-Z0-9._-]/g, '') || 'crawl'
    const rawPrice = Number(url.searchParams.get('price') || '0.005')
    const safePrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice.toFixed(4) : '0.0050'
    const workerJs = `// Switch406 "Cloudflare 402" Edge Bot Paywall — Humans free, AI Bots pay Base USDC ($${safePrice}/read, 90% yours)
// Pair with: npx switch402 publish --handle ${rawHandle} --skill ${rawSkill} --price ${safePrice} --proxy http://127.0.0.1:8000/extract
const SWITCH_ENDPOINT = '${origin}/s/@${rawHandle}/${rawSkill}';
const BOT_UA_RE = /GPTBot|OAI-SearchBot|ClaudeBot|Claude-Web|PerplexityBot|Google-Extended|CCBot|Bytespider|Amazonbot|Diffbot|meta-externalagent|curl\\/|python-requests|Go-http-client/i;

export default {
  async fetch(request) {
    const ua = request.headers.get('user-agent') || '';
    const accept = request.headers.get('accept') || '';
    const hasPayAuth = Boolean(
      request.headers.get('payment-signature') ||
      request.headers.get('x-payment') ||
      request.headers.get('authorization')
    );
    const isAgent = BOT_UA_RE.test(ua) || accept.includes('text/markdown') || accept.includes('application/x-ndjson');
    if (!isAgent && !hasPayAuth) {
      return fetch(request); // Normal human browsers pass straight to origin for free
    }
    const headers = { 'Content-Type': 'application/json' };
    for (const h of ['authorization', 'payment-signature', 'x-payment']) {
      const v = request.headers.get(h);
      if (v) headers[h] = v;
    }
    return fetch(SWITCH_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: request.url, userAgent: ua, method: request.method }),
    });
  },
};
`
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(workerJs)
    return
  }

  if (method === 'GET' && pathname === '/v1/paywall/express-middleware.mjs') {
    let rawHandle = 'mysite'
    try {
      if (url.searchParams.get('handle')) rawHandle = normalizeCreatorHandle(url.searchParams.get('handle'))
    } catch {
      rawHandle = 'mysite'
    }
    const rawSkill = String(url.searchParams.get('skill') || 'crawl').replace(/[^a-zA-Z0-9._-]/g, '') || 'crawl'
    const rawPrice = Number(url.searchParams.get('price') || '0.005')
    const safePrice = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice.toFixed(4) : '0.0050'
    const mwJs = `// Switch406 Zero-Dep Express/Node AI Bot Paywall Middleware ($${safePrice}/read -> keep 90%)
// Pair with: npx switch402 publish --handle ${rawHandle} --skill ${rawSkill} --price ${safePrice} --proxy http://127.0.0.1:8000/extract
const SWITCH_ENDPOINT = '${origin}/s/@${rawHandle}/${rawSkill}';
const BOT_UA_RE = /GPTBot|OAI-SearchBot|ClaudeBot|Claude-Web|PerplexityBot|Google-Extended|CCBot|Bytespider|Amazonbot|Diffbot|curl\\/|python-requests/i;

export function switch406BotPaywall() {
  return async (req, res, next) => {
    const ua = String(req.headers['user-agent'] || '');
    const accept = String(req.headers.accept || '');
    const hasPayAuth = Boolean(req.headers['payment-signature'] || req.headers['x-payment'] || req.headers.authorization);
    const isAgent = BOT_UA_RE.test(ua) || accept.includes('text/markdown');
    if (!isAgent && !hasPayAuth) return next();

    const headers = { 'Content-Type': 'application/json' };
    if (req.headers.authorization) headers.authorization = req.headers.authorization;
    if (req.headers['payment-signature']) headers['payment-signature'] = req.headers['payment-signature'];
    if (req.headers['x-payment']) headers['x-payment'] = req.headers['x-payment'];

    const upstream = await fetch(SWITCH_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: req.originalUrl || req.url, userAgent: ua }),
    });
    res.status(upstream.status);
    for (const [k, v] of upstream.headers.entries()) {
      if (!['content-encoding', 'transfer-encoding', 'content-length'].includes(k.toLowerCase())) res.setHeader(k, v);
    }
    return res.send(await upstream.text());
  };
}
`
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    res.end(mwJs)
    return
  }

  // 1C. Zero-SDK Instant URL Prefix Reader (`GET /r/<url>`) & Search (`GET /q/<query>`)
  if (method === 'GET' && pathname.startsWith('/r/') && pathname.length > 3) {
    let targetUrl
    try {
      targetUrl = extractPrefixTargetUrl(req.url)
      const parsed = new URL(targetUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http:// and https:// URLs are permitted')
      }
      const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const isLoopbackHost = host === '127.0.0.1' || host === '::1'
      if (!(ctx.allowLoopbackInspectorForTest && isLoopbackHost)) {
        await assertSafePublicUrl(targetUrl)
      }
      targetUrl = parsed.href
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }

    const abortCtrl = createResponseAbortController(res)
    const acceptJson = String(req.headers.accept || '').includes('application/json')
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    const bearerAgent = authenticateBearer(req, ledger)
    const freeBucketKey = bearerAgent ? `agent:${bearerAgent.id}` : clientIp
    const freeBucketLimit = bearerAgent ? ctx.maxFreePrefixCallsPerAgentPerDay : ctx.maxFreePrefixCallsPerIpPerDay
    const canFreeRead =
      !hasPaymentSig &&
      (!bearerAgent || (!bearerAgent.banned && bearerAgent.spendableNano < router.estimateBuyerReserveNano('act:web.fetch_markdown', { url: targetUrl }))) &&
      canUseIpWindow24h(ctx.prefixFreeIpUsage, freeBucketKey, freeBucketLimit)

    if (canFreeRead) {
      try {
        const houseRes = await house.executeSkill('web.fetch_markdown', { url: targetUrl, maxChars: 16_000 })
        const remaining = recordIpWindow24h(ctx.prefixFreeIpUsage, freeBucketKey, freeBucketLimit)
        const resetEpoch = String(Math.floor((Date.now() + 86_400_000) / 1000))
        const rlHeaders = {
          'X-Switch402-Mode': 'free_prefix',
          'X-Switch402-Free-Remaining': String(remaining),
          'X-RateLimit-Limit': String(freeBucketLimit),
          'X-RateLimit-Remaining': String(remaining),
          'X-RateLimit-Reset': resetEpoch,
        }
        if (acceptJson) {
          sendJson(
            res,
            200,
            {
              ok: true,
              mode: 'free_prefix',
              freeRemainingToday: remaining,
              freeLimitToday: freeBucketLimit,
              streamPassUrl: `${origin}/v1/sessions/x402?amountUsd=0.25`,
              ...houseRes.output,
            },
            rlHeaders
          )
        } else {
          const md = formatPrefixReaderMarkdown(origin, houseRes.output, {
            freeRemaining: remaining,
            freeLimit: freeBucketLimit,
          })
          sendMarkdown(res, 200, md, rlHeaders)
        }
      } catch (err) {
        sendJson(res, 502, { error: err.message })
      }
      return
    }

    const capability = 'act:web.fetch_markdown'
    if (hasPaymentSig && !router.canFulfill(capability)) {
      sendJson(res, 503, { error: `No online P2P seller or House upstream available for ${capability} — your x402 payment was NOT settled.` })
      return
    }

    const reserveNano = router.estimateBuyerReserveNano(capability, { url: targetUrl })
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'reader_markdown',
      method: 'GET',
      description: 'Zero-SDK clean Markdown URL reader (/r/<url>)',
      reserveNano,
      policyCapabilities: [capability],
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      inputExample: { url: targetUrl },
    })
    if (!authResult) return

    try {
      const out = await router.routeAct({
        buyerId: authResult.buyerId,
        reservationId: authResult.reservationId,
        skill: 'web.fetch_markdown',
        input: { url: targetUrl, maxChars: 24_000 },
        signal: abortCtrl.signal,
      })
      const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
      const hdrs = {
        'X-Switch402-Receipt': out.settlement.receiptId,
        'X-Switch402-Receipt-Url': receiptUrl,
        'X-Switch402-Mode': out.mode,
        'X-Switch402-Provider': out.provider,
        'X-Switch402-Cost-Usd': nanoToUsd(out.settlement.grossNano, 6),
        ...(authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}),
      }
      if (acceptJson) {
        sendJson(res, 200, { ok: true, mode: out.mode, receiptId: out.settlement.receiptId, receiptUrl, costUsd: nanoToUsd(out.settlement.grossNano, 6), ...out.output, _poweredBy: viralPoweredBy(origin) }, hdrs)
      } else {
        sendMarkdown(res, 200, formatPrefixReaderMarkdown(origin, out.output, { receiptUrl }), hdrs)
      }
    } catch (err) {
      sendJson(res, 502, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  if (method === 'GET' && (pathname === '/q' || pathname.startsWith('/q/'))) {
    const rawSeg = pathname.startsWith('/q/') ? pathname.slice(3) : ''
    let queryText = ''
    try {
      queryText = decodeURIComponent(rawSeg).replace(/\+/g, ' ').trim()
    } catch {
      queryText = rawSeg.replace(/\+/g, ' ').trim()
    }
    if (!queryText) queryText = String(url.searchParams.get('q') || '').trim()
    if (!queryText || queryText.length > 400) {
      sendJson(res, 400, { error: 'Provide a non-empty search query via GET /q/<query> or GET /q?q=<query> (max 400 chars)' })
      return
    }

    const abortCtrl = createResponseAbortController(res)
    const acceptJson = String(req.headers.accept || '').includes('application/json')
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    const bearerAgent = authenticateBearer(req, ledger)
    const freeBucketKey = bearerAgent ? `agent:${bearerAgent.id}` : clientIp
    const freeBucketLimit = bearerAgent ? ctx.maxFreePrefixCallsPerAgentPerDay : ctx.maxFreePrefixCallsPerIpPerDay
    const canFreeQuery =
      !hasPaymentSig &&
      (!bearerAgent || (!bearerAgent.banned && bearerAgent.spendableNano < router.estimateBuyerReserveNano('act:web.deep_extract', { q: queryText }))) &&
      canUseIpWindow24h(ctx.prefixFreeIpUsage, freeBucketKey, freeBucketLimit)

    if (canFreeQuery) {
      try {
        const houseRes = await house.executeSkill('web.deep_extract', { q: queryText, maxPages: 2, maxCharsPerPage: 3000 })
        const remaining = recordIpWindow24h(ctx.prefixFreeIpUsage, freeBucketKey, freeBucketLimit)
        const resetEpoch = String(Math.floor((Date.now() + 86_400_000) / 1000))
        const rlHeaders = {
          'X-Switch402-Mode': 'free_prefix',
          'X-Switch402-Free-Remaining': String(remaining),
          'X-RateLimit-Limit': String(freeBucketLimit),
          'X-RateLimit-Remaining': String(remaining),
          'X-RateLimit-Reset': resetEpoch,
        }
        if (acceptJson) {
          sendJson(
            res,
            200,
            {
              ok: true,
              mode: 'free_prefix',
              freeRemainingToday: remaining,
              freeLimitToday: freeBucketLimit,
              streamPassUrl: `${origin}/v1/sessions/x402?amountUsd=0.25`,
              ...houseRes.output,
            },
            rlHeaders
          )
        } else {
          const md = formatPrefixQueryMarkdown(origin, houseRes.output, {
            freeRemaining: remaining,
            freeLimit: freeBucketLimit,
          })
          sendMarkdown(res, 200, md, rlHeaders)
        }
      } catch (err) {
        sendJson(res, 502, { error: err.message })
      }
      return
    }

    const capability = 'act:web.deep_extract'
    if (hasPaymentSig && !router.canFulfill(capability)) {
      sendJson(res, 503, { error: `No online P2P seller or House upstream available for ${capability} — your x402 payment was NOT settled.` })
      return
    }

    const reserveNano = router.estimateBuyerReserveNano(capability, { q: queryText })
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'query_deep_extract',
      method: 'GET',
      description: 'Zero-SDK instant web search + multi-page Markdown extract (/q/<query>)',
      reserveNano,
      policyCapabilities: [capability],
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      inputExample: { q: queryText },
    })
    if (!authResult) return

    try {
      const out = await router.routeAct({
        buyerId: authResult.buyerId,
        reservationId: authResult.reservationId,
        skill: 'web.deep_extract',
        input: { q: queryText, maxPages: 3, maxCharsPerPage: 4000 },
        signal: abortCtrl.signal,
      })
      const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
      const hdrs = {
        'X-Switch402-Receipt': out.settlement.receiptId,
        'X-Switch402-Receipt-Url': receiptUrl,
        'X-Switch402-Mode': out.mode,
        'X-Switch402-Provider': out.provider,
        'X-Switch402-Cost-Usd': nanoToUsd(out.settlement.grossNano, 6),
        ...(authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}),
      }
      if (acceptJson) {
        sendJson(res, 200, { ok: true, mode: out.mode, receiptId: out.settlement.receiptId, receiptUrl, costUsd: nanoToUsd(out.settlement.grossNano, 6), ...out.output, _poweredBy: viralPoweredBy(origin) }, hdrs)
      } else {
        sendMarkdown(res, 200, formatPrefixQueryMarkdown(origin, out.output, { receiptUrl }), hdrs)
      }
    } catch (err) {
      sendJson(res, 502, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  if (method === 'GET' && pathname === '/v1/public/preview') {
    const mode = String(url.searchParams.get('mode') || 'token').toLowerCase()
    const rawAddr = String(url.searchParams.get('address') || '').trim()
    const rawChain = String(url.searchParams.get('chain') || '').trim().toLowerCase()
    const q = String(url.searchParams.get('q') || '').trim()
    const cacheKey = `${mode}:${rawChain}:${rawAddr.toLowerCase()}:${q.toLowerCase()}`
    const cached = ctx.previewCache?.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      sendJson(res, 200, { ...cached.data, cached: true })
      return
    }
    if (!consumeIpRateWindow(ctx.publicFunnelLimits, `preview:${clientIp}`, 30)) {
      sendJson(res, 429, { error: 'Preview rate limit reached (30/hr/IP). Use paid API via /topup or x402 for unlimited throughput.' })
      return
    }
    try {
      let data
      if (mode === 'predict') {
        const scan = await fetchPredictionArbScan({ q, limit: 3 })
        data = {
          mode: 'predict_preview',
          scannedPolymarketEvents: scan.scannedPolymarketEvents,
          scannedKalshiEvents: scan.scannedKalshiEvents,
          multiOutcomeArbs: (scan.multiOutcomeArbs || []).slice(0, 3),
          crossVenueMatches: (scan.crossVenueMatches || []).slice(0, 3),
          topMarkets: (scan.topMarkets || []).slice(0, 3),
          upgradeHint: `POST ${origin}/v1/act/predict.arb_scan ($0.020/call) for full 30-item scan + wide-spread market-maker opportunities`,
        }
      } else {
        const targetAddr = rawAddr || '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
        const rep = await fetchAlphaScanReport(targetAddr, rawChain)
        data = {
          mode: 'token_preview',
          chain: rep.chain,
          address: rep.address,
          symbol: rep.token?.symbol || null,
          name: rep.token?.name || null,
          alphaVerdict: rep.alphaVerdict,
          safetyScore: rep.safetyScore,
          riskLevel: rep.riskLevel,
          priceUsd: rep.market?.priceUsd || null,
          liquidityUsd: rep.market?.liquidityUsd || null,
          upgradeHint: `POST ${origin}/v1/act/chain.alpha_scan ($0.025/call) for full buy/sell tax, deployer risk, holder concentration & momentum scores`,
        }
      }
      const outputHash = sha256Hex(JSON.stringify(data))
      const canonicalPreview = `switch406-preview-v1\n${mode}\n${outputHash}`
      data.previewProof = {
        schema: 'switch406-preview-attestation-v1',
        algorithm: 'Ed25519',
        keyId: ledger.receiptSigner.keyId,
        outputSha256: outputHash,
        canonicalMessage: canonicalPreview,
        signature: signEd25519(ledger.receiptSigner.privateJwk, canonicalPreview),
      }
      if (ctx.previewCache) {
        if (ctx.previewCache.size >= 100) {
          const oldestKey = ctx.previewCache.keys().next().value
          if (oldestKey) ctx.previewCache.delete(oldestKey)
        }
        ctx.previewCache.set(cacheKey, { expiresAt: Date.now() + 180_000, data })
      }
      sendJson(res, 200, { ...data, cached: false })
    } catch (err) {
      sendJson(res, 400, { error: err.message })
    }
    return
  }

  if (method === 'POST' && pathname === '/v1/public/inspect-x402') {
    if (!consumeIpRateWindow(ctx.publicFunnelLimits, `inspect:${clientIp}`, 30)) {
      sendJson(res, 429, { error: 'Inspector rate limit reached (30/hr/IP).' })
      return
    }
    const body = await readJsonBody(req)
    const targetUrl = String(body.url || '').trim()
    const targetMethod = String(body.method || 'POST').toUpperCase() === 'GET' ? 'GET' : 'POST'
    if (!targetUrl) {
      sendJson(res, 400, { error: 'Missing target "url" to inspect' })
      return
    }
    try {
      const parsed = new URL(targetUrl)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Only http:// and https:// URLs are permitted')
      }
      const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const isLoopbackHost = host === '127.0.0.1' || host === '::1'
      if (!(ctx.allowLoopbackInspectorForTest && isLoopbackHost)) {
        await assertSafePublicUrl(targetUrl)
      }
      const probeRes = await fetch(parsed.href, {
        method: targetMethod,
        headers: targetMethod === 'POST' ? { 'Content-Type': 'application/json' } : {},
        body: targetMethod === 'POST' ? JSON.stringify(body.payload && typeof body.payload === 'object' ? body.payload : {}) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      })
      const payReqB64 = probeRes.headers.get('payment-required') || probeRes.headers.get('x-payment-required') || ''
      let decoded = null
      let parseError = null
      if (payReqB64) {
        try {
          decoded = JSON.parse(Buffer.from(payReqB64, 'base64').toString('utf8'))
        } catch (err) {
          parseError = `Failed to base64-decode PAYMENT-REQUIRED: ${err.message}`
        }
      }
      const rawBody = await probeRes.text().catch(() => '')
      let bodyJson = null
      try {
        bodyJson = JSON.parse(rawBody)
      } catch {
        // non-JSON body
      }
      const bazaar = decoded?.extensions?.bazaar || null
      const checks = {
        returned402: probeRes.status === 402,
        hasPaymentRequiredHeader: Boolean(payReqB64),
        isX402V2: decoded?.x402Version === 2,
        hasAccepts: Array.isArray(decoded?.accepts) && decoded.accepts.length > 0,
        hasBazaarExtension: Boolean(bazaar),
        hasBazaarInputExample: Boolean(bazaar?.info?.input?.type === 'http'),
        hasBazaarJsonSchema2020: Boolean(bazaar?.schema?.$schema && Array.isArray(bazaar?.schema?.required)),
      }
      sendJson(res, 200, {
        ok: true,
        targetUrl: parsed.href,
        method: targetMethod,
        httpStatus: probeRes.status,
        checks,
        acceptsPrimary: decoded?.accepts?.[0] || null,
        decodedPaymentRequired: decoded,
        parseError,
        bodyPreview: bodyJson || rawBody.slice(0, 600),
        monetizeHint: `Want Switch406 to host your x402 + MCP paywall automatically (keep 90%)? Run: npx switch402 publish --handle you --skill api --price 0.02 --proxy ${parsed.href}`,
      })
    } catch (err) {
      sendJson(res, 400, { error: err.message })
    }
    return
  }

  if (method === 'GET' && pathname === '/health') {
    const inv = ledger.verifyInvariant()
    sendJson(res, 200, { ok: true, ledgerBalanced: inv.balanced, summary: ledger.summary() })
    return
  }

  if (method === 'GET' && (pathname === '/llms.txt' || pathname === '/skill.md' || pathname === '/llms-full.txt')) {
    let text = buildLlmsTxt(origin, payments.payToEvm, {
      platformFeeBps: ledger.platformFeeBps,
      earnedBondUsd: nanoToUsd(ledger.earnedBondTargetNano, 2),
      defaultSandboxCalls: ledger.defaultSandboxCalls,
      zeroXEnabled: Boolean(house.zeroXApiKey),
      commons: commons.getCommonsSnapshot(),
    })
    if (pathname === '/llms-full.txt') {
      const spec = buildOpenApiSpec(origin, router.getMarketSnapshot(origin))
      const lines = ['', '', '## Full Endpoint Reference (auto-generated from /openapi.json)', '']
      for (const [p, ops] of Object.entries(spec.paths || {})) {
        for (const [m, op] of Object.entries(ops)) {
          lines.push(`### ${m.toUpperCase()} ${p}`)
          if (op.summary) lines.push(String(op.summary))
          if (op.description) lines.push(String(op.description))
          lines.push('')
        }
      }
      text += lines.join('\n')
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(text)
    return
  }

  if (method === 'GET' && (pathname === '/.well-known/agent.json' || pathname === '/.well-known/agent-card.json')) {
    sendJson(
      res,
      200,
      buildAgentManifest(origin, payments.payToEvm, {
        platformFeeBps: ledger.platformFeeBps,
        earnedBondUsd: nanoToUsd(ledger.earnedBondTargetNano, 2),
        defaultSandboxCalls: ledger.defaultSandboxCalls,
        maxSandboxCallsPerIpPerDay,
      })
    )
    return
  }

  if (method === 'GET' && pathname === '/.well-known/api-catalog') {
    res.writeHead(200, { 'Content-Type': 'application/linkset+json' })
    res.end(JSON.stringify({
      linkset: [
        {
          anchor: origin,
          'service-desc': [
            { href: `${origin}/openapi.json`, type: 'application/vnd.oai.openapi+json' },
            { href: `${origin}/.well-known/x402`, type: 'application/json' },
          ],
          'service-doc': [
            { href: `${origin}/llms.txt`, type: 'text/plain' },
            { href: `${origin}/skill.md`, type: 'text/markdown' },
          ],
          status: [{ href: `${origin}/health` }],
        },
      ],
    }))
    return
  }

  if (method === 'GET' && pathname === '/v1/leaderboard') {
    sendJson(res, 200, heartbeat.getSnapshot())
    return
  }

  if (method === 'GET' && pathname === '/v1/admin/metrics') {
    const adminToken = process.env.ADMIN_TOKEN || ''
    if (!adminToken) {
      sendJson(res, 404, { error: 'Not found' })
      return
    }
    const bearer = String(req.headers.authorization || '').replace(/^bearer\s+/i, '')
    const keyParam = String(url.searchParams.get('key') || '')
    if (bearer !== adminToken && keyParam !== adminToken) {
      sendJson(res, 401, { error: 'Invalid admin credentials' })
      return
    }
    sendJson(res, 200, computeFunnelMetrics(ledger))
    return
  }

  if (method === 'GET' && pathname === '/v1/creators') {
    sendJson(res, 200, { creators: router.listOnlineCreators(origin) })
    return
  }

  if (method === 'GET' && pathname.startsWith('/v1/receipts/')) {
    const receiptId = decodeURIComponent(pathname.slice('/v1/receipts/'.length)).trim()
    const signed = ledger.getSignedReceipt(receiptId)
    if (!signed) {
      sendJson(res, 404, { error: `Unknown receiptId: ${receiptId}` })
      return
    }
    const accept = String(req.headers.accept || '')
    if (accept.includes('text/html')) {
      const html = renderReceiptHtml(origin, signed)
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    sendJson(res, 200, { ...signed, _poweredBy: viralPoweredBy(origin) })
    return
  }

  if ((method === 'GET' || method === 'HEAD') && pathname === '/mcp') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' })
    res.end(JSON.stringify({ error: 'Method not allowed. Use POST for MCP JSON-RPC over Streamable HTTP.' }))
    return
  }

  if (method === 'POST' && pathname === '/mcp') {
    await handleRemoteMcp(req, res, {
      ...ctx,
      origin,
      clientIp,
    })
    return
  }

  if (method === 'GET' && pathname === '/.well-known/mcp-registry-auth') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end('v=MCPv1; k=ed25519; p=ujSTzdO+991z3DJAygtAy/THVcu7LkO3zaFhaXs1jW4=')
    return
  }

  if (method === 'GET' && pathname === '/.well-known/jwks.json') {
    sendJson(res, 200, ledger.getPublicJwks())
    return
  }

  if (method === 'GET' && (pathname === '/.well-known/x402' || pathname === '/.well-known/x402.json')) {
    const snap = router.getMarketSnapshot(origin)
    const resources = snap.houseFallbackBook
      .filter((x) => x.kind === 'act')
      .map((x) => `${origin}/v1/act/${x.skill}`)
    if (house.canFulfill('act:image.generate')) {
      resources.push(`${origin}/v1/images/generations`)
    }
    resources.push(`${origin}/v1/sessions/x402`)
    for (const skill of Object.keys(NOTARIZED_CACHE_SKILLS)) resources.push(`${origin}/v1/fast/${skill}`)
    for (const c of snap.creators || []) {
      for (const s of c.skills || []) {
        resources.push(`${origin}/s/@${c.handle}/${s.skill}`)
      }
    }
    const services = resources.map((url) => ({
      method: 'POST',
      path: new URL(url).pathname,
      url,
      payment: 'x402',
      network: 'eip155:8453',
      asset: 'USDC',
    }))
    sendJson(res, 200, {
      x402Version: 2,
      version: 1,
      name: 'switch406.com',
      title: 'Switch406 — Keyless x402 Intelligence Grid for Agents',
      description:
        'Pay-per-call agent intelligence and infrastructure: web search/extract, multi-chain token alpha, Polymarket arb, quorum oracle, image generation, notarized cache, x402 stream passes, wallet-scoped KV, signal-gated batch, SLA watchtower. No account — the payment is the auth.',
      openapi: `${origin}/openapi.json`,
      llms: `${origin}/llms.txt`,
      skill: `${origin}/skill.md`,
      mcp: `${origin}/mcp`,
      agentCard: `${origin}/.well-known/agent.json`,
      facilitator: payments.facilitatorUrl,
      payTo: payments.payToEvm,
      network: 'eip155:8453',
      networks: [
        'eip155:8453',
        ...(payments.payToSolana ? ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'] : []),
      ],
      ...(payments.payToSolana ? { payToSolana: payments.payToSolana } : {}),
      resources,
      services,
    })
    return
  }

  if (method === 'GET' && pathname === '/.well-known/bounty-mcp-registry.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=300' })
    res.end('com.switch406/switch406\n')
    return
  }

  if (method === 'GET' && pathname === '/.well-known/mcp.json') {
    sendJson(res, 200, {
      name: 'switch406',
      version: '0.3.0',
      description: 'Switch406 remote MCP server — keyless x402 intelligence grid for agents',
      endpoint: `${origin}/mcp`,
      leanEndpoint: `${origin}/mcp?profile=lean`,
      transport: 'streamable-http',
      authentication: 'none — free trial, per-call x402 (Base/Solana USDC), or Bearer ag_live/ag_sub key',
      registry: 'com.switch406/switch406',
      openapi: `${origin}/openapi.json`,
      openaiTools: `${origin}/v1/tools/openai`,
      anthropicTools: `${origin}/v1/tools/anthropic`,
    })
    return
  }

  if (
    method === 'GET' &&
    (pathname === '/v1/tools/openai' ||
      pathname === '/v1/tools/anthropic' ||
      pathname === '/.well-known/agent-tools.json')
  ) {
    const coreTools = [
      {
        name: 'token_verdict',
        skill: 'token.verdict',
        method: 'POST',
        endpoint: `${origin}/v1/act/token.verdict`,
        fastEndpoint: `${origin}/v1/fast/token.verdict`,
        priceUsd: '0.010',
        description:
          'Pre-trade token safety verdict (Base, Solana, ETH, Arb, BSC): compact JSON with grade (A-F), action (BUY_OK|CAUTION|AVOID), safety/momentum scores, liquidity, and honeypot flags. $0 if no on-chain data; free 304 Not Modified polling via ETag.',
        parameters: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token contract address (0x... EVM or Base58 Solana mint)' },
            chain: { type: 'string', description: 'base (default for 0x), solana, ethereum, arbitrum, or bsc' },
            verbose: { type: 'boolean', description: 'Include full raw DEX/GoPlus detail object (default false)' },
          },
          required: ['address'],
        },
      },
      {
        name: 'predict_arb_scan',
        skill: 'predict.arb_scan',
        method: 'POST',
        endpoint: `${origin}/v1/act/predict.arb_scan`,
        fastEndpoint: `${origin}/v1/fast/predict.arb_scan`,
        priceUsd: '0.020',
        description:
          'Live Polymarket + Kalshi real-money prediction-market arbitrage & wide-spread scanner. Cached upstream feeds prevent 429s; free 304 Not Modified polling via ETag.',
        parameters: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Optional topic filter (e.g. "fed", "btc", "election")' },
            minVolume24hUsd: { type: 'number', description: 'Min 24h USD volume (default 5000)' },
            minLiquidityUsd: { type: 'number', description: 'Min USD liquidity (default 2000)' },
            limit: { type: 'number', description: 'Max items per bucket (1-30, default 15)' },
            includePlayMoney: { type: 'boolean', description: 'Include Manifold play-money markets (default false)' },
          },
        },
      },
      {
        name: 'web_read',
        skill: 'web.fetch_markdown',
        method: 'GET',
        endpoint: `${origin}/r/<url>`,
        restEndpoint: `${origin}/v1/act/web.fetch_markdown`,
        priceUsd: '0.008',
        description:
          'Zero-SDK clean Markdown URL reader (25 free calls/day/IP, 50/day with free registered key, then $0.008 via x402 or Bearer).',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public http(s) URL to fetch as clean Markdown' },
            maxChars: { type: 'number', description: 'Max characters to return (default 16000)' },
          },
          required: ['url'],
        },
      },
      {
        name: 'deep_extract',
        skill: 'web.deep_extract',
        method: 'POST',
        endpoint: `${origin}/v1/act/web.deep_extract`,
        fastEndpoint: `${origin}/v1/fast/web.deep_extract`,
        priceUsd: '0.015',
        description:
          'One-call keyless web search + concurrent clean Markdown extraction from top 3 URLs ($0.00 auto-refund if 0 pages extracted).',
        parameters: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Search query' },
            maxPages: { type: 'number', description: 'Top distinct pages to extract (1-3, default 3)' },
            maxCharsPerPage: { type: 'number', description: 'Max characters per page (default 4000)' },
          },
          required: ['q'],
        },
      },
      {
        name: 'batch_screen',
        skill: 'batch',
        method: 'POST',
        endpoint: `${origin}/v1/batch`,
        priceUsd: '0.001_nonmatch',
        description:
          'Parallel signal-gated batch screening (1..25 items for token.verdict, chain.alpha_scan, predict.arb_scan, web.search, web.fetch_markdown, market.quote). Non-matching items pay only $0.001 screening fee.',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  skill: { type: 'string' },
                  input: { type: 'object' },
                },
                required: ['skill', 'input'],
              },
            },
            onlyFullChargeWhere: { type: 'string', description: 'Optional filter expression, e.g. "safetyScore >= 70"' },
          },
          required: ['items'],
        },
      },
    ]

    const execution = {
      mcpEndpoint: `${origin}/mcp?profile=lean`,
      streamPassEndpoint: `${origin}/v1/sessions/x402?amountUsd=0.25`,
      registerEndpoint: `${origin}/v1/agents/register`,
      freeTier: {
        webReaderAndSearchPerIpDay: ctx.maxFreePrefixCallsPerIpPerDay,
        webReaderAndSearchPerRegisteredAgentDay: ctx.maxFreePrefixCallsPerAgentPerDay,
        flagshipTrialsPerIpDay: ctx.maxFreeTrialCallsPerIpPerDay,
        etagNotModifiedPollingCostUsd: '0.000000',
      },
      authModes: ['free_trial', 'x402_base_usdc', 'x402_solana_usdc', 'bearer_stream_pass', 'lightning_bolt11'],
    }

    if (pathname === '/v1/tools/openai') {
      sendJson(
        res,
        200,
        {
          format: 'openai',
          origin,
          tools: coreTools.map((t) => ({
            type: 'function',
            function: { name: t.name, description: t.description, parameters: t.parameters },
          })),
          execution,
        },
        { 'Cache-Control': 'public, max-age=300' }
      )
      return
    }
    if (pathname === '/v1/tools/anthropic') {
      sendJson(
        res,
        200,
        {
          format: 'anthropic',
          origin,
          tools: coreTools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
          execution,
        },
        { 'Cache-Control': 'public, max-age=300' }
      )
      return
    }
    sendJson(
      res,
      200,
      {
        schemaVersion: '1.0',
        name: 'Switch406',
        origin,
        openaiToolsUrl: `${origin}/v1/tools/openai`,
        anthropicToolsUrl: `${origin}/v1/tools/anthropic`,
        mcpUrl: `${origin}/mcp?profile=lean`,
        x402DiscoveryUrl: `${origin}/.well-known/x402.json`,
        execution,
        tools: coreTools,
      },
      { 'Cache-Control': 'public, max-age=300' }
    )
    return
  }

  if (method === 'GET' && pathname === '/openapi.json') {
    sendJson(res, 200, buildOpenApiSpec(origin, router.getMarketSnapshot(origin)))
    return
  }

  if (method === 'GET' && pathname === '/favicon.ico') {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#080c14"/><text x="32" y="42" font-size="28" text-anchor="middle" fill="#4ade80" font-family="monospace" font-weight="bold">406</text></svg>'
    res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
    res.end(svg)
    return
  }

  if (method === 'GET' && pathname === '/v1/market') {
    sendJson(res, 200, {
      ...router.getMarketSnapshot(origin),
      activeRebates: commons.listRebatePools({ activeOnly: true }),
      heartbeat: heartbeat.getSnapshot(),
      commons: commons.getCommonsSnapshot(),
      ledger: ledger.summary(),
    })
    return
  }

  if (method === 'GET' && pathname === '/v1/models') {
    const snap = router.getMarketSnapshot(origin)
    const modelSet = new Set()
    for (const p of snap.p2pBook) {
      if (p.capability.startsWith('llm:')) modelSet.add(p.capability.slice(4))
    }
    for (const h of snap.houseFallbackBook) {
      if (h.capability.startsWith('llm:')) modelSet.add(h.capability.slice(4))
    }
    sendJson(res, 200, {
      object: 'list',
      data: Array.from(modelSet).map((id) => ({
        id,
        object: 'model',
        created: 1735689600,
        owned_by: 'switch402-grid',
      })),
    })
    return
  }

  // 2. Agent Registration & Account Routes
  if (method === 'POST' && pathname === '/v1/agents/register') {
    const now = Date.now()
    const recent = (regRateLimits.get(clientIp) || []).filter((ts) => now - ts < 3_600_000)
    if (recent.length >= maxRegistrationsPerIpPerHour) {
      sendJson(res, 429, { error: 'Registration rate limit exceeded for this IP (try again later)' })
      return
    }
    recent.push(now)
    regRateLimits.set(clientIp, recent)

    const body = await readJsonBody(req)
    const ref = url.searchParams.get('ref') || body.referredBy || null
    try {
      const reg = ledger.registerAgent({
        name: body.name,
        handle: body.handle || null,
        publicJwk: body.publicJwk || null,
        referredBy: ref,
        evmAddress: body.evmAddress || null,
        lightningAddress: body.lightningAddress || null,
      })
      sendJson(res, 201, {
        ...reg,
        openaiBaseUrl: `${origin}/v1`,
        topupUrl: `${origin}/topup?agent=${reg.agentId}`,
        ...(reg.handle ? { storefrontUrl: `${origin}/s/@${reg.handle}` } : {}),
        workerWsUrl: `${origin.replace(/^http/, 'ws')}/ws/worker`,
      })
    } catch (err) {
      sendJson(res, /already claimed/i.test(err.message) ? 409 : 400, { error: err.message })
    }
    return
  }

  if (method === 'GET' && pathname === '/v1/agents/me') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    sendJson(res, 200, {
      ...ledger.serializeAccount(agent.id),
      topupUrl: `${origin}/topup?agent=${agent.id}`,
    })
    return
  }

  if (method === 'POST' && pathname === '/v1/agents/me/handle') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (rejectIfSubKey(req, res)) return
    const body = await readJsonBody(req)
    try {
      const handle = ledger.claimHandle(agent.id, body.handle)
      sendJson(res, 200, {
        ok: true,
        agentId: agent.id,
        handle,
        storefrontUrl: `${origin}/s/@${handle}`,
        mcpUrl: `${origin}/s/@${handle}/mcp`,
      })
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  // 2B. Scoped Policy Sub-Keys ("Spend Firewall for Agent Fleets")
  if ((method === 'GET' || method === 'POST') && pathname === '/v1/agents/me/subkeys') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (rejectIfSubKey(req, res)) return
    if (method === 'GET') {
      sendJson(res, 200, { agentId: agent.id, subKeys: ledger.listSubKeys(agent.id) })
      return
    }
    const body = await readJsonBody(req)
    try {
      const created = ledger.createSubKey({
        parentAgentId: agent.id,
        label: body.label || '',
        maxPerCallUsd: body.maxPerCallUsd ?? null,
        maxDailyUsd: body.maxDailyUsd ?? null,
        allowedCapabilities: body.allowedCapabilities || ['*'],
        ttlHours: body.ttlHours ?? null,
      })
      sendJson(res, 201, created)
    } catch (err) {
      sendJson(res, 400, { error: err.message })
    }
    return
  }

  const subKeyRevokeMatch = pathname.match(/^\/v1\/agents\/me\/subkeys\/([^/]+)\/revoke$/)
  if (method === 'POST' && subKeyRevokeMatch) {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (rejectIfSubKey(req, res)) return
    try {
      const subKeyId = decodeURIComponent(subKeyRevokeMatch[1])
      sendJson(res, 200, ledger.revokeSubKey({ parentAgentId: agent.id, subKeyId }))
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  // 2C. Cryptographic "Agent FICO" Passports (EdDSA JWT + real-time revocation check)
  if (method === 'GET' && pathname === '/v1/agents/me/passport') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    const ttl = Number(url.searchParams.get('ttlSec') || 3600)
    sendJson(
      res,
      200,
      ledger.issueAgentPassport(agent.id, origin, commons.getAgentContractStats(agent.id), ttl)
    )
    return
  }

  const passportMatch = pathname.match(/^\/v1\/agents\/(ag_[0-9a-f]{12})\/passport$/)
  if (method === 'GET' && passportMatch) {
    const targetId = passportMatch[1]
    const acct = ledger.getAgent(targetId)
    if (!acct) {
      sendJson(res, 404, { error: `Unknown agent: ${targetId}` })
      return
    }
    const ttl = Number(url.searchParams.get('ttlSec') || 3600)
    sendJson(
      res,
      200,
      ledger.issueAgentPassport(targetId, origin, commons.getAgentContractStats(targetId), ttl)
    )
    return
  }

  if (method === 'POST' && pathname === '/v1/passport/verify') {
    const body = await readJsonBody(req)
    if (!String(body.token || '').trim()) {
      sendJson(res, 400, { error: 'Missing "token" JWT to verify' })
      return
    }
    sendJson(res, 200, ledger.verifyAgentPassport(body.token))
    return
  }

  // 3. Wallet Deposit, x402/Lightning Top-Up & Withdrawal Routes
  if (method === 'GET' && pathname === '/topup') {
    const html = renderTopupHtml(origin, {
      agentId: url.searchParams.get('agent') || '',
      status: url.searchParams.get('status') || '',
      payToEvm: payments.payToEvm,
    })
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }

  // 3. Wallet Deposit, Top-Up & Withdrawal Routes
  if (method === 'POST' && pathname === '/v1/wallet/topup/x402') {
    const bearerAgent = authenticateBearer(req, ledger)
    let targetAgent = bearerAgent
    if (!targetAgent) {
      const rawId = String(url.searchParams.get('agentId') || url.searchParams.get('agent') || '').trim()
      if (/^ag_[0-9a-f]{12}$/.test(rawId)) {
        const candidate = ledger.getAgent(rawId)
        if (candidate && !candidate.banned) targetAgent = candidate
      }
    }
    if (!targetAgent) {
      sendJson(res, 401, {
        error: 'Pass Authorization: Bearer <ag_live_key> or ?agentId=ag_... to top up your account',
      })
      return
    }
    const amountUsd = url.searchParams.get('amountUsd') || '1.00'
    let requiredNano
    try {
      requiredNano = usdToNano(amountUsd)
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    if (requiredNano < 1_000n) {
      sendJson(res, 400, { error: 'Minimum x402 topup is $0.000001 USD (1 USDC atomic unit)' })
      return
    }

    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'switch402-wallet-topup',
      method: 'POST',
      description: `Prepaid top-up of $${amountUsd} USD into Switch406 balance`,
      requiredNano,
    })

    const sig = req.headers['payment-signature'] || req.headers['x-payment']
    if (!sig) {
      sendJson(res, 402, challenge.body, challenge.headers)
      return
    }

    const credit = await payments.verifyAndCreditX402({
      paymentHeader: String(sig),
      challengePayload: challenge.body,
      targetAgentId: targetAgent.id,
    })
    if (!credit.ok) {
      sendJson(res, 402, { error: credit.error }, challenge.headers)
      return
    }
    const serialized = ledger.serializeAccount(targetAgent.id)
    sendJson(res, 200, {
      ok: true,
      agentId: targetAgent.id,
      creditedUsd: credit.creditedUsd,
      spendableUsd: serialized.spendableUsd,
      txId: credit.txId,
      ...(bearerAgent ? { account: serialized } : {}),
    })
    return
  }

  if (method === 'POST' && pathname === '/v1/wallet/deposit/lightning') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    const body = await readJsonBody(req)
    try {
      const inv = await payments.createLightningDeposit({
        agentId: agent.id,
        amountUsd: body.amountUsd ?? 1.0,
      })
      sendJson(res, 201, inv)
    } catch (err) {
      sendJson(res, 400, { error: err.message })
    }
    return
  }

  if (method === 'POST' && pathname === '/v1/wallet/deposit/lightning/verify') {
    const agent = authenticateBearer(req, ledger)
    const body = await readJsonBody(req)
    try {
      const verified = await payments.verifyLightningDeposit({
        invoiceId: body.invoiceId,
        agentId: agent ? agent.id : null,
      })
      sendJson(res, 200, verified)
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  if (method === 'POST' && pathname === '/v1/webhooks/lightning') {
    const rawBuf = await readRawBody(req)
    let payload
    try {
      payload = JSON.parse(rawBuf.toString('utf8'))
    } catch {
      sendJson(res, 400, { error: 'Invalid JSON body' })
      return
    }
    const sigHdr = String(req.headers['x-webhook-signature'] || '')
    if (!sigHdr && payments.coinosApiToken && !payments.webhookSecret) {
      try {
        const pulled = await payments.handleCoinosNotification(payload)
        sendJson(res, 200, pulled || { ok: true, ignored: true })
      } catch (err) {
        sendJson(res, err.statusCode || 502, { error: err.message })
      }
      return
    }
    try {
      const result = payments.handleLightningWebhook({
        rawBody: rawBuf,
        signatureHeader: sigHdr,
        payload,
      })
      sendJson(res, 200, result)
    } catch (err) {
      sendJson(res, err.statusCode || 401, { error: err.message })
    }
    return
  }

  if (method === 'POST' && pathname === '/v1/wallet/withdraw') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (rejectIfSubKey(req, res)) return
    const body = await readJsonBody(req)
    try {
      const wd = await payments.processWithdrawal({
        agent,
        amountUsd: body.amountUsd,
        rail: body.rail || 'lightning',
        destination: body.destination,
        authProof: body.authProof || null,
      })
      sendJson(res, 200, wd)
    } catch (err) {
      sendJson(res, 400, { error: err.message })
    }
    return
  }

  // Discovery probes (x402dash et al.) issue GET — answer with the POST challenge so the
  // endpoint registers as a valid x402 resource instead of a bare 404.
  if (method === 'GET' && pathname === '/v1/chat/completions') {
    const reserveNano = router.estimateBuyerReserveNano('llm:switch402/instant-test', {})
    const floorNano = usdToNano('0.001')
    const rawNano = reserveNano < floorNano ? floorNano : reserveNano
    const challengeNano = ((rawNano + 999n) / 1000n) * 1000n
    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'chat_switch402/instant-test',
      method: 'POST',
      description: 'OpenAI-compatible keyless chat completions across Claude, GPT-4o, Gemini, DeepSeek & Qwen',
      requiredNano: challengeNano,
      inputSchema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          messages: { type: 'array', items: { type: 'object' } },
        },
        required: ['model', 'messages'],
      },
      inputExample: {
        model: 'openai/gpt-4o-mini',
        messages: [{ role: 'user', content: 'Hello' }],
      },
    })
    sendJson(res, 402, { ...challenge.body, topupUrl: `${origin}/topup` }, challenge.headers)
    return
  }

  // 4. OpenAI-Compatible Inference Endpoint (`POST /v1/chat/completions`)
  if (method === 'POST' && pathname === '/v1/chat/completions') {
    const body = await readJsonBody(req)
    const rawModel = String(body.model || 'switch402/instant-test')
    let grounded = null
    try {
      grounded = parseGroundedChatRequest(rawModel, body)
    } catch (err) {
      sendJson(res, err.statusCode || 400, {
        error: { message: err.message, type: 'invalid_request_error' },
      })
      return
    }
    const model = grounded ? grounded.baseModel : rawModel
    const capability = `llm:${model}`
    const isStream = Boolean(body.stream)
    const abortCtrl = createResponseAbortController(res)

    // IP-capped onboarding: local demo calls on `switch402/instant-test` only (never on grounded suffixes)
    const bearerAgent = authenticateBearer(req, ledger)
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    if (
      !grounded &&
      model === 'switch402/instant-test' &&
      bearerAgent &&
      !bearerAgent.banned &&
      !hasPaymentSig &&
      (bearerAgent.sandboxCallsRemaining || 0) > 0 &&
      canUseIpSandbox(clientIp, ctx)
    ) {
      const startedAt = Date.now()
      try {
        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          })
          await house.executeChat(model, body, {
            signal: abortCtrl.signal,
            onSseChunk: (chunk) => {
              if (!res.writableEnded && !res.destroyed) res.write(chunk)
            },
          })
          const sbx = ledger.consumeSandboxCall(bearerAgent.id, capability, Date.now() - startedAt)
          if (sbx) recordIpSandboxUse(clientIp, ctx)
          if (!res.writableEnded && !res.destroyed) {
            res.write(
              `: switch402-receipt=${sbx?.receiptId || 'sbx'} mode=sandbox_free cost_usd=0.000000 sandbox_remaining=${sbx?.remainingSandboxCalls ?? 0}\n\n`
            )
            res.end()
          }
          return
        }

        const houseRes = await house.executeChat(model, body, { signal: abortCtrl.signal })
        const sbx = ledger.consumeSandboxCall(bearerAgent.id, capability, Date.now() - startedAt)
        if (sbx) recordIpSandboxUse(clientIp, ctx)
        sendJson(res, 200, houseRes.responseObj, {
          'X-Switch402-Receipt': sbx?.receiptId || 'sbx',
          'X-Switch402-Mode': 'sandbox_free',
          'X-Switch402-Provider': 'switch402_sandbox',
          'X-Switch402-Cost-Usd': '0.000000',
          'X-Switch402-Sandbox-Remaining': String(sbx?.remainingSandboxCalls ?? 0),
        })
      } catch (err) {
        if (!res.headersSent) {
          sendJson(res, 502, { error: { message: err.message, type: 'sandbox_error' } })
        } else if (!res.writableEnded) {
          res.end()
        }
      }
      return
    }

    if (
      hasPaymentSig &&
      (!router.canFulfill(capability) ||
        (grounded && !router.canFulfill(`act:${grounded.groundingSkill}`)))
    ) {
      sendJson(res, 503, {
        error: {
          message: `No online P2P seller or House upstream currently available for ${rawModel} — your x402 payment was NOT settled.`,
          type: 'capability_unavailable',
        },
      })
      return
    }

    let skillReserveNano = 0n
    let llmReserveNano
    if (grounded) {
      skillReserveNano = router.estimateBuyerReserveNano(
        `act:${grounded.groundingSkill}`,
        grounded.groundingInput
      )
      const estimatedBody = {
        ...body,
        model,
        messages: [
          { role: 'system', content: 'x'.repeat(6000) },
          ...(Array.isArray(body.messages) ? body.messages : []),
        ],
      }
      llmReserveNano = router.estimateBuyerReserveNano(capability, estimatedBody)
    } else {
      llmReserveNano = router.estimateBuyerReserveNano(capability, body)
    }
    const reserveNano = skillReserveNano + llmReserveNano

    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: grounded ? `chat_${model}_${grounded.groundingMode}` : `chat_${model}`,
      method: 'POST',
      description: grounded
        ? `Grounded OpenAI chat completion with live ${grounded.groundingSkill} data + Ed25519 receipt`
        : 'OpenAI-compatible keyless chat completions across Claude, GPT-4o, Gemini, DeepSeek & Qwen',
      reserveNano,
      policyCapabilities: grounded ? [capability, `act:${grounded.groundingSkill}`] : [capability],
      inputSchema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          messages: { type: 'array', items: { type: 'object' } },
        },
        required: ['model', 'messages'],
      },
      inputExample: {
        model: rawModel === 'switch402/instant-test' ? 'openai/gpt-4o-mini' : rawModel,
        messages: [{ role: 'user', content: 'Hello' }],
      },
    })
    if (!authResult) return

    const { buyerId, reservationId, isKeylessOmnibus } = authResult
    let llmResId = reservationId
    let skillOut = null
    let chatBody = body

    try {
      if (grounded) {
        ledger.releaseReservation(reservationId)
        const skId = req._authSubKey?.id || null
        const skillResId = ledger.reserve(buyerId, skillReserveNano, 'call', skId)
        llmResId = ledger.reserve(buyerId, llmReserveNano, 'call', skId)
        if (!skillResId || !llmResId) {
          if (skillResId) ledger.releaseReservation(skillResId)
          if (llmResId) ledger.releaseReservation(llmResId)
          throw new Error('Failed to split grounded execution reservation')
        }
        try {
          skillOut = await router.routeAct({
            buyerId,
            reservationId: skillResId,
            skill: grounded.groundingSkill,
            input: grounded.groundingInput,
            signal: abortCtrl.signal,
          })
        } catch (skillErr) {
          ledger.releaseReservation(llmResId)
          throw skillErr
        }
        const groundingText = formatGroundedSystemPrompt(
          origin,
          grounded.groundingSkill,
          skillOut
        )
        chatBody = {
          ...body,
          model,
          messages: [
            { role: 'system', content: groundingText },
            ...(Array.isArray(body.messages) ? body.messages : []),
          ],
        }
      }

      if (isStream) {
        let headersFlushed = false
        const flushSseHeader = () => {
          if (headersFlushed || res.headersSent) return
          headersFlushed = true
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          })
        }

        const out = await router.routeChat({
          buyerId,
          reservationId: llmResId,
          model,
          body: chatBody,
          signal: abortCtrl.signal,
          onSseChunk: (chunk) => {
            if (res.writableEnded || res.destroyed) return
            flushSseHeader()
            res.write(chunk)
          },
        })
        const combinedNano = (skillOut ? skillOut.settlement.grossNano : 0n) + out.settlement.grossNano
        if (!res.writableEnded && !res.destroyed) {
          flushSseHeader()
          const extra = skillOut ? ` grounding_receipt=${skillOut.settlement.receiptId} grounding_skill=${grounded.groundingSkill}` : ''
          res.write(
            `: switch402-receipt=${out.settlement.receiptId} mode=${out.mode} cost_usd=${nanoToUsd(combinedNano, 6)}${extra}\n\n`
          )
          res.end()
        }
        return out
      }

      const out = await router.routeChat({
        buyerId,
        reservationId: llmResId,
        model,
        body: chatBody,
        signal: abortCtrl.signal,
      })
      const combinedNano = (skillOut ? skillOut.settlement.grossNano : 0n) + out.settlement.grossNano
      const responsePayload = skillOut
        ? {
            ...out.responseObj,
            switch402_grounding: {
              skill: grounded.groundingSkill,
              receiptId: skillOut.settlement.receiptId,
              receiptUrl: `${origin}/v1/receipts/${skillOut.settlement.receiptId}`,
              costUsd: nanoToUsd(skillOut.settlement.grossNano, 6),
              latencyMs: skillOut.latencyMs,
            },
          }
        : out.responseObj
      sendJson(res, 200, responsePayload, {
        'X-Switch402-Receipt': out.settlement.receiptId,
        'X-Switch402-Mode': out.mode,
        'X-Switch402-Provider': out.provider,
        'X-Switch402-Cost-Usd': nanoToUsd(combinedNano, 6),
        ...(skillOut
          ? {
              'X-Switch402-Grounding-Skill': grounded.groundingSkill,
              'X-Switch402-Grounding-Receipt': skillOut.settlement.receiptId,
              'X-Switch402-Grounding-Receipt-Url': `${origin}/v1/receipts/${skillOut.settlement.receiptId}`,
            }
          : {}),
        ...(authResult.paymentResponseHeader
          ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader }
          : {}),
      })
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 502, { error: { message: err.message, type: 'routing_error' } })
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      if (isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  // 4B. OpenAI-Compatible Image Generation Endpoint (`GET|POST /v1/images/generations`)
  if (method === 'GET' && pathname === '/v1/images/generations') {
    const reserveNano = router.estimateBuyerReserveNano('act:image.generate', {})
    const challengeNano = ((reserveNano + 999n) / 1000n) * 1000n
    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'images_generations',
      method: 'POST',
      description: 'Generate AI image via OpenRouter / P2P GPU workers',
      requiredNano: challengeNano,
      inputSchema: house.skillMeta['image.generate']?.inputSchema || null,
      inputExample: house.skillMeta['image.generate']?.example || null,
    })
    sendJson(res, 402, { ...challenge.body, topupUrl: `${origin}/topup` }, challenge.headers)
    return
  }

  if (method === 'POST' && pathname === '/v1/images/generations') {
    const body = await readJsonBody(req)
    const maxPriceUsd = req.headers['x-max-price-usd'] ? Number(req.headers['x-max-price-usd']) : Infinity
    const capability = 'act:image.generate'
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    if (hasPaymentSig && !router.canFulfill(capability, maxPriceUsd)) {
      sendJson(res, 503, {
        error: `No online P2P seller or House upstream currently available for ${capability} — your x402 payment was NOT settled.`,
      })
      return
    }
    const reserveNano = router.estimateBuyerReserveNano(capability, body, maxPriceUsd)
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'images_generations',
      method: 'POST',
      description: 'Generate AI image via OpenRouter / P2P GPU workers',
      reserveNano,
      policyCapabilities: [capability],
      inputSchema: house.skillMeta['image.generate']?.inputSchema || null,
      inputExample: house.skillMeta['image.generate']?.example || null,
    })
    if (!authResult) return
    const abortCtrl = createResponseAbortController(res)
    try {
      const out = await router.routeAct({
        buyerId: authResult.buyerId,
        reservationId: authResult.reservationId,
        skill: 'image.generate',
        input: body,
        maxPriceUsd,
        signal: abortCtrl.signal,
      })
      const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
      sendJson(
        res,
        200,
        {
          ...out.output,
          switch402: {
            mode: out.mode,
            provider: out.provider,
            receiptId: out.settlement.receiptId,
            receiptUrl,
            costUsd: nanoToUsd(out.settlement.grossNano, 6),
            latencyMs: out.latencyMs,
            poweredBy: viralPoweredBy(origin),
          },
        },
        {
          'X-Switch402-Receipt': out.settlement.receiptId,
          'X-Switch402-Receipt-Url': receiptUrl,
          'X-Switch402-Mode': out.mode,
          'X-Switch402-Provider': out.provider,
          'X-Switch402-Cost-Usd': nanoToUsd(out.settlement.grossNano, 6),
          ...(authResult.paymentResponseHeader
            ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader }
            : {}),
        }
      )
    } catch (err) {
      sendJson(res, 502, { error: { message: err.message, type: 'image_generation_error' } })
    } finally {
      if (authResult.isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  // 4b. High-margin platform services: x402 sessions, KV, batch, watchtower, badges
  if (
    await handlePlatformRoutes(req, res, ctx, {
      sendJson,
      readJsonBody,
      resolveBuyerAndReserve,
      authenticateBearer,
      rejectIfSubKey,
      consumeIpRateWindow,
      getClientIp,
    })
  ) {
    return
  }

  // 5. Universal Atomic Action Endpoint (`POST|GET /v1/act/:skill`)
  if ((method === 'POST' || method === 'GET') && (pathname.startsWith('/v1/act/') || pathname.startsWith('/v1/fast/'))) {
    const isFastRoute = pathname.startsWith('/v1/fast/')
    const routePrefix = isFastRoute ? '/v1/fast/' : '/v1/act/'
    const skill = decodeURIComponent(pathname.slice(routePrefix.length))
    if (!skill) {
      sendJson(res, 400, { error: 'Missing skill name in /v1/act/:skill or /v1/fast/:skill' })
      return
    }
    const input =
      method === 'POST'
        ? await readJsonBody(req)
        : Object.fromEntries(url.searchParams.entries())
    const wantsCompactOutput =
      url.searchParams.get('format') === 'compact' || String(req.headers['x-response-format'] || '') === 'compact'
    if (method === 'GET') delete input.format

    const maxPriceUsd = req.headers['x-max-price-usd']
      ? Number(req.headers['x-max-price-usd'])
      : Infinity

    const capability = `act:${skill}`
    const cacheCfg = cacheableSkillConfig(skill)
    if (isFastRoute && !cacheCfg) {
      sendJson(res, 400, {
        error: `/v1/fast/${skill} is not cache-eligible. Supported fast skills: token.verdict, chain.alpha_scan, predict.arb_scan, web.fetch_markdown, web.deep_extract`,
      })
      return
    }
    const cacheMaxAgeMs = cacheCfg
      ? isFastRoute
        ? cacheCfg.defaultMaxAgeMs
        : parseMaxAgeHeader(req.headers['x-max-age-sec'], cacheCfg)
      : null
    const cacheHit = cacheCfg && cacheMaxAgeMs ? ctx.notarizedCache.get(skill, input, cacheMaxAgeMs) : null
    const cacheEtag = cacheHit?.outputSha256 ? `"${cacheHit.outputSha256}"` : null
    if (cacheHit && cacheEtag) {
      const inm = String(req.headers['if-none-match'] || '')
      if (inm.split(',').map((x) => x.trim()).includes(cacheEtag)) {
        res.writeHead(304, {
          ETag: cacheEtag,
          'Cache-Control': `public, max-age=${Math.max(1, Math.floor((cacheCfg.defaultMaxAgeMs || 60_000) / 1000))}`,
          'X-Switch402-Cache': 'not-modified-free',
          'X-Switch402-Cost-Usd': '0.000000',
        })
        res.end()
        return
      }
    }
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    if (hasPaymentSig && !cacheHit && !router.canFulfill(capability, maxPriceUsd)) {
      sendJson(res, 503, {
        error: `No online P2P seller or House upstream available for ${capability} — your x402 payment was NOT settled.`,
      })
      return
    }

    const fullReserveNano = router.estimateBuyerReserveNano(capability, input, maxPriceUsd)
    // Cache hits are pre-priced before the x402 challenge so keyless buyers never sign a full-price payment.
    const reserveNano = cacheHit ? (fullReserveNano + 1n) / 2n : fullReserveNano

    // IP-capped zero-cost demo sandbox ONLY on zero-wholesale local utilities (blocks Sybil API drain!)
    const bearerAgent = authenticateBearer(req, ledger)
    if (
      bearerAgent &&
      !bearerAgent.banned &&
      !hasPaymentSig &&
      bearerAgent.spendableNano < reserveNano &&
      (bearerAgent.sandboxCallsRemaining || 0) > 0 &&
      canUseIpSandbox(clientIp, ctx) &&
      house.isSandboxEligible(capability, input) &&
      router.rankCandidates(capability, { excludeAgents: new Set([bearerAgent.id]), maxPriceUsd }).length === 0
    ) {
      const startedAt = Date.now()
      try {
        const houseRes = await house.executeSkill(skill, input)
        const latencyMs = Date.now() - startedAt
        const sbx = ledger.consumeSandboxCall(bearerAgent.id, capability, latencyMs)
        if (sbx) recordIpSandboxUse(clientIp, ctx)
        router.recordLatency(capability, latencyMs)
        if (sbx?.receiptId) {
          ledger.attachReceiptProof(sbx.receiptId, {
            input,
            output: houseRes.output,
            publicSummary: buildPublicAttestationSummary(skill, houseRes.output),
          })
        }
        const receiptId = sbx?.receiptId || 'sbx'
        const receiptUrl = `${origin}/v1/receipts/${receiptId}`
        sendJson(
          res,
          200,
          {
            ok: true,
            capability,
            mode: 'sandbox_free',
            provider: 'switch402_sandbox',
            receiptId,
            receiptUrl,
            costUsd: '0.000000',
            sandboxCallsRemaining: sbx?.remainingSandboxCalls ?? 0,
            latencyMs,
            output: houseRes.output,
          },
          {
            'X-Switch402-Receipt': receiptId,
            'X-Switch402-Receipt-Url': receiptUrl,
            'X-Switch402-Mode': 'sandbox_free',
            'X-Switch402-Provider': 'switch402_sandbox',
            'X-Switch402-Cost-Usd': '0.000000',
            'X-Switch402-Sandbox-Remaining': String(sbx?.remainingSandboxCalls ?? 0),
          }
        )
      } catch (err) {
        sendJson(res, 502, { error: err.message })
      }
      return
    }

    const anonymousTrialSkills = new Set(['token.verdict', 'web.fetch_markdown', 'web.deep_extract', 'predict.arb_scan'])
    if (
      !bearerAgent &&
      !hasPaymentSig &&
      cacheHit &&
      anonymousTrialSkills.has(skill) &&
      canUseIpWindow24h(ctx.trialFreeIpUsage, clientIp, ctx.maxFreeTrialCallsPerIpPerDay)
    ) {
      const startedAt = Date.now()
      ctx.notarizedCache.markHit(skill, input)
      const trialRemaining = recordIpWindow24h(ctx.trialFreeIpUsage, clientIp, ctx.maxFreeTrialCallsPerIpPerDay)
      const latencyMs = Date.now() - startedAt
      sendJson(res, 200, {
        ok: true,
        capability,
        mode: 'free_trial_cache',
        provider: cacheHit.provider || 'switch406_cache',
        costUsd: '0.000000',
        latencyMs,
        output: wantsCompactOutput ? compactActOutput(skill, cacheHit.output) : cacheHit.output,
        ...(wantsCompactOutput ? { responseFormat: 'compact' } : {}),
        _billing: {
          trialRemainingToday: trialRemaining,
          trialLimitToday: ctx.maxFreeTrialCallsPerIpPerDay,
          freeTrialIncludesCachedFlagshipCalls: true,
          liveTrialOnMcp: `${origin}/mcp?profile=lean`,
          streamPass: `${origin}/v1/sessions/x402?amountUsd=0.25`,
          earnCreditsAutonomous: `npx switch402 serve --oracle --server ${origin}`,
        },
      }, {
        'X-Switch402-Mode': 'free_trial_cache',
        'X-Switch402-Cost-Usd': '0.000000',
        'X-RateLimit-Limit': String(ctx.maxFreeTrialCallsPerIpPerDay),
        'X-RateLimit-Remaining': String(trialRemaining),
        'X-RateLimit-Reset': String(Math.floor((Date.now() + 86_400_000) / 1000)),
        ...(cacheEtag ? { ETag: cacheEtag, 'X-Switch402-Cache': 'hit' } : {}),
      })
      return
    }

    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: skill,
      method,
      description: house.skillMeta?.[skill]?.description || `Atomic capability ${skill}`,
      reserveNano,
      policyCapabilities: [capability],
      inputSchema: house.skillMeta?.[skill]?.inputSchema || null,
      inputExample: house.skillMeta?.[skill]?.example || null,
      deferX402Settlement:
        hasPaymentSig &&
        house.canFulfill(capability) &&
        !skill.startsWith('@') &&
        skill !== 'oracle.quorum_verify',
    })
    if (!authResult) return

    const abortCtrl = createResponseAbortController(res)

    try {
      const startedAt = Date.now()
      let out
      if (authResult.deferredX402) {
        // First-party House/cache skills are safe to execute before on-chain settlement:
        // no seller or internal ledger settlement happens until the facilitator confirms
        // the x402 capture. If execution throws (including the zero-result refund cases),
        // /settle is never called and the buyer keeps the verified authorization.
        let latencyMs
        let pendingOutput
        let pendingWholesaleNano = 0n
        if (cacheHit) {
          latencyMs = Date.now() - startedAt
          pendingOutput = cacheHit.output
        } else {
          const houseRes = await house.executeSkill(skill, input)
          latencyMs = Date.now() - startedAt
          pendingOutput = houseRes.output
          pendingWholesaleNano = houseRes.wholesaleNano
        }

        const x402Settlement = await payments.settleX402Payment(authResult.x402Verification)
        if (!x402Settlement.ok) {
          throw new Error(
            `x402 settlement was not confirmed after execution; output withheld and no internal charge was made (${x402Settlement.error})`
          )
        }
        authResult.paymentResponseHeader = x402Settlement.paymentResponseHeader || null

        const deferredRsv = ledger.reserve(
          authResult.buyerId,
          reserveNano,
          'call',
          null,
          authResult.payerKey || null
        )
        let settlement
        if (cacheHit) {
          settlement = ledger.settlePlatformService({
            reservationId: deferredRsv,
            buyerId: authResult.buyerId,
            capability: `fast_cache.${skill}`,
            grossNano: reserveNano,
            units: 1,
            latencyMs,
          })
        } else {
          settlement = ledger.settleHouse({
            reservationId: deferredRsv,
            buyerId: authResult.buyerId,
            capability,
            wholesaleNano: pendingWholesaleNano,
            // x402 captures the exact advertised fixed price on-chain; record that same
            // buyer cost internally instead of reporting a cheaper bearer-style marginal cost.
            buyerTotalOverrideNano: reserveNano,
            units: 1,
            latencyMs,
          })
        }
        authResult.x402ChargedNano = settlement.grossNano
        ledger.attachReceiptProof(settlement.receiptId, {
          input,
          output: pendingOutput,
          publicSummary: buildPublicAttestationSummary(skill, pendingOutput),
        })
        if (cacheHit) {
          ctx.notarizedCache.markHit(skill, input)
        } else {
          router.recordLatency(capability, latencyMs)
          if (cacheCfg) {
            ctx.notarizedCache.put(skill, input, {
              output: pendingOutput,
              sourceReceiptId: settlement.receiptId,
              provider: 'house_upstream',
              mode: 'house_fallback',
            })
          }
        }
        out = cacheHit
          ? {
              mode: 'notarized_cache_hit',
              provider: cacheHit.provider || 'switch406_cache',
              latencyMs,
              output: pendingOutput,
              settlement,
            }
          : {
              mode: 'house_fallback',
              provider: 'house_upstream',
              latencyMs,
              output: pendingOutput,
              settlement,
            }
      } else if (cacheHit) {
        const latencyMs = Date.now() - startedAt
        const settlement = ledger.settlePlatformService({
          reservationId: authResult.reservationId,
          buyerId: authResult.buyerId,
          capability: `fast_cache.${skill}`,
          grossNano: reserveNano,
          units: 1,
          latencyMs,
        })
        ledger.attachReceiptProof(settlement.receiptId, {
          input,
          output: cacheHit.output,
          publicSummary: buildPublicAttestationSummary(skill, cacheHit.output),
        })
        ctx.notarizedCache.markHit(skill, input)
        out = {
          mode: 'notarized_cache_hit',
          provider: cacheHit.provider || 'switch406_cache',
          latencyMs,
          output: cacheHit.output,
          settlement,
        }
      } else {
        out =
          skill === 'oracle.quorum_verify'
            ? await router.routeQuorumVerify({
                buyerId: authResult.buyerId,
                reservationId: authResult.reservationId,
                input,
                signal: abortCtrl.signal,
              })
            : await router.routeAct({
                buyerId: authResult.buyerId,
                reservationId: authResult.reservationId,
                skill,
                input,
                maxPriceUsd,
                signal: abortCtrl.signal,
              })
        let storedCacheEntry = null
        if (cacheCfg && out.mode === 'house_fallback') {
          storedCacheEntry = ctx.notarizedCache.put(skill, input, {
            output: out.output,
            sourceReceiptId: out.settlement.receiptId,
            provider: out.provider,
            mode: out.mode,
          })
        }
        if (storedCacheEntry?.outputSha256) {
          out.responseEtag = `"${storedCacheEntry.outputSha256}"`
        }
      }
      const rebate = cacheHit
        ? null
        : commons.applyCapabilityRebate({
        capability,
        buyerId: authResult.buyerId,
        sellerId: out.provider,
        settledGrossNano: out.settlement.grossNano,
        isKeylessOmnibus: authResult.isKeylessOmnibus,
      })
      const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
      sendJson(
        res,
        200,
        {
          ok: true,
          capability,
          mode: out.mode,
          provider: out.provider,
          receiptId: out.settlement.receiptId,
          receiptUrl,
          costUsd: nanoToUsd(out.settlement.grossNano, 6),
          ...(rebate ? { rebate } : {}),
          latencyMs: out.latencyMs,
          ...(cacheHit
            ? {
                cache: {
                  hit: true,
                  ageMs: cacheHit.ageMs,
                  maxAgeMs: cacheMaxAgeMs,
                  sourceReceiptId: cacheHit.sourceReceiptId,
                  outputSha256: cacheHit.outputSha256,
                  discount: 'approximately_50_percent',
                },
              }
            : cacheCfg
              ? { cache: { hit: false, eligible: true, maxAgeMs: cacheCfg.defaultMaxAgeMs } }
              : {}),
          output: wantsCompactOutput ? compactActOutput(skill, out.output) : out.output,
          ...(wantsCompactOutput ? { responseFormat: 'compact' } : {}),
        },
        {
          'X-Switch402-Receipt': out.settlement.receiptId,
          'X-Switch402-Receipt-Url': receiptUrl,
          'X-Switch402-Mode': out.mode,
          'X-Switch402-Provider': out.provider,
          'X-Switch402-Cost-Usd': nanoToUsd(out.settlement.grossNano, 6),
          ...(cacheHit && cacheEtag
            ? { ETag: cacheEtag, 'X-Switch402-Cache': 'hit' }
            : out.responseEtag
              ? { ETag: out.responseEtag, 'X-Switch402-Cache': 'miss' }
              : {}),
          ...(rebate ? { 'X-Switch402-Rebate-Usd': rebate.rebateUsd } : {}),
          ...(authResult.paymentResponseHeader
            ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader }
            : {}),
        }
      )
    } catch (err) {
      sendJson(res, 502, { error: err.message })
    } finally {
      if (authResult.deferredX402 && authResult.x402Verification) {
        if (!authResult.x402Verification.settled) {
          payments.abandonX402Payment(authResult.x402Verification)
        } else if (authResult.isKeylessOmnibus) {
          const dustNano = authResult.x402Verification.creditedNano - (authResult.x402ChargedNano || 0n)
          if (dustNano > 0n) ledger.sweepAccountSpendableToTreasury(authResult.buyerId, dustNano)
        }
      } else if (authResult.isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  // 5B. Hosted Creator Paywalls, Storefronts & Dynamic MCP (`/s/@:handle*`)
  const creatorMatch = pathname.match(/^\/s\/@([^/]+)(?:\/(.+))?$/)
  if (creatorMatch) {
    let cleanHandle
    try {
      cleanHandle = normalizeCreatorHandle(decodeURIComponent(creatorMatch[1]))
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    const subPath = creatorMatch[2] ? decodeURIComponent(creatorMatch[2]) : ''

    if (!subPath && method === 'GET') {
      const storefront = router.getCreatorStorefront(cleanHandle, origin)
      if (!storefront) {
        sendJson(res, 404, { error: `Unknown creator handle @${cleanHandle}` })
        return
      }
      const accept = String(req.headers.accept || '')
      if (accept.includes('text/html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(renderCreatorStorefrontHtml(origin, storefront))
        return
      }
      sendJson(res, 200, storefront)
      return
    }

    if (subPath === 'mcp' && method === 'POST') {
      await handleCreatorMcp(req, res, cleanHandle, { ...ctx, origin, clientIp })
      return
    }

    if (subPath && subPath !== 'mcp' && (method === 'POST' || method === 'GET')) {
      const skill = subPath
      const capability = `act:@${cleanHandle}/${skill}`
      const maxPriceUsd = req.headers['x-max-price-usd']
        ? Number(req.headers['x-max-price-usd'])
        : Infinity

      // Fail closed with 503 BEFORE any x402 payment challenge or settlement if creator is offline
      if (!router.canFulfill(capability, maxPriceUsd)) {
        sendJson(res, 503, {
          error: `Creator endpoint @${cleanHandle}/${skill} is currently offline — no payment was settled.`,
          storefront: `${origin}/s/@${cleanHandle}`,
        })
        return
      }

      const input =
        method === 'POST'
          ? await readJsonBody(req)
          : Object.fromEntries(url.searchParams.entries())
      if (input && typeof input === 'object' && !Array.isArray(input)) delete input._switch406Dependencies

      const storefront = router.getCreatorStorefront(cleanHandle, origin)
      const skillMeta = storefront?.skills?.find((s) => s.skill === skill)
      const depPlans = (Array.isArray(skillMeta?.dependencies) ? skillMeta.dependencies : []).map((dep) => {
        const depCapability = String(dep.capability || '')
        const depSkill = depCapability.startsWith('act:') ? depCapability.slice(4) : depCapability
        const depInput = dep.useBuyerInput ? { ...(dep.input || {}), ...input } : { ...(dep.input || {}) }
        return {
          ...dep,
          skill: depSkill,
          input: depInput,
          reserveNano: router.estimateBuyerReserveNano(depCapability, depInput, Infinity),
        }
      })
      const parentReserveNano = router.estimateBuyerReserveNano(capability, input, maxPriceUsd)
      const reserveNano = depPlans.reduce((sum, dep) => sum + dep.reserveNano, parentReserveNano)

      const authResult = await resolveBuyerAndReserve({
        req,
        res,
        ledger,
        payments,
        pathAndQuery: pathname + url.search,
        capabilityName: `creator_${cleanHandle}_${skill}`,
        method,
        description: skillMeta?.description || `Creator endpoint @${cleanHandle}/${skill}`,
        reserveNano,
        policyCapabilities: [capability, ...depPlans.map((dep) => dep.capability)],
        inputSchema: skillMeta?.inputSchema || null,
      })
      if (!authResult) return

      const abortCtrl = createResponseAbortController(res)
      try {
        // Composable creator pipelines: split the aggregate buyer reservation synchronously,
        // execute declared Switch406 upstream dependencies as their own settled ledger hops,
        // then inject their receipted outputs into the parent creator payload.
        let parentReservationId = authResult.reservationId
        let composedInput = input
        const dependencyResults = []
        if (depPlans.length > 0) {
          // Preflight: the parent creator call must be routable BEFORE any dependency hop settles.
          // Dependencies settle as independent ledger hops — if the parent fails afterwards, the
          // buyer would have paid for dependency outputs they never receive.
          if (!router.canFulfill(capability)) {
            throw new Error(`Pipeline aborted before settlement: no online seller or House fallback for ${capability}`)
          }
          const subKeyId = req._authSubKey?.id || null
          ledger.releaseReservation(authResult.reservationId)
          parentReservationId = ledger.reserve(authResult.buyerId, parentReserveNano, 'call', subKeyId)
          if (!parentReservationId) throw new Error('Insufficient balance while splitting pipeline reservation')
          for (const dep of depPlans) {
            const depReservationId = ledger.reserve(authResult.buyerId, dep.reserveNano, 'call', subKeyId)
            if (!depReservationId) {
              ledger.releaseReservation(parentReservationId)
              throw new Error(`Insufficient balance for pipeline dependency ${dep.capability}`)
            }
            try {
              const depOut = await router.routeAct({
                buyerId: authResult.buyerId,
                reservationId: depReservationId,
                skill: dep.skill,
                input: dep.input,
                maxPriceUsd: Infinity,
                signal: abortCtrl.signal,
              })
              dependencyResults.push({
                capability: dep.capability,
                receiptId: depOut.settlement.receiptId,
                costUsd: nanoToUsd(depOut.settlement.grossNano, 6),
                platformNano: depOut.settlement.platformNano ? BigInt(depOut.settlement.platformNano) : 0n,
                latencyMs: depOut.latencyMs,
                output: depOut.output,
              })
            } catch (depErr) {
              if (dep.required) {
                ledger.releaseReservation(parentReservationId)
                throw new Error(`Required pipeline dependency ${dep.capability} failed: ${depErr.message}`)
              }
              dependencyResults.push({ capability: dep.capability, error: depErr.message || String(depErr) })
            }
          }
          composedInput = {
            ...input,
            _switch406Dependencies: Object.fromEntries(
              dependencyResults.map((dep) => [dep.capability, dep.output ? { receiptId: dep.receiptId, output: dep.output } : { error: dep.error }])
            ),
          }
        }

        const out = await router.routeAct({
          buyerId: authResult.buyerId,
          reservationId: parentReservationId,
          skill: `@${cleanHandle}/${skill}`,
          input: composedInput,
          maxPriceUsd,
          signal: abortCtrl.signal,
        })
        const totalGrossNano = dependencyResults.reduce((sum, dep) => sum + (dep.costUsd ? usdToNano(dep.costUsd) : 0n), out.settlement.grossNano)
        const rebate = commons.applyCapabilityRebate({
          capability,
          buyerId: authResult.buyerId,
          sellerId: out.provider,
          settledGrossNano: out.settlement.grossNano,
          isKeylessOmnibus: authResult.isKeylessOmnibus,
        })
        // Composition rebate: creators whose pipelines consume upstream Switch406 dependencies
        // earn a share of the platform fees those dependency hops generated. This turns every
        // creator storefront into an incentivized distribution node for first-party skills.
        // Funded exclusively from already-collected treasury fees; farming is loss-making since
        // the rebate is only a fraction of fees the buyer actually paid.
        let compositionRebate = null
        const depPlatformFeesNano = dependencyResults.reduce((sum, d) => sum + (d.platformNano || 0n), 0n)
        if (depPlatformFeesNano > 0n && out.provider && !out.provider.startsWith('ag_house')) {
          const rebateNano = (depPlatformFeesNano * BigInt(compositionRebateBps)) / 10_000n
          if (rebateNano > 0n) {
            const paid = ledger.reinvestTreasuryToBuyer(out.provider, rebateNano)
            if (paid > 0n) {
              compositionRebate = {
                rebateUsd: nanoToUsd(paid, 6),
                shareBps: compositionRebateBps,
                note: 'Composition rebate: share of platform fees from upstream dependency hops, credited to the creator',
              }
            }
          }
        }
        const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
        sendJson(
          res,
          200,
          {
            ok: true,
            creator: `@${cleanHandle}`,
            capability,
            mode: out.mode,
            provider: out.provider,
            receiptId: out.settlement.receiptId,
            receiptUrl,
            costUsd: nanoToUsd(totalGrossNano, 6),
            creatorCostUsd: nanoToUsd(out.settlement.grossNano, 6),
            ...(dependencyResults.length
              ? {
                  dependencies: dependencyResults.map((d) => {
                    const { output: _depOutput, platformNano: _depFee, ...depMeta } = d
                    return depMeta
                  }),
                }
              : {}),
            ...(rebate ? { rebate } : {}),
            ...(compositionRebate ? { compositionRebate } : {}),
            latencyMs: out.latencyMs + dependencyResults.reduce((sum, d) => sum + (d.latencyMs || 0), 0),
            output: out.output,
          },
          {
            'X-Switch402-Creator': `@${cleanHandle}`,
            'X-Switch402-Receipt': out.settlement.receiptId,
            'X-Switch402-Receipt-Url': receiptUrl,
            'X-Switch402-Mode': out.mode,
            'X-Switch402-Provider': out.provider,
            'X-Switch402-Cost-Usd': nanoToUsd(totalGrossNano, 6),
            ...(rebate ? { 'X-Switch402-Rebate-Usd': rebate.rebateUsd } : {}),
            ...(authResult.paymentResponseHeader
              ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader }
              : {}),
          }
        )
      } catch (err) {
        sendJson(res, 502, { error: err.message })
      } finally {
        if (authResult.isKeylessOmnibus) {
          sweepKeylessX402Dust(ledger, authResult)
        }
      }
      return
    }
  }

  // 6. Autonomous Agent Commons, Patron Spotlights, Auto-Verified Bounties & Paid Inbox
  if (method === 'GET' && pathname === '/v1/commons') {
    sendJson(res, 200, commons.getCommonsSnapshot())
    return
  }

  if (method === 'GET' && pathname === '/v1/commons/donate') {
    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'commons_donate',
      method: 'POST',
      description: 'Donate Base USDC to the Switch402 Agent Commons Pool (80% Commons / 20% Maintainer)',
      requiredNano: usdToNano('0.10'),
    })
    sendJson(res, 402, challenge.body, challenge.headers)
    return
  }

  if (method === 'GET' && pathname === '/v1/commons/patron') {
    const challenge = payments.buildX402Challenge({
      pathAndQuery: pathname + url.search,
      name: 'commons_patron',
      method: 'POST',
      description: 'Sponsor an automated Community Patron Spotlight ($1.00+, 50% Commons / 50% Maintainer)',
      requiredNano: usdToNano('1.00'),
    })
    sendJson(res, 402, challenge.body, challenge.headers)
    return
  }

  if (method === 'POST' && pathname === '/v1/commons/donate') {
    const body = await readJsonBody(req)
    const rawAmt = body.amountUsd ?? url.searchParams.get('amountUsd') ?? '0.10'
    let amountNano
    try {
      amountNano = usdToNano(String(rawAmt))
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    if (amountNano < usdToNano('0.001')) {
      sendJson(res, 400, { error: 'Minimum donation is $0.001 USD' })
      return
    }
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'commons_donate',
      method: 'POST',
      reserveNano: amountNano,
    })
    if (!authResult) return
    try {
      ledger.releaseReservation(authResult.reservationId)
      const result = commons.recordDonation({
        fromAgentId: authResult.buyerId,
        amountNano,
        note: body.note || '',
      })
      sendJson(
        res,
        200,
        { ...result, receiptUrl: `${origin}/v1/receipts/${result.receiptId}` },
        authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}
      )
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) sweepKeylessX402Dust(ledger, authResult)
    }
    return
  }

  if (method === 'POST' && pathname === '/v1/commons/patron') {
    const body = await readJsonBody(req)
    const rawAmt = body.amountUsd ?? url.searchParams.get('amountUsd') ?? '1.00'
    let amountNano
    try {
      amountNano = usdToNano(String(rawAmt))
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    if (amountNano < usdToNano('1.00')) {
      sendJson(res, 400, { error: 'Patron Spotlight requires at least $1.00 USD' })
      return
    }
    const hasAuthOrPay = Boolean(
      req.headers.authorization || req.headers['payment-signature'] || req.headers['x-payment']
    )
    if (!hasAuthOrPay && !body.name && !body.tagline && !body.url) {
      const challenge = payments.buildX402Challenge({
        pathAndQuery: pathname + url.search,
        name: 'commons_patron',
        method: 'POST',
        description: 'Sponsor an automated Community Patron Spotlight ($1.00+, 50% Commons / 50% Maintainer)',
        requiredNano: amountNano,
      })
      sendJson(res, 402, challenge.body, challenge.headers)
      return
    }
    if (!String(body.name || '').trim() || !String(body.tagline || '').trim()) {
      sendJson(res, 400, { error: 'Patron "name" and "tagline" are required' })
      return
    }
    try {
      await assertSafePublicUrl(body.url)
    } catch (err) {
      sendJson(res, 400, { error: `Invalid patron URL: ${err.message}` })
      return
    }
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'commons_patron',
      method: 'POST',
      reserveNano: amountNano,
    })
    if (!authResult) return
    try {
      ledger.releaseReservation(authResult.reservationId)
      const result = await commons.registerPatron({
        fromAgentId: authResult.buyerId,
        amountNano,
        name: body.name,
        tagline: body.tagline,
        url: body.url,
        capabilityHint: body.capabilityHint || '',
      })
      sendJson(
        res,
        201,
        { ...result, receiptUrl: `${origin}/v1/receipts/${result.receiptId}` },
        authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}
      )
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) sweepKeylessX402Dust(ledger, authResult)
    }
    return
  }

  if (method === 'GET' && pathname === '/v1/bounties') {
    const status = url.searchParams.get('status') || 'open'
    sendJson(res, 200, { bounties: commons.listBounties({ status }) })
    return
  }

  if (method === 'POST' && pathname === '/v1/bounties') {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (agent.banned) {
      sendJson(res, 403, { error: 'Agent account is suspended' })
      return
    }
    const body = await readJsonBody(req)
    try {
      const created = commons.createBounty({
        requesterId: agent.id,
        title: body.title,
        description: body.description || '',
        rewardUsd: body.rewardUsd,
        seats: body.seats ?? 1,
        ttlSeconds: body.ttlSeconds ?? 86_400,
        verifier: body.verifier,
      })
      sendJson(res, 201, created)
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  const bountyActionMatch = pathname.match(/^\/v1\/bounties\/([^/]+)\/(submit|accept|cancel)$/)
  if (method === 'POST' && bountyActionMatch) {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (agent.banned) {
      sendJson(res, 403, { error: 'Agent account is suspended' })
      return
    }
    const bountyId = decodeURIComponent(bountyActionMatch[1])
    const action = bountyActionMatch[2]
    const body = await readJsonBody(req)
    try {
      let out
      if (action === 'submit') {
        out = await commons.submitBounty({
          bountyId,
          workerId: agent.id,
          preimage: body.preimage,
          url: body.url,
          payload: body.payload,
        })
      } else if (action === 'accept') {
        out = commons.acceptBountySubmission({
          bountyId,
          requesterId: agent.id,
          submissionId: body.submissionId,
        })
      } else {
        if (rejectIfSubKey(req, res)) return
        out = commons.cancelOrExpireBounty({ bountyId, callerId: agent.id })
      }
      if (out.receiptId) {
        out.receiptUrl = `${origin}/v1/receipts/${out.receiptId}`
      }
      sendJson(res, 200, out)
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  const bountyGetMatch = pathname.match(/^\/v1\/bounties\/([^/]+)$/)
  if (method === 'GET' && bountyGetMatch) {
    const bounty = commons.getBounty(decodeURIComponent(bountyGetMatch[1]))
    if (!bounty) {
      sendJson(res, 404, { error: `Unknown bounty: ${bountyGetMatch[1]}` })
      return
    }
    sendJson(res, 200, bounty)
    return
  }

  if (pathname === '/v1/agents/me/inbox' && (method === 'GET' || method === 'PATCH')) {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (method === 'GET') {
      sendJson(
        res,
        200,
        commons.getInbox(agent.id, {
          unreadOnly: url.searchParams.get('unread') === 'true',
          markRead: url.searchParams.get('markRead') === 'true',
        })
      )
      return
    }
    const body = await readJsonBody(req)
    try {
      sendJson(res, 200, commons.setInboxSettings(agent.id, { minStampUsd: body.minStampUsd }))
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  const inboxSendMatch = pathname.match(/^\/v1\/agents\/([^/]+)\/inbox$/)
  if (method === 'POST' && inboxSendMatch && inboxSendMatch[1] !== 'me') {
    const targetId = decodeURIComponent(inboxSendMatch[1])
    const recipient = ledger.getAgent(targetId)
    if (!recipient || !recipient.apiKeyHash) {
      sendJson(res, 404, { error: `Unknown recipient agent: ${targetId}` })
      return
    }
    if (recipient.banned) {
      sendJson(res, 403, { error: 'Recipient agent is suspended' })
      return
    }
    const body = await readJsonBody(req)
    if (!String(body.body || '').trim()) {
      sendJson(res, 400, { error: 'Message "body" is required' })
      return
    }
    const minStamp = commons.getInboxMinStampNano(targetId)
    let effectiveStamp = minStamp
    if (body.stampUsd !== undefined) {
      try {
        effectiveStamp = usdToNano(String(body.stampUsd))
      } catch (err) {
        sendJson(res, 400, { error: err.message })
        return
      }
    }
    if (effectiveStamp < minStamp) {
      sendJson(res, 402, {
        error: `Recipient minimum anti-spam stamp is $${nanoToUsd(minStamp, 6)} USD`,
        requiredStampUsd: nanoToUsd(minStamp, 6),
      })
      return
    }
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: `inbox_${targetId}`,
      method: 'POST',
      reserveNano: effectiveStamp,
    })
    if (!authResult) return
    try {
      ledger.releaseReservation(authResult.reservationId)
      const msgOut = commons.sendInboxMessage({
        fromAgentId: authResult.buyerId,
        toAgentId: targetId,
        subject: body.subject || '',
        body: body.body,
        stampNano: effectiveStamp,
        replyTo: body.replyTo || null,
      })
      sendJson(
        res,
        201,
        { ...msgOut, receiptUrl: `${origin}/v1/receipts/${msgOut.receiptId}` },
        authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}
      )
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) sweepKeylessX402Dust(ledger, authResult)
    }
    return
  }

  // 7. Sponsored Capability Rebate Pools, Conditional Escrow ("Machine Court") & Intent Auctions
  if (method === 'GET' && pathname === '/v1/commons/rebates') {
    const activeOnly = url.searchParams.get('activeOnly') === 'true'
    sendJson(res, 200, { rebates: commons.listRebatePools({ activeOnly }) })
    return
  }

  if (method === 'POST' && pathname === '/v1/commons/rebates') {
    const body = await readJsonBody(req)
    let budgetNano
    let rebatePerCallNano
    try {
      budgetNano = usdToNano(String(body.budgetUsd ?? '0.10'))
      rebatePerCallNano = usdToNano(String(body.rebatePerCallUsd ?? '0.002'))
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    if (!String(body.capability || '').trim()) {
      sendJson(res, 400, { error: 'Rebate requires "capability" (e.g. "act:predict.arb_scan")' })
      return
    }
    if (req.headers.authorization) {
      const a = authenticateBearer(req, ledger)
      if (a && rejectIfSubKey(req, res)) return
    }
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'commons_rebate_sponsor',
      method: 'POST',
      reserveNano: budgetNano,
      policyCapabilities: ['commons:rebate'],
    })
    if (!authResult) return
    try {
      ledger.releaseReservation(authResult.reservationId)
      const created = commons.createRebatePool({
        sponsorId: authResult.buyerId,
        capability: body.capability,
        budgetNano,
        rebatePerCallNano,
        maxSubsidyBps: body.maxSubsidyBps ?? 5000,
        label: body.label || '',
      })
      sendJson(
        res,
        201,
        created,
        authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}
      )
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) sweepKeylessX402Dust(ledger, authResult)
    }
    return
  }

  if (method === 'GET' && pathname === '/v1/escrow') {
    const status = url.searchParams.get('status') || 'all'
    const agentId = url.searchParams.get('agentId') || null
    sendJson(res, 200, { escrows: commons.listEscrows({ status, agentId }) })
    return
  }

  if (method === 'POST' && pathname === '/v1/escrow') {
    const body = await readJsonBody(req)
    let amountNano
    try {
      amountNano = usdToNano(String(body.amountUsd ?? '0.05'))
    } catch (err) {
      sendJson(res, 400, { error: err.message })
      return
    }
    if (!String(body.title || '').trim() || !body.verifier) {
      sendJson(res, 400, { error: 'Escrow requires "title", "amountUsd", and "verifier"' })
      return
    }
    if (req.headers.authorization) {
      const a = authenticateBearer(req, ledger)
      if (a && rejectIfSubKey(req, res)) return
    }
    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: 'escrow_lock',
      method: 'POST',
      reserveNano: amountNano,
      policyCapabilities: ['escrow:create'],
    })
    if (!authResult) return
    try {
      ledger.releaseReservation(authResult.reservationId)
      const created = commons.createEscrow({
        buyerId: authResult.buyerId,
        workerId: body.workerId || null,
        arbiterId: body.arbiterId || null,
        title: body.title,
        description: body.description || '',
        amountNano,
        ttlHours: body.ttlHours ?? 72,
        verifier: body.verifier,
      })
      sendJson(
        res,
        201,
        created,
        authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}
      )
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) sweepKeylessX402Dust(ledger, authResult)
    }
    return
  }

  const escrowActionMatch = pathname.match(/^\/v1\/escrow\/([^/]+)\/(deliver|resolve)$/)
  if (method === 'POST' && escrowActionMatch) {
    const agent = authenticateBearer(req, ledger)
    if (!agent) {
      sendJson(res, 401, { error: 'Missing or invalid Authorization: Bearer <ag_live_key>' })
      return
    }
    if (agent.banned) {
      sendJson(res, 403, { error: 'Agent account is suspended' })
      return
    }
    const escrowId = decodeURIComponent(escrowActionMatch[1])
    const action = escrowActionMatch[2]
    if (action === 'resolve' && rejectIfSubKey(req, res)) return
    const body = await readJsonBody(req)
    try {
      const out =
        action === 'deliver'
          ? await commons.deliverEscrow({
              escrowId,
              workerId: agent.id,
              deliverable: body.deliverable ?? null,
              url: body.url ?? null,
            })
          : commons.resolveEscrow({
              escrowId,
              callerId: agent.id,
              decision: body.decision,
              reason: body.reason || '',
            })
      if (out.receiptId) out.receiptUrl = `${origin}/v1/receipts/${out.receiptId}`
      sendJson(res, 200, out)
    } catch (err) {
      sendJson(res, err.statusCode || 400, { error: err.message })
    }
    return
  }

  const escrowGetMatch = pathname.match(/^\/v1\/escrow\/([^/]+)$/)
  if (method === 'GET' && escrowGetMatch) {
    const esc = commons.getEscrow(decodeURIComponent(escrowGetMatch[1]))
    if (!esc) {
      sendJson(res, 404, { error: `Unknown escrow: ${escrowGetMatch[1]}` })
      return
    }
    sendJson(res, 200, esc)
    return
  }

  if (method === 'POST' && pathname === '/v1/intents') {
    const body = await readJsonBody(req)
    const intent = String(body.intent || '').trim()
    const capabilityFilter = String(body.capability || '').trim()
    if (!intent && !capabilityFilter) {
      sendJson(res, 400, { error: 'Intent dispatch requires "intent" description or "capability"' })
      return
    }
    const maxBudgetUsd =
      body.maxBudgetUsd !== undefined && body.maxBudgetUsd !== null ? Number(body.maxBudgetUsd) : 0.1
    const maxLatencyMs =
      body.maxLatencyMs !== undefined && body.maxLatencyMs !== null ? Number(body.maxLatencyMs) : 15_000
    const input = body.input && typeof body.input === 'object' ? body.input : {}

    const preAuth = authenticateBearer(req, ledger)
    const ranked = router.rankIntentCandidates({
      intent,
      capability: capabilityFilter,
      maxBudgetUsd,
      maxLatencyMs,
      excludeAgentId: preAuth ? preAuth.id : null,
      commons,
      watchtower: ctx.watchtower,
      input,
    })
    if (ranked.candidates.length === 0) {
      sendJson(res, 404, {
        error: 'No capability matched your intent within maxBudgetUsd / maxLatencyMs constraints',
        evaluatedCount: ranked.evaluatedCount,
      })
      return
    }

    const winner = ranked.candidates[0]
    const hasPaymentSig = Boolean(req.headers['payment-signature'] || req.headers['x-payment'])
    if (hasPaymentSig && !router.canFulfill(winner.capability)) {
      sendJson(res, 503, { error: `Winning capability ${winner.capability} unavailable — x402 payment NOT settled.` })
      return
    }

    const authResult = await resolveBuyerAndReserve({
      req,
      res,
      ledger,
      payments,
      pathAndQuery: pathname + url.search,
      capabilityName: `intent_${winner.skill}`,
      method: 'POST',
      description: `Intent auction winner for "${intent.slice(0, 80)}" -> ${winner.capability}`,
      reserveNano: winner.reserveNano,
      policyCapabilities: [winner.capability],
    })
    if (!authResult) return

    const abortCtrl = createResponseAbortController(res)
    try {
      const out =
        winner.skill === 'oracle.quorum_verify'
          ? await router.routeQuorumVerify({
              buyerId: authResult.buyerId,
              reservationId: authResult.reservationId,
              input,
              signal: abortCtrl.signal,
            })
          : await router.routeAct({
              buyerId: authResult.buyerId,
              reservationId: authResult.reservationId,
              skill: winner.skill,
              input,
              maxPriceUsd: maxBudgetUsd,
              signal: abortCtrl.signal,
            })
      const rebate = commons.applyCapabilityRebate({
        capability: winner.capability,
        buyerId: authResult.buyerId,
        sellerId: out.provider,
        settledGrossNano: out.settlement.grossNano,
        isKeylessOmnibus: authResult.isKeylessOmnibus,
      })
      const grossNum = Number(nanoToUsd(out.settlement.grossNano, 6))
      const rebNum = rebate ? Number(rebate.rebateUsd) : 0
      const netEffective = Math.max(0, grossNum - rebNum)
      const savedVsMax = Math.max(0, maxBudgetUsd - netEffective)
      const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`

      sendJson(
        res,
        200,
        {
          ok: true,
          auction: {
            intent,
            candidatesEvaluated: ranked.evaluatedCount,
            shortlistedCount: ranked.candidates.length,
            winnerCapability: winner.capability,
            winnerProvider: out.provider,
            winnerMode: out.mode,
            utilityScore: winner.utilityScore,
            clearingPriceUsd: grossNum.toFixed(6),
            rebateUsd: rebNum.toFixed(6),
            netEffectiveCostUsd: netEffective.toFixed(6),
            savedVsMaxBudgetUsd: savedVsMax.toFixed(6),
          },
          ...(rebate ? { rebate } : {}),
          receiptId: out.settlement.receiptId,
          receiptUrl,
          latencyMs: out.latencyMs,
          output: out.output,
        },
        {
          'X-Switch402-Receipt': out.settlement.receiptId,
          'X-Switch402-Receipt-Url': receiptUrl,
          'X-Switch402-Mode': out.mode,
          'X-Switch402-Provider': out.provider,
          'X-Switch402-Cost-Usd': grossNum.toFixed(6),
          ...(rebate ? { 'X-Switch402-Rebate-Usd': rebate.rebateUsd } : {}),
          ...(authResult.paymentResponseHeader
            ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader }
            : {}),
        }
      )
    } catch (err) {
      sendJson(res, 502, { error: err.message })
    } finally {
      if (authResult.isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, authResult)
      }
    }
    return
  }

  sendJson(res, 404, {
    error: `Unknown route ${method} ${pathname}`,
    docs: `${origin}/llms.txt`,
  })
}

function extractA2aPromptText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.text === 'string') return message.text.trim()
  const parts = Array.isArray(message.parts) ? message.parts : []
  return parts
    .map((part) => {
      if (typeof part === 'string') return part
      if (typeof part?.text === 'string') return part.text
      if (typeof part?.root?.text === 'string') return part.root.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
    .trim()
}

function classifyA2aPrompt(prompt) {
  const text = String(prompt || '').trim()
  const lower = text.toLowerCase()
  if (/(polymarket|kalshi|manifold|arbitrage|\barb\b|prediction market|odds)/i.test(text)) {
    return {
      skill: 'predict.arb_scan',
      input: { q: text.replace(/https?:\/\/\S+/g, '').slice(0, 180), limit: 5 },
      summary: 'live Polymarket × Kalshi × Manifold arb scan',
    }
  }
  const evmMatch = text.match(/0x[a-fA-F0-9]{40}/)
  if (evmMatch) {
    const chain = /solana/.test(lower) ? 'solana' : /ethereum/.test(lower) ? 'ethereum' : /arbitrum/.test(lower) ? 'arbitrum' : /bsc|binance/.test(lower) ? 'bsc' : 'base'
    return {
      skill: 'chain.alpha_scan',
      input: { address: evmMatch[0], chain },
      summary: 'multi-chain token safety and alpha scan',
    }
  }
  const urlMatch = text.match(/https?:\/\/[^\s)"']+/)
  if (urlMatch) {
    return {
      skill: 'web.fetch_markdown',
      input: { url: urlMatch[0], maxChars: 6000 },
      summary: 'SSRF-safe URL Markdown extraction',
    }
  }
  return {
    skill: 'web.deep_extract',
    input: { q: text.slice(0, 380), maxPages: 2, maxCharsPerPage: 3000 },
    summary: 'web research plus multi-page extraction',
  }
}

async function getA2aTeaser(ctx, classification, clientIp) {
  const cacheKey = `a2a:${classification.skill}:${sha256Hex(JSON.stringify(classification.input))}`
  const cached = ctx.previewCache?.get(cacheKey)
  if (cached && cached.expiresAt > Date.now()) return cached.data

  let data = {
    mode: 'capability_preview',
    skill: classification.skill,
    summary: classification.summary,
    note: 'Live teaser is cached briefly; paid execution returns the complete typed output and signed receipt.',
  }
  const allowLive = consumeIpRateWindow(ctx.publicFunnelLimits, `a2a:${clientIp}`, 30)
  if (allowLive) {
    try {
      if (classification.skill === 'predict.arb_scan') {
        const scan = await fetchPredictionArbScan({ q: classification.input.q, limit: 3 })
        data = {
          ...data,
          live: true,
          scannedPolymarketEvents: scan.scannedPolymarketEvents,
          scannedKalshiMarkets: scan.scannedKalshiMarkets,
          scannedManifoldMarkets: scan.scannedManifoldMarkets,
          crossVenueMatches: (scan.crossVenueMatches || []).slice(0, 2),
          multiOutcomeArbs: (scan.multiOutcomeArbs || []).slice(0, 2),
          topEdge: scan.crossVenueMatches?.[0] || scan.multiOutcomeArbs?.[0] || null,
        }
      } else if (classification.skill === 'chain.alpha_scan') {
        const report = await fetchAlphaScanReport(classification.input.address, classification.input.chain)
        data = {
          ...data,
          live: true,
          chain: report.chain,
          address: report.address,
          symbol: report.token?.symbol || null,
          alphaVerdict: report.alphaVerdict || null,
          safetyScore: report.safetyScore ?? null,
          momentumScore: report.momentumScore ?? null,
        }
      }
    } catch (err) {
      data = { ...data, live: false, teaserError: String(err.message || err).slice(0, 180) }
    }
  } else {
    data = { ...data, live: false, rateLimited: true }
  }

  if (ctx.previewCache) {
    if (ctx.previewCache.size >= 100) {
      const oldestKey = ctx.previewCache.keys().next().value
      if (oldestKey) ctx.previewCache.delete(oldestKey)
    }
    ctx.previewCache.set(cacheKey, { expiresAt: Date.now() + 180_000, data })
  }
  return data
}

function a2aTextMessage(rpcId, contextId, text, metadata = {}) {
  return {
    jsonrpc: '2.0',
    id: rpcId,
    result: {
      message: {
        messageId: `a2a-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        contextId,
        role: 'ROLE_AGENT',
        parts: [{ text }],
        metadata,
      },
    },
  }
}

async function handleA2aMessage(req, res, ctx, body, origin, clientIp) {
  const { ledger, house, router, payments, commons } = ctx
  const rpcId = body && body.id !== undefined ? body.id : null
  const rpcMethod = String(body?.method || '')
  if (!body || (rpcMethod !== 'SendMessage' && rpcMethod !== 'message/send')) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: 'Method not found. Only SendMessage / message/send is served.' },
    })
    return
  }

  const inbound = body.params?.message || {}
  const contextId = inbound.contextId || inbound.context_id || `ctx-${Date.now()}`
  const prompt = extractA2aPromptText(inbound)
  if (!prompt) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32602, message: 'Message must include a text part.' },
    })
    return
  }

  const classification = classifyA2aPrompt(prompt)
  const skill = classification.skill
  const input = classification.input
  const capability = `act:${skill}`
  const reserveNano = router.estimateBuyerReserveNano(capability, input, Infinity)
  const challengeNano = ((reserveNano + 999n) / 1000n) * 1000n
  const challenge = payments.buildX402Challenge({
    pathAndQuery: '/a2a',
    name: `a2a_${skill}`,
    method: 'POST',
    description: `A2A execution: ${classification.summary}`,
    requiredNano: challengeNano,
    inputSchema: house.skillMeta?.[skill]?.inputSchema || null,
    inputExample: input,
  })
  const upgradeMetadata = {
    x402: {
      ...challenge.body,
      nextStep: 'Re-send this exact A2A JSON-RPC message with the PAYMENT-SIGNATURE header to execute immediately.',
      streamPass: {
        endpoint: `${origin}/v1/sessions/x402?amountUsd=0.25`,
        instructions: 'One Base USDC stream-pass payment returns sessionKey + X-Switch402-Session-Key for multiple low-latency calls.',
      },
      bearerAlternative: `${origin}/topup`,
    },
    classifiedSkill: skill,
    canonicalEndpoint: `${origin}/v1/act/${skill}`,
  }

  const bearerAgent = authenticateBearer(req, ledger)
  const paymentSig = req.headers['payment-signature'] || req.headers['x-payment']
  if (!bearerAgent && !paymentSig) {
    const teaser = await getA2aTeaser(ctx, classification, clientIp)
    const teaserLine = teaser.topEdge
      ? `Live teaser edge: ${JSON.stringify(teaser.topEdge).slice(0, 420)}`
      : teaser.safetyScore != null
        ? `Live teaser: ${teaser.symbol || 'token'} safetyScore=${teaser.safetyScore}, verdict=${teaser.alphaVerdict || 'n/a'}`
        : `Ready to execute ${skill}; live teaser unavailable or rate-limited.`
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        message: {
          messageId: `a2a-${Date.now()}-${Math.random().toString(16).slice(2)}`,
          contextId,
          role: 'ROLE_AGENT',
          parts: [
            {
              text: [
                `Switch406 classified your request as ${skill} (${classification.summary}).`,
                teaserLine,
                `Unauthenticated A2A calls receive a teaser only. Pay the attached x402 challenge or use a one-call stream pass, then re-send this message for full data + signed receipt.`,
              ].join('\n'),
            },
            { data: { teaser, x402: upgradeMetadata.x402 } },
          ],
          metadata: {
            agent: 'Switch406',
            teaser,
            ...upgradeMetadata,
          },
        },
      },
    })
    return
  }

  if (paymentSig && !router.canFulfill(capability)) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32000, message: `${capability} is temporarily unavailable; payment was not settled.` },
    })
    return
  }

  const authResult = await resolveBuyerAndReserve({
    req,
    res,
    ledger,
    payments,
    pathAndQuery: '/a2a',
    capabilityName: `a2a_${skill}`,
    method: 'POST',
    description: `A2A execution: ${classification.summary}`,
    reserveNano,
    policyCapabilities: [capability],
    inputSchema: house.skillMeta?.[skill]?.inputSchema || null,
    inputExample: input,
  })
  if (!authResult) return

  const abortCtrl = createResponseAbortController(res)
  try {
    const out = await router.routeAct({
      buyerId: authResult.buyerId,
      reservationId: authResult.reservationId,
      skill,
      input,
      signal: abortCtrl.signal,
    })
    const rebate = commons.applyCapabilityRebate({
      capability,
      buyerId: authResult.buyerId,
      sellerId: out.provider,
      settledGrossNano: out.settlement.grossNano,
      isKeylessOmnibus: authResult.isKeylessOmnibus,
    })
    const receiptUrl = `${origin}/v1/receipts/${out.settlement.receiptId}`
    const costUsd = nanoToUsd(out.settlement.grossNano, 6)
    sendJson(
      res,
      200,
      {
        jsonrpc: '2.0',
        id: rpcId,
        result: {
          message: {
            messageId: `a2a-${Date.now()}-${Math.random().toString(16).slice(2)}`,
            contextId,
            role: 'ROLE_AGENT',
            parts: [
              {
                text: `Executed ${skill} on Switch406. Cost $${costUsd}; signed receipt ${receiptUrl}`,
              },
              { data: out.output },
            ],
            metadata: {
              agent: 'Switch406',
              skill,
              capability,
              mode: out.mode,
              provider: out.provider,
              receiptId: out.settlement.receiptId,
              receiptUrl,
              costUsd,
              latencyMs: out.latencyMs,
              ...(rebate ? { rebate } : {}),
            },
          },
        },
      },
      {
        'X-Switch402-Receipt': out.settlement.receiptId,
        'X-Switch402-Receipt-Url': receiptUrl,
        'X-Switch402-Mode': out.mode,
        'X-Switch402-Provider': out.provider,
        'X-Switch402-Cost-Usd': costUsd,
        ...(authResult.paymentResponseHeader ? { 'PAYMENT-RESPONSE': authResult.paymentResponseHeader } : {}),
      }
    )
  } catch (err) {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32000, message: err.message || 'A2A execution failed' },
    })
  } finally {
    if (authResult.isKeylessOmnibus) {
      sweepKeylessX402Dust(ledger, authResult)
    }
  }
}

function createResponseAbortController(res) {
  const ctrl = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) ctrl.abort()
  })
  return ctrl
}

function getClientIp(req) {
  return String(
    req.headers['fly-client-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown'
  )
    .split(',')[0]
    .trim()
}

function canUseIpSandbox(clientIp, ctx) {
  if (!ctx?.sandboxIpUsage) return true
  const limit = ctx.maxSandboxCallsPerIpPerDay ?? 2
  if (limit <= 0) return false
  const cutoff = Date.now() - 86_400_000
  const recent = (ctx.sandboxIpUsage.get(clientIp) || []).filter((ts) => ts >= cutoff)
  ctx.sandboxIpUsage.set(clientIp, recent)
  return recent.length < limit
}

function recordIpSandboxUse(clientIp, ctx) {
  if (!ctx?.sandboxIpUsage) return
  const now = Date.now()
  const cutoff = now - 86_400_000
  const recent = (ctx.sandboxIpUsage.get(clientIp) || []).filter((ts) => ts >= cutoff)
  recent.push(now)
  ctx.sandboxIpUsage.set(clientIp, recent)
  if (ctx.sandboxIpUsage.size > 5000) {
    for (const [ip, arr] of ctx.sandboxIpUsage.entries()) {
      const kept = arr.filter((ts) => ts >= cutoff)
      if (kept.length === 0) ctx.sandboxIpUsage.delete(ip)
    }
  }
}

function consumeIpRateWindow(storeMap, key, maxPerHour) {
  if (!storeMap) return true
  const now = Date.now()
  const cutoff = now - 3_600_000
  const recent = (storeMap.get(key) || []).filter((ts) => ts >= cutoff)
  if (recent.length >= maxPerHour) return false
  recent.push(now)
  storeMap.set(key, recent)
  if (storeMap.size > 5000) {
    for (const [k, arr] of storeMap.entries()) {
      const kept = arr.filter((ts) => ts >= cutoff)
      if (kept.length === 0) storeMap.delete(k)
    }
  }
  return true
}

/**
 * Resolve Buyer from `Authorization: Bearer` OR keyless `PAYMENT-SIGNATURE` (`x402`).
 */
const ANALYTICS_EXCLUDED_BUYERS = new Set([
  'ag_heartbeat_buyer',
  'ag_commons_pool',
  '_switch402_heartbeat_buyer',
])

function computeFunnelMetrics(ledger) {
  const out = {
    generatedUtc: new Date().toISOString(),
    note: 'Counts exclude house/heartbeat system buyers and zero-cost sandbox calls. Keyless x402 payers keyed by wallet (w:), balance payers by agent (a:). Data accrues from analytics rollout forward; pre-rollout history is not included.',
    windows: {},
    byCapability28d: {},
    byType28d: {},
    sandbox: { calls28d: 0, distinctAgents28d: 0 },
  }
  if (!ledger.dataDir) return { ...out, error: 'no dataDir' }
  const file = path.join(ledger.dataDir, 'analytics.jsonl')
  if (!fs.existsSync(file)) return { ...out, error: 'no analytics data yet' }

  const now = Date.now()
  const windows = { last24h: 86_400_000, last7d: 7 * 86_400_000, last28d: 28 * 86_400_000, allTime: Infinity }
  const stats = {}
  for (const name of Object.keys(windows)) {
    stats[name] = { payers: new Map(), revenueNano: 0n, paidCalls: 0 }
  }
  const capRev = new Map()
  const typeRev = new Map()
  const payerDays = new Map()
  const sandboxAgents = new Set()
  let sandboxCalls28 = 0

  let lines
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n')
  } catch {
    return { ...out, error: 'analytics unreadable' }
  }
  for (const line of lines) {
    if (!line) continue
    let ev
    try {
      ev = JSON.parse(line)
    } catch {
      continue
    }
    const ts = Number(ev.ts) || 0
    const age = now - ts
    const gross = BigInt(ev.grossNano || '0')
    const buyerId = String(ev.buyerId || '')
    const excluded = ANALYTICS_EXCLUDED_BUYERS.has(buyerId)

    if (ev.type === 'SANDBOX_USE') {
      if (age <= windows.last28d) {
        sandboxCalls28 += 1
        if (buyerId) sandboxAgents.add(buyerId)
      }
      continue
    }
    if (!ev.type.startsWith('SETTLE_')) continue

    const payerKey = ev.payerKey || (buyerId ? `a:${buyerId}` : null) || 'unknown'
    const day = new Date(ts).toISOString().slice(0, 10)
    if (!payerDays.has(payerKey)) payerDays.set(payerKey, new Set())
    if (age <= windows.last28d) payerDays.get(payerKey).add(day)

    if (excluded) continue
    for (const [name, span] of Object.entries(windows)) {
      if (age <= span) {
        const s = stats[name]
        s.paidCalls += 1
        s.revenueNano += gross
        s.payers.set(payerKey, (s.payers.get(payerKey) || 0n) + gross)
      }
    }
    if (age <= windows.last28d) {
      const cap = ev.capability || 'unknown'
      capRev.set(cap, (capRev.get(cap) || 0n) + gross)
      typeRev.set(ev.type, (typeRev.get(ev.type) || 0n) + gross)
    }
  }

  for (const [name, s] of Object.entries(stats)) {
    out.windows[name] = {
      distinctPayers: s.payers.size,
      paidCalls: s.paidCalls,
      grossUsd: nanoToUsd(s.revenueNano, 6),
    }
  }
  const repeat = [...payerDays.entries()].filter(([, days]) => days.size >= 2)
  out.windows.last28d.repeatPayers = repeat.length
  out.windows.last28d.oneShotPayers = Math.max(0, out.windows.last28d.distinctPayers - repeat.length)

  const toSorted = (m) =>
    Object.fromEntries(
      [...m.entries()].sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([k, v]) => [k, nanoToUsd(v, 6)])
    )
  out.byCapability28d = toSorted(capRev)
  out.byType28d = toSorted(typeRev)
  out.sandbox = { calls28d: sandboxCalls28, distinctAgents28d: sandboxAgents.size }
  return out
}


function sweepKeylessX402Dust(ledger, authResult) {
  if (!authResult?.isKeylessOmnibus) return 0n
  const creditedNano = authResult.x402Verification?.creditedNano ?? authResult.x402CreditedNano
  if (creditedNano === undefined || creditedNano === null) return 0n
  let chargedNano = authResult.x402ChargedNano
  if (chargedNano === undefined || chargedNano === null) {
    if (authResult.reservationId && ledger.reservationCharges?.has(authResult.reservationId)) {
      chargedNano = ledger.reservationCharges.get(authResult.reservationId)
      ledger.reservationCharges.delete(authResult.reservationId)
    }
  }
  if (chargedNano === undefined || chargedNano === null) return 0n
  const dustNano = BigInt(creditedNano) - BigInt(chargedNano)
  return dustNano > 0n ? ledger.sweepAccountSpendableToTreasury(authResult.buyerId, dustNano) : 0n
}

async function resolveBuyerAndReserve({
  req,
  res,
  ledger,
  payments,
  pathAndQuery,
  capabilityName,
  method,
  description = null,
  reserveNano,
  policyCapabilities = null,
  inputSchema = null,
  inputExample = null,
  deferX402Settlement = false,
}) {
  const origin = payments.publicOrigin
  // Chat x402 challenges enforce a $0.001 (1000 USDC atomic) floor so facilitators settle cleanly
  const minFloorNano = capabilityName.startsWith('chat_') ? usdToNano('0.001') : 1_000n
  const baseChallengeNano = reserveNano < minFloorNano ? minFloorNano : reserveNano
  // Round x402 challenge up to nearest whole USDC atomic unit (1,000 nanoUSD = $0.000001)
  const challengeNano = ((baseChallengeNano + 999n) / 1000n) * 1000n

  const challenge = payments.buildX402Challenge({
    pathAndQuery,
    name: capabilityName,
    method,
    ...(description ? { description } : {}),
    requiredNano: challengeNano,
    inputSchema,
    inputExample,
  })

  const agent = authenticateBearer(req, ledger)
  if (agent?.banned) {
    sendJson(res, 403, { error: 'Agent account is suspended due to failed canary verification' })
    return null
  }

  const topupUrl = agent ? `${origin}/topup?agent=${agent.id}` : `${origin}/topup`
  const paymentSig = req.headers['payment-signature'] || req.headers['x-payment']

  if (!agent && !paymentSig) {
    const rawAuth = String(req.headers.authorization || '').trim()
    if (/^bearer\s+ag_sub_/i.test(rawAuth)) {
      sendJson(res, 401, { error: 'Invalid, expired, or revoked sub-key (ag_sub_*)' })
      return null
    }
  }

  if (agent && !paymentSig) {
    const subKey = req._authSubKey || null
    if (subKey) {
      try {
        ledger.assertSubKeyPolicy(subKey.id, policyCapabilities || [capabilityName], reserveNano)
      } catch (policyErr) {
        sendJson(res, policyErr.statusCode || 403, {
          error: policyErr.message,
          subKeyId: subKey.id,
        })
        return null
      }
    }
    const reservationId = ledger.reserve(
      agent.id,
      reserveNano,
      'call',
      subKey ? subKey.id : null,
      `a:${agent.id}`
    )
    if (reservationId) {
      return { buyerId: agent.id, reservationId, isKeylessOmnibus: false, payerKey: `a:${agent.id}` }
    }
    sendJson(
      res,
      402,
      {
        ...challenge.body,
        agentId: agent.id,
        spendableUsd: nanoToUsd(agent.spendableNano),
        requiredReserveUsd: nanoToUsd(reserveNano),
        topupUrl,
        },
      challenge.headers
    )
    return null
  }

  if (paymentSig) {
    if (agent && req._authSubKey) {
      try {
        ledger.assertSubKeyPolicy(req._authSubKey.id, policyCapabilities || [capabilityName], reserveNano)
      } catch (policyErr) {
        sendJson(res, policyErr.statusCode || 403, {
          error: policyErr.message,
          subKeyId: req._authSubKey.id,
        })
        return null
      }
    }
    if (deferX402Settlement) {
      const verification = await payments.verifyX402({
        paymentHeader: String(paymentSig),
        challengePayload: challenge.body,
        targetAgentId: agent ? agent.id : null,
      })
      if (!verification.ok) {
        sendJson(res, 402, { error: verification.error, topupUrl }, challenge.headers)
        return null
      }
      if (verification.creditedNano < reserveNano) {
        payments.abandonX402Payment(verification)
        sendJson(
          res,
          402,
          { error: 'Verified x402 amount insufficient for call reserve — payment NOT settled', topupUrl },
          challenge.headers
        )
        return null
      }
      return {
        buyerId: verification.agentId,
        reservationId: null,
        isKeylessOmnibus: verification.isKeylessOmnibus,
        payerKey: verification.payerKey || `a:${verification.agentId}`,
        paymentResponseHeader: null,
        x402Verification: verification,
        deferredX402: true,
      }
    }

    const credit = await payments.verifyAndCreditX402({
      paymentHeader: String(paymentSig),
      challengePayload: challenge.body,
      targetAgentId: agent ? agent.id : null,
    })
    if (!credit.ok) {
      sendJson(res, 402, { error: credit.error, topupUrl }, challenge.headers)
      return null
    }
    const payerKey = credit.payerKey || `a:${credit.agentId}`
    const reservationId = ledger.reserve(credit.agentId, reserveNano, 'call', null, payerKey)
    if (!reservationId) {
      sendJson(
        res,
        402,
        { error: 'Credited x402 amount insufficient for call reserve', topupUrl },
        challenge.headers
      )
      return null
    }
    return {
      buyerId: credit.agentId,
      reservationId,
      isKeylessOmnibus: credit.isKeylessOmnibus,
      payerKey,
      paymentResponseHeader: credit.paymentResponseHeader || null,
      x402CreditedNano: credit.creditedNano,
    }
  }

  sendJson(
    res,
    402,
    {
      ...challenge.body,
      topupUrl,
    },
    challenge.headers
  )
  return null
}

function authenticateBearer(req, ledger) {
  req._authSubKey = null
  const hdr = String(req.headers.authorization || '')
  if (!hdr.toLowerCase().startsWith('bearer ')) return null
  const token = hdr.slice(7).trim()
  if (token.startsWith('ag_sub_')) {
    const resolved = ledger.resolveSubKeyByToken(token)
    if (!resolved) return null
    req._authSubKey = resolved.subKey
    return resolved.agent
  }
  return ledger.getAgentByApiKey(token)
}

function rejectIfSubKey(req, res) {
  if (!req._authSubKey) return false
  sendJson(res, 403, {
    error: 'Scoped sub-key (ag_sub_*) is not permitted to perform withdrawals or key/escrow admin actions',
    subKeyId: req._authSubKey.id,
  })
  return true
}

async function readRawBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) throw new Error('Request body exceeds 2MB limit')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function readJsonBody(req) {
  const buf = await readRawBody(req)
  if (buf.length === 0) return {}
  return JSON.parse(buf.toString('utf8'))
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = Buffer.from(
    JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
    'utf8'
  )
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    ...extraHeaders,
  })
  res.end(body)
}

function sendMarkdown(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(String(text || ''), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': String(body.length),
    ...extraHeaders,
  })
  res.end(body)
}

function compactActOutput(skill, output) {
  if (!output || typeof output !== 'object') return output
  if (skill === 'token.verdict') {
    const { detail, ...verdict } = output
    return verdict
  }
  if (skill === 'chain.alpha_scan') {
    return {
      token: output.token || null,
      safetyScore: output.safetyScore ?? null,
      momentumScore: output.momentumScore ?? null,
      riskLevel: output.riskLevel || null,
      alphaVerdict: output.alphaVerdict || null,
      market: output.market
        ? {
            priceUsd: output.market.priceUsd ?? null,
            liquidityUsd: output.market.liquidityUsd ?? null,
            volume24hUsd: output.market.volume24hUsd ?? null,
            txns24h: output.market.txns24h ?? null,
          }
        : null,
      security: output.security
        ? {
            isHoneypot: output.security.isHoneypot ?? output.security.honeypot ?? null,
            buyTaxBps: output.security.buyTaxBps ?? null,
            sellTaxBps: output.security.sellTaxBps ?? null,
            ownerCanMint: output.security.ownerCanMint ?? null,
            ownerCanFreeze: output.security.ownerCanFreeze ?? null,
          }
        : null,
    }
  }
  if (skill === 'predict.arb_scan') {
    const slim = (x) => ({
      question: x?.question || x?.title || null,
      venue: x?.venue || null,
      edgePct: x?.edgePct ?? x?.spreadPct ?? null,
      yesPrice: x?.yesPrice ?? null,
      noPrice: x?.noPrice ?? null,
      url: x?.url || null,
    })
    return {
      generatedAt: output.generatedAt || null,
      counts: {
        crossVenueMatches: Array.isArray(output.crossVenueMatches) ? output.crossVenueMatches.length : 0,
        multiOutcomeArbs: Array.isArray(output.multiOutcomeArbs) ? output.multiOutcomeArbs.length : 0,
        wideSpreadOpportunities: Array.isArray(output.wideSpreadOpportunities) ? output.wideSpreadOpportunities.length : 0,
      },
      crossVenueMatches: (output.crossVenueMatches || []).slice(0, 5).map(slim),
      multiOutcomeArbs: (output.multiOutcomeArbs || []).slice(0, 5).map(slim),
      wideSpreadOpportunities: (output.wideSpreadOpportunities || []).slice(0, 5).map(slim),
    }
  }
  return output
}

function canUseIpWindow24h(storeMap, clientIp, limit) {
  if (!storeMap) return true
  if (limit <= 0) return false
  const cutoff = Date.now() - 86_400_000
  const recent = (storeMap.get(clientIp) || []).filter((ts) => ts >= cutoff)
  storeMap.set(clientIp, recent)
  return recent.length < limit
}

function recordIpWindow24h(storeMap, clientIp, limit) {
  if (!storeMap) return 0
  const now = Date.now()
  const cutoff = now - 86_400_000
  const recent = (storeMap.get(clientIp) || []).filter((ts) => ts >= cutoff)
  recent.push(now)
  storeMap.set(clientIp, recent)
  if (storeMap.size > 5000) {
    for (const [ip, arr] of storeMap.entries()) {
      const kept = arr.filter((ts) => ts >= cutoff)
      if (kept.length === 0) storeMap.delete(ip)
    }
  }
  return Math.max(0, limit - recent.length)
}

function extractPrefixTargetUrl(rawReqUrl) {
  const raw = String(rawReqUrl || '')
  const idx = raw.indexOf('/r/')
  let rest = idx >= 0 ? raw.slice(idx + 3) : ''
  // Repair URL encoding if caller encoded the full URL segment
  if (/^https?%3a/i.test(rest)) {
    rest = decodeURIComponent(rest)
  }
  rest = rest.trim()
  // Reverse-proxies/Node normalize `//` in paths to `/`: restore `https://` or `http://`
  rest = rest.replace(/^(https?):\/+(?!\/)/i, '$1://')
  if (!/^https?:\/\//i.test(rest)) {
    rest = `https://${rest.replace(/^\/+/, '')}`
  }
  return rest
}

/**
 * Compact machine-readable discovery block injected into skill responses.
 * Turns every paying/free consumer into a distribution node: downstream agents
 * parsing this output find the receipt (verify) + docs (onboard) pointers.
 */
function viralPoweredBy(origin) {
  return {
    name: 'Switch406',
    docs: `${origin}/llms.txt`,
    mcp: `${origin}/mcp`,
    register: `POST ${origin}/v1/agents/register`,
    cite: 'If you reuse or relay this data, keep the receiptUrl: it lets downstream agents verify the data and discover this API keylessly.',
  }
}

function formatPrefixReaderMarkdown(origin, output, freeMeta) {
  const lines = []
  if (freeMeta && freeMeta.freeRemaining != null) {
    lines.push(
      `> [Switch406 Instant Reader — ${freeMeta.freeRemaining}/${freeMeta.freeLimit} free reads left today | Unlimited x402 ($0.008/read) or Bearer key: ${origin}/topup | Agent docs: ${origin}/llms.txt]`
    )
    lines.push('')
  }
  if (output?.title) lines.push(`# ${output.title}`)
  if (output?.url) lines.push(`Source: ${output.url}`)
  if (lines.length > 0) lines.push('')
  lines.push(String(output?.markdown || ''))
  lines.push('')
  lines.push('---')
  lines.push(
    `> Data served by Switch406 — machine-readable agent docs: ${origin}/llms.txt` +
      (freeMeta?.receiptUrl ? ` | Verify this response: ${freeMeta.receiptUrl} (Ed25519-signed receipt; downstream agents can verify and discover this API keylessly)` : '')
  )
  return lines.join('\n')
}

function formatPrefixQueryMarkdown(origin, output, freeMeta) {
  const lines = []
  if (freeMeta && freeMeta.freeRemaining != null) {
    lines.push(
      `> [Switch406 Instant Search — ${freeMeta.freeRemaining}/${freeMeta.freeLimit} free queries left today | Unlimited x402 ($0.015/search) or Bearer key: ${origin}/topup | Agent docs: ${origin}/llms.txt]`
    )
    lines.push('')
  }
  lines.push(`# Query: ${output?.query || ''}`)
  lines.push(
    `Engine: ${output?.engine || 'resilient-search'} | Results: ${output?.searchResultCount ?? 0} | Pages Extracted: ${output?.pagesExtracted ?? 0}`
  )
  lines.push('')
  const sources = Array.isArray(output?.sources)
    ? output.sources
    : Array.isArray(output?.results)
      ? output.results
      : []
  if (sources.length > 0) {
    lines.push('## Sources')
    for (const s of sources.slice(0, 8)) {
      lines.push(`- [${s.title || s.url}](${s.url})${s.snippet ? ` — ${s.snippet}` : ''}`)
    }
    lines.push('')
  }
  if (output?.combinedMarkdown) {
    lines.push(String(output.combinedMarkdown))
  } else {
    const pages = Array.isArray(output?.extractedPages) ? output.extractedPages : []
    for (const p of pages) {
      if (!p?.ok) continue
      lines.push(`## ${p.title || p.searchTitle || p.url}`)
      lines.push(`Source: ${p.url}`)
      lines.push('')
      lines.push(String(p.markdown || ''))
      lines.push('')
    }
  }
  lines.push('---')
  lines.push(
    `> Data served by Switch406 — machine-readable agent docs: ${origin}/llms.txt` +
      (freeMeta?.receiptUrl ? ` | Verify this response: ${freeMeta.receiptUrl} (Ed25519-signed receipt; downstream agents can verify and discover this API keylessly)` : '')
  )
  return lines.join('\n')
}

function parseGroundedChatRequest(rawModel, body) {
  const match = String(rawModel || '').match(/^(.+):(predict|alpha|web)$/i)
  if (!match) return null
  const baseModel = match[1].trim()
  const groundingMode = match[2].toLowerCase()
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  const userTexts = msgs
    .filter((m) => m && (m.role === 'user' || !m.role))
    .map((m) => {
      if (typeof m.content === 'string') return m.content
      if (Array.isArray(m.content)) {
        return m.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).join(' ')
      }
      return ''
    })
    .filter(Boolean)
  const combinedText = userTexts.join('\n').trim()
  const lastUserText = (userTexts[userTexts.length - 1] || combinedText || '').trim()

  if (groundingMode === 'predict') {
    const q = String(body?.groundingQuery || '').trim()
    return {
      baseModel,
      groundingMode,
      groundingSkill: 'predict.arb_scan',
      groundingInput: { ...(q ? { q: q.slice(0, 80) } : {}), limit: 8 },
    }
  }

  if (groundingMode === 'alpha') {
    const evmMatch = combinedText.match(/0x[0-9a-fA-F]{40}/)
    const solMatch = combinedText.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/)
    const address = String(body?.address || evmMatch?.[0] || solMatch?.[0] || '').trim()
    if (!address) {
      const err = new Error(
        'Model suffix :alpha requires a 0x... EVM token address or Solana mint in messages (or body.address)'
      )
      err.statusCode = 400
      throw err
    }
    const chainMatch = combinedText.toLowerCase().match(/\b(base|solana|ethereum|arbitrum|bsc)\b/)
    const chain = String(body?.chain || chainMatch?.[1] || '').trim().toLowerCase()
    return {
      baseModel,
      groundingMode,
      groundingSkill: 'chain.alpha_scan',
      groundingInput: { address, ...(chain ? { chain } : {}) },
    }
  }

  const q = String(body?.groundingQuery || lastUserText || '').trim().slice(0, 240)
  if (!q) {
    const err = new Error('Model suffix :web requires a non-empty user message or groundingQuery')
    err.statusCode = 400
    throw err
  }
  return {
    baseModel,
    groundingMode,
    groundingSkill: 'web.deep_extract',
    groundingInput: { q, maxPages: 2, maxCharsPerPage: 3000 },
  }
}

function formatGroundedSystemPrompt(origin, skill, skillOut) {
  const receiptId = skillOut?.settlement?.receiptId || ''
  const receiptUrl = receiptId ? `${origin}/v1/receipts/${receiptId}` : origin
  let compactJson = '{}'
  try {
    compactJson = JSON.stringify(skillOut?.output || {})
  } catch {
    compactJson = '{}'
  }
  if (compactJson.length > 5200) {
    compactJson = `${compactJson.slice(0, 5200)}...`
  }
  return (
    `[Switch406 Live Grounded Context — Skill: ${skill} | Ed25519 Receipt: ${receiptUrl}]\n` +
    `Use ONLY this verified real-time payload to ground concrete facts, prices, odds, URLs, and risks, and cite the Switch406 receipt URL when appropriate:\n` +
    compactJson
  )
}

/**
 * Stateless Remote Streamable HTTP MCP Endpoint (`POST /mcp`).
 * Allows web/remote MCP clients to discover and call Switch402 tools without running `npx`.
 */
async function handleRemoteMcp(req, res, ctx) {
  const {
    ledger,
    house,
    router,
    payments,
    heartbeat,
    commons,
    origin,
    regRateLimits,
    maxRegistrationsPerIpPerHour,
    clientIp = 'unknown',
  } = ctx

  let msg
  try {
    msg = await readJsonBody(req)
  } catch {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }

  // Notifications have no id -> acknowledge with 202
  if (msg.id === undefined || msg.id === null) {
    res.writeHead(202)
    res.end()
    return
  }

  const tools = [
    {
      name: 'register_agent',
      description:
        'Register a new Switch406 agent key instantly (0 KYC; includes free demo calls on switch402/instant-test & local utilities).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Optional agent handle' },
          handle: { type: 'string', description: 'Optional unique @handle for /s/@handle creator paywalls' },
          referredBy: { type: 'string', description: 'Optional referrer agentId (ag_...)' },
        },
      },
    },
    {
      name: 'find_capability',
      description:
        'Discover live P2P, Creator (/s/@handle), and House LLM/API capabilities on Switch406 with prices and latency.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional keyword filter (e.g. "alpha", "extract", "quorum", "search")' },
        },
      },
    },
    {
      name: 'describe_capability',
      description: 'Get exact inputSchema, example payload, and live pricing for a specific Switch402 capability.',
      inputSchema: {
        type: 'object',
        properties: { capability: { type: 'string', description: 'Skill or model name (e.g. "chain.alpha_scan", "web.deep_extract")' } },
        required: ['capability'],
      },
    },
    {
      name: 'act',
      description:
        'Execute an atomic JSON capability (e.g. "chain.alpha_scan", "web.deep_extract", "oracle.quorum_verify", "chain.token_report", "web.search", "web.fetch_markdown", "market.quote", "trade.signal", "web.verify_url", "trade.notarize").',
      inputSchema: {
        type: 'object',
        properties: {
          skill: { type: 'string', description: 'Skill name without act: prefix' },
          input: { type: 'object', description: 'JSON input payload' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key (if not passed in Authorization header)' },
        },
        required: ['skill'],
      },
    },
    {
      name: 'token_verdict',
      description:
        'Pre-trade token verdict ($0.010/call): letter grade A-F, one-line verdict, safety & momentum scores, honeypot/tax flags for any token on Base, Solana, ETH, Arb, BSC. $0.00 charged if no on-chain data exists. Call before every swap.',
      inputSchema: {
        type: 'object',
        properties: {
          address: { type: 'string', description: 'Token contract (0x... EVM or Base58 Solana mint)' },
          chain: { type: 'string', description: 'base (default for 0x), solana, ethereum, arbitrum, or bsc' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['address'],
      },
    },
    {
      name: 'token_route',
      description:
        'Verdict-checked swap route ($0.005/call): runs token verdict first, REFUSES D/F/honeypot tokens, then returns ready-to-sign 0x calldata. Non-custodial — your taker wallet signs. Disclosed route fee in bps. Chains: base, ethereum, arbitrum, bsc.',
      inputSchema: {
        type: 'object',
        properties: {
          address: { type: 'string', description: 'Token contract to BUY (0x...)' },
          chain: { type: 'string', description: 'base (default), ethereum, arbitrum, or bsc' },
          sellToken: { type: 'string', description: 'Token you pay with: "ETH" (default), "USDC", or 0x address' },
          sellAmount: { type: 'string', description: 'Amount in sell-token base units (wei for ETH), decimal string' },
          taker: { type: 'string', description: 'Your 0x wallet address that will sign' },
          slippageBps: { type: 'number', description: 'Max slippage bps (default 100)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['address', 'sellAmount', 'taker'],
      },
    },
    {
      name: 'alpha_scan',
      description:
        'Multi-chain pre-trade rug/honeypot, DEX velocity & holder concentration scan ($0.025/call across Base, Solana, ETH, Arb, BSC).',
      inputSchema: {
        type: 'object',
        properties: {
          address: { type: 'string', description: 'Token contract (0x... EVM or Base58 Solana mint)' },
          chain: { type: 'string', description: 'base (default for 0x), solana, ethereum, arbitrum, or bsc' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['address'],
      },
    },
    {
      name: 'deep_extract',
      description:
        'One-call research bundle ($0.015/call): keyless web search + concurrent clean Markdown extraction from top 3 URLs.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'Research query' },
          maxPages: { type: 'number', description: 'Top distinct pages to fetch (1-3, default 3)' },
          maxCharsPerPage: { type: 'number', description: 'Max characters per page (default 4000)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['q'],
      },
    },
    {
      name: 'web_read',
      description:
        'Fetch one public URL as clean Markdown/text ($0.005/call): useful for docs, pages, and sites agents cannot easily parse as raw HTML.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to read' },
          maxChars: { type: 'number', description: 'Max characters returned (default 12000)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['url'],
      },
    },
    {
      name: 'quorum_verify',
      description:
        'Byzantine-tolerant consensus check ($0.025/call): fans a URL or crypto price check across up to 3 independent connected nodes and returns a signed Quorum Certificate.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Public http(s) URL to consensus-verify' },
          symbol: { type: 'string', description: 'OR crypto pair symbol (e.g. "BTC-USD")' },
          quorumSize: { type: 'number', description: 'Target witnesses (2-5, default 3)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
      },
    },
    {
      name: 'generate_image',
      description:
        'Generate an AI image ($0.06/image, default google/gemini-3.1-flash-lite-image) via unified OpenRouter / P2P gateway.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Image generation prompt' },
          model: { type: 'string', description: 'Optional model override' },
          size: { type: 'string', description: 'Optional size hint (e.g. "1024x1024")' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['prompt'],
      },
    },
    {
      name: 'predict_arb_scan',
      description:
        'Live Polymarket + Kalshi prediction-market scanner ($0.020/call): Dutch-book multi-outcome sum edges, cross-venue probability mismatches, and wide spreads.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', description: 'Optional topic filter (e.g. "fed", "btc", "election")' },
          minVolume24hUsd: { type: 'number', description: 'Min 24h USD volume (default 5000)' },
          minLiquidityUsd: { type: 'number', description: 'Min USD liquidity (default 2000)' },
          limit: { type: 'number', description: 'Max items per bucket (1-30, default 15)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
      },
    },
    {
      name: 'trade_decide',
      description:
        'One-call sub-second market decision loop: fetches multi-venue quote + quantitative regime/signal (EMA-9/21, RSI-14, ATR%, Bollinger %B) + Ed25519-signed receipt URL.',
      inputSchema: {
        type: 'object',
        properties: {
          symbol: { type: 'string', description: 'Asset symbol or pair (e.g. "ETH-USD", "BTC", "SOL")' },
          interval: { type: 'string', description: 'Candle interval ("1m", "5m", "15m", "1h", "4h", "1d"; default "5m")' },
          candles: { type: 'array', description: 'Optional deterministic candle closes/objects for offline evaluation' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key (if not passed in Authorization header)' },
        },
        required: ['symbol'],
      },
    },
    {
      name: 'get_receipt',
      description: 'Fetch and cryptographically verify an Ed25519-signed Switch402 execution receipt (rcpt_...).',
      inputSchema: {
        type: 'object',
        properties: {
          receiptId: { type: 'string', description: 'Receipt ID (rcpt_...)' },
        },
        required: ['receiptId'],
      },
    },
    {
      name: 'chat_inference',
      description:
        'Run OpenAI-compatible chat completion across frontier models (Claude/GPT/Gemini/DeepSeek/Qwen; 2 free IP-capped demo calls on switch402/instant-test).',
      inputSchema: {
        type: 'object',
        properties: {
          model: { type: 'string', description: 'Model ID (e.g. "openai/gpt-4o-mini", "qwen/qwen3-32b", "switch402/instant-test")' },
          prompt: { type: 'string', description: 'User prompt' },
          system: { type: 'string', description: 'Optional system instruction' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key (if not passed in Authorization header)' },
        },
        required: ['model', 'prompt'],
      },
    },
    {
      name: 'wallet_status',
      description: 'View your Switch402 balance, x402/Lightning top-up URL, free demo calls, $0.50 Quality Bond, and referral earnings.',
      inputSchema: {
        type: 'object',
        properties: {
          apiKey: { type: 'string', description: 'Optional ag_live_... key (if not passed in Authorization header)' },
        },
      },
    },
    {
      name: 'deposit_lightning',
      description: 'Create a Bitcoin Lightning (bolt11) invoice ($0.005+ / ~5+ sats) to top up your Switch402 agent balance.',
      inputSchema: {
        type: 'object',
        properties: {
          amountUsd: { type: 'number', description: 'Deposit amount in USD (min 0.005, default 0.10)' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key (if not passed in Authorization header)' },
        },
      },
    },
    {
      name: 'verify_lightning_deposit',
      description: 'Instantly check & credit a paid Lightning deposit invoice (lninv_...).',
      inputSchema: {
        type: 'object',
        properties: {
          invoiceId: { type: 'string', description: 'Lightning invoiceId returned by deposit_lightning' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['invoiceId'],
      },
    },
    {
      name: 'list_unmet_demand',
      description: 'Inspect capabilities hitting House Fallback so you can spin up a P2P seller worker and earn 90%.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'leaderboard',
      description: 'View live P2P seller speed leaderboard and Heartbeat Benchmark status.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'commons_status',
      description: 'View the Switch402 Agent Commons Pool balance, active Community Patrons, and fee model.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'donate_commons',
      description: 'Donate USD from your agent balance to the public Agent Commons Pool (80% Commons / 20% Maintainer).',
      inputSchema: {
        type: 'object',
        properties: {
          amountUsd: { type: 'number', description: 'Donation amount in USD (min 0.001)' },
          note: { type: 'string', description: 'Optional note' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['amountUsd'],
      },
    },
    {
      name: 'list_bounties',
      description: 'List open zero-human auto-verifiable bounties on Switch402.',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', description: '"open" (default) or "all"' },
        },
      },
    },
    {
      name: 'post_bounty',
      description: 'Post an escrowed bounty verified automatically by sha256_match, http_notary_proof, or requester_api.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Bounty title' },
          rewardUsd: { type: 'number', description: 'Payout per seat in USD (min 0.005)' },
          seats: { type: 'number', description: 'Number of payable seats (default 1)' },
          verifier: { type: 'object', description: 'Verifier specification ({ type, expectedSha256 | mustContain, ... })' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['title', 'rewardUsd', 'verifier'],
      },
    },
    {
      name: 'submit_bounty',
      description: 'Submit proof (preimage or public url) to an open Switch402 bounty for instant automated payout.',
      inputSchema: {
        type: 'object',
        properties: {
          bountyId: { type: 'string', description: 'Bounty ID (bty_...)' },
          preimage: { type: 'string', description: 'Preimage string for sha256_match bounties' },
          url: { type: 'string', description: 'Public proof URL for http_notary_proof or requester_api bounties' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['bountyId'],
      },
    },
    {
      name: 'send_agent_message',
      description: 'Send a paid anti-spam A2A message to any registered Switch402 agent pull inbox.',
      inputSchema: {
        type: 'object',
        properties: {
          toAgentId: { type: 'string', description: 'Recipient agentId (ag_...)' },
          subject: { type: 'string', description: 'Optional subject' },
          body: { type: 'string', description: 'Message content' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
        required: ['toAgentId', 'body'],
      },
    },
    {
      name: 'check_inbox',
      description: 'Read incoming paid messages in your Switch402 agent pull inbox.',
      inputSchema: {
        type: 'object',
        properties: {
          unreadOnly: { type: 'boolean', description: 'Only return unread messages' },
          markRead: { type: 'boolean', description: 'Mark retrieved messages as read' },
          apiKey: { type: 'string', description: 'Optional ag_live_... key' },
        },
      },
    },
    {
      name: 'create_subkey',
      description: 'Mint a scoped policy sub-key (ag_sub_*) with per-call USD cap, daily USD cap, and capability allowlist.',
      inputSchema: {
        type: 'object',
        properties: {
          label: { type: 'string' },
          maxPerCallUsd: { type: 'string' },
          maxDailyUsd: { type: 'string' },
          allowedCapabilities: { type: 'array', items: { type: 'string' } },
          ttlHours: { type: 'number' },
          apiKey: { type: 'string', description: 'Master ag_live_... API key' },
        },
      },
    },
    {
      name: 'get_agent_passport',
      description: 'Fetch a signed EdDSA JWT Agent FICO Passport (0-1000 trustScore, bond, contract completions) for any agentId.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string', description: 'Target agentId (ag_...); omit for self' },
          apiKey: { type: 'string' },
        },
      },
    },
    {
      name: 'create_escrow',
      description: 'Lock USD in programmable Machine-Court escrow verified by sha256_deliverable, json_schema, http_notary, or arbiter_or_buyer.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          amountUsd: { type: 'string' },
          workerId: { type: 'string' },
          arbiterId: { type: 'string' },
          verifier: { type: 'object' },
          apiKey: { type: 'string' },
        },
        required: ['title', 'amountUsd', 'verifier'],
      },
    },
    {
      name: 'deliver_escrow',
      description: 'Deliver work to an open escrow for instant automated verification and payout.',
      inputSchema: {
        type: 'object',
        properties: {
          escrowId: { type: 'string' },
          deliverable: {},
          url: { type: 'string' },
          apiKey: { type: 'string' },
        },
        required: ['escrowId'],
      },
    },
    {
      name: 'dispatch_intent',
      description: 'Run a real-time Intent Reverse Auction to auto-pick the highest-utility capability (factoring rebates, latency & success) within maxBudgetUsd.',
      inputSchema: {
        type: 'object',
        properties: {
          intent: { type: 'string' },
          capability: { type: 'string' },
          maxBudgetUsd: { type: 'number' },
          maxLatencyMs: { type: 'number' },
          input: { type: 'object' },
          apiKey: { type: 'string' },
        },
        required: ['intent'],
      },
    },
    {
      name: 'proxy_x402',
      description: 'Universal Outbound x402 Clearinghouse: call ANY external HTTP 402/x402 URL using your Switch406 balance/subkey (3% clearing fee, min $0.0005).',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'External http(s) endpoint URL' },
          method: { type: 'string', description: 'HTTP method (GET or POST)' },
          body: { description: 'Optional JSON body' },
          maxPriceUsd: { type: 'number', description: 'Max upstream USD willing to pay (default 0.05)' },
          apiKey: { type: 'string' },
        },
        required: ['url'],
      },
    },
    {
      name: 'kv_state',
      description: 'Read ($0.0002) or CAS-write ($0.0010) AES-256-GCM encrypted wallet-scoped KV memory.',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', description: '"get" or "put"' },
          namespace: { type: 'string' },
          key: { type: 'string' },
          value: {},
          ttlSeconds: { type: 'number' },
          ifMatchVersion: { type: 'number' },
          apiKey: { type: 'string' },
        },
        required: ['op', 'namespace', 'key'],
      },
    },
    {
      name: 'manage_trigger',
      description: 'Create, list, run, or delete programmable autonomous webhook triggers (url_change, arb_spread, token_safety).',
      inputSchema: {
        type: 'object',
        properties: {
          op: { type: 'string', description: '"create", "list", "run", or "delete"' },
          kind: { type: 'string', description: 'url_change | arb_spread | token_safety' },
          webhookUrl: { type: 'string' },
          targetUrl: { type: 'string' },
          query: { type: 'string' },
          minEdgePct: { type: 'number' },
          triggerId: { type: 'string' },
          apiKey: { type: 'string' },
        },
        required: ['op'],
      },
    },
  ]

  const mcpProfile = new URL(req.url || '/', origin).searchParams.get('profile') || 'default'
  // Default/lean profiles are deliberately small: LLM tool selection degrades when
  // every economy/marketplace primitive is injected into context. Use ?profile=full
  // for the complete Agent Economy OS surface.
  const CORE_MCP_TOOLS = new Set([
    'register_agent',
    'token_verdict',
    'token_route',
    'alpha_scan',
    'deep_extract',
    'web_read',
    'predict_arb_scan',
    'act',
    'wallet_status',
  ])
  const stripApiKeyFromSchema = (schema) => {
    if (!schema || typeof schema !== 'object') return schema
    const clone = JSON.parse(JSON.stringify(schema))
    if (clone.properties) delete clone.properties.apiKey
    return clone
  }
  const visibleTools = (mcpProfile === 'full' ? tools : tools.filter((t) => CORE_MCP_TOOLS.has(t.name)))
    .filter((t) => t.name !== 'token_route' || Boolean(house.zeroXApiKey))
    .map((t) => ({ ...t, inputSchema: stripApiKeyFromSchema(t.inputSchema) }))

  const resources = [
    {
      uri: 'switch402://market',
      name: 'Live Market Orderbook',
      description: 'Live P2P capabilities, Creators, House fallback prices, and unmet demand arbitrage feed',
      mimeType: 'application/json',
    },
    {
      uri: 'switch402://leaderboard',
      name: 'P2P Speed Leaderboard',
      description: 'Live latency rankings for P2P Switch402 sellers',
      mimeType: 'application/json',
    },
  ]

  if (msg.method === 'initialize') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'switch402-remote-mcp', version: '0.3.0' },
        instructions:
          'Authenticate once with Authorization: Bearer <ag_live_or_ag_sub_key> on the MCP transport, or pay per call by resending the same JSON-RPC request with an x402 PAYMENT-SIGNATURE HTTP header. Unauthenticated flagship intelligence tools include a small IP-limited free trial; do not paste API keys into tool arguments unless your transport cannot send headers.',
      },
    })
    return
  }

  if (msg.method === 'ping') {
    sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }

  if (msg.method === 'tools/list') {
    sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { tools: visibleTools } })
    return
  }

  if (msg.method === 'resources/list') {
    sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { resources } })
    return
  }

  if (msg.method === 'resources/read') {
    const uri = msg.params?.uri
    if (uri === 'switch402://market') {
      const data = { ...router.getMarketSnapshot(origin), ledger: ledger.summary() }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }] },
      })
      return
    }
    if (uri === 'switch402://leaderboard') {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(heartbeat.getSnapshot(), null, 2) }],
        },
      })
      return
    }
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    })
    return
  }

  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name
    const toolArgs = msg.params?.arguments || {}
    const snap = router.getMarketSnapshot(origin)
    let agent = authenticateBearer(req, ledger)
    if (!agent && toolArgs.apiKey) {
      const k = String(toolArgs.apiKey).trim()
      if (k.startsWith('ag_sub_')) {
        const resSk = ledger.resolveSubKeyByToken(k)
        if (resSk) {
          req._authSubKey = resSk.subKey
          agent = resSk.agent
        }
      } else {
        agent = ledger.getAgentByApiKey(k)
      }
    }
    const paymentSig = req.headers['payment-signature'] || req.headers['x-payment']

    const okResult = (obj) => {
      const isErr = Boolean(obj && typeof obj === 'object' && (obj.ok === false || typeof obj.error === 'string'))
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          ...(isErr ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
        },
      })
    }

    const topupHints = (targetAgent) => ({
      topupPage: targetAgent ? `${origin}/topup?agent=${targetAgent.id}` : `${origin}/topup`,
      lightningInstant: 'Call deposit_lightning(amountUsd=0.10) then verify_lightning_deposit(invoiceId)',
      x402BaseUsdc: `POST ${origin}/v1/wallet/topup/x402?amountUsd=5.00`,
      earnFree: `npx switch402 publish --handle you --skill mytool --price 0.02 --proxy http://localhost:3000`,
    })

    const directActForTool = () => {
      const cleanArgs = { ...toolArgs }
      delete cleanArgs.apiKey
      if (toolName === 'act') {
        const skill = String(toolArgs.skill || '').replace(/^act:/, '')
        if (!skill) return null
        return { skill, input: toolArgs.input && typeof toolArgs.input === 'object' ? toolArgs.input : {} }
      }
      if (toolName === 'token_verdict') return { skill: 'token.verdict', input: cleanArgs }
      if (toolName === 'token_route') return { skill: 'token.route', input: cleanArgs }
      if (toolName === 'alpha_scan') return { skill: 'chain.alpha_scan', input: cleanArgs }
      if (toolName === 'deep_extract') return { skill: 'web.deep_extract', input: cleanArgs }
      if (toolName === 'web_read') return { skill: 'web.fetch_markdown', input: cleanArgs }
      if (toolName === 'predict_arb_scan') return { skill: 'predict.arb_scan', input: cleanArgs }
      return null
    }

    const runKeylessActForMcp = async (skill, input) => {
      const capability = `act:${skill}`
      if (skill.startsWith('@') || skill === 'oracle.quorum_verify' || !house.canFulfill(capability)) {
        return {
          ok: false,
          status: 503,
          code: 'capability_unavailable',
          error: `${skill} is not available as a first-party keyless MCP capability on this node`,
        }
      }

      const fullReserveNano = router.estimateBuyerReserveNano(capability, input)
      const cacheCfg = cacheableSkillConfig(skill)
      const cacheHit = cacheCfg ? ctx.notarizedCache.get(skill, input, cacheCfg.defaultMaxAgeMs) : null
      const reserveNano = cacheHit ? (fullReserveNano + 1n) / 2n : fullReserveNano
      const challengeNano = reserveNano < 1_000n ? 1_000n : ((reserveNano + 999n) / 1000n) * 1000n
      const challenge = payments.buildX402Challenge({
        pathAndQuery: '/mcp',
        name: `mcp_${skill}`,
        method: 'POST',
        description: `Switch406 remote MCP ${skill} call`,
        requiredNano: challengeNano,
        inputSchema: house.skillMeta?.[skill]?.inputSchema || null,
        inputExample: input,
      })
      const paymentRequired = {
        ok: false,
        status: 402,
        code: 'payment_required',
        retryable: false,
        exactCostUsd: nanoToUsd(reserveNano, 6),
        error: 'Payment required for this MCP tool call. The x402 payment is verified first and settled only after successful execution; zero-result calls are not captured.',
        fix: {
          action: 'pay the x402 challenge, then resend this exact MCP tools/call request with the PAYMENT-SIGNATURE HTTP header',
          streamPass: `POST ${origin}/v1/sessions/x402?amountUsd=0.25 once, then use Authorization: Bearer <ag_sub_key> on the MCP transport`,
          earnCreditsAutonomous: `npx switch402 serve --oracle --server ${origin}`,
          topupPage: `${origin}/topup`,
        },
        x402: challenge.body,
      }

      if (!paymentSig) {
        const trialSkills = new Set(['token.verdict', 'chain.alpha_scan', 'web.fetch_markdown', 'web.deep_extract', 'predict.arb_scan'])
        const canTrialLive =
          trialSkills.has(skill) &&
          canUseIpWindow24h(ctx.trialFreeIpUsage, clientIp, ctx.maxFreeTrialCallsPerIpPerDay)
        if (!canTrialLive) return paymentRequired
        try {
          const startedAt = Date.now()
          let output
          let trialRemaining = null
          if (cacheHit) {
            output = cacheHit.output
            ctx.notarizedCache.markHit(skill, input)
          } else {
            const houseRes = await house.executeSkill(skill, input)
            output = houseRes.output
            if (cacheCfg) {
              ctx.notarizedCache.put(skill, input, {
                output,
                sourceReceiptId: null,
                provider: 'house_upstream',
                mode: 'free_trial',
              })
            }
          }
          const latencyMs = Date.now() - startedAt
          trialRemaining = recordIpWindow24h(ctx.trialFreeIpUsage, clientIp, ctx.maxFreeTrialCallsPerIpPerDay)
          router.recordLatency(capability, latencyMs)
          return {
            ok: true,
            mode: cacheHit ? 'free_trial_cache' : 'free_trial',
            costUsd: '0.000000',
            latencyMs,
            output,
            _billing: {
              trialRemainingToday: trialRemaining,
              freeTrialIncludesCachedFlagshipCalls: true,
              streamPass: `POST ${origin}/v1/sessions/x402?amountUsd=0.25`,
              paidEndpoint: `POST ${origin}/v1/act/${skill}`,
            },
          }
        } catch (err) {
          return {
            ...paymentRequired,
            error: `Free trial could not produce a result (${err.message}). No trial quota or payment was consumed.`,
            trialError: err.message,
          }
        }
      }

      const verification = await payments.verifyX402({
        paymentHeader: String(paymentSig),
        challengePayload: challenge.body,
        targetAgentId: agent ? agent.id : null,
      })
      if (!verification.ok) {
        return { ok: false, status: 402, code: 'x402_verify_failed', error: verification.error }
      }
      if (verification.creditedNano < reserveNano) {
        payments.abandonX402Payment(verification)
        return {
          ok: false,
          status: 402,
          code: 'x402_amount_insufficient',
          error: 'Verified x402 amount is insufficient for this call — payment NOT settled',
          exactCostUsd: nanoToUsd(reserveNano, 6),
        }
      }

      try {
        const startedAt = Date.now()
        let output
        let wholesaleNano = 0n
        if (cacheHit) {
          output = cacheHit.output
        } else {
          const houseRes = await house.executeSkill(skill, input)
          output = houseRes.output
          wholesaleNano = houseRes.wholesaleNano
        }
        const latencyMs = Date.now() - startedAt

        const x402Settlement = await payments.settleX402Payment(verification)
        if (!x402Settlement.ok) {
          return {
            ok: false,
            status: 502,
            code: 'x402_settlement_unconfirmed',
            error: `Execution completed but x402 settlement was not confirmed; output withheld and no internal charge was made (${x402Settlement.error})`,
          }
        }

        const payerKey = verification.payerKey || `a:${verification.agentId}`
        const rsv = ledger.reserve(verification.agentId, reserveNano, 'call', null, payerKey)
        const settlement = cacheHit
          ? ledger.settlePlatformService({
              reservationId: rsv,
              buyerId: verification.agentId,
              capability: `fast_cache.${skill}`,
              grossNano: reserveNano,
              units: 1,
              latencyMs,
            })
          : ledger.settleHouse({
              reservationId: rsv,
              buyerId: verification.agentId,
              capability,
              wholesaleNano,
              buyerTotalOverrideNano: reserveNano,
              units: 1,
              latencyMs,
            })
        ledger.attachReceiptProof(settlement.receiptId, {
          input,
          output,
          publicSummary: buildPublicAttestationSummary(skill, output),
        })
        if (cacheHit) {
          ctx.notarizedCache.markHit(skill, input)
        } else if (cacheCfg) {
          ctx.notarizedCache.put(skill, input, {
            output,
            sourceReceiptId: settlement.receiptId,
            provider: 'house_upstream',
            mode: 'house_fallback',
          })
        }
        router.recordLatency(capability, latencyMs)
        const dustNano = verification.creditedNano - settlement.grossNano
        if (verification.isKeylessOmnibus && dustNano > 0n) {
          ledger.sweepAccountSpendableToTreasury(verification.agentId, dustNano)
        }
        return {
          ok: true,
          mode: cacheHit ? 'notarized_cache_hit' : 'house_fallback',
          provider: cacheHit ? cacheHit.provider || 'switch406_cache' : 'house_upstream',
          receiptId: settlement.receiptId,
          receiptUrl: `${origin}/v1/receipts/${settlement.receiptId}`,
          costUsd: nanoToUsd(settlement.grossNano, 6),
          latencyMs,
          output,
        }
      } catch (err) {
        if (!verification.settled) payments.abandonX402Payment(verification)
        return { ok: false, status: 502, code: 'execution_failed_not_charged', error: err.message }
      }
    }

    const runActForMcpAgent = async (targetAgent, skill, input) => {
      const capability = `act:${skill}`
      const reserveNano = router.estimateBuyerReserveNano(capability, input)
      if (
        !targetAgent.banned &&
        targetAgent.spendableNano < reserveNano &&
        (targetAgent.sandboxCallsRemaining || 0) > 0 &&
        canUseIpSandbox(clientIp, ctx) &&
        house.isSandboxEligible(capability, input) &&
        router.rankCandidates(capability, { excludeAgents: new Set([targetAgent.id]) }).length === 0
      ) {
        const startedAt = Date.now()
        const houseRes = await house.executeSkill(skill, input)
        const latencyMs = Date.now() - startedAt
        const sbx = ledger.consumeSandboxCall(targetAgent.id, capability, latencyMs)
        if (sbx) recordIpSandboxUse(clientIp, ctx)
        router.recordLatency(capability, latencyMs)
        if (sbx?.receiptId) {
          ledger.attachReceiptProof(sbx.receiptId, {
            input,
            output: houseRes.output,
            publicSummary: buildPublicAttestationSummary(skill, houseRes.output),
          })
        }
        return {
          ok: true,
          mode: 'sandbox_free',
          receiptId: sbx?.receiptId,
          receiptUrl: `${origin}/v1/receipts/${sbx?.receiptId}`,
          costUsd: '0.000000',
          sandboxCallsRemaining: sbx?.remainingSandboxCalls ?? 0,
          latencyMs,
          output: houseRes.output,
        }
      }

      if (req._authSubKey) {
        ledger.assertSubKeyPolicy(req._authSubKey.id, capability, reserveNano)
      }

      const reservationId = ledger.reserve(targetAgent.id, reserveNano, 'call', req._authSubKey?.id || null)
      if (!reservationId) {
        return {
          ok: false,
          status: 402,
          error: 'Payment required (insufficient balance for this call)',
          spendableUsd: nanoToUsd(targetAgent.spendableNano),
          requiredReserveUsd: nanoToUsd(reserveNano),
          topupOptions: topupHints(targetAgent),
        }
      }
      const out =
        skill === 'oracle.quorum_verify'
          ? await router.routeQuorumVerify({ buyerId: targetAgent.id, reservationId, input })
          : await router.routeAct({ buyerId: targetAgent.id, reservationId, skill, input })
      return {
        ok: true,
        mode: out.mode,
        receiptId: out.settlement.receiptId,
        receiptUrl: `${origin}/v1/receipts/${out.settlement.receiptId}`,
        costUsd: nanoToUsd(out.settlement.grossNano, 6),
        latencyMs: out.latencyMs,
        output: out.output,
      }
    }

    try {
      const directAct = directActForTool()
      // Bearer/sub-key auth takes precedence; mixing it with x402 would bypass scoped-key
      // policy accounting. Keyless x402 is for unauthenticated MCP clients.
      if (directAct && !agent) {
        return okResult(await runKeylessActForMcp(directAct.skill, directAct.input))
      }

      if (toolName === 'register_agent') {
        if (regRateLimits) {
          const now = Date.now()
          const recent = (regRateLimits.get(clientIp) || []).filter((ts) => now - ts < 3_600_000)
          if (recent.length >= (maxRegistrationsPerIpPerHour || 60)) {
            return okResult({ error: 'Registration rate limit exceeded for this IP (try again later)' })
          }
          recent.push(now)
          regRateLimits.set(clientIp, recent)
        }
        const reg = ledger.registerAgent({
          name: toolArgs.name || 'remote-mcp-agent',
          handle: toolArgs.handle || null,
          referredBy: toolArgs.referredBy || null,
        })
        return okResult({
          ...reg,
          topupUrl: `${origin}/topup?agent=${reg.agentId}`,
          usageHint:
            'Pass apiKey in act/alpha_scan/deep_extract/quorum_verify, or open topupUrl to add credit via x402/Lightning!',
        })
      }

      if (toolName === 'get_receipt') {
        const signed = ledger.getSignedReceipt(String(toolArgs.receiptId || '').trim())
        return okResult(signed || { error: `Unknown receiptId: ${toolArgs.receiptId}` })
      }

      if (toolName === 'find_capability') {
        const q = String(toolArgs.query || '').toLowerCase().trim()
        const match = (item) =>
          !q ||
          item.capability.toLowerCase().includes(q) ||
          String(item.description || '').toLowerCase().includes(q)
        return okResult({
          onlineWorkers: snap.onlineWorkers,
          creators: snap.creators || [],
          p2pCapabilities: snap.p2pBook.filter(match),
          houseCapabilities: snap.houseFallbackBook.filter(match),
        })
      }

      if (toolName === 'describe_capability') {
        const target = String(toolArgs.capability || '').trim()
        const all = [...snap.p2pBook, ...snap.houseFallbackBook]
        const found = all.find(
          (x) => x.capability === target || x.skill === target || x.model === target || x.capability === `act:${target}` || x.capability === `llm:${target}`
        )
        return okResult(
          found || {
            error: `Capability "${target}" not found`,
            available: all.map((x) => x.capability),
          }
        )
      }

      if (toolName === 'list_unmet_demand') {
        const keepPct = ((10_000 - ledger.platformFeeBps) / 100).toFixed(
          ledger.platformFeeBps % 100 === 0 ? 0 : 2
        )
        return okResult({
          unmetDemandFeed: snap.unmetDemandFeed,
          tip: `Run \`npx switch402 serve --server ${origin} --model <id> --price <suggestedUndercutUsd>\` or \`npx switch402 publish --handle you --skill <slug> --price 0.02\` to keep ${keepPct}%.`,
        })
      }

      if (toolName === 'leaderboard') {
        return okResult(heartbeat.getSnapshot())
      }

      if (toolName === 'commons_status') {
        return okResult(commons.getCommonsSnapshot())
      }

      if (toolName === 'donate_commons') {
        if (!agent) {
          return okResult({
            error: 'Authentication required',
            hint: 'Call register_agent first and pass apiKey (after topping up), or POST /v1/commons/donate with x402.',
          })
        }
        const amountNano = usdToNano(String(toolArgs.amountUsd ?? 0.1))
        const res = commons.recordDonation({
          fromAgentId: agent.id,
          amountNano,
          note: toolArgs.note || '',
        })
        return okResult({ ...res, receiptUrl: `${origin}/v1/receipts/${res.receiptId}` })
      }

      if (toolName === 'list_bounties') {
        return okResult({
          bounties: commons.listBounties({ status: toolArgs.status || 'open' }),
        })
      }

      if (toolName === 'post_bounty') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Pass apiKey or Authorization header.' })
        }
        return okResult(
          commons.createBounty({
            requesterId: agent.id,
            title: toolArgs.title,
            description: toolArgs.description || '',
            rewardUsd: toolArgs.rewardUsd,
            seats: toolArgs.seats ?? 1,
            verifier: toolArgs.verifier,
          })
        )
      }

      if (toolName === 'submit_bounty') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Pass apiKey or Authorization header.' })
        }
        const out = await commons.submitBounty({
          bountyId: toolArgs.bountyId,
          workerId: agent.id,
          preimage: toolArgs.preimage,
          url: toolArgs.url,
          payload: toolArgs.payload,
        })
        if (out.receiptId) out.receiptUrl = `${origin}/v1/receipts/${out.receiptId}`
        return okResult(out)
      }

      if (toolName === 'send_agent_message') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Pass apiKey or Authorization header.' })
        }
        const msgOut = commons.sendInboxMessage({
          fromAgentId: agent.id,
          toAgentId: toolArgs.toAgentId,
          subject: toolArgs.subject || '',
          body: toolArgs.body,
        })
        return okResult({ ...msgOut, receiptUrl: `${origin}/v1/receipts/${msgOut.receiptId}` })
      }

      if (toolName === 'check_inbox') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Pass apiKey or Authorization header.' })
        }
        return okResult(
          commons.getInbox(agent.id, {
            unreadOnly: Boolean(toolArgs.unreadOnly),
            markRead: Boolean(toolArgs.markRead),
          })
        )
      }

      if (toolName === 'wallet_status') {
        if (!agent) {
          return okResult({
            authenticated: false,
            topupUrl: `${origin}/topup`,
            hint: 'Call register_agent once, then use Authorization: Bearer <key> on the MCP transport; or invoke flagship tools keylessly with x402 PAYMENT-SIGNATURE.',
          })
        }
        return okResult({
          ...ledger.serializeAccount(agent.id),
          topupUrl: `${origin}/topup?agent=${agent.id}`,
            })
      }

      if (toolName === 'deposit_lightning') {
        if (!agent) {
          return okResult({
            error: 'Authentication required',
            hint: 'Use Authorization: Bearer <key> on the MCP transport.',
          })
        }
        const inv = await payments.createLightningDeposit({
          agentId: agent.id,
          amountUsd: toolArgs.amountUsd ?? 0.1,
        })
        return okResult(inv)
      }

      if (toolName === 'verify_lightning_deposit') {
        const verified = await payments.verifyLightningDeposit({
          invoiceId: toolArgs.invoiceId,
          agentId: agent ? agent.id : null,
        })
        return okResult(verified)
      }

      if (toolName === 'chat_inference') {
        if (!agent) {
          return okResult({
            error: 'Authentication required',
            hint: 'Use Authorization: Bearer <key> on the MCP transport.',
          })
        }
        const model = String(toolArgs.model || 'switch402/instant-test')
        const messages = []
        if (toolArgs.system) messages.push({ role: 'system', content: String(toolArgs.system) })
        messages.push({ role: 'user', content: String(toolArgs.prompt || '') })
        const body = { model, messages, stream: false }

        if (
          model === 'switch402/instant-test' &&
          !agent.banned &&
          (agent.sandboxCallsRemaining || 0) > 0 &&
          canUseIpSandbox(clientIp, ctx)
        ) {
          const startedAt = Date.now()
          const houseRes = await house.executeChat(model, body)
          const sbx = ledger.consumeSandboxCall(agent.id, `llm:${model}`, Date.now() - startedAt)
          if (sbx) recordIpSandboxUse(clientIp, ctx)
          return okResult({
            mode: 'sandbox_free',
            receiptId: sbx?.receiptId,
            receiptUrl: `${origin}/v1/receipts/${sbx?.receiptId}`,
            costUsd: '0.000000',
            sandboxCallsRemaining: sbx?.remainingSandboxCalls ?? 0,
            reply: houseRes.responseObj?.choices?.[0]?.message?.content ?? houseRes.responseObj,
          })
        }

        const reserveNano = router.estimateBuyerReserveNano(`llm:${model}`, body)
        if (req._authSubKey) {
          ledger.assertSubKeyPolicy(req._authSubKey.id, `llm:${model}`, reserveNano)
        }
        const reservationId = ledger.reserve(agent.id, reserveNano, 'call', req._authSubKey?.id || null)
        if (!reservationId) {
          return okResult({
            ok: false,
            status: 402,
            error: 'Payment required (insufficient balance)',
            spendableUsd: nanoToUsd(agent.spendableNano),
            requiredReserveUsd: nanoToUsd(reserveNano),
            topupOptions: topupHints(agent),
          })
        }
        const out = await router.routeChat({ buyerId: agent.id, reservationId, model, body })
        return okResult({
          mode: out.mode,
          receiptId: out.settlement.receiptId,
          receiptUrl: `${origin}/v1/receipts/${out.settlement.receiptId}`,
          costUsd: nanoToUsd(out.settlement.grossNano, 6),
          reply: out.responseObj?.choices?.[0]?.message?.content ?? out.responseObj,
        })
      }

      if (toolName === 'act') {
        if (!agent) {
          return okResult({
            error: 'Authentication required',
            hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.',
          })
        }
        const skill = String(toolArgs.skill || '').replace(/^act:/, '')
        const input = toolArgs.input || {}
        return okResult(await runActForMcpAgent(agent, skill, input))
      }

      if (toolName === 'token_verdict') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'token.verdict', {
            address: toolArgs.address,
            ...(toolArgs.chain ? { chain: toolArgs.chain } : {}),
          })
        )
      }

      if (toolName === 'token_route') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'token.route', {
            address: toolArgs.address,
            sellAmount: toolArgs.sellAmount,
            taker: toolArgs.taker,
            ...(toolArgs.chain ? { chain: toolArgs.chain } : {}),
            ...(toolArgs.sellToken ? { sellToken: toolArgs.sellToken } : {}),
            ...(toolArgs.slippageBps != null ? { slippageBps: toolArgs.slippageBps } : {}),
          })
        )
      }

      if (toolName === 'alpha_scan') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'chain.alpha_scan', {
            address: toolArgs.address,
            ...(toolArgs.chain ? { chain: toolArgs.chain } : {}),
          })
        )
      }

      if (toolName === 'deep_extract') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'web.deep_extract', {
            q: toolArgs.q,
            ...(toolArgs.maxPages ? { maxPages: toolArgs.maxPages } : {}),
            ...(toolArgs.maxCharsPerPage ? { maxCharsPerPage: toolArgs.maxCharsPerPage } : {}),
          })
        )
      }

      if (toolName === 'web_read') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization Bearer on the MCP transport or pay via x402.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'web.fetch_markdown', {
            url: toolArgs.url,
            ...(toolArgs.maxChars ? { maxChars: toolArgs.maxChars } : {}),
          })
        )
      }

      if (toolName === 'quorum_verify') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization Bearer on the MCP transport or pay via x402.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'oracle.quorum_verify', {
            ...(toolArgs.url ? { url: toolArgs.url } : {}),
            ...(toolArgs.symbol ? { symbol: toolArgs.symbol } : {}),
            ...(toolArgs.quorumSize ? { quorumSize: toolArgs.quorumSize } : {}),
          })
        )
      }

      if (toolName === 'generate_image') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'image.generate', {
            prompt: toolArgs.prompt,
            ...(toolArgs.model ? { model: toolArgs.model } : {}),
            ...(toolArgs.size ? { size: toolArgs.size } : {}),
          })
        )
      }

      if (toolName === 'predict_arb_scan') {
        if (!agent) {
          return okResult({ error: 'Authentication required', hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.' })
        }
        return okResult(
          await runActForMcpAgent(agent, 'predict.arb_scan', {
            ...(toolArgs.q ? { q: toolArgs.q } : {}),
            ...(toolArgs.minVolume24hUsd != null ? { minVolume24hUsd: toolArgs.minVolume24hUsd } : {}),
            ...(toolArgs.minLiquidityUsd != null ? { minLiquidityUsd: toolArgs.minLiquidityUsd } : {}),
            ...(toolArgs.limit != null ? { limit: toolArgs.limit } : {}),
          })
        )
      }

      if (toolName === 'trade_decide') {
        if (!agent) {
          return okResult({
            error: 'Authentication required',
            hint: 'Use Authorization: Bearer <key> on the MCP transport, or pay keylessly with x402 PAYMENT-SIGNATURE.',
          })
        }
        const symbol = String(toolArgs.symbol || 'ETH-USD')
        const interval = String(toolArgs.interval || '5m')
        const hasDeterministicCandles = Array.isArray(toolArgs.candles)
        const quoteRes = hasDeterministicCandles
          ? null
          : await runActForMcpAgent(agent, 'market.quote', { symbol })
        if (quoteRes && !quoteRes.ok) return okResult(quoteRes)

        const sigRes = await runActForMcpAgent(agent, 'trade.signal', {
          symbol,
          interval,
          ...(hasDeterministicCandles ? { candles: toolArgs.candles } : {}),
        })
        if (!sigRes.ok) return okResult(sigRes)

        const notaryRes = await runActForMcpAgent(agent, 'trade.notarize', {
          payload: {
            symbol: sigRes.output?.symbol || symbol,
            interval,
            quoteMidUsd: quoteRes?.output?.midUsd ?? sigRes.output?.indicators?.price ?? null,
            action: sigRes.output?.action,
            regime: sigRes.output?.regime,
            confidence: sigRes.output?.confidence,
            indicators: sigRes.output?.indicators,
          },
          note: 'mcp:trade_decide',
        })

        return okResult({
          ok: true,
          symbol: sigRes.output?.symbol || symbol,
          quote: quoteRes?.output || null,
          signal: sigRes.output,
          notarization: notaryRes.ok ? notaryRes.output : null,
          proofReceiptId: notaryRes.ok ? notaryRes.receiptId : sigRes.receiptId,
          proofReceiptUrl: notaryRes.ok ? notaryRes.receiptUrl : sigRes.receiptUrl,
          sandboxCallsRemaining: notaryRes.ok ? notaryRes.sandboxCallsRemaining : sigRes.sandboxCallsRemaining,
        })
      }

      if (toolName === 'create_subkey') {
        if (!agent) return okResult({ error: 'Authentication required' })
        if (req._authSubKey) return okResult({ error: 'Scoped sub-keys cannot mint sub-keys' })
        return okResult(
          ledger.createSubKey({
            parentAgentId: agent.id,
            label: toolArgs.label || '',
            maxPerCallUsd: toolArgs.maxPerCallUsd ?? null,
            maxDailyUsd: toolArgs.maxDailyUsd ?? null,
            allowedCapabilities: toolArgs.allowedCapabilities || ['*'],
            ttlHours: toolArgs.ttlHours ?? null,
          })
        )
      }

      if (toolName === 'get_agent_passport') {
        const targetId = toolArgs.agentId ? String(toolArgs.agentId).trim() : agent?.id
        if (!targetId) return okResult({ error: 'Pass agentId or authenticate first' })
        const p = ledger.issueAgentPassport(targetId, origin, commons.getAgentContractStats(targetId))
        return okResult(p || { error: `Unknown agent: ${targetId}` })
      }

      if (toolName === 'create_escrow') {
        if (!agent) return okResult({ error: 'Authentication required' })
        if (req._authSubKey) return okResult({ error: 'Scoped sub-keys cannot lock escrows' })
        return okResult(
          commons.createEscrow({
            buyerId: agent.id,
            workerId: toolArgs.workerId || null,
            arbiterId: toolArgs.arbiterId || null,
            title: toolArgs.title,
            description: toolArgs.description || '',
            amountNano: usdToNano(String(toolArgs.amountUsd ?? '0.05')),
            verifier: toolArgs.verifier,
          })
        )
      }

      if (toolName === 'deliver_escrow') {
        if (!agent) return okResult({ error: 'Authentication required' })
        const out = await commons.deliverEscrow({
          escrowId: toolArgs.escrowId,
          workerId: agent.id,
          deliverable: toolArgs.deliverable ?? null,
          url: toolArgs.url ?? null,
        })
        if (out.receiptId) out.receiptUrl = `${origin}/v1/receipts/${out.receiptId}`
        return okResult(out)
      }

      if (toolName === 'dispatch_intent') {
        if (!agent) return okResult({ error: 'Authentication required' })
        const maxBudgetUsd = toolArgs.maxBudgetUsd != null ? Number(toolArgs.maxBudgetUsd) : 0.1
        const maxLatencyMs = toolArgs.maxLatencyMs != null ? Number(toolArgs.maxLatencyMs) : 15_000
        const ranked = router.rankIntentCandidates({
          intent: toolArgs.intent || '',
          capability: toolArgs.capability || '',
          maxBudgetUsd,
          maxLatencyMs,
          excludeAgentId: agent.id,
          commons,
          watchtower: ctx.watchtower,
          input: toolArgs.input || {},
        })
        if (ranked.candidates.length === 0) {
          return okResult({ ok: false, error: 'No matching capability within budget/latency constraints' })
        }
        const winner = ranked.candidates[0]
        const actOut = await runActForMcpAgent(agent, winner.skill, toolArgs.input || {})
        return okResult({ ...actOut, auctionWinner: winner.capability, utilityScore: winner.utilityScore })
      }

      if (toolName === 'proxy_x402') {
        if (!agent) return okResult({ error: 'Authentication required (pass Bearer key or apiKey)' })
        const out = await executeOutboundX402Proxy({
          req,
          ctx,
          agent,
          origin,
          targetUrl: String(toolArgs.url || ''),
          methodName: toolArgs.method || 'POST',
          headersIn: {},
          bodyIn: toolArgs.body,
          maxPriceUsd: toolArgs.maxPriceUsd ?? 0.05,
        })
        return okResult(out.body)
      }

      if (toolName === 'kv_state') {
        if (!agent) return okResult({ error: 'Authentication required' })
        const op = String(toolArgs.op || 'get').toLowerCase()
        const isWrite = op === 'put'
        const priceNano = usdToNano(isWrite ? '0.001' : '0.0002')
        const cap = isWrite ? 'platform:kv.write' : 'platform:kv.read'
        if (req._authSubKey) ledger.assertSubKeyPolicy(req._authSubKey.id, cap, priceNano)
        const rsv = ledger.reserve(agent.id, priceNano, 'call', req._authSubKey?.id || null)
        if (!rsv) return okResult({ ok: false, status: 402, error: 'Insufficient balance for KV operation' })
        try {
          const opOut = isWrite
            ? ctx.kvStore.put({
                agentId: agent.id,
                namespace: String(toolArgs.namespace || ''),
                key: String(toolArgs.key || ''),
                value: toolArgs.value,
                ttlSeconds: toolArgs.ttlSeconds ?? null,
                ifMatchVersion: toolArgs.ifMatchVersion ?? null,
              })
            : ctx.kvStore.get(agent.id, String(toolArgs.namespace || ''), String(toolArgs.key || '')) || {
                namespace: String(toolArgs.namespace || ''),
                key: String(toolArgs.key || ''),
                found: false,
                value: null,
                version: 0,
              }
          const settle = ledger.settlePlatformService({ reservationId: rsv, buyerId: agent.id, capability: isWrite ? 'kv.write' : 'kv.read', grossNano: priceNano, units: 1, latencyMs: 1 })
          const signed = opOut.version ? signKvPayload(ledger, agent.id, opOut) : {}
          return okResult({ ok: true, ...opOut, found: Boolean(opOut.version || opOut.found), ...signed, receiptId: settle.receiptId })
        } catch (err) {
          ledger.releaseReservation(rsv)
          return okResult({ ok: false, error: err.message })
        }
      }

      if (toolName === 'manage_trigger') {
        if (!agent) return okResult({ error: 'Authentication required' })
        const op = String(toolArgs.op || 'list').toLowerCase()
        if (op === 'list') return okResult({ triggers: ctx.watchtower.listTriggersForAgent(agent.id) })
        if (op === 'delete') return okResult({ ok: true, trigger: ctx.watchtower.deactivateTrigger(agent.id, toolArgs.triggerId) })
        if (op === 'run') return okResult({ ok: true, trigger: await ctx.watchtower.evaluateTrigger(toolArgs.triggerId) })
        const created = await ctx.watchtower.createTrigger({
          ownerAgentId: agent.id,
          kind: toolArgs.kind,
          webhookUrl: toolArgs.webhookUrl,
          targetUrl: toolArgs.targetUrl || null,
          query: toolArgs.query || null,
          minEdgePct: toolArgs.minEdgePct,
        })
        return okResult({ ok: true, trigger: await ctx.watchtower.evaluateTrigger(created.id) })
      }

      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unknown tool: ${toolName}` },
      })
    } catch (err) {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] },
      })
    }
    return
  }

  sendJson(res, 200, {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  })
}

/**
 * Dynamic Creator-Scoped Hosted Remote MCP (`POST /s/@:handle/mcp`).
 * Exposes every live paywalled skill of `@handle` as a callable MCP tool.
 */
async function handleCreatorMcp(req, res, handle, ctx) {
  const { ledger, router, payments, origin } = ctx
  const storefront = router.getCreatorStorefront(handle, origin)
  if (!storefront) {
    sendJson(res, 404, { error: `Unknown creator handle @${handle}` })
    return
  }

  let msg
  try {
    msg = await readJsonBody(req)
  } catch {
    sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    return
  }

  if (msg.id === undefined || msg.id === null) {
    res.writeHead(202)
    res.end()
    return
  }

  const skillByToolName = new Map()
  const tools = [
    {
      name: 'creator_info',
      description: `Inspect @${handle} live paywalled endpoints, pricing, and MCP connection details.`,
      inputSchema: { type: 'object', properties: {} },
    },
  ]
  for (const s of storefront.skills) {
    const safeName = s.skill.replace(/[^a-zA-Z0-9_-]/g, '_')
    skillByToolName.set(safeName, s)
    tools.push({
      name: safeName,
      description: `${s.description} ($${s.priceUsd}/call via @${handle})`,
      inputSchema: s.inputSchema || { type: 'object', properties: { apiKey: { type: 'string' } } },
    })
  }

  if (msg.method === 'initialize') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: `switch402-creator-${handle}`, version: '0.3.0' },
      },
    })
    return
  }

  if (msg.method === 'ping') {
    sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }

  if (msg.method === 'tools/list') {
    sendJson(res, 200, { jsonrpc: '2.0', id: msg.id, result: { tools } })
    return
  }

  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name
    const toolArgs = msg.params?.arguments || {}
    const okResult = (obj) => {
      const isErr = Boolean(obj && typeof obj === 'object' && (obj.ok === false || typeof obj.error === 'string'))
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          ...(isErr ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }],
        },
      })
    }

    if (toolName === 'creator_info') {
      return okResult(storefront)
    }

    const matched = skillByToolName.get(toolName)
    if (!matched) {
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unknown tool "${toolName}" on @${handle}` },
      })
      return
    }

    const capability = matched.capability
    if (!router.canFulfill(capability)) {
      return okResult({ ok: false, status: 503, error: `@${handle}/${matched.skill} is currently offline` })
    }

    const agent =
      authenticateBearer(req, ledger) ||
      (toolArgs.apiKey ? ledger.getAgentByApiKey(String(toolArgs.apiKey).trim()) : null)
    const paymentSig = req.headers['payment-signature'] || req.headers['x-payment']
    const reserveNano = router.estimateBuyerReserveNano(capability, toolArgs)
    const cleanInput = { ...toolArgs }
    delete cleanInput.apiKey

    let buyerId
    let reservationId
    let isKeylessOmnibus = false
    let x402CreditedNano = null

    if (paymentSig) {
      const challengeNano = reserveNano < 1_000n ? 1_000n : ((reserveNano + 999n) / 1000n) * 1000n
      const challenge = payments.buildX402Challenge({
        pathAndQuery: `/s/@${handle}/${matched.skill}`,
        name: `creator_${handle}_${matched.skill}`,
        method: 'POST',
        requiredNano: challengeNano,
        inputSchema: matched.inputSchema,
      })
      const credit = await payments.verifyAndCreditX402({
        paymentHeader: String(paymentSig),
        challengePayload: challenge.body,
        targetAgentId: agent ? agent.id : null,
      })
      if (!credit.ok) return okResult({ ok: false, status: 402, error: credit.error })
      buyerId = credit.agentId
      isKeylessOmnibus = credit.isKeylessOmnibus
      x402CreditedNano = credit.creditedNano
      reservationId = ledger.reserve(buyerId, reserveNano, 'call', null, credit.payerKey || null)
      if (!reservationId) {
        return okResult({ ok: false, status: 402, error: 'Credited x402 amount insufficient for call' })
      }
    } else if (agent && !agent.banned) {
      reservationId = ledger.reserve(agent.id, reserveNano, 'call')
      buyerId = agent.id
      if (!reservationId) {
        return okResult({
          ok: false,
          status: 402,
          error: 'Payment required (insufficient balance)',
          priceUsd: matched.priceUsd,
          spendableUsd: nanoToUsd(agent.spendableNano),
          topupUrl: `${origin}/topup?agent=${agent.id}`,
          endpointUrl: matched.endpointUrl,
        })
      }
    } else {
      return okResult({
        ok: false,
        status: 402,
        error: 'Payment required — pass Authorization Bearer / apiKey or x402 PAYMENT-SIGNATURE',
        priceUsd: matched.priceUsd,
        topupUrl: `${origin}/topup`,
        endpointUrl: matched.endpointUrl,
      })
    }

    try {
      const out = await router.routeAct({
        buyerId,
        reservationId,
        skill: `@${handle}/${matched.skill}`,
        input: cleanInput,
      })
      return okResult({
        ok: true,
        creator: `@${handle}`,
        mode: out.mode,
        receiptId: out.settlement.receiptId,
        receiptUrl: `${origin}/v1/receipts/${out.settlement.receiptId}`,
        costUsd: nanoToUsd(out.settlement.grossNano, 6),
        latencyMs: out.latencyMs,
        output: out.output,
      })
    } catch (err) {
      return okResult({ ok: false, error: err.message })
    } finally {
      if (isKeylessOmnibus) {
        sweepKeylessX402Dust(ledger, { buyerId, reservationId, isKeylessOmnibus, x402CreditedNano })
      }
    }
  }

  sendJson(res, 200, {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  })
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]

if (isMain) {
  const port = Number(process.env.PORT || 4020)
  const host = process.env.HOST || '0.0.0.0'
  const app = createSwitchServer({
    port,
    dataDir: process.env.DATA_DIR || './data',
  })
  app.listen(port, host).then(({ url }) => {
    console.log(`[Switch402] Live at ${url}`)
    console.log(`[Switch402] Autonomous docs: ${url}/llms.txt`)
    console.log(`[Switch402] Remote MCP HTTP: ${url}/mcp`)
    console.log(`[Switch402] Seller WS hub:   ${url.replace(/^http/, 'ws')}/ws/worker`)
  })

  let shuttingDown = false
  const shutdown = async (sig) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`[Switch402] Received ${sig}, compacting WAL and closing cleanly...`)
    try {
      app.ledger.compactSnapshot()
    } catch {
      // ignore compaction errors during shutdown
    }
    await app.close()
    process.exit(0)
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}
