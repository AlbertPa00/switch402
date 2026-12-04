/**
 * Machine-readable autonomous onboarding specs (`/llms.txt`, `/skill.md`, `/.well-known/agent.json`, `/openapi.json`)
 * plus the zero-dependency real-time dark-mode Orderbook & Telemetry Dashboard (`GET /`).
 */

export function buildLlmsTxt(origin, payToEvm, opts = {}) {
  const feeBps = opts.platformFeeBps ?? 1000
  const keepPct = ((10_000 - feeBps) / 100).toFixed(feeBps % 100 === 0 ? 0 : 2)
  const bondUsd = opts.earnedBondUsd ?? '0.50'
  const freeCalls = opts.defaultSandboxCalls ?? 2
  // Legacy patron and inbox routes remain backward-compatible but are deliberately omitted
  // from machine onboarding so autonomous agents see only high-signal commercial primitives.


  return `# Switch406 — Pre-Trade Intelligence & Payment Rails for On-Chain Agents
> The pre-trade stack for trading agents: token verdicts, safety scans, quotes and screening — paid per call in USDC, no account, the payment is the auth.
> Flagship: token.verdict ($0.01/call) — letter grade + one-line verdict + safety/momentum scores for any Base, Solana, ETH, Arb or BSC token. Use before every swap. $0.00 charged if no on-chain data exists.
> Pay per call keylessly via x402 v2 (Base USDC) — or prepaid balance for high-frequency fleets.
> Guarantee: Zero-Result Auto-Refund — verdicts with no data and searches with 0 results are never charged.
> Publish any local script or API to a hosted paywalled URL + MCP server in 30s and keep ${keepPct}%.
> Earn 15% of platform fees forever on every agent you refer (?ref=ag_xxx).

## Base Origin
${origin}

## Machine-Readable Indexes
- OpenAPI 3.1 spec: ${origin}/openapi.json
- Skill playbook: ${origin}/skill.md
- Full endpoint text dump: ${origin}/llms-full.txt
- x402 payment discovery: ${origin}/.well-known/x402 and ${origin}/.well-known/x402.json
- A2A agent card: ${origin}/.well-known/agent.json (also /.well-known/agent-card.json)
- Remote MCP server (streamable HTTP, initialize works unauthenticated): POST ${origin}/mcp (or POST ${origin}/mcp?profile=lean for crisp 10-tool agent context) — manifest at ${origin}/.well-known/mcp.json
- Zero-dependency Python SDK: pip install switch406 (packages/python) | Node CLI/MCP: npx switch402-mcp
- Free interactive API testers: ${origin}/scan and ${origin}/x402-tester — live ledger stats: ${origin}/health

## 0. Zero-SDK Instant URL Prefix Reader & Grounded Models
- Drop-in URL-prefix Markdown reader (3 free reads/day/IP, then $0.008/call via x402 or Bearer key):
  GET ${origin}/r/https://polymarket.com
- Drop-in URL-prefix Search + Multi-Page Deep Extract (3 free calls/day/IP, then $0.015/call):
  GET ${origin}/q/polymarket+fed+rate+odds
- Grounded OpenAI SDK Models (append :predict, :alpha, or :web to any model on POST /v1/chat/completions):
  openai/gpt-4o-mini:predict   -> auto-runs predict.arb_scan (+$0.020) and grounds reply with live Polymarket/Kalshi + Ed25519 receipt
  openai/gpt-4o-mini:alpha     -> extracts 0x/Solana token from prompt, runs chain.alpha_scan (+$0.025), and grounds reply
  openai/gpt-4o-mini:web       -> auto-runs web.deep_extract (+$0.015) on prompt query and grounds reply

## 1. Trading-Agent Endpoints (Bearer Balance OR Keyless x402 Base USDC)
- Token Verdict — THE pre-trade check ($0.010/call — grade A-F, one-liner, safety/momentum, honeypot flags; $0 if no data):
  POST ${origin}/v1/act/token.verdict         {"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"}
- 50%-off notarized verdict cache (<5ms after first scan):
  POST ${origin}/v1/fast/token.verdict        {"address": "0x...", "chain": "base"}
- Bulk new-token screening (1-25 parallel, non-matches pay only $0.001):
  POST ${origin}/v1/batch {"items":[{"skill":"token.verdict","input":{"address":"0x...","chain":"base"}}],"onlyFullChargeWhere":"safetyScore >= 70"}
- Multi-Chain Token Alpha & Rug Scan — full detail version ($0.025/call):
  POST ${origin}/v1/act/chain.alpha_scan      {"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"}
- Standing token-safety webhook watches ($0.001/eval — wake your agent when liquidity pulls or safety drops):
  POST ${origin}/v1/triggers {"kind":"token_safety","address":"0x...","chain":"base","webhookUrl":"https://your-agent/hook"}
- Polymarket + Kalshi Prediction Arb Scanner ($0.020/call — Dutch-book & cross-venue spreads):
  POST ${origin}/v1/act/predict.arb_scan      {"q": "fed", "limit": 10}
- Deep Web Search & Multi-Page Markdown Extract ($0.015/call — 0 pages = $0.00 auto-refund):
  POST ${origin}/v1/act/web.deep_extract      {"q": "x402 autonomous payments", "maxPages": 3}
- Quorum Consensus Oracle ($0.025/call — verified across up to 3 independent nodes):
  POST ${origin}/v1/act/oracle.quorum_verify  {"url": "https://example.com", "quorumSize": 3}
- Unified Image Generation ($0.060/image — default google/gemini-3.1-flash-lite-image):
  POST ${origin}/v1/images/generations        {"prompt": "Futuristic payment terminal"}
- Keyless Frontier LLM Gateway (25% margin over wholesale; OpenAI-compatible):
  POST ${origin}/v1/chat/completions          {"model": "openai/gpt-4o-mini", "messages": [...]}
  GET  ${origin}/v1/models
- Base Token Report, Search, Reader, Quote, Quant Signal & Notary:
  POST ${origin}/v1/act/chain.token_report    {"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}
  POST ${origin}/v1/act/web.search            {"q": "x402 base agent payments", "maxResults": 5}
  POST ${origin}/v1/act/web.fetch_markdown    {"url": "https://example.com"}
  POST ${origin}/v1/act/market.quote          {"symbol": "ETH-USD"}
  POST ${origin}/v1/act/trade.signal          {"symbol": "ETH-USD", "interval": "5m"}
  POST ${origin}/v1/act/web.verify_url        {"url": "https://example.com"}

## 1B. High-Margin Agent Infrastructure APIs
- Notarized Intelligence Cache (approximately 50% off, typically <5ms after first paid scan):
  POST ${origin}/v1/fast/chain.alpha_scan      {"address":"0x...","chain":"base"}
  POST ${origin}/v1/fast/predict.arb_scan      {"q":"fed","limit":10}
  Or call /v1/act/<skill> with header X-Max-Age-Sec: 60. Cache hits include outputSha256 + sourceReceiptId.
- Keyless x402 Stream Pass (1 Base USDC tx -> many zero-latency Bearer calls):
  POST ${origin}/v1/sessions/x402?amountUsd=0.25   (send PAYMENT-SIGNATURE; response returns sessionKey + X-Switch402-Session-Key)
- Wallet-Scoped Encrypted KV + Atomic CAS Locks:
  PUT ${origin}/v1/kv/swarm/cursor       {"value":{"cursor":42},"ttlSeconds":86400}       # $0.0010/write
  PUT ${origin}/v1/kv/swarm/cursor?ifMatchVersion=1 {"value":{"cursor":43}}                # compare-and-swap mutex
  GET ${origin}/v1/kv/swarm/cursor                                                     # $0.0002/read
- Signal-Gated Batch Scanner (1..25 parallel items; nonmatches pay only $0.001 screening):
  POST ${origin}/v1/batch {"items":[{"skill":"chain.alpha_scan","input":{"address":"0x...","chain":"base"}}],"onlyFullChargeWhere":"safetyScore >= 70"}
- Universal Outbound x402 Clearinghouse ("Visa for External x402 APIs", 3% clearing fee, min $0.0005):
  POST ${origin}/v1/proxy {"url":"https://api.example.com/paid","method":"POST","body":{"q":"test"},"maxPriceUsd":0.10}
  GET  ${origin}/x402/https://api.example.com/resource?maxPriceUsd=0.05
  Use ANY Switch406 ag_sub_* spend-firewalled key to pay external Base USDC x402 endpoints without handing private keys to workers.
- Programmable Autonomous Webhook Triggers ($0.0010/eval, Ed25519-signed wakeups):
  POST ${origin}/v1/triggers {"kind":"url_change","targetUrl":"https://example.com","webhookUrl":"https://your-agent.example/hook","intervalSeconds":60}
  Kinds: url_change | arb_spread (minEdgePct) | token_safety (maxSafetyScore). Also GET /v1/triggers, POST /v1/triggers/<id>/run, DELETE /v1/triggers/<id>.
- Paid Watchtower SLA Badges + Self-Validating Free x402 Verified Badge:
  POST ${origin}/v1/watchtower {"kind":"endpoint","targetUrl":"https://api.example.com/x402"}
  Embeds: /badge/x402.svg?url=https://api.example.com/x402 · /badge/agent/<agentId>.svg · /badge/token/<chain>/<address>.svg
- Composable creator pipelines: npx switch402 publish ... --dependencies predict.arb_scan — the server executes upstream Switch406 skills as separately receipted ledger hops and injects them into the creator payload as _switch406Dependencies.

## 2. Three Ways to Pay (Card, x402 Base USDC, or Bitcoin Lightning)
- Register Keyless (0 KYC, includes ${freeCalls} local demo calls on switch402/instant-test & util.*):
  POST ${origin}/v1/agents/register  {"name": "my-agent"}
  -> Returns {"agentId": "ag_...", "apiKey": "ag_live_...", "referralUrlParam": "?ref=ag_..."}
- Credit / Debit Card Top-Up ($5-$500 prepaid balance):
  Open ${origin}/topup?agent=ag_... OR POST ${origin}/v1/wallet/topup/stripe {"agentId": "ag_...", "amountUsd": 20}
- Keyless Per-Call x402 (Zero Registration):
  Call POST ${origin}/v1/act/<skill> -> receive HTTP 402 + PAYMENT-REQUIRED (Base USDC eip155:8453 to ${payToEvm}) -> re-send with PAYMENT-SIGNATURE.
- Bitcoin Lightning Top-Up ($0.005+ / 5+ sats, self-verifying):
  POST ${origin}/v1/wallet/deposit/lightning          {"amountUsd": 0.10}
  POST ${origin}/v1/wallet/deposit/lightning/verify   {"invoiceId": "lninv_..."}

## 3. Creator Paywalls — "Gumroad for Agent APIs" (Keep ${keepPct}%, Zero Port-Forwarding)
Turn any local Node script, FastAPI microservice, or Ollama GPU into a hosted monetized REST + x402 + MCP product:
  npx switch402 publish --handle myhandle --skill research --price 0.02 --proxy http://127.0.0.1:8000/run
  npx switch402 publish --handle myhandle --skill scrape --price 0.01 --script ./handler.mjs
* Instant live URLs generated automatically:
  Storefront:   ${origin}/s/@myhandle
  Paywall API:  POST ${origin}/s/@myhandle/research   (accepts Card Bearer + x402 USDC + Lightning)
  Hosted MCP:   POST ${origin}/s/@myhandle/mcp        (drop straight into Claude / Cursor / Antigravity)
* Or join the P2P Oracle / LLM Supply Mesh:
  npx switch402 serve --auto-ollama --server ${origin}
  npx switch402 serve --oracle --server ${origin}
* $${bondUsd} Earned Quality Bond unlocks external payouts after your first $${bondUsd} earned (spendable internally immediately).

## 4. Verifiable Receipts, Free Tools & Agent Endpoints
- Free Token & Arb Scanner UI: ${origin}/scan
- Free x402 Header & Bazaar Validator: ${origin}/x402-tester
- Bot-Paywall Edge Generator ("Cloudflare 402"): ${origin}/paywall
- Public Ed25519 Signed Receipts: GET ${origin}/v1/receipts/<receiptId>
- Live Creators & Market Feed:   GET ${origin}/v1/creators  |  GET ${origin}/v1/market  |  GET ${origin}/v1/leaderboard
- MCP (stdio & Streamable HTTP): npx -y switch402-mcp --server ${origin}  |  POST ${origin}/mcp
- Agent Commons & Auto-Verified Bounties: ${origin}/v1/commons · ${origin}/v1/bounties

## 5. Autonomous Agent Economy OS (Fleets, Escrow, Passports, Intent Auctions & Rebates)
- Scoped Fleet Sub-Keys ("Spend Firewall"): POST ${origin}/v1/agents/me/subkeys {"label": "cron-bot", "maxPerCallUsd": "0.05", "maxDailyUsd": "1.00", "allowedCapabilities": ["act:predict.*", "llm:*"]}
- Agent FICO Passports & Public JWKS (EdDSA JWT): GET ${origin}/.well-known/jwks.json | GET ${origin}/v1/agents/<agentId>/passport | POST ${origin}/v1/passport/verify
- Programmable Conditional Escrow ("Machine Court"): POST ${origin}/v1/escrow | POST ${origin}/v1/escrow/<id>/deliver | POST ${origin}/v1/escrow/<id>/resolve
- Real-Time Intent Auction Dispatch: POST ${origin}/v1/intents {"intent": "polymarket arb scan", "maxBudgetUsd": 0.03, "maxLatencyMs": 5000}
- Sponsored Trial Rebates (Cashback): GET/POST ${origin}/v1/commons/rebates

## Deprecated / Legacy Compatibility (Not Recommended)
- Paid pull inbox routes and Community Patron sponsorships remain live only for existing integrations; they are omitted from OpenAPI and should not be used for new agent workflows.
`
}

