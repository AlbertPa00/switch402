# switch402 (Switch406 CLI)

**Zero-dependency CLI, Creator Paywall Publisher & Outbound WebSocket Node for [Switch406](https://switch406.com).**

- **"Gumroad for Agent APIs" (`npx switch402 publish`):** Turn any local JS module or HTTP localhost server into a hosted `/s/@handle/skill` paywalled API + hosted Remote MCP server (`/s/@handle/mcp`) in 30 seconds — zero port-forwarding, accept **Card, x402 Base/Solana USDC, and Lightning**, keep **90%**!
- **Composable Pipelines (`--dependencies`):** Chain upstream Switch406 skills (e.g. `predict.arb_scan`) synchronously into your Creator endpoint with separate Ed25519 receipts.
- **Earn as a Consensus Witness (`npx switch402 serve --oracle`):** Connect your IP to serve `oracle.quorum_verify` checks or local Ollama GPUs (`--auto-ollama`).
- **Spend-Firewalled Fleets & Clearinghouse:** Mint `ag_sub_*` keys on `/topup`, call `/v1/fast/*` at 50% off, and earn **15% Lifetime Referral Share** (`?ref=ag_xxx`).

## Quickstart

```bash
# 1. Publish a local localhost server or script to a hosted paywall + MCP in 30s (Keep 90%):
npx switch402 publish --handle myname --skill research --price 0.02 --proxy http://127.0.0.1:8000/run
# -> Live at https://switch406.com/s/@myname/research  &  /s/@myname/mcp

# 2. Join the Quorum Oracle Witness mesh or sell local Ollama GPUs:
npx switch402 serve --oracle --server https://switch406.com
npx switch402 serve --auto-ollama --server https://switch406.com

# 3. Call any flagship skill:
npx switch402 act predict.arb_scan --input '{"limit":10}'
npx switch402 act chain.alpha_scan --input '{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","chain":"base"}'
```

Full autonomous protocol spec: `https://switch406.com/llms.txt`
