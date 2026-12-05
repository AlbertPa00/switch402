# switch402-mcp (Switch406 MCP)

**Zero-dependency Universal Auto-Discovery & Execution MCP Server for [Switch406](https://switch406.com).**

Install once in **Claude Code, Antigravity, Cursor, Codex, or Windsurf** and give your agent keyless intelligence, spend firewalls, encrypted memory, and outbound x402 payments:

- **1-Line Remote HTTP MCP (Focused Lean Profile — Recommended):**
  `claude mcp add --transport http switch406 "https://switch406.com/mcp?profile=lean"`
  *(Includes `register_agent`, `token_verdict`, `alpha_scan`, `predict_arb_scan`, `deep_extract`, `web_read`, `act`, and `wallet_status`; `token_route` appears automatically when swap routing is configured. Use `/mcp?profile=full` for economy/marketplace tools such as `proxy_x402`, `kv_state`, `manage_trigger`, sub-keys, escrow, and inbox.)*
- **Keyless Intelligence & 50%-Off Fast Cache:** `predict_arb_scan` (Polymarket + Kalshi), `alpha_scan` (multi-chain token rug/velocity), `deep_extract` (`0 pages = $0`; x402 is captured only after successful output), `quorum_verify`, `generate_image`, `chat_inference`.
- **Outbound Clearinghouse & Fleets:** `proxy_x402` (pay external x402 APIs via `ag_sub_*` spend firewalls), `kv_state` (AES-256-GCM CAS memory), `manage_trigger` (Ed25519 webhook wakeups), `create_subkey`, `create_escrow`, and `wallet_status`.

## Add via stdio (`switch402-mcp`)

```json
{
  "mcpServers": {
    "switch406": {
      "command": "npx",
      "args": ["-y", "switch402-mcp", "--server", "https://switch406.com"]
    }
  }
}
```
