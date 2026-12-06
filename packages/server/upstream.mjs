import { createHash, randomUUID } from 'node:crypto'
import dns from 'node:dns'
import net from 'node:net'
import { usdToNano } from '../protocol/index.mjs'

const MAX_VERIFY_BODY_BYTES = 2 * 1024 * 1024 // 2 MB hard cap

/**
 * Validate that a target URL resolves strictly to public unicast IP space (blocks SSRF against
 * loopback, RFC1918 LAN, CGNAT, link-local, cloud metadata 169.254.169.254, and ::ffff: mapped IPs).
 */
export async function assertSafePublicUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl))
  } catch {
    throw new Error('Invalid URL format')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted')
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are prohibited')
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error(`Blocked internal/reserved hostname: ${host}`)
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`Blocked private or reserved IP address: ${host}`)
    }
    return parsed
  }

  const records = await dns.promises.lookup(host, { all: true, verbatim: true })
  if (!records || records.length === 0) {
    throw new Error(`DNS resolution returned no records for ${host}`)
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Hostname ${host} resolves to blocked private/reserved IP (${rec.address})`)
    }
  }
  return parsed
}

export function isPrivateOrReservedIp(ipStr) {
  const ip = String(ipStr).trim().toLowerCase()

  // Unwrap IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1` or hex `::ffff:7f00:1`)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7)
    if (net.isIPv4(tail)) return isPrivateOrReservedIp(tail)
    const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16)
      const lo = parseInt(hexMatch[2], 16)
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
      return isPrivateOrReservedIp(v4)
    }
    return true
  }

  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number)
    if (a === 0) return true // 0.0.0.0/8
    if (a === 10) return true // 10.0.0.0/8 RFC1918
    if (a === 127) return true // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local & cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 168) return true // 192.168.0.0/16 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
    if (a >= 224) return true // multicast & reserved
    return false
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true // fc00::/7 ULA
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) {
      return true // fe80::/10 link-local
    }
    if (ip.startsWith('ff')) return true // multicast
    if (ip.startsWith('2001:db8:')) return true // documentation
    return false
  }

  return true
}

const DEFAULT_IMAGE_MODEL = 'google/gemini-3.1-flash-lite-image'

const ALPHA_SCAN_CHAINS = {
  base: { name: 'base', chainId: 8453, dexChainId: 'base', goplusId: '8453', rpcUrl: 'https://mainnet.base.org' },
  ethereum: { name: 'ethereum', chainId: 1, dexChainId: 'ethereum', goplusId: '1', rpcUrl: 'https://eth.llamarpc.com' },
  eth: { name: 'ethereum', chainId: 1, dexChainId: 'ethereum', goplusId: '1', rpcUrl: 'https://eth.llamarpc.com' },
  arbitrum: { name: 'arbitrum', chainId: 42161, dexChainId: 'arbitrum', goplusId: '42161', rpcUrl: 'https://arb1.arbitrum.io/rpc' },
  arb: { name: 'arbitrum', chainId: 42161, dexChainId: 'arbitrum', goplusId: '42161', rpcUrl: 'https://arb1.arbitrum.io/rpc' },
  bsc: { name: 'bsc', chainId: 56, dexChainId: 'bsc', goplusId: '56', rpcUrl: 'https://bsc-dataseed.binance.org' },
  solana: { name: 'solana', chainId: 'solana', dexChainId: 'solana', goplusId: 'solana', rpcUrl: null },
  sol: { name: 'solana', chainId: 'solana', dexChainId: 'solana', goplusId: 'solana', rpcUrl: null },
}

/**
 * Day-1 House Fallback Upstream Engine.
 */

function computeVerdictFields(report, rawAddress) {
  const liquidityUsd = Number(report?.market?.liquidityUsd ?? 0) || 0
  const priceUsd = Number(report?.market?.priceUsd ?? 0) || 0
  const hasMarket = liquidityUsd > 0 || priceUsd > 0
  const hasSecurity = Boolean(report?.security)
  const isContract = report?.token?.isContract !== false
  const noData = !hasMarket && !hasSecurity && !isContract
  const safety = typeof report?.safetyScore === 'number' ? report.safetyScore : null
  let grade = 'F'
  if (!hasMarket) {
    grade = 'F'
  } else if (safety !== null) {
    if (safety >= 80) grade = 'A'
    else if (safety >= 65) grade = 'B'
    else if (safety >= 50) grade = 'C'
    else if (safety >= 35) grade = 'D'
  } else if (hasMarket) {
    grade = 'C'
  }
  const flags = []
  const sec = report?.security || {}
  if (sec.isHoneypot === true || sec.honeypot === true) flags.push('honeypot')
  if (report?.riskLevel) flags.push(`risk:${report.riskLevel}`)
  if (!hasMarket) flags.push('no_dex_liquidity')
  if (typeof report?.momentumScore === 'number' && report.momentumScore >= 70) flags.push('high_momentum')
  const oneLiner = !hasMarket
    ? 'No active DEX liquidity detected — treat as untradable.'
    : grade === 'A'
      ? `Tradable with strong safety profile (score ${safety}). Verify liquidity depth before size.`
      : grade === 'B'
        ? `Acceptable safety profile (score ${safety}). Standard pre-trade caution applies.`
        : grade === 'C'
          ? `Mixed signals (score ${safety ?? 'n/a'}). Size down or skip if risk-averse.`
          : `Poor safety profile (score ${safety ?? 'n/a'}). High probability of loss — avoid.`
  const action =
    flags.includes('honeypot') || !hasMarket || grade === 'D' || grade === 'F'
      ? 'AVOID'
      : grade === 'C'
        ? 'CAUTION'
        : 'BUY_OK'
  return {
    noData,
    grade,
    action,
    flags,
    verdictOut: {
      token: {
        address: report?.address || rawAddress,
        chain: report?.chain || null,
        symbol: report?.token?.symbol || report?.market?.baseTokenSymbol || null,
        name: report?.token?.name || report?.market?.baseTokenName || null,
      },
      grade,
      action,
      oneLiner,
      safetyScore: report?.safetyScore ?? null,
      momentumScore: report?.momentumScore ?? null,
      riskLevel: report?.riskLevel || null,
      alphaVerdict: report?.alphaVerdict || null,
      liquidityUsd: report?.market?.liquidityUsd ?? null,
      priceUsd: report?.market?.priceUsd ?? null,
      flags,
      dataComplete: hasMarket && hasSecurity,
      disclaimer: 'Informational measurement, not trading advice. Verify independently before size.',
    },
  }
}

