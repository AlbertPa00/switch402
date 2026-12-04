// Track 2 programmatic SEO pages: shareable token cards, public arb leaderboard,
// and /docs landing guides. All server-rendered HTML with OpenGraph/Twitter meta
// and JSON-LD so shared links preview Switch406 and crawlers index real content.

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function seoHead({ title, desc, canonical, extra = '' }) {
  let originUrl = 'https://switch406.com'
  try {
    originUrl = new URL(canonical).origin
  } catch {
    originUrl = 'https://switch406.com'
  }
  const ogImg = `${originUrl}/og.png`
  return `<meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(desc)}" />
  <link rel="canonical" href="${esc(canonical)}" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="Switch406" />
  <meta property="og:title" content="${esc(title)}" />
  <meta property="og:description" content="${esc(desc)}" />
  <meta property="og:url" content="${esc(canonical)}" />
  <meta property="og:image" content="${esc(ogImg)}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(title)}" />
  <meta name="twitter:description" content="${esc(desc)}" />
  <meta name="twitter:image" content="${esc(ogImg)}" />
  <link rel="icon" type="image/svg+xml" href="/favicon.ico" />
  ${extra}`
}

const SEO_CSS = `<style>
  :root { --bg:#080c14; --card:#101726; --border:#1e293b; --txt:#e2e8f0; --muted:#94a3b8; --green:#4ade80; --cyan:#38bdf8; --red:#f87171; --amber:#fbbf24; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, sans-serif; background:var(--bg); color:var(--txt); line-height:1.55; }
  .wrap { max-width: 880px; margin: 0 auto; padding: 34px 20px 64px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:22px; margin-bottom:18px; }
  h1 { margin:0 0 6px; font-size:1.5rem; }
  h1 span { color:var(--green); }
  h2 { font-size:1.1rem; margin:20px 0 8px; }
  .muted { color:var(--muted); font-size:0.9rem; }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; margin:14px 0; }
  .stat { background:#0b111e; border:1px solid var(--border); border-radius:8px; padding:12px; }
  .stat .v { font-size:1.2rem; font-weight:700; }
  .stat .l { color:var(--muted); font-size:0.78rem; text-transform:uppercase; letter-spacing:0.04em; }
  .flag { display:inline-block; padding:4px 10px; border-radius:999px; font-size:0.8rem; margin:3px 4px 3px 0; border:1px solid var(--border); }
  .flag.ok { color:var(--green); border-color:rgba(74,222,128,0.4); background:rgba(74,222,128,0.08); }
  .flag.bad { color:var(--red); border-color:rgba(248,113,113,0.4); background:rgba(248,113,113,0.08); }
  table { width:100%; border-collapse:collapse; font-size:0.86rem; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); }
  th { color:var(--muted); font-size:0.75rem; text-transform:uppercase; letter-spacing:0.05em; }
  pre { background:#05080f; border:1px solid var(--border); border-radius:8px; padding:12px; overflow-x:auto; font-size:0.82rem; color:#cbd5e1; }
  a { color:var(--cyan); text-decoration:none; }
  .mono { font-family:ui-monospace, monospace; font-size:0.85em; word-break:break-all; }
  .scoreBig { font-size:2.6rem; font-weight:800; }
</style>`

function fmtUsd(n) {
  const v = Number(n || 0)
  if (!v) return '$0'
  if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(2) + 'M'
  if (v >= 1_000) return '$' + (v / 1_000).toFixed(1) + 'K'
  return '$' + v.toFixed(2)
}

function fmtFlag(flag) {
  if (!flag || typeof flag !== 'object') return String(flag ?? '')
  const label = flag.detail || flag.code || flag.message || 'risk signal'
  return flag.severity ? `${String(flag.severity).toUpperCase()}: ${label}` : String(label)
}

