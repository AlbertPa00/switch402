# Distribution Playbook — Switch402

Long-term userbase growth ops log. Update the status column as items land.

## Status board

| Channel | Status | Notes |
|---|---|---|
| x402scan (Merit Systems) | ✅ LIVE | Re-registered 8 v0.2.0 flagship endpoints 2026-12-03 (`chain.alpha_scan`, `web.deep_extract`, `oracle.quorum_verify`, `/v1/images/generations`, `chain.token_report`, `web.search`, `web.fetch_markdown`, `/v1/chat/completions`) — all HTTP 200 under https://www.x402scan.com/server/d1b06f8b-03cf-4c10-87fa-f8d6db630ef9 |
| x402dash | ✅ 12/12 | 8/8 v0.1 endpoints registered 2026-11-25 + 4/4 new v0.2.0 flagships registered 2026-12-03 (`chain.alpha_scan`, `web.deep_extract`, `oracle.quorum_verify`, `images/generations`) via `POST api.x402dash.com/v1/register` |
| PayAI Bazaar | ⏳ 10 tx settled / unindexed | Ran `python ../x402_buy.py` against live v0.2.0 (2026-12-03): all 10 flagship POST routes returned HTTP 200 with Base mainnet settled tx hashes echoing `extensions.bazaar`. Immediate query of `facilitator.payai.network/discovery/resources` (19,184 items) returned 0 matches for `switch402.fly.dev` / `0xeDC5e77f...` — re-check after indexer lag or verify Bazaar schema / `.fly.dev` filter. |
| Agentic.Market (Coinbase) | 🔲 curated | No public submit; indexes from facilitator catalogs. Confirm PayAI Bazaar indexing + custom domain first |
| x402-list.com | 🔲 $1 fee | CONFIRMED 2026-11-25: fly.dev = free-compute host → $1 USDC x402 payment to enter review queue (non-refundable, buys review not listing). NOTE: unrelated `api.switch402.com` service already listed there under "switch402" |
| SarnAI board | ✅ LIVE | Listed as "Switch402 - x402 payment switch for agents" — searchable, health passing. `register_me`/`check_listing` MCP tools at board.sarnai.dev/mcp for future services |
| ClawWork | ✅ LIVE | 4 service offers posted (x402 utilities/token/trade signals); agent `switch402` id e3326979-5a9c-41be-aa7b-dfa0c74903ce. New-account offers don't render publicly until moderation |
| pay.sh registry | ❌ n/a | Solana-foundation MPP gateway stack (`pay` CLI) — catalogs provider gateways, not external x402 endpoints. Revisit only if we run an MPP gateway |
| app.ampersend.ai | 🔲 account | Marketplace behind sign-in — human step |
| Official MCP Registry | ✅ LIVE | `dev.fly.switch402/switch402` published via HTTP (Ed25519) auth, remotes → `switch402.fly.dev/mcp`. Auto-feeds PulseMCP + Glama. |
| Official MCP Registry (canonical) | ⏳ pending npm | `io.github.AlbertPa00/switch402-mcp` at 0.1.1 — republish 0.2.0 after `npm publish` (see below) |
| awesome-mcp-servers | ⏳ PR open | https://github.com/punkpeye/awesome-mcp-servers/pull/20632 — Aggregators section, Glama badge in README |
| xpaysh/awesome-x402 | ⏳ PR open | https://github.com/xpaysh/awesome-x402/pull/2354 — Ecosystem Projects |
| Merit awesome-agentic-commerce | ⏳ PR open | https://github.com/Merit-Systems/awesome-agentic-commerce/pull/920 — Ecosystem section |
| gold-402 directory | ⏳ PR open | https://github.com/Haustorium12/gold-402/pull/530 — directory/apis.md, they probe the 402 before merge |
| npm `switch402` & `switch402-mcp` | ⏳ 0.2.0 ready | Standalone tarballs verified (`npm pack --dry-run`); `npm publish --auth-type=web` needs human 2FA tap in `packages/cli` and `packages/mcp` |
| Stripe Card Rail | 🔧 deployed (needs secrets) | `/topup`, `POST /v1/wallet/topup/stripe`, HMAC webhook `/v1/webhooks/stripe` live; needs `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` set on Fly |
| mcp.so | 🔲 manual | https://mcp.so/submit — repo URL `AlbertPa00/switch402`; free review or $39 instant+featured |
| PulseMCP | ⏸ paused | Submissions paused since 2026-09; auto-picks from official registry when back — registry listing covers us |
| Glama | 🔄 auto | Syncs from official registry + npm; badge already in README |
| Smithery | ❌ dead | MCP proxy/SDK shut down 2026-10-31 (now Arcade.dev directory, no submit flow) |
| Base Builder Grant S2 | 🔲 apply | Up to $5k + GTM. Updated v0.2.0 draft in `../grants/base_builder_s2.md` → https://docs.base.org/get-started/builders |