export class HouseUpstream {
  /**
   * @param {object} [opts]
   * @param {string} [opts.upstreamUrl]
   * @param {string} [opts.upstreamKey]
   * @param {number} [opts.houseMarginBps=2500]
   * @param {Record<string, string | { in: string, out: string }>} [opts.modelPricePerMillionUsd]
   */
  constructor(opts = {}) {
    this.upstreamUrl = (opts.upstreamUrl || '').replace(/\/+$/, '')
    this.upstreamKey = opts.upstreamKey || ''
    this.houseMarginBps = opts.houseMarginBps ?? 2500
    this.zeroXApiKey = opts.zeroXApiKey || ''
    this.zeroXApiUrl = (opts.zeroXApiUrl || 'https://api.0x.org').replace(/\/+$/, '')
    this.swapFeeRecipient = opts.swapFeeRecipient || ''
    this.routeFeeBps = Number.isFinite(Number(opts.routeFeeBps)) ? Number(opts.routeFeeBps) : 25
    this.searchFn = typeof opts.searchFn === 'function' ? opts.searchFn : runResilientWebSearch
    this.readerFn = typeof opts.readerFn === 'function' ? opts.readerFn : fetchReadableMarkdownPage

    /** @type {Record<string, { in: string, out: string }>} verified live OpenRouter slugs + split rates */
    this.modelWholesalePer1M = {
      'switch402/instant-test': { in: '0.10', out: '0.10' },
      'qwen/qwen3-32b': { in: '0.10', out: '0.32' },
      'google/gemini-2.5-flash-lite': { in: '0.12', out: '0.45' },
      'anthropic/claude-haiku-5.5': { in: '0.12', out: '0.55' },
      'deepseek/deepseek-v4.1-flash': { in: '0.08', out: '0.52' },
      'openai/gpt-4o-mini': { in: '0.18', out: '0.65' },
      'deepseek/deepseek-chat': { in: '0.30', out: '1.10' },
      'meta-llama/llama-3.3-70b-instruct': { in: '0.65', out: '0.85' },
      'qwen/qwen3-coder': { in: '0.35', out: '1.10' },
      'deepseek/deepseek-r1-0528': { in: '0.55', out: '2.30' },
      'google/gemini-3-flash-preview': { in: '0.55', out: '3.20' },
      'openai/gpt-4o': { in: '2.60', out: '10.50' },
      'anthropic/claude-sonnet-5.5': { in: '2.10', out: '10.50' },
      'anthropic/claude-sonnet-4.6': { in: '3.10', out: '15.50' },
    }
    if (opts.modelPricePerMillionUsd) {
      for (const [modelId, rawVal] of Object.entries(opts.modelPricePerMillionUsd)) {
        if (rawVal && typeof rawVal === 'object') {
          this.modelWholesalePer1M[modelId] = {
            in: String(rawVal.in ?? rawVal.prompt ?? '0.50'),
            out: String(rawVal.out ?? rawVal.completion ?? '0.50'),
          }
        } else if (rawVal !== undefined) {
          const s = String(rawVal)
          this.modelWholesalePer1M[modelId] = { in: s, out: s }
        }
      }
    }

    // Wholesale rates calibrated so buyer price (at default +25% margin) lands on crisp USDC amounts
    this.skillWholesaleUsd = {
      'util.sha256': '0.0008',
      'util.json_validate': '0.0008',
      'util.markdown_clean': '0.0008',
      'trade.notarize': '0.0008',
      'market.quote': '0.0016',
      'trade.signal': '0.0040',
      'web.verify_url': '0.0040',
      'web.fetch_markdown': '0.0064',
      'web.search': '0.0064',
      'chain.token_report': '0.0120',
      'web.deep_extract': '0.0120',
      'image.generate': '0.0480',
      'chain.alpha_scan': '0.0200',
      'token.verdict': '0.0080',
      'token.route': '0.0040',
      'oracle.quorum_verify': '0.0200',
      'predict.arb_scan': '0.0160',
      '@switch406/whale-token-audit': '0.0240',
      '@switch406/polymarket-brief': '0.0240',
      '@switch406/verified-scrape': '0.0200',
    }

    this.skillMeta = {
      'util.sha256': {
        description: 'Compute SHA-256 hex digest and UTF-8 byte length of a string',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string', description: 'Input text to hash' } },
          required: ['text'],
        },
        example: { text: 'hello world' },
      },
      'util.json_validate': {
        description: 'Validate JSON syntax and report parsed root type or parse error',
        inputSchema: {
          type: 'object',
          properties: { json: { type: 'string', description: 'JSON string or value to validate' } },
          required: ['json'],
        },
        example: { json: '{"ok":true}' },
      },
      'util.markdown_clean': {
        description: 'Strip HTML tags, scripts, and styles into clean plaintext/markdown',
        inputSchema: {
          type: 'object',
          properties: { html: { type: 'string', description: 'Raw HTML content' } },
          required: ['html'],
        },
        example: { html: '<h1>Hello</h1><p>World</p>' },
      },
      'web.verify_url': {
        description: 'SSRF-safe HTTP notary: fetch public URL and return status, byte length, SHA-256, UTC timestamp, and signed receipt URL',
        inputSchema: {
          type: 'object',
          properties: { url: { type: 'string', description: 'Public http(s) URL to notarize' } },
          required: ['url'],
        },
        example: { url: 'https://example.com' },
      },
      'web.fetch_markdown': {
        description: 'SSRF-safe web reader: fetch any public URL and return clean readable Markdown + page title',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public http(s) URL to fetch and convert to Markdown' },
            maxChars: { type: 'number', description: 'Optional max output character length (default 16000, max 64000)' },
          },
          required: ['url'],
        },
        example: { url: 'https://example.com', maxChars: 8000 },
      },
      'web.search': {
        description: 'Keyless web search: top organic results with titles, URLs, and snippets (no API key, no account, no rate-limit subscription needed)',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Search query' },
            maxResults: { type: 'number', description: 'Optional max results (default 8, max 20)' },
          },
          required: ['q'],
        },
        example: { q: 'x402 payment protocol', maxResults: 5 },
      },
      'web.deep_extract': {
        description: 'One-call research bundle: runs keyless search + concurrently extracts clean readable Markdown from up to 3 top distinct websites',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Research query' },
            maxPages: { type: 'number', description: 'Distinct top URLs to extract (1-3, default 3)' },
            maxCharsPerPage: { type: 'number', description: 'Max Markdown chars per page (default 4000, max 12000)' },
          },
          required: ['q'],
        },
        example: { q: 'x402 autonomous payments Base', maxPages: 3 },
      },
      'chain.token_report': {
        description: 'Base token pre-trade safety & liquidity report: contract bytecode + holder concentration + honeypot/tax/owner flags + DEX liquidity/FDV/pair-age in one call',
        inputSchema: {
          type: 'object',
          properties: {
            address: { type: 'string', description: '0x contract address of the token on Base (chainId 8453)' },
          },
          required: ['address'],
        },
        example: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913' },
      },
      'token.verdict': {
        description: 'Pre-trade token verdict for trading agents: compact decision JSON (grade A-F, action BUY_OK|CAUTION|AVOID, one-line verdict, safety/momentum scores, honeypot/tax flags, liquidity) for any Base, Solana, Ethereum, Arbitrum or BSC token. $0.00 charged if no on-chain data exists. Pass verbose:true for full raw DEX/security dump.',
        inputSchema: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token contract address (0x... EVM or Base58 Solana mint)' },
            chain: { type: 'string', description: 'Chain: base (default for 0x), solana (auto for Base58), ethereum, arbitrum, bsc' },
            verbose: { type: 'boolean', description: 'Optional: include full raw DEX/GoPlus detail object (default false for compact token-efficient output)' },
          },
          required: ['address'],
        },
        example: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' },
      },
      'token.route': {
        description: 'Pre-trade checked swap route for trading agents: runs the token verdict first, REFUSES to route tokens graded D/F or flagged as honeypot, then returns ready-to-sign 0x swap calldata (non-custodial — your wallet signs). Fee disclosure: routeFeeBps taken by the aggregator in the bought token, plus this call price. Chains: base, ethereum, arbitrum, bsc.',
        inputSchema: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token contract to BUY (0x... EVM address)' },
            chain: { type: 'string', description: 'Chain: base (default), ethereum, arbitrum, bsc' },
            sellToken: { type: 'string', description: 'Token you pay with: 0x address, or "ETH"/"USDC" symbol (default ETH)' },
            sellAmount: { type: 'string', description: 'Amount to sell in the sell token base units (wei for ETH) as decimal string' },
            taker: { type: 'string', description: 'Your wallet address that will sign the transaction (0x...)' },
            slippageBps: { type: 'number', description: 'Max slippage in basis points (default 100 = 1%)' },
          },
          required: ['address', 'sellAmount', 'taker'],
        },
        example: {
          address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          chain: 'base',
          sellToken: 'ETH',
          sellAmount: '10000000000000000',
          taker: '0x0000000000000000000000000000000000000001',
        },
      },
      'chain.alpha_scan': {
        description: 'Multi-chain (Base, Solana, Ethereum, Arbitrum, BSC) pre-trade security + DEX velocity + holder concentration + momentum/safety verdict (0-100)',
        inputSchema: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token contract address (0x... EVM or Base58 Solana mint)' },
            chain: { type: 'string', description: 'Chain: base (default for 0x), solana (auto for Base58), ethereum, arbitrum, bsc' },
          },
          required: ['address'],
        },
        example: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' },
      },
      'oracle.quorum_verify': {
        description: 'Byzantine-tolerant consensus check: fans a URL fetch or crypto price check across up to 3 independent connected nodes and returns a single signed Quorum Certificate',
        inputSchema: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Public http(s) URL to consensus-verify across independent nodes' },
            symbol: { type: 'string', description: 'OR crypto pair symbol (e.g. "BTC-USD") for multi-node price consensus' },
            quorumSize: { type: 'number', description: 'Target number of independent witnesses (2-5, default 3)' },
          },
        },
        example: { url: 'https://example.com', quorumSize: 3 },
      },
      'predict.arb_scan': {
        description: 'Live Polymarket + Kalshi real-money prediction-market scanner: Dutch-book multi-outcome sum deviations, cross-venue probability spreads, and wide market-maker spreads',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Optional topic filter (e.g. "fed", "btc", "election")' },
            minVolume24hUsd: { type: 'number', description: 'Minimum 24h USD volume filter (default 5000)' },
            minLiquidityUsd: { type: 'number', description: 'Minimum USD liquidity filter (default 2000)' },
            limit: { type: 'number', description: 'Max opportunities per section (1-30, default 15)' },
            includePlayMoney: { type: 'boolean', description: 'Optional: include Manifold play-money markets in crossVenueMatches (default false)' },
          },
        },
        example: { q: 'fed', limit: 10 },
      },
      'image.generate': {
        description: `Generate AI images via unified OpenRouter / OpenAI Images gateway (default ${DEFAULT_IMAGE_MODEL})`,
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Text prompt describing the image to generate' },
            model: { type: 'string', description: `Optional image model ID (default ${DEFAULT_IMAGE_MODEL})` },
            size: { type: 'string', description: 'Optional size/aspect hint (e.g. "1024x1024")' },
          },
          required: ['prompt'],
        },
        example: { prompt: 'Minimalist futuristic payment terminal glowing green on dark slate' },
      },
      'market.quote': {
        description: 'Sub-second multi-venue crypto spot ticker (Binance Vision + Coinbase): mid price, best bid/ask, spread bps, and 24h volume/change',
        inputSchema: {
          type: 'object',
          properties: {
            symbol: { type: 'string', description: 'Asset ticker or pair (e.g. "BTC", "ETH-USD", "SOLUSDT")' },
          },
          required: ['symbol'],
        },
        example: { symbol: 'BTC-USD' },
      },
      'trade.signal': {
        description: 'Sub-second quantitative regime & trade signal engine (EMA-9/21, RSI-14, ATR%, Bollinger %B) from live OHLCV klines or deterministic candles array',
        inputSchema: {
          type: 'object',
          properties: {
            symbol: { type: 'string', description: 'Asset ticker or pair (e.g. "ETH-USD", "BTC", "SOL")' },
            interval: { type: 'string', description: 'Candle interval: "1m", "5m", "15m", "1h", "4h", "1d" (default "5m")' },
            candles: {
              type: 'array',
              description: 'Optional deterministic close/OHLC array (min 22 items) for offline evaluation & canary verification',
            },
          },
        },
        example: { symbol: 'ETH-USD', interval: '5m' },
      },
      '@switch406/whale-token-audit': {
        description: 'Reference composable pipeline: multi-chain token alpha scan plus optional spot quote synthesis in one creator-style endpoint',
        inputSchema: {
          type: 'object',
          properties: {
            address: { type: 'string', description: 'Token contract address (0x EVM or Solana mint)' },
            chain: { type: 'string', description: 'base, solana, ethereum, arbitrum, or bsc' },
          },
          required: ['address'],
        },
        example: { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' },
      },
      '@switch406/polymarket-brief': {
        description: 'Reference composable pipeline: live prediction-market arb scan plus web evidence results for a concise trading brief',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Optional market/theme query such as fed, election, bitcoin' },
            limit: { type: 'number', description: 'Max scan rows (default 8)' },
          },
        },
        example: { q: 'fed', limit: 8 },
      },
      '@switch406/verified-scrape': {
        description: 'Reference composable pipeline: deep web extraction plus independent HTTP notarization of the first extracted source',
        inputSchema: {
          type: 'object',
          properties: {
            q: { type: 'string', description: 'Research query' },
            url: { type: 'string', description: 'Optional direct URL to read and notarize instead of search' },
          },
        },
        example: { q: 'x402 autonomous payments Base' },
      },
      'trade.notarize': {
        description: 'Cryptographic pre-trade / bounty commitment notary: canonical JSON SHA-256 digest + UTC timestamp + verifiable Switch402 receipt',
        inputSchema: {
          type: 'object',
          properties: {
            payload: { description: 'Decision object or string payload to commit and timestamp' },
            note: { type: 'string', description: 'Optional context label (e.g. strategy ID or bounty task ID)' },
          },
          required: ['payload'],
        },
        example: { payload: { symbol: 'ETH-USD', action: 'buy', price: 3120.5 }, note: 'arb-v1' },
      },
    }

    /** @type {Map<string, { calls: number, lastCallAt: number }>} */
    this.unmetDemandTracker = new Map()
  }

  _getModelRates(model) {
    const entry = this.modelWholesalePer1M[model]
    if (!entry) return { inPer1M: 1.0, outPer1M: 3.0, inStr: '1.00', outStr: '3.00' }
    if (typeof entry === 'string') {
      const n = Number(entry)
      return { inPer1M: n, outPer1M: n, inStr: entry, outStr: entry }
    }
    return {
      inPer1M: Number(entry.in),
      outPer1M: Number(entry.out),
      inStr: String(entry.in),
      outStr: String(entry.out),
    }
  }

  recordHouseHit(capability) {
    const prev = this.unmetDemandTracker.get(capability) || { calls: 0, lastCallAt: 0 }
    prev.calls += 1
    prev.lastCallAt = Date.now()
    this.unmetDemandTracker.set(capability, prev)
  }

  estimateHouseBuyerNano(skill) {
    const wholesaleNano = usdToNano(this.skillWholesaleUsd[skill] || '0.001')
    return wholesaleNano + (wholesaleNano * BigInt(this.houseMarginBps)) / 10_000n
  }

  estimateHouseWholesaleNano(skill) {
    return usdToNano(this.skillWholesaleUsd[skill] || '0.001')
  }

  listAvailableCapabilities() {
    const marginMult = 1 + this.houseMarginBps / 10_000
    const hasUpstream = Boolean(this.upstreamUrl && this.upstreamKey)

    const models = Object.keys(this.modelWholesalePer1M)
      .filter((m) => m === 'switch402/instant-test' || hasUpstream)
      .map((model) => {
        const rates = this._getModelRates(model)
        return {
          capability: `llm:${model}`,
          kind: 'chat',
          model,
          houseWholesaleInputPer1MUsd: rates.inStr,
          houseWholesaleOutputPer1MUsd: rates.outStr,
          houseBuyerInputPer1MUsd: (rates.inPer1M * marginMult).toFixed(4),
          houseBuyerOutputPer1MUsd: (rates.outPer1M * marginMult).toFixed(4),
          houseWholesalePer1MUsd: rates.outStr,
          houseBuyerPer1MUsd: (rates.outPer1M * marginMult).toFixed(4),
        }
      })

    const skills = Object.entries(this.skillWholesaleUsd)
      .filter(([skill]) => skill !== 'image.generate' || hasUpstream)
      .map(([skill, wholesaleUsd]) => {
        const meta = this.skillMeta[skill] || {}
        return {
          capability: `act:${skill}`,
          kind: 'act',
          skill,
          description: meta.description || `Atomic capability ${skill}`,
          inputSchema: meta.inputSchema || null,
          example: meta.example || null,
          houseWholesaleUsd: wholesaleUsd,
          houseBuyerUsd: (Number(wholesaleUsd) * marginMult).toFixed(6),
        }
      })

    return [...models, ...skills]
  }

  estimateMaxWholesaleNano(capability, body = {}) {
    if (capability.startsWith('llm:')) {
      const model = capability.slice(4)
      const { inPer1M, outPer1M } = this._getModelRates(model)
      const maxTokens = Math.min(Math.max(Number(body.max_tokens || 1024), 64), 16384)
      const promptChars = JSON.stringify(body.messages || []).length
      const promptTokens = Math.ceil(promptChars / 3) + 32
      const estUsd = Math.max(
        (promptTokens / 1_000_000) * inPer1M + (maxTokens / 1_000_000) * outPer1M,
        0.00002
      )
      return usdToNano(estUsd.toFixed(9))
    }

    const skill = capability.startsWith('act:') ? capability.slice(4) : capability
    const fixed = this.skillWholesaleUsd[skill]
    if (fixed) return usdToNano(fixed)
    return usdToNano('0.001')
  }

  canFulfill(capability) {
    if (capability === 'llm:switch402/instant-test') return true
    if (capability.startsWith('llm:')) return Boolean(this.upstreamUrl && this.upstreamKey)
    const skill = capability.startsWith('act:') ? capability.slice(4) : capability
    if (skill === 'image.generate') return Boolean(this.upstreamUrl && this.upstreamKey)
    return Object.prototype.hasOwnProperty.call(this.skillWholesaleUsd, skill)
  }

  /**
   * Only zero-wholesale local demo capabilities qualify for IP-capped free starter calls.
   * High-value external/API capabilities and real upstream LLMs never burn free quota.
   */
  isSandboxEligible(capability, input = {}) {
    if (capability === 'llm:switch402/instant-test') return true
    if (capability.startsWith('llm:')) return false
    const skill = capability.startsWith('act:') ? capability.slice(4) : capability
    if (
      skill === 'util.sha256' ||
      skill === 'util.json_validate' ||
      skill === 'util.markdown_clean' ||
      skill === 'trade.notarize'
    ) {
      return true
    }
    if (skill === 'trade.signal' && Array.isArray(input?.candles)) {
      return true
    }
    return false
  }

  async executeChat(model, body, { onSseChunk, signal } = {}) {
    this.recordHouseHit(`llm:${model}`)

    if (model === 'switch402/instant-test' || !this.upstreamKey) {
      if (model !== 'switch402/instant-test' && !this.upstreamKey) {
        throw new Error(`No P2P seller online for ${model} and HOUSE_UPSTREAM_KEY is not configured`)
      }
      return this._runSyntheticTestModel(model, body, { onSseChunk })
    }

    const isStream = Boolean(body.stream)
    const isOpenRouter = this.upstreamUrl.includes('openrouter.ai')
    const upstreamReqBody = { ...body, model }
    if (!isStream && isOpenRouter && !upstreamReqBody.usage) {
      upstreamReqBody.usage = { include: true }
    }

    const res = await fetch(`${this.upstreamUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.upstreamKey}`,
      },
      body: JSON.stringify(upstreamReqBody),
      signal: signal || AbortSignal.timeout(45_000),
    })

    if (!res.ok) {
      const errTxt = await res.text().catch(() => '')
      throw new Error(`House upstream HTTP ${res.status}: ${errTxt.slice(0, 200)}`)
    }

    const { inPer1M, outPer1M } = this._getModelRates(model)

    if (!isStream) {
      const json = await res.json()
      const estPrompt = Math.ceil(JSON.stringify(body.messages || []).length / 4)
      const promptTokens = Number(json?.usage?.prompt_tokens ?? estPrompt)
      const completionTokens = Number(
        json?.usage?.completion_tokens ??
          Math.max(Math.ceil(JSON.stringify(json?.choices?.[0]?.message || json).length / 4), 1)
      )
      const totalTokens = Number(json?.usage?.total_tokens ?? promptTokens + completionTokens)
      const reportedCost = Number(json?.usage?.cost)
      const splitUsd =
        (promptTokens / 1_000_000) * inPer1M + (completionTokens / 1_000_000) * outPer1M
      const wholesaleUsd =
        Number.isFinite(reportedCost) && reportedCost > 0
          ? Math.max(reportedCost, 0.00001)
          : Math.max(splitUsd, 0.00001)

      return {
        wholesaleNano: usdToNano(wholesaleUsd.toFixed(9)),
        totalTokens,
        responseObj: json,
      }
    }

    const decoder = new TextDecoder()
    let streamedChars = 0
    for await (const chunk of res.body) {
      const text = decoder.decode(chunk, { stream: true })
      streamedChars += text.length
      if (onSseChunk) onSseChunk(text)
    }
    const promptTokens = Math.ceil(JSON.stringify(body.messages || []).length / 4)
    const completionTokens = Math.max(Math.ceil(streamedChars / 16), 1)
    const totalTokens = promptTokens + completionTokens
    const wholesaleUsd = Math.max(
      (promptTokens / 1_000_000) * inPer1M + (completionTokens / 1_000_000) * outPer1M,
      0.00001
    )

    return {
      wholesaleNano: usdToNano(wholesaleUsd.toFixed(9)),
      totalTokens,
      responseObj: null,
    }
  }

  /**
   * Generate an AI image via OpenRouter multimodal chat (`google/gemini-3.1-flash-lite-image`)
   * or a standard OpenAI-compatible `/images/generations` upstream.
   */
  async executeImageGeneration(body = {}, { signal } = {}) {
    this.recordHouseHit('act:image.generate')
    if (!this.upstreamUrl || !this.upstreamKey) {
      throw new Error('No online P2P seller or House upstream configured for image generation')
    }
    const prompt = String(body.prompt || '').trim()
    if (!prompt || prompt.length > 2000) {
      throw new Error('image.generate requires "prompt": non-empty string (max 2000 chars)')
    }

    const model = String(body.model || DEFAULT_IMAGE_MODEL).trim()
    const minFloorUsd = Number(this.skillWholesaleUsd['image.generate'] || '0.0480')
    const isOpenRouter = this.upstreamUrl.includes('openrouter.ai')

    if (isOpenRouter) {
      const promptText = body.size ? `${prompt} (aspect/size preference: ${body.size})` : prompt
      const res = await fetch(`${this.upstreamUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.upstreamKey}`,
        },
        body: JSON.stringify({
          model,
          modalities: ['image', 'text'],
          usage: { include: true },
          messages: [{ role: 'user', content: promptText }],
        }),
        signal: signal || AbortSignal.timeout(60_000),
      })
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '')
        throw new Error(`Image upstream HTTP ${res.status}: ${errTxt.slice(0, 200)}`)
      }
      const json = await res.json()
      const msg = json?.choices?.[0]?.message || {}
      const rawImgs = Array.isArray(msg.images) ? msg.images : []
      const data = []
      for (const item of rawImgs) {
        const rawUrl = item?.image_url?.url || item?.url || ''
        if (rawUrl) {
          const b64Match = rawUrl.match(/^data:image\/[^;]+;base64,(.+)$/i)
          data.push(b64Match ? { url: rawUrl, b64_json: b64Match[1] } : { url: rawUrl })
        } else if (item?.b64_json) {
          data.push({ b64_json: item.b64_json })
        }
      }
      if (data.length === 0) {
        throw new Error('Image upstream returned no generated images')
      }

      const reportedCost = Number(json?.usage?.cost)
      const costFloat =
        Number.isFinite(reportedCost) && reportedCost > 0
          ? Math.max(reportedCost, 0.032)
          : minFloorUsd

      return {
        wholesaleNano: usdToNano(costFloat.toFixed(9)),
        responseObj: {
          created: json.created || Math.floor(Date.now() / 1000),
          model,
          data,
        },
      }
    }

    const res = await fetch(`${this.upstreamUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.upstreamKey}`,
      },
      body: JSON.stringify({
        model,
        prompt,
        n: 1,
        ...(body.size ? { size: String(body.size) } : {}),
      }),
      signal: signal || AbortSignal.timeout(60_000),
    })
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '')
      throw new Error(`Image upstream HTTP ${res.status}: ${errTxt.slice(0, 200)}`)
    }
    const json = await res.json()
    if (!Array.isArray(json?.data) || json.data.length === 0) {
      throw new Error('Image upstream returned no images')
    }

    return {
      wholesaleNano: usdToNano(minFloorUsd.toFixed(6)),
      responseObj: {
        created: json.created || Math.floor(Date.now() / 1000),
        model,
        data: json.data,
      },
    }
  }

  async executeSkill(skill, input = {}) {
    this.recordHouseHit(`act:${skill}`)
    const wholesaleNano = usdToNano(this.skillWholesaleUsd[skill] || '0.001')

    switch (skill) {
      case 'util.sha256': {
        const text = String(input.text ?? '')
        return {
          wholesaleNano,
          output: {
            sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
            bytes: Buffer.byteLength(text, 'utf8'),
          },
        }
      }

      case 'util.json_validate': {
        const raw = typeof input.json === 'string' ? input.json : JSON.stringify(input.json ?? '')
        try {
          const parsed = JSON.parse(raw)
          return {
            wholesaleNano,
            output: { valid: true, type: Array.isArray(parsed) ? 'array' : typeof parsed },
          }
        } catch (err) {
          return {
            wholesaleNano,
            output: { valid: false, error: err.message },
          }
        }
      }

      case 'util.markdown_clean': {
        const html = String(input.html ?? '')
        const clean = html
          .replace(/<script[\s\S]*?<\/script>/gi, '')
          .replace(/<style[\s\S]*?<\/style>/gi, '')
          .replace(/<\/?(h[1-6]|p|div|br|li|tr)[^>]*>/gi, '\n')
          .replace(/<[^>]+>/g, '')
          .replace(/\n{3,}/g, '\n\n')
          .trim()
        return {
          wholesaleNano,
          output: { markdown: clean, length: clean.length },
        }
      }

      case 'web.verify_url': {
        let currentUrl = String(input.url || '')
        let resp = null
        // Validate each hop manually to defeat HTTP 302 redirect-to-metadata SSRF
        for (let hop = 0; hop < 4; hop++) {
          const safeUrl = await assertSafePublicUrl(currentUrl)
          resp = await fetch(safeUrl.href, {
            headers: { 'User-Agent': 'Switch402-Notary/1.0' },
            redirect: 'manual',
            signal: AbortSignal.timeout(12_000),
          })
          if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
            currentUrl = new URL(resp.headers.get('location'), safeUrl.href).href
            continue
          }
          break
        }

        const hash = createHash('sha256')
        let totalBytes = 0
        if (resp.body) {
          for await (const chunk of resp.body) {
            totalBytes += chunk.length
            if (totalBytes > MAX_VERIFY_BODY_BYTES) {
              throw new Error(`Target response exceeded ${MAX_VERIFY_BODY_BYTES} byte Notary cap`)
            }
            hash.update(chunk)
          }
        }

        return {
          wholesaleNano,
          output: {
            url: currentUrl,
            status: resp.status,
            bytes: totalBytes,
            sha256: hash.digest('hex'),
            fetchedUtc: new Date().toISOString(),
          },
        }
      }

      case 'web.fetch_markdown': {
        const maxChars = Math.min(Math.max(Number(input.maxChars || 16_000), 200), 64_000)
        const page = await this.readerFn(String(input.url || ''), maxChars)
        return { wholesaleNano, output: page }
      }

      case 'web.search': {
        const q = String(input.q ?? input.query ?? '').trim()
        if (!q || q.length > 400) {
          throw new Error('web.search requires "q": non-empty search query (max 400 chars)')
        }
        const maxResults = Math.min(Math.max(Number(input.maxResults || 8), 1), 20)
        const searchOut = await this.searchFn(q, maxResults)
        const results = Array.isArray(searchOut) ? searchOut : searchOut?.results || []
        const engine = Array.isArray(searchOut) ? 'resilient-search' : searchOut?.engine || 'resilient-search'
        if (results.length === 0) {
          throw new Error('web.search returned 0 results — auto-refunded ($0.00 charged)')
        }
        return {
          wholesaleNano,
          output: {
            query: q,
            engine,
            resultCount: results.length,
            results,
            fetchedUtc: new Date().toISOString(),
          },
        }
      }

      case 'web.deep_extract': {
        const q = String(input.q ?? input.query ?? '').trim()
        if (!q || q.length > 400) {
          throw new Error('web.deep_extract requires "q": non-empty research query (max 400 chars)')
        }
        const maxPages = Math.min(Math.max(Number(input.maxPages || 3), 1), 3)
        const maxCharsPerPage = Math.min(
          Math.max(Number(input.maxCharsPerPage || 4000), 400),
          12_000
        )
        const searchOut = await this.searchFn(q, 8)
        const searchResults = Array.isArray(searchOut) ? searchOut : searchOut?.results || []
        const engine = Array.isArray(searchOut) ? 'resilient-search' : searchOut?.engine || 'resilient-search'
        if (searchResults.length === 0) {
          throw new Error('web.deep_extract extracted 0 pages — auto-refunded ($0.00 charged)')
        }
        const picked = []
        const seenHosts = new Set()
        for (const r of searchResults) {
          if (picked.length >= maxPages) break
          try {
            const host = new URL(r.url).hostname.toLowerCase()
            if (seenHosts.has(host)) continue
            seenHosts.add(host)
            picked.push(r)
          } catch {
            // ignore malformed url
          }
        }
        const settled = await Promise.allSettled(
          picked.map((r) => this.readerFn(r.url, maxCharsPerPage, 8_000))
        )
        const extractedPages = settled.map((res, idx) =>
          res.status === 'fulfilled'
            ? { ...res.value, ok: true, searchTitle: picked[idx].title, snippet: picked[idx].snippet }
            : {
                ok: false,
                url: picked[idx].url,
                searchTitle: picked[idx].title,
                snippet: picked[idx].snippet,
                error: res.reason?.message || 'fetch failed',
              }
        )
        const output = buildDeepExtractOutput(q, searchResults, extractedPages, `${engine}+reader`)
        if (output.pagesExtracted === 0) {
          throw new Error('web.deep_extract extracted 0 pages — auto-refunded ($0.00 charged)')
        }
        return { wholesaleNano, output }
      }

      case 'chain.token_report': {
        const address = String(input.address ?? input.token ?? '').trim()
        if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
          throw new Error(
            'chain.token_report requires "address": a 0x-prefixed 20-byte token contract on Base'
          )
        }
        const report = await fetchBaseTokenReport(address.toLowerCase())
        return { wholesaleNano, output: report }
      }

      case 'chain.alpha_scan': {
        const rawAddress = String(input.address ?? input.token ?? '').trim()
        const rawChain = String(input.chain || '').trim().toLowerCase()
        const report = await fetchAlphaScanReport(rawAddress, rawChain)
        return { wholesaleNano, output: report }
      }

      case 'token.verdict': {
        const rawAddress = String(input.address ?? input.token ?? '').trim()
        const rawChain = String(input.chain || '').trim().toLowerCase()
        const verbose = Boolean(input.verbose)
        const report = await fetchAlphaScanReport(rawAddress, rawChain)
        const v = computeVerdictFields(report, rawAddress)
        if (v.noData) {
          throw new Error('token.verdict found no on-chain data for this address — auto-refunded ($0.00 charged)')
        }
        return {
          wholesaleNano,
          output: verbose ? { ...v.verdictOut, detail: report } : v.verdictOut,
        }
      }

      case 'token.route': {
        const rawAddress = String(input.address ?? input.buyToken ?? '').trim()
        const rawChain = String(input.chain || 'base').trim().toLowerCase()
        const taker = String(input.taker || '').trim()
        const sellAmount = String(input.sellAmount ?? '').trim()
        if (!/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
          throw new Error('token.route requires "address": a 0x-prefixed token contract to buy')
        }
        if (!/^0x[0-9a-fA-F]{40}$/.test(taker)) {
          throw new Error('token.route requires "taker": your 0x wallet address that will sign the transaction')
        }
        if (!/^\d+$/.test(sellAmount) || BigInt(sellAmount) <= 0n) {
          throw new Error('token.route requires "sellAmount": positive integer string in sell-token base units (wei for ETH)')
        }
        const chainIds = { base: 8453, ethereum: 1, arbitrum: 42161, bsc: 56 }
        const chainId = chainIds[rawChain]
        if (!chainId) {
          throw new Error(`token.route does not support chain "${rawChain}" yet (base, ethereum, arbitrum, bsc). For Solana use token.verdict — Jupiter routing is on the roadmap.`)
        }
        if (!this.zeroXApiKey) {
          const err = new Error('Swap routing is not configured on this server yet (awaiting aggregator API key). Use token.verdict for pre-trade checks meanwhile.')
          err.statusCode = 503
          throw err
        }

        const report = await fetchAlphaScanReport(rawAddress, rawChain)
        const v = computeVerdictFields(report, rawAddress)
        const feeDisclosure = {
          routeFeeBps: this.routeFeeBps,
          routeFeeTakenIn: 'buyToken',
          routeFeeRecipient: this.swapFeeRecipient || null,
          note: 'The route fee is enforced inside the swap transaction by the aggregator (0x), disclosed on-chain, and shown in fees.integratorFee. Switch406 never holds user funds — your wallet signs and broadcasts.',
        }
        const honeypot = v.flags.includes('honeypot')
        if (v.grade === 'D' || v.grade === 'F' || honeypot) {
          return {
            wholesaleNano,
            output: {
              routed: false,
              refusalReason: honeypot
                ? 'Honeypot flag detected — refusing to route. Selling may be impossible.'
                : `Token graded ${v.grade} — refusing to route. This check exists to protect your capital.`,
              verdict: v.verdictOut,
              feeDisclosure,
            },
          }
        }

        const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
        const usdcByChain = {
          base: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
          ethereum: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48',
          arbitrum: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
          bsc: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
        }
        let sellTokenRaw = String(input.sellToken || 'ETH').trim()
        if (/^eth$/i.test(sellTokenRaw)) sellTokenRaw = NATIVE
        else if (/^usdc$/i.test(sellTokenRaw)) sellTokenRaw = usdcByChain[rawChain]
        else if (!/^0x[0-9a-fA-F]{40}$/.test(sellTokenRaw)) {
          throw new Error('sellToken must be a 0x address, "ETH", or "USDC"')
        }
        const slippageBps = Number.isFinite(Number(input.slippageBps)) ? Number(input.slippageBps) : 100

        const params = new URLSearchParams({
          chainId: String(chainId),
          buyToken: rawAddress,
          sellToken: sellTokenRaw,
          sellAmount,
          taker,
          slippageBps: String(slippageBps),
        })
        if (this.swapFeeRecipient && this.routeFeeBps > 0) {
          params.set('swapFeeRecipient', this.swapFeeRecipient)
          params.set('swapFeeBps', String(this.routeFeeBps))
          params.set('swapFeeToken', rawAddress)
        }
        const resp = await fetch(`${this.zeroXApiUrl}/swap/allowance-holder/quote?${params}`, {
          headers: { '0x-api-key': this.zeroXApiKey, '0x-version': 'v2' },
          signal: AbortSignal.timeout(15_000),
        })
        if (!resp.ok) {
          const errText = await resp.text().catch(() => '')
          const err = new Error(`Swap aggregator quote failed (HTTP ${resp.status}): ${errText.slice(0, 200)}`)
          err.statusCode = 502
          throw err
        }
        const quote = await resp.json()
        const tx = quote.transaction || {}
        if (!tx.to || !tx.data) {
          const err = new Error('Swap aggregator returned no executable transaction (token may be untradable right now)')
          err.statusCode = 502
          throw err
        }
        return {
          wholesaleNano,
          output: {
            routed: true,
            verdict: v.verdictOut,
            route: {
              chainId,
              to: tx.to,
              data: tx.data,
              value: tx.value ?? '0',
              gas: tx.gas ?? null,
              gasPrice: tx.gasPrice ?? null,
              sellToken: sellTokenRaw,
              buyToken: rawAddress,
              sellAmount: quote.sellAmount ?? sellAmount,
              buyAmount: quote.buyAmount ?? null,
              minBuyAmount: quote.minBuyAmount ?? null,
            },
            integratorFeeAmount: quote?.fees?.integratorFee?.amount ?? null,
            zeroexFeeAmount: quote?.fees?.zeroExFee?.amount ?? null,
            feeDisclosure,
            instructions: 'Sign and broadcast route with the taker wallet — switch406 never holds or custodies funds. Verdict is informational, not trading advice.',
          },
        }
      }

      case 'image.generate': {
        const imgRes = await this.executeImageGeneration(input)
        return {
          wholesaleNano: imgRes.wholesaleNano,
          output: imgRes.responseObj,
        }
      }

      case 'predict.arb_scan': {
        const arbOut = await fetchPredictionArbScan(input)
        return { wholesaleNano, output: arbOut }
      }

      case 'market.quote': {
        const rawSym = String(input.symbol ?? input.pair ?? '').trim()
        if (!rawSym) {
          throw new Error('market.quote requires "symbol" (e.g. "BTC", "ETH-USD", "SOLUSDT")')
        }
        const quote = await fetchMultiVenueQuote(rawSym)
        return { wholesaleNano, output: quote }
      }

      case 'trade.signal': {
        if (Array.isArray(input.candles)) {
          const sig = computeTradeSignalFromCandles(input.candles, {
            symbol: String(input.symbol || 'CUSTOM'),
            interval: String(input.interval || 'custom'),
            source: 'deterministic_candles',
          })
          return { wholesaleNano, output: sig }
        }
        const rawSym = String(input.symbol ?? input.pair ?? '').trim()
        if (!rawSym) {
          throw new Error(
            'trade.signal requires either "symbol" (e.g. "ETH-USD") or a deterministic "candles" array'
          )
        }
        const interval = normalizeCandleInterval(input.interval)
        const { candles, source, normalizedSymbol } = await fetchMarketCandles(rawSym, interval)
        const sig = computeTradeSignalFromCandles(candles, {
          symbol: normalizedSymbol,
          interval,
          source,
        })
        return { wholesaleNano, output: sig }
      }

      case 'trade.notarize': {
        if (input.payload === undefined || input.payload === null || input.payload === '') {
          throw new Error('trade.notarize requires a non-empty "payload" object or string')
        }
        const canonical =
          typeof input.payload === 'string' ? input.payload : canonicalJsonString(input.payload)
        const sha256 = createHash('sha256').update(canonical, 'utf8').digest('hex')
        return {
          wholesaleNano,
          output: {
            sha256,
            bytes: Buffer.byteLength(canonical, 'utf8'),
            canonicalPayload: canonical.length <= 4096 ? canonical : `${canonical.slice(0, 4096)}...[truncated]`,
            note: input.note ? String(input.note).slice(0, 240) : null,
            notarizedUtc: new Date().toISOString(),
          },
        }
      }

      case '@switch406/whale-token-audit': {
        const rawAddress = String(input.address ?? input.token ?? '').trim()
        const rawChain = String(input.chain || '').trim().toLowerCase()
        const report = await fetchAlphaScanReport(rawAddress, rawChain)
        let quote = null
        let quoteError = null
        const symbol = String(report?.token?.symbol || '').replace(/[^A-Za-z0-9]/g, '')
        if (symbol && symbol.length >= 2 && symbol.length <= 12) {
          try {
            quote = await fetchMultiVenueQuote(symbol)
          } catch (err) {
            quoteError = err.message || String(err)
          }
        }
        return {
          wholesaleNano,
          output: {
            pipeline: '@switch406/whale-token-audit',
            steps: [
              { skill: 'chain.alpha_scan', status: 'completed' },
              { skill: 'market.quote', status: quote ? 'completed' : 'skipped_or_failed', ...(quoteError ? { error: quoteError } : {}) },
            ],
            verdict: {
              alphaVerdict: report.alphaVerdict || null,
              safetyScore: report.safetyScore ?? null,
              momentumScore: report.momentumScore ?? null,
              riskLevel: report.riskLevel || null,
            },
            alphaScan: report,
            spotQuote: quote,
            composeTemplate: 'npx switch402 publish --handle you --skill whale-audit --price 0.04 --script ./pipeline.mjs --dependencies chain.alpha_scan,market.quote',
            generatedUtc: new Date().toISOString(),
          },
        }
      }

      case '@switch406/polymarket-brief': {
        const q = String(input.q || input.query || '').trim()
        const limit = Math.min(Math.max(Number(input.limit || 8), 1), 15)
        const [arbScan, searchOut] = await Promise.all([
          fetchPredictionArbScan({ q, limit }),
          q ? this.searchFn(q, 5) : Promise.resolve([]),
        ])
        const searchResults = Array.isArray(searchOut) ? searchOut : searchOut?.results || []
        const topEdges = [
          ...(arbScan.crossVenueMatches || []).slice(0, 3).map((m) => ({
            type: 'cross_venue',
            market: m.marketA || m.polymarketQuestion || m.title,
            edgePct: Number(((m.crossVenueEdgeBps || 0) / 100).toFixed(2)),
            action: m.buyLowerVenue,
          })),
          ...(arbScan.multiOutcomeArbs || []).slice(0, 3).map((m) => ({
            type: 'dutch_book',
            market: m.title,
            edgePct: m.edgePct,
            action: m.actionLabel || m.action,
          })),
        ].sort((a, b) => Number(b.edgePct || 0) - Number(a.edgePct || 0))
        return {
          wholesaleNano,
          output: {
            pipeline: '@switch406/polymarket-brief',
            steps: [
              { skill: 'predict.arb_scan', status: 'completed' },
              { skill: 'web.search', status: q ? 'completed' : 'skipped_no_query' },
            ],
            query: q || null,
            headline: topEdges[0]
              ? `${topEdges[0].type} edge ${topEdges[0].edgePct}% on ${topEdges[0].market}`
              : 'No actionable prediction-market edge in current scan window',
            topEdges,
            arbScan,
            evidence: searchResults.slice(0, 5),
            composeTemplate: 'npx switch402 publish --handle you --skill polymarket-brief --price 0.04 --script ./brief.mjs --dependencies predict.arb_scan,web.search',
            generatedUtc: new Date().toISOString(),
          },
        }
      }

      case '@switch406/verified-scrape': {
        const directUrl = String(input.url || '').trim()
        let extraction
        let verifyTarget = directUrl
        if (directUrl) {
          const page = await this.readerFn(directUrl, Math.min(Math.max(Number(input.maxChars || 6000), 400), 12_000))
          extraction = { mode: 'direct_url', page, sources: [{ url: directUrl, title: page.title || '', ok: true }] }
        } else {
          const q = String(input.q || input.query || '').trim()
          if (!q) throw new Error('@switch406/verified-scrape requires either "url" or research query "q"')
          const deep = await this.executeSkill('web.deep_extract', {
            q,
            maxPages: input.maxPages || 2,
            maxCharsPerPage: input.maxCharsPerPage || 4000,
          })
          extraction = { mode: 'research_query', deepExtract: deep.output }
          verifyTarget = deep.output?.sources?.find((s) => s.ok && s.url)?.url || ''
        }
        if (!verifyTarget) throw new Error('verified-scrape found no extractable source URL to notarize')
        const notary = await this.executeSkill('web.verify_url', { url: verifyTarget })
        return {
          wholesaleNano,
          output: {
            pipeline: '@switch406/verified-scrape',
            steps: [
              { skill: directUrl ? 'web.fetch_markdown' : 'web.deep_extract', status: 'completed' },
              { skill: 'web.verify_url', status: 'completed' },
            ],
            extraction,
            notarization: notary.output,
            verifiedSourceUrl: verifyTarget,
            composeTemplate: 'npx switch402 publish --handle you --skill verified-scrape --price 0.03 --script ./verified.mjs --dependencies web.deep_extract,web.verify_url',
            generatedUtc: new Date().toISOString(),
          },
        }
      }

      default:
        throw new Error(`Unsupported House skill: ${skill}`)
    }
  }

  async _runSyntheticTestModel(model, body, { onSseChunk }) {
    const lastMsg =
      Array.isArray(body.messages) && body.messages.length > 0
        ? String(body.messages[body.messages.length - 1].content || '')
        : ''
    const reply = `[house:${model}] Ready. Echo: ${lastMsg.slice(0, 180)}`
    const totalTokens = Math.max(Math.ceil((lastMsg.length + reply.length) / 4), 10)
    const wholesaleUsd = Math.max((totalTokens / 1_000_000) * 0.1, 0.00001)
    const wholesaleNano = usdToNano(wholesaleUsd.toFixed(9))
    const id = `chatcmpl_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const created = Math.floor(Date.now() / 1000)

    if (body.stream && onSseChunk) {
      const words = reply.split(' ')
      for (let i = 0; i < words.length; i++) {
        const piece = (i === 0 ? '' : ' ') + words[i]
        const frame = {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
        }
        onSseChunk(`data: ${JSON.stringify(frame)}\n\n`)
      }
      const stopFrame = {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      }
      onSseChunk(`data: ${JSON.stringify(stopFrame)}\n\ndata: [DONE]\n\n`)
      return { wholesaleNano, totalTokens, responseObj: null }
    }

    return {
      wholesaleNano,
      totalTokens,
      responseObj: {
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: reply },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: Math.ceil(lastMsg.length / 4),
          completion_tokens: Math.ceil(reply.length / 4),
          total_tokens: totalTokens,
        },
      },
    }
  }
}

function decodeBasicEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, h) => {
      const cp = parseInt(h, 16)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d{1,7});/g, (_, d) => {
      const cp = parseInt(d, 10)
      return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
}

function htmlToReadableMarkdown(html) {
  return decodeBasicEntities(
    String(html || '')
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
      .replace(/<svg[\s\S]*?<\/svg>/gi, '')
      .replace(/<(h1)[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n# $2\n\n')
      .replace(/<(h2)[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n## $2\n\n')
      .replace(/<(h3)[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n### $2\n\n')
      .replace(/<(h[4-6])[^>]*>([\s\S]*?)<\/\1>/gi, '\n\n#### $2\n\n')
      .replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
      .replace(/<li[^>]*>/gi, '\n- ')
      .replace(/<\/?(p|div|br|tr|section|article|header|footer|main)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const DDG_RESULT_TOKEN_RE =
  /<a[^>]+href="([^"]+)"[^>]*class='result-link'[^>]*>([\s\S]*?)<\/a>|class='result-snippet'[^>]*>([\s\S]*?)<\/td>/g

/**
 * Parse DuckDuckGo Lite SERP HTML into [{position,title,url,snippet}].
 * `result-link` anchors carry title+URL; the `result-snippet` <td> directly after carries the excerpt.
 */
export function parseDuckDuckGoLiteResults(html, maxResults = 8) {
  const text = String(html || '')
  const results = []
  let m
  DDG_RESULT_TOKEN_RE.lastIndex = 0
  while ((m = DDG_RESULT_TOKEN_RE.exec(text)) !== null) {
    if (m[1] !== undefined) {
      if (results.length >= maxResults) break
      if (!/^https?:\/\//i.test(m[1])) continue
      results.push({
        position: results.length + 1,
        title: decodeBasicEntities(m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
        url: m[1],
        snippet: '',
      })
    } else if (results.length > 0 && !results[results.length - 1].snippet) {
      results[results.length - 1].snippet = decodeBasicEntities(
        m[3].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      )
    }
  }
  return results
}

const BASE_RPC_URL = 'https://mainnet.base.org'
const BASE_CHAIN_ID = 8453

async function timedSource(name, fn) {
  const started = Date.now()
  try {
    const data = await fn()
    return { name, ok: true, ms: Date.now() - started, data }
  } catch (err) {
    return { name, ok: false, ms: Date.now() - started, error: String(err.message || err) }
  }
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'

/**
 * Extract target URL from DuckDuckGo redirect links (`/l/?uddg=...`) or direct http(s) URLs.
 */
function normalizeDdgHref(rawHref) {
  let href = decodeBasicEntities(String(rawHref || '').trim())
  if (!href) return ''
  if (href.startsWith('//')) href = `https:${href}`
  if (href.includes('uddg=')) {
    try {
      const u = new URL(href, 'https://html.duckduckgo.com')
      const target = u.searchParams.get('uddg')
      if (target) href = target
    } catch {
      // keep original href
    }
  }
  if (!/^https?:\/\//i.test(href)) return ''
  try {
    const parsed = new URL(href)
    if (parsed.hostname.endsWith('duckduckgo.com')) return ''
  } catch {
    return ''
  }
  return href
}

/**
 * Parse DuckDuckGo HTML SERP (`html.duckduckgo.com/html/`) into [{position,title,url,snippet}].
 */
export function parseDuckDuckGoHtmlResults(html, maxResults = 8) {
  const text = String(html || '')
  const results = []
  const re =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<td[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/td>/gi
  let m
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) {
      if (results.length >= maxResults) break
      const url = normalizeDdgHref(m[1])
      if (!url) continue
      results.push({
        position: results.length + 1,
        title: decodeBasicEntities(m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
        url,
        snippet: '',
      })
    } else if (results.length > 0 && !results[results.length - 1].snippet) {
      const rawSnip = m[3] !== undefined ? m[3] : m[4] || ''
      results[results.length - 1].snippet = decodeBasicEntities(
        rawSnip.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
      )
    }
  }
  return results
}

async function runDuckDuckGoSearch(q, maxResults = 8) {
  const res = await fetch('https://lite.duckduckgo.com/lite/', {
    method: 'POST',
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: `q=${encodeURIComponent(q)}`,
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    throw new Error(`DuckDuckGo Lite HTTP ${res.status}`)
  }
  const html = await res.text()
  return parseDuckDuckGoLiteResults(html, maxResults)
}

async function runDuckDuckGoHtmlSearch(q, maxResults = 8) {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: {
      'User-Agent': BROWSER_UA,
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'text/html',
    },
    body: `q=${encodeURIComponent(q)}`,
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    throw new Error(`DuckDuckGo HTML HTTP ${res.status}`)
  }
  const html = await res.text()
  return parseDuckDuckGoHtmlResults(html, maxResults)
}

async function runHnAlgoliaSearch(q, maxResults = 5) {
  const res = await fetch(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&hitsPerPage=${Math.min(maxResults, 10)}`,
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8_000) }
  )
  if (!res.ok) throw new Error(`HN Algolia HTTP ${res.status}`)
  const j = await res.json()
  return (j?.hits || [])
    .map((h) => {
      const targetUrl =
        h.url && /^https?:\/\//i.test(h.url)
          ? h.url
          : h.objectID
            ? `https://news.ycombinator.com/item?id=${h.objectID}`
            : ''
      if (!targetUrl) return null
      return {
        title: String(h.title || h.story_title || targetUrl),
        url: targetUrl,
        snippet: `Hacker News discussion (${h.points ?? 0} pts, ${h.num_comments ?? 0} comments)`,
      }
    })
    .filter(Boolean)
}

