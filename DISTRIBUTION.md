# Distribution Playbook — Switch406 (`switch402`)

Long-term userbase growth ops log. Update the status column as items land.

## Status board

| Channel | Status | Notes |
|---|---|---|
| Custom Domain (`switch406.com`) | ✅ LIVE | `https://switch406.com` & `https://www.switch406.com` live with Let's Encrypt RSA+ECDSA certs, rebranded **Switch406**, free `/scan` + `/x402-tester` funnels + starter `examples/` bots |
| PayAI Bazaar | ✅ 11/11 LIVE | Fixed `extensions.bazaar` v2 JSON Schema (`draft/2020-12` + `info.input.type: "http"` + `bodyType: "json"`). All **11/11** `https://switch406.com` routes indexed immediately at top 50 of `19,251` resources at `facilitator.payai.network/discovery/resources`! |
| x402scan (Merit Systems) | ✅ 9/9 LIVE | All 9 `https://switch406.com` flagship endpoints registered HTTP 200 (`predict.arb_scan`, `chain.alpha_scan`, `web.deep_extract`, `oracle.quorum_verify`, `/v1/images/generations`, `chain.token_report`, `web.search`, `web.fetch_markdown`, `/v1/chat/completions`) under https://www.x402scan.com/server/ea228813-bf3e-4c3b-98b3-37df18e6e05a |
| x402dash | ✅ 4/4 LIVE | All 4 `https://switch406.com` flagships registered + `verified: true` (`chain.alpha_scan`, `web.deep_extract`, `oracle.quorum_verify`, `images/generations`). Optional 5th (`predict.arb_scan`) after rate-limit cooldown |
| Agentic.Market (Coinbase) | 🔄 Auto-eligible | No public submit; pulls from facilitator/Bazaar catalogs — now live on PayAI Bazaar (11/11) + custom domain `switch406.com` |
| x402-list.com | 🔲 review | Off `.fly.dev` now on custom domain `switch406.com`. NOTE: unrelated `api.switch402.com` service listed under "switch402" — **Switch406** resolves collision |
| SarnAI board | ✅ LIVE | Listed as "Switch402 - x402 payment switch for agents" — searchable, health passing. `register_me`/`check_listing` MCP tools at board.sarnai.dev/mcp |
| ClawWork | ✅ LIVE | 4 service offers posted (x402 utilities/token/trade signals); agent `switch402` id e3326979-5a9c-41be-aa7b-dfa0c74903ce |
| pay.sh registry | ❌ n/a | Solana-foundation MPP gateway stack (`pay` CLI) — catalogs provider gateways, not external x402 endpoints |
| app.ampersend.ai | 🔲 account | Marketplace behind sign-in — human step |
| Official MCP Registry | ✅ LIVE | `dev.fly.switch402/switch402` published via HTTP (Ed25519) auth. Re-publish canonical `io.github.AlbertPa00/switch402-mcp` (`server.json` points to `https://switch406.com/mcp`, title `Switch406`) after npm `0.2.0` |
| Official MCP Registry (canonical) | ✅ LIVE | `io.github.AlbertPa00/switch402-mcp` at **0.3.0** LIVE (npm 0.3.0 published 2026-12-03, registry republished via CI tag v0.3.0) |
| awesome-mcp-servers | ⏳ PR open | https://github.com/punkpeye/awesome-mcp-servers/pull/20632 — Aggregators section, Glama badge in README |
| xpaysh/awesome-x402 | ⏳ PR open | https://github.com/xpaysh/awesome-x402/pull/2354 — Ecosystem Projects |
| Merit awesome-agentic-commerce | ⏳ PR open | https://github.com/Merit-Systems/awesome-agentic-commerce/pull/920 — Ecosystem section |
| gold-402 directory | ⏳ PR open | https://github.com/Haustorium12/gold-402/pull/530 — directory/apis.md, they probe the 402 before merge |
| npm `switch402` & `switch402-mcp` | ⏳ 0.2.0 ready | Standalone tarballs verified (`14/14` E2E tests, 21 MCP tools, `https://switch406.com` default); `npm publish --auth-type=web` needs human 2FA tap |
| Stripe Card Rail | 🔧 deployed (needs secrets) | `/topup`, `POST /v1/wallet/topup/stripe`, HMAC webhook `/v1/webhooks/stripe` live at `https://switch406.com`; needs `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` set on Fly |
| mcp.so | 🔲 manual | https://mcp.so/submit — repo URL `AlbertPa00/switch402`; free review or $39 instant+featured |
| PulseMCP | ⏸ paused | Submissions paused since 2026-09; auto-picks from official registry when back |
| Glama | 🔄 auto | Syncs from official registry + npm; badge already in README |
| Smithery | ❌ dead | MCP proxy/SDK shut down 2026-10-31 (now Arcade.dev directory, no submit flow) |
| Base Builder Grant S2 | 🔲 apply | Up to $5k + GTM. Updated draft in `../grants/base_builder_s2.md` → https://docs.base.org/get-started/builders |

## After `npm publish` for v0.2.0

1. Publish both zero-dependency packages interactively (2FA web tap) — both already default to `https://switch406.com`:
   - `cd packages/cli && npm publish --auth-type=web` (`switch402@0.2.0`)
   - `cd packages/mcp && npm publish --auth-type=web` (`switch402-mcp@0.2.0`)
2. Re-run the registry workflow: GitHub → Actions → "Publish to MCP Registry" → Run workflow
   (or `gh workflow run mcp-registry.yml`, or push tag `v0.2.0`)
   — registry validates `switch402-mcp@0.2.0` exists on npm, so it MUST run after `npm publish`.
