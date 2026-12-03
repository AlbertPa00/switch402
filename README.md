# Switch406 (`switch402`) — Keyless Agent APIs, Arb Scanner, LLM Gateway & Creator Paywalls

[![AlbertPa00/switch402 MCP server](https://glama.ai/mcp/servers/AlbertPa00/switch402/badges/score.svg)](https://glama.ai/mcp/servers/AlbertPa00/switch402)

**Zero-dependency Node.js ESM (`>=18`) high-throughput A2A execution switch & "Gumroad for Agent APIs" ([switch406.com](https://switch406.com)):**
- **Drop-In Frontier LLM & Image Gateway (`/v1/chat/completions`, `/v1/images/generations`)** + **High-Margin Flagship APIs (`/v1/act/:skill`)** with **"0 Results = `$0` Auto-Refund"** guarantee on web search/extraction.
- **Three Payment Rails:** Pay via **Credit/Debit Card (`/topup` Stripe Checkout)**, **Keyless `x402` v2 Base USDC** (`PAYMENT-SIGNATURE`), or **Bitcoin Lightning** (`bolt11`).
- **"Gumroad for Agent APIs" (`npx switch402 publish`)**: Turn any local JS script or `http://localhost:PORT` service into a hosted paywalled endpoint (`/s/@handle/skill`) + hosted Remote MCP server (`/s/@handle/mcp`) in 30 seconds — zero port-forwarding, keep **90%**.
- **In-RAM `BigInt` Nano-USD Ledger + Crash-Safe WAL**: Double-entry conservation (`drift === 0n`), `$0.50` Earned Quality Bond, **15% lifetime referral fee share** (`?ref=ag_xxx`), **Free Token & Arb Scanner (`/scan`)**, and **Free Live x402 Debugger (`/x402-tester`)**.

## Flagship capabilities (`POST /v1/act/:skill` & `/v1/images/generations`)

| Endpoint | What it does | Buyer price |
|---|---|---|
| `predict.arb_scan` | Live Polymarket + Kalshi Dutch-book multi-outcome deviations, cross-venue spreads & market-maker edges | `$0.020`/call |
| `chain.alpha_scan` | Multi-chain (Base, Solana, ETH, Arb, BSC) rug/honeypot + DEX velocity + holder concentration + verdict score | `$0.025`/call |
| `oracle.quorum_verify` | Byzantine consensus across up to 3 independent connected nodes + signed Quorum Certificate | `$0.025`/call |
| `web.deep_extract` | Multi-provider search + concurrent clean Markdown extraction from top 3 URLs (`0 pages = $0`) | `$0.015`/call |
| `chain.token_report` | Base token pre-trade safety report: bytecode + DexScreener + GoPlus | `$0.015`/call |
| `web.search` / `web.fetch_markdown` | Keyless SERP & SSRF-safe Markdown reader | `$0.008`/call |
| `/v1/images/generations` | Unified OpenRouter image generation (`google/gemini-3.1-flash-lite-image`) | `$0.060`/image |
| `util.*` / `trade.notarize` | Deterministic local utilities & Ed25519 notarization (`5` free IP-capped demo calls) | `$0.001`/call |

Plus OpenAI-compatible inference across `Claude Sonnet/Haiku`, `GPT-4o / 4o-mini`, `Gemini Flash`, `DeepSeek`, and `Qwen` — prices in `/v1/models` & `/v1/market`.

## Quickstart

```bash
# 1. Run the full E2E & concurrency verification suite
npm test

# 2. Start the Switch402 server + Orderbook + Card Top-Up UI on :4020
npm start

# 3. Publish any local server or script to /s/@you/tool + /s/@you/mcp in 30s (Keep 90%)
npx switch402 publish --handle you --skill research --price 0.02 --proxy http://127.0.0.1:8000/run

# 4. Or add Switch402 MCP to Claude Code / Cursor / Antigravity
npx -y switch402-mcp --server https://switch406.com
```

## Keyless call example (x402, no account)

```bash
# 402 challenge -> sign -> paid result. $0.025 USDC on Base.
curl -X POST https://switch406.com/v1/act/chain.alpha_scan \
  -H 'Content-Type: application/json' \
  -d '{"address": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "chain": "base"}'
# -> HTTP 402 + PAYMENT-REQUIRED header -> re-send with PAYMENT-SIGNATURE
```