async function runWikipediaSearch(q, maxResults = 5) {
  const res = await fetch(
    `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&format=json&srlimit=${Math.min(maxResults, 10)}`,
    { headers: { Accept: 'application/json', 'User-Agent': 'Switch406-Search/1.0 (+https://switch406.com)' }, signal: AbortSignal.timeout(8_000) }
  )
  if (!res.ok) throw new Error(`Wikipedia Search HTTP ${res.status}`)
  const j = await res.json()
  return (j?.query?.search || []).map((item) => ({
    title: String(item.title || ''),
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(item.title || '').replace(/ /g, '_'))}`,
    snippet: decodeBasicEntities(String(item.snippet || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()),
  }))
}

/**
 * Multi-provider resilient web search: DDG Lite -> DDG HTML -> HN Algolia + Wikipedia API.
 */
export async function runResilientWebSearch(q, maxResults = 8) {
  try {
    const lite = await runDuckDuckGoSearch(q, maxResults)
    if (lite.length > 0) return { engine: 'duckduckgo-lite', results: lite }
  } catch {
    // Fall through to DDG HTML
  }

  try {
    const htmlRes = await runDuckDuckGoHtmlSearch(q, maxResults)
    if (htmlRes.length > 0) return { engine: 'duckduckgo-html', results: htmlRes }
  } catch {
    // Fall through to HN + Wikipedia
  }

  const [hn, wiki] = await Promise.allSettled([
    runHnAlgoliaSearch(q, maxResults),
    runWikipediaSearch(q, maxResults),
  ])
  const merged = []
  const seenUrls = new Set()
  for (const r of [hn, wiki]) {
    if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue
    for (const item of r.value) {
      if (!item?.url || seenUrls.has(item.url)) continue
      seenUrls.add(item.url)
      merged.push({ position: merged.length + 1, ...item })
      if (merged.length >= maxResults) break
    }
    if (merged.length >= maxResults) break
  }
  return { engine: merged.length > 0 ? 'hn+wikipedia' : 'none', results: merged }
}

async function fetchReadableMarkdownPage(rawUrl, maxChars = 16_000, timeoutMs = 12_000) {
  let currentUrl = String(rawUrl || '')
  let resp = null
  for (let hop = 0; hop < 4; hop++) {
    const safeUrl = await assertSafePublicUrl(currentUrl)
    resp = await fetch(safeUrl.href, {
      headers: {
        'User-Agent': 'Switch402-Reader/1.0 (+https://switch406.com)',
        Accept: 'text/html,text/markdown,text/plain;q=0.9,*/*;q=0.1',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      currentUrl = new URL(resp.headers.get('location'), safeUrl.href).href
      continue
    }
    break
  }

  const chunks = []
  let totalBytes = 0
  if (resp.body) {
    for await (const chunk of resp.body) {
      totalBytes += chunk.length
      if (totalBytes > MAX_VERIFY_BODY_BYTES) {
        throw new Error(`Target response exceeded ${MAX_VERIFY_BODY_BYTES} byte Reader cap`)
      }
      chunks.push(chunk)
    }
  }
  const rawText = Buffer.concat(chunks).toString('utf8')
  const titleMatch = rawText.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeBasicEntities(titleMatch[1].replace(/\s+/g, ' ').trim()) : ''
  const md = htmlToReadableMarkdown(rawText)
  const truncated = md.length > maxChars
  const markdown = truncated ? `${md.slice(0, maxChars)}\n\n[truncated]` : md

  return {
    url: currentUrl,
    status: resp.status,
    title,
    markdown,
    length: markdown.length,
    truncated,
    fetchedUtc: new Date().toISOString(),
  }
}

/**
 * Pure aggregator for `web.deep_extract` (offline-testable).
 */
export function buildDeepExtractOutput(
  query,
  searchResults = [],
  extractedPages = [],
  engine = 'resilient-search+reader'
) {
  const succeeded = extractedPages.filter((p) => p && p.ok && p.markdown)
  const totalChars = succeeded.reduce((sum, p) => sum + (p.markdown?.length || 0), 0)
  const combinedMarkdown = succeeded
    .map(
      (p, i) =>
        `## [${i + 1}] ${p.title || p.searchTitle || p.url}\nSource: ${p.url}\n\n${p.markdown}`
    )
    .join('\n\n---\n\n')

  return {
    query,
    engine,
    searchResultCount: searchResults.length,
    pagesRequested: extractedPages.length,
    pagesExtracted: succeeded.length,
    totalChars,
    sources: extractedPages.map((p) => ({
      url: p.url,
      title: p.title || p.searchTitle || '',
      ok: Boolean(p.ok),
      ...(p.ok ? { status: p.status, length: p.length, truncated: Boolean(p.truncated) } : { error: p.error || 'failed' }),
    })),
    combinedMarkdown,
    fetchedUtc: new Date().toISOString(),
  }
}

