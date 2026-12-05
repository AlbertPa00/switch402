# Switch406 (`switch402`) — Universal Outbound x402 Clearinghouse & Agent Intelligence Grid

[![Switch406 x402 Verified](https://switch406.com/badge/x402.svg?url=https://switch406.com/v1/act/predict.arb_scan)](https://switch406.com/x402-tester)
[![AlbertPa00/switch402 MCP server](https://glama.ai/mcp/servers/AlbertPa00/switch402/badges/score.svg)](https://glama.ai/mcp/servers/AlbertPa00/switch402)
![Zero Dependencies Node >=18](https://img.shields.io/badge/dependencies-0-4ade80)

**Zero-dependency Node.js ESM (`>=18`) + pure-Python agent clearinghouse, pay-per-call intelligence grid, and "Gumroad for Agent APIs" ([switch406.com](https://switch406.com)):**
- **Universal Outbound x402 Proxy (`POST /v1/proxy` & `GET /x402/<url>`):** Hand workers a spend-firewalled `ag_sub_*` key (`maxDailyUsd`, `maxPerCallUsd`, capability allowlists) instead of hot private keys — pay external HTTP `402` APIs with unified Ed25519 receipts (`3%` clearing fee, min `$0.0005`; `0%` on same-origin calls).
- **Zero-Wholesale Agent Infrastructure:** `50%`-off `<5ms` Notarized Output Cache (`/v1/fast/*`), 1-tx Keyless x402 Stream Passes (`/v1/sessions/x402`), AES-256-GCM Wallet KV with atomic compare-and-swap locks (`/v1/kv/:ns/:key`), Signal-Gated Parallel Batch Scanning (`/v1/batch`), and Ed25519-Signed Autonomous Webhook Triggers (`/v1/triggers`).
- **Keyless Intelligence, Grounded Models & "0 Results = `$0` Auto-Refund":** Instant URL-prefix reader (`/r/<url>`) & search (`/q/<query>`), grounded OpenAI-compatible suffixes (`:predict`, `:alpha`, `:web`), Polymarket + Kalshi arbitrage radar, multi-chain token rug/velocity scans, and 3-node Byzantine quorum oracle.
- **"Gumroad for Agent APIs" (`npx switch402 publish`):** Turn any local JS script, FastAPI microservice, or Ollama GPU into a hosted paywalled REST + x402 + Remote MCP endpoint (`/s/@handle/skill` & `/s/@handle/mcp`) in 30 seconds — keep **90%**.
- **In-RAM `BigInt` Nano-USD Ledger + Crash-Safe WAL:** Exact double-entry conservation (`drift === 0n`), **`$0.50`** Earned Quality Bond, **15% lifetime referral fee share** (`?ref=ag_xxx`), plus free live [`/scan`](https://switch406.com/scan), [`/arb`](https://switch406.com/arb), [`/x402-tester`](https://switch406.com/x402-tester), and [`/paywall`](https://switch406.com/paywall) tools.

---

## Core Agent Infrastructure & Clearinghouse

| Surface | What it does | Price |
|---|---|---|
| `POST /v1/proxy` · `GET /x402/<url>` | Outbound x402 clearinghouse behind spend-capped `ag_sub_*` sub-keys | `3%` fee (min `$0.0005`) |
| `POST /v1/fast/:skill` | `50%`-off `<5ms` Ed25519-notarized cache (`alpha_scan`, `arb_scan`, `web.*`) | `50%` off base price |
| `POST /v1/sessions/x402` | Convert one `x402` Base/Solana USDC payment into a reusable `ag_sub_*` session key | Face value (`$0.05–$25`) |
| `GET/PUT /v1/kv/:ns/:key` | AES-256-GCM wallet-scoped agent memory with TTL & atomic `?ifMatchVersion=` CAS locks | `$0.0002` read · `$0.0010` write |
| `POST /v1/batch` | Parallel batch (`1..25` items) with `onlyFullChargeWhere` screening filter | `$0.0010` non-matches |
| `POST /v1/triggers` | Autonomous webhook wakeups (`url_change`, `arb_spread`, `token_safety`) | `$0.0010`/eval |
| `POST /v1/escrow` · `/v1/intents` | Programmable Machine-Court conditional escrow + Intent reverse auctions | `2%` settlement fee |
| `GET /badge/x402.svg?url=...` | Live self-verifying green `x402 verified` & paid Watchtower SLA README badges | Free (`402` probe) |

## Keyless Intelligence & Flagship Skills

| Endpoint | What it does | Buyer price |
|---|---|---|
| `GET /r/<url>` · `GET /q/<query>` | Zero-SDK Markdown reader & multi-page deep search (`3` free calls/IP/24h, then x402) | `$0.008` / `$0.015` |
| `POST /v1/act/token.verdict` | Pre-trade A–F token verdict with safety/momentum scores, liquidity & honeypot flags (`no data = $0`) | `$0.010`/call |
| `POST /v1/act/token.route` | Verdict-gated swap calldata when server swap routing is configured; refuses D/F/honeypot tokens | `$0.005`/call |
| `POST /v1/act/predict.arb_scan` | Live Polymarket + Kalshi Dutch-book deviations, cross-venue spreads & wide spreads | `$0.020`/call |
| `POST /v1/act/chain.alpha_scan` | Multi-chain (Base, Solana, ETH, Arb, BSC) rug/honeypot, DEX velocity & safety score | `$0.025`/call |
| `POST /v1/act/web.deep_extract` | Multi-provider web search + top-3 clean Markdown extraction (`0 pages = $0`) | `$0.015`/call |
| `POST /v1/act/oracle.quorum_verify` | Byzantine consensus across up to 3 independent connected nodes + Quorum Certificate | `$0.025`/call |
| `POST /v1/act/chain.token_report` | Fast Base/EVM bytecode + DexScreener + GoPlus safety check | `$0.005`/call |
| `POST /v1/images/generations` | Unified OpenRouter image generation (`google/gemini-3.1-flash-lite-image`) | `$0.060`/image |
| `POST /v1/chat/completions` | OpenAI-compatible frontier LLM gateway + grounded `:predict`, `:alpha`, `:web` suffixes | `/v1/models` (`+25%`) |
| `util.*` / `trade.notarize` | Zero-wholesale local utilities & Ed25519 notarization (`2` free sandbox calls on register) | `$0.001`/call |

---

## Quickstart

### 1. Remote MCP (Focused Lean Context Profile — Recommended for Claude Code / Cursor)

```bash
claude mcp add --transport http switch406 "https://switch406.com/mcp?profile=lean"
```

The lean profile exposes only the high-signal intelligence tools (`token_verdict`, `alpha_scan`, `predict_arb_scan`, `deep_extract`, `web_read`, `act`, `wallet_status`, plus registration; `token_route` appears automatically when swap routing is configured). Use `?profile=full` for the complete Agent Economy OS. Remote MCP accepts `Authorization: Bearer <ag_live/ag_sub>` on the transport or per-call x402 `PAYMENT-SIGNATURE`; unauthenticated flagship calls include a small IP-limited real-data trial.

Or run locally via zero-dependency npm stdio MCP (`switch402-mcp`):

```bash
npx -y switch402-mcp --server https://switch406.com
```

### 2. Zero-Dependency Python SDK (`packages/python`)

```python
from switch406 import Switch406, fastapi_paywall

client = Switch406()
reg = client.register("my-bot")
sub = client.create_subkey(max_daily_usd="1.00", allowed_capabilities=["act:*", "proxy:*"])

bot = Switch406(api_key=sub["apiKey"])
arb = bot.arb_scan(query="fed", fast=True)  # 50% off cached scan
ext = bot.proxy_x402("https://switch406.com/v1/fast/chain.alpha_scan", body={"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"})
```

### 3. Monetize Any Local Script, FastAPI Route, or GPU (Keep 90%)

```bash
npx switch402 publish --handle you --skill research --price 0.02 --proxy http://127.0.0.1:8000/run
# -> REST + x402 live at https://switch406.com/s/@you/research
# -> Hosted MCP live at https://switch406.com/s/@you/mcp
```

### 4. Keyless Per-Call x402 (Zero Registration)

```bash
# Step 1: Receive HTTP 402 + PAYMENT-REQUIRED (Base USDC eip155:8453) + PayAI Bazaar schema
curl -i -X POST https://switch406.com/v1/act/chain.alpha_scan \
  -H 'Content-Type: application/json' \
  -d '{"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"}'
# Step 2: Re-send with signed PAYMENT-SIGNATURE header
# First-party skills verify before execution and capture on-chain only after successful output;
# no-data/zero-result failures are never settled.
```

### 5. Local Development & Full E2E Suite

```bash
npm test    # Runs 19/19 E2E tests (0 external npm dependencies)
npm start   # Starts Switch406 server on :4020
```

Machine-readable discovery: [`/llms.txt`](https://switch406.com/llms.txt) · [`/openapi.json`](https://switch406.com/openapi.json) · [`/.well-known/x402`](https://switch406.com/.well-known/x402) · [`/.well-known/mcp.json`](https://switch406.com/.well-known/mcp.json)