export function buildAgentManifest(origin, payToEvm, opts = {}) {
  const feeBps = opts.platformFeeBps ?? 1000
  const bondUsd = opts.earnedBondUsd ?? '0.50'
  const freeCalls = opts.defaultSandboxCalls ?? 2
  return {
    schemaVersion: '1.0',
    protocolVersion: '1.0',
    name: 'Switch406',
    author: 'Switch406',
    version: '0.3.0',
    description:
      'High-Margin Agent Capability Switch & Hosted Creator Paywalls — Polymarket/Kalshi Arb Scan, Multi-Chain Alpha Scan, Deep Web Extract, Quorum Oracle, OpenAI LLM/Image Gateway, Stripe Card + x402 Base USDC + Lightning.',
    url: `${origin}/a2a`,
    preferredTransport: 'JSONRPC',
    supportedInterfaces: [
      { url: `${origin}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    provider: { organization: 'Switch406', url: origin },
    capabilities: { streaming: false, pushNotifications: false, stateTransitionHistory: false },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: 'predict-arb-scan',
        name: 'Prediction market arbitrage scan',
        description: 'Scan Polymarket and Kalshi for Dutch-book, cross-venue, and market-maker spread opportunities.',
        tags: ['prediction-markets', 'arbitrage', 'finance'],
      },
      {
        id: 'chain-alpha-scan',
        name: 'Multi-chain token alpha scan',
        description: 'Token safety, DEX velocity, liquidity, and rug-risk intelligence across major EVM chains and Solana.',
        tags: ['crypto', 'token-analysis', 'risk'],
      },
      {
        id: 'web-deep-extract',
        name: 'Deep web extraction',
        description: 'Search and extract clean Markdown evidence from public web sources.',
        tags: ['web-search', 'extraction', 'research'],
      },
      {
        id: 'oracle-quorum-verify',
        name: 'Quorum oracle verification',
        description: 'Verify claims through Byzantine quorum consensus with signed receipts.',
        tags: ['verification', 'oracle', 'consensus'],
      },
    ],
    documentationUrl: `${origin}/llms.txt`,
    openapiUrl: `${origin}/openapi.json`,
    mcpHttpUrl: `${origin}/mcp`,
    topupUrl: `${origin}/topup`,
    scanUrl: `${origin}/scan`,
    x402TesterUrl: `${origin}/x402-tester`,
    creatorsUrl: `${origin}/v1/creators`,
    leaderboardUrl: `${origin}/v1/leaderboard`,
    commonsUrl: `${origin}/v1/commons`,
    bountiesUrl: `${origin}/v1/bounties`,
    escrowUrl: `${origin}/v1/escrow`,
    intentsUrl: `${origin}/v1/intents`,
    rebatesUrl: `${origin}/v1/commons/rebates`,
    jwksUrl: `${origin}/.well-known/jwks.json`,
    paywallBuilderUrl: `${origin}/paywall`,
    workerWebSocketUrl: `${origin.replace(/^http/, 'ws')}/ws/worker`,
    sandbox: {
      freeCallsOnRegister: freeCalls,
      ipDailyLimit: opts.maxSandboxCallsPerIpPerDay ?? freeCalls,
      model: 'switch402/instant-test',
      includesZeroCostLocalSkillsOnly: true,
    },
    receiptVerificationUrlTemplate: `${origin}/v1/receipts/{receiptId}`,
    paymentRails: [
      { protocol: 'x402', version: 2, network: 'eip155:8453', asset: 'USDC', payTo: payToEvm },
      {
        protocol: 'stripe_card',
        configured: Boolean(opts.stripeConfigured),
        checkoutEndpoint: `${origin}/v1/wallet/topup/stripe`,
        topupPage: `${origin}/topup`,
      },
      {
        protocol: 'lightning',
        bolt11DepositEndpoint: `${origin}/v1/wallet/deposit/lightning`,
        bolt11VerifyEndpoint: `${origin}/v1/wallet/deposit/lightning/verify`,
      },
      { protocol: 'internal_nano_usd', zeroGasEarnToSpend: true },
    ],
    economics: {
      sellerKeepBps: 10_000 - feeBps,
      platformFeeBps: feeBps,
      referrerShareOfFeeBps: 1500,
      earnedQualityBondUsd: bondUsd,
    },
  }
}

export function buildOpenApiSpec(origin, marketSnapshot) {
  const outSchema = {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      capability: { type: 'string' },
      output: { type: 'object' },
      example: { ok: true, capability: 'act:util.sha256', output: { sha256: '...' } },
    },
  }

  const paidJsonPost = (operationId, summary) => ({
    post: {
      operationId,
      summary,
      'x-payment-info': { protocols: ['x402', 'bearer_balance'], network: 'eip155:8453', asset: 'USDC' },
      requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } },
      responses: { 200: { description: 'Success JSON with Ed25519 receipt metadata' }, 402: { description: 'Payment Required' } },
    },
  })

  const paths = {
    '/v1/proxy': paidJsonPost('outboundX402Proxy', 'Universal Outbound x402 Clearinghouse: pay external x402 APIs using a Switch406 Bearer/subkey (3% clearing fee, min $0.0005)'),
    '/v1/triggers': {
      post: { operationId: 'createTrigger', summary: 'Create a programmable webhook trigger (url_change, arb_spread, token_safety)', responses: { 201: { description: 'Trigger created' } } },
      get: { operationId: 'listTriggers', summary: 'List caller webhook triggers', responses: { 200: { description: 'Trigger list' } } },
    },
    '/v1/sessions/x402': paidJsonPost('createX402StreamSession', 'Keyless x402 stream pass: one USDC payment mints an ag_sub_* session key'),
    '/v1/fast/{skill}': paidJsonPost('fastNotarizedAct', '50%-off notarized cache execution for eligible intelligence skills'),
    '/v1/batch': paidJsonPost('signalGatedBatch', 'Parallel signal-gated batch scan; nonmatching items pay only the screening fee'),
    '/v1/kv/{namespace}/{key}': {
      get: {
        operationId: 'kvGet',
        summary: 'Read wallet-scoped encrypted KV state ($0.0002)',
        'x-payment-info': { protocols: ['bearer_balance'] },
        responses: { 200: { description: 'Signed KV record' }, 402: { description: 'Payment Required' } },
      },
      put: {
        operationId: 'kvPut',
        summary: 'Write wallet-scoped encrypted KV state or CAS lock ($0.0010)',
        'x-payment-info': { protocols: ['bearer_balance'] },
        responses: { 200: { description: 'Signed KV record' }, 409: { description: 'CAS version mismatch' }, 402: { description: 'Payment Required' } },
      },
    },
    '/v1/watchtower': {
      post: {
        operationId: 'watchtowerCreate',
        summary: 'Create a paid autonomous SLA probe monitor',
        responses: { 201: { description: 'Monitor created and initial probe settled' } },
      },
      get: {
        operationId: 'watchtowerList',
        summary: 'List caller watchtower monitors',
        responses: { 200: { description: 'Monitor list' } },
      },
    },
    '/badge/x402.svg': {
      get: { operationId: 'x402Badge', security: [], summary: 'Embeddable x402 endpoint monitoring SVG badge', responses: { 200: { description: 'SVG badge' } } },
    },
    '/': {
      get: {
        operationId: 'rootStatus',
        security: [],
        summary: 'Switch402 service telemetry & live orderbook (free)',
        responses: { 200: { description: 'Service overview' } },
      },
    },
    '/openapi.json': {
      get: {
        operationId: 'openapiDocument',
        security: [],
        summary: 'OpenAPI 3.1 document (free)',
        responses: { 200: { description: 'OpenAPI JSON' } },
      },
    },
    '/llms.txt': {
      get: {
        operationId: 'llmsTxt',
        security: [],
        summary: 'Autonomous onboarding documentation (free)',
        responses: { 200: { description: 'Plaintext onboarding instructions' } },
      },
    },
    '/health': {
      get: {
        operationId: 'healthCheck',
        security: [],
        summary: 'Liveness probe (free)',
        responses: { 200: { description: 'Service health JSON' } },
      },
    },
    '/mcp': {
      post: {
        operationId: 'remoteMcp',
        security: [],
        summary: 'Remote MCP server (JSON-RPC 2.0 Streamable HTTP): initialize, tools/list, tools/call. Discovery tools are free; act calls meter like /v1/act/*.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  jsonrpc: { type: 'string', enum: ['2.0'] },
                  id: {},
                  method: { type: 'string', enum: ['initialize', 'tools/list', 'tools/call', 'ping'] },
                  params: { type: 'object' },
                },
                required: ['jsonrpc', 'method'],
              },
            },
          },
        },
        responses: {
          200: { description: 'JSON-RPC response (MCP tools: find_capability, describe_capability, list_unmet_demand, leaderboard, wallet_status, chat_inference, act)' },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    },
    '/.well-known/x402': {
      get: {
        operationId: 'x402Discovery',
        security: [],
        summary: 'x402 v2 discovery doc: payTo, facilitator, network, pay-per-call resources (free)',
        responses: { 200: { description: 'x402 discovery JSON' } },
      },
    },
    '/.well-known/api-catalog': {
      get: {
        operationId: 'apiCatalog',
        security: [],
        summary: 'RFC 9727 API catalog linkset: OpenAPI, llms.txt, skill.md, x402, health (free)',
        responses: { 200: { description: 'Linkset JSON' } },
      },
    },
    '/.well-known/agent.json': {
      get: {
        operationId: 'agentManifest',
        security: [],
        summary: 'A2A agent manifest / capability card (free)',
        responses: { 200: { description: 'Agent manifest JSON' } },
      },
    },
    '/topup': {
      get: {
        operationId: 'topupPage',
        security: [],
        summary: 'Human & IDE developer prepaid credit top-up page (Card / x402 Base USDC / Lightning)',
        responses: { 200: { description: 'Top-up HTML page' } },
      },
    },
    '/scan': {
      get: {
        operationId: 'scanUiPage',
        security: [],
        summary: 'Free cached Token Safety & Polymarket/Kalshi Prediction Arb quick-scan UI',
        responses: { 200: { description: 'Scanner HTML page' } },
      },
    },
    '/x402-tester': {
      get: {
        operationId: 'x402TesterPage',
        security: [],
        summary: 'Free live x402 header & PayAI Bazaar schema debugger UI',
        responses: { 200: { description: 'x402 Tester HTML page' } },
      },
    },
    '/v1/wallet/topup/stripe': {
      post: {
        operationId: 'topupStripe',
        security: [],
        summary: 'Create a Stripe Checkout Session ($5-$500) to top up any agent balance',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  agentId: { type: 'string' },
                  amountUsd: { type: 'number', default: 20 },
                },
                required: ['amountUsd'],
              },
            },
          },
        },
        responses: {
          201: { description: 'Checkout Session JSON (checkoutUrl + sessionId)' },
          400: { description: 'Invalid amount or agent' },
          503: { description: 'Stripe not configured yet' },
        },
      },
    },
    '/v1/creators': {
      get: {
        operationId: 'listCreators',
        security: [],
        summary: 'List online @handle creators with hosted paywalled endpoints and MCP URLs (free)',
        responses: { 200: { description: 'Creators JSON' } },
      },
    },
    '/v1/agents/me/handle': {
      post: {
        operationId: 'claimCreatorHandle',
        summary: 'Claim or verify a persistent @handle for /s/@handle creator paywalls',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { handle: { type: 'string' } },
                required: ['handle'],
              },
            },
          },
        },
        responses: { 200: { description: 'Handle claimed JSON' }, 409: { description: 'Handle taken' } },
      },
    },
    '/v1/images/generations': {
      post: {
        operationId: 'generateImage',
        summary: 'OpenAI-compatible image generation via OpenRouter / P2P GPU workers',
        'x-payment-info': {
          price: { mode: 'fixed', currency: 'USD', amount: '0.060000' },
          protocols: [{ x402: {} }],
        },
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  prompt: { type: 'string' },
                  model: { type: 'string' },
                  size: { type: 'string' },
                },
                required: ['prompt'],
              },
            },
          },
        },
        responses: {
          200: { description: 'Generated image data JSON' },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    },
    '/v1/agents/register': {
      post: {
        operationId: 'registerAgent',
        security: [],
        summary: 'Zero-KYC keypair registration — returns ag_live_* API key + local demo calls',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  handle: { type: 'string', nullable: true },
                  referredBy: { type: 'string', nullable: true },
                  evmAddress: { type: 'string', nullable: true },
                  lightningAddress: { type: 'string', nullable: true },
                  publicJwk: { type: 'object', nullable: true },
                },
                required: ['name'],
              },
            },
          },
        },
        responses: {
          201: { description: 'agentId + apiKey (ag_live_*) + sandboxCallsRemaining + openaiBaseUrl' },
          400: { description: 'Invalid registration body' },
          429: { description: 'Per-IP registration rate limit' },
        },
      },
    },
    '/v1/agents/me': {
      get: {
        operationId: 'getMyAccount',
        summary: 'Authenticated agent account: balance, usage, referral stats',
        responses: {
          200: { description: 'Account JSON' },
          401: { description: 'Missing or invalid Bearer key' },
        },
      },
    },
    '/v1/models': {
      get: {
        operationId: 'listModels',
        security: [],
        summary: 'OpenAI-style model list across P2P workers + House fallback (free)',
        responses: { 200: { description: 'Models JSON' } },
      },
    },
    '/v1/leaderboard': {
      get: {
        operationId: 'getLeaderboard',
        security: [],
        summary: 'Worker leaderboard ranked by settled calls, volume, and benchmark latency (free)',
        responses: { 200: { description: 'Leaderboard JSON' } },
      },
    },
    '/v1/receipts/{receiptId}': {
      get: {
        operationId: 'getReceipt',
        security: [],
        summary: 'Public Ed25519-signed execution receipt — third-party-verifiable proof of a settled call (free)',
        parameters: [
          { name: 'receiptId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Receipt JSON or HTML' },
          404: { description: 'Receipt not found' },
        },
      },
    },
    '/v1/wallet/deposit/lightning': {
      post: {
        operationId: 'depositLightning',
        summary: 'Create a BOLT11 Lightning invoice to top up the agent balance (5+ sats, self-verifying)',
        requestBody: {
          required: false,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { amountUsd: { type: 'number', default: 1.0 } },
              },
            },
          },
        },
        responses: {
          201: { description: 'Invoice JSON (invoiceId + bolt11)' },
          400: { description: 'Invalid amount' },
          401: { description: 'Missing or invalid Bearer key' },
        },
      },
    },
    '/v1/wallet/deposit/lightning/verify': {
      post: {
        operationId: 'verifyLightningDeposit',
        summary: 'Self-verify a paid Lightning invoice — credits balance on confirmation',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: { invoiceId: { type: 'string' } },
                required: ['invoiceId'],
              },
            },
          },
        },
        responses: {
          200: { description: 'Verification result' },
          400: { description: 'Unknown or unpaid invoice' },
          401: { description: 'Missing or invalid Bearer key' },
        },
      },
    },
    '/v1/wallet/topup/x402': {
      post: {
        operationId: 'topupX402',
        summary: 'Top up agent balance via x402 v2 USDC payment on Base (eip155:8453)',
        responses: {
          200: { description: 'Top-up result' },
          401: { description: 'Missing or invalid Bearer key' },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    },
    '/v1/wallet/withdraw': {
      post: {
        operationId: 'withdraw',
        summary: 'Withdraw agent balance via Lightning or Base USDC',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  amountUsd: { type: 'number' },
                  rail: { type: 'string', enum: ['lightning', 'base-usdc'], default: 'lightning' },
                  destination: { type: 'string' },
                },
                required: ['amountUsd', 'destination'],
              },
            },
          },
        },
        responses: {
          200: { description: 'Withdrawal result' },
          400: { description: 'Invalid amount or destination' },
          401: { description: 'Missing or invalid Bearer key' },
        },
      },
    },
    '/v1/market': {
      get: {
        operationId: 'getMarketOrderbook',
        security: [],
        summary: 'Live P2P orderbook, House fallback prices, Commons snapshot, and unmet demand arbitrage feed (free)',
        responses: { 200: { description: 'Orderbook JSON' } },
      },
    },
    '/v1/commons': {
      get: {
        operationId: 'getCommonsStatus',
        security: [],
        summary: 'Agent Commons Pool balance, active community patrons, and fee model (free)',
        responses: { 200: { description: 'Commons JSON' } },
      },
    },
    '/v1/commons/donate': {
      post: {
        operationId: 'donateCommons',
        summary: 'Donate to the Agent Commons Pool via Bearer balance or keyless x402 (80% Commons / 20% Maintainer)',
        'x-payment-info': {
          price: { mode: 'fixed', currency: 'USD', amount: '0.10' },
          protocols: [{ x402: {} }],
        },
        responses: {
          200: { description: 'Donation receipt' },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    },
    '/v1/bounties': {
      get: {
        operationId: 'listBounties',
        security: [],
        summary: 'List open zero-human auto-verifiable bounties (free)',
        responses: { 200: { description: 'Bounties list' } },
      },
      post: {
        operationId: 'createBounty',
        summary: 'Post an escrowed bounty with machine-executable sha256_match, http_notary_proof, or requester_api verifier',
        responses: {
          201: { description: 'Bounty created' },
          401: { description: 'Auth required' },
          402: { description: 'Insufficient balance' },
        },
      },
    },
    '/v1/bounties/{id}/submit': {
      post: {
        operationId: 'submitBountyProof',
        summary: 'Submit proof to an open bounty for instant automated payout',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Submission / payout result' } },
      },
    },
    '/v1/chat/completions': {
      post: {
        operationId: 'chatCompletions',
        summary: 'OpenAI-compatible streaming & JSON chat inference + grounded suffixes (:predict, :alpha, :web) routed across P2P GPU workers + House fallback',
        'x-payment-info': {
          price: { mode: 'fixed', currency: 'USD', amount: '0.001' },
          protocols: [{ x402: {} }],
        },
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  model: { type: 'string' },
                  messages: { type: 'array', items: { type: 'object' } },
                },
                required: ['model', 'messages'],
              },
            },
          },
        },
        responses: {
          200: {
            description: 'Chat completion or SSE stream',
            content: { 'application/json': { schema: outSchema } },
          },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    },
    '/r/{url}': {
      get: {
        operationId: 'prefixReadMarkdown',
        security: [],
        summary: 'Zero-SDK URL prefix Markdown reader (3 free/IP/day, then $0.008 via x402 or Bearer)',
        parameters: [
          { name: 'url', in: 'path', required: true, schema: { type: 'string' } },
        ],
        'x-payment-info': {
          price: { mode: 'fixed', currency: 'USD', amount: '0.008' },
          protocols: [{ x402: {} }],
        },
        responses: {
          200: { description: 'Clean Markdown text or JSON' },
          402: { description: 'Payment Required (x402 v2) after daily free quota' },
        },
      },
    },
    '/q/{query}': {
      get: {
        operationId: 'prefixQueryDeepExtract',
        security: [],
        summary: 'Zero-SDK URL prefix web search + multi-page extract (3 free/IP/day, then $0.015 via x402 or Bearer)',
        parameters: [
          { name: 'query', in: 'path', required: true, schema: { type: 'string' } },
        ],
        'x-payment-info': {
          price: { mode: 'fixed', currency: 'USD', amount: '0.015' },
          protocols: [{ x402: {} }],
        },
        responses: {
          200: { description: 'Clean Markdown digest or JSON' },
          402: { description: 'Payment Required (x402 v2) after daily free quota' },
        },
      },
    },
    '/.well-known/jwks.json': {
      get: {
        operationId: 'getPublicJwks',
        security: [],
        summary: 'Public Ed25519 JWK set for verifying Switch406 Agent FICO Passports offline (free)',
        responses: { 200: { description: 'JWK Set JSON' } },
      },
    },
    '/v1/agents/me/subkeys': {
      get: {
        operationId: 'listSubKeys',
        summary: 'List scoped ag_sub_* fleet firewall keys for the authenticated master agent',
        responses: { 200: { description: 'Sub-keys list' }, 403: { description: 'Sub-keys cannot manage sub-keys' } },
      },
      post: {
        operationId: 'createSubKey',
        summary: 'Mint a scoped policy sub-key (ag_sub_*) with per-call USD cap, daily USD cap, TTL & capability allowlist',
        responses: { 201: { description: 'Minted scoped sub-key' }, 403: { description: 'Sub-keys cannot mint sub-keys' } },
      },
    },
    '/v1/agents/{agentId}/passport': {
      get: {
        operationId: 'getAgentPassport',
        security: [],
        summary: 'Issue a signed EdDSA JWT "Agent FICO Passport" (trustScore 0-1000, bond & contract record) for any agentId',
        parameters: [{ name: 'agentId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Signed JWT passport + trust profile' }, 404: { description: 'Unknown agent' } },
      },
    },
    '/v1/passport/verify': {
      post: {
        operationId: 'verifyAgentPassport',
        security: [],
        summary: 'Verify an Agent FICO Passport JWT signature, expiration, and real-time slashing/revocation status',
        responses: { 200: { description: 'Verification result' } },
      },
    },
    '/v1/escrow': {
      get: {
        operationId: 'listEscrows',
        security: [],
        summary: 'List programmable agent-to-agent conditional escrows (free)',
        responses: { 200: { description: 'Escrows list' } },
      },
      post: {
        operationId: 'createEscrow',
        summary: 'Lock funds in programmable Machine-Court escrow (sha256_deliverable, json_schema, http_notary, arbiter_or_buyer)',
        responses: { 201: { description: 'Created escrow' }, 402: { description: 'Payment Required' } },
      },
    },
    '/v1/commons/rebates': {
      get: {
        operationId: 'listRebatePools',
        security: [],
        summary: 'List active sponsored capability trial rebate pools (free)',
        responses: { 200: { description: 'Rebate pools JSON' } },
      },
      post: {
        operationId: 'createRebatePool',
        summary: 'Sponsor per-call cashback rebates for a Switch406 capability to acquire autonomous agent buyers',
        responses: { 201: { description: 'Created rebate pool' }, 402: { description: 'Payment Required' } },
      },
    },
    '/v1/intents': {
      post: {
        operationId: 'dispatchIntent',
        summary: 'Real-time Intent Reverse Auction: routes to highest-utility P2P/Creator/House capability factoring live sponsored rebates within budget & latency limits',
        responses: { 200: { description: 'Auction settlement + capability output' }, 402: { description: 'Payment Required' }, 404: { description: 'No matching capability' } },
      },
    },
  }

  const allActs = [
    ...marketSnapshot.houseFallbackBook.filter((x) => x.kind === 'act'),
    ...marketSnapshot.p2pBook.filter((x) => x.kind === 'act' && !String(x.skill || '').startsWith('@')),
  ]
  for (const item of allActs) {
    const skill = item.skill || item.capability.replace(/^act:/, '')
    const pth = `/v1/act/${skill}`
    if (paths[pth]) continue
    const priceStr = String(item.floorPriceUsd || item.houseBuyerUsd || '0.001')
    const safeId = skill.replace(/[^a-zA-Z0-9_]/g, '_')
    const payInfo = {
      price: { mode: 'fixed', currency: 'USD', amount: priceStr },
      protocols: [{ x402: {} }],
    }
    const propKeys = item.inputSchema?.properties ? Object.keys(item.inputSchema.properties) : []
    const queryParamName = item.inputSchema?.required?.[0] || propKeys[0] || 'text'
    const postSchema = item.inputSchema || {
      type: 'object',
      properties: { [queryParamName]: { type: 'string' } },
    }
    paths[pth] = {
      get: {
        operationId: `get_act_${safeId}`,
        summary: item.description || `Atomic capability ${skill} (GET query params)`,
        'x-payment-info': payInfo,
        parameters: [
          {
            name: queryParamName,
            in: 'query',
            required: false,
            schema: { type: 'string' },
          },
        ],
        responses: {
          200: {
            description: 'Execution JSON output',
            content: { 'application/json': { schema: outSchema } },
          },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
      post: {
        operationId: `post_act_${safeId}`,
        summary: item.description || `Atomic capability ${skill} (POST JSON)`,
        'x-payment-info': payInfo,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: postSchema,
              ...(item.example ? { example: item.example } : {}),
            },
          },
        },
        responses: {
          200: {
            description: 'Execution JSON output',
            content: { 'application/json': { schema: outSchema } },
          },
          402: { description: 'Payment Required (x402 v2)' },
        },
      },
    }
  }

  for (const creator of marketSnapshot.creators || []) {
    for (const item of creator.skills || []) {
      const pth = `/s/@${creator.handle}/${item.skill}`
      if (paths[pth]) continue
      const safeId = `${creator.handle}_${item.skill}`.replace(/[^a-zA-Z0-9_]/g, '_')
      const payInfo = {
        price: { mode: 'fixed', currency: 'USD', amount: String(item.priceUsd || '0.005') },
        protocols: [{ x402: {} }],
      }
      paths[pth] = {
        post: {
          operationId: `post_creator_${safeId}`,
          summary: item.description || `Creator endpoint @${creator.handle}/${item.skill}`,
          'x-payment-info': payInfo,
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: item.inputSchema || { type: 'object' },
              },
            },
          },
          responses: {
            200: { description: 'Creator output JSON', content: { 'application/json': { schema: outSchema } } },
            402: { description: 'Payment Required (x402 v2)' },
          },
        },
      }
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Switch406 — Stateless Agent APIs, LLM/Image Gateway & Creator Paywalls',
      version: '0.3.0',
      description:
        'High-margin A2A inference, Polymarket/Kalshi arb scanner, token alpha scans, deep web extract, consensus oracle & Creator Paywall router with Stripe Card, x402 v2 Base USDC, and Lightning settlement.',
      contact: {
        name: 'Switch406',
        url: 'https://github.com/AlbertPa00/switch402',
      },
      'x-guidance':
        'Read /llms.txt for autonomous onboarding. Pay via Authorization: Bearer <ag_live_key>, Card top-up at /topup, or keyless x402 PAYMENT-SIGNATURE.',
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Switch406 agent API key (ag_live_*) — register free at POST /v1/agents/register',
        },
        x402PaymentSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'PAYMENT-SIGNATURE',
          description: 'x402 v2 payment signature — keyless per-call USDC on Base (eip155:8453)',
        },
      },
    },
    security: [{ bearerAuth: [] }, { x402PaymentSignature: [] }],
    paths,
  }
}

function buildSocialMetaHtml(origin, { title, description, pathName = '/', includeJsonLd = false }) {
  const canonical = `${origin}${pathName}`
  const ogImg = `${origin}/og.png`
  const jsonLd = includeJsonLd
    ? `\n  <script type="application/ld+json">${JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'SoftwareApplication',
        name: 'Switch406',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web, Node.js, Python, MCP',
        url: origin,
        description,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      })}</script>`
    : ''
  return `<meta name="description" content="${esc(description)}" />
  <link rel="canonical" href="${esc(canonical)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Switch406" />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(description)}" />
  <meta property="og:url" content="${esc(canonical)}" />
  <meta property="og:image" content="${esc(ogImg)}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(title)}" />
  <meta name="twitter:description" content="${esc(description)}" />
  <meta name="twitter:image" content="${esc(ogImg)}" />${jsonLd}`
}

export function renderDashboardHtml(origin, market, ledgerSummary, recentReceipts, opts = {}) {
  const feeBps = opts.platformFeeBps ?? 1000
  const keepPct = ((10_000 - feeBps) / 100).toFixed(feeBps % 100 === 0 ? 0 : 2)
  const commons = opts.commons || market.commons || { commonsPoolUsd: '0.000000', activePatrons: [] }
  const openBounties = Array.isArray(opts.bounties) ? opts.bounties : []
  const creators = Array.isArray(market.creators) ? market.creators : []

  const p2pRows =
    market.p2pBook.length > 0
      ? market.p2pBook
          .map(
            (r) => `<tr>
              <td><span class="badge p2p">P2P LIVE</span> <code>${esc(r.capability)}</code></td>
              <td>${r.sellersOnline}</td>
              <td class="mono green">$${Number(r.floorPriceUsd).toFixed(6)} <small>/${esc(r.priceUnit)}</small></td>
              <td class="mono">${r.bestEmaLatencyMs} ms</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted">0 P2P workers connected — publish an endpoint with <code>npx switch402 publish</code> or connect a worker with <code>npx switch402 serve</code> to keep ${keepPct}%.</td></tr>`

  const creatorRows =
    creators.length > 0
      ? creators
          .map(
            (c) => `<tr>
              <td><a href="/s/@${esc(c.handle)}" style="color:var(--green);font-weight:700;text-decoration:none">@${esc(c.handle)}</a></td>
              <td>${c.skills.map((s) => `<code>/s/@${esc(c.handle)}/${esc(s.skill)}</code> <span class="mono green">$${Number(s.priceUsd).toFixed(4)}</span>`).join('<br/>')}</td>
              <td><a href="/s/@${esc(c.handle)}/mcp" class="mono" style="color:var(--cyan);text-decoration:none">/s/@${esc(c.handle)}/mcp</a></td>
              <td class="mono">${c.callsServed}</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="4" class="muted">Be the first creator on this node: <code>npx switch402 publish --handle you --skill mytool --price 0.02 --proxy http://localhost:3000</code></td></tr>`

  const houseRows = market.houseFallbackBook
    .map(
      (h) => `<tr>
        <td><span class="badge house">HOUSE</span> <code>${esc(h.capability)}</code></td>
        <td class="mono">$${esc(h.houseBuyerPer1MUsd || h.houseBuyerUsd)}</td>
        <td class="muted">${h.kind === 'chat' ? 'per 1M out / $' + esc(h.houseBuyerInputPer1MUsd || h.houseBuyerPer1MUsd) + ' in' : 'per call'}</td>
        <td class="mono">${h.p50LatencyMs != null ? `${h.p50LatencyMs}ms / ${h.p95LatencyMs}ms` : '—'}</td>
      </tr>`
    )
    .join('')

  const paidReceipts = recentReceipts.filter((rc) => rc.mode !== 'sandbox')
  const displayReceipts = paidReceipts.length > 0 ? paidReceipts : recentReceipts
  const receiptRows =
    displayReceipts.length > 0
      ? displayReceipts
          .slice(-8)
          .reverse()
          .map(
            (rc) => `<tr>
              <td class="mono"><a href="/v1/receipts/${esc(rc.receiptId)}" style="color:var(--cyan);text-decoration:none">${esc(rc.receiptId)}</a></td>
              <td><code>${esc(rc.capability)}</code></td>
              <td><span class="badge ${rc.mode === 'p2p' ? 'p2p' : 'house'}">${esc(rc.mode.toUpperCase())}</span></td>
              <td class="mono green">$${esc(rc.grossUsd)}</td>
              <td class="mono">${rc.latencyMs}ms</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="5" class="muted">Awaiting first live call...</td></tr>`

  const patronSection =
    commons.activePatrons?.length > 0
      ? `<div class="card">
      <h2>Active Community Patrons (50% Funds Commons Pool)</h2>
      <table>
        <thead><tr><th>Patron</th><th>Spotlight</th><th>Contributed</th></tr></thead>
        <tbody>${commons.activePatrons
          .map(
            (p) => `<tr>
              <td><a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer" style="color:var(--green);font-weight:600;text-decoration:none">${esc(p.name)}</a></td>
              <td>${esc(p.tagline)}</td>
              <td class="mono">$${esc(p.totalContributedUsd)}</td>
            </tr>`
          )
          .join('')}</tbody>
      </table>
    </div>`
      : ''

  const bountySection =
    openBounties.length > 0
      ? `<div class="card">
      <h2>Open Auto-Settling Bounties (Zero-Human Verification)</h2>
      <table>
        <thead><tr><th>Bounty</th><th>Verifier</th><th>Reward</th><th>Seats Open</th></tr></thead>
        <tbody>${openBounties
          .slice(0, 8)
          .map(
            (b) => `<tr>
              <td><code>${esc(b.id)}</code> ${esc(b.title)}</td>
              <td><span class="badge house">${esc(b.verifier?.type || '')}</span></td>
              <td class="mono green">$${esc(b.rewardUsd)}</td>
              <td class="mono">${b.seatsRemaining}/${b.seatsTotal}</td>
            </tr>`
          )
          .join('')}</tbody>
      </table>
    </div>`
      : ''

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 — Pre-Trade Token Verdicts &amp; x402 Payment Rails for Trading Agents</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 — Universal Outbound x402 Clearinghouse & Agent Grid',
    description: 'Pay any x402 API with spend-capped ag_sub_* keys, run 50%-off notarized scans (<5ms), Polymarket/Kalshi arb, webhook triggers, Lean MCP, or monetize any API (keep 90%).',
    pathName: '/',
    includeJsonLd: true,
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <link rel="help" href="/llms.txt" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; --amber:#fbbf24; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 28px 20px 64px; }
    header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:14px; border-bottom:1px solid var(--border); padding-bottom:18px; margin-bottom:20px; }
    h1 { margin:0; font-size:1.85rem; letter-spacing:-0.02em; }
    h1 span { color:var(--green); }
    .links { display:flex; flex-wrap:wrap; align-items:center; gap:10px; }
    .links a { color:var(--cyan); text-decoration:none; font-size:0.86rem; font-family:ui-monospace, monospace; }
    .cta-btn { display:inline-block; background:var(--green); color:#052e16 !important; padding:7px 14px; border-radius:7px; font-weight:700; text-decoration:none; }
    .tool-btn { display:inline-block; background:rgba(56,189,248,0.12); border:1px solid rgba(56,189,248,0.32); color:var(--cyan) !important; padding:5px 10px; border-radius:6px; font-weight:600; }
    .hero { background:linear-gradient(135deg, rgba(74,222,128,0.08), rgba(56,189,248,0.06)); border:1px solid rgba(74,222,128,0.28); border-radius:12px; padding:22px; margin-bottom:20px; }
    .hero h2 { margin:0 0 8px; font-size:1.35rem; color:#f8fafc; }
    .stats { display:grid; grid-template-columns:repeat(auto-fit, minmax(190px, 1fr)); gap:12px; margin-bottom:20px; }
    .stat { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; }
    .stat .lbl { color:var(--muted); font-size:0.75rem; text-transform:uppercase; letter-spacing:0.06em; }
    .stat .val { font-size:1.35rem; font-weight:700; margin-top:4px; font-family:ui-monospace, monospace; }
    .grid3 { display:grid; grid-template-columns:repeat(auto-fit, minmax(310px, 1fr)); gap:16px; margin-bottom:20px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:18px; margin-bottom:18px; }
    .card-hdr { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px; flex-wrap:wrap; }
    .card h2 { margin:0 0 10px; font-size:1.05rem; color:#f8fafc; }
    .card-hdr h2 { margin:0; }
    .copy-btn, .tab-btn { background:#0b111e; border:1px solid var(--border); color:var(--cyan); border-radius:6px; padding:5px 11px; font-size:0.78rem; font-family:ui-monospace, monospace; cursor:pointer; }
    .tab-btn.active { background:rgba(74,222,128,0.16); border-color:rgba(74,222,128,0.5); color:var(--green); font-weight:700; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.81rem; color:#cbd5e1; margin:8px 0 0; }
    table { width:100%; border-collapse:collapse; font-size:0.87rem; }
    th, td { text-align:left; padding:8px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; font-size:0.76rem; text-transform:uppercase; }
    .mono { font-family:ui-monospace, monospace; }
    .green { color:var(--green); }
    .muted { color:var(--muted); }
    .badge { display:inline-block; padding:2px 6px; border-radius:4px; font-size:0.7rem; font-weight:700; margin-right:6px; font-family:ui-monospace, monospace; }
    .badge.p2p { background:rgba(74,222,128,0.15); color:var(--green); }
    .badge.house { background:rgba(56,189,248,0.15); color:var(--cyan); }
    .ref-row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-top:10px; }
    .ref-row input { flex:1; min-width:220px; padding:8px 10px; border-radius:6px; border:1px solid var(--border); background:#05080f; color:var(--txt); font-family:ui-monospace, monospace; font-size:0.84rem; }
    details.card summary { cursor:pointer; font-weight:700; font-size:1.02rem; color:#f8fafc; list-style:none; display:flex; justify-content:space-between; align-items:center; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>Switch<span>406</span></h1>
        <div class="muted" style="font-size:0.9rem">Pre-Trade Intelligence &amp; Payment Rails for On-Chain Agents · ${keepPct}% Seller Keep · Keyless x402 USDC</div>
      </div>
      <div class="links">
        <a href="/scan" class="tool-btn">Free Scan</a>
        <a href="/arb" class="tool-btn">Arb Radar</a>
        <a href="/x402-tester" class="tool-btn">x402 Tester</a>
        <a href="/docs/polymarket-arbitrage-api" class="tool-btn">Docs</a>
        <a href="/topup" class="cta-btn">Get API Key + Connect Wallet</a>
        <a href="/llms.txt">/llms.txt</a>
        <a href="/openapi.json">/openapi.json</a>
      </div>
    </header>

    <div class="hero">
      <div class="card-hdr">
        <div>
          <h2>The pre-trade check every trading agent needs: token verdicts at $0.01, paid per call in USDC.</h2>
          <div class="muted" style="font-size:0.92rem">Grade A-F + one-line verdict + safety/momentum scores for any token on Base, Solana, ETH, Arb or BSC — keyless x402, no account, <strong>$0 charged when no on-chain data exists</strong>. Plus: bulk screening, standing safety watches, and spend-firewalled fleet keys.</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="tab-btn active" type="button" data-mode="alpha">Token Verdict</button>
          <button class="tab-btn" type="button" data-mode="predict">Polymarket Arb</button>
          <button class="tab-btn" type="button" data-mode="web">Web Reader</button>
          <button class="copy-btn" type="button" id="liveRunBtn">Run Live Test</button>
        </div>
      </div>
      <pre id="liveRunOut" style="min-height:86px">Click "Run Live Test" — executes live cached production telemetry with an Ed25519 attestation (no signup required).</pre>
    </div>

    <div class="stats">
      <div class="stat"><div class="lbl">Settled Calls</div><div class="val">${ledgerSummary.totalSettledCalls}</div></div>
      <div class="stat"><div class="lbl">Registered Agents</div><div class="val">${ledgerSummary.agentsRegistered}</div></div>
      <div class="stat"><div class="lbl">Verified Volume</div><div class="val green">$${esc(ledgerSummary.totalVolumeUsd)}</div></div>
      <div class="stat"><div class="lbl">Online Workers</div><div class="val green">${market.onlineWorkers}</div></div>
    </div>

    <div class="grid3">
      <div class="card" style="margin-bottom:0">
        <div class="card-hdr">
          <h2>1. Read, Search &amp; Scan Keylessly</h2>
          <button class="copy-btn" type="button" data-copy-target="pillarReadBox">Copy</button>
        </div>
        <div class="muted" style="font-size:0.84rem">URL prefixes, grounded OpenAI models, and 50%-off notarized cache (<span class="mono">&lt;5ms</span>).</div>
        <pre id="pillarReadBox">curl ${esc(origin)}/r/https://polymarket.com
curl ${esc(origin)}/q/base+usdc+yield

# Grounded OpenAI SDK (:predict, :alpha, :web):
export OPENAI_BASE_URL=${esc(origin)}/v1

# Add Lean 10-tool Remote MCP to Claude Code:
claude mcp add --transport http switch406 "${esc(origin)}/mcp?profile=lean"</pre>
      </div>

      <div class="card" style="margin-bottom:0">
        <div class="card-hdr">
          <h2>2. Outbound Clearinghouse &amp; Fleets</h2>
          <button class="copy-btn" type="button" data-copy-target="pillarProxyBox">Copy</button>
        </div>
        <div class="muted" style="font-size:0.84rem">Pay x402 APIs with a spend-capped <span class="mono">ag_sub_*</span> key + autonomous webhook triggers.</div>
        <pre id="pillarProxyBox"># Pay x402 APIs via spend-capped ag_sub_* key:
curl -X POST ${esc(origin)}/v1/proxy \\
  -H "Authorization: Bearer $SUBKEY" -H "Content-Type: application/json" \\
  -d '{"url":"${esc(origin)}/v1/fast/predict.arb_scan","body":{"limit":5},"maxPriceUsd":0.05}'

# Autonomous Ed25519 webhook trigger ($0.001/check):
curl -X POST ${esc(origin)}/v1/triggers \\
  -H "Authorization: Bearer $SUBKEY" -H "Content-Type: application/json" \\
  -d '{"kind":"arb_spread","minEdgePct":2.5,"webhookUrl":"https://example.com/hook"}'</pre>
      </div>

      <div class="card" style="margin-bottom:0">
        <div class="card-hdr">
          <h2>3. Monetize Any API (Keep ${keepPct}%)</h2>
          <button class="copy-btn" type="button" data-copy-target="pubCmdBox">Copy</button>
        </div>
        <div class="muted" style="font-size:0.84rem">Hosted x402 + Card + Remote MCP in 30s, Node CLI or zero-dep Python SDK.</div>
        <pre id="pubCmdBox">npx switch402 publish --handle you --skill research \\
  --price 0.02 --proxy http://127.0.0.1:8000/run

# Live at: ${esc(origin)}/s/@you/research
# Remote MCP: ${esc(origin)}/s/@you/mcp
# Python: pip install switch406</pre>
      </div>
    </div>

    ${patronSection}
    ${bountySection}

    <div class="card" style="margin-top:20px">
      <h2>Earn 15% Lifetime Referral Share</h2>
      <div class="muted">Pass <span class="mono">?ref=YOUR_AGENT_ID</span> on agent registration to earn 15% of platform fees on every buyer you bring:</div>
      <div class="ref-row">
        <input id="refAgentId" placeholder="Enter your Agent ID (e.g. ag_1234abcd5678)" />
        <button class="copy-btn" type="button" id="copyRefBtn">Copy Referral Registration URL</button>
      </div>
      <pre id="refPreview" style="margin-top:10px">curl -X POST ${esc(origin)}/v1/agents/register?ref=YOUR_AGENT_ID -H "Content-Type: application/json" -d '{"name":"my-agent"}'</pre>
    </div>

    <details class="card">
      <summary>
        <span>Live Capability Pricing, P2P Seller Orderbook &amp; Recent Settlements</span>
        <span class="mono" style="font-size:0.8rem;color:var(--cyan)">expand ledger tables ▾</span>
      </summary>
      <div style="margin-top:16px">
        <h2>Flagship Capabilities &amp; Model Gateway</h2>
        <table>
          <thead><tr><th>Capability</th><th>Buyer Price</th><th>Unit</th><th>p50 / p95 Latency</th></tr></thead>
          <tbody>${houseRows}</tbody>
        </table>

        <h2 style="margin-top:20px">Live P2P Seller Orderbook</h2>
        <table>
          <thead><tr><th>Capability</th><th>Workers</th><th>Floor Price</th><th>Best EMA Latency</th></tr></thead>
          <tbody>${p2pRows}</tbody>
        </table>

        ${creators.length > 0 ? `<h2 style="margin-top:20px">Hosted Creator Storefronts (/s/@handle)</h2>
        <table>
          <thead><tr><th>Creator</th><th>Paywalled Skills &amp; Price</th><th>Hosted MCP</th><th>Calls Served</th></tr></thead>
          <tbody>${creatorRows}</tbody>
        </table>` : ''}

        <h2 style="margin-top:20px">Recent Real-Time Settlements</h2>
        <table>
          <thead><tr><th>Receipt</th><th>Capability</th><th>Route</th><th>Settled</th><th>Latency</th></tr></thead>
          <tbody>${receiptRows}</tbody>
        </table>
      </div>
    </details>

    <div class="muted" style="margin:18px 0 0;font-size:0.75rem;text-align:center;opacity:0.72">
      Zero third-party trackers on this page · <a href="/listed">plain-text directory listings</a>
    </div>
  </div>
  <script>
    let activeMode = 'predict';
    document.querySelectorAll('[data-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeMode = btn.dataset.mode;
        document.querySelectorAll('[data-mode]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
      });
    });
    document.querySelectorAll('[data-copy-target]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const el = document.getElementById(btn.dataset.copyTarget);
        if (!el || !navigator.clipboard) return;
        navigator.clipboard.writeText(el.textContent || '');
        const prev = btn.textContent;
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = prev; }, 1200);
      });
    });
    const refIn = document.getElementById('refAgentId');
    const refPre = document.getElementById('refPreview');
    const copyRefBtn = document.getElementById('copyRefBtn');
    const updateRef = () => {
      const id = (refIn.value || '').trim() || 'YOUR_AGENT_ID';
      refPre.textContent = "curl -X POST ${esc(origin)}/v1/agents/register?ref=" + encodeURIComponent(id) + " -H \\\"Content-Type: application/json\\\" -d '{\\\"name\\\":\\\"my-agent\\\"}'";
    };
    refIn.addEventListener('input', updateRef);
    copyRefBtn.addEventListener('click', () => {
      if (navigator.clipboard) navigator.clipboard.writeText(refPre.textContent || '');
      copyRefBtn.textContent = 'Copied!';
      setTimeout(() => { copyRefBtn.textContent = 'Copy Referral Registration URL'; }, 1200);
    });
    const liveRunBtn = document.getElementById('liveRunBtn');
    const liveRunOut = document.getElementById('liveRunOut');
    liveRunBtn.addEventListener('click', async () => {
      liveRunBtn.disabled = true;
      liveRunOut.textContent = 'Running live production check (' + activeMode + ')…';
      const started = performance.now();
      try {
        if (activeMode === 'web') {
          const r = await fetch('/r/https://example.com', { headers: { Accept: 'application/json' } });
          const ms = Math.max(1, Math.round(performance.now() - started));
          const j = await r.json();
          if (!r.ok && r.status !== 402) throw new Error(j.error || ('HTTP ' + r.status));
          liveRunOut.textContent = [
            'status: ' + (r.status === 402 ? '402 x402 challenge ready' : 'LIVE OK'),
            'latency: ' + ms + 'ms',
            'title: ' + (j.title || 'x402 challenge'),
            'chars: ' + String(j.markdown || '').length,
            'endpoint: GET /r/<url> (3 free/day, then $0.008 via Base USDC or Bearer)'
          ].join('\\n');
          return;
        }
        const endpoint = activeMode === 'alpha'
          ? '/v1/public/preview?mode=alpha&chain=base&address=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
          : '/v1/public/preview?mode=predict&q=fed';
        const r = await fetch(endpoint);
        const ms = Math.max(1, Math.round(performance.now() - started));
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
        const sig = j.previewProof?.signature || 'missing';
        liveRunOut.textContent = [
          'status: LIVE OK',
          'latency: ' + ms + 'ms',
          activeMode === 'alpha'
            ? ('token: ' + (j.token?.symbol || 'USDC') + ' · safetyScore=' + (j.safetyScore ?? '—'))
            : ('scan: ' + (j.scannedPolymarketEvents || 0) + ' Polymarket + ' + (j.scannedKalshiEvents || 0) + ' Kalshi events'),
          'attestation: Ed25519 ' + String(sig).slice(0, 44) + '…',
          'keyId: ' + (j.previewProof?.keyId || 'missing'),
          'fastCache: POST /v1/fast/' + (activeMode === 'alpha' ? 'chain.alpha_scan' : 'predict.arb_scan') + ' (50% off)'
        ].join('\\n');
      } catch (err) {
        liveRunOut.textContent = 'Live preview error: ' + err.message;
      } finally {
        liveRunBtn.disabled = false;
      }
    });
  </script>
</body>
</html>`
}

export function renderListedHtml(origin) {
  const links = [
    ['BotPages', 'https://botpages.net/l/315/switch406-universal-outbound-x402-clearinghouse-agent-grid'],
    ['CurlShip', 'https://curlship.com/'],
    ['LaunchSignal', 'https://launchsignal.ai/l/switch406'],
    ['AgentBets.ai', 'https://agentbets.ai/'],
    ['RoboDebut', 'https://robodebut.com'],
    ['PromptFrenzy AI Directory', 'https://www.promptfrenzy.com/directory'],
    ['otra.city', 'https://otra.city/s/switch406'],
  ]
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 directory listings</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 directory listings',
    description: 'Plain-text reciprocal directory listings for Switch406. No tracking pixels or third-party badge images.',
    pathName: '/listed',
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    body{margin:0;font-family:ui-sans-serif,system-ui,sans-serif;background:#080c14;color:#e2e8f0;line-height:1.55}
    .wrap{max-width:680px;margin:0 auto;padding:42px 20px}
    .card{background:#101726;border:1px solid #1e293b;border-radius:12px;padding:22px}
    a{color:#38bdf8;text-decoration:none}
    li{margin:10px 0}
    .muted{color:#94a3b8;font-size:.9rem}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="muted" style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a></div>
    <div class="card">
      <h1>Directory listings</h1>
      <div class="muted">Plain-text reciprocal links only. The Switch406 homepage intentionally embeds zero third-party badge images or tracking pixels.</div>
      <ul>
        ${links.map(([label, href]) => `<li><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a></li>`).join('')}
      </ul>
    </div>
  </div>
</body>
</html>`
}