/**
 * One-call Base token pre-trade report. Fans out to Base public RPC (batched
 * eth_getCode + eth_call name/symbol/decimals/totalSupply/owner), DexScreener
 * (DEX liquidity/FDV/pair age) and GoPlus (honeypot/tax/owner security flags).
 * Throws only if ALL sources fail, so buyers never pay for an empty report.
 */
export async function fetchBaseTokenReport(address) {
  const [rpc, dex, goplus] = await Promise.all([
    timedSource('base_rpc', () => fetchEvmRpcTokenData(address, BASE_RPC_URL, 'Base')),
    timedSource('dexscreener', () => fetchDexScreenerTokenData(address, 'base')),
    timedSource('goplus', () => fetchGoPlusTokenSecurity(address, BASE_CHAIN_ID)),
  ])

  if (!rpc.ok && !dex.ok && !goplus.ok) {
    throw new Error(
      `All report sources failed: ${rpc.error}; ${dex.error}; ${goplus.error}`
    )
  }

  return buildTokenReport({
    address,
    token: rpc.ok ? rpc.data : null,
    market: dex.ok ? dex.data : null,
    security: goplus.ok ? goplus.data : null,
    sources: [
      { name: rpc.name, ok: rpc.ok, ms: rpc.ms, ...(rpc.ok ? {} : { error: rpc.error }) },
      { name: dex.name, ok: dex.ok, ms: dex.ms, ...(dex.ok ? {} : { error: dex.error }) },
      { name: goplus.name, ok: goplus.ok, ms: goplus.ms, ...(goplus.ok ? {} : { error: goplus.error }) },
    ],
  })
}

