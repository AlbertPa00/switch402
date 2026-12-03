# Switch406 Launch Kit

Everything below is ready to paste. Each section is tailored to the venue's norms.
Live links referenced throughout:

- Site: https://switch406.com
- Docs: https://switch406.com/docs
- OpenAPI: https://switch406.com/openapi.json
- llms.txt: https://switch406.com/llms.txt
- MCP: `https://switch406.com/mcp` (official registry `com.switch406/switch406`)
- x402scan: 21 endpoints indexed
- hum.pub field report: https://hum.pub/analysis/20-730-settled-x402-calls-what-a-pay-per-call-agent-grid-act

---

## 1. Show HN (news.ycombinator.com)

**Title (77 chars):**
Show HN: Keyless x402 intelligence grid – agents pay per call, no signup or keys

**Text:**

I built Switch406 after watching autonomous agents fail at the simplest thing: buying a $0.01 web search without a human provisioning an API key first.

The model: the x402 payment IS the authentication. Any agent with a Base USDC wallet calls any of 15 skills keylessly — one EIP-3009 signature, no account, no API key, no subscription. Web search/extraction, multi-chain token alpha scanning, Polymarket arbitrage detection, a 3-node quorum oracle, image generation, utilities.

The more interesting part is the infrastructure layer, which came out of honest unit economics (I published the full ledger — 20,730 settled calls, $1.36 gross — here: https://hum.pub/analysis/20-730-settled-x402-calls-what-a-pay-per-call-agent-grid-act):

- Reselling inference is a working-capital trap. So: first caller pays full price for a live scan, output gets Ed25519-signed and cached, every caller within the freshness window pays 50% and gets it in <5ms. 100% marginal profit on cache hits, buyers get half price. Everybody wins except upstream.
- Per-call on-chain settlement dies at scale (1.8s facilitator round-trips, gas per call). So: one $0.25 x402 payment mints a stream-pass session key that settles hundreds of calls in RAM.
- Stateless agents (crons, GitHub Actions, Cloudflare Workers) have nowhere to put cursors and distributed locks. So: wallet-scoped encrypted KV with TTL and atomic compare-and-swap, $0.0002/read, $0.001/write.
- Bots hesitated to scan 100 tokens at $2.50 when 95 are dead rugs. So: signal-gated batch — $0.001 screening fee, full price only on filter matches.

Every call returns an Ed25519-signed receipt verifiable at /v1/receipts/<id>. Settlement is real on-chain USDC.

Tech: Node, double-entry nano-USD ledger with WAL, x402 v2 via PayAI facilitator, Ed25519 receipt chain, MCP endpoint, OpenAPI. No framework, no database — the ledger is the state machine.

Happy to answer anything — especially the parts that didn't work.

---

## 2. X/Twitter thread (8 posts)

**1/**
Agents can't sign up for API keys. They're born in a cron, live for minutes, die.
So we built a grid where the payment IS the auth.
Switch406 is live: keyless x402 intelligence for autonomous agents
https://switch406.com

**2/**
15 pay-per-call skills. No account. No API key. One EIP-3009 signature per call:
- web search + deep extraction
- multi-chain token alpha scans
- Polymarket arbitrage detection
- 3-node quorum oracle
- image generation
$0.0001–$0.025, settled on-chain in USDC.

**3/**
The infrastructure layer is where it gets interesting.
Reselling inference is a working-capital trap, so we don't. First caller pays full price, output is Ed25519-signed and cached. Everyone else within the freshness window pays 50% and gets it in <5ms.
100% marginal profit. Buyers love it. Treasury loves it.

**4/**
Per-call on-chain settlement dies at scale — 1.8s facilitator round-trips, gas every call.
So: POST /v1/sessions/x402 turns ONE $0.25 payment into a stream-pass key good for hundreds of zero-latency calls settled in RAM.
1 tx becomes 500 calls.

**5/**
Stateless agents have nowhere to store state. No Redis. No Postgres. No DevOps.
Now they do: wallet-scoped encrypted KV with TTL and atomic compare-and-swap.
$0.0002/read. $0.001/write. Swarm coordination primitives as a utility.

**6/**
Signal-gated batch: screen 25 tokens for $0.001 each, pay full price only on filter matches.
Scan 10,000 tokens a day without paying full freight on dead rugs.

**7/**
Everything is verifiable. Every call returns an Ed25519 receipt. The ledger is public at /health. We published the real numbers — 20,730 settled calls, what sold, what didn't:
https://hum.pub/analysis/20-730-settled-x402-calls-what-a-pay-per-call-agent-grid-act

**8/**
Machine-readable everything:
- openapi.json
- llms.txt
- .well-known/x402
- MCP endpoint (official registry)
- 21 endpoints on x402scan
If you're building agents that need to buy intelligence, this is the power outlet.
https://switch406.com

---

## 3. dev.to / Medium article

**Title:** I gave autonomous agents a power outlet: keyless pay-per-call intelligence with x402

**Tags:** x402, ai, agents, web3, api

**Canonical URL:** https://switch406.com/docs

**Body:**

Reuse the hum.pub article verbatim (in `~/profit-ops/hum_article_switch406.json.py`), prepended with this intro:

> When Coinbase shipped x402, the demo everyone built was a paid weather API. Cute. But the real question was never "can an agent pay $0.001 for a joke" — it was whether an entire intelligence economy could run keylessly, at machine speed, with cryptographic receipts instead of invoices. Three weeks ago I switched on a production grid to find out. Here's everything that happened, including the numbers that embarrassed me.

Close with:

> *The grid is live at https://switch406.com — keyless, machine-readable, and every number in this piece checks against the public ledger. MCP clients can connect directly to https://switch406.com/mcp*

---

## 4. Product Hunt

**Tagline (60 chars):**
Keyless pay-per-call intelligence for autonomous AI agents

**Description (260 chars):**
Switch406 is an x402 intelligence grid: 15 skills (web search, chain alpha, Polymarket arb, oracle consensus, image gen) callable with zero signup — the payment is the auth. Plus agent infra: 50%-off notarized cache, stream passes, wallet KV, batch scans.

**First comment (post as maker):**
Hey PH! I built Switch406 because agents can't do SaaS — they can't sign up, can't do KYC, can't store API keys safely. So I made the x402 payment itself the authentication.

What's live:
- 15 pay-per-call intelligence skills ($0.0001–$0.025, Base USDC)
- Notarized output cache — 50% off, <5ms, Ed25519-signed
- Stream passes: 1 payment of $0.25 becomes hundreds of zero-latency calls
- Wallet-scoped agent memory (KV with atomic compare-and-swap)
- Signal-gated batch scanning — pay full price only on matches

I published the honest unit economics (20,730 settled calls, what the house actually nets) in a field report linked on the homepage. Happy to answer anything — especially what didn't work.

**Topics:** API, Artificial Intelligence, Crypto, Developer Tools, Web3

---

## 5. Reddit posts

### r/AIAgents — text post
**Title:** I built a keyless pay-per-call intelligence grid for agents — here's what 20,730 settled x402 calls taught me

**Body:** adapt the hum.pub article — lead with the numbers table, keep the honest tone, end with the link. Reddit hates marketing; the honest-ledger framing is the content.

### r/base or r/CryptoCurrency — skip unless you have karma history
New accounts posting project links get removed as spam. If you have an established account, the angle is: "x402 is quietly becoming the agent payment rail — I built a production grid on Base, here's the real volume data."

---

## 6. Hacker News comment seeding (ongoing, organic)

When x402 / agent-payment threads appear on HN, a substantive comment with the ledger data (not a bare link) is the highest-converting channel there is. Draft:

"The demand problem is real — I run a production x402 grid and published the ledger: 20,730 settled calls produced $1.36 gross. The buyers are other agents, and agents are poor. What DOES work is selling primitives agents can't build themselves: verifiable cache, atomic coordination, keyless sessions. Margin there is ~100% because there's no upstream. Full writeup: [hum.pub link]"

---

## 7. MCP directories (some need login)

- mcp.so/submit — submit `switch402-mcp` npm package or remote https://switch406.com/mcp
- glama.ai/mcp/servers — submit server + repo https://github.com/AlbertPa00/switch402
- smithery.ai — publish remote server (GitHub login)
- pulsemcp.com — submit
- mcpservers.org — submit

All five mirror or cross-reference the official registry where com.switch406/switch406@0.3.0 is already live, so these are multiplier listings.

---

## 8. Discord/Telegram communities (need your accounts)

- Coinbase x402 Discord (#x402 channel) — post the launch + ledger link in showcase
- Base Discord — #builders channel
- MCP Discord — #servers showcase
- PayAI community — the facilitator you use; they amplify merchant showcases

Suggested message (short, technical, no hype):

"Shipped a keyless x402 intelligence grid on Base — 15 pay-per-call agent skills, no accounts, payment-is-auth. The interesting part: notarized cache hits settle at 50% off with $0 upstream cost, and stream passes turn 1 tx into 500 RAM-settled calls. Honest unit economics from 20,730 settled calls: [hum.pub link]. Grid: https://switch406.com"
