# Distribution Playbook — Switch402

Long-term userbase growth ops log. Update the status column as items land.

## Status board

| Channel | Status | Notes |
|---|---|---|
| Custom Domain (`switch406.com`) | ✅ LIVE | `https://switch406.com` & `https://www.switch406.com` live with Let's Encrypt RSA+ECDSA certs (`Ready` on Fly), avoiding the `switch402.com` collision and `.fly.dev` denylists |
| x402scan (Merit Systems) | ✅ LIVE | 8/8 endpoints registered 2026-12-03 on `https://switch406.com` (`chain.alpha_scan`, `web.deep_extract`, `oracle.quorum_verify`, `/v1/images/generations`, `chain.token_report`, `web.search`, `web.fetch_markdown`, `/v1/chat/completions`) — all HTTP 200 under https://www.x402scan.com/server/ea228813-bf3e-4c3b-98b3-37df18e6e05a *(legacy `.fly.dev` origin: `d1b06f8b-03cf-4c10-87fa-f8d6db630ef9`)* |
| x402dash | ⏳ 1/4 on `switch406.com` | `switch406.com/v1/act/chain.alpha_scan` registered + verified (`HTTP 201`) 2026-12-03; remaining 3 (`web.deep_extract`, `oracle.quorum_verify`, `images/generations`) hit 5 req/hr rate limit after earlier `.fly.dev` batch (`429`). Re-run `python ../x402dash_reg.py` after 1h |
| PayAI Bazaar | ⏳ 20 tx settled / unindexed | Ran `python ../x402_buy.py` against both `.fly.dev` (10 calls) and `https://switch406.com` (10 calls) on 2026-12-03: all 10 `switch406.com` POST routes returned HTTP 200 with Base mainnet settled tx hashes echoing `extensions.bazaar`. Immediate query of `facilitator.payai.network/discovery/resources` (19,249 items) showed 0 matches for `switch406.com` / `0xeDC5e77f...` — inspect PayAI Bazaar schema / wait for indexer sync |
| Agentic.Market (Coinbase) | 🔲 curated | No public submit; indexes from facilitator catalogs. Custom domain live; confirm PayAI Bazaar indexing next |
| x402-list.com | 🔲 review | Previously gated by `.fly.dev` free-compute fee; now on custom domain `switch406.com`. NOTE: unrelated `api.switch402.com` service already listed there under "switch402" |
| SarnAI board | ✅ LIVE | Listed as "Switch402 - x402 payment switch for agents" — searchable, health passing. `register_me`/`check_listing` MCP tools at board.sarnai.dev/mcp for future services |
| ClawWork | ✅ LIVE | 4 service offers posted (x402 utilities/token/trade signals); agent `switch402` id e3326979-5a9c-41be-aa7b-dfa0c74903ce. New-account offers don't render publicly until moderation |
| pay.sh registry | ❌ n/a | Solana-foundation MPP gateway stack (`pay` CLI) — catalogs provider gateways, not external x402 endpoints. Revisit only if we run an MPP gateway |
| app.ampersend.ai | 🔲 account | Marketplace behind sign-in — human step |
| Official MCP Registry | ✅ LIVE | `dev.fly.switch402/switch402` published via HTTP (Ed25519) auth. Re-publish canonical `io.github.AlbertPa00/switch402-mcp` (`server.json` points to `https://switch406.com/mcp`) after npm `0.2.0` |
| Official MCP Registry (canonical) | ⏳ pending npm | `io.github.AlbertPa00/switch402-mcp` at 0.1.1 — republish `0.2.0` after `npm publish` (see below) |
| awesome-mcp-servers | ⏳ PR open | https://github.com/punkpeye/awesome-mcp-servers/pull/20632 — Aggregators section, Glama badge in README |
| xpaysh/awesome-x402 | ⏳ PR open | https://github.com/xpaysh/awesome-x402/pull/2354 — Ecosystem Projects |
| Merit awesome-agentic-commerce | ⏳ PR open | https://github.com/Merit-Systems/awesome-agentic-commerce/pull/920 — Ecosystem section |
| gold-402 directory | ⏳ PR open | https://github.com/Haustorium12/gold-402/pull/530 — directory/apis.md, they probe the 402 before merge |
| npm `switch402` & `switch402-mcp` | ⏳ 0.2.0 ready | Standalone tarballs verified with `https://switch406.com` default (`npm pack --dry-run`); `npm publish --auth-type=web` needs human 2FA tap in `packages/cli` and `packages/mcp` |
| Stripe Card Rail | 🔧 deployed (needs secrets) | `/topup`, `POST /v1/wallet/topup/stripe`, HMAC webhook `/v1/webhooks/stripe` live at `https://switch406.com`; needs `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` set on Fly |
| mcp.so | 🔲 manual | https://mcp.so/submit — repo URL `AlbertPa00/switch402`; free review or $39 instant+featured |
| PulseMCP | ⏸ paused | Submissions paused since 2026-09; auto-picks from official registry when back — registry listing covers us |
| Glama | 🔄 auto | Syncs from official registry + npm; badge already in README |
| Smithery | ❌ dead | MCP proxy/SDK shut down 2026-10-31 (now Arcade.dev directory, no submit flow) |
| Base Builder Grant S2 | 🔲 apply | Up to $5k + GTM. Updated v0.2.0 draft with `https://switch406.com` in `../grants/base_builder_s2.md` → https://docs.base.org/get-started/builders |