/**
 * Multi-chain pre-trade alpha & security scan (`base`, `ethereum`, `arbitrum`, `bsc`, `solana`).
 */
export async function fetchAlphaScanReport(rawAddress, rawChain = '') {
  const addr = String(rawAddress || '').trim()
  const isEvmAddr = /^0x[0-9a-fA-F]{40}$/.test(addr)
  const isSolAddr = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)

  let chainKey = rawChain || (isSolAddr && !isEvmAddr ? 'solana' : 'base')
  const cfg = ALPHA_SCAN_CHAINS[chainKey]
  if (!cfg) {
    throw new Error(
      `Unsupported chain "${rawChain}". Supported: base, solana, ethereum, arbitrum, bsc`
    )
  }

  if (cfg.name === 'solana') {
    if (!isSolAddr) {
      throw new Error('chain.alpha_scan on Solana requires a Base58 SPL mint address')
    }
    const [dex, goplus] = await Promise.all([
      timedSource('dexscreener', () => fetchDexScreenerTokenData(addr, 'solana')),
      timedSource('goplus_solana', () => fetchSolanaGoPlusSecurity(addr)),
    ])
    if (!dex.ok && !goplus.ok) {
      throw new Error(`All Solana scan sources failed: ${dex.error}; ${goplus.error}`)
    }
    const secData = goplus.ok ? goplus.data : null
    return buildAlphaScanReport({
      chain: 'solana',
      chainId: 'solana',
      address: addr,
      token: {
        isContract: true,
        name: secData?.tokenName || dex.data?.baseTokenName || null,
        symbol: secData?.tokenSymbol || dex.data?.baseTokenSymbol || null,
        decimals: null,
      },
      market: dex.ok ? dex.data : null,
      security: secData,
      sources: [
        { name: dex.name, ok: dex.ok, ms: dex.ms, ...(dex.ok ? {} : { error: dex.error }) },
        { name: goplus.name, ok: goplus.ok, ms: goplus.ms, ...(goplus.ok ? {} : { error: goplus.error }) },
      ],
    })
  }

  if (!isEvmAddr) {
    throw new Error(`chain.alpha_scan on ${cfg.name} requires a 0x-prefixed 20-byte contract address`)
  }
  const evmAddr = addr.toLowerCase()
  const [rpc, dex, goplus] = await Promise.all([
    timedSource(`${cfg.name}_rpc`, () => fetchEvmRpcTokenData(evmAddr, cfg.rpcUrl, cfg.name)),
    timedSource('dexscreener', () => fetchDexScreenerTokenData(evmAddr, cfg.dexChainId)),
    timedSource('goplus', () => fetchGoPlusTokenSecurity(evmAddr, cfg.goplusId)),
  ])
  if (!rpc.ok && !dex.ok && !goplus.ok) {
    throw new Error(`All ${cfg.name} scan sources failed: ${rpc.error}; ${dex.error}; ${goplus.error}`)
  }

  return buildAlphaScanReport({
    chain: cfg.name,
    chainId: cfg.chainId,
    address: evmAddr,
    token: rpc.ok ? rpc.data : null,
    market: dex.ok ? dex.data : null,
    security: goplus.ok ? goplus.data : null,
    sources: [
      { name: rpc.name, ok: rpc.ok, ms: rpc.ms, ...(rpc.ok ? {} : { error: rpc.error }) },
      { name: dex.name, ok: dex.ok, ms: dex.ms, ...(dex.ok ? {} : { error: dex.error }) },
      { name: goplus.name, ok: goplus.ok, ms: goplus.ms, ...(goplus.ok ? {} : { error: goplus.error }) },
    ],
  })
}

async function fetchEvmRpcTokenData(address, rpcUrl = BASE_RPC_URL, label = 'Base') {
  const batch = [
    { id: 1, method: 'eth_getCode', params: [address, 'latest'] },
    { id: 2, method: 'eth_call', params: [{ to: address, data: '0x06fdde03' }, 'latest'] }, // name()
    { id: 3, method: 'eth_call', params: [{ to: address, data: '0x95d89b41' }, 'latest'] }, // symbol()
    { id: 4, method: 'eth_call', params: [{ to: address, data: '0x313ce567' }, 'latest'] }, // decimals()
    { id: 5, method: 'eth_call', params: [{ to: address, data: '0x18160ddd' }, 'latest'] }, // totalSupply()
    { id: 6, method: 'eth_call', params: [{ to: address, data: '0x8da5cb5b' }, 'latest'] }, // owner()
  ].map((c) => ({ jsonrpc: '2.0', ...c }))

  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(batch),
    signal: AbortSignal.timeout(9_000),
  })
  if (!res.ok) throw new Error(`${label} RPC HTTP ${res.status}`)
  const arr = await res.json()
  const byId = new Map((Array.isArray(arr) ? arr : [arr]).map((r) => [r.id, r]))
  const ok = (id) => {
    const r = byId.get(id)
    return r && !r.error && typeof r.result === 'string' ? r.result : null
  }

  const code = ok(1) || '0x'
  const isContract = strip0x(code).length > 0
  return {
    isContract,
    bytecodeBytes: Math.floor(strip0x(code).length / 2),
    name: decodeAbiString(ok(2)),
    symbol: decodeAbiString(ok(3)),
    decimals: ok(4) !== null ? Number(decodeAbiUint(ok(4))) : null,
    totalSupplyRaw: ok(5) !== null ? decodeAbiUint(ok(5)).toString() : null,
    owner: decodeAbiAddress(ok(6)),
  }
}

async function fetchDexScreenerTokenData(address, dexChainId = 'base') {
  const res = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(address)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`DexScreener HTTP ${res.status}`)
  const json = await res.json()
  const pairs = (json.pairs || [])
    .filter((p) => p.chainId === dexChainId)
    .sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))

  if (pairs.length === 0) {
    return { listed: false, pairCount: 0 }
  }

  const oldestMs = Math.min(
    ...pairs.map((p) => Number(p.pairCreatedAt || Date.now())).filter((n) => n > 0)
  )
  const txns24h = pairs.reduce(
    (acc, p) => {
      acc.buys += Number(p.txns?.h24?.buys || 0)
      acc.sells += Number(p.txns?.h24?.sells || 0)
      return acc
    },
    { buys: 0, sells: 0 }
  )
  const txns1h = pairs.reduce(
    (acc, p) => {
      acc.buys += Number(p.txns?.h1?.buys || 0)
      acc.sells += Number(p.txns?.h1?.sells || 0)
      return acc
    },
    { buys: 0, sells: 0 }
  )

  return {
    listed: true,
    pairCount: pairs.length,
    dexes: [...new Set(pairs.map((p) => p.dexId))],
    baseTokenName: pairs[0].baseToken?.name || null,
    baseTokenSymbol: pairs[0].baseToken?.symbol || null,
    priceUsd: pairs[0].priceUsd ? Number(pairs[0].priceUsd) : null,
    fdvUsd: pairs[0].fdv ? Number(pairs[0].fdv) : null,
    priceChange: pairs[0].priceChange || null,
    liquidityUsd: Math.round(
      pairs.reduce((s, p) => s + Number(p.liquidity?.usd || 0), 0) * 100
    ) / 100,
    volume1hUsd: Math.round(
      pairs.reduce((s, p) => s + Number(p.volume?.h1 || 0), 0) * 100
    ) / 100,
    volume24hUsd: Math.round(
      pairs.reduce((s, p) => s + Number(p.volume?.h24 || 0), 0) * 100
    ) / 100,
    txns1h,
    txns24h,
    oldestPairAgeDays: Math.round(((Date.now() - oldestMs) / 86_400_000) * 10) / 10,
    topPairs: pairs.slice(0, 5).map((p) => ({
      dexId: p.dexId,
      pairAddress: p.pairAddress,
      liquidityUsd: p.liquidity?.usd ?? null,
      priceUsd: p.priceUsd ? Number(p.priceUsd) : null,
      pairUrl: p.url || null,
    })),
  }
}

async function fetchGoPlusTokenSecurity(address, chainId = BASE_CHAIN_ID) {
  const res = await fetch(
    `https://api.gopluslabs.io/api/v1/token_security/${chainId}?contract_addresses=${address}`,
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
  )
  if (!res.ok) throw new Error(`GoPlus HTTP ${res.status}`)
  const json = await res.json()
  const g = json?.result?.[address]
  if (!g) return { scanned: false }

  const flag = (k) => String(g[k] ?? '0') === '1'
  const pct = (k) => {
    const v = g[k]
    if (v === undefined || v === null || v === '') return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  const holderPcts = (Array.isArray(g.holders) ? g.holders : [])
    .map((h) => Number(h.percent || 0))
    .sort((a, b) => b - a)

  return {
    scanned: true,
    isHoneypot: flag('is_honeypot'),
    honeypotWithSameCreator: flag('honeypot_with_same_creator'),
    cannotSellAll: flag('cannot_sell_all'),
    cannotBuy: flag('cannot_buy'),
    buyTaxPct: pct('buy_tax'),
    sellTaxPct: pct('sell_tax'),
    isOpenSource: flag('is_open_source'),
    isProxy: flag('is_proxy'),
    isMintable: flag('is_mintable'),
    isBlacklisted: flag('is_blacklisted'),
    isWhitelisted: flag('is_whitelisted'),
    hiddenOwner: flag('hidden_owner'),
    canTakeBackOwnership: flag('can_take_back_ownership'),
    ownerChangeBalance: flag('owner_change_balance'),
    transferPausable: flag('transfer_pausable'),
    slippageModifiable: flag('slippage_modifiable') || flag('personal_slippage_modifiable'),
    antiWhaleModifiable: flag('anti_whale_modifiable'),
    tradingCooldown: flag('trading_cooldown'),
    ownerAddress: g.owner_address || null,
    creatorAddress: g.creator_address || null,
    holderCount: g.holder_count ? Number(g.holder_count) : null,
    top10HolderPct:
      holderPcts.length > 0
        ? Math.round(holderPcts.slice(0, 10).reduce((s, p) => s + p, 0) * 1000) / 1000
        : null,
    lpHolderCount: g.lp_holder_count ? Number(g.lp_holder_count) : null,
    inDex: flag('is_in_dex'),
  }
}

async function fetchSolanaGoPlusSecurity(address) {
  const res = await fetch(
    `https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=${encodeURIComponent(address)}`,
    { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) }
  )
  if (!res.ok) throw new Error(`GoPlus Solana HTTP ${res.status}`)
  const json = await res.json()
  const g = json?.result?.[address]
  if (!g) return { scanned: false }

  const active = (obj) => String(obj?.status ?? obj ?? '0') === '1'
  const holderPcts = (Array.isArray(g.holders) ? g.holders : [])
    .map((h) => Number(h.percent || 0))
    .sort((a, b) => b - a)

  return {
    scanned: true,
    tokenName: g.metadata?.name || null,
    tokenSymbol: g.metadata?.symbol || null,
    isMintable: active(g.mintable),
    isFreezable: active(g.freezable),
    isClosable: active(g.closable),
    metadataMutable: active(g.metadata_mutable),
    holderCount: g.holder_count ? Number(g.holder_count) : null,
    top10HolderPct:
      holderPcts.length > 0
        ? Math.round(holderPcts.slice(0, 10).reduce((s, p) => s + p, 0) * 1000) / 1000
        : null,
    inDex: Array.isArray(g.dex) && g.dex.length > 0,
  }
}

function strip0x(h) {
  return String(h || '').replace(/^0x/i, '')
}

function decodeAbiUint(hex) {
  const h = strip0x(hex)
  if (!h) return 0n
  try {
    return BigInt(`0x${h}`)
  } catch {
    return 0n
  }
}

function decodeAbiAddress(hex) {
  const h = strip0x(hex)
  if (h.length < 40) return null
  const addr = `0x${h.slice(-40).toLowerCase()}`
  return /^0x0{40}$/.test(addr) ? null : addr
}

function decodeAbiString(hex) {
  const h = strip0x(hex)
  if (!h) return null
  try {
    // bytes32 return (fixed 32-byte word — used by some older token contracts)
    if (h.length <= 64) {
      const bytes = Buffer.from(h.padEnd(64, '0').slice(0, 64), 'hex')
      const end = bytes.indexOf(0)
      return bytes.subarray(0, end === -1 ? 32 : end).toString('utf8') || null
    }
    // Dynamic ABI string: word0 = byte offset, word@offset = length, then UTF-8 bytes
    const offset = Number(BigInt(`0x${h.slice(0, 64)}`)) * 2
    const len = Number(BigInt(`0x${h.slice(offset, offset + 64)}`))
    if (!Number.isFinite(len) || len < 0 || len > 4096) return null
    const raw = h.slice(offset + 64, offset + 64 + len * 2)
    return Buffer.from(raw, 'hex').toString('utf8') || null
  } catch {
    return null
  }
}

/**
 * Merge normalized source payloads + compute a 0-100 heuristic risk score.
 * Pure function (offline-testable).
 */
