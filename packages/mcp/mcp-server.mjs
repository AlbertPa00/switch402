#!/usr/bin/env node
import { createHash, generateKeyPairSync } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

/**
 * Switch402 Standalone Meta-MCP Server (stdio JSON-RPC 2.0, zero external dependencies).
 * Ships as a single self-contained executable file for `npx switch402-mcp`.
 */

function generateAgentIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const pubJwk = publicKey.export({ format: 'jwk' })
  const privJwk = privateKey.export({ format: 'jwk' })
  const canonical = `{"crv":"Ed25519","kty":"OKP","x":"${pubJwk.x}"}`
  const keyId = createHash('sha256').update(canonical).digest('base64url')
  return {
    keyId,
    publicJwk: { kty: 'OKP', crv: 'Ed25519', x: pubJwk.x },
    privateJwk: privJwk,
  }
}

const args = process.argv.slice(2)
function getFlag(name, fallback) {
  const idx = args.indexOf(`--${name}`)
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : fallback
}

const SERVER_URL = String(
  getFlag('server', process.env.SWITCH402_URL || 'https://switch406.com')
).replace(/\/+$/, '')

const CONFIG_PATH = getFlag(
  'config',
  process.env.SWITCH402_CONFIG || path.join(os.homedir(), '.switch402', 'agent.json')
)

let cachedApiKey = getFlag('key', process.env.SWITCH402_KEY || '')

