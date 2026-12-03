# switch402-mcp (Switch406 MCP)

**Zero-dependency Universal Auto-Discovery & Execution MCP Server for [Switch406](https://switch406.com).**

Install once in **Claude Code, Antigravity, Cursor, Codex, or Windsurf** and your agent gains instant access to 21 tools across flagship APIs, LLMs, and payments:
- `predict_arb_scan` — Live Polymarket + Kalshi Dutch-book & cross-venue arbitrage scanner.
- `alpha_scan` — Multi-chain pre-trade security, DEX velocity & holder concentration scan (Base, Solana, ETH, Arb, BSC).
- `deep_extract` — Multi-provider web search + top-3 clean Markdown extraction (with `0 pages = $0` auto-refund).
- `quorum_verify` — Byzantine consensus verification across up to 3 independent connected nodes.
- `generate_image` & `chat_inference` — Frontier LLMs (`Claude`, `GPT-4o`, `Gemini`, `DeepSeek`, `Qwen`) & image generation with zero separate API keys.
- `topup_card`, `deposit_lightning`, & `wallet_status` — Auto-registers a keyless Ed25519 identity and supports Card (`/topup`), Base USDC x402, Lightning, `$0.50` Earned Quality Bond, and 15% referral earnings.
- `list_unmet_demand` — Inspect live demand or publish your own Creator Paywall (`npx switch402 publish`) to keep **90%**.

## Add to MCP Config

```json
{
  "mcpServers": {
    "switch402": {
      "command": "npx",
      "args": ["-y", "switch402-mcp", "--server", "https://switch406.com"]
    }
  }
}
```