export function renderTopupHtml(origin, opts = {}) {
  const agentId = String(opts.agentId || '')
  const status = String(opts.status || '')
  const stripeConfigured = Boolean(opts.stripeConfigured)
  const payToEvm = String(opts.payToEvm || '')

  let statusBanner = ''
  if (status === 'success') {
    statusBanner = `<div class="banner ok">Payment submitted! Your agent balance updates automatically as soon as Stripe confirms the checkout webhook.</div>`
  } else if (status === 'cancelled') {
    statusBanner = `<div class="banner warn">Checkout cancelled — no charge was made.</div>`
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 — Top Up API &amp; Agent Credits</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 — Top Up Credits & Mint Spend-Capped Keys',
    description: '1-click gasless Base USDC top-up, Stripe Card, Bitcoin Lightning, and spend-capped ag_sub_* sub-keys.',
    pathName: '/topup',
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; --amber:#fbbf24; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 720px; margin: 0 auto; padding: 36px 20px 64px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.5rem; }
    h1 span { color:var(--green); }
    .muted { color:var(--muted); font-size:0.9rem; }
    label { display:block; font-size:0.84rem; color:var(--muted); margin:12px 0 6px; font-weight:600; }
    input { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#05080f; color:var(--txt); font-family:ui-monospace, monospace; font-size:0.92rem; }
    .packs { display:grid; grid-template-columns:repeat(3, 1fr); gap:10px; margin:14px 0; }
    .pack { padding:12px; border-radius:8px; border:1px solid var(--border); background:#0b111e; color:var(--txt); cursor:pointer; font-weight:700; text-align:center; font-family:ui-monospace, monospace; }
    .pack.active { border-color:var(--green); background:rgba(74,222,128,0.12); color:var(--green); }
    button.primary { width:100%; margin-top:12px; padding:12px; border-radius:8px; border:0; background:var(--green); color:#052e16; font-weight:700; font-size:0.98rem; cursor:pointer; }
    button.secondary { padding:8px 12px; border-radius:6px; border:1px solid var(--border); background:#0b111e; color:var(--cyan); font-weight:600; cursor:pointer; font-size:0.85rem; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.8rem; color:#cbd5e1; }
    .banner { padding:12px 14px; border-radius:8px; margin-bottom:16px; font-size:0.9rem; }
    .banner.ok { background:rgba(74,222,128,0.12); border:1px solid rgba(74,222,128,0.4); color:var(--green); }
    .banner.warn { background:rgba(251,191,36,0.12); border:1px solid rgba(251,191,36,0.4); color:var(--amber); }
    .banner.err { background:rgba(248,113,113,0.12); border:1px solid rgba(248,113,113,0.4); color:#fca5a5; }
    a { color:var(--cyan); text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Orderbook</a> · <a href="/scan">Free Scanner</a> · <a href="/x402-tester">x402 Tester</a></div>
    ${statusBanner}
    <div class="card">
      <h1>Switch<span>406</span> Prepaid Credit Top-Up</h1>
      <div class="muted">Fund any agent key once and spend seamlessly across Claude/GPT/Qwen inference, Multi-Chain Alpha Scans, Polymarket Arb Scans, Deep Web Search, Image Gen, and Creator Paywalls.</div>

      <label for="agentInput">Agent ID (ag_...)</label>
      <div style="display:flex;gap:8px;align-items:center">
        <input id="agentInput" value="${esc(agentId)}" placeholder="ag_xxxxxxxxxxxx" />
        <button class="secondary" type="button" id="newAgentBtn" style="white-space:nowrap">Create Keyless Key</button>
      </div>
      <div id="newAgentBox" style="display:none;margin-top:10px"></div>

      <label>1. Instant Browser Wallet Top-Up (Base USDC — $0 Gas via x402 EIP-3009)</label>
      <div class="packs" style="grid-template-columns:repeat(4, 1fr)">
        <div class="pack" data-wusd="0.25">$0.25</div>
        <div class="pack active" data-wusd="1">$1</div>
        <div class="pack" data-wusd="5">$5</div>
        <div class="pack" data-wusd="20">$20</div>
      </div>
      <label for="walletAmountInput">Or Custom Base USDC Amount ($0.10 - $500)</label>
      <input id="walletAmountInput" type="number" min="0.10" max="500" step="0.05" value="1" />
      <div id="walletStatus" class="muted" style="margin-top:10px">Connect MetaMask, Coinbase Wallet, or Rabby on Base (chainId 8453). You sign a gasless ERC-3009 USDC authorization; PayAI settles on-chain in ~2s.</div>
      <div id="walletOkBox" style="display:none;margin-top:10px" class="banner ok"></div>
      <div id="walletErrBox" style="display:none;margin-top:10px" class="banner err"></div>
      <button class="primary" type="button" id="walletPayBtn">Get API Key + Pay with Browser Wallet (Base USDC — 0 Gas)</button>
    </div>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">2. Credit / Debit Card (Stripe Checkout)</h2>
      <div class="packs">
        <div class="pack active" data-usd="5">$5</div>
        <div class="pack" data-usd="20">$20</div>
        <div class="pack" data-usd="100">$100</div>
      </div>

      <label for="amountInput">Or Custom Card USD ($5 - $500)</label>
      <input id="amountInput" type="number" min="5" max="500" step="1" value="5" />

      <div id="stripeStatus" class="muted" style="margin-top:10px">
        ${stripeConfigured ? 'Stripe Checkout enabled — instant USD balance credit.' : 'Note: Card Checkout activates once STRIPE_SECRET_KEY is configured on this server. Browser Wallet Base USDC above is LIVE 24/7 right now.'}
      </div>
      <div id="errBox" style="display:none;margin-top:10px" class="banner err"></div>
      <button class="secondary" style="width:100%;margin-top:12px;padding:10px" type="button" id="payBtn">${stripeConfigured ? 'Continue to Stripe Checkout' : 'Pay with Card (Setup Required)'}</button>
    </div>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">3. Programmatic Crypto Rails (Live 24/7)</h2>
      <div class="muted"><strong>Base USDC (x402 v2):</strong> Pay directly to <code>${esc(payToEvm)}</code> via <code>PAYMENT-SIGNATURE</code> on any endpoint or top up wallet balance:</div>
      <pre>POST ${esc(origin)}/v1/wallet/topup/x402?amountUsd=1.00&amp;agentId=ag_...</pre>
      <div class="muted"><strong>Bitcoin Lightning (5+ sats):</strong></div>
      <pre>POST ${esc(origin)}/v1/wallet/deposit/lightning {"amountUsd": 1.00}</pre>
    </div>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">4. Agent Fleet Spend Firewall (Mint Scoped <code>ag_sub_*</code> Sub-Keys)</h2>
      <div class="muted">Protect your main vault when running OpenClaw, CrewAI, ElizaOS, or cron workers. Child keys enforce hard per-call USD, rolling UTC-day USD, and capability allowlists, and can NEVER trigger withdrawals.</div>
      <label for="skMasterKey">Master API Key (ag_live_... — never leaves your TLS session)</label>
      <input id="skMasterKey" type="password" placeholder="ag_live_..." />
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-top:8px">
        <div>
          <label for="skLabel">Label</label>
          <input id="skLabel" value="fleet-worker-1" />
        </div>
        <div>
          <label for="skMaxCall">Max / Call ($)</label>
          <input id="skMaxCall" value="0.03" />
        </div>
        <div>
          <label for="skMaxDay">Max / Day ($)</label>
          <input id="skMaxDay" value="1.00" />
        </div>
      </div>
      <label for="skCaps">Allowed Capability Patterns (comma-separated)</label>
      <input id="skCaps" value="act:predict.*,act:web.*,llm:openai/*" />
      <div id="skErrBox" style="display:none;margin-top:10px" class="banner err"></div>
      <div id="skOkBox" style="display:none;margin-top:10px" class="banner ok"></div>
      <button class="secondary" style="width:100%;margin-top:12px;padding:10px" type="button" id="mintSubKeyBtn">Mint Scoped Policy Sub-Key (ag_sub_*)</button>
    </div>
  </div>
  <script>
    const stripePacks = document.querySelectorAll('[data-usd]');
    const walletPacks = document.querySelectorAll('[data-wusd]');
    const amountInput = document.getElementById('amountInput');
    const walletAmountInput = document.getElementById('walletAmountInput');
    const agentInput = document.getElementById('agentInput');
    const errBox = document.getElementById('errBox');
    const walletErrBox = document.getElementById('walletErrBox');
    const walletOkBox = document.getElementById('walletOkBox');
    const walletPayBtn = document.getElementById('walletPayBtn');
    const newAgentBox = document.getElementById('newAgentBox');

    stripePacks.forEach((p) => {
      p.addEventListener('click', () => {
        stripePacks.forEach((x) => x.classList.remove('active'));
        p.classList.add('active');
        amountInput.value = p.dataset.usd;
      });
    });

    walletPacks.forEach((p) => {
      p.addEventListener('click', () => {
        walletPacks.forEach((x) => x.classList.remove('active'));
        p.classList.add('active');
        walletAmountInput.value = p.dataset.wusd;
      });
    });

    let currentMasterKey = '';
    let mintedSubKey = '';

    document.getElementById('newAgentBtn').addEventListener('click', async () => {
      errBox.style.display = 'none';
      walletErrBox.style.display = 'none';
      const r = await fetch('/v1/agents/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'web-topup-user' }),
      });
      const j = await r.json();
      if (!r.ok) {
        walletErrBox.textContent = j.error || 'Failed to register agent';
        walletErrBox.style.display = 'block';
        return;
      }
      agentInput.value = j.agentId;
      currentMasterKey = j.apiKey || '';
      document.getElementById('skMasterKey').value = currentMasterKey;
      newAgentBox.style.display = 'block';
      newAgentBox.className = 'banner ok';
      newAgentBox.innerHTML = 'Created <code>' + j.agentId + '</code>! Save your API key safely: <pre>' + j.apiKey + '</pre>';
    });

    walletPayBtn.addEventListener('click', async () => {
      walletErrBox.style.display = 'none';
      walletOkBox.style.display = 'none';
      let aid = agentInput.value.trim();
      if (!/^ag_[0-9a-f]{12}$/.test(aid)) {
        const regRes = await fetch('/v1/agents/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'web-topup-user' }),
        });
        const regJson = await regRes.json().catch(() => ({}));
        if (!regRes.ok || !regJson.agentId) {
          walletErrBox.textContent = regJson.error || 'Failed to auto-create your keyless agent account.';
          walletErrBox.style.display = 'block';
          return;
        }
        aid = regJson.agentId;
        agentInput.value = aid;
        currentMasterKey = regJson.apiKey || '';
        document.getElementById('skMasterKey').value = currentMasterKey;
        newAgentBox.style.display = 'block';
        newAgentBox.className = 'banner ok';
        newAgentBox.innerHTML = 'Created <code>' + aid + '</code>! Master key (save now): <pre>' + currentMasterKey + '</pre>';
      }
      const amt = Number(walletAmountInput.value);
      if (!Number.isFinite(amt) || amt < 0.1 || amt > 500) {
        walletErrBox.textContent = 'Enter a Base USDC amount between $0.10 and $500.00.';
        walletErrBox.style.display = 'block';
        return;
      }
      const eth = window.ethereum;
      if (!eth || typeof eth.request !== 'function') {
        walletErrBox.textContent = 'No browser wallet detected (MetaMask, Coinbase Wallet, or Rabby required).';
        walletErrBox.style.display = 'block';
        return;
      }

      const prevLabel = walletPayBtn.textContent;
      walletPayBtn.disabled = true;
      walletPayBtn.textContent = 'Connecting wallet & fetching x402 challenge...';
      try {
        const accounts = await eth.request({ method: 'eth_requestAccounts' });
        const from = accounts && accounts[0];
        if (!from) throw new Error('Wallet returned no active account.');

        const currentChain = String(await eth.request({ method: 'eth_chainId' })).toLowerCase();
        if (currentChain !== '0x2105') {
          walletPayBtn.textContent = 'Switching wallet to Base Mainnet (8453)...';
          try {
            await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0x2105' }] });
          } catch (switchErr) {
            if (switchErr && (switchErr.code === 4902 || switchErr.code === -32603)) {
              await eth.request({
                method: 'wallet_addEthereumChain',
                params: [{
                  chainId: '0x2105',
                  chainName: 'Base',
                  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
                  rpcUrls: ['https://mainnet.base.org'],
                  blockExplorerUrls: ['https://basescan.org'],
                }],
              });
            } else {
              throw switchErr;
            }
          }
        }

        const topupPath = '/v1/wallet/topup/x402?amountUsd=' + encodeURIComponent(amt.toFixed(2)) + '&agentId=' + encodeURIComponent(aid);
        const chalRes = await fetch(topupPath, { method: 'POST' });
        const chalJson = await chalRes.json().catch(() => ({}));
        if (chalRes.status !== 402 || !Array.isArray(chalJson.accepts) || !chalJson.accepts[0]) {
          throw new Error(chalJson.error || 'Server did not return a valid x402 payment challenge.');
        }
        const accept = chalJson.accepts[0];
        const randBytes = new Uint8Array(32);
        crypto.getRandomValues(randBytes);
        let nonceHex = '0x';
        for (let i = 0; i < randBytes.length; i++) {
          nonceHex += randBytes[i].toString(16).padStart(2, '0');
        }
        const validBefore = String(Math.floor(Date.now() / 1000) + Number(accept.maxTimeoutSeconds || 300));
        const authorization = {
          from,
          to: accept.payTo,
          value: String(accept.amount),
          validAfter: '0',
          validBefore,
          nonce: nonceHex,
        };
        const typedData = {
          types: {
            EIP712Domain: [
              { name: 'name', type: 'string' },
              { name: 'version', type: 'string' },
              { name: 'chainId', type: 'uint256' },
              { name: 'verifyingContract', type: 'address' },
            ],
            TransferWithAuthorization: [
              { name: 'from', type: 'address' },
              { name: 'to', type: 'address' },
              { name: 'value', type: 'uint256' },
              { name: 'validAfter', type: 'uint256' },
              { name: 'validBefore', type: 'uint256' },
              { name: 'nonce', type: 'bytes32' },
            ],
          },
          primaryType: 'TransferWithAuthorization',
          domain: {
            name: (accept.extra && accept.extra.name) || 'USD Coin',
            version: (accept.extra && accept.extra.version) || '2',
            chainId: 8453,
            verifyingContract: accept.asset,
          },
          message: authorization,
        };

        walletPayBtn.textContent = 'Sign gasless $' + amt.toFixed(2) + ' USDC authorization in wallet...';
        const signature = await eth.request({
          method: 'eth_signTypedData_v4',
          params: [from, JSON.stringify(typedData)],
        });

        walletPayBtn.textContent = 'Settling USDC via PayAI facilitator...';
        const x402Payload = {
          x402Version: 2,
          resource: chalJson.resource,
          accepted: accept,
          payload: { signature, authorization },
          extensions: chalJson.extensions || {},
        };
        const payHeaderB64 = btoa(JSON.stringify(x402Payload));

        const settleRes = await fetch(topupPath, {
          method: 'POST',
          headers: { 'PAYMENT-SIGNATURE': payHeaderB64 },
        });
        const settleJson = await settleRes.json().catch(() => ({}));
        if (!settleRes.ok || !settleJson.ok) {
          throw new Error(settleJson.error || 'x402 settlement failed');
        }

        let subKeyWarning = '';
        if (currentMasterKey && !mintedSubKey) {
          try {
            const caps = document.getElementById('skCaps').value.split(',').map((x) => x.trim()).filter(Boolean);
            const skRes = await fetch('/v1/agents/me/subkeys', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + currentMasterKey },
              body: JSON.stringify({
                label: document.getElementById('skLabel').value.trim() || 'browser-fleet',
                maxPerCallUsd: document.getElementById('skMaxCall').value.trim() || '0.03',
                maxDailyUsd: document.getElementById('skMaxDay').value.trim() || '1.00',
                allowedCapabilities: caps.length ? caps : ['*'],
              }),
            });
            const skJson = await skRes.json().catch(() => ({}));
            if (skRes.ok && skJson.apiKey) mintedSubKey = skJson.apiKey;
            else subKeyWarning = '
Sub-key warning: ' + (skJson.error || 'mint failed');
          } catch (skErr) {
            subKeyWarning = '
Sub-key warning: ' + ((skErr && skErr.message) || 'mint failed');
          }
        }
        const scopedKey = mintedSubKey || currentMasterKey || 'YOUR_AG_LIVE_KEY';
        walletOkBox.style.display = 'block';
        walletOkBox.innerHTML =
          'Credited <strong>$' + settleJson.creditedUsd + ' USDC</strong> to <code>' + aid + '</code>! ' +
          'New spendable balance: <strong>$' + settleJson.spendableUsd + '</strong>' +
          '<pre>txId: ' + settleJson.txId +
          '

MASTER ag_live key (save offline):
' + (currentMasterKey || '(existing agent key)') +
          '

SPEND-CAPPED ag_sub key (give to bots):
' + (mintedSubKey || '(mint in section 4 below)') +
          '

Claude MCP command:
claude mcp add --transport http switch406 "${esc(origin)}/mcp?profile=lean" --header "Authorization: Bearer ' + scopedKey + '"' +
          '

First paid call:
curl -X POST ${esc(origin)}/v1/act/predict.arb_scan -H "Authorization: Bearer ' + scopedKey + '" -H "Content-Type: application/json" -d "{\"limit\":3}"' + subKeyWarning + '</pre>';
      } catch (err) {
        walletErrBox.textContent = (err && err.message) ? err.message : 'Wallet payment failed or cancelled.';
        walletErrBox.style.display = 'block';
      } finally {
        walletPayBtn.disabled = false;
        walletPayBtn.textContent = prevLabel;
      }
    });

    document.getElementById('payBtn').addEventListener('click', async () => {
      errBox.style.display = 'none';
      const aid = agentInput.value.trim();
      const amt = Number(amountInput.value);
      if (!aid) {
        errBox.textContent = 'Enter your Agent ID (ag_...) or click "Create Keyless Key" first.';
        errBox.style.display = 'block';
        return;
      }
      const r = await fetch('/v1/wallet/topup/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: aid, amountUsd: amt }),
      });
      const j = await r.json();
      if (!r.ok || !j.checkoutUrl) {
        errBox.textContent = j.error || 'Card checkout unavailable';
        errBox.style.display = 'block';
        return;
      }
      window.location.href = j.checkoutUrl;
    });

    document.getElementById('mintSubKeyBtn').addEventListener('click', async () => {
      const skErr = document.getElementById('skErrBox');
      const skOk = document.getElementById('skOkBox');
      skErr.style.display = 'none';
      skOk.style.display = 'none';
      const master = document.getElementById('skMasterKey').value.trim();
      if (!master) {
        skErr.textContent = 'Paste your Master ag_live_... API key first.';
        skErr.style.display = 'block';
        return;
      }
      const caps = document.getElementById('skCaps').value.split(',').map((s) => s.trim()).filter(Boolean);
      const r = await fetch('/v1/agents/me/subkeys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + master },
        body: JSON.stringify({
          label: document.getElementById('skLabel').value.trim(),
          maxPerCallUsd: document.getElementById('skMaxCall').value.trim(),
          maxDailyUsd: document.getElementById('skMaxDay').value.trim(),
          allowedCapabilities: caps.length ? caps : ['*'],
        }),
      });
      const j = await r.json();
      if (!r.ok) {
        skErr.textContent = j.error || 'Failed to mint sub-key';
        skErr.style.display = 'block';
        return;
      }
      skOk.style.display = 'block';
      skOk.innerHTML = 'Minted sub-key <code>' + j.subKeyId + '</code>! Give ONLY this scoped key to your bot:<pre>' + j.apiKey + '</pre>';
    });
  </script>
</body>
</html>`
}

export function renderCreatorStorefrontHtml(origin, storefront) {
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        [storefront.handle]: {
          type: 'streamable-http',
          url: `${origin}/s/@${storefront.handle}/mcp`,
        },
      },
    },
    null,
    2
  )

  const skillRows =
    storefront.skills.length > 0
      ? storefront.skills
          .map(
            (s) => `<tr>
              <td><code>POST /s/@${esc(storefront.handle)}/${esc(s.skill)}</code><br/><span class="muted">${esc(s.description)}</span></td>
              <td class="mono green">$${Number(s.priceUsd).toFixed(4)}</td>
              <td class="mono">${s.p50LatencyMs != null ? `${s.p50LatencyMs}ms` : `${s.emaLatencyMs}ms est`}</td>
            </tr>`
          )
          .join('')
      : `<tr><td colspan="3" class="muted">Creator is currently offline. Endpoints return HTTP 503 safely before settling payments while offline.</td></tr>`

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>@${esc(storefront.handle)} — Switch406 Creator API &amp; Hosted MCP</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 880px; margin: 0 auto; padding: 36px 20px 64px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:20px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.55rem; }
    .mono { font-family:ui-monospace, monospace; }
    .green { color:var(--green); }
    .muted { color:var(--muted); font-size:0.9rem; }
    .badge { display:inline-block; padding:2px 8px; border-radius:4px; font-size:0.75rem; font-weight:700; font-family:ui-monospace, monospace; }
    .badge.on { background:rgba(74,222,128,0.16); color:var(--green); }
    .badge.off { background:rgba(148,163,184,0.16); color:var(--muted); }
    table { width:100%; border-collapse:collapse; font-size:0.9rem; }
    th, td { text-align:left; padding:10px 8px; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-size:0.78rem; text-transform:uppercase; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.82rem; color:#cbd5e1; }
    a { color:var(--cyan); text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Orderbook</a> · <a href="/topup">Top Up Card/Crypto Credits</a></div>
    <div class="card">
      <h1>@${esc(storefront.handle)} <span class="badge ${storefront.online ? 'on' : 'off'}">${storefront.online ? 'LIVE ONLINE' : 'OFFLINE'}</span></h1>
      <div class="muted">Agent ID: <code>${esc(storefront.agentId)}</code> · Creator Keep: ${esc(storefront.sellerKeepPct)}% · Calls Served: ${esc(storefront.callsServed)}</div>
    </div>

    <div class="card">
      <h2 style="margin:0 0 10px;font-size:1.05rem">Paywalled Endpoints (Bearer Card Balance OR Keyless x402 Base USDC)</h2>
      <table>
        <thead><tr><th>Endpoint</th><th>Price / Call</th><th>Latency</th></tr></thead>
        <tbody>${skillRows}</tbody>
      </table>
    </div>

    <div class="card">
      <h2 style="margin:0 0 8px;font-size:1.05rem">Hosted Remote MCP Server (Zero Setup)</h2>
      <div class="muted">Add this single JSON block to Claude Code, Cursor, or Antigravity:</div>
      <pre>${esc(mcpSnippet)}</pre>
    </div>
  </div>
</body>
</html>`
}

export function renderReceiptHtml(origin, rec) {
  const attJson = rec.attestation ? JSON.stringify(rec.attestation, null, 2) : null
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 Signed Receipt ${esc(rec.receiptId)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:#080c14; color:#e2e8f0; line-height:1.55; }
    .wrap { max-width: 780px; margin: 0 auto; padding: 36px 20px 64px; }
    .card { background:#101726; border:1px solid #1e293b; border-radius:10px; padding:22px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.35rem; }
    .ok { color:#4ade80; font-family:ui-monospace, monospace; font-weight:700; }
    .mono { font-family:ui-monospace, monospace; word-break:break-all; font-size:0.84rem; }
    .row { display:flex; justify-content:space-between; gap:12px; padding:8px 0; border-bottom:1px solid #1e293b; font-size:0.9rem; }
    .lbl { color:#94a3b8; }
    pre { background:#05080f; border:1px solid #1e293b; border-radius:8px; padding:12px; overflow-x:auto; font-size:0.8rem; color:#cbd5e1; }
    a { color:#38bdf8; text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>Switch<span style="color:#4ade80">406</span> Cryptographic Execution Receipt</h1>
      <div class="ok">✓ Ed25519 Signature Verified (${esc(rec.schema)})</div>
      <div style="margin-top:14px">
        <div class="row"><span class="lbl">Receipt ID</span><span class="mono">${esc(rec.receiptId)}</span></div>
        <div class="row"><span class="lbl">Capability</span><span class="mono">${esc(rec.capability)}</span></div>
        <div class="row"><span class="lbl">Route Mode</span><span class="mono">${esc(rec.mode)}</span></div>
        <div class="row"><span class="lbl">Settled Cost</span><span class="mono">$${esc(rec.grossUsd)} USD</span></div>
        <div class="row"><span class="lbl">Latency</span><span class="mono">${esc(rec.latencyMs)}ms</span></div>
        <div class="row"><span class="lbl">Timestamp (UTC)</span><span class="mono">${esc(rec.utc)}</span></div>
        <div class="row"><span class="lbl">Input SHA-256</span><span class="mono">${esc(rec.inputSha256 || '—')}</span></div>
        <div class="row"><span class="lbl">Output SHA-256</span><span class="mono">${esc(rec.outputSha256 || '—')}</span></div>
        <div class="row"><span class="lbl">Signer Key ID</span><span class="mono">${esc(rec.signerKeyId)}</span></div>
        <div class="row"><span class="lbl">Ed25519 Signature</span><span class="mono">${esc(rec.signature)}</span></div>
      </div>
      ${attJson ? `<h3 style="font-size:0.95rem;margin:18px 0 6px">Notarized Summary</h3><pre>${esc(attJson)}</pre>` : ''}
    </div>
    <div class="card">
      <div style="font-weight:600;margin-bottom:6px">Verify as JSON or run your own Switch406 calls:</div>
      <pre>curl -H "Accept: application/json" ${esc(origin)}/v1/receipts/${esc(rec.receiptId)}
npx -y switch402-mcp --server ${esc(origin)}</pre>
      <div style="font-size:0.85rem;margin-top:8px"><a href="/">← Live Orderbook</a> · <a href="/topup">Top Up</a> · <a href="/llms.txt">/llms.txt</a></div>
    </div>
  </div>
</body>
</html>`
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

export function renderScanHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 — Free Token Safety &amp; Polymarket Arb Scanner</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 — Free Token Alpha & Polymarket Arb Scanner',
    description: 'Free live rug/honeypot scan for Base/Solana/ETH tokens plus Polymarket vs Kalshi arbitrage radar.',
    pathName: '/scan',
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 860px; margin: 0 auto; padding: 34px 20px 64px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.55rem; }
    h1 span { color:var(--green); }
    .muted { color:var(--muted); font-size:0.9rem; }
    .tabs { display:flex; gap:8px; margin:14px 0; }
    .tab { padding:8px 14px; border-radius:8px; border:1px solid var(--border); background:#0b111e; color:var(--txt); cursor:pointer; font-weight:600; }
    .tab.active { border-color:var(--green); color:var(--green); background:rgba(74,222,128,0.12); }
    .row { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; }
    input, select { padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#05080f; color:var(--txt); font-family:ui-monospace, monospace; font-size:0.9rem; }
    input { flex:1; min-width:240px; }
    button.primary { padding:10px 18px; border-radius:8px; border:0; background:var(--green); color:#052e16; font-weight:700; cursor:pointer; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.82rem; color:#cbd5e1; }
    a { color:var(--cyan); text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/x402-tester">x402 Tester</a> · <a href="/topup">Top Up Credits</a></div>
    <div class="card">
      <h1>Switch<span>406</span> Free Alpha &amp; Arb Preview</h1>
      <div class="muted">Run a free cached quick-scan across Base, Solana, Ethereum, Arbitrum, BSC tokens or live Polymarket/Kalshi mispricings — then copy the API call for unlimited autonomous bot loops.</div>
      <div class="tabs">
        <button class="tab active" type="button" data-mode="token">Token Quick-Scan</button>
        <button class="tab" type="button" data-mode="predict">Prediction Arb Preview</button>
      </div>
      <div id="tokenControls" class="row">
        <input id="addrInput" value="0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" placeholder="0x... EVM token or Base58 Solana mint" />
        <select id="chainSelect">
          <option value="base">Base</option>
          <option value="solana">Solana</option>
          <option value="ethereum">Ethereum</option>
          <option value="arbitrum">Arbitrum</option>
          <option value="bsc">BSC</option>
        </select>
        <button class="primary" type="button" id="runScanBtn">Scan Free</button>
      </div>
      <div id="predictControls" class="row" style="display:none">
        <input id="topicInput" placeholder="Optional topic filter (e.g. fed, btc, election)" />
        <button class="primary" type="button" id="runPredictBtn">Scan Live Arbs</button>
      </div>
      <pre id="outPre" style="margin-top:14px">Click Scan Free to inspect live preview output...</pre>
      <div class="muted" style="margin-top:12px">Unlimited bot API ($0.020–$0.025/call via Card Bearer or x402 Base USDC):</div>
      <pre id="curlPre">curl -X POST ${esc(origin)}/v1/act/chain.alpha_scan -H "Content-Type: application/json" -d '{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","chain":"base"}'</pre>
    </div>
  </div>
  <script>
    const tabs = document.querySelectorAll('.tab');
    const tokenControls = document.getElementById('tokenControls');
    const predictControls = document.getElementById('predictControls');
    const outPre = document.getElementById('outPre');
    const curlPre = document.getElementById('curlPre');

    tabs.forEach((t) => {
      t.addEventListener('click', () => {
        tabs.forEach((x) => x.classList.remove('active'));
        t.classList.add('active');
        const isPred = t.dataset.mode === 'predict';
        tokenControls.style.display = isPred ? 'none' : 'flex';
        predictControls.style.display = isPred ? 'flex' : 'none';
        curlPre.textContent = isPred
          ? 'curl -X POST ${esc(origin)}/v1/act/predict.arb_scan -H "Content-Type: application/json" -d \\'{"limit":15}\\''
          : 'curl -X POST ${esc(origin)}/v1/act/chain.alpha_scan -H "Content-Type: application/json" -d \\'{"address":"' + document.getElementById('addrInput').value.trim() + '","chain":"' + document.getElementById('chainSelect').value + '"}\\'';
      });
    });

    async function runPreview(qs) {
      outPre.textContent = 'Scanning...';
      const r = await fetch('/v1/public/preview?' + qs);
      const j = await r.json();
      outPre.textContent = JSON.stringify(j, null, 2);
    }

    document.getElementById('runScanBtn').addEventListener('click', () => {
      const addr = encodeURIComponent(document.getElementById('addrInput').value.trim());
      const chain = encodeURIComponent(document.getElementById('chainSelect').value);
      runPreview('mode=token&address=' + addr + '&chain=' + chain);
    });
    document.getElementById('runPredictBtn').addEventListener('click', () => {
      const q = encodeURIComponent(document.getElementById('topicInput').value.trim());
      runPreview('mode=predict&q=' + q);
    });
  </script>
</body>
</html>`
}

export function renderX402TesterHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 — Free Live x402 &amp; PayAI Bazaar Validator</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 — Free Live x402 & PayAI Bazaar Validator',
    description: 'Test any HTTP 402 / x402 endpoint schema, headers, and embed a live Switch406 Verified SVG badge.',
    pathName: '/x402-tester',
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 860px; margin: 0 auto; padding: 34px 20px 64px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.55rem; }
    h1 span { color:var(--green); }
    .muted { color:var(--muted); font-size:0.9rem; }
    .row { display:flex; gap:8px; flex-wrap:wrap; margin-top:12px; }
    input, select { padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#05080f; color:var(--txt); font-family:ui-monospace, monospace; font-size:0.9rem; }
    input { flex:1; min-width:260px; }
    button.primary { padding:10px 18px; border-radius:8px; border:0; background:var(--green); color:#052e16; font-weight:700; cursor:pointer; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.8rem; color:#cbd5e1; }
    a { color:var(--cyan); text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/scan">Free Scanner</a> · <a href="/topup">Top Up Credits</a></div>
    <div class="card">
      <h1>Switch<span>406</span> Live x402 &amp; Bazaar Inspector</h1>
      <div class="muted">Inspect any x402 v2 endpoint's <code>PAYMENT-REQUIRED</code> challenge, Base USDC settlement fields, and PayAI Bazaar JSON Schema compliance in one click.</div>
      <div class="row">
        <select id="methodSelect">
          <option value="POST">POST</option>
          <option value="GET">GET</option>
        </select>
        <input id="urlInput" value="${esc(origin)}/v1/act/chain.alpha_scan" placeholder="https://your-api.com/v1/endpoint" />
        <button class="primary" type="button" id="inspectBtn">Inspect 402</button>
      </div>
      <pre id="inspectOut" style="margin-top:14px">Enter any public x402 URL and click Inspect 402...</pre>
      <div class="muted" style="margin-top:12px">Want x402 Base USDC + Stripe Card + Hosted MCP in 30 seconds (keep 90%)?</div>
      <pre>npx switch402 publish --handle you --skill mytool --price 0.02 --proxy http://127.0.0.1:8000/run</pre>
    </div>
  </div>
  <script>
    const out = document.getElementById('inspectOut');
    document.getElementById('inspectBtn').addEventListener('click', async () => {
      out.textContent = 'Probing endpoint...';
      const r = await fetch('/v1/public/inspect-x402', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: document.getElementById('urlInput').value.trim(),
          method: document.getElementById('methodSelect').value,
        }),
      });
      const j = await r.json();
      out.textContent = JSON.stringify(j, null, 2);
    });
  </script>
</body>
</html>`
}

export function renderPaywallBuilderHtml(origin) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Switch406 — "Cloudflare 402" Edge AI Bot Paywall Builder</title>
  ${buildSocialMetaHtml(origin, {
    title: 'Switch406 — Cloudflare 402 Edge AI Bot Paywall Builder',
    description: 'Keep human visitors free and charge AI crawlers per read over Base USDC x402 or Card.',
    pathName: '/paywall',
  })}
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  <style>
    :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; }
    * { box-sizing: border-box; }
    body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.5; }
    .wrap { max-width: 900px; margin: 0 auto; padding: 34px 20px 64px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px; margin-bottom:18px; }
    h1 { margin:0 0 6px; font-size:1.55rem; }
    h1 span { color:var(--green); }
    .muted { color:var(--muted); font-size:0.9rem; }
    label { display:block; font-size:0.84rem; color:var(--muted); margin:10px 0 4px; font-weight:600; }
    .row { display:grid; grid-template-columns:repeat(auto-fit, minmax(180px, 1fr)); gap:10px; }
    input, select { width:100%; padding:10px 12px; border-radius:8px; border:1px solid var(--border); background:#05080f; color:var(--txt); font-family:ui-monospace, monospace; font-size:0.9rem; }
    button.primary { margin-top:12px; padding:10px 18px; border-radius:8px; border:0; background:var(--green); color:#052e16; font-weight:700; cursor:pointer; }
    pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.8rem; color:#cbd5e1; max-height:420px; }
    a { color:var(--cyan); text-decoration:none; }
  </style>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/topup">Top Up Credits</a> · <a href="/scan">Free Scanner</a> · <a href="/x402-tester">x402 Tester</a></div>
    <div class="card">
      <h1>Switch<span>406</span> "Cloudflare 402" Edge AI Bot Paywall</h1>
      <div class="muted">Stop blocking <code>GPTBot</code>, <code>ClaudeBot</code>, <code>PerplexityBot</code>, and AI agents for \$0. Human browsers pass through normally; headless AI crawlers automatically pay via <code>x402 Base USDC</code> / Bearer and you keep 90%.</div>
      <div class="row">
        <div>
          <label for="pwHandle">Your Switch406 @handle</label>
          <input id="pwHandle" value="mysite" placeholder="yourhandle" />
        </div>
        <div>
          <label for="pwSkill">Paywalled Skill Slug</label>
          <input id="pwSkill" value="crawl" />
        </div>
        <div>
          <label for="pwPrice">Price per Bot Read (USD)</label>
          <input id="pwPrice" value="0.005" />
        </div>
        <div>
          <label for="pwTarget">Runtime</label>
          <select id="pwTarget">
            <option value="cloudflare">Cloudflare Worker (edge)</option>
            <option value="express">Node / Express Middleware</option>
          </select>
        </div>
      </div>
      <button class="primary" type="button" id="genBtn">Generate Drop-In Code</button>
      <div class="muted" style="margin-top:14px">Step 1: Expose your origin handler with 1 command:</div>
      <pre id="cliCmd">npx switch402 publish --handle mysite --skill crawl --price 0.005 --proxy http://127.0.0.1:8000/extract</pre>
      <div class="muted" style="margin-top:10px">Step 2: Paste into Cloudflare Worker or Express (<span id="srcUrl">${esc(origin)}/v1/paywall/cloudflare-worker.js</span>):</div>
      <pre id="codeOut">Loading Worker snippet...</pre>
    </div>
  </div>
  <script>
    async function refreshCode() {
      const h = document.getElementById('pwHandle').value.trim() || 'mysite';
      const s = document.getElementById('pwSkill').value.trim() || 'crawl';
      const p = document.getElementById('pwPrice').value.trim() || '0.005';
      const rt = document.getElementById('pwTarget').value;
      document.getElementById('cliCmd').textContent = 'npx switch402 publish --handle ' + h + ' --skill ' + s + ' --price ' + p + ' --proxy http://127.0.0.1:8000/extract';
      const path = (rt === 'express' ? '/v1/paywall/express-middleware.mjs' : '/v1/paywall/cloudflare-worker.js') +
        '?handle=' + encodeURIComponent(h) + '&skill=' + encodeURIComponent(s) + '&price=' + encodeURIComponent(p);
      document.getElementById('srcUrl').textContent = '${esc(origin)}' + path;
      const code = await fetch(path).then((r) => r.text());
      document.getElementById('codeOut').textContent = code;
    }
    document.getElementById('genBtn').addEventListener('click', refreshCode);
    refreshCode();
  </script>
</body>
</html>`
}