export function buildTokenReport({ address, token, market, security, sources, chain = 'base', chainId = BASE_CHAIN_ID }) {
  const flags = []
  const addFlag = (code, points, detail) =>
    flags.push({
      code,
      points,
      severity:
        points >= 40 ? 'critical' : points >= 15 ? 'high' : points >= 8 ? 'medium' : points >= 0 ? 'low' : 'info',
      detail,
    })

  if (token && token.isContract === false) {
    addFlag('not_a_contract', 90, 'Address holds no contract bytecode (EOA or self-destructed)')
  }
  if (security?.isHoneypot) addFlag('honeypot_detected', 100, 'GoPlus: sell simulation failed — likely honeypot')
  if (security?.cannotSellAll) addFlag('cannot_sell_all', 60, 'Holders cannot sell entire balance')
  if (security?.honeypotWithSameCreator) addFlag('same_creator_honeypot', 40, 'Creator linked to prior honeypot contracts')
  if (security?.cannotBuy) addFlag('cannot_buy', 25, 'Contract blocks buys')
  if (security?.ownerChangeBalance) addFlag('owner_can_change_balance', 40, 'Owner can arbitrarily modify balances')
  if (security?.sellTaxPct != null) {
    if (security.sellTaxPct > 0.25) addFlag('extreme_sell_tax', 35, `Sell tax ${pct100(security.sellTaxPct)}`)
    else if (security.sellTaxPct > 0.10) addFlag('high_sell_tax', 25, `Sell tax ${pct100(security.sellTaxPct)}`)
    else if (security.sellTaxPct > 0.05) addFlag('elevated_sell_tax', 15, `Sell tax ${pct100(security.sellTaxPct)}`)
    else if (security.sellTaxPct > 0) addFlag('sell_tax', 5, `Sell tax ${pct100(security.sellTaxPct)}`)
  }
  if (security?.buyTaxPct != null && security.buyTaxPct > 0.05) {
    addFlag('high_buy_tax', 12, `Buy tax ${pct100(security.buyTaxPct)}`)
  }
  if (security?.hiddenOwner) addFlag('hidden_owner', 15, 'Contract owner address is hidden')
  if (security?.canTakeBackOwnership) addFlag('ownership_recoverable', 15, 'Owner can reclaim renounced ownership')
  if (security?.isMintable) addFlag('mintable_supply', chain === 'solana' ? 25 : 10, 'Supply mint authority active')
  if (security?.isFreezable) addFlag('freeze_authority', 30, 'Solana freeze authority can lock token accounts')
  if (security?.isClosable) addFlag('close_authority', 20, 'Token close authority active')
  if (security?.metadataMutable) addFlag('mutable_metadata', 5, 'Token metadata is mutable')
  if (security?.isBlacklisted) addFlag('blacklist_function', 10, 'Contract can blacklist addresses')
  if (security?.transferPausable) addFlag('transfer_pausable', 10, 'Transfers can be paused by owner')
  if (security?.slippageModifiable) addFlag('tax_modifiable', 12, 'Buy/sell tax can be changed after launch')
  if (security?.isProxy) addFlag('proxy_contract', 5, 'Upgradeable proxy — logic can change')
  if (security && security.isOpenSource === false && chain !== 'solana') addFlag('closed_source', 10, 'Contract source not verified')
  if (market) {
    if (market.listed === false) addFlag('no_dex_listing', 20, `No ${chain} DEX pairs found on DexScreener`)
    else if ((market.liquidityUsd ?? 0) < 10_000) {
      addFlag('thin_liquidity', 15, `Total DEX liquidity only $${Math.round(market.liquidityUsd ?? 0)}`)
    } else if ((market.liquidityUsd ?? 0) < 50_000) {
      addFlag('low_liquidity', 8, `Total DEX liquidity $${Math.round(market.liquidityUsd ?? 0)}`)
    }
  }
  if (security?.top10HolderPct != null) {
    if (security.top10HolderPct > 0.5) addFlag('concentrated_holders', 15, `Top-10 holders own ${Math.round(security.top10HolderPct * 100)}%`)
    else if (security.top10HolderPct > 0.3) addFlag('holder_concentration', 8, `Top-10 holders own ${Math.round(security.top10HolderPct * 100)}%`)
  }
  if (security && chain !== 'solana' && !security.ownerAddress) {
    flags.push({ code: 'ownership_renounced', points: -5, severity: 'info', detail: 'Owner address is zero — ownership renounced' })
  }
  if (chain === 'solana' && security?.scanned && !security.isMintable && !security.isFreezable) {
    flags.push({ code: 'authorities_revoked', points: -5, severity: 'info', detail: 'Solana mint & freeze authorities revoked' })
  }

  const riskScore = Math.max(0, Math.min(100, flags.reduce((s, f) => s + f.points, 0)))
  const riskLevel = riskScore >= 70 ? 'critical' : riskScore >= 40 ? 'high' : riskScore >= 20 ? 'medium' : 'low'

  return {
    chain,
    chainId,
    address,
    token: token
      ? {
          isContract: token.isContract,
          bytecodeBytes: token.bytecodeBytes ?? null,
          name: token.name || market?.baseTokenName || null,
          symbol: token.symbol || market?.baseTokenSymbol || null,
          decimals: token.decimals ?? null,
          totalSupplyRaw: token.totalSupplyRaw ?? null,
          owner: token.owner ?? null,
        }
      : null,
    market: market || null,
    security: security || null,
    riskScore,
    riskLevel,
    flags,
    sources,
    fetchedUtc: new Date().toISOString(),
  }
}

/**
 * Pure multi-chain alpha + safety intelligence synthesizer (`chain.alpha_scan`).
 */
export function buildAlphaScanReport({ chain = 'base', chainId = BASE_CHAIN_ID, address, token, market, security, sources = [] }) {
  const baseReport = buildTokenReport({ chain, chainId, address, token, market, security, sources })
  const safetyScore = Math.max(0, Math.min(100, 100 - baseReport.riskScore))

  const liq = Number(market?.liquidityUsd || 0)
  const vol24 = Number(market?.volume24hUsd || 0)
  const buys24 = Number(market?.txns24h?.buys || 0)
  const sells24 = Number(market?.txns24h?.sells || 0)
  const turnover = liq > 0 ? vol24 / liq : 0
  const buyRatio = buys24 + sells24 > 0 ? buys24 / (buys24 + sells24) : 0.5
  const ageDays = Number(market?.oldestPairAgeDays || 0)

  let momentumScore = 0
  const greenFlags = []
  if (liq >= 250_000) {
    momentumScore += 30
    greenFlags.push(`Deep DEX liquidity ($${Math.round(liq).toLocaleString()})`)
  } else if (liq >= 50_000) {
    momentumScore += 18
    greenFlags.push(`Adequate DEX liquidity ($${Math.round(liq).toLocaleString()})`)
  } else if (liq >= 10_000) {
    momentumScore += 8
  }

  if (turnover >= 1.5) {
    momentumScore += 28
    greenFlags.push(`High 24h volume/liquidity turnover (${turnover.toFixed(2)}x)`)
  } else if (turnover >= 0.4) {
    momentumScore += 18
  } else if (turnover > 0.05) {
    momentumScore += 8
  }

  if (buys24 + sells24 >= 50 && buyRatio >= 0.53) {
    momentumScore += 24
    greenFlags.push(`Net buy flow (${Math.round(buyRatio * 100)}% of ${buys24 + sells24} txns)`)
  } else if (buys24 + sells24 >= 10) {
    momentumScore += 12
  }

  if (ageDays >= 7) {
    momentumScore += 18
    greenFlags.push(`Seasoned pair (${ageDays}d old)`)
  } else if (ageDays >= 1) {
    momentumScore += 8
  }

  momentumScore = Math.max(0, Math.min(100, momentumScore))
  const redFlags = baseReport.flags.filter((f) => f.points > 0)
  if (baseReport.flags.some((f) => f.points < 0)) {
    for (const f of baseReport.flags.filter((x) => x.points < 0)) {
      greenFlags.push(f.detail)
    }
  }

  let alphaVerdict = 'SPECULATIVE'
  if (baseReport.riskScore >= 40 || security?.isHoneypot || security?.cannotSellAll || token?.isContract === false) {
    alphaVerdict = 'AVOID'
  } else if (safetyScore >= 80 && momentumScore >= 60) {
    alphaVerdict = 'HIGH_CONVICTION'
  } else if (safetyScore >= 65 && momentumScore >= 30) {
    alphaVerdict = 'TRADABLE'
  }

  const sym = baseReport.token?.symbol || address.slice(0, 8)
  const summary = `${sym} on ${chain}: verdict=${alphaVerdict}, safety=${safetyScore}/100, momentum=${momentumScore}/100, liq=$${Math.round(liq)}`

  return {
    ...baseReport,
    safetyScore,
    momentumScore,
    alphaVerdict,
    redFlags,
    greenFlags,
    summary,
  }
}

function pct100(frac) {
  return `${Math.round(Number(frac) * 10000) / 100}%`
}

/**
 * Deterministic recursive key-sorted JSON serializer for commitment notarization.
 */
export function canonicalJsonString(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val)
  if (Array.isArray(val)) return `[${val.map((v) => canonicalJsonString(v)).join(',')}]`
  const keys = Object.keys(val).sort()
  return `{${keys
    .filter((k) => val[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJsonString(val[k])}`)
    .join(',')}}`
}

/**
 * Normalize flexible ticker inputs ("BTC", "eth-usd", "SOL/USDT", "SOLUSDT") into venue pairs.
 */
export function normalizeMarketSymbol(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9/-]/g, '')
  if (!cleaned || cleaned.length > 20) {
    throw new Error(`Invalid market symbol: "${raw}"`)
  }
  let base = cleaned
  let quote = 'USD'
  if (cleaned.includes('-') || cleaned.includes('/')) {
    const [b, q] = cleaned.split(/[-/]/)
    base = b
    quote = q === 'USDT' || q === 'USDC' || !q ? 'USD' : q
  } else if (cleaned.endsWith('USDT') && cleaned.length > 4) {
    base = cleaned.slice(0, -4)
    quote = 'USD'
  } else if (cleaned.endsWith('USDC') && cleaned.length > 4) {
    base = cleaned.slice(0, -4)
    quote = 'USD'
  } else if (cleaned.endsWith('USD') && cleaned.length > 3) {
    base = cleaned.slice(0, -3)
    quote = 'USD'
  }
  if (!/^[A-Z0-9]{2,12}$/.test(base)) {
    throw new Error(`Invalid base asset in symbol: "${raw}"`)
  }
  const binanceQuote = quote === 'USD' ? 'USDT' : quote
  return {
    normalized: `${base}-${quote}`,
    base,
    quote,
    binanceSymbol: `${base}${binanceQuote}`,
    coinbaseProduct: `${base}-${quote === 'USDT' ? 'USD' : quote}`,
  }
}

/**
 * US-datacenter-safe (`iad`) multi-venue ticker fanout (`data-api.binance.vision` + Coinbase Exchange).
 */
export async function fetchMultiVenueQuote(rawSymbol) {
  const sym = normalizeMarketSymbol(rawSymbol)

  const [bRes, cRes] = await Promise.all([
    timedSource('binance_vision', async () => {
      const r = await fetch(
        `https://data-api.binance.vision/api/v3/ticker/24hr?symbol=${encodeURIComponent(sym.binanceSymbol)}`,
        { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(6_000) }
      )
      if (!r.ok) throw new Error(`Binance Vision HTTP ${r.status}`)
      const j = await r.json()
      const bid = Number(j.bidPrice)
      const ask = Number(j.askPrice)
      const last = Number(j.lastPrice)
      if (!Number.isFinite(last) || last <= 0) throw new Error('Invalid Binance price')
      return {
        venue: 'binance_vision',
        last,
        bid: bid > 0 ? bid : last,
        ask: ask > 0 ? ask : last,
        change24hPct: Number(j.priceChangePercent || 0),
        volume24hUsd: Number(j.quoteVolume || 0),
      }
    }),
    timedSource('coinbase', async () => {
      const r = await fetch(
        `https://api.exchange.coinbase.com/products/${encodeURIComponent(sym.coinbaseProduct)}/ticker`,
        {
          headers: { Accept: 'application/json', 'User-Agent': 'Switch402-Market/1.0' },
          signal: AbortSignal.timeout(6_000),
        }
      )
      if (!r.ok) throw new Error(`Coinbase HTTP ${r.status}`)
      const j = await r.json()
      const last = Number(j.price)
      const bid = Number(j.bid || last)
      const ask = Number(j.ask || last)
      const volBase = Number(j.volume || 0)
      if (!Number.isFinite(last) || last <= 0) throw new Error('Invalid Coinbase price')
      return {
        venue: 'coinbase',
        last,
        bid,
        ask,
        change24hPct: null,
        volume24hUsd: Math.round(volBase * last * 100) / 100,
      }
    }),
  ])

  const active = [bRes, cRes].filter((x) => x.ok).map((x) => ({ ...x.data, rttMs: x.ms }))
  if (active.length === 0) {
    throw new Error(`No venue quote for ${sym.normalized}: ${bRes.error}; ${cRes.error}`)
  }

  const bestBid = Math.max(...active.map((v) => v.bid))
  const bestAsk = Math.min(...active.map((v) => v.ask))
  const avgMid = active.reduce((s, v) => s + (v.bid + v.ask) / 2, 0) / active.length
  const midUsd = Number(avgMid.toPrecision(8))
  const rawSpread = bestAsk >= bestBid ? bestAsk - bestBid : Math.abs(active[0].ask - active[0].bid)
  const spreadBps = Math.round(((rawSpread / midUsd) * 10_000) * 100) / 100
  const changeSource = active.find((v) => v.change24hPct !== null)

  return {
    symbol: sym.normalized,
    base: sym.base,
    quote: sym.quote,
    midUsd,
    bestBid: Number(bestBid.toPrecision(8)),
    bestAsk: Number(bestAsk.toPrecision(8)),
    spreadBps,
    change24hPct: changeSource ? changeSource.change24hPct : null,
    volume24hUsd: Math.round(active.reduce((s, v) => s + (v.volume24hUsd || 0), 0)),
    venueCount: active.length,
    venues: active,
    fetchedUtc: new Date().toISOString(),
  }
}

export function normalizeCandleInterval(raw) {
  const allowed = new Set(['1m', '5m', '15m', '1h', '4h', '1d'])
  const v = String(raw || '5m').trim().toLowerCase()
  if (!allowed.has(v)) {
    throw new Error(`Unsupported interval "${raw}". Allowed: 1m, 5m, 15m, 1h, 4h, 1d`)
  }
  return v
}

async function fetchMarketCandles(rawSymbol, interval) {
  const sym = normalizeMarketSymbol(rawSymbol)

  try {
    const r = await fetch(
      `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym.binanceSymbol)}&interval=${interval}&limit=60`,
      { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(7_000) }
    )
    if (r.ok) {
      const rows = await r.json()
      if (Array.isArray(rows) && rows.length >= 22) {
        const candles = rows.map((k) => ({
          ts: Number(k[0]),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
        }))
        return { candles, source: 'binance_vision', normalizedSymbol: sym.normalized }
      }
    }
  } catch {
    // Fall back to Coinbase Exchange public candles
  }

  const granMap = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }
  const gran = granMap[interval] || 300
  const cb = await fetch(
    `https://api.exchange.coinbase.com/products/${encodeURIComponent(sym.coinbaseProduct)}/candles?granularity=${gran}`,
    {
      headers: { Accept: 'application/json', 'User-Agent': 'Switch402-Market/1.0' },
      signal: AbortSignal.timeout(7_000),
    }
  )
  if (!cb.ok) {
    throw new Error(`Failed to fetch OHLCV klines for ${sym.normalized} (HTTP ${cb.status})`)
  }
  const cbRows = await cb.json()
  if (!Array.isArray(cbRows) || cbRows.length < 22) {
    throw new Error(`Insufficient candle history for ${sym.normalized}`)
  }
  // Coinbase returns newest-first: [time, low, high, open, close, volume]
  const sorted = cbRows
    .slice(0, 60)
    .reverse()
    .map((k) => ({
      ts: Number(k[0]) * 1000,
      low: Number(k[1]),
      high: Number(k[2]),
      open: Number(k[3]),
      close: Number(k[4]),
      volume: Number(k[5]),
    }))
  return { candles: sorted, source: 'coinbase', normalizedSymbol: sym.normalized }
}

/**
 * Pure deterministic quantitative indicator & signal engine (offline-testable & P2P canary-verifiable).
 */