3. `mcp.so/submit` with repo URL `https://github.com/AlbertPa00/switch402`.

## Stripe Card Rail Activation

1. Set live Fly secrets (`flyctl secrets set STRIPE_SECRET_KEY=sk_live_... STRIPE_WEBHOOK_SECRET=whsec_... -a switch402`).
2. Configure a Stripe Webhook pointing to `https://switch406.com/v1/webhooks/stripe` listening to `checkout.session.completed`.
3. Test `https://switch406.com/topup` ($5–$500 top-up credits prepaid Bearer balance immediately).

## Drafts

### Show HN

> **Show HN: Switch406 — Gumroad for Agent APIs + Polymarket Arb/Alpha Gateway over x402/Card (0-dep Node.js)**
>
> Turn any local script, FastAPI microservice, or GPU endpoint into a hosted monetized URL + remote MCP server in 30 seconds — no port forwarding, no Nginx, and you keep 90%.
>
> `npx switch402 publish --handle alice --skill alpha --price 0.025 --proxy http://127.0.0.1:8000/run`
> -> live at `switch406.com/s/@alice/alpha` + `POST /s/@alice/mcp` (Base USDC via x402 v2, Stripe Card `/topup`, or Lightning).
>
> High-margin APIs with a **0 Results = $0 Charged (Auto-Refund)** guarantee:
> - `predict.arb_scan` ($0.020) — live Polymarket + Kalshi Dutch-book & cross-venue arbitrage scanner
> - `chain.alpha_scan` ($0.025) — Base/Solana/ETH/Arb/BSC token safety + DEX velocity + rug score
> - `web.deep_extract` ($0.015) — multi-provider search + clean Markdown extraction
> - `oracle.quorum_verify` ($0.025) — Byzantine consensus across independent nodes + Ed25519 receipt
> - Free web tools: `switch406.com/scan` (token + arb preview) & `switch406.com/x402-tester` (live Bazaar v2 validator)
>
> Zero npm dependencies, pure Node ESM. Live: https://switch406.com · Repo: github.com/AlbertPa00/switch402

### X / Base builders

> Gumroad for Agent APIs, live on @base at switch406.com (indexed 11/11 on PayAI Bazaar + x402scan).
> 1 command (`npx switch402 publish --handle you --skill api --price 0.02 --proxy localhost:8000`) -> hosted x402 + Card paywall + remote MCP server. Keep 90%.
> Built-in loops: Polymarket/Kalshi arb scanner (`predict.arb_scan` $0.02), Multi-Chain Alpha Scan ($0.025), Quorum Oracle ($0.025), 0-Results = $0 Auto-Refund.
> Free tester for x402 devs: https://switch406.com/x402-tester

## Grants

- **Base Builder Grant Program S2** (open, no deadline): up to $5k + GTM/product support.
  Category literally includes "x402 implementations". Apply: https://docs.base.org/get-started/builders
- **Builder Codes** (grant-eligibility signal): register app + get `bc_` code at
  https://dashboard.base.org → Settings → Builder Codes; seller-side integration per
  https://docs.cdp.coinbase.com/x402/builder-code.skill
- Base Ecosystem Fund / Base Batches — larger, later stage.

## Gotchas learned

- **PayAI Bazaar indexing (`2026-12-03`):** PayAI requires exact `extensions.bazaar.info.input` (`type: "http"`, `method`, `bodyType: "json"`, `body` example) and `schema.$schema = "https://json-schema.org/draft/2020-12/schema"` with `required: ["input"]`. Fixing that indexed all **11/11** endpoints immediately at top 50!
- x402scan requires every registered route to be listed in origin `/openapi.json` with `x-payment-info`.
- x402dash probes endpoints with GET and limits registrations to 5 req/hr per IP.
- `com.switch402/switch402` on the registry is an unrelated service at switch402.com — rebranded our live gateway to **Switch406** (`https://switch406.com`).

## 2026-11-25 ~10:25Z — PR wave 2 + YourAITools gateway
- PR michielpost/x402-dev#330 — Projects.md services section (verified commit via GraphQL)
- PR xpaysh/awesome-mcp-monetization#31 — Platforms and Services (verified)
- PR eltociear/awesome-molt-ecosystem#51 — Tier A row (verified)
- YourAITools agent submit API: sub_9jc848wzcs slug=switch402 — all auto checks passed (health/InjectScan/PayGuard), pending manual review.
- Pending human steps: npm `0.2.0` publish (`--auth-type=web`), Stripe Fly secrets + webhook, Base Builder Grant S2 submit, ERC-8004 on-chain registration.

## 2026-12-03 updates
- npm: `switch402@0.3.0` + `switch402-mcp@0.3.0` LIVE (0.3.0 = 5 Economy OS tools in MCP, CLI defaults to switch406.com)
- Official MCP Registry: `io.github.AlbertPa00/switch402-mcp` at 0.3.0 (CI workflow on tag v0.3.0). `com.switch406/switch406` still at 0.2.0 (HTTP/Ed25519 auth path — re-publish manually if desired)
- Track 2 crawler plumbing DEPLOYED: `/robots.txt` + `/sitemap.xml` live in production (commit fc5d05a, fly deploy 2026-12-03). Remaining Track 2: /token/<chain>/<addr>, /arb, /docs/* pages not yet built
- Still manual: mcp.so/submit (browser), Track 5 human launches (copy ready in profit-ops/distribution/launch-copy.md)