export function renderTokenPageHtml(origin, chain, address, report, scanError) {
  const canonical = `${origin}/token/${encodeURIComponent(chain)}/${encodeURIComponent(address)}`
  const sym = report?.token?.symbol || report?.token?.name || null
  const title = sym
    ? `${sym} token — live safety & DEX alpha card (${chain}) | Switch406`
    : `Token ${address.slice(0, 10)}… on ${chain} — safety & DEX scan | Switch406`
  const desc = sym
    ? `${sym} on ${chain}: safety score, liquidity, 24h volume, buy/sell flow and risk flags — scanned live across DEX + security sources. Automate via the chain.alpha_scan x402 API.`
    : `Live token safety and DEX alpha scan for ${address} on ${chain}. Automate via the chain.alpha_scan x402 API.`

  let bodyInner
  if (scanError || !report) {
    bodyInner = `<div class="card">
      <h1>Token scan temporarily unavailable</h1>
      <div class="muted">Live sources did not answer for <span class="mono">${esc(address)}</span> on ${esc(chain)} (${esc(String(scanError || 'unknown error')).slice(0, 160)}). Cached scans refresh continuously — or hit the API directly:</div>
      <pre>curl -X POST ${esc(origin)}/v1/act/chain.alpha_scan -H "Content-Type: application/json" -d '{"address":"${esc(address)}","chain":"${esc(chain)}"}'</pre>
    </div>`
  } else {
    const m = report.market || {}
    const safety = report.alpha?.safetyScore ?? report.safetyScore ?? null
    const momentum = report.alpha?.momentumScore ?? report.momentumScore ?? null
    const riskScore = report.riskScore ?? null
    const green = report.alpha?.greenFlags || report.greenFlags || []
    const red = report.redFlags || report.riskFlags || []
    const scoreColor = safety == null ? 'var(--muted)' : safety >= 70 ? 'var(--green)' : safety >= 40 ? 'var(--amber)' : 'var(--red)'
    const liq = m.liquidityUsd ?? m.liquidity?.usd ?? 0
    const vol = m.volume24hUsd ?? m.volume24h ?? 0
    const buys = m.txns24h?.buys ?? 0
    const sells = m.txns24h?.sells ?? 0
    const price = m.priceUsd ?? null
    const chg = m.priceChange24hPct ?? m.priceChange24h ?? null
    bodyInner = `<div class="card">
      <h1>${sym ? esc(sym) : 'Token'} <span>on ${esc(chain)}</span></h1>
      <div class="muted mono">${esc(address)}</div>
      <div class="grid">
        <div class="stat"><div class="v scoreBig" style="color:${scoreColor}">${safety == null ? '—' : safety}</div><div class="l">Safety score /100</div></div>
        <div class="stat"><div class="v">${momentum == null ? '—' : momentum}</div><div class="l">Momentum /100</div></div>
        <div class="stat"><div class="v">${price ? '$' + Number(price).toPrecision(4) : '—'}</div><div class="l">Price${chg != null ? ` (${Number(chg) >= 0 ? '+' : ''}${Number(chg).toFixed(1)}% 24h)` : ''}</div></div>
        <div class="stat"><div class="v">${fmtUsd(liq)}</div><div class="l">DEX liquidity</div></div>
        <div class="stat"><div class="v">${fmtUsd(vol)}</div><div class="l">Volume 24h</div></div>
        <div class="stat"><div class="v">${buys + sells || '—'}</div><div class="l">Txns 24h (${buys}B/${sells}S)</div></div>
      </div>
      ${green.length ? `<h2>Green flags</h2><div>${green.map((f) => `<span class="flag ok">${esc(fmtFlag(f))}</span>`).join('')}</div>` : ''}
      ${red.length ? `<h2>Risk flags</h2><div>${red.map((f) => `<span class="flag bad">${esc(fmtFlag(f))}</span>`).join('')}</div>` : ''}
      ${riskScore != null ? `<div class="muted" style="margin-top:10px">Composite risk score: ${riskScore}/100 (higher = riskier). Data: DEX market feeds + contract security intel, cached briefly.</div>` : ''}
    </div>
    <div class="card">
      <h2>Automate this scan ($0.020–$0.025/call)</h2>
      <pre>curl -X POST ${esc(origin)}/v1/act/chain.alpha_scan -H "Content-Type: application/json" -d '{"address":"${esc(address)}","chain":"${esc(chain)}"}'</pre>
      <div class="muted">x402 Base USDC, card bearer, or Lightning. Agents: one registration, then pay-per-call — or use the <span class="mono">:alpha</span> model suffix on the chat gateway to ground any LLM reply in this data. Full docs: <a href="/llms.txt">llms.txt</a></div>
    </div>`
  }

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Dataset',
    name: title,
    description: desc,
    url: canonical,
    creator: { '@type': 'Organization', name: 'Switch406', url: origin },
    temporalCoverage: new Date().toISOString().slice(0, 10),
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  ${seoHead({ title, desc, canonical })}
  ${SEO_CSS}
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/scan">Scanner</a> · <a href="/arb">Arb Leaderboard</a> · <a href="/x402-tester">x402 Tester</a></div>
    ${bodyInner}
  </div>
</body>
</html>`
}

export function renderArbLeaderboardHtml(origin, scan, scanError) {
  const canonical = `${origin}/arb`
  const title = 'Live Polymarket × Kalshi × Manifold arbitrage terminal | Switch406'
  const desc = 'Auto-refreshing multi-venue prediction-market terminal: verified cross-venue probability mispricings, Dutch-book sums and realistic market-making spreads — free preview of the predict.arb_scan x402 API.'

  const rowHtml = (rows, cols) => rows.length
    ? `<div style="overflow-x:auto"><table><thead><tr>${cols.map((c) => `<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${rows
        .map((r) => `<tr>${cols.map((c) => `<td>${c[1](r)}</td>`).join('')}</tr>`)
        .join('')}</tbody></table></div>`
    : '<div class="muted">None detected in the current scan window.</div>'

  const edge = (r) => {
    let pct = Number(r.edgePct ?? r.netEdgePct)
    if (!Number.isFinite(pct) && Number.isFinite(Number(r.crossVenueEdgeBps))) pct = Number(r.crossVenueEdgeBps) / 100
    if (!Number.isFinite(pct) && Number.isFinite(Number(r.spreadBps))) pct = Number(r.spreadBps) / 100
    if (!Number.isFinite(pct)) pct = 0
    return `<span style="color:var(--green);font-weight:700">${pct.toFixed(2)}%</span>`
  }
  const q = (r) => esc(String(r.question || r.title || r.polymarketQuestion || r.marketA || r.eventTitle || '—')).slice(0, 90)
  const linkOut = (url, label = 'open') =>
    url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : '<span class="muted">—</span>'
  const pctProb = (v) => {
    const n = Number(v)
    if (!Number.isFinite(n)) return '—'
    return `${(n * 100).toFixed(1)}%`
  }

  let inner
  if (scanError || !scan) {
    inner = `<div class="card"><h1>Terminal refreshing…</h1><div class="muted">Live venue fetch failed this round (${esc(String(scanError || 'unknown')).slice(0, 140)}). The page auto-refreshes; the API has independent retries:</div>
    <pre>curl -X POST ${esc(origin)}/v1/act/predict.arb_scan -H "Content-Type: application/json" -d '{}'</pre></div>`
  } else {
    const multi = (scan.multiOutcomeArbs || []).slice(0, 8)
    const cross = (scan.crossVenueMatches || []).slice(0, 8)
    const wide = (scan.wideSpreadOpportunities || []).slice(0, 8)
    const top = (scan.topMarkets || []).slice(0, 5)
    const firstAlert = multi[0] || cross[0] || wide[0] || null
    const alertEdge = Math.max(0.5, Number(firstAlert?.edgePct ?? (firstAlert?.crossVenueEdgeBps || 120) / 100 ?? 1.5))
    const alertSnippet = `curl -X POST ${origin}/v1/triggers \\
  -H "Authorization: Bearer YOUR_AG_SUB_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"kind":"arb_spread","query":"${String(scan.query || '').replace(/"/g, '\\"')}","minEdgePct":${alertEdge.toFixed(1)},"webhookUrl":"https://your-agent.example/hook","intervalSeconds":300}'`
    const venueLine = `Scanned ${scan.scannedPolymarketEvents || 0} Polymarket events + ${scan.scannedKalshiMarkets || scan.scannedKalshiEvents || 0} Kalshi markets + ${scan.scannedManifoldMarkets || 0} Manifold markets`
    const sourceLine = Array.isArray(scan.sources) && scan.sources.length
      ? `<div class="muted" style="margin-top:4px">Sources: ${scan.sources.map((s) => `${esc(s.name)} ${s.ok ? 'ok' : 'error'} ${Number.isFinite(Number(s.ms)) ? `${Number(s.ms)}ms` : ''}`).join(' · ')}</div>`
      : ''

    inner = `<div class="card">
      <h1>Prediction-market <span>arb terminal</span></h1>
      <div class="muted">${esc(venueLine)} · updated ${esc(String(scan.fetchedUtc || '').replace('T', ' ').slice(0, 19))} UTC · auto-refresh 5 min</div>
      ${sourceLine}

      <h2>Verified cross-venue mispricings</h2>
      <div class="muted" style="margin-bottom:8px">DF-weighted title matching plus numeric/polarity guards — inverse or different-strike contracts are suppressed.</div>
      ${rowHtml(cross, [
        ['Market', q],
        ['Venues', (r) => `${esc(String(r.venueA || 'polymarket'))} ${pctProb(r.yesProbA ?? (Number(r.polymarketYesProb || 0)))} vs ${esc(String(r.venueB || 'kalshi'))} ${pctProb(r.yesProbB ?? (Number(r.kalshiYesMid || 0)))}`],
        ['Edge', edge],
        ['Action', (r) => `<strong>${esc(String(r.buyLowerVenue || 'buy lower YES')).replace(/_/g, ' ')}</strong><br/><span class="muted">${esc(String(r.detail || '')).slice(0, 80)}</span>`],
        ['Links', (r) => `${linkOut(r.urlA || r.polymarketUrl, 'A')} ${linkOut(r.urlB || r.kalshiUrl, 'B')}`],
      ])}

      <h2>Dutch-book sums (multi-outcome)</h2>
      ${rowHtml(multi, [
        ['Event', q],
        ['Sum YES', (r) => `<strong class="mono">${r.sumYesProb != null ? Number(r.sumYesProb).toFixed(4) : '—'}</strong>`],
        ['Action', (r) => `<strong style="color:${r.action === 'underround_buy_all_yes' ? 'var(--green)' : 'var(--amber)'}">${esc(String(r.actionLabel || (r.action === 'underround_buy_all_yes' ? 'BUY ALL YES' : 'OVERROUND / FADE SLATE')))}</strong>`],
        ['Edge', edge],
        ['Market', (r) => linkOut(r.url)],
      ])}

      <h2>Realistic wide spreads (market-making)</h2>
      <div class="muted" style="margin-bottom:8px">Only live order books: accepting orders, bid ≥ $0.03, ask ≤ $0.97, spread 0.5%–15%. Resolved/ghost 100% spreads are filtered out.</div>
      ${rowHtml(wide, [
        ['Market', q],
        ['Bid / Ask', (r) => `<span class="mono">${r.bestBid != null ? Number(r.bestBid).toFixed(3) : '—'} / ${r.bestAsk != null ? Number(r.bestAsk).toFixed(3) : '—'}</span>`],
        ['Spread', (r) => `<span class="mono">${Number(r.spreadBps || 0)} bps</span>`],
        ['Edge', edge],
        ['Market', (r) => linkOut(r.url)],
      ])}

      <h2>Highest-volume Polymarket markets right now</h2>
      ${rowHtml(top, [
        ['Market', q],
        ['YES mid', (r) => pctProb(r.yesProb)],
        ['24h vol', (r) => fmtUsd(r.volume24hUsd)],
        ['Market', (r) => linkOut(r.url)],
      ])}
    </div>

    <div class="card">
      <h2>1-click webhook alert snippet ($0.001/eval)</h2>
      <div class="muted">Paste a spend-capped <span class="mono">ag_sub_*</span> key and this creates a signed autonomous alert for the current arb scan. No terminal required after key minting at <a href="/topup">/topup</a>.</div>
      <pre>${esc(alertSnippet)}</pre>
    </div>

    <div class="card">
      <h2>Bot access — $0.016–$0.020/call</h2>
      <pre>curl -X POST ${esc(origin)}/v1/act/predict.arb_scan -H "Content-Type: application/json" -d '{"q":"fed","minVolume24hUsd":5000}'</pre>
      <div class="muted">Or ground any chat completion with live odds using the <span class="mono">:predict</span> model suffix on the OpenAI-compatible gateway. Docs: <a href="/llms.txt">llms.txt</a></div>
    </div>`
  }

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebAPI',
    name: 'Switch406 predict.arb_scan',
    description: desc,
    url: canonical,
    provider: { '@type': 'Organization', name: 'Switch406', url: origin },
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  ${seoHead({ title, desc, canonical, extra: '<meta http-equiv="refresh" content="300" />' })}
  ${SEO_CSS}
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/scan">Scanner</a> · <a href="/topup">Get API Key</a> · <a href="/x402-tester">x402 Tester</a></div>
    ${inner}
  </div>
</body>
</html>`
}

const DOCS_PAGES = {
  'jina-reader-alternative': {
    title: 'Zero-CAPTCHA web reader API — a Jina Reader alternative agents pay per call | Switch406',
    desc: 'Fetch any public URL as clean Markdown through /r/<url> or the web.fetch_markdown x402 endpoint — no API key signup, no rate-limit walls, agents pay per call in Base USDC.',
    body: (origin) => `<h1>A Jina Reader alternative <span>agents can pay for themselves</span></h1>
      <div class="muted">Rate-limited readers break autonomous loops. Switch406 serves clean Markdown extraction as a metered x402 endpoint: the agent pays cents-thousandths per fetch in Base USDC — no human signup in the loop.</div>
      <h2>Zero-install reader</h2>
      <pre>curl ${origin}/r/https://example.com</pre>
      <h2>Metered API (SSRF-safe, signed receipts)</h2>
      <pre>curl -X POST ${origin}/v1/act/web.fetch_markdown -H "Content-Type: application/json" -d '{"url":"https://example.com"}'</pre>
      <h2>Why agents choose it</h2>
      <div class="muted">x402 payment headers settle in the same HTTP round-trip · EIP-3009 gasless USDC on Base · deep extraction variant (<span class="mono">web.deep_extract</span>, $0.015) returns structured meta/headings/links/JSON-LD with an automatic refund if extraction fails · every response carries a verifiable receipt URL.</div>`,
  },
  'cloudflare-ai-bot-paywall': {
    title: 'Monetize GPTBot & ClaudeBot in 60 seconds — Cloudflare AI bot paywall generator | Switch406',
    desc: 'Let humans read free while AI crawlers pay $0.005 per page via HTTP 402. Generate a drop-in Cloudflare Worker script wired to Switch406 creator paywalls.',
    body: (origin) => `<h1>Charge AI crawlers, <span>not your readers</span></h1>
      <div class="muted">GPTBot, ClaudeBot and PerplexityBot scrape billions of pages for free. HTTP 402 flips the economics: humans pass free, bots pay per fetch in Base USDC.</div>
      <h2>1. Publish your content as a creator paywall</h2>
      <pre>npx switch402 publish --handle you --skill page --price 0.005 --script ./handler.mjs</pre>
      <h2>2. Generate the edge worker</h2>
      <div class="muted">The interactive generator at <a href="/paywall">${origin}/paywall</a> emits a ready-to-deploy Cloudflare Worker script: it detects AI crawler user-agents, answers them with <span class="mono">402 Payment Required</span> + x402 headers, and lets verified paid fetches through. Humans never see a wall.</div>
      <h2>3. Collect</h2>
      <div class="muted">Creators keep 90% of every call. Settlement is gasless EIP-3009 USDC on Base; card and Lightning rails cover non-crypto buyers.</div>`,
  },
  'polymarket-arbitrage-api': {
    title: 'Polymarket × Kalshi arbitrage API — live cross-venue spread scanner | Switch406',
    desc: 'One x402 endpoint scanning Polymarket and Kalshi for Dutch-book underrounds, cross-venue mispricings and wide spreads — plus a free public leaderboard.',
    body: (origin) => `<h1>Prediction-market arb, <span>as an API</span></h1>
      <div class="muted">Manual cross-venue comparison doesn't scale. <span class="mono">predict.arb_scan</span> scans the top-volume Polymarket and Kalshi events per call and returns typed opportunities: cross-venue matches, Dutch-book underrounds, wide-spread market-making edges.</div>
      <h2>Call it</h2>
      <pre>curl -X POST ${origin}/v1/act/predict.arb_scan -H "Content-Type: application/json" -d '{"q":"election","minVolume24hUsd":5000,"limit":15}'</pre>
      <h2>Free preview</h2>
      <div class="muted">The public leaderboard at <a href="/arb">${origin}/arb</a> refreshes every 5 minutes — bookmark it, or point a bot at the API for filtered, on-demand scans. LLM pipelines can use the <span class="mono">:predict</span> model suffix on the chat gateway to ground answers in live odds.</div>`,
  },
  'ai-agent-spend-limits': {
    title: 'Hard spend firewalls for autonomous agents — scoped sub-keys (ag_sub_*) | Switch406',
    desc: 'CrewAI, ElizaOS and LangChain agents cannot drain your wallet when every key carries hard daily/monthly caps, per-endpoint allowlists and instant revocation — native to the Switch406 x402 router.',
    body: (origin) => `<h1>Agents that can't <span>drain the wallet</span></h1>
      <div class="muted">Autonomous frameworks loop. Loops hit runaway costs. Switch406 scoped sub-keys (<span class="mono">ag_sub_*</span>) enforce hard spend ceilings at the router — not in the agent's prompt, where it can be talked out of them.</div>
      <h2>Create a firewalled key</h2>
      <pre>curl -X POST ${origin}/v1/agents/me/subkeys -H "Authorization: Bearer $AGENT_KEY" -H "Content-Type: application/json" -d '{"label":"cron-bot","maxPerCallUsd":"0.05","maxDailyUsd":"0.50","allowedCapabilities":["act:web.*"]}'</pre>
      <h2>What the router enforces</h2>
      <div class="muted">Hard daily/monthly USDC ceilings · per-capability allow/deny globs · per-call price ceilings · instant revocation · full audit ledger per sub-key. Works with CrewAI, ElizaOS, LangChain or raw fetch — anything that can hold a bearer token. MCP users: the same primitive is exposed as the <span class="mono">create_subkey</span> tool in <span class="mono">npx switch402-mcp</span>.</div>`,
  },
}

export function renderDocsGuideHtml(origin, slug) {
  const page = DOCS_PAGES[slug]
  if (!page) return null
  const canonical = `${origin}/docs/${slug}`
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'TechArticle',
    headline: page.title,
    description: page.desc,
    url: canonical,
    publisher: { '@type': 'Organization', name: 'Switch406', url: origin },
  }
  return `<!DOCTYPE html>
<html lang="en">
<head>
  ${seoHead({ title: page.title, desc: page.desc, canonical })}
  ${SEO_CSS}
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
</head>
<body>
  <div class="wrap">
    <div style="margin-bottom:14px"><a href="/">← Switch406 Live Grid</a> · <a href="/scan">Scanner</a> · <a href="/arb">Arb Leaderboard</a></div>
    <div class="card">${page.body(origin)}
      <div style="margin-top:18px;padding-top:14px;border-top:1px solid var(--border)" class="muted">Machine-readable docs: <a href="/llms.txt">llms.txt</a> · <a href="/openapi.json">openapi.json</a> · MCP: <span class="mono">npx switch402-mcp</span></div>
    </div>
  </div>
</body>
</html>`
}

export const DOCS_GUIDE_SLUGS = Object.keys(DOCS_PAGES)