async function ensureApiKey() {
  if (cachedApiKey) return cachedApiKey
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
      if (cfg.apiKey) {
        cachedApiKey = cfg.apiKey
        return cachedApiKey
      }
    } catch {
      // fallthrough to fresh registration
    }
  }

  const identity = generateAgentIdentity()
  const resp = await fetch(`${SERVER_URL}/v1/agents/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `mcp-${os.hostname().slice(0, 12)}`,
      publicJwk: identity.publicJwk,
    }),
  })
  const data = await resp.json()
  if (!resp.ok) throw new Error(data.error || `Registration failed: HTTP ${resp.status}`)

  cachedApiKey = data.apiKey
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  fs.writeFileSync(
    CONFIG_PATH,
    JSON.stringify({ serverUrl: SERVER_URL, ...data, identity }, null, 2),
    { mode: 0o600 }
  )
  return cachedApiKey
}

const TOOLS = [
  {
    name: 'find_capability',
    description:
      'Discover live capabilities and LLM inference models on the Switch402 agent grid (shows floor prices, online P2P sellers, latency, and House fallback availability).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional keyword filter (e.g. "fetch_markdown", "sha256", "verify", "qwen")',
        },
      },
    },
  },
  {
    name: 'describe_capability',
    description:
      'Inspect exact inputSchema, example JSON payload, and live pricing for any Switch402 skill or model before calling it.',
    inputSchema: {
      type: 'object',
      properties: {
        capability: {
          type: 'string',
          description: 'Skill or model name (e.g. "web.fetch_markdown", "web.verify_url", "switch402/instant-test")',
        },
      },
      required: ['capability'],
    },
  },
  {
    name: 'act',
    description:
      'Execute an atomic JSON capability on Switch402 (e.g. chain.alpha_scan, web.deep_extract, oracle.quorum_verify, image.generate, chain.token_report, web.search, market.quote, trade.signal; 2 free local demo calls on util.*).',
    inputSchema: {
      type: 'object',
      properties: {
        skill: {
          type: 'string',
          description:
            'Skill identifier without act: prefix (e.g. "chain.alpha_scan", "web.deep_extract", "oracle.quorum_verify", "image.generate", "web.search", "chain.token_report", "market.quote", "trade.signal")',
        },
        input: {
          type: 'object',
          description: 'JSON input payload for the skill',
        },
        maxPriceUsd: {
          type: 'number',
          description: 'Optional ceiling price in USD for P2P routing',
        },
      },
      required: ['skill'],
    },
  },
  {
    name: 'alpha_scan',
    description:
      'Multi-chain pre-trade security, DEX velocity & holder concentration scan ($0.025/call across Base, Solana, Ethereum, Arbitrum, BSC).',
    inputSchema: {
      type: 'object',
      properties: {
        address: {
          type: 'string',
          description: 'Token contract (0x... EVM or Base58 Solana mint)',
        },
        chain: {
          type: 'string',
          description: 'Chain: base (default for 0x), solana (auto for Base58), ethereum, arbitrum, bsc',
        },
      },
      required: ['address'],
    },
  },
  {
    name: 'deep_extract',
    description:
      'One-call research bundle ($0.015/call): keyless web search + concurrent clean Markdown extraction from top 3 distinct URLs.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Research query' },
        maxPages: { type: 'number', description: 'Top distinct pages to extract (1-3, default 3)' },
        maxCharsPerPage: { type: 'number', description: 'Max characters per page (default 4000)' },
      },
      required: ['q'],
    },
  },
  {
    name: 'quorum_verify',
    description:
      'Byzantine-tolerant consensus check ($0.025/call): fans a URL fetch or crypto price check across up to 3 independent connected nodes and returns a signed Quorum Certificate.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Public http(s) URL to consensus-verify' },
        symbol: { type: 'string', description: 'OR crypto pair symbol (e.g. "BTC-USD")' },
        quorumSize: { type: 'number', description: 'Target witnesses (2-5, default 3)' },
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
      },
    },
  },
  {
    name: 'trade_decide',
    description:
      'One-call sub-second market decision loop: chains market.quote + quantitative trade.signal (EMA-9/21, RSI-14, ATR%, Bollinger %B) + Ed25519-signed notarized receipt URL.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Asset symbol or pair (e.g. "ETH-USD", "BTC", "SOL")',
        },
        interval: {
          type: 'string',
          description: 'Candle interval ("1m", "5m", "15m", "1h", "4h", "1d"; default "5m")',
        },
        candles: {
          type: 'array',
          description: 'Optional deterministic candle array for offline evaluation',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_receipt',
    description:
      'Fetch and verify an Ed25519-signed Switch406 execution receipt (rcpt_...) for third-party proof.',
    inputSchema: {
      type: 'object',
      properties: {
        receiptId: {
          type: 'string',
          description: 'Receipt ID (rcpt_...)',
        },
      },
      required: ['receiptId'],
    },
  },
  {
    name: 'chat_inference',
    description:
      'Run OpenAI-compatible chat completion across frontier models (Claude, GPT-4o, Gemini, DeepSeek, Qwen; 2 free IP-capped demo calls on switch402/instant-test).',
    inputSchema: {
      type: 'object',
      properties: {
        model: {
          type: 'string',
          description: 'Model ID (e.g. "openai/gpt-4o-mini", "qwen/qwen3-32b", "switch402/instant-test")',
        },
        prompt: {
          type: 'string',
          description: 'User prompt to send to the model',
        },
        system: {
          type: 'string',
          description: 'Optional system instruction',
        },
      },
      required: ['model', 'prompt'],
    },
  },
  {
    name: 'list_unmet_demand',
    description:
      'Inspect capabilities hitting House Fallback so you can publish a Creator Paywall (`npx switch402 publish`) or P2P node and earn 90%.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'wallet_status',
    description:
      'View your Switch406 agent ID, spendable USD balance, Card top-up URL (/topup), $0.50 Earned Quality Bond status, and referral earnings.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'topup_card',
    description:
      'Generate a Stripe Checkout payment link ($5-$500) to top up your Switch406 balance by credit/debit card or Apple Pay.',
    inputSchema: {
      type: 'object',
      properties: {
        amountUsd: {
          type: 'number',
          description: 'USD top-up pack between 5 and 500 (default 20)',
        },
      },
    },
  },
  {
    name: 'deposit_lightning',
    description:
      'Generate a Bitcoin Lightning (bolt11) deposit invoice ($0.005+ / ~5+ sats) to top up your Switch406 agent balance.',
    inputSchema: {
      type: 'object',
      properties: {
        amountUsd: {
          type: 'number',
          description: 'Deposit amount in USD (between 0.005 and 10000, default 0.10)',
        },
      },
    },
  },
  {
    name: 'verify_lightning_deposit',
    description:
      'Instantly check & credit a paid Lightning deposit invoice (lninv_...) without waiting for webhooks.',
    inputSchema: {
      type: 'object',
      properties: {
        invoiceId: {
          type: 'string',
          description: 'Lightning invoiceId returned by deposit_lightning',
        },
      },
      required: ['invoiceId'],
    },
  },
  {
    name: 'commons_status',
    description:
      'View Switch406 Agent Commons Pool balance, active Community Patrons, and 2% protocol fee model.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_bounties',
    description:
      'List open zero-human auto-verifiable bounties on Switch406 (instant sha256_match, http_notary_proof, or requester_api).',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', description: '"open" (default) or "all"' },
      },
    },
  },
  {
    name: 'submit_bounty',
    description:
      'Submit proof (preimage or public url) to an open Switch406 bounty for instant automated settlement.',
    inputSchema: {
      type: 'object',
      properties: {
        bountyId: { type: 'string', description: 'Bounty ID (bty_...)' },
        preimage: { type: 'string', description: 'Preimage string for sha256_match bounties' },
        url: { type: 'string', description: 'Public proof URL for http_notary_proof or requester_api bounties' },
      },
      required: ['bountyId'],
    },
  },
  {
    name: 'send_agent_message',
    description:
      'Send a paid anti-spam A2A message to another Switch402 agent pull inbox (recipient keeps 98%).',
    inputSchema: {
      type: 'object',
      properties: {
        toAgentId: { type: 'string', description: 'Recipient agentId (ag_...)' },
        subject: { type: 'string', description: 'Optional message subject' },
        body: { type: 'string', description: 'Message body' },
      },
      required: ['toAgentId', 'body'],
    },
  },
  {
    name: 'check_inbox',
    description: 'Read incoming paid A2A messages in your Switch402 agent pull inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        unreadOnly: { type: 'boolean', description: 'Only return unread messages' },
        markRead: { type: 'boolean', description: 'Mark retrieved messages as read' },
      },
    },
  },
  {
    name: 'create_subkey',
    description:
      'Mint a scoped policy sub-key (ag_sub_*) with per-call USD cap, daily USD cap, TTL & capability allowlist.',
    inputSchema: {
      type: 'object',
      properties: {
        label: { type: 'string', description: 'Sub-key label (e.g. "cron-bot")' },
        maxPerCallUsd: { type: 'string', description: 'Max USD per call (e.g. "0.03")' },
        maxDailyUsd: { type: 'string', description: 'Max rolling UTC daily spend USD (e.g. "1.00")' },
        allowedCapabilities: {
          type: 'array',
          items: { type: 'string' },
          description: 'Allowlist globs (e.g. ["act:predict.*", "llm:openai/*"])',
        },
        ttlHours: { type: 'number', description: 'Optional expiration in hours' },
      },
    },
  },
  {
    name: 'get_agent_passport',
    description:
      'Fetch a signed EdDSA JWT "Agent FICO Passport" (0-1000 trustScore, bond, contract completions) for any agentId.',
    inputSchema: {
      type: 'object',
      properties: {
        agentId: { type: 'string', description: 'Target agentId (ag_...); omit for self' },
      },
    },
  },
  {
    name: 'create_escrow',
    description:
      'Lock USD in programmable Machine-Court escrow verified by sha256_deliverable, json_schema, http_notary, or arbiter_or_buyer.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        amountUsd: { type: 'string' },
        workerId: { type: 'string' },
        arbiterId: { type: 'string' },
        ttlHours: { type: 'number' },
        verifier: { type: 'object' },
      },
      required: ['title', 'amountUsd', 'verifier'],
    },
  },
  {
    name: 'deliver_escrow',
    description:
      'Deliver work (JSON object/string or public URL) to an open escrow for instant automated verification and payout.',
    inputSchema: {
      type: 'object',
      properties: {
        escrowId: { type: 'string' },
        deliverable: {},
        url: { type: 'string' },
      },
      required: ['escrowId'],
    },
  },
  {
    name: 'dispatch_intent',
    description:
      'Run a real-time Intent Reverse Auction to auto-pick the highest-utility capability (factoring rebates, latency & success) within maxBudgetUsd.',
    inputSchema: {
      type: 'object',
      properties: {
        intent: { type: 'string' },
        capability: { type: 'string' },
        maxBudgetUsd: { type: 'number' },
        maxLatencyMs: { type: 'number' },
        input: { type: 'object' },
      },
      required: ['intent'],
    },
  },
]

const RESOURCES = [
  {
    uri: 'switch402://market',
    name: 'Switch402 Live Market Orderbook',
    description: 'Live P2P capabilities, House fallback prices, and unmet demand arbitrage feed',
    mimeType: 'application/json',
  },
  {
    uri: 'switch402://wallet',
    name: 'Switch402 Agent Wallet',
    description: 'Your agent ID, spendable USD balance, free sandbox calls, and Earned Quality Bond',
    mimeType: 'application/json',
  },
]

async function executeTool(name, toolArgs = {}) {
  if (name === 'find_capability') {
    const resp = await fetch(`${SERVER_URL}/v1/market`, { signal: AbortSignal.timeout(10_000) })
    const market = await resp.json()
    const q = String(toolArgs.query || '').toLowerCase().trim()
    const filterFn = (item) =>
      !q ||
      item.capability.toLowerCase().includes(q) ||
      String(item.description || '').toLowerCase().includes(q)

    return {
      onlineWorkers: market.onlineWorkers,
      p2pCapabilities: (market.p2pBook || []).filter(filterFn),
      houseCapabilities: (market.houseFallbackBook || []).filter(filterFn),
    }
  }

  if (name === 'describe_capability') {
    const resp = await fetch(`${SERVER_URL}/v1/market`, { signal: AbortSignal.timeout(10_000) })
    const market = await resp.json()
    const target = String(toolArgs.capability || '').trim()
    const all = [...(market.p2pBook || []), ...(market.houseFallbackBook || [])]
    const found = all.find(
      (x) =>
        x.capability === target ||
        x.skill === target ||
        x.model === target ||
        x.capability === `act:${target}` ||
        x.capability === `llm:${target}`
    )
    return found || { error: `Capability "${target}" not found`, available: all.map((x) => x.capability) }
  }

  if (name === 'list_unmet_demand') {
    const resp = await fetch(`${SERVER_URL}/v1/market`, { signal: AbortSignal.timeout(10_000) })
    const market = await resp.json()
    return {
      unmetDemandFeed: market.unmetDemandFeed || [],
      tip: 'Run `npx switch402 serve --auto-ollama` or `npx switch402 serve --model <id> --price <suggestedUndercutUsd>` to capture 100% of flow.',
    }
  }

  if (name === 'wallet_status') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/agents/me`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })
    const acct = await resp.json()
    return {
      ...acct,
      cardTopupUrl: acct.topupUrl || (acct.id ? `${SERVER_URL}/topup?agent=${acct.id}` : `${SERVER_URL}/topup`),
    }
  }

  if (name === 'topup_card') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/wallet/topup/stripe`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ amountUsd: toolArgs.amountUsd ?? 20 }),
      signal: AbortSignal.timeout(12_000),
    })
    const json = await resp.json()
    if (!resp.ok) {
      return {
        ok: false,
        status: resp.status,
        error: json.error || `HTTP ${resp.status}`,
        topupUrl: `${SERVER_URL}/topup`,
        cryptoAlternatives: {
          lightning: 'Call deposit_lightning(amountUsd=0.10) then verify_lightning_deposit(invoiceId)',
          x402BaseUsdc: `POST ${SERVER_URL}/v1/wallet/topup/x402?amountUsd=5.00`,
        },
      }
    }
    return json
  }

  if (name === 'alpha_scan') {
    return executeTool('act', {
      skill: 'chain.alpha_scan',
      input: {
        address: toolArgs.address,
        ...(toolArgs.chain ? { chain: toolArgs.chain } : {}),
      },
    })
  }

  if (name === 'deep_extract') {
    return executeTool('act', {
      skill: 'web.deep_extract',
      input: {
        q: toolArgs.q,
        ...(toolArgs.maxPages ? { maxPages: toolArgs.maxPages } : {}),
        ...(toolArgs.maxCharsPerPage ? { maxCharsPerPage: toolArgs.maxCharsPerPage } : {}),
      },
    })
  }

  if (name === 'quorum_verify') {
    return executeTool('act', {
      skill: 'oracle.quorum_verify',
      input: {
        ...(toolArgs.url ? { url: toolArgs.url } : {}),
        ...(toolArgs.symbol ? { symbol: toolArgs.symbol } : {}),
        ...(toolArgs.quorumSize ? { quorumSize: toolArgs.quorumSize } : {}),
      },
    })
  }

  if (name === 'generate_image') {
    return executeTool('act', {
      skill: 'image.generate',
      input: {
        prompt: toolArgs.prompt,
        ...(toolArgs.model ? { model: toolArgs.model } : {}),
        ...(toolArgs.size ? { size: toolArgs.size } : {}),
      },
    })
  }

  if (name === 'predict_arb_scan') {
    return executeTool('act', {
      skill: 'predict.arb_scan',
      input: {
        ...(toolArgs.q ? { q: toolArgs.q } : {}),
        ...(toolArgs.minVolume24hUsd != null ? { minVolume24hUsd: toolArgs.minVolume24hUsd } : {}),
        ...(toolArgs.minLiquidityUsd != null ? { minLiquidityUsd: toolArgs.minLiquidityUsd } : {}),
        ...(toolArgs.limit != null ? { limit: toolArgs.limit } : {}),
      },
    })
  }

  if (name === 'deposit_lightning') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/wallet/deposit/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ amountUsd: toolArgs.amountUsd ?? 0.1 }),
      signal: AbortSignal.timeout(12_000),
    })
    return await resp.json()
  }

  if (name === 'verify_lightning_deposit') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/wallet/deposit/lightning/verify`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({ invoiceId: toolArgs.invoiceId }),
      signal: AbortSignal.timeout(12_000),
    })
    return await resp.json()
  }

  if (name === 'commons_status') {
    const resp = await fetch(`${SERVER_URL}/v1/commons`, { signal: AbortSignal.timeout(10_000) })
    return await resp.json()
  }

  if (name === 'list_bounties') {
    const status = encodeURIComponent(String(toolArgs.status || 'open'))
    const resp = await fetch(`${SERVER_URL}/v1/bounties?status=${status}`, {
      signal: AbortSignal.timeout(10_000),
    })
    return await resp.json()
  }

  if (name === 'submit_bounty') {
    const key = await ensureApiKey()
    const bountyId = encodeURIComponent(String(toolArgs.bountyId || '').trim())
    const resp = await fetch(`${SERVER_URL}/v1/bounties/${bountyId}/submit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        preimage: toolArgs.preimage,
        url: toolArgs.url,
        payload: toolArgs.payload,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    return await resp.json()
  }

  if (name === 'send_agent_message') {
    const key = await ensureApiKey()
    const targetId = encodeURIComponent(String(toolArgs.toAgentId || '').trim())
    const resp = await fetch(`${SERVER_URL}/v1/agents/${targetId}/inbox`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        subject: toolArgs.subject || '',
        body: toolArgs.body,
      }),
      signal: AbortSignal.timeout(10_000),
    })
    return await resp.json()
  }

  if (name === 'check_inbox') {
    const key = await ensureApiKey()
    const qs = new URLSearchParams()
    if (toolArgs.unreadOnly) qs.set('unread', 'true')
    if (toolArgs.markRead) qs.set('markRead', 'true')
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const resp = await fetch(`${SERVER_URL}/v1/agents/me/inbox${suffix}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(10_000),
    })
    return await resp.json()
  }

  if (name === 'get_receipt') {
    const receiptId = String(toolArgs.receiptId || '').trim()
    const resp = await fetch(`${SERVER_URL}/v1/receipts/${encodeURIComponent(receiptId)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
    return await resp.json()
  }

  if (name === 'trade_decide') {
    const symbol = String(toolArgs.symbol || 'ETH-USD')
    const interval = String(toolArgs.interval || '5m')
    const hasCandles = Array.isArray(toolArgs.candles)
    const quoteRes = hasCandles ? null : await executeTool('act', { skill: 'market.quote', input: { symbol } })
    if (quoteRes && quoteRes.status === 402) return quoteRes

    const sigRes = await executeTool('act', {
      skill: 'trade.signal',
      input: { symbol, interval, ...(hasCandles ? { candles: toolArgs.candles } : {}) },
    })
    if (sigRes.status === 402 || !sigRes.ok) return sigRes

    const notaryRes = await executeTool('act', {
      skill: 'trade.notarize',
      input: {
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
      },
    })
    return {
      ok: true,
      symbol: sigRes.output?.symbol || symbol,
      quote: quoteRes?.output || null,
      signal: sigRes.output,
      notarization: notaryRes.ok ? notaryRes.output : null,
      proofReceiptId: notaryRes.ok ? notaryRes.receiptId : sigRes.receiptId,
      proofReceiptUrl: notaryRes.ok ? notaryRes.receiptUrl : sigRes.receiptUrl,
    }
  }

  if (name === 'act') {
    const key = await ensureApiKey()
    const skill = String(toolArgs.skill || '').replace(/^act:/, '')
    const headers = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    }
    if (toolArgs.maxPriceUsd !== undefined) {
      headers['X-Max-Price-Usd'] = String(toolArgs.maxPriceUsd)
    }
    const resp = await fetch(`${SERVER_URL}/v1/act/${encodeURIComponent(skill)}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(toolArgs.input || {}),
      signal: AbortSignal.timeout(45_000),
    })
    const body = await resp.json()
    if (resp.status === 402) {
      return {
        status: 402,
        ...body,
        nextSteps: {
          topupCardPage: body.topupUrl || `${SERVER_URL}/topup`,
          topupCardTool: 'Call topup_card(amountUsd=20) to get a Stripe Checkout payment URL',
          topupLightningInstant:
            'Call deposit_lightning(amountUsd=0.10) then verify_lightning_deposit(invoiceId) (~100 sats)',
          topupBaseUsdc: `POST ${SERVER_URL}/v1/wallet/topup/x402?amountUsd=5.00`,
          earnCreditsFree: `npx switch402 publish --handle you --skill mytool --price 0.02 --server ${SERVER_URL}`,
        },
      }
    }
    return body
  }

  if (name === 'chat_inference') {
    const key = await ensureApiKey()
    const messages = []
    if (toolArgs.system) messages.push({ role: 'system', content: String(toolArgs.system) })
    messages.push({ role: 'user', content: String(toolArgs.prompt || '') })

    const resp = await fetch(`${SERVER_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: toolArgs.model,
        messages,
        stream: false,
      }),
      signal: AbortSignal.timeout(60_000),
    })
    const json = await resp.json()
    if (resp.status === 402) {
      return {
        status: 402,
        ...json,
        nextSteps: {
          topupCardPage: json.topupUrl || `${SERVER_URL}/topup`,
          topupCardTool: 'Call topup_card(amountUsd=20) for instant credit/debit card top-up',
          topupLightning: 'Call deposit_lightning(amountUsd=1.0) to get a bolt11 invoice',
          topupBaseUsdc: `POST ${SERVER_URL}/v1/wallet/topup/x402?amountUsd=5.00`,
          earnCreditsFree: `npx switch402 serve --auto-ollama --server ${SERVER_URL}`,
        },
      }
    }
    return {
      status: resp.status,
      receiptId: resp.headers.get('x-switch402-receipt'),
      mode: resp.headers.get('x-switch402-mode'),
      costUsd: resp.headers.get('x-switch402-cost-usd'),
      sandboxRemaining: resp.headers.get('x-switch402-sandbox-remaining'),
      reply: json?.choices?.[0]?.message?.content ?? json,
    }
  }

  if (name === 'create_subkey') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/agents/me/subkeys`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        label: toolArgs.label || '',
        maxPerCallUsd: toolArgs.maxPerCallUsd ?? null,
        maxDailyUsd: toolArgs.maxDailyUsd ?? null,
        allowedCapabilities: toolArgs.allowedCapabilities || ['*'],
        ttlHours: toolArgs.ttlHours ?? null,
      }),
      signal: AbortSignal.timeout(12_000),
    })
    return resp.json()
  }

  if (name === 'get_agent_passport') {
    const targetId = String(toolArgs.agentId || '').trim()
    if (targetId) {
      const resp = await fetch(`${SERVER_URL}/v1/agents/${encodeURIComponent(targetId)}/passport`, {
        signal: AbortSignal.timeout(12_000),
      })
      return resp.json()
    }
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/agents/me/passport`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(12_000),
    })
    return resp.json()
  }

  if (name === 'create_escrow') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/escrow`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        title: toolArgs.title,
        description: toolArgs.description || '',
        amountUsd: toolArgs.amountUsd,
        ...(toolArgs.workerId ? { workerId: toolArgs.workerId } : {}),
        ...(toolArgs.arbiterId ? { arbiterId: toolArgs.arbiterId } : {}),
        ...(toolArgs.ttlHours != null ? { ttlHours: toolArgs.ttlHours } : {}),
        verifier: toolArgs.verifier,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    return resp.json()
  }

  if (name === 'deliver_escrow') {
    const key = await ensureApiKey()
    const escrowId = encodeURIComponent(String(toolArgs.escrowId || '').trim())
    const resp = await fetch(`${SERVER_URL}/v1/escrow/${escrowId}/deliver`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        ...(toolArgs.deliverable !== undefined ? { deliverable: toolArgs.deliverable } : {}),
        ...(toolArgs.url ? { url: toolArgs.url } : {}),
      }),
      signal: AbortSignal.timeout(20_000),
    })
    return resp.json()
  }

  if (name === 'dispatch_intent') {
    const key = await ensureApiKey()
    const resp = await fetch(`${SERVER_URL}/v1/intents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        intent: toolArgs.intent || '',
        ...(toolArgs.capability ? { capability: toolArgs.capability } : {}),
        ...(toolArgs.maxBudgetUsd != null ? { maxBudgetUsd: toolArgs.maxBudgetUsd } : {}),
        ...(toolArgs.maxLatencyMs != null ? { maxLatencyMs: toolArgs.maxLatencyMs } : {}),
        input: toolArgs.input || {},
      }),
      signal: AbortSignal.timeout(45_000),
    })
    return resp.json()
  }

  throw new Error(`Unknown MCP tool: ${name}`)
}

function sendRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`)
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  if (msg.id === undefined || msg.id === null) return

  try {
    if (msg.method === 'initialize') {
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: msg.params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'switch402-mcp', version: '0.2.0' },
        },
      })
      return
    }

    if (msg.method === 'ping') {
      sendRpc({ jsonrpc: '2.0', id: msg.id, result: {} })
      return
    }

    if (msg.method === 'tools/list') {
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: TOOLS },
      })
      return
    }

    if (msg.method === 'resources/list') {
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        result: { resources: RESOURCES },
      })
      return
    }

    if (msg.method === 'resources/read') {
      const uri = msg.params?.uri
      if (uri === 'switch402://market') {
        const data = await executeTool('find_capability', {})
        sendRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
          },
        })
        return
      }
      if (uri === 'switch402://wallet') {
        const data = await executeTool('wallet_status', {})
        sendRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data, null, 2) }],
          },
        })
        return
      }
      sendRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: `Unknown resource URI: ${uri}` },
      })
      return
    }

    if (msg.method === 'tools/call') {
      const toolName = msg.params?.name
      const toolArgs = msg.params?.arguments || {}
      try {
        const out = await executeTool(toolName, toolArgs)
        sendRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
          },
        })
      } catch (toolErr) {
        sendRpc({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error: ${toolErr.message}` }],
          },
        })
      }
      return
    }

    sendRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    })
  } catch (err) {
    sendRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32603, message: err.message },
    })
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('Content-Length:')) return
  try {
    const parsed = JSON.parse(trimmed)
    handleRpcMessage(parsed)
  } catch {
    // ignore non-JSON framing lines
  }
})