export function computeTradeSignalFromCandles(rawCandles, meta = {}) {
  if (!Array.isArray(rawCandles) || rawCandles.length < 22) {
    throw new Error('trade.signal requires at least 22 candles')
  }

  const candles = rawCandles.map((c) => {
    if (typeof c === 'number') {
      if (!Number.isFinite(c) || c <= 0) throw new Error('Candle close values must be positive numbers')
      return { open: c, high: c, low: c, close: c, volume: 0 }
    }
    const close = Number(c?.close ?? c?.c)
    if (!Number.isFinite(close) || close <= 0) {
      throw new Error('Each candle object requires a positive numeric "close"')
    }
    return {
      open: Number(c.open ?? c.o ?? close),
      high: Number(c.high ?? c.h ?? close),
      low: Number(c.low ?? c.l ?? close),
      close,
      volume: Number(c.volume ?? c.v ?? 0),
    }
  })

  const closes = candles.map((c) => c.close)
  const price = closes[closes.length - 1]
  const ema9 = calcEma(closes, 9)
  const ema21 = calcEma(closes, 21)
  const rsi14 = calcRsi(closes, 14)
  const atr14 = calcAtr(candles, 14)
  const atr14Pct = (atr14 / price) * 100

  const window20 = closes.slice(-20)
  const sma20 = window20.reduce((s, v) => s + v, 0) / window20.length
  const variance = window20.reduce((s, v) => s + (v - sma20) ** 2, 0) / window20.length
  const std20 = Math.sqrt(variance)
  const upperBand = sma20 + 2 * std20
  const lowerBand = sma20 - 2 * std20
  const bollingerPctB = upperBand > lowerBand ? (price - lowerBand) / (upperBand - lowerBand) : 0.5

  const lookbackIdx = Math.max(0, closes.length - 11)
  const momentum10Pct = ((price - closes[lookbackIdx]) / closes[lookbackIdx]) * 100
  const emaSpreadBps = ((ema9 - ema21) / ema21) * 10_000

  let score = 0
  const rationale = []

  if (emaSpreadBps > 12) {
    score += 1.2
    rationale.push(`EMA9 > EMA21 (+${emaSpreadBps.toFixed(1)} bps bullish trend)`)
  } else if (emaSpreadBps < -12) {
    score -= 1.2
    rationale.push(`EMA9 < EMA21 (${emaSpreadBps.toFixed(1)} bps bearish trend)`)
  }

  if (rsi14 < 30) {
    score += 1.4
    rationale.push(`RSI14 oversold (${rsi14.toFixed(1)} < 30)`)
  } else if (rsi14 > 70) {
    score -= 1.4
    rationale.push(`RSI14 overbought (${rsi14.toFixed(1)} > 70)`)
  } else if (rsi14 >= 54 && emaSpreadBps > 0) {
    score += 0.6
    rationale.push(`Constructive bullish momentum (RSI14 ${rsi14.toFixed(1)})`)
  } else if (rsi14 <= 46 && emaSpreadBps < 0) {
    score -= 0.6
    rationale.push(`Negative momentum confirmation (RSI14 ${rsi14.toFixed(1)})`)
  }

  if (bollingerPctB < 0.08) {
    score += 0.7
    rationale.push(`Price near lower 2-sigma Bollinger band (%B=${bollingerPctB.toFixed(2)})`)
  } else if (bollingerPctB > 0.92) {
    score -= 0.7
    rationale.push(`Price stretched above upper 2-sigma Bollinger band (%B=${bollingerPctB.toFixed(2)})`)
  }

  let regime = 'range'
  if (rsi14 < 30) regime = 'oversold_bounce'
  else if (rsi14 > 70) regime = 'overbought_fade'
  else if (emaSpreadBps > 20) regime = 'trend_up'
  else if (emaSpreadBps < -20) regime = 'trend_down'

  let action = 'hold'
  if (score >= 1.1) action = 'buy'
  else if (score <= -1.1) action = 'sell'

  const confidence = Math.round(Math.min(0.95, Math.max(0.15, Math.abs(score) / 2.8)) * 1000) / 1000
  if (rationale.length === 0) {
    rationale.push('Neutral consolidation inside EMA/RSI equilibrium band')
  }

  return {
    symbol: meta.symbol || 'CUSTOM',
    interval: meta.interval || 'custom',
    source: meta.source || 'deterministic_candles',
    candleCount: candles.length,
    action,
    regime,
    confidence,
    indicators: {
      price: roundSig(price),
      ema9: roundSig(ema9),
      ema21: roundSig(ema21),
      emaSpreadBps: Math.round(emaSpreadBps * 100) / 100,
      rsi14: Math.round(rsi14 * 100) / 100,
      atr14Pct: Math.round(atr14Pct * 1000) / 1000,
      bollingerPctB: Math.round(bollingerPctB * 1000) / 1000,
      momentum10Pct: Math.round(momentum10Pct * 1000) / 1000,
    },
    rationale,
  }
}

function calcEma(values, period) {
  const k = 2 / (period + 1)
  let ema = values.slice(0, period).reduce((s, v) => s + v, 0) / period
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k)
  }
  return ema
}

function calcRsi(values, period = 14) {
  let avgGain = 0
  let avgLoss = 0
  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1]
    if (diff >= 0) avgGain += diff
    else avgLoss -= diff
  }
  avgGain /= period
  avgLoss /= period
  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1]
    const gain = diff > 0 ? diff : 0
    const loss = diff < 0 ? -diff : 0
    avgGain = (avgGain * (period - 1) + gain) / period
    avgLoss = (avgLoss * (period - 1) + loss) / period
  }
  if (avgLoss === 0) return 100
  const rs = avgGain / avgLoss
  return 100 - 100 / (1 + rs)
}

function calcAtr(candles, period = 14) {
  const trs = []
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i]
    const prevClose = candles[i - 1].close
    const tr = Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose))
    trs.push(tr)
  }
  if (trs.length === 0) return 0
  const slice = trs.slice(-period)
  return slice.reduce((s, v) => s + v, 0) / slice.length
}

function roundSig(n) {
  return Number(Number(n).toPrecision(8))
}

const ARB_STOP_WORDS = new Set([
  'will', 'the', 'before', 'after', 'into', 'from', 'with', 'this', 'that', 'what', 'when',
  'more', 'than', 'over', 'under', '2025', '2026', '2027', 'next', 'have', 'does', 'most',
])

function tokenizeTitleWords(str) {
  return new Set(
    String(str || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !ARB_STOP_WORDS.has(w))
  )
}

function jaccardWords(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0
  let inter = 0
  for (const w of setA) {
    if (setB.has(w)) inter += 1
  }
  const union = setA.size + setB.size - inter
  return union > 0 ? inter / union : 0
}

function extractMarketNumbers(title) {
  const matches = String(title || '').toLowerCase().match(/\b(?:20\d{2}|\d+(?:\.\d+)?)\b/g) || []
  return new Set(matches)
}

function hasNumericMismatch(titleA, titleB) {
  const a = extractMarketNumbers(titleA)
  const b = extractMarketNumbers(titleB)
  if (a.size === 0 && b.size === 0) return false
  for (const n of a) if (b.has(n)) return false
  // Numbers are usually strike/year/expiry constraints. If they do not overlap,
  // or only one venue states them, the contracts are not the same underlying bet.
  return true
}

const INVERTING_MARKET_WORDS = new Set([
  'cease', 'ceases', 'stop', 'stops', 'resign', 'resigns', 'resignation', 'removed', 'removal',
  'lose', 'loses', 'loss', 'fail', 'fails', 'failed', 'not', 'never', 'die', 'dies', 'death',
  'assassinated', 'impeached', 'convicted', 'against', 'oppose', 'opposes', 'crash', 'collapse',
])

function hasInvertedMeaning(tokensA, tokensB) {
  let aInv = 0
  let bInv = 0
  for (const w of tokensA) if (INVERTING_MARKET_WORDS.has(w)) aInv += 1
  for (const w of tokensB) if (INVERTING_MARKET_WORDS.has(w)) bInv += 1
  return (aInv === 0) !== (bInv === 0)
}

function buildWeightedTitleComparator(candidates) {
  const df = new Map()
  for (const c of candidates) {
    for (const w of c.tokens || []) df.set(w, (df.get(w) || 0) + 1)
  }
  const total = Math.max(candidates.length, 1)
  const weight = (w) => Math.log((total + 1) / ((df.get(w) || 0) + 1)) + 1
  const weightSum = (tokens) => {
    let sum = 0
    for (const w of tokens || []) sum += weight(w)
    return sum
  }
  const rareDfCeiling = Math.max(2, Math.floor(total * 0.025))

  return function compareWeightedTitles(a, b) {
    const union = new Set([...(a.tokens || []), ...(b.tokens || [])])
    let unionWeight = 0
    let intersectionWeight = 0
    let rareIntersectionWeight = 0
    for (const w of union) {
      const wt = weight(w)
      unionWeight += wt
      if (a.tokens.has(w) && b.tokens.has(w)) {
        intersectionWeight += wt
        if ((df.get(w) || 0) <= rareDfCeiling) rareIntersectionWeight += wt
      }
    }
    if (unionWeight <= 0 || intersectionWeight <= 0) return { score: 0, rareIntersectionWeight }
    const aWeight = weightSum(a.tokens)
    const bWeight = weightSum(b.tokens)
    const jaccard = intersectionWeight / unionWeight
    const containment = intersectionWeight / Math.max(Math.min(aWeight, bWeight), 0.000001)
    return {
      score: Math.max(jaccard, containment * 0.9),
      rareIntersectionWeight,
    }
  }
}

function parsePolymarketYesPrice(market) {
  try {
    const prices =
      typeof market?.outcomePrices === 'string'
        ? JSON.parse(market.outcomePrices)
        : market?.outcomePrices
    if (Array.isArray(prices) && prices.length > 0) {
      const p = Number(prices[0])
      if (Number.isFinite(p) && p >= 0 && p <= 1) return p
    }
  } catch {
    // ignore malformed outcomePrices
  }
  const bid = Number(market?.bestBid)
  const ask = Number(market?.bestAsk)
  if (Number.isFinite(bid) && Number.isFinite(ask) && bid >= 0 && ask > 0) {
    return (bid + ask) / 2
  }
  return null
}

function parsePolymarketOrderbook(market) {
  const bestBid = Number(market?.bestBid)
  const bestAsk = Number(market?.bestAsk)
  const acceptingOrders =
    market?.acceptingOrders !== false && market?.active !== false && market?.enableOrderBook !== false
  const rawSpread = Number(market?.spread)
  const spread =
    Number.isFinite(rawSpread) && rawSpread >= 0
      ? rawSpread
      : Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestAsk >= bestBid
        ? bestAsk - bestBid
        : null
  const spreadBps = spread !== null ? Math.round(spread * 10_000) : null
  const hasValidQuotes =
    acceptingOrders &&
    Number.isFinite(bestBid) &&
    Number.isFinite(bestAsk) &&
    bestBid >= 0.03 &&
    bestAsk <= 0.97 &&
    bestAsk > bestBid
  return {
    acceptingOrders,
    bestBid: Number.isFinite(bestBid) ? bestBid : null,
    bestAsk: Number.isFinite(bestAsk) ? bestAsk : null,
    midYesProb:
      Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestAsk > bestBid
        ? (bestBid + bestAsk) / 2
        : null,
    spreadBps,
    hasValidQuotes,
    hasRealisticMarketMakingSpread:
      hasValidQuotes && spreadBps !== null && spreadBps >= 50 && spreadBps <= 1500,
  }
}

function polymarketEventUrl(slug) {
  return slug ? `https://polymarket.com/event/${encodeURIComponent(slug)}` : 'https://polymarket.com'
}

function kalshiMarketUrl(ticker) {
  return ticker ? `https://kalshi.com/markets/${encodeURIComponent(ticker)}` : 'https://kalshi.com/markets'
}

function toUnitIntervalPrice(primary, legacyCents) {
  const direct = Number(primary)
  if (Number.isFinite(direct)) return direct
  const cents = Number(legacyCents)
  if (Number.isFinite(cents)) return cents / 100
  return NaN
}

function isTradableQuoteBidAsk(bid, ask) {
  return (
    Number.isFinite(bid) &&
    Number.isFinite(ask) &&
    bid >= 0.03 &&
    ask <= 0.97 &&
    ask > bid
  )
}

function normalizeCrossVenueCandidate(base) {
  return {
    venue: base.venue,
    title: String(base.title || ''),
    eventTitle: String(base.eventTitle || base.title || ''),
    ticker: base.ticker || null,
    slug: base.slug || null,
    url: base.url || null,
    yesProb: base.yesProb,
    volume24hUsd: Math.round(Number(base.volume24hUsd || 0)),
    liquidityUsd: Math.round(Number(base.liquidityUsd || 0)),
    tokens: tokenizeTitleWords(`${base.eventTitle || ''} ${base.title || ''}`),
  }
}

/**
 * Pure offline-testable prediction market arbitrage & spread aggregator (`Polymarket` + `Kalshi` + `Manifold`).
 */
