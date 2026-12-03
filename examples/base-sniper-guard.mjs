/**
 * Switch406 Starter Bot #2 — Pre-Trade Multi-Chain Sniper Rug Guard
 * Checks any Base, Solana, Ethereum, Arbitrum, or BSC token before buying.
 *
 * Usage:
 *   TOKEN=0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed node examples/base-sniper-guard.mjs
 */

const SERVER = (process.env.SWITCH406_URL || 'https://switch406.com').replace(/\/+$/, '')
const TOKEN = process.env.TOKEN || '0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed'
const CHAIN = process.env.CHAIN || 'base'
const API_KEY = process.env.SWITCH406_KEY || ''

async function main() {
  const res = await fetch(`${SERVER}/v1/act/chain.alpha_scan`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {}),
    },
    body: JSON.stringify({ address: TOKEN, chain: CHAIN }),
  })
  const data = await res.json()
  if (res.status === 402) {
    console.log('HTTP 402 Payment Required — pass SWITCH406_KEY or x402 PAYMENT-SIGNATURE. Top up:', data.topupUrl)
    return
  }
  console.log({
    chain: data.output?.chain,
    symbol: data.output?.token?.symbol,
    verdict: data.output?.alphaVerdict,
    safetyScore: data.output?.safetyScore,
    riskLevel: data.output?.riskLevel,
    receiptUrl: data.receiptUrl,
  })
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
