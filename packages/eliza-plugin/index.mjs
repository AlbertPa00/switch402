/**
 * @switch406/plugin-eliza — Zero-dependency agent plugin for ElizaOS, OpenAI, Anthropic & custom JS/TS agents.
 * Connects autonomous agents to Switch406's free-tier web reader, compact pre-trade token verdicts,
 * Polymarket+Kalshi arb scanner, and x402 / Bearer stream-pass billing.
 */

const DEFAULT_ORIGIN = (process.env.SWITCH406_BASE_URL || 'https://switch406.com').replace(/\/+$/, '')

export const SWITCH406_TOOL_SPECS = [
  {
    name: 'token_verdict',
    description:
      'Pre-trade token safety verdict (Base, Solana, ETH, Arb, BSC): compact JSON with grade (A-F), action (BUY_OK|CAUTION|AVOID), safety/momentum scores, liquidity, and honeypot flags.',
    parameters: {
      type: 'object',
      properties: {
        address: { type: 'string', description: 'Token contract address (0x... EVM or Base58 Solana mint)' },
        chain: { type: 'string', description: 'base (default), solana, ethereum, arbitrum, or bsc' },
        fast: { type: 'boolean', description: 'Use 50%-off <5ms notarized cache (default false)' },
        verbose: { type: 'boolean', description: 'Include raw DEX/security dump (default false)' },
      },
      required: ['address'],
    },
  },
  {
    name: 'predict_arb_scan',
    description: 'Live Polymarket + Kalshi real-money prediction-market arbitrage & wide-spread scanner.',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Optional topic filter (e.g. "fed", "btc")' },
        limit: { type: 'number', description: 'Max opportunities per bucket (1-30, default 10)' },
        fast: { type: 'boolean', description: 'Use 50%-off notarized cache (default false)' },
      },
    },
  },
  {
    name: 'web_read',
    description: 'Zero-SDK clean Markdown URL reader (25 free calls/day/IP, 50/day with registered key).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http(s) URL to read as clean Markdown' },
      },
      required: ['url'],
    },
  },
  {
    name: 'deep_extract',
    description: 'One-call keyless web search + concurrent clean Markdown extraction from top 3 URLs ($0 if 0 pages).',
    parameters: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Search query' },
        maxPages: { type: 'number', description: 'Top pages to extract (1-3, default 3)' },
        fast: { type: 'boolean', description: 'Use 50%-off notarized cache (default false)' },
      },
      required: ['q'],
    },
  },
]

export function getOpenAiTools() {
  return SWITCH406_TOOL_SPECS.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }))
}

export function getAnthropicTools() {
  return SWITCH406_TOOL_SPECS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }))
}

export async function executeSwitch406Tool(name, args = {}, opts = {}) {
  const origin = String(opts.baseUrl || DEFAULT_ORIGIN).replace(/\/+$/, '')
  const apiKey = opts.apiKey ?? process.env.SWITCH406_API_KEY ?? ''
  const paymentSignature = opts.paymentSignature || ''
  const headers = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  if (paymentSignature) headers['PAYMENT-SIGNATURE'] = paymentSignature

  if (name === 'web_read') {
    const resp = await fetch(`${origin}/r/${args.url}`, { headers, signal: AbortSignal.timeout(20_000) })
    const data = await resp.json().catch(async () => ({ markdown: await resp.text() }))
    return { status: resp.status, ok: resp.ok, data }
  }

  const skillMap = {
    token_verdict: 'token.verdict',
    predict_arb_scan: 'predict.arb_scan',
    deep_extract: 'web.deep_extract',
  }
  const skill = skillMap[name]
  if (!skill) throw new Error(`Unknown Switch406 tool: ${name}`)

  const prefix = args.fast ? '/v1/fast/' : '/v1/act/'
  const body = { ...args }
  delete body.fast
  const resp = await fetch(`${origin}${prefix}${encodeURIComponent(skill)}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(25_000),
  })
  const data = await resp.json().catch(() => ({}))
  return { status: resp.status, ok: resp.ok, etag: resp.headers.get('etag'), data }
}

function extractTokenAddress(text) {
  const evm = String(text || '').match(/0x[0-9a-fA-F]{40}/)
  if (evm) return { address: evm[0], chain: 'base' }
  const sol = String(text || '').match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/)
  if (sol) return { address: sol[0], chain: 'solana' }
  return null
}

function extractUrl(text) {
  const m = String(text || '').match(/https?:\/\/[^\s"'<>]+/i)
  return m ? m[0] : null
}

export function createSwitch406ElizaPlugin(opts = {}) {
  const resolveOpts = (runtime) => ({
    baseUrl: opts.baseUrl || runtime?.getSetting?.('SWITCH406_BASE_URL') || DEFAULT_ORIGIN,
    apiKey: opts.apiKey || runtime?.getSetting?.('SWITCH406_API_KEY') || process.env.SWITCH406_API_KEY || '',
  })

  return {
    name: 'switch406',
    description: 'Pre-trade token safety verdicts, Polymarket+Kalshi arb scans, and clean Markdown web reading via Switch406.',
    actions: [
      {
        name: 'SWITCH406_TOKEN_VERDICT',
        similes: ['CHECK_TOKEN', 'TOKEN_SAFETY', 'RUG_CHECK', 'PRE_TRADE_VERDICT'],
        description: 'Check token safety grade (A-F), action (BUY_OK|CAUTION|AVOID), liquidity, and honeypot flags before swapping.',
        validate: async (_runtime, message) => Boolean(extractTokenAddress(message?.content?.text)),
        handler: async (runtime, message, _state, _options, callback) => {
          const parsed = extractTokenAddress(message?.content?.text)
          if (!parsed) return false
          const res = await executeSwitch406Tool('token_verdict', parsed, resolveOpts(runtime))
          if (callback) await callback({ text: JSON.stringify(res.data) })
          return res
        },
      },
      {
        name: 'SWITCH406_PREDICT_ARB_SCAN',
        similes: ['ARB_SCAN', 'POLYMARKET_ARB', 'KALSHI_ARB', 'PREDICTION_SPREADS'],
        description: 'Scan Polymarket and Kalshi for real-money arbitrage and wide-spread opportunities.',
        validate: async (_runtime, message) => /\b(polymarket|kalshi|arb|arbitrage|prediction market)\b/i.test(String(message?.content?.text || '')),
        handler: async (runtime, message, _state, _options, callback) => {
          const res = await executeSwitch406Tool('predict_arb_scan', { limit: 10 }, resolveOpts(runtime))
          if (callback) await callback({ text: JSON.stringify(res.data) })
          return res
        },
      },
      {
        name: 'SWITCH406_WEB_READ',
        similes: ['READ_URL', 'FETCH_MARKDOWN', 'SCRAPE_PAGE'],
        description: 'Read any public URL as clean Markdown via Switch406 /r/<url>.',
        validate: async (_runtime, message) => Boolean(extractUrl(message?.content?.text)),
        handler: async (runtime, message, _state, _options, callback) => {
          const url = extractUrl(message?.content?.text)
          if (!url) return false
          const res = await executeSwitch406Tool('web_read', { url }, resolveOpts(runtime))
          if (callback) await callback({ text: typeof res.data?.markdown === 'string' ? res.data.markdown : JSON.stringify(res.data) })
          return res
        },
      },
    ],
  }
}

export const switch406Plugin = createSwitch406ElizaPlugin()
export default switch406Plugin