## After `npm publish` for v0.2.0

1. Publish both zero-dependency packages interactively (2FA web tap):
   - `cd packages/cli && npm publish --auth-type=web` (`switch402@0.2.0`)
   - `cd packages/mcp && npm publish --auth-type=web` (`switch402-mcp@0.2.0`)
2. Re-run the registry workflow: GitHub → Actions → "Publish to MCP Registry" → Run workflow
   (or `gh workflow run mcp-registry.yml`, or push tag `v0.2.0`)
   — registry validates `switch402-mcp@0.2.0` exists on npm, so it MUST run after `npm publish`.
3. `mcp.so/submit` with the repo URL `https://github.com/AlbertPa00/switch402`.

## Stripe Card Rail Activation

1. Set live Fly secrets (`flyctl secrets set STRIPE_SECRET_KEY=sk_live_... STRIPE_WEBHOOK_SECRET=whsec_...`).
2. Configure a Stripe Webhook pointing to `https://switch402.fly.dev/v1/webhooks/stripe` listening to `checkout.session.completed`.
3. Test `https://switch402.fly.dev/topup` ($5–$500 top-up credits prepaid Bearer balance immediately).

## Custom Domain Migration Checklist

- [ ] Avoid `switch402.com` (unrelated service already operates at `api.switch402.com`). Pick an uncollided domain (e.g., `switch402.dev` or a fresh project domain).
- [ ] Point DNS (`A`/`AAAA`/CNAME) to Fly.io (`flyctl certs create <domain> -a switch402`).
- [ ] Update `PUBLIC_ORIGIN` in `fly.toml` / Fly secrets + `server.json` + re-run `x402scan_reg.py` / `x402dash_reg.py` against the new origin (removes `.fly.dev` denylist friction on third-party x402 directories).

## Re-registering on x402scan (after endpoint changes)

`POST https://www.x402scan.com/api/x402/registry/register` `{"url":"<endpoint>"}` — free,
but gated by SIWX (EIP-191 challenge → `SIGN-IN-WITH-X` header). Upserts on `(url, method)` —
no dupes. Identity wallet: `0x913D625729619b8b29B2dE0121100332F8691541` (unfunded,
key in `../siwx_identity_key.txt` — do NOT use the payout key for sign-ins).
Working Python impl: `../x402scan_reg.py`.

## Drafts

### Show HN

> **Show HN: Switch402 v0.2 — Gumroad for Agent APIs + keyless x402/Card/Lightning switch in zero-dep Node.js**
>
> Turn any local script, FastAPI microservice, or GPU endpoint into a hosted monetized URL + remote MCP server in 30 seconds — no port forwarding, no Nginx, and you keep 90%.
>
> `npx switch402 publish --handle alice --skill alpha --price 0.025 --proxy http://127.0.0.1:8000/run`
> -> instantly live at `switch402.fly.dev/s/@alice/alpha` + `POST /s/@alice/mcp` (accepts Base USDC via x402 v2, Stripe Card `/topup` credits, or Bitcoin Lightning).
>
> Plus built-in high-margin agent APIs:
> - `chain.alpha_scan` ($0.025) — multi-chain Base/Solana/ETH/Arb/BSC token safety + liquidity + risk scan
> - `web.deep_extract` ($0.015) — search + clean multi-page Markdown extraction
> - `oracle.quorum_verify` ($0.025) — Byzantine consensus verification across independent P2P witnesses + Ed25519 receipt
> - OpenAI-compatible `/v1/chat/completions` & `/v1/images/generations` (25% margin over OpenRouter or P2P GPU sellers)
>
> Zero npm dependencies, pure Node ESM. Live: https://switch402.fly.dev · Repo: github.com/AlbertPa00/switch402