## After `npm publish` for v0.2.0

1. Publish both zero-dependency packages interactively (2FA web tap) — both already default to `https://switch406.com`:
   - `cd packages/cli && npm publish --auth-type=web` (`switch402@0.2.0`)
   - `cd packages/mcp && npm publish --auth-type=web` (`switch402-mcp@0.2.0`)
2. Re-run the registry workflow: GitHub → Actions → "Publish to MCP Registry" → Run workflow
   (or `gh workflow run mcp-registry.yml`, or push tag `v0.2.0`)
   — registry validates `switch402-mcp@0.2.0` exists on npm, so it MUST run after `npm publish`.
3. `mcp.so/submit` with the repo URL `https://github.com/AlbertPa00/switch402`.

## Stripe Card Rail Activation

1. Set live Fly secrets (`flyctl secrets set STRIPE_SECRET_KEY=sk_live_... STRIPE_WEBHOOK_SECRET=whsec_... -a switch402`).
2. Configure a Stripe Webhook pointing to `https://switch406.com/v1/webhooks/stripe` listening to `checkout.session.completed`.
3. Test `https://switch406.com/topup` ($5–$500 top-up credits prepaid Bearer balance immediately).

## Custom Domain Migration Checklist (`switch406.com`)

- [x] Pick an uncollided custom domain avoiding `switch402.com` (`switch406.com` + `www.switch406.com`).
- [x] Point DNS (`A` = `66.241.124.122`, `AAAA` = `2a09:8280:1::220:ffc1:0`, `_acme-challenge` CNAME) and verify Fly.io Let's Encrypt TLS (`Status = Ready`).
- [x] Update `PUBLIC_ORIGIN` in `fly.toml`, `server.json`, CLI/MCP defaults, READMEs, `x402_buy.py`, `x402dash_reg.py`, and deploy to Fly.io.
- [x] Register `https://switch406.com` endpoints on `x402scan` (8/8 HTTP 200) and start `x402dash` migration (`1/4` `201`, re-run remaining 3 after 1h rate-limit cooldown).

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
> -> instantly live at `switch406.com/s/@alice/alpha` + `POST /s/@alice/mcp` (accepts Base USDC via x402 v2, Stripe Card `/topup` credits, or Bitcoin Lightning).
>
> Plus built-in high-margin agent APIs:
> - `chain.alpha_scan` ($0.025) — multi-chain Base/Solana/ETH/Arb/BSC token safety + liquidity + risk scan
> - `web.deep_extract` ($0.015) — search + clean multi-page Markdown extraction
> - `oracle.quorum_verify` ($0.025) — Byzantine consensus verification across independent P2P witnesses + Ed25519 receipt
> - OpenAI-compatible `/v1/chat/completions` & `/v1/images/generations` (25% margin over OpenRouter or P2P GPU sellers)
>
> Zero npm dependencies, pure Node ESM. Live: https://switch406.com · Repo: github.com/AlbertPa00/switch402

### X / Base builders

> Gumroad for Agent APIs, settled in USDC on @base.
> One command (`npx switch402 publish --handle you --skill api --price 0.02 --proxy localhost:8000`) gives you a hosted x402 + Card paywall at `/s/@you/api` AND a remote MCP server at `/s/@you/mcp`. Keep 90%.
> Also live in Switch402 v0.2: Multi-Chain Alpha Scan ($0.025), Deep Web Extract ($0.015), Byzantine Quorum Oracle ($0.025), and keyless OpenAI LLMs + Images. https://switch406.com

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
  402 challenge on GET for indexability. Free registration limit is 5 req/hr per IP.
- PayAI Bazaar: client must echo `extensions.bazaar` in payment payload (`x402_buy.py` and `payments.mjs` both handle this). `2026-12-03`: 20 total Base mainnet calls settled (`switch402.fly.dev` + `switch406.com`); immediate `discovery/resources` scan still showed 0 matches — follow up on exact PayAI Bazaar payload format.
- `com.switch402/switch402` on the registry is an unrelated service at switch402.com
  (name collision, not impersonation). Custom app domain is now `https://switch406.com`.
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
