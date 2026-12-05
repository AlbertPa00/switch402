// Static directory-verification proofs kept out of the core router so index.mjs
// stays focused on live request handling. Values are public verification tokens,
// not secrets.

const STATIC_TEXT_PROOFS = {
  '/1b9ae7d5e35b5c427f6acf70f5f375fd.txt': '1b9ae7d5e35b5c427f6acf70f5f375fd',
  '/.well-known/pebblelaunch-verify.txt': 'pebblelaunch-6Kmf4_TBtgycFYHwksDMwg',
  '/.well-known/indieindex.txt': '844fdaec42a213be83b638b285973b3e',
  '/.well-known/agentpeering-verify': 'ap-verify-d5c6afb26f3c9e6033427b13ad5013fb',
  '/.well-known/appside-mcp.txt':
    'appside-mcp=0bad37e3ac5b1e270e75e3d6d5f5f05ee4d1ddb0cd3864c1cd48fcf626021879',
  '/.well-known/lockzone-trials':
    '58847030f927c06c4299067b50581d6b4ca01d1dbe1b46149fa9c1c6874bf0ae',
}

export function getStaticWellKnownText(pathname) {
  return STATIC_TEXT_PROOFS[pathname] || null
}

export function buildAiWellKnownText(origin, house) {
  const searchCap = house
    ?.listAvailableCapabilities?.()
    ?.find?.((cap) => cap.capability === 'act:web.search')
  const searchPrice = searchCap?.houseBuyerUsd || '0.008000'
  return [
    `x402-endpoint: ${origin}/v1/act/web.search`,
    'x402-network: base',
    'x402-asset: USDC',
    `x402-price: ${searchPrice}`,
    `x402-manifest: ${origin}/.well-known/x402.json`,
    `mcp-endpoint: ${origin}/mcp`,
    `agent-card: ${origin}/.well-known/agent-card.json`,
  ].join('\n')
}