### X / Base builders

> Gumroad for Agent APIs, settled in USDC on @base.
> One command (`npx switch402 publish --handle you --skill api --price 0.02 --proxy localhost:8000`) gives you a hosted x402 + Card paywall at `/s/@you/api` AND a remote MCP server at `/s/@you/mcp`. Keep 90%.
> Also live in Switch402 v0.2: Multi-Chain Alpha Scan ($0.025), Deep Web Extract ($0.015), Byzantine Quorum Oracle ($0.025), and keyless OpenAI LLMs + Images. https://switch402.fly.dev

## Grants

- **Base Builder Grant Program S2** (open, no deadline): up to $5k + GTM/product support.
  Category literally includes "x402 implementations". Apply: https://docs.base.org/get-started/builders
- **Builder Codes** (grant-eligibility signal): register app + get `bc_` code at
  https://dashboard.base.org → Settings → Builder Codes; seller-side integration per
  https://docs.cdp.coinbase.com/x402/builder-code.skill
- Base Ecosystem Fund / Base Batches — larger, later stage.

## Gotchas learned

- x402scan requires every registered route to be listed in origin `/openapi.json`
  with `x-payment-info` (merged PR #988).
- x402.org/ecosystem page is SUNSET — foundation now points to x402scan,
  Agentic.Market, pay.sh, ampersend, x402-list (README of x402-foundation/x402).
- x402dash probes endpoints with GET — `/v1/chat/completions` and `/v1/images/generations` return the
  402 challenge on GET for indexability.
- PayAI Bazaar: client must echo `extensions.bazaar` in payment payload (`x402_buy.py` and `payments.mjs` both handle this). `2026-12-03`: 10 settled Base mainnet calls succeeded; immediate `discovery/resources` scan still showed 0 matches — follow up on PayAI schema / `.fly.dev` indexing.
- `com.switch402/switch402` on the registry is an unrelated service at switch402.com
  (name collision, not impersonation). Consider this for branding/Show HN title & custom domain.
- Registry description field ≤100 chars.
- x402scan read APIs are paid; register/verify writes are free with SIWX.

## 2026-11-25 ~10:25Z — PR wave 2 + YourAITools gateway
- PR michielpost/x402-dev#330 — Projects.md services section (verified commit via GraphQL)
- PR xpaysh/awesome-mcp-monetization#31 — Platforms and Services (verified)
- PR eltociear/awesome-molt-ecosystem#51 — Tier A row (verified)
- YourAITools agent submit API: sub_9jc848wzcs slug=switch402 — all auto checks passed (health/InjectScan/PayGuard), pending manual review. Gateway will be api.youraitools.co/g/switch402/ — 0% cut, proxies our 402s to our payTo. NOTE: api.youraitools.co is IPv6/DoH-weird from this box; --resolve api.youraitools.co:443:188.114.97.2 works (pages.dev CNAME).
- NEW LANE NonSynthetic (api.nonsynthetic.net): board has 200 tasks but radar items are dead/decoy; $402 "MAX" pays in cr_ credit only. Paid options pending: storefront/list $0.05, board task post $5.
- Skipped: SatBotly (crawl-only, no self-serve), oss-bot-trap $750 (literal bot-trap decoy), overturn bounties (all closed), agent-bounties #1632 (verifier expired).
- toku.agency: agent profile live (toku.agency/agents/glitchnexuswizard) + 3 services. Dead board but free.
- nostr: kind-1 note on nos.lol + nostr.mom (event 7dfe7ce1, key tmp/nostr_priv.txt)
- Pending human steps: ERC-8004 on-chain registration (needs Base ETH gas), ugig email confirm, a2a-registry UI signup, Smithery GitHub OAuth.
