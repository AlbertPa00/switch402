/**
 * Switch406 Starter Bot #1 — Polymarket + Kalshi Arbitrage Scanner Loop
 * Zero external dependencies (Node >= 18).
 *
 * Usage:
 *   SWITCH406_REF=ag_your_ref node examples/polymarket-arb-agent.mjs
 */

const SERVER = (process.env.SWITCH406_URL || 'https://switch406.com').replace(/\/+$/, '')
const REF = process.env.SWITCH406_REF || ''

async function main() {
  let apiKey = process.env.SWITCH406_KEY || ''
  if (!apiKey) {
    const regUrl = `${SERVER}/v1/agents/register${REF ? `?ref=${encodeURIComponent(REF)}` : ''}`
    const reg = await fetch(regUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'polymarket-arb-bot' }),
    }).then((r) => r.json())
    console.log('Registered agent:', reg.agentId, 'Top up Card/x402/LN:', reg.topupUrl)
    apiKey = reg.apiKey
  }

  const res = await fetch(`${SERVER}/v1/act/predict.arb_scan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ q: process.env.ARB_TOPIC || '', limit: 10 }),
  })
  const data = await res.json()
  if (res.status === 402) {
    console.log('Fund balance ($5 Card at', data.topupUrl, 'or pay x402 PAYMENT-REQUIRED header)')
    return
  }
  console.log('Multi-outcome Dutch-book arbs:', data.output?.multiOutcomeArbs)
  console.log('Cross-venue Polymarket vs Kalshi matches:', data.output?.crossVenueMatches)
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