export function buildPredictionArbScan({
  polymarketEvents = [],
  kalshiEvents = [],
  manifoldMarkets = [],
  query = '',
  minVolume24hUsd = 5000,
  minLiquidityUsd = 2000,
  limit = 15,
  includePlayMoney = false,
  sources = [],
}) {
  const qLower = String(query || '').trim().toLowerCase()
  const maxItems = Math.min(Math.max(Number(limit || 15), 1), 30)
  const minVol = Math.max(Number(minVolume24hUsd ?? 5000), 0)
  const minLiq = Math.max(Number(minLiquidityUsd ?? 2000), 0)

  const multiOutcomeArbs = []
  const wideSpreadOpportunities = []
  const binaryCandidates = []
  const topMarkets = []

  for (const ev of polymarketEvents || []) {
    const evTitle = String(ev?.title || '')
    const evSlug = String(ev?.slug || '')
    const evVol24 = Number(ev?.volume24hr || 0)
    const markets = Array.isArray(ev?.markets) ? ev.markets : []
    const evMatchesQuery =
      !qLower || evTitle.toLowerCase().includes(qLower) || evSlug.toLowerCase().includes(qLower)
    const evUrl = polymarketEventUrl(evSlug)

    // 1. Multi-outcome Dutch-book sum deviation (negRisk mutually exclusive events).
    // Non-orderbook / stopped markets are excluded so resolved CS2-style resting ghosts cannot poison the sum.
    if (ev?.negRisk && markets.length >= 2 && evVol24 >= minVol && evMatchesQuery) {
      let sumYes = 0
      let validCount = 0
      for (const m of markets) {
        const ob = parsePolymarketOrderbook(m)
        if (m?.closed || !ob.acceptingOrders) continue
        const p = ob.hasValidQuotes && ob.midYesProb !== null ? ob.midYesProb : parsePolymarketYesPrice(m)
        if (p !== null && p > 0 && p < 1) {
          sumYes += p
          validCount += 1
        }
      }
      if (validCount >= 2 && sumYes > 0.2 && sumYes < 2.5) {
        const deviationBps = Math.round((sumYes - 1) * 10_000)
        const action =
          sumYes < 0.995
            ? 'underround_buy_all_yes'
            : sumYes > 1.02
              ? 'overround_overpriced'
              : 'efficient'
        if (action !== 'efficient') {
          multiOutcomeArbs.push({
            venue: 'polymarket',
            title: evTitle,
            slug: evSlug,
            url: evUrl,
            outcomesCount: validCount,
            sumYesProb: Math.round(sumYes * 10_000) / 10_000,
            deviationBps,
            edgePct: Math.round(Math.abs(1 - sumYes) * 10_000) / 100,
            action,
            actionLabel: action === 'underround_buy_all_yes' ? 'BUY ALL YES' : 'FADE / SELL OVERPRICED SLATE',
            volume24hUsd: Math.round(evVol24),
          })
        }
      }
    }

    for (const m of markets) {
      if (m?.closed) continue
      const question = String(m?.question || evTitle)
      const slug = String(m?.slug || evSlug)
      const matchesQ =
        !qLower ||
        question.toLowerCase().includes(qLower) ||
        evMatchesQuery ||
        slug.toLowerCase().includes(qLower)
      if (!matchesQ) continue

      const ob = parsePolymarketOrderbook(m)
      const fallbackYesProb = parsePolymarketYesPrice(m)
      const yesProb = ob.hasValidQuotes && ob.midYesProb !== null ? ob.midYesProb : fallbackYesProb
      if (yesProb === null) continue
      const vol24 = Number(m?.volume24hr ?? evVol24 ?? 0)
      const liqUsd = Number(m?.liquidityNum ?? ev?.liquidity ?? 0)
      const marketUrl = polymarketEventUrl(slug || evSlug)

      if (vol24 >= minVol && liqUsd >= minLiq) {
        if (ob.hasRealisticMarketMakingSpread) {
          wideSpreadOpportunities.push({
            venue: 'polymarket',
            question,
            slug,
            url: marketUrl,
            yesProb: Math.round(yesProb * 10_000) / 10_000,
            bestBid: ob.bestBid,
            bestAsk: ob.bestAsk,
            spreadBps: ob.spreadBps,
            liquidityUsd: Math.round(liqUsd),
            volume24hUsd: Math.round(vol24),
          })
        }
        binaryCandidates.push(
          normalizeCrossVenueCandidate({
            venue: 'polymarket',
            title: question,
            eventTitle: evTitle,
            slug,
            url: marketUrl,
            yesProb,
            volume24hUsd: vol24,
            liquidityUsd: liqUsd,
          })
        )
      }

      if (vol24 > 0) {
        topMarkets.push({
          venue: 'polymarket',
          question,
          url: marketUrl,
          yesProb: Math.round(yesProb * 10_000) / 10_000,
          spreadBps: ob.spreadBps,
          volume24hUsd: Math.round(vol24),
        })
      }
    }
  }

  // 2. Normalize Kalshi markets. Both nested event responses and direct /markets rows are supported.
  const kalshiCandidates = []
  const pushKalshiMarket = (km, kevTitle = '') => {
    const kmTitle = String(km?.title || km?.yes_sub_title || kevTitle)
    if (!kmTitle) return
    if (qLower && !kmTitle.toLowerCase().includes(qLower) && !String(kevTitle).toLowerCase().includes(qLower)) return
    const yesBid = toUnitIntervalPrice(km?.yes_bid_dollars, km?.yes_bid)
    const yesAsk = toUnitIntervalPrice(km?.yes_ask_dollars, km?.yes_ask)
    if (!isTradableQuoteBidAsk(yesBid, yesAsk)) return
    const yesMid = (yesBid + yesAsk) / 2
    const volume24h = Number(km?.volume_24h_fp ?? km?.volume_24h ?? km?.volume24h ?? 0)
    kalshiCandidates.push(
      normalizeCrossVenueCandidate({
        venue: 'kalshi',
        ticker: km.ticker,
        title: kmTitle,
        eventTitle: kevTitle || kmTitle,
        url: kalshiMarketUrl(km.ticker),
        yesProb: yesMid,
        volume24hUsd: volume24h,
        liquidityUsd: Number(km?.open_interest_fp ?? km?.liquidity ?? 0),
      })
    )
  }
  for (const kev of kalshiEvents || []) {
    const kevTitle = String(kev?.title || '')
    if (Array.isArray(kev?.markets)) {
      for (const km of kev.markets) pushKalshiMarket(km, kevTitle)
    } else if (kev?.ticker) {
      pushKalshiMarket(kev, kevTitle || kev?.event_ticker || '')
    }
  }

  // 3. Normalize Manifold binary markets only when includePlayMoney is explicitly requested.
  const manifoldCandidates = []
  if (includePlayMoney) {
    for (const mm of manifoldMarkets || []) {
      const title = String(mm?.question || '')
      if (!title) continue
      if (qLower && !title.toLowerCase().includes(qLower) && !String(mm?.slug || '').toLowerCase().includes(qLower)) continue
      if (String(mm?.outcomeType || '').toUpperCase() !== 'BINARY' || mm?.isResolved) continue
      const prob = Number(mm?.probability)
      if (!Number.isFinite(prob) || prob <= 0 || prob >= 1) continue
      manifoldCandidates.push(
        normalizeCrossVenueCandidate({
          venue: 'manifold',
          title,
          eventTitle: title,
          slug: mm.slug,
          url: mm.url || (mm.slug ? `https://manifold.markets/${mm.creatorUsername || 'Manifold'}/${mm.slug}` : 'https://manifold.markets'),
          yesProb: prob,
          volume24hUsd: Number(mm?.volume24Hours || 0),
          liquidityUsd: Number(mm?.totalLiquidity || 0),
        })
      )
    }
  }

  // Extract capitalized multi-letter proper-noun tokens (excluding sentence-start question words)
  // so distinct people/teams in otherwise identical templates ("Will Marine Tondelier win..." vs
  // "Will Marine Le Pen win...") never false-match as cross-venue arbitrage.
  const extractEntityTokens = (rawTitle) => {
    const ignore = new Set([
      'will', 'does', 'did', 'can', 'could', 'would', 'should', 'what', 'when', 'where', 'who',
      'which', 'the', 'before', 'after', 'by', 'in', 'on', 'at', 'of', 'to', 'for', 'and', 'or',
      'yes', 'no', 'win', 'wins', 'president', 'presidential', 'election', 'championship', 'cup',
      'league', 'season', 'january', 'february', 'march', 'april', 'may', 'june', 'july',
      'august', 'september', 'october', 'november', 'december', 'usd', 'fed', 'rate', 'rates',
    ])
    const words = String(rawTitle || '').match(/\b[A-Z][a-zA-Z]{2,}\b/g) || []
    return new Set(words.map((w) => w.toLowerCase()).filter((w) => !ignore.has(w)))
  }
  const hasDistinctEntityConflict = (titleA, titleB) => {
    const entA = extractEntityTokens(titleA)
    const entB = extractEntityTokens(titleB)
    if (entA.size === 0 || entB.size === 0) return false
    const onlyA = [...entA].filter((x) => !entB.has(x))
    const onlyB = [...entB].filter((x) => !entA.has(x))
    return onlyA.length > 0 && onlyB.length > 0
  }

  // 4. Match similar binary questions across distinct real-money venue pairs. DF-weighted token
  // similarity suppresses generic shared wording while numeric/polarity/entity guards prevent
  // inverse, different-strike, or different-candidate contracts from showing as arbitrage.
  const allCandidates = [...binaryCandidates, ...kalshiCandidates, ...manifoldCandidates]
  const compareTitles = buildWeightedTitleComparator(allCandidates)
  const crossVenueMatches = []
  for (let i = 0; i < allCandidates.length; i++) {
    for (let j = i + 1; j < allCandidates.length; j++) {
      const a = allCandidates[i]
      const b = allCandidates[j]
      if (!a || !b || a.venue === b.venue) continue
      if (hasNumericMismatch(a.title, b.title) || hasInvertedMeaning(a.tokens, b.tokens)) continue
      if (hasDistinctEntityConflict(a.title, b.title)) continue
      const weighted = compareTitles(a, b)
      const sim = weighted.score
      if (sim < 0.78) continue
      if (sim < 0.9 && weighted.rareIntersectionWeight <= 0) continue
      const diffBps = Math.round((a.yesProb - b.yesProb) * 10_000)
      const lower = diffBps > 0 ? b : a
      const higher = diffBps > 0 ? a : b
      const pm = a.venue === 'polymarket' ? a : b.venue === 'polymarket' ? b : null
      const km = a.venue === 'kalshi' ? a : b.venue === 'kalshi' ? b : null
      crossVenueMatches.push({
        similarity: Math.round(sim * 1000) / 1000,
        venueA: a.venue,
        venueB: b.venue,
        marketA: a.title,
        marketB: b.title,
        yesProbA: Math.round(a.yesProb * 10_000) / 10_000,
        yesProbB: Math.round(b.yesProb * 10_000) / 10_000,
        urlA: a.url,
        urlB: b.url,
        crossVenueEdgeBps: Math.abs(diffBps),
        buyLowerVenue: diffBps === 0 ? 'parity' : `${lower.venue}_yes`,
        detail: `${lower.venue} YES ${(lower.yesProb * 100).toFixed(1)}% vs ${higher.venue} YES ${(higher.yesProb * 100).toFixed(1)}%`,
        ...(pm
          ? {
              polymarketQuestion: pm.title,
              polymarketYesProb: Math.round(pm.yesProb * 10_000) / 10_000,
              polymarketUrl: pm.url,
            }
          : {}),
        ...(km
          ? {
              kalshiTicker: km.ticker,
              kalshiTitle: km.title,
              kalshiYesMid: Math.round(km.yesProb * 10_000) / 10_000,
              kalshiUrl: km.url,
            }
          : {}),
      })
    }
  }

  multiOutcomeArbs.sort((a, b) => Math.abs(b.deviationBps) - Math.abs(a.deviationBps))
  wideSpreadOpportunities.sort((a, b) => b.spreadBps - a.spreadBps)
  crossVenueMatches.sort((a, b) => b.crossVenueEdgeBps - a.crossVenueEdgeBps)
  topMarkets.sort((a, b) => b.volume24hUsd - a.volume24hUsd)

  return {
    query: query || null,
    scannedPolymarketEvents: (polymarketEvents || []).length,
    scannedKalshiEvents: (kalshiEvents || []).length,
    scannedKalshiMarkets: (kalshiEvents || []).length,
    scannedManifoldMarkets: (manifoldMarkets || []).length,
    multiOutcomeArbs: multiOutcomeArbs.slice(0, maxItems),
    crossVenueMatches: crossVenueMatches.slice(0, maxItems),
    wideSpreadOpportunities: wideSpreadOpportunities.slice(0, maxItems),
    topMarkets: topMarkets.slice(0, maxItems),
    sources,
    fetchedUtc: new Date().toISOString(),
  }
}

async function fetchKalshiOpenMarkets({ maxPages = 1, pageLimit = 100 } = {}) {
  const markets = []
  let cursor = ''
  for (let page = 0; page < maxPages; page++) {
    const qs = new URLSearchParams({ status: 'open', limit: String(pageLimit), mve_filter: 'exclude' })
    if (cursor) qs.set('cursor', cursor)
    let r = await fetch(`https://external-api.kalshi.com/trade-api/v2/markets?${qs.toString()}`, {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'Switch406-ArbScanner/1.0 (+https://switch406.com)',
      },
      signal: AbortSignal.timeout(8_000),
    })
    if (!r.ok) {
      const err = new Error(`Kalshi HTTP ${r.status}`)
      err.status = r.status
      throw err
    }
    const data = await r.json()
    const batch = Array.isArray(data?.markets) ? data.markets : []
    markets.push(...batch)
    cursor = String(data?.cursor || '')
    if (!cursor || batch.length === 0) break
  }
  return markets
}

let polymarketEventsCache = null
let polymarketInFlight = null
let kalshiOpenMarketsCache = null
let kalshiInFlight = null
let kalshiCooldownUntilMs = 0

const POLYMARKET_FRESH_TTL_MS = 60_000
const KALSHI_FRESH_TTL_MS = 90_000

/**
 * Fetch live prediction markets from Polymarket Gamma API + Kalshi public API (plus optional Manifold play-money).
 * Uses fresh TTL caches + single-flight coalescing so high agent concurrency never stampedes upstream APIs into 429s.
 */
export async function fetchPredictionArbScan(input = {}) {
  const includePlayMoney = Boolean(input.includePlayMoney)
  let kalshiStale = false
  let polymarketCached = false
  let kalshiCached = false

  const tasks = [
    timedSource('polymarket', async () => {
      if (polymarketEventsCache && Date.now() - polymarketEventsCache.fetchedAtMs < POLYMARKET_FRESH_TTL_MS) {
        polymarketCached = true
        return polymarketEventsCache.events
      }
      if (!polymarketInFlight) {
        polymarketInFlight = (async () => {
          const r = await fetch(
            'https://gamma-api.polymarket.com/events?active=true&closed=false&limit=40&order=volume24hr&ascending=false',
            {
              headers: {
                Accept: 'application/json',
                'User-Agent': 'Switch406-ArbScanner/1.0 (+https://switch406.com)',
              },
              signal: AbortSignal.timeout(10_000),
            }
          )
          if (!r.ok) throw new Error(`Polymarket HTTP ${r.status}`)
          const data = await r.json()
          const events = Array.isArray(data) ? data : []
          polymarketEventsCache = { events, fetchedAtMs: Date.now() }
          return events
        })().finally(() => {
          polymarketInFlight = null
        })
      }
      return polymarketInFlight
    }),
    timedSource('kalshi', async () => {
      if (kalshiOpenMarketsCache && Date.now() - kalshiOpenMarketsCache.fetchedAtMs < KALSHI_FRESH_TTL_MS) {
        kalshiCached = true
        return kalshiOpenMarketsCache.markets
      }
      if (Date.now() < kalshiCooldownUntilMs) {
        if (kalshiOpenMarketsCache && Date.now() - kalshiOpenMarketsCache.fetchedAtMs < 30 * 60_000) {
          kalshiStale = true
          return kalshiOpenMarketsCache.markets
        }
        throw new Error('Kalshi HTTP 429 cooldown')
      }
      if (!kalshiInFlight) {
        kalshiInFlight = (async () => {
          try {
            const markets = await fetchKalshiOpenMarkets({ maxPages: 1, pageLimit: 100 })
            kalshiOpenMarketsCache = { markets, fetchedAtMs: Date.now() }
            return markets
          } catch (err) {
            if (Number(err?.status) === 429 || /HTTP 429/.test(String(err?.message || ''))) {
              kalshiCooldownUntilMs = Date.now() + 10 * 60_000
            }
            if (kalshiOpenMarketsCache && Date.now() - kalshiOpenMarketsCache.fetchedAtMs < 30 * 60_000) {
              kalshiStale = true
              return kalshiOpenMarketsCache.markets
            }
            throw err
          }
        })().finally(() => {
          kalshiInFlight = null
        })
      }
      return kalshiInFlight
    }),
  ]

  if (includePlayMoney) {
    tasks.push(
      timedSource('manifold', async () => {
        const r = await fetch('https://api.manifold.markets/v0/search-markets?sort=24-hour-vol&filter=open&contractType=BINARY&limit=100&term=', {
          headers: {
            Accept: 'application/json',
            'User-Agent': 'Switch406-ArbScanner/1.0 (+https://switch406.com)',
          },
          signal: AbortSignal.timeout(10_000),
        })
        if (!r.ok) throw new Error(`Manifold HTTP ${r.status}`)
        const data = await r.json()
        const rows = Array.isArray(data) ? data : []
        rows.sort((a, b) => Number(b?.volume24Hours || 0) - Number(a?.volume24Hours || 0))
        return rows
      })
    )
  }

  const [pmRes, kaRes, mfRes = null] = await Promise.all(tasks)

  if (!pmRes.ok && !kaRes.ok && (!mfRes || !mfRes.ok)) {
    throw new Error(`Prediction venues unreachable: ${pmRes.error}; ${kaRes.error}${mfRes ? `; ${mfRes.error}` : ''}`)
  }

  return buildPredictionArbScan({
    polymarketEvents: pmRes.ok ? pmRes.data : [],
    kalshiEvents: kaRes.ok ? kaRes.data : [],
    manifoldMarkets: mfRes && mfRes.ok ? mfRes.data : [],
    query: String(input.q || input.query || '').trim(),
    minVolume24hUsd: input.minVolume24hUsd ?? 5000,
    minLiquidityUsd: input.minLiquidityUsd ?? 2000,
    limit: input.limit ?? 15,
    includePlayMoney,
    sources: [
      { name: pmRes.name, ok: pmRes.ok, ms: pmRes.ms, ...(polymarketCached ? { cached: true } : {}), ...(pmRes.ok ? {} : { error: pmRes.error }) },
      { name: kaRes.name, ok: kaRes.ok, ms: kaRes.ms, ...(kalshiCached ? { cached: true } : {}), ...(kaRes.ok ? {} : { error: kaRes.error }), ...(kalshiStale ? { stale: true } : {}) },
      ...(mfRes ? [{ name: mfRes.name, ok: mfRes.ok, ms: mfRes.ms, ...(mfRes.ok ? {} : { error: mfRes.error }) }] : []),
    ],
  })
}
