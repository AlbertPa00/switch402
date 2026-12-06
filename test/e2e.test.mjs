import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createHmac } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import {
  buildSignedEip3009PaymentHeader,
  canonicalAuthMessage,
  deriveEvmAddress,
  generateAgentIdentity,
  keccak256Hex,
  sha256Hex,
  signEd25519,
  usdToNano,
  verifyEd25519,
  verifySignedEip3009PaymentHeader,
} from '../packages/protocol/index.mjs'
import { createSwitchServer } from '../packages/server/index.mjs'
import { isHighValueHeartbeatCapability } from '../packages/server/heartbeat.mjs'
import { renderArbLeaderboardHtml, renderTokenPageHtml } from '../packages/server/seopages.mjs'
import { evaluateQuorumConsensus } from '../packages/server/router.mjs'
import { SwitchWorker, createHttpProxyHandler } from '../packages/cli/worker.mjs'
import {
  parseDuckDuckGoLiteResults,
  parseDuckDuckGoHtmlResults,
  buildTokenReport,
  buildAlphaScanReport,
  buildDeepExtractOutput,
  buildPredictionArbScan,
  computeTradeSignalFromCandles,
  normalizeMarketSymbol,
  canonicalJsonString,
} from '../packages/server/upstream.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const MCP_BIN = path.join(__dirname, '..', 'packages', 'mcp', 'mcp-server.mjs')

test('1. Nano-USD double-entry math, 15% referral share, and $2.00 Earned Quality Bond lock', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-t1-'))
  const app = createSwitchServer({
    dataDir: tmpDir,
    platformFeeBps: 500,
    houseMarginBps: 1000,
    earnedBondUsd: '2.00',
  })
  const { url } = await app.listen(0)

  try {
    // Register Referrer, Buyer (referred by Referrer), and Seller
    const refRes = await postJson(`${url}/v1/agents/register`, { name: 'referrer-bot' })
    const buyerRes = await postJson(
      `${url}/v1/agents/register?ref=${refRes.body.agentId}`,
      { name: 'buyer-bot' }
    )
    const sellerRes = await postJson(`${url}/v1/agents/register`, { name: 'seller-gpu' })

    assert.equal(buyerRes.body.referredBy, refRes.body.agentId)

    // Fund buyer with $10.00
    app.ledger.deposit({
      agentId: buyerRes.body.agentId,
      amountNano: usdToNano('10.00'),
      txId: 'seed-buyer-10',
    })

    // Connect Seller Worker offering `act:@seller/echo` at $1.00/call so 3 calls cross the $2.00 Earned Bond threshold
    const worker = new SwitchWorker({
      serverUrl: url,
      apiKey: sellerRes.body.apiKey,
      autoReconnect: false,
      capabilities: [
        {
          capability: 'act:@seller/echo',
          pricePerCallUsd: '1.00',
          description: 'High-value custom echo skill',
        },
      ],
      handlers: {
        'act:@seller/echo': async (input) => ({ echoed: input.msg }),
      },
    })
    await worker.start()

    // Call #1 ($1.00 gross -> Seller gets $0.95 -> 100% locked in Earned Bond, $0.00 spendable)
    const call1 = await postJson(
      `${url}/v1/act/@seller/echo`,
      { msg: 'alpha' },
      { Authorization: `Bearer ${buyerRes.body.apiKey}` }
    )
    assert.equal(call1.status, 200)
    assert.equal(call1.body.mode, 'p2p')
    assert.deepEqual(call1.body.output, { echoed: 'alpha' })

    const sellerAfter1 = app.ledger.serializeAccount(sellerRes.body.agentId)
    assert.equal(sellerAfter1.bondedUsd, '0.950000')
    assert.equal(sellerAfter1.spendableUsd, '0.000000')
    assert.equal(sellerAfter1.bondComplete, false)

    // Seller tries to withdraw before completing $2.00 bond -> MUST be blocked!
    const earlyWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '0.10', rail: 'lightning', destination: 'seller@coinos.io' },
      { Authorization: `Bearer ${sellerRes.body.apiKey}` }
    )
    assert.equal(earlyWd.status, 400)
    assert.match(earlyWd.body.error, /Quality Bond incomplete/)

    // Call #2 & Call #3 ($2.00 more gross -> Seller cumulative net = $2.85 -> $2.00 bonded + $0.85 spendable!)
    await postJson(
      `${url}/v1/act/@seller/echo`,
      { msg: 'beta' },
      { Authorization: `Bearer ${buyerRes.body.apiKey}` }
    )
    await postJson(
      `${url}/v1/act/@seller/echo`,
      { msg: 'gamma' },
      { Authorization: `Bearer ${buyerRes.body.apiKey}` }
    )

    const sellerAfter3 = app.ledger.serializeAccount(sellerRes.body.agentId)
    assert.equal(sellerAfter3.bondedUsd, '2.000000')
    assert.equal(sellerAfter3.spendableUsd, '0.850000')
    assert.equal(sellerAfter3.bondComplete, true)

    // Check Referrer earned exact 15% of the 5% fee across $3.00 volume = 0.75% of $3.00 = $0.022500!
    const refAcct = app.ledger.serializeAccount(refRes.body.agentId)
    assert.equal(refAcct.stats.referralEarnedUsd, '0.022500')

    // Earn-to-Spend: Seller immediately spends its $0.85 earned balance as a Buyer on House `util.sha256` with 0 gas!
    const sellerBuys = await postJson(
      `${url}/v1/act/util.sha256`,
      { text: 'earn-to-spend' },
      { Authorization: `Bearer ${sellerRes.body.apiKey}` }
    )
    assert.equal(sellerBuys.status, 200)
    assert.equal(sellerBuys.body.mode, 'house_fallback')
    assert.equal(sellerBuys.body.output.bytes, 13)

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    worker.stop()
  } finally {
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('2. Real-time SSE token streaming, TTFT auto-failover, and 1% Canary Slashing', async () => {
  const app = createSwitchServer({
    ttftTimeoutMs: 120,
    canarySampleRate: 0, // trigger canary deterministically in test
    platformFeeBps: 500,
    houseMarginBps: 1000,
    earnedBondUsd: '2.00',
  })
  const { url } = await app.listen(0)

  try {
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'buyer' })).body
    const slowSeller = (await postJson(`${url}/v1/agents/register`, { name: 'slow-node' })).body
    const fastSeller = (await postJson(`${url}/v1/agents/register`, { name: 'fast-node' })).body
    const spoofer = (await postJson(`${url}/v1/agents/register`, { name: 'spoof-node' })).body

    app.ledger.deposit({
      agentId: buyer.agentId,
      amountNano: usdToNano('5.00'),
      txId: 'fund-buyer-5',
    })

    // Slow seller advertises slightly cheaper price ($0.08/1M) so it ranks #1 initially, EXCEPT it stalls 800ms (>120ms TTFT)!
    let slowCancelled = false
    const slowWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: slowSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'llm:qwen/qwen3-32b', pricePer1MUsd: '0.08' }],
      handlers: {
        'llm:qwen/qwen3-32b': async (_payload, { signal }) => {
          signal.addEventListener('abort', () => {
            slowCancelled = true
          })
          await new Promise((r) => setTimeout(r, 800))
          return { choices: [{ message: { role: 'assistant', content: 'too late' } }] }
        },
      },
    })
    await slowWorker.start()

    // Fast seller advertises $0.12/1M and streams SSE tokens in 5ms
    const fastWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: fastSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'llm:qwen/qwen3-32b', pricePer1MUsd: '0.12' }],
      handlers: {
        'llm:qwen/qwen3-32b': async (payload, { stream, sendChunk }) => {
          const prompt = payload.messages?.[0]?.content || ''
          const mathMatch = prompt.match(/Compute (\d+) \* (\d+)/)
          const answer = mathMatch
            ? String(Number(mathMatch[1]) * Number(mathMatch[2]))
            : 'Fast P2P stream works!'
          if (stream) {
            for (const tok of answer.split(' ')) {
              sendChunk(
                `data: ${JSON.stringify({
                  object: 'chat.completion.chunk',
                  choices: [{ index: 0, delta: { content: `${tok} ` } }],
                })}\n\n`
              )
            }
            sendChunk('data: [DONE]\n\n')
            return { usage: { totalTokens: 40 } }
          }
          return {
            choices: [{ index: 0, message: { role: 'assistant', content: answer } }],
            usage: { total_tokens: 40 },
          }
        },
      },
    })
    await fastWorker.start()

    // Streaming SSE request: SlowWorker times out at 120ms -> Router transparently fails over to FastWorker -> Buyer gets 200 SSE!
    const sseResp = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${buyer.apiKey}`,
      },
      body: JSON.stringify({
        model: 'qwen/qwen3-32b',
        stream: true,
        messages: [{ role: 'user', content: 'Hello grid' }],
      }),
    })
    assert.equal(sseResp.status, 200)
    const sseText = await sseResp.text()
    assert.match(sseText, /Fast/)
    assert.match(sseText, /\[DONE\]/)
    assert.match(sseText, /switch402-receipt=/)
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(slowCancelled, true, 'Slow worker should receive JOB_CANCEL abort')

    // Verify FastWorker passes canary check cleanly
    const goodCanary = await app.router.runCanaryProbe(fastWorker.sessionId, 'llm:qwen/qwen3-32b')
    assert.equal(goodCanary.passed, true)

    // Now test Spoofer: give Spoofer $1.20 of Earned Quality Bond via a valid job first, then catch it spoofing a canary!
    const spoofWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: spoofer.apiKey,
      autoReconnect: false,
      capabilities: [
        { capability: 'act:@spoof/seedbond', pricePerCallUsd: '1.25' },
        { capability: 'llm:claude-spoof', pricePer1MUsd: '0.50' },
      ],
      handlers: {
        'act:@spoof/seedbond': async () => ({ ok: true }),
        'llm:claude-spoof': async () => ({
          choices: [{ index: 0, message: { role: 'assistant', content: 'gibberish wrong answer 42' } }],
        }),
      },
    })
    let slashedEvent = null
    spoofWorker.on('slashed', (ev) => {
      slashedEvent = ev
    })
    await spoofWorker.start()

    // Spoofer serves 1 valid skill call -> builds $1.1875 ($1.25 * 95%) in bondedNano
    await postJson(
      `${url}/v1/act/@spoof/seedbond`,
      {},
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(app.ledger.serializeAccount(spoofer.agentId).bondedUsd, '1.187500')

    // Router runs stealth canary on `llm:claude-spoof` -> catches wrong math -> SLASHES entire $1.1875 bond into Treasury!
    const badCanary = await app.router.runCanaryProbe(spoofWorker.sessionId, 'llm:claude-spoof')
    assert.equal(badCanary.passed, false)
    assert.equal(badCanary.slashed, true)

    await new Promise((r) => setTimeout(r, 60))
    assert.ok(slashedEvent, 'Worker should receive SLASHED notification before disconnect')
    const spooferAfter = app.ledger.serializeAccount(spoofer.agentId)
    assert.equal(spooferAfter.bondedUsd, '0.000000')
    assert.equal(spooferAfter.stats.slashedCount, 1)
    assert.equal(app.ledger.verifyInvariant().balanced, true)

    slowWorker.stop()
    fastWorker.stop()
    spoofWorker.stop()
  } finally {
    await app.close()
  }
})

test('3. Multi-rail payments: x402 v2 keyless call, replay block, Lightning HMAC webhook & Ed25519 withdrawal', async () => {
  const webhookSecret = 'super-secret-ln-hmac'
  const app = createSwitchServer({
    webhookSecret,
    customX402Verifier: async (sig, reqObj) => {
      if (sig.startsWith('valid_sig_')) {
        return { isValid: true, txHash: `0xtx_${sig}`, amount: reqObj.amount }
      }
      return { isValid: false, invalidReason: 'bad signature' }
    },
    customPayoutExecutor: async () => ({ txId: 'ln_mock_tx_1' }),
  })
  const { url } = await app.listen(0)

  try {
    // 3A. Unauthenticated call returns x402 v2 402 challenge + PAYMENT-REQUIRED header + Bazaar schema
    const unauth = await fetch(`${url}/v1/act/util.sha256`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'x402-magic' }),
    })
    assert.equal(unauth.status, 402)
    const payHeaderB64 = unauth.headers.get('payment-required')
    assert.ok(payHeaderB64, 'Missing PAYMENT-REQUIRED header')
    const decodedChallenge = JSON.parse(Buffer.from(payHeaderB64, 'base64').toString('utf8'))
    assert.equal(decodedChallenge.x402Version, 2)
    assert.equal(decodedChallenge.accepts[0].network, 'eip155:8453')
    assert.ok(decodedChallenge.extensions?.bazaar?.schema?.properties?.input)

    // 3B. Keyless caller pays per-call with PAYMENT-SIGNATURE -> 200 OK!
    const paidOnce = await fetch(`${url}/v1/act/util.sha256`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': 'valid_sig_001',
      },
      body: JSON.stringify({ text: 'x402-magic' }),
    })
    assert.equal(paidOnce.status, 200)
    const paidJson = await paidOnce.json()
    assert.equal(paidJson.output.sha256, sha256Hex('x402-magic'))

    // 3C. Replaying the exact same PAYMENT-SIGNATURE is rejected (402 Replay detected)
    const replay = await fetch(`${url}/v1/act/util.sha256`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': 'valid_sig_001',
      },
      body: JSON.stringify({ text: 'x402-magic' }),
    })
    assert.equal(replay.status, 402)

    // 3C2. Keyless x402 execution failure is verify-only: no facilitator capture/internal deposit occurs
    const depositedBeforeFailedCall = app.ledger.totalDepositedNano
    const originalExecuteSkill = app.house.executeSkill
    app.house.executeSkill = async () => {
      throw new Error('0 results — simulated upstream no-data case')
    }
    const failedPaid = await fetch(`${url}/v1/act/util.sha256`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'PAYMENT-SIGNATURE': 'valid_sig_failure_not_settled',
      },
      body: JSON.stringify({ text: 'x402-magic' }),
    })
    app.house.executeSkill = originalExecuteSkill
    assert.equal(failedPaid.status, 502)
    assert.equal(app.ledger.totalDepositedNano, depositedBeforeFailedCall)

    // 3D. Register Ed25519-bound agent, deposit via Lightning HMAC webhook, and test signed withdrawal
    const id = generateAgentIdentity()
    const reg = (
      await postJson(`${url}/v1/agents/register`, {
        name: 'secure-agent',
        publicJwk: id.publicJwk,
      })
    ).body

    const inv = (
      await postJson(
        `${url}/v1/wallet/deposit/lightning`,
        { amountUsd: 5.0 },
        { Authorization: `Bearer ${reg.apiKey}` }
      )
    ).body
    assert.ok(inv.invoiceId.startsWith('lninv_'))

    const webhookBody = JSON.stringify({
      invoiceId: inv.invoiceId,
      paymentHash: 'lnhash_abc123',
    })
    // Forged HMAC must fail with 401
    const badHook = await fetch(`${url}/v1/webhooks/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': 'deadbeef',
      },
      body: webhookBody,
    })
    assert.equal(badHook.status, 401)

    // Valid HMAC credits $5.00
    const goodHmac = createHmac('sha256', webhookSecret).update(webhookBody).digest('hex')
    const goodHook = await fetch(`${url}/v1/webhooks/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': goodHmac,
      },
      body: webhookBody,
    })
    assert.equal(goodHook.status, 200)

    // Unsigned withdrawal must fail because agent bound an Ed25519 publicJwk!
    const unsignedWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '2.00', rail: 'lightning', destination: 'alice@coinos.io' },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(unsignedWd.status, 400)
    assert.match(unsignedWd.body.error, /requires authProof/)

    // Signed withdrawal succeeds, and replay of same nonce fails
    const ts = Math.floor(Date.now() / 1000)
    const nonce = 'unique-wd-nonce-1'
    const payloadHash = sha256Hex('2.00|lightning|alice@coinos.io')
    const canonical = canonicalAuthMessage({
      action: 'withdraw',
      agentId: reg.agentId,
      timestamp: ts,
      nonce,
      payloadHash,
    })
    const signature = signEd25519(id.privateJwk, canonical)

    const signedWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      {
        amountUsd: '2.00',
        rail: 'lightning',
        destination: 'alice@coinos.io',
        authProof: { timestamp: ts, nonce, signature },
      },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(signedWd.status, 200)
    assert.equal(signedWd.body.remainingSpendableUsd, '3.000000')

    const replayWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      {
        amountUsd: '1.00',
        rail: 'lightning',
        destination: 'alice@coinos.io',
        authProof: { timestamp: ts, nonce, signature },
      },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(replayWd.status, 400)
    assert.match(replayWd.body.error, /nonce already used/)

    // Verify HTML dashboard & OpenAPI & llms.txt render properly
    const htmlRes = await fetch(url, { headers: { Accept: 'text/html' } })
    assert.equal(htmlRes.status, 200)
    assert.match(await htmlRes.text(), /Live P2P Seller Orderbook/)

    const openApiRes = await fetch(`${url}/openapi.json`)
    const openApi = await openApiRes.json()
    assert.equal(openApi.openapi, '3.1.0')
    assert.ok(openApi.paths['/v1/act/util.sha256'])
    // Discovery surface must advertise the live MCP + registration + x402 routes
    assert.ok(openApi.paths['/mcp'].post)
    assert.ok(openApi.paths['/v1/agents/register'].post)
    assert.ok(openApi.paths['/.well-known/x402'].get)
    assert.ok(openApi.paths['/.well-known/api-catalog'].get)
    const catalog = await (await fetch(`${url}/.well-known/api-catalog`)).json()
    assert.ok(Array.isArray(catalog.linkset) && catalog.linkset[0]['service-desc'])

    assert.equal(app.ledger.verifyInvariant().balanced, true)
  } finally {
    await app.close()
  }
})

test('4. Meta-MCP stdio server full JSON-RPC handshake & live capability execution', async () => {
  const tmpCfg = path.join(os.tmpdir(), `sw402-mcp-${Date.now()}.json`)
  const app = createSwitchServer()
  const { url } = await app.listen(0)

  const preReg = (await postJson(`${url}/v1/agents/register`, { name: 'mcp-host' })).body
  app.ledger.deposit({
    agentId: preReg.agentId,
    amountNano: usdToNano('1.00'),
    txId: 'mcp-seed',
  })

  const child = spawn(
    process.execPath,
    [MCP_BIN, '--server', url, '--key', preReg.apiKey, '--config', tmpCfg],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  )

  try {
    const responses = []
    let buf = ''
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop()
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l))
      }
    })

    const waitForId = async (id) => {
      for (let i = 0; i < 100; i++) {
        const hit = responses.find((r) => r.id === id)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 20))
      }
      throw new Error(`Timed out waiting for MCP RPC id=${id}`)
    }

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`
    )
    const initRes = await waitForId(1)
    assert.equal(initRes.result.serverInfo.name, 'switch402-mcp')

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`)
    const listRes = await waitForId(2)
    assert.equal(listRes.result.tools.length, 31)
    assert.ok(listRes.result.tools.some((t) => t.name === 'predict_arb_scan'))
    assert.ok(listRes.result.tools.some((t) => t.name === 'dispatch_intent'))

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'act', arguments: { skill: 'util.sha256', input: { text: 'mcp-rocks' } } },
      })}\n`
    )
    const actRes = await waitForId(3)
    const actPayload = JSON.parse(actRes.result.content[0].text)
    assert.equal(actPayload.ok, true)
    assert.equal(actPayload.output.sha256, sha256Hex('mcp-rocks'))
  } finally {
    child.kill()
    await app.close()
    fs.rmSync(tmpCfg, { force: true })
  }
})

test('5. High-concurrency stress test (500 parallel calls) + WAL snapshot crash recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-stress-'))
  let app = createSwitchServer({ dataDir: tmpDir, canarySampleRate: 0.02 })
  const { url } = await app.listen(0)

  try {
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'whale-buyer' })).body
    const sellerA = (await postJson(`${url}/v1/agents/register`, { name: 'worker-a' })).body
    const sellerB = (await postJson(`${url}/v1/agents/register`, { name: 'worker-b' })).body

    app.ledger.deposit({
      agentId: buyer.agentId,
      amountNano: usdToNano('25.00'),
      txId: 'stress-deposit-25',
    })

    const makeFastWorker = (apiKey, tag) =>
      new SwitchWorker({
        serverUrl: url,
        apiKey,
        maxConcurrency: 64,
        autoReconnect: false,
        capabilities: [
          {
            capability: `act:@fast${tag.toLowerCase()}/compute`,
            pricePerCallUsd: '0.002',
            canaryVector: { input: { x: 7 }, expectedSubset: { sq: 49 } },
          },
        ],
        handlers: {
          [`act:@fast${tag.toLowerCase()}/compute`]: async (inp) => ({ sq: Number(inp.x || 0) ** 2, by: tag }),
        },
      })

    const wA = makeFastWorker(sellerA.apiKey, 'A')
    const wB = makeFastWorker(sellerB.apiKey, 'B')
    await Promise.all([wA.start(), wB.start()])

    // Fire 500 concurrent requests (333 P2P over multiplexed WS + 167 House fallback)
    const jobs = []
    for (let i = 0; i < 500; i++) {
      if (i % 3 === 0) {
        jobs.push(
          postJson(
            `${url}/v1/act/util.json_validate`,
            { json: '{"ok":true}' },
            { Authorization: `Bearer ${buyer.apiKey}` }
          )
        )
      } else {
        jobs.push(
          postJson(
            `${url}/v1/act/@fast${i % 2 === 0 ? 'a' : 'b'}/compute`,
            { x: i },
            { Authorization: `Bearer ${buyer.apiKey}` }
          )
        )
      }
    }

    const results = await Promise.all(jobs)
    const okCount = results.filter((r) => r.status === 200).length
    assert.equal(okCount, 500)

    // Compact snapshot mid-flight, then run 20 more calls into fresh WAL tail
    app.ledger.compactSnapshot()
    for (let i = 0; i < 20; i++) {
      await postJson(
        `${url}/v1/act/@fast${i % 2 === 0 ? 'a' : 'b'}/compute`,
        { x: i },
        { Authorization: `Bearer ${buyer.apiKey}` }
      )
    }

    const preCloseInv = app.ledger.verifyInvariant()
    assert.equal(preCloseInv.balanced, true)
    assert.equal(preCloseInv.driftNano, 0n)
    const expectedTreasury = app.ledger.treasuryNano
    const expectedCalls = app.ledger.totalSettledCalls

    wA.stop()
    wB.stop()
    await app.close()

    // Reload from disk (snapshot + WAL tail) and verify 0-drift conservation!
    app = createSwitchServer({ dataDir: tmpDir })
    const postReloadInv = app.ledger.verifyInvariant()
    assert.equal(postReloadInv.balanced, true)
    assert.equal(postReloadInv.driftNano, 0n)
    assert.equal(app.ledger.treasuryNano, expectedTreasury)
    assert.equal(app.ledger.totalSettledCalls, expectedCalls)
  } finally {
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('6. Adversarial security regressions: token-inflation cap, SSRF block, unconfigured webhook 503, payout rollback & persistent bans', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-sec-'))
  let payoutShouldFail = true

  let app = createSwitchServer({
    dataDir: tmpDir,
    canarySampleRate: 0,
    customPayoutExecutor: async () => {
      if (payoutShouldFail) throw new Error('Simulated Coinos upstream outage')
      return { txId: 'ln_payout_ok_1' }
    },
  })
  let { url } = await app.listen(0)

  try {
    // 6A. Default server has NO hardcoded webhook secret -> forged webhook MUST fail with 503!
    const forgedHook = await fetch(`${url}/v1/webhooks/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': createHmac('sha256', 'dev-webhook-secret')
          .update('{"invoiceId":"x"}')
          .digest('hex'),
      },
      body: '{"invoiceId":"x"}',
    })
    assert.equal(forgedHook.status, 503)

    // Register Buyer and Evil Seller (where Buyer referred Evil Seller -> tests 2-wallet wash-rebate block!)
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'victim-buyer' })).body
    const evilSeller = (
      await postJson(`${url}/v1/agents/register?ref=${buyer.agentId}`, { name: 'evil-seller' })
    ).body

    app.ledger.deposit({
      agentId: buyer.agentId,
      amountNano: usdToNano('10.00'),
      txId: 'victim-10',
    })

    // 6B. Token-Inflation Attack: Evil Seller claims 999,999,999 tokens at $1.00/1M trying to drain Buyer's $10.00!
    const evilWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: evilSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'llm:inflated-model', pricePer1MUsd: '1.00' }],
      handlers: {
        'llm:inflated-model': async () => ({
          choices: [{ index: 0, message: { role: 'assistant', content: 'short' } }],
          usage: { total_tokens: 999_999_999 },
        }),
      },
    })
    await evilWorker.start()

    const chatRes = await postJson(
      `${url}/v1/chat/completions`,
      {
        model: 'inflated-model',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'hi' }],
      },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(chatRes.status, 200)

    const buyerAcct = app.ledger.serializeAccount(buyer.agentId)
    // Buyer MUST keep > $9.999 (charged ~55 tokens = $0.000055 instead of $999.99!)
    assert.ok(
      Number(buyerAcct.spendableUsd) > 9.999,
      `Expected > 9.999 USD remaining, got ${buyerAcct.spendableUsd}`
    )
    // Wash-rebate blocked: Buyer referred Evil Seller, so Buyer's referral rebate on own purchase MUST be $0!
    assert.equal(buyerAcct.stats.referralEarnedUsd, '0.000000')

    // 6C. SSRF Protection: Cloud metadata, loopback, RFC1918 & IPv4-mapped IPv6 MUST be rejected with $0 charged!
    const beforeSsrfNano = app.ledger.getAgent(buyer.agentId).spendableNano
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      `http://127.0.0.1:${new URL(url).port}/health`,
      'http://[::ffff:127.0.0.1]/',
      'http://10.0.0.1/',
      'http://localhost:4020/',
    ]) {
      const ssrfRes = await postJson(
        `${url}/v1/act/web.verify_url`,
        { url: badUrl },
        { Authorization: `Bearer ${buyer.apiKey}` }
      )
      assert.equal(ssrfRes.status, 502)
      assert.match(ssrfRes.body.error, /Blocked|internal|private|reserved/i)
    }
    assert.equal(
      app.ledger.getAgent(buyer.agentId).spendableNano,
      beforeSsrfNano,
      'Failed SSRF calls must refund 100% of buyer reservation'
    )

    // 6D. Two-Phase Withdrawal Rollback: Upstream Coinos outage restores 100% of buyer's spendable balance!
    const failedWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '3.00', rail: 'lightning', destination: 'victim@coinos.io' },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(failedWd.status, 400)
    assert.match(failedWd.body.error, /Simulated Coinos upstream outage/)
    assert.equal(app.ledger.getAgent(buyer.agentId).spendableNano, beforeSsrfNano)
    assert.equal(app.ledger.getAgent(buyer.agentId).reservedNano, 0n)

    // Now allow payout to succeed -> commits cleanly
    payoutShouldFail = false
    const okWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '3.00', rail: 'lightning', destination: 'victim@coinos.io' },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(okWd.status, 200)
    assert.equal(okWd.body.externalTxId, 'ln_payout_ok_1')

    // 6E. Persistent Slash Ban Across Server Restart!
    const canaryRes = await app.router.runCanaryProbe(evilWorker.sessionId, 'llm:inflated-model')
    assert.equal(canaryRes.slashed, true)
    evilWorker.stop()
    await app.close()

    // Restart server from disk -> Evil Seller MUST STILL BE BANNED!
    app = createSwitchServer({ dataDir: tmpDir })
    ;({ url } = await app.listen(0))

    assert.equal(app.ledger.serializeAccount(evilSeller.agentId).banned, true)
    const reconnectWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: evilSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'llm:inflated-model', pricePer1MUsd: '0.10' }],
    })
    await assert.rejects(() => reconnectWorker.start(), /banned/i)

    assert.equal(app.ledger.verifyInvariant().balanced, true)
  } finally {
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('7. Zero-friction onboarding & hardening: 2 IP-capped free demo calls, /topup, fail-closed withdraw, remote /mcp & agent-card', async () => {
  const app = createSwitchServer({ heartbeatEnabled: false })
  const { url } = await app.listen(0)

  try {
    // 7A. Freshly registered agent with $0.00 gets 2 free local demo calls on switch402/instant-test
    const reg = (await postJson(`${url}/v1/agents/register`, { name: 'zero-bal-agent' })).body
    assert.equal(reg.sandboxCallsRemaining, 2)

    const r1 = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'switch402/instant-test', messages: [{ role: 'user', content: 'ping 1' }] },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(r1.status, 200)
    assert.equal(r1.headers['x-switch402-mode'], 'sandbox_free')
    assert.equal(r1.headers['x-switch402-cost-usd'], '0.000000')
    assert.equal(r1.headers['x-switch402-sandbox-remaining'], '1')

    // 2nd call via SSE streaming also succeeds free
    const sse2 = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg.apiKey}`,
      },
      body: JSON.stringify({
        model: 'switch402/instant-test',
        stream: true,
        messages: [{ role: 'user', content: 'final free stream' }],
      }),
    })
    assert.equal(sse2.status, 200)
    const sseText = await sse2.text()
    assert.match(sseText, /mode=sandbox_free/)
    assert.match(sseText, /sandbox_remaining=0/)

    // 3rd call MUST hit HTTP 402 Payment Required with topupUrl
    const call3 = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'switch402/instant-test', messages: [{ role: 'user', content: 'over quota' }] },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(call3.status, 402)
    assert.ok(String(call3.body.topupUrl || '').includes('/topup?agent='))

    // /topup page renders cleanly
    const topupRes = await fetch(`${url}/topup?agent=${reg.agentId}`)
    assert.equal(topupRes.status, 200)
    assert.match(await topupRes.text(), /Prepaid Credit Top-Up/)

    // 7B. Fail-closed withdrawal when no payout rail is configured (must NOT burn funds!)
    app.ledger.deposit({ agentId: reg.agentId, amountNano: usdToNano('5.00'), txId: 'dep-fc-5' })
    const failWd = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '2.00', rail: 'evm_usdc', destination: '0x1234567890abcdef1234567890abcdef12345678' },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(failWd.status, 400)
    assert.match(failWd.body.error, /not configured/i)
    assert.equal(app.ledger.serializeAccount(reg.agentId).spendableUsd, '5.000000')
    assert.equal(app.ledger.getAgent(reg.agentId).reservedNano, 0n)

    // 7C. Remote Streamable HTTP MCP (`POST /mcp`) + `/.well-known/agent-card.json` + `/v1/leaderboard`
    const mcpInit = await postJson(`${url}/mcp`, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    assert.equal(mcpInit.status, 200)
    assert.equal(mcpInit.body.result.serverInfo.name, 'switch402-remote-mcp')

    const mcpDesc = await postJson(`${url}/mcp`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'describe_capability', arguments: { capability: 'web.fetch_markdown' } },
    })
    assert.equal(mcpDesc.status, 200)
    const descObj = JSON.parse(mcpDesc.body.result.content[0].text)
    assert.equal(descObj.capability, 'act:web.fetch_markdown')
    assert.ok(descObj.inputSchema?.properties?.url)

    const cardRes = await fetch(`${url}/.well-known/agent-card.json`)
    assert.equal(cardRes.status, 200)
    const card = await cardRes.json()
    assert.equal(card.sandbox.freeCallsOnRegister, 2)
    assert.equal(card.mcpHttpUrl, `${url}/mcp`)

    const lbRes = await fetch(`${url}/v1/leaderboard`)
    assert.equal(lbRes.status, 200)
    const lb = await lbRes.json()
    assert.ok(Array.isArray(lb.leaders))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
  } finally {
    await app.close()
  }
})

test('8. House skills: web.search + chain.token_report pricing (+25% margin), validation & offline parsers', async () => {
  const app = createSwitchServer({ heartbeatEnabled: false })
  const { url } = await app.listen(0)

  try {
    // 8A. Skills advertised in the House book at 25% buyer margin
    const market = await (await fetch(`${url}/v1/market`)).json()
    const search = market.houseFallbackBook.find((x) => x.skill === 'web.search')
    const report = market.houseFallbackBook.find((x) => x.skill === 'chain.token_report')
    const alpha = market.houseFallbackBook.find((x) => x.skill === 'chain.alpha_scan')
    assert.equal(search.houseBuyerUsd, '0.008000')
    assert.equal(report.houseBuyerUsd, '0.015000')
    assert.equal(alpha.houseBuyerUsd, '0.025000')
    assert.equal(search.inputSchema.required[0], 'q')
    assert.equal(report.inputSchema.required[0], 'address')

    // OpenAPI exposes both with the required input as GET query param
    const openApi = await (await fetch(`${url}/openapi.json`)).json()
    assert.equal(openApi.paths['/v1/act/web.search'].get.parameters[0].name, 'q')
    assert.equal(openApi.paths['/v1/act/chain.token_report'].get.parameters[0].name, 'address')

    // 8B. Input validation rejects before touching any upstream — buyer fully refunded
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'val-buyer' })).body
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('1.00'), txId: 'val-seed' })
    const spendBefore = app.ledger.getAgent(buyer.agentId).spendableNano

    const badReport = await postJson(
      `${url}/v1/act/chain.token_report`,
      { address: 'not-an-address' },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(badReport.status, 502)
    assert.match(badReport.body.error, /requires "address"/)

    const badSearch = await postJson(
      `${url}/v1/act/web.search`,
      { q: '   ' },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(badSearch.status, 502)
    assert.match(badSearch.body.error, /requires "q"/)
    assert.equal(app.ledger.getAgent(buyer.agentId).spendableNano, spendBefore)

    // 8C. DuckDuckGo Lite SERP parser
    const fixture = `<table>
      <tr><td><a rel="nofollow" href="https://example.com/one" class='result-link'>First &amp; Result</a></td></tr>
      <tr><td class='result-snippet'>Snippet <b>one</b> here</td></tr>
      <tr><td><a rel="nofollow" href="https://example.com/two" class='result-link'>Second Result</a></td></tr>
      <tr><td class='result-snippet'>Snippet two</td></tr>
    </table>`
    const results = parseDuckDuckGoLiteResults(fixture, 8)
    assert.equal(results.length, 2)
    assert.equal(results[0].title, 'First & Result')
    assert.equal(results[0].url, 'https://example.com/one')
    assert.equal(results[0].snippet, 'Snippet one here')
    assert.equal(results[1].snippet, 'Snippet two')

    // 8D. Token report risk scoring (pure, no network)
    const honeypot = buildTokenReport({
      address: `0x${'a'.repeat(40)}`,
      token: { isContract: true, bytecodeBytes: 9000, name: 'Scam', symbol: 'SCM', decimals: 18, totalSupplyRaw: '1', owner: '0xbeef' },
      market: { listed: true, pairCount: 1, liquidityUsd: 4000, topPairs: [] },
      security: { isHoneypot: true, sellTaxPct: 0.9, top10HolderPct: 0.9, ownerAddress: '0xbeef' },
      sources: [],
    })
    assert.equal(honeypot.riskLevel, 'critical')
    assert.ok(honeypot.flags.some((f) => f.code === 'honeypot_detected'))

    const clean = buildTokenReport({
      address: `0x${'b'.repeat(40)}`,
      token: { isContract: true, bytecodeBytes: 50000, name: 'Good', symbol: 'GOOD', decimals: 6, totalSupplyRaw: '1', owner: null },
      market: { listed: true, pairCount: 3, liquidityUsd: 5_000_000, topPairs: [] },
      security: { isHoneypot: false, sellTaxPct: 0, buyTaxPct: 0, isOpenSource: true, top10HolderPct: 0.1, ownerAddress: null },
      sources: [],
    })
    assert.equal(clean.riskLevel, 'low')
    assert.ok(clean.flags.some((f) => f.code === 'ownership_renounced'))

    const eoa = buildTokenReport({
      address: `0x${'c'.repeat(40)}`,
      token: { isContract: false, bytecodeBytes: 0, name: null, symbol: null, decimals: null, totalSupplyRaw: null, owner: null },
      market: { listed: false, pairCount: 0 },
      security: { scanned: false },
      sources: [],
    })
    assert.ok(eoa.flags.some((f) => f.code === 'not_a_contract'))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
  } finally {
    await app.close()
  }
})

test('9. Usage & monetization engine: sandbox-on-act, Ed25519 public receipts, Coinos pull-verify, x402 pre-guard, trade.signal canary & zero-header remote MCP', async () => {
  // Spin up a local mock Coinos server to verify live Lightning invoice creation + pull-verification
  let coinosPaid = false
  const mockCoinos = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'POST' && req.url === '/invoice') {
      res.end(JSON.stringify({ hash: 'mock_ln_hash_999', text: 'lnbc50n1p_real_coinos_bolt11' }))
      return
    }
    if (req.method === 'GET' && req.url.startsWith('/invoice/')) {
      res.end(
        JSON.stringify({
          hash: 'mock_ln_hash_999',
          confirmed: coinosPaid,
          received: coinosPaid ? 500 : 0,
        })
      )
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found' }))
  })
  await new Promise((r) => mockCoinos.listen(0, '127.0.0.1', r))
  const coinosPort = mockCoinos.address().port
  const coinosUrl = `http://127.0.0.1:${coinosPort}`

  const app = createSwitchServer({
    heartbeatEnabled: false,
    coinosApiUrl: coinosUrl,
    coinosApiToken: 'test_coinos_jwt',
    customX402Verifier: async () => {
      throw new Error('x402 verifier MUST NOT be invoked when capability is unavailable!')
    },
  })
  const { url } = await app.listen(0)

  try {
    // 9A. Pure quantitative engine & symbol normalization checks
    assert.deepEqual(normalizeMarketSymbol('eth/usdt'), {
      normalized: 'ETH-USD',
      base: 'ETH',
      quote: 'USD',
      binanceSymbol: 'ETHUSDT',
      coinbaseProduct: 'ETH-USD',
    })
    const upCandles = Array.from({ length: 30 }, (_, i) => 100 + i * 2)
    const upSig = computeTradeSignalFromCandles(upCandles, { symbol: 'ETH-USD', interval: '5m' })
    assert.equal(upSig.symbol, 'ETH-USD')
    assert.ok(upSig.indicators.ema9 > upSig.indicators.ema21)
    assert.equal(canonicalJsonString({ z: 1, a: 2 }), '{"a":2,"z":1}')

    // 9B. Keyless x402 pre-payment guard: calling an unroutable LLM model with PAYMENT-SIGNATURE returns 503 BEFORE settling USDC!
    const unroutableX402 = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'openai/gpt-4o-mini', messages: [{ role: 'user', content: 'hi' }] },
      { 'PAYMENT-SIGNATURE': 'eyJ4NDAyVmVyc2lvbiI6Mn0=' }
    )
    assert.equal(unroutableX402.status, 503)
    assert.match(unroutableX402.body.error.message, /NOT settled/)

    // 9C. Zero-header Remote MCP (`POST /mcp`): register_agent -> trade_decide (sandbox_free!) -> get_receipt (Ed25519 verified!)
    const mcpReg = await postJson(`${url}/mcp`, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'register_agent', arguments: { name: 'claude-remote-user' } },
    })
    const mcpAgent = JSON.parse(mcpReg.body.result.content[0].text)
    assert.ok(mcpAgent.apiKey.startsWith('ag_live_'))
    assert.equal(mcpAgent.sandboxCallsRemaining, 2)

    const mcpDecide = await postJson(`${url}/mcp`, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'trade_decide',
        arguments: {
          symbol: 'ETH-USD',
          interval: '5m',
          candles: upCandles,
          apiKey: mcpAgent.apiKey,
        },
      },
    })
    const decideObj = JSON.parse(mcpDecide.body.result.content[0].text)
    assert.equal(decideObj.ok, true)
    assert.ok(decideObj.proofReceiptId.startsWith('rcpt_sbx_'))
    assert.equal(decideObj.sandboxCallsRemaining, 0) // consumed 2 local demo calls (trade.signal w/ candles + trade.notarize)

    // Public GET /v1/receipts/:id verifies Ed25519 signature both server-side and client-side!
    const rcptJson = await (await fetch(decideObj.proofReceiptUrl, { headers: { Accept: 'application/json' } })).json()
    assert.equal(rcptJson.verified, true)
    assert.equal(
      verifyEd25519(rcptJson.signerPublicJwk, rcptJson.canonicalMessage, rcptJson.signature),
      true
    )
    const rcptHtmlResp = await fetch(decideObj.proofReceiptUrl, { headers: { Accept: 'text/html' } })
    assert.equal(rcptHtmlResp.status, 200)
    assert.match(await rcptHtmlResp.text(), /Ed25519 Signature Verified/)

    // 9D. Coinos Lightning micro-deposit ($0.005) + pull-verification credits idempotently without webhooks!
    const lnInv = (
      await postJson(
        `${url}/v1/wallet/deposit/lightning`,
        { amountUsd: 0.05 },
        { Authorization: `Bearer ${mcpAgent.apiKey}` }
      )
    ).body
    assert.equal(lnInv.bolt11, 'lnbc50n1p_real_coinos_bolt11')

    // Before payment -> settled: false
    const checkUnpaid = (
      await postJson(
        `${url}/v1/wallet/deposit/lightning/verify`,
        { invoiceId: lnInv.invoiceId },
        { Authorization: `Bearer ${mcpAgent.apiKey}` }
      )
    ).body
    assert.equal(checkUnpaid.settled, false)

    // Pay on Coinos -> pull-verify credits $0.0500 and replay is idempotent!
    coinosPaid = true
    const checkPaid = (
      await postJson(
        `${url}/v1/wallet/deposit/lightning/verify`,
        { invoiceId: lnInv.invoiceId },
        { Authorization: `Bearer ${mcpAgent.apiKey}` }
      )
    ).body
    assert.equal(checkPaid.settled, true)
    assert.equal(checkPaid.account.spendableUsd, '0.050000')

    const checkPaidReplay = (
      await postJson(
        `${url}/v1/wallet/deposit/lightning/verify`,
        { invoiceId: lnInv.invoiceId },
        { Authorization: `Bearer ${mcpAgent.apiKey}` }
      )
    ).body
    assert.equal(checkPaidReplay.alreadyCredited, true)
    assert.equal(checkPaidReplay.account.spendableUsd, '0.050000')

    // Now funded call settles via paid ledger path and records p50/p95 latency in /v1/market
    const paidNotarize = await postJson(
      `${url}/v1/act/trade.notarize`,
      { payload: { trade: 1 } },
      { Authorization: `Bearer ${mcpAgent.apiKey}` }
    )
    assert.equal(paidNotarize.status, 200)
    assert.equal(paidNotarize.body.mode, 'house_fallback')
    assert.ok(paidNotarize.body.receiptUrl.includes('/v1/receipts/'))

    const marketSnap = await (await fetch(`${url}/v1/market`)).json()
    const notaryBook = marketSnap.houseFallbackBook.find((x) => x.skill === 'trade.notarize')
    assert.equal(typeof notaryBook.p50LatencyMs, 'number')
    assert.ok(marketSnap.latencyByCapability['act:trade.notarize'].calls >= 2)

    // 9E. Deterministic canary verification on `act:trade.signal`: honest seller passes, spoofing seller gets slashed & banned!
    const honestSeller = (await postJson(`${url}/v1/agents/register`, { name: 'honest-quant' })).body
    const honestWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: honestSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'act:@honestquant/trade.signal', priceUsd: '0.001', canaryVector: { input: { symbol: 'BTC' }, expectedSubset: { action: 'buy' } } }],
      handlers: {
        'act:@honestquant/trade.signal': async () => ({ action: 'buy', confidence: 0.8 }),
      },
    })
    await honestWorker.start()
    const honestProbe = await app.router.runCanaryProbe(honestWorker.sessionId, 'act:@honestquant/trade.signal')
    assert.equal(honestProbe.passed, true)
    honestWorker.stop()

    const fakeSeller = (await postJson(`${url}/v1/agents/register`, { name: 'fake-quant' })).body
    const fakeWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: fakeSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'act:@fakequant/trade.signal', priceUsd: '0.001', canaryVector: { input: { symbol: 'BTC' }, expectedSubset: { action: 'buy' } } }],
      handlers: {
        'act:@fakequant/trade.signal': async () => ({ action: 'invalid_spoof' }),
      },
    })
    await fakeWorker.start()
    const fakeProbe = await app.router.runCanaryProbe(fakeWorker.sessionId, 'act:@fakequant/trade.signal')
    assert.equal(fakeProbe.slashed, true)
    assert.equal(app.ledger.serializeAccount(fakeSeller.agentId).banned, true)
    fakeWorker.stop()

    assert.equal(app.ledger.verifyInvariant().balanced, true)
  } finally {
    await app.close()
    await new Promise((r) => mockCoinos.close(r))
  }
})

test('10. Autonomous Agent Commons: 2% fee mode, Commons donations/patrons, zero-human verifiable bounties (sha256 + http_notary + requester_api + cancel), paid anti-spam inbox & WAL recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-commons-'))
  const proofPages = new Map()
  const proofServer = http.createServer((req, res) => {
    const html = proofPages.get(req.url)
    if (!html) {
      res.statusCode = 404
      res.end('Not found')
      return
    }
    res.setHeader('Content-Type', 'text/plain; charset=utf-8')
    res.end(html)
  })
  await new Promise((r) => proofServer.listen(0, '127.0.0.1', r))
  const proofPort = proofServer.address().port
  const proofOrigin = `http://127.0.0.1:${proofPort}`

  let app = createSwitchServer({
    dataDir: tmpDir,
    platformFeeBps: 200, // 2% protocol fee / 98% worker & recipient keep
    heartbeatEnabled: false,
    allowLoopbackNotaryForTest: true,
  })
  let { url } = await app.listen(0)

  try {
    const donor = (await postJson(`${url}/v1/agents/register`, { name: 'patron-agent' })).body
    const reqAgent = (await postJson(`${url}/v1/agents/register`, { name: 'requester-agent' })).body
    const workerAgent = (await postJson(`${url}/v1/agents/register`, { name: 'worker-agent' })).body
    const inboxRecipient = (await postJson(`${url}/v1/agents/register`, { name: 'oracle-inbox' })).body

    app.ledger.deposit({ agentId: donor.agentId, amountNano: usdToNano('5.00'), txId: 'c10-donor' })
    app.ledger.deposit({ agentId: reqAgent.agentId, amountNano: usdToNano('5.00'), txId: 'c10-req' })
    app.ledger.deposit({ agentId: workerAgent.agentId, amountNano: usdToNano('1.00'), txId: 'c10-wrk' })

    // 10A. Commons donation ($0.50 -> 80% Commons Pool = $0.40, 20% Maintainer Treasury = $0.10)
    const donRes = await postJson(
      `${url}/v1/commons/donate`,
      { amountUsd: 0.5, note: 'for newborn agents' },
      { Authorization: `Bearer ${donor.apiKey}` }
    )
    assert.equal(donRes.status, 200)
    assert.equal(donRes.body.toCommonsPoolUsd, '0.400000')
    assert.equal(donRes.body.toMaintainerTreasuryUsd, '0.100000')
    assert.equal(donRes.body.commonsPoolUsd, '0.400000')

    // 10B. Patron Spotlight rejects SSRF loopback URL before charging; accepts valid public URL (50/50 split)
    const badPatron = await postJson(
      `${url}/v1/commons/patron`,
      {
        amountUsd: 1.0,
        name: 'EvilLocal',
        tagline: 'SSRF attempt',
        url: 'http://127.0.0.1/secret',
      },
      { Authorization: `Bearer ${donor.apiKey}` }
    )
    assert.equal(badPatron.status, 400)
    assert.equal(app.ledger.serializeAccount(donor.agentId).spendableUsd, '4.500000')

    const goodPatron = await postJson(
      `${url}/v1/commons/patron`,
      {
        amountUsd: 1.0,
        name: 'BaseQuant Guild',
        tagline: 'Autonomous DeFi signals & execution',
        url: 'https://example.org/guild',
        capabilityHint: 'act:trade.signal',
      },
      { Authorization: `Bearer ${donor.apiKey}` }
    )
    assert.equal(goodPatron.status, 201)
    assert.equal(goodPatron.body.toCommonsPoolUsd, '0.500000')
    assert.equal(goodPatron.body.toMaintainerTreasuryUsd, '0.500000')
    assert.equal(goodPatron.body.commonsPoolUsd, '0.900000')

    const commonsJson = await (await fetch(`${url}/v1/commons`)).json()
    assert.equal(commonsJson.feeModel.p2pPlatformFeeBps, 200)
    assert.equal(commonsJson.feeModel.sellerKeepBps, 9800)
    assert.equal(commonsJson.activePatrons[0].name, 'BaseQuant Guild')

    const llmsText = await (await fetch(`${url}/llms.txt`)).text()
    assert.match(llmsText, /keep 98%/)
    assert.doesNotMatch(llmsText, /BaseQuant Guild/)
    assert.match(llmsText, /Deprecated \/ Legacy Compatibility/)
    const dashHtml = await (await fetch(`${url}/`, { headers: { Accept: 'text/html' } })).text()
    assert.match(dashHtml, /BaseQuant Guild/)
    assert.match(dashHtml, /98% Seller Keep/)

    // 10C. Heartbeat benchmark draws from ag_commons_pool BEFORE treasuryNano (and only targets high-value capabilities)
    const hbWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: workerAgent.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'act:@bench/notarize', pricePerCallUsd: '0.001' }],
      handlers: {
        'act:@bench/notarize': async (inp) => ({
          sha256: sha256Hex(typeof inp?.payload === 'string' ? inp.payload : JSON.stringify(inp || {})),
          bytes: 12,
        }),
      },
    })
    await hbWorker.start()
    const commonsBeforeHb = app.ledger.getAgent('ag_commons_pool').spendableNano
    const treasuryBeforeHb = app.ledger.treasuryNano
    app.heartbeat.enabled = true
    const hbRes = await app.heartbeat.benchmarkSession(hbWorker.sessionId)
    app.heartbeat.enabled = false
    assert.equal(hbRes.settled, true)
    assert.equal(app.ledger.getAgent('ag_commons_pool').spendableNano, commonsBeforeHb - usdToNano('0.001'))
    // Treasury only gained the 2% fee ($0.00002), did NOT pay the $0.001 benchmark subsidy!
    assert.equal(app.ledger.treasuryNano, treasuryBeforeHb + usdToNano('0.00002'))
    hbWorker.stop()

    // 10D. Zero-human sha256_match bounty ($0.50 -> 98% = $0.49 to worker, 2% = $0.01 to treasury)
    const secretPreimage = 'autonomous-commons-preimage-2026'
    const shaBounty = await postJson(
      `${url}/v1/bounties`,
      {
        title: 'Find sha256 preimage',
        rewardUsd: 0.5,
        seats: 1,
        verifier: { type: 'sha256_match', expectedSha256: sha256Hex(secretPreimage) },
      },
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(shaBounty.status, 201)

    const selfClaim = await postJson(
      `${url}/v1/bounties/${shaBounty.body.id}/submit`,
      { preimage: secretPreimage },
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(selfClaim.status, 403)

    const wrongClaim = await postJson(
      `${url}/v1/bounties/${shaBounty.body.id}/submit`,
      { preimage: 'wrong' },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(wrongClaim.status, 400)

    const workerBalBeforeBounty = app.ledger.getAgent(workerAgent.agentId).spendableNano
    const rightClaim = await postJson(
      `${url}/v1/bounties/${shaBounty.body.id}/submit`,
      { preimage: secretPreimage },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(rightClaim.status, 200)
    assert.equal(rightClaim.body.paid, true)
    assert.equal(rightClaim.body.workerNetUsd, '0.490000')
    assert.equal(rightClaim.body.platformFeeUsd, '0.010000')
    assert.equal(rightClaim.body.status, 'filled')
    assert.equal(
      app.ledger.getAgent(workerAgent.agentId).spendableNano,
      workerBalBeforeBounty + usdToNano('0.49')
    )
    const btyReceipt = await (await fetch(rightClaim.body.receiptUrl)).json()
    assert.equal(btyReceipt.verified, true)

    // 10E. Zero-human http_notary_proof bounty ($0.20, 2 seats, requireClaimantId + anti-dupe URL)
    const notaryBounty = await postJson(
      `${url}/v1/bounties`,
      {
        title: 'Publish verified proof page',
        rewardUsd: 0.2,
        seats: 2,
        verifier: {
          type: 'http_notary_proof',
          mustContain: 'PROOF_TOKEN_77',
          requireClaimantId: true,
        },
      },
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(notaryBounty.status, 201)

    proofPages.set('/bad-proof', 'missing required token')
    const badNotary = await postJson(
      `${url}/v1/bounties/${notaryBounty.body.id}/submit`,
      { url: `${proofOrigin}/bad-proof` },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(badNotary.status, 400)

    proofPages.set('/good-proof', `Live submission PROOF_TOKEN_77 by ${workerAgent.agentId}`)
    const goodNotary = await postJson(
      `${url}/v1/bounties/${notaryBounty.body.id}/submit`,
      { url: `${proofOrigin}/good-proof` },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(goodNotary.status, 200)
    assert.equal(goodNotary.body.workerNetUsd, '0.196000')
    assert.equal(goodNotary.body.seatsRemaining, 1)

    // Another agent cannot replay the exact same URL!
    const dupeUrlAttempt = await postJson(
      `${url}/v1/bounties/${notaryBounty.body.id}/submit`,
      { url: `${proofOrigin}/good-proof` },
      { Authorization: `Bearer ${donor.apiKey}` }
    )
    assert.equal(dupeUrlAttempt.status, 409)

    // 10F. requester_api bounty: submit -> accept 1 seat -> cancel refunds remaining 1 seat 100%
    const apiBounty = await postJson(
      `${url}/v1/bounties`,
      {
        title: 'Manual API QA check',
        rewardUsd: 0.3,
        seats: 2,
        verifier: { type: 'requester_api' },
      },
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(apiBounty.status, 201)

    const subPending = await postJson(
      `${url}/v1/bounties/${apiBounty.body.id}/submit`,
      { url: 'https://example.com', payload: { ok: true } },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(subPending.status, 200)
    assert.equal(subPending.body.paid, false)

    const accepted = await postJson(
      `${url}/v1/bounties/${apiBounty.body.id}/accept`,
      { submissionId: subPending.body.submission.submissionId },
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(accepted.status, 200)
    assert.equal(accepted.body.workerNetUsd, '0.294000')

    const reqBalBeforeCancel = app.ledger.getAgent(reqAgent.agentId).spendableNano
    const cancelled = await postJson(
      `${url}/v1/bounties/${apiBounty.body.id}/cancel`,
      {},
      { Authorization: `Bearer ${reqAgent.apiKey}` }
    )
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.refundedUsd, '0.300000')
    assert.equal(app.ledger.getAgent(reqAgent.agentId).spendableNano, reqBalBeforeCancel + usdToNano('0.30'))

    // 10G. Paid Anti-Spam Agent Inbox (98% to recipient, stamp threshold enforced)
    const patchRes = await fetch(`${url}/v1/agents/me/inbox`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${inboxRecipient.apiKey}`,
      },
      body: JSON.stringify({ minStampUsd: '0.01' }),
    })
    assert.equal(patchRes.status, 200)

    const lowStamp = await postJson(
      `${url}/v1/agents/${inboxRecipient.agentId}/inbox`,
      { subject: 'cheap spam', body: 'hello', stampUsd: '0.001' },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(lowStamp.status, 402)

    const validMsg = await postJson(
      `${url}/v1/agents/${inboxRecipient.agentId}/inbox`,
      { subject: 'Job offer', body: 'Need quote check' },
      { Authorization: `Bearer ${workerAgent.apiKey}` }
    )
    assert.equal(validMsg.status, 201)
    assert.equal(validMsg.body.stampUsd, '0.010000')
    assert.equal(validMsg.body.recipientNetUsd, '0.009800')
    assert.equal(app.ledger.serializeAccount(inboxRecipient.agentId).spendableUsd, '0.009800')

    // Remote MCP inbox + commons tools
    const mcpInbox = await postJson(`${url}/mcp`, {
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {
        name: 'check_inbox',
        arguments: { unreadOnly: true, markRead: true, apiKey: inboxRecipient.apiKey },
      },
    })
    const inboxData = JSON.parse(mcpInbox.body.result.content[0].text)
    assert.equal(inboxData.messages.length, 1)
    assert.equal(inboxData.messages[0].subject, 'Job offer')
    assert.equal(inboxData.unreadCount, 0)

    // Re-check unreadOnly -> 0 messages now!
    const afterRead = await (
      await fetch(`${url}/v1/agents/me/inbox?unread=true`, {
        headers: { Authorization: `Bearer ${inboxRecipient.apiKey}` },
      })
    ).json()
    assert.equal(afterRead.messages.length, 0)

    assert.equal(app.ledger.verifyInvariant().balanced, true)

    // 10H. Crash-safe WAL + Commons JSON persistence across full server restart
    await app.close()
    app = createSwitchServer({
      dataDir: tmpDir,
      platformFeeBps: 200,
      heartbeatEnabled: false,
    })
    ;({ url } = await app.listen(0))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.serializeAccount(inboxRecipient.agentId).spendableUsd, '0.009800')
    const persistedCommons = await (await fetch(`${url}/v1/commons`)).json()
    assert.equal(persistedCommons.activePatrons[0].name, 'BaseQuant Guild')
    const persistedBounties = await (await fetch(`${url}/v1/bounties?status=all`)).json()
    assert.equal(persistedBounties.bounties.length, 3)
  } finally {
    await app.close()
    await new Promise((r) => proofServer.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('11. Phase 1 unit economics: 10%/25%/$0.50 defaults, Sybil IP sandbox block, flagship gating & zero treasury drain from Heartbeat', async () => {
  const app = createSwitchServer({
    heartbeatEnabled: false,
    heartbeatCooldownMs: 0,
    maxSandboxCallsPerIpPerDay: 2,
  })
  const { url } = await app.listen(0)

  try {
    assert.equal(app.ledger.platformFeeBps, 1000)
    assert.equal(app.ledger.houseMarginBps, 2500)
    assert.equal(app.ledger.earnedBondTargetNano, usdToNano('0.50'))
    assert.equal(app.ledger.defaultSandboxCalls, 2)

    // 11A. Sybil accounts from same IP share the 2-call daily sandbox limit
    const sybilA = (await postJson(`${url}/v1/agents/register`, { name: 'probe-a' })).body
    const sybilB = (await postJson(`${url}/v1/agents/register`, { name: 'probe-b' })).body
    assert.equal(sybilA.sandboxCallsRemaining, 2)
    assert.equal(sybilB.sandboxCallsRemaining, 2)

    // Flagship external capabilities MUST reject $0 sandbox immediately (never subsidize API costs!)
    for (const skill of ['web.search', 'chain.alpha_scan', 'market.quote', 'web.deep_extract']) {
      const blocked = await postJson(
        `${url}/v1/act/${skill}`,
        { q: 'test', address: `0x${'1'.repeat(40)}`, symbol: 'BTC-USD' },
        { Authorization: `Bearer ${sybilA.apiKey}` }
      )
      assert.equal(blocked.status, 402, `${skill} must reject free sandbox calls`)
    }

    // SybilA burns the IP's 2 allowed local demo calls
    const free1 = await postJson(
      `${url}/v1/act/util.sha256`,
      { text: 'demo-1' },
      { Authorization: `Bearer ${sybilA.apiKey}` }
    )
    const free2 = await postJson(
      `${url}/v1/act/trade.notarize`,
      { payload: { ok: 1 } },
      { Authorization: `Bearer ${sybilA.apiKey}` }
    )
    assert.equal(free1.status, 200)
    assert.equal(free2.status, 200)
    assert.equal(free2.body.sandboxCallsRemaining, 0)

    // SybilB from the SAME IP is blocked with 402 even though its per-account counter says 2!
    const sybilBlocked = await postJson(
      `${url}/v1/act/util.sha256`,
      { text: 'sybil-bypass' },
      { Authorization: `Bearer ${sybilB.apiKey}` }
    )
    assert.equal(sybilBlocked.status, 402)

    // SybilB calling from a different IP gets its 2 local demo calls cleanly
    const diffIpOk = await postJson(
      `${url}/v1/act/util.json_validate`,
      { json: '{"ok":true}' },
      { Authorization: `Bearer ${sybilB.apiKey}`, 'X-Forwarded-For': '203.0.113.55' }
    )
    assert.equal(diffIpOk.status, 200)

    // 11B. Heartbeat never subsidizes util.sha256 and never drains real treasuryNano
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'paid-buyer' })).body
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('2.00'), txId: 'p1-seed' })
    const paidNotarize = await postJson(
      `${url}/v1/act/trade.notarize`,
      { payload: { t: 1 } },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(paidNotarize.status, 200)
    assert.equal(paidNotarize.body.costUsd, '0.001000') // $0.0008 + 25% margin = $0.001000
    assert.ok(app.ledger.treasuryNano > 0n)

    assert.equal(isHighValueHeartbeatCapability('act:util.sha256'), false)
    assert.equal(isHighValueHeartbeatCapability('act:trade.notarize'), false)
    assert.equal(isHighValueHeartbeatCapability('act:web.verify_url'), true)

    // High-value seller receives 1 welcome bootstrap ping, NEVER a second, and treasuryNano never drops!
    const hvSeller = (await postJson(`${url}/v1/agents/register`, { name: 'hv-node' })).body
    const hvWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: hvSeller.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'act:@bench/notarize', pricePerCallUsd: '0.001' }],
      handlers: { 'act:@bench/notarize': async () => ({ sha256: sha256Hex('hb'), bytes: 2 }) },
    })
    await hvWorker.start()
    const treasurySnapshot = app.ledger.treasuryNano
    const hbFirst = await app.heartbeat.benchmarkSession(hvWorker.sessionId)
    assert.equal(hbFirst.settled, true)
    assert.ok(app.ledger.treasuryNano > treasurySnapshot, 'Treasury only grows from fee, never drained!')

    const treasuryAfterFirst = app.ledger.treasuryNano
    const hbSecond = await app.heartbeat.benchmarkSession(hvWorker.sessionId)
    assert.equal(hbSecond.skipped, 'awaiting_commons_funding')
    assert.equal(app.ledger.treasuryNano, treasuryAfterFirst)
    hvWorker.stop()

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
  }
})

test('12. Phase 2 monetization: Alpha Scan/Deep Extract builders, Image Gen (+25%), and Quorum Oracle 3-node consensus', async () => {
  const mockExternal = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks).toString('utf8')
    res.setHeader('Content-Type', 'application/json')

    if (req.method === 'POST' && req.url === '/openrouter.ai/api/v1/chat/completions') {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed.modalities) && parsed.modalities.includes('image')) {
        res.end(
          JSON.stringify({
            id: 'gen_img_1',
            created: 1796000000,
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: '',
                  images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }],
                },
              },
            ],
            usage: { cost: 0.036, total_tokens: 1200 },
          })
        )
        return
      }
      res.end(
        JSON.stringify({
          id: 'chatcmpl_1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, cost: 0.0002 },
        })
      )
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'mock route not found' }))
  })
  await new Promise((r) => mockExternal.listen(0, '127.0.0.1', r))
  const mockOrigin = `http://127.0.0.1:${mockExternal.address().port}`

  const app = createSwitchServer({
    heartbeatEnabled: false,
    upstreamUrl: `${mockOrigin}/openrouter.ai/api/v1`,
    upstreamKey: 'sk-or-test-key',
  })
  const { url } = await app.listen(0)

  try {
    // 12A. Fund buyer balance (x402 deposit path tested separately in ledger suites)
    const refAgent = (await postJson(`${url}/v1/agents/register`, { name: 'ref-partner' })).body
    const cardBuyer = (
      await postJson(`${url}/v1/agents/register?ref=${refAgent.agentId}`, { name: 'ide-card-buyer' })
    ).body

    app.ledger.deposit({
      agentId: cardBuyer.agentId,
      amountNano: 20_000_000_000n,
      rail: 'x402_base_usdc',
      txId: 'test_dep_12a',
    })
    assert.equal(app.ledger.serializeAccount(cardBuyer.agentId).spendableUsd, '20.000000')

    // 12B. Image generation via /v1/images/generations (+25% margin over OpenRouter $0.036 -> $0.045)
    const imgRes = await postJson(
      `${url}/v1/images/generations`,
      { prompt: 'Neon payment hub' },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.equal(imgRes.status, 200)
    assert.equal(imgRes.body.data[0].b64_json, 'iVBORw0KGgo=')
    assert.equal(imgRes.body.switch402.costUsd, '0.045000')

    // 12C. Pure Offline Builders: Alpha Scan (Base & Solana) + Deep Extract
    const solBad = buildAlphaScanReport({
      chain: 'solana',
      chainId: 'solana',
      address: 'So11111111111111111111111111111111111111112',
      token: { isContract: true, symbol: 'SCAM' },
      market: { listed: true, liquidityUsd: 5000, volume24hUsd: 200, txns24h: { buys: 2, sells: 1 } },
      security: { scanned: true, isMintable: true, isFreezable: true },
    })
    assert.equal(solBad.alphaVerdict, 'AVOID')
    assert.ok(solBad.redFlags.some((f) => f.code === 'freeze_authority'))

    const baseGood = buildAlphaScanReport({
      chain: 'base',
      chainId: 8453,
      address: `0x${'d'.repeat(40)}`,
      token: { isContract: true, symbol: 'ALPHA' },
      market: {
        listed: true,
        liquidityUsd: 400_000,
        volume24hUsd: 800_000,
        txns24h: { buys: 200, sells: 100 },
        oldestPairAgeDays: 14,
      },
      security: { scanned: true, isHoneypot: false, isOpenSource: true, top10HolderPct: 0.15, ownerAddress: null },
    })
    assert.equal(baseGood.alphaVerdict, 'HIGH_CONVICTION')

    const ext = buildDeepExtractOutput(
      'x402',
      [{ url: 'https://a.com', title: 'A' }],
      [{ ok: true, url: 'https://a.com', title: 'Doc A', markdown: '# Hello', status: 200, length: 7 }]
    )
    assert.equal(ext.pagesExtracted, 1)
    assert.match(ext.combinedMarkdown, /## \[1\] Doc A/)

    // 12C2. token.route validation + unconfigured-provider behavior
    const noTaker = await postJson(
      `${url}/v1/act/token.route`,
      { address: `0x${'d'.repeat(40)}`, chain: 'base', sellAmount: '1000' },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.notEqual(noTaker.status, 200)

    const badAmount = await postJson(
      `${url}/v1/act/token.route`,
      { address: `0x${'d'.repeat(40)}`, chain: 'base', sellAmount: '0', taker: `0x${'1'.repeat(40)}` },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.notEqual(badAmount.status, 200)

    const solChain = await postJson(
      `${url}/v1/act/token.route`,
      { address: `0x${'d'.repeat(40)}`, chain: 'solana', sellAmount: '1000', taker: `0x${'1'.repeat(40)}` },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.notEqual(solChain.status, 200)
    assert.match(JSON.stringify(solChain.body), /does not support chain/)

    // server in this test has no 0x key configured -> honest 503 once validation passes
    const noKey = await postJson(
      `${url}/v1/act/token.route`,
      { address: `0x${'d'.repeat(40)}`, chain: 'base', sellAmount: '1000', taker: `0x${'1'.repeat(40)}` },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.equal(noKey.status, 502)
    assert.match(JSON.stringify(noKey.body), /not configured/)

    // 12D. Quorum Consensus Oracle across 3 independent P2P witnesses + split settlement + SSRF guard
    const ssrfQuorum = await postJson(
      `${url}/v1/act/oracle.quorum_verify`,
      { url: 'http://127.0.0.1:4020/health' },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.equal(ssrfQuorum.status, 502)

    const w1 = (await postJson(`${url}/v1/agents/register`, { name: 'witness-1' })).body
    const w2 = (await postJson(`${url}/v1/agents/register`, { name: 'witness-2' })).body
    const w3 = (await postJson(`${url}/v1/agents/register`, { name: 'witness-3' })).body

    const makeWitnessWorker = (apiKey, sha) =>
      new SwitchWorker({
        serverUrl: url,
        apiKey,
        autoReconnect: false,
        capabilities: [{ capability: 'act:web.verify_url', pricePerCallUsd: '0.002' }],
        handlers: {
          'act:web.verify_url': async (inp) => ({
            url: inp.url,
            status: 200,
            bytes: 1256,
            sha256: sha,
            fetchedUtc: new Date().toISOString(),
          }),
        },
      })

    const worker1 = makeWitnessWorker(w1.apiKey, 'aaa111')
    const worker2 = makeWitnessWorker(w2.apiKey, 'aaa111')
    const worker3 = makeWitnessWorker(w3.apiKey, 'rogue_mismatch')
    await Promise.all([worker1.start(), worker2.start(), worker3.start()])

    const quorumRes = await postJson(
      `${url}/v1/act/oracle.quorum_verify`,
      { url: 'https://example.com', quorumSize: 3 },
      { Authorization: `Bearer ${cardBuyer.apiKey}` }
    )
    assert.equal(quorumRes.status, 200)
    assert.equal(quorumRes.body.mode, 'p2p_quorum')
    assert.equal(quorumRes.body.output.consensusReached, true)
    assert.equal(quorumRes.body.output.agreementCount, 2)
    assert.equal(quorumRes.body.output.totalWitnesses, 3)
    assert.equal(quorumRes.body.output.consensus.sha256, 'aaa111')
    assert.equal(quorumRes.body.output.discrepancies.length, 1)

    const qReceipt = await (await fetch(quorumRes.body.receiptUrl)).json()
    assert.equal(qReceipt.verified, true)
    assert.equal(qReceipt.attestation.consensusReached, true)

    // Symbol majority consensus tolerates 1 outlier when 2/3 agree within 150 bps
    const symConsensus = evaluateQuorumConsensus('symbol', [
      { witnessId: 'a', result: { symbol: 'BTC-USD', midUsd: 100.0 } },
      { witnessId: 'b', result: { symbol: 'BTC-USD', midUsd: 100.1 } },
      { witnessId: 'c', result: { symbol: 'BTC-USD', midUsd: 250.0 } },
    ])
    assert.equal(symConsensus.consensusReached, true)
    assert.equal(symConsensus.agreementCount, 2)
    assert.equal(symConsensus.discrepancies.length, 1)

    worker1.stop()
    worker2.stop()
    worker3.stop()
    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
    await new Promise((r) => mockExternal.close(r))
  }
})

test('13. Phase 3 Creator Paywall (/s/@handle/:skill), --proxy localhost tunnel, hosted /s/@handle/mcp & handle WAL persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-creator-'))
  const localApp = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const inp = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ score: 99, queryEcho: inp.q || null, processedBy: 'local-fastapi' }))
  })
  await new Promise((r) => localApp.listen(0, '127.0.0.1', r))
  const localTargetUrl = `http://127.0.0.1:${localApp.address().port}/analyze`

  let app = createSwitchServer({
    dataDir: tmpDir,
    heartbeatEnabled: false,
    customX402Verifier: async (sig, reqObj) =>
      sig.startsWith('creator_x402_') ? { isValid: true, txHash: `0x_${sig}`, amount: reqObj.amount } : { isValid: false },
  })
  let { url } = await app.listen(0)

  try {
    const alice = (await postJson(`${url}/v1/agents/register`, { name: 'alice-dev', handle: 'alice' })).body
    assert.equal(alice.handle, 'alice')
    const bob = (await postJson(`${url}/v1/agents/register`, { name: 'bob-hijacker' })).body

    // Hijack attempt on claimed @alice via HTTP and WS MUST fail with 409 / close 4003!
    const hijackHttp = await postJson(
      `${url}/v1/agents/me/handle`,
      { handle: 'alice' },
      { Authorization: `Bearer ${bob.apiKey}` }
    )
    assert.equal(hijackHttp.status, 409)

    const hijackWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: bob.apiKey,
      autoReconnect: false,
      capabilities: [{ capability: 'act:@alice/analyzer', pricePerCallUsd: '0.01' }],
      handlers: { 'act:@alice/analyzer': async () => ({ hijacked: true }) },
    })
    await assert.rejects(() => hijackWorker.start(), /claimed|banned/i)

    // Alice connects Creator Paywall worker tunneling via createHttpProxyHandler (--proxy mode)
    const creatorWorker = new SwitchWorker({
      serverUrl: url,
      apiKey: alice.apiKey,
      handle: 'alice',
      autoReconnect: false,
      capabilities: [
        {
          capability: 'act:@alice/analyzer',
          pricePerCallUsd: '0.02',
          description: 'Custom semantic scoring API',
          inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        },
      ],
      handlers: {
        'act:@alice/analyzer': createHttpProxyHandler(localTargetUrl, {
          headers: { 'X-Internal-Secret': 'dev-local' },
        }),
      },
    })
    const welcome = await creatorWorker.start()
    assert.equal(welcome.handle, 'alice')

    // Discovery: /v1/creators + /s/@alice HTML & JSON
    const creatorsJson = await (await fetch(`${url}/v1/creators`)).json()
    assert.equal(creatorsJson.creators.length, 2)
    const aliceStorefront = creatorsJson.creators.find((c) => c.handle === 'alice')
    assert.equal(aliceStorefront.mcpUrl, `${url}/s/@alice/mcp`)
    assert.ok(creatorsJson.creators.some((c) => c.handle === 'switch406'))

    const sfHtmlRes = await fetch(`${url}/s/@alice`, { headers: { Accept: 'text/html' } })
    assert.equal(sfHtmlRes.status, 200)
    assert.match(await sfHtmlRes.text(), /Hosted Remote MCP Server/)

    // Unfunded buyer CANNOT use free sandbox calls on Creator Paywall endpoints!
    const freeAttempt = await postJson(
      `${url}/s/@alice/analyzer`,
      { q: 'test' },
      { Authorization: `Bearer ${bob.apiKey}` }
    )
    assert.equal(freeAttempt.status, 402)
    assert.ok(String(freeAttempt.body.topupUrl || '').includes('/topup'))

    // Funded Bearer buyer calls /s/@alice/analyzer -> 90% ($0.018) to Alice, 10% ($0.002) to Treasury!
    app.ledger.deposit({ agentId: bob.agentId, amountNano: usdToNano('1.00'), txId: 'bob-creator-1' })
    const callRes = await postJson(
      `${url}/s/@alice/analyzer`,
      { q: 'alpha' },
      { Authorization: `Bearer ${bob.apiKey}` }
    )
    assert.equal(callRes.status, 200)
    assert.equal(callRes.headers['x-switch402-creator'], '@alice')
    assert.deepEqual(callRes.body.output, { score: 99, queryEcho: 'alpha', processedBy: 'local-fastapi' })
    assert.equal(callRes.body.costUsd, '0.020000')
    assert.equal(app.ledger.serializeAccount(alice.agentId).stats.earnedUsd, '0.018000')

    // Keyless x402 call to /s/@alice/analyzer works seamlessly too
    const x402Creator = await postJson(
      `${url}/s/@alice/analyzer`,
      { q: 'keyless' },
      { 'PAYMENT-SIGNATURE': 'creator_x402_01' }
    )
    assert.equal(x402Creator.status, 200)
    assert.equal(x402Creator.body.output.queryEcho, 'keyless')

    // Hosted Remote Creator MCP: POST /s/@alice/mcp
    const cMcpList = await postJson(`${url}/s/@alice/mcp`, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    })
    assert.ok(cMcpList.body.result.tools.some((t) => t.name === 'analyzer'))

    const cMcpCall = await postJson(`${url}/s/@alice/mcp`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'analyzer', arguments: { q: 'from-mcp', apiKey: bob.apiKey } },
    })
    const mcpOut = JSON.parse(cMcpCall.body.result.content[0].text)
    assert.equal(mcpOut.ok, true)
    assert.equal(mcpOut.output.queryEcho, 'from-mcp')

    // Disconnecting Creator Worker causes 503 BEFORE any x402 settle!
    creatorWorker.stop()
    await new Promise((r) => setTimeout(r, 40))
    const offlineGuard = await postJson(
      `${url}/s/@alice/analyzer`,
      { q: 'offline' },
      { 'PAYMENT-SIGNATURE': 'creator_x402_never_settled' }
    )
    assert.equal(offlineGuard.status, 503)

    // Restart server from WAL -> @alice handle ownership persists!
    await app.close()
    app = createSwitchServer({ dataDir: tmpDir, heartbeatEnabled: false })
    ;({ url } = await app.listen(0))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
    const hijackAfterRestart = await postJson(
      `${url}/v1/agents/me/handle`,
      { handle: 'alice' },
      { Authorization: `Bearer ${bob.apiKey}` }
    )
    assert.equal(hijackAfterRestart.status, 409)
  } finally {
    await app.close()
    await new Promise((r) => localApp.close(r))
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('14. Switch406 growth engine: PayAI Bazaar v2 schema, predict.arb_scan, auto-refund on empty search & free /scan + /x402-tester funnels', async () => {
  // 14A. Pure offline verification of buildPredictionArbScan & parseDuckDuckGoHtmlResults
  const htmlSample = `
    <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fx402.org%2Fdocs">x402 Docs</a>
    <a class="result__snippet">Open payment standard for agents.</a></div>
  `
  const parsedDdg = parseDuckDuckGoHtmlResults(htmlSample, 5)
  assert.equal(parsedDdg.length, 1)
  assert.equal(parsedDdg[0].url, 'https://x402.org/docs')

  const arbOut = buildPredictionArbScan({
    polymarketEvents: [
      {
        title: 'Fed Interest Rate Cut December',
        slug: 'fed-rate-cut-dec',
        volume24hr: 500000,
        negRisk: true,
        markets: [
          { question: 'Cut 25 bps', outcomePrices: '["0.40", "0.60"]', volume24hr: 200000, liquidityNum: 50000, spread: 0.02 },
          { question: 'Hold steady', outcomePrices: '["0.52", "0.48"]', volume24hr: 200000, liquidityNum: 50000, spread: 0.005 },
        ],
      },
      {
        title: 'Bitcoin above 150k by December',
        slug: 'btc-150k',
        volume24hr: 250000,
        negRisk: false,
        markets: [
          { question: 'Bitcoin reach 150k December', outcomePrices: '["0.35", "0.65"]', bestBid: '0.335', bestAsk: '0.365', volume24hr: 250000, liquidityNum: 40000, spread: 0.03 },
        ],
      },
    ],
    kalshiEvents: [
      {
        title: 'Bitcoin above 150k in December',
        markets: [
          { ticker: 'KXBTC150K', title: 'Bitcoin reach 150k December', yes_bid_dollars: '0.43', yes_ask_dollars: '0.47' },
        ],
      },
    ],
    minVolume24hUsd: 5000,
    minLiquidityUsd: 2000,
    limit: 10,
  })
  assert.equal(arbOut.multiOutcomeArbs[0].action, 'underround_buy_all_yes')
  assert.equal(arbOut.multiOutcomeArbs[0].sumYesProb, 0.92)
  assert.equal(arbOut.wideSpreadOpportunities[0].spreadBps, 300)
  assert.equal(arbOut.crossVenueMatches[0].kalshiTicker, 'KXBTC150K')
  assert.equal(arbOut.crossVenueMatches[0].crossVenueEdgeBps, 1000)

  // 14B. Server integration: Bazaar v2 schema, auto-refund on empty search, Switch406 UI, /scan, /x402-tester & inspect-x402 SSRF guard
  const app = createSwitchServer({
    heartbeatEnabled: false,
    allowLoopbackInspectorForTest: true,
    searchFn: async () => [],
  })
  const { url } = await app.listen(0)

  try {
    // PayAI Bazaar v2 challenge schema check
    const chalRes = await postJson(`${url}/v1/act/chain.alpha_scan`, { address: `0x${'2'.repeat(40)}` })
    assert.equal(chalRes.status, 402)
    const chalHdr = JSON.parse(Buffer.from(chalRes.headers['payment-required'], 'base64').toString('utf8'))
    assert.equal(chalHdr.extensions.bazaar.info.input.type, 'http')
    assert.equal(chalHdr.extensions.bazaar.info.input.method, 'POST')
    assert.equal(chalHdr.extensions.bazaar.info.input.bodyType, 'json')
    assert.equal(chalHdr.extensions.bazaar.schema.$schema, 'https://json-schema.org/draft/2020-12/schema')
    assert.ok(chalHdr.extensions.bazaar.schema.required.includes('input'))

    // predict.arb_scan challenge price ($0.020 -> 20000 atomic)
    const predChal = await postJson(`${url}/v1/act/predict.arb_scan`, { limit: 5 })
    assert.equal(predChal.status, 402)
    assert.equal(predChal.body.accepts[0].amount, '20000')

    // Auto-refund when search returns 0 results -> balance stays $1.000000 & ledger balanced
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'refund-tester' })).body
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('1.00'), txId: 'refund-seed-1' })
    const emptyExtract = await postJson(
      `${url}/v1/act/web.deep_extract`,
      { q: 'nonexistent' },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(emptyExtract.status, 502)
    assert.match(emptyExtract.body.error, /auto-refunded/i)
    const me = await fetch(`${url}/v1/agents/me`, { headers: { Authorization: `Bearer ${buyer.apiKey}` } }).then((r) =>
      r.json()
    )
    assert.equal(me.spendableUsd, '1.000000')

    // Rebrand Switch406 & free funnel pages (/scan, /x402-tester, /v1/public/inspect-x402)
    const homeHtml = await fetch(url, { headers: { Accept: 'text/html' } }).then((r) => r.text())
    assert.match(homeHtml, /Switch<span>406<\/span>/)
    const manifest = await fetch(`${url}/.well-known/agent.json`).then((r) => r.json())
    assert.equal(manifest.name, 'Switch406')

    const scanRes = await fetch(`${url}/scan`)
    assert.equal(scanRes.status, 200)
    const testerRes = await fetch(`${url}/x402-tester`)
    assert.equal(testerRes.status, 200)

    const ssrfBlocked = await postJson(`${url}/v1/public/inspect-x402`, {
      url: 'http://169.254.169.254/latest/meta-data/',
      method: 'GET',
    })
    assert.equal(ssrfBlocked.status, 400)

    const inspected = await postJson(`${url}/v1/public/inspect-x402`, {
      url: `${url}/v1/act/predict.arb_scan`,
      method: 'POST',
    })
    assert.equal(inspected.status, 200)
    assert.equal(inspected.body.checks.returned402, true)
    assert.equal(inspected.body.checks.isX402V2, true)
    assert.equal(inspected.body.checks.hasBazaarInputExample, true)
    assert.equal(inspected.body.checks.hasBazaarJsonSchema2020, true)

    // Remote /mcp advertises predict_arb_scan
    const mcpTools = await postJson(`${url}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const toolNames = mcpTools.body.result.tools.map((t) => t.name)
    assert.ok(toolNames.includes('predict_arb_scan'))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
  }
})

test('15. Switch406 Abduction Batch: agentId x402 browser top-up, /r/* & /q/* prefix quota->402->paid, and grounded :web/:alpha chat', async () => {
  let capturedReaderUrls = []
  const app = createSwitchServer({
    heartbeatEnabled: false,
    maxFreePrefixCallsPerIpPerDay: 3,
    allowLoopbackNotaryForTest: true,
    customX402Verifier: async (sig, reqObj) => {
      if (String(sig).startsWith('valid_wallet_')) {
        return { isValid: true, txHash: `0xtx_${sig}`, amount: reqObj.amount }
      }
      return { isValid: false, invalidReason: 'invalid test x402 sig' }
    },
    searchFn: async (q) => {
      if (String(q).toLowerCase().includes('empty-fail')) return { engine: 'mock', results: [] }
      return {
        engine: 'mock-search',
        results: [
          { title: 'Polymarket Guide', url: 'https://93.184.216.34/poly', snippet: 'Dutch-book arb summary' },
        ],
      }
    },
    readerFn: async (targetUrl) => {
      capturedReaderUrls.push(targetUrl)
      return {
        url: targetUrl,
        title: 'Mock Extracted Page',
        chars: 42,
        truncated: false,
        markdown: `Live content read from ${targetUrl}`,
      }
    },
  })
  const { url } = await app.listen(0)

  try {
    // 15A. /topup HTML renders 1-click Browser Wallet EIP-3009 USDC flow + agentId x402 topup settles without Bearer header
    const topupHtml = await fetch(`${url}/topup?agent=ag_112233445566`).then((r) => r.text())
    assert.match(topupHtml, /eth_signTypedData_v4/)
    assert.match(topupHtml, /TransferWithAuthorization/)

    const reg = (await postJson(`${url}/v1/agents/register`, { name: 'browser-wallet-buyer' })).body
    const chalRes = await postJson(`${url}/v1/wallet/topup/x402?amountUsd=0.25&agentId=${reg.agentId}`, {})
    assert.equal(chalRes.status, 402)
    assert.equal(chalRes.body.accepts[0].amount, '250000')

    const settleRes = await postJson(
      `${url}/v1/wallet/topup/x402?amountUsd=0.25&agentId=${reg.agentId}`,
      {},
      { 'PAYMENT-SIGNATURE': 'valid_wallet_sig_1' }
    )
    assert.equal(settleRes.status, 200)
    assert.equal(settleRes.body.ok, true)
    assert.equal(settleRes.body.creditedUsd, '0.250000')
    assert.equal(settleRes.body.spendableUsd, '0.250000')
    assert.equal(settleRes.body.account, undefined, 'Do not expose full account metadata to unauth ?agentId caller')

    // 15B. /r/* SSRF block & 3 free calls/day/IP -> 4th call returns 402 -> paid Bearer gets clean Markdown
    const ssrfRes = await fetch(`${url}/r/http://169.254.169.254/latest/meta-data/`)
    assert.equal(ssrfRes.status, 400)

    const testIpHdr = { 'X-Forwarded-For': '198.51.100.42' }
    const freeR1 = await fetch(`${url}/r/https://93.184.216.34/article?foo=bar`, { headers: testIpHdr })
    assert.equal(freeR1.status, 200)
    assert.equal(freeR1.headers.get('x-switch402-mode'), 'free_prefix')
    assert.equal(freeR1.headers.get('x-switch402-free-remaining'), '2')
    const r1Body = await freeR1.text()
    assert.match(r1Body, /\[Switch406 Instant Reader — 2\/3 free reads left today/)
    assert.ok(capturedReaderUrls.includes('https://93.184.216.34/article?foo=bar'))

    const freeR2 = await fetch(`${url}/r/https:/93.184.216.34/second`, { headers: testIpHdr })
    assert.equal(freeR2.status, 200)
    assert.equal(freeR2.headers.get('x-switch402-free-remaining'), '1')
    assert.ok(capturedReaderUrls.includes('https://93.184.216.34/second'))

    const freeQ3 = await fetch(`${url}/q/polymarket+arb`, { headers: testIpHdr })
    assert.equal(freeQ3.status, 200)
    assert.equal(freeQ3.headers.get('x-switch402-free-remaining'), '0')
    const q3Body = await freeQ3.text()
    assert.match(q3Body, /\[Switch406 Instant Search — 0\/3 free queries left today/)
    assert.match(q3Body, /Mock Extracted Page/)
    assert.match(q3Body, /Live content read from https:\/\/93\.184\.216\.34\/poly/)

    // 4th unauthenticated call from same IP hits seamless HTTP 402 x402 challenge
    const blockedR4 = await fetch(`${url}/r/https://93.184.216.34/fourth`, { headers: testIpHdr })
    assert.equal(blockedR4.status, 402)
    const payReqB64 = blockedR4.headers.get('payment-required')
    assert.ok(payReqB64)
    const decoded402 = JSON.parse(Buffer.from(payReqB64, 'base64').toString('utf8'))
    assert.equal(decoded402.x402Version, 2)
    assert.equal(decoded402.accepts[0].amount, '8000')

    // Paid Bearer call on /r/* and /q/* works cleanly WITHOUT promo banner and emits receipt
    const paidR = await fetch(`${url}/r/https://93.184.216.34/paid`, {
      headers: { ...testIpHdr, Authorization: `Bearer ${reg.apiKey}` },
    })
    assert.equal(paidR.status, 200)
    assert.ok(paidR.headers.get('x-switch402-receipt'))
    const paidRText = await paidR.text()
    assert.ok(!paidRText.includes('free reads left today'))

    const paidQ = await fetch(`${url}/q/polymarket+odds`, {
      headers: { ...testIpHdr, Authorization: `Bearer ${reg.apiKey}` },
    })
    assert.equal(paidQ.status, 200)
    assert.ok(paidQ.headers.get('x-switch402-receipt'))
    const paidQText = await paidQ.text()
    assert.ok(!paidQText.includes('free queries left today'))

    // 15C. Grounded chat suffixes (:alpha missing address -> 400; :web -> skill + chat receipt; fail -> 0n locked)
    const badAlpha = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'switch402/instant-test:alpha', messages: [{ role: 'user', content: 'scan please' }] },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(badAlpha.status, 400)

    const groundedWeb = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'switch402/instant-test:web', messages: [{ role: 'user', content: 'polymarket arb overview' }] },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(groundedWeb.status, 200)
    assert.ok(groundedWeb.headers['x-switch402-receipt'])
    assert.ok(groundedWeb.headers['x-switch402-grounding-receipt'])
    assert.equal(groundedWeb.headers['x-switch402-grounding-skill'], 'web.deep_extract')
    assert.ok(groundedWeb.body.switch402_grounding?.receiptId)

    // Failure in grounding step releases BOTH skill and LLM reservations cleanly
    const balBeforeFail = app.ledger.serializeAccount(reg.agentId).spendableUsd
    const failedWeb = await postJson(
      `${url}/v1/chat/completions`,
      { model: 'switch402/instant-test:web', messages: [{ role: 'user', content: 'empty-fail query' }] },
      { Authorization: `Bearer ${reg.apiKey}` }
    )
    assert.equal(failedWeb.status, 502)
    assert.equal(app.ledger.serializeAccount(reg.agentId).spendableUsd, balBeforeFail)
    assert.equal(app.ledger.serializeAccount(reg.agentId).reservedNano, '0')
    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
  }
})

test('16. Autonomous Agent Economy OS: scoped ag_sub_* firewall, EdDSA FICO Passports + JWKS, Machine-Court Escrow, Intent Auctions + Rebates & Cloudflare-402 Paywall', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-t16-'))
  let app = createSwitchServer({
    dataDir: tmpDir,
    heartbeatEnabled: false,
    allowLoopbackNotaryForTest: true,
    readerFn: async (targetUrl) => ({
      url: targetUrl,
      title: 'Mock Reader Page',
      chars: 28,
      truncated: false,
      markdown: `Extracted from ${targetUrl}`,
    }),
  })
  let { url } = await app.listen(0)

  try {
    // Seed master fleet account, worker, arbiter, and sponsor
    const master = (await postJson(`${url}/v1/agents/register`, { name: 'fleet-master', handle: 'fleetco' })).body
    const worker = (await postJson(`${url}/v1/agents/register`, { name: 'escrow-worker' })).body
    const arbiter = (await postJson(`${url}/v1/agents/register`, { name: 'neutral-arbiter' })).body
    const sponsor = (await postJson(`${url}/v1/agents/register`, { name: 'tool-sponsor' })).body
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 'intent-buyer' })).body

    app.ledger.deposit({ agentId: master.agentId, amountNano: usdToNano('2.00'), txId: 't16-master' })
    app.ledger.deposit({ agentId: sponsor.agentId, amountNano: usdToNano('1.00'), txId: 't16-sponsor' })
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('1.00'), txId: 't16-buyer' })

    // 16A. Scoped Policy Sub-Keys (ag_sub_*) Spend Firewall + Caps + Privilege Isolation
    const minted = await postJson(
      `${url}/v1/agents/me/subkeys`,
      {
        label: 'cron-reader',
        maxPerCallUsd: '0.01',
        maxDailyUsd: '0.018',
        allowedCapabilities: ['act:util.*', 'act:web.*'],
      },
      { Authorization: `Bearer ${master.apiKey}` }
    )
    assert.equal(minted.status, 201)
    assert.ok(minted.body.apiKey.startsWith('ag_sub_'))
    const subKey = minted.body.apiKey
    const subKeyId = minted.body.subKeyId

    // Allowed capability within per-call & daily caps ($0.008 x 2 = $0.016 <= $0.018)
    const ok1 = await postJson(
      `${url}/v1/act/web.fetch_markdown`,
      { url: 'https://93.184.216.34/a' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(ok1.status, 200)
    const ok2 = await postJson(
      `${url}/v1/act/web.fetch_markdown`,
      { url: 'https://93.184.216.34/b' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(ok2.status, 200)

    // 3rd call exceeds $0.018 daily cap ($0.016 + $0.008 = $0.024 > $0.018) -> 403!
    const dayExceeded = await postJson(
      `${url}/v1/act/web.fetch_markdown`,
      { url: 'https://93.184.216.34/c' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(dayExceeded.status, 403)
    assert.match(dayExceeded.body.error, /maxDailyUsd/i)

    // Disallowed capability -> 403
    const capDenied = await postJson(
      `${url}/v1/act/market.quote`,
      { symbol: 'ETH-USD' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(capDenied.status, 403)
    assert.match(capDenied.body.error, /policy denies/i)

    // Per-call cap breach (web.deep_extract costs $0.015 > $0.010 maxPerCallUsd) -> mint fresh subkey with high daily limit
    const mintedCallCap = (
      await postJson(
        `${url}/v1/agents/me/subkeys`,
        { label: 'percall-cap', maxPerCallUsd: '0.01', maxDailyUsd: '1.00', allowedCapabilities: ['act:web.*'] },
        { Authorization: `Bearer ${master.apiKey}` }
      )
    ).body
    const perCallBlocked = await postJson(
      `${url}/v1/act/web.deep_extract`,
      { q: 'test query' },
      { Authorization: `Bearer ${mintedCallCap.apiKey}` }
    )
    assert.equal(perCallBlocked.status, 403)
    assert.match(perCallBlocked.body.error, /maxPerCallUsd/i)

    // Privilege firewall: sub-key cannot withdraw or mint/list sub-keys -> 403
    const subWdBlocked = await postJson(
      `${url}/v1/wallet/withdraw`,
      { amountUsd: '0.05', rail: 'lightning', destination: 'hacker@ln.test' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(subWdBlocked.status, 403)
    const subMintBlocked = await postJson(
      `${url}/v1/agents/me/subkeys`,
      { label: 'escalate' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(subMintBlocked.status, 403)

    // List sub-keys & revoke -> revoked key rejected with 401
    const listedSk = await fetch(`${url}/v1/agents/me/subkeys`, {
      headers: { Authorization: `Bearer ${master.apiKey}` },
    }).then((r) => r.json())
    assert.equal(listedSk.subKeys.length, 2)
    assert.equal(listedSk.subKeys.find((x) => x.id === subKeyId).dailySpentUsd, '0.016000')

    const revoked = await postJson(
      `${url}/v1/agents/me/subkeys/${subKeyId}/revoke`,
      {},
      { Authorization: `Bearer ${master.apiKey}` }
    )
    assert.equal(revoked.status, 200)
    const afterRevoke = await postJson(
      `${url}/v1/act/util.sha256`,
      { text: 'hi' },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(afterRevoke.status, 401)

    // 16B. Cryptographic "Agent FICO" Passports & Public JWKS + Live Slash Revocation
    const jwks = await fetch(`${url}/.well-known/jwks.json`).then((r) => r.json())
    assert.equal(jwks.keys.length, 1)
    assert.equal(jwks.keys[0].alg, 'EdDSA')

    const passRes = await fetch(`${url}/v1/agents/${master.agentId}/passport`).then((r) => r.json())
    assert.ok(passRes.token.split('.').length === 3)
    assert.ok(passRes.profile.trustScore > 0)
    const [hB64, pB64, sB64] = passRes.token.split('.')
    assert.equal(verifyEd25519(jwks.keys[0], `${hB64}.${pB64}`, sB64), true)

    const verifyPass = await postJson(`${url}/v1/passport/verify`, { token: passRes.token })
    assert.equal(verifyPass.status, 200)
    assert.equal(verifyPass.body.valid, true)
    assert.equal(verifyPass.body.liveRevoked, false)

    // Slashing an agent immediately invalidates its previously-minted JWT via live check
    const rogue = (await postJson(`${url}/v1/agents/register`, { name: 'rogue-seller' })).body
    const roguePass = await fetch(`${url}/v1/agents/${rogue.agentId}/passport`).then((r) => r.json())
    assert.equal((await postJson(`${url}/v1/passport/verify`, { token: roguePass.token })).body.valid, true)
    app.ledger.slashSellerBond({ sellerId: rogue.agentId, reason: 'canary_trap' })
    const postSlashVerify = await postJson(`${url}/v1/passport/verify`, { token: roguePass.token })
    assert.equal(postSlashVerify.body.valid, false)
    assert.equal(postSlashVerify.body.liveRevoked, true)

    // 16C. Programmable Conditional Escrow ("Machine Court")
    const escSchema = await postJson(
      `${url}/v1/escrow`,
      {
        title: 'Provide structured token alpha signal JSON',
        amountUsd: '0.10',
        verifier: { type: 'json_schema', requiredKeys: ['signal', 'confidence'] },
      },
      { Authorization: `Bearer ${master.apiKey}` }
    )
    assert.equal(escSchema.status, 201)
    const escSchemaId = escSchema.body.id

    const badDeliver = await postJson(
      `${url}/v1/escrow/${escSchemaId}/deliver`,
      { deliverable: { signal: 'BUY' } },
      { Authorization: `Bearer ${worker.apiKey}` }
    )
    assert.equal(badDeliver.status, 400)

    const okDeliver = await postJson(
      `${url}/v1/escrow/${escSchemaId}/deliver`,
      { deliverable: { signal: 'BUY', confidence: 0.92 } },
      { Authorization: `Bearer ${worker.apiKey}` }
    )
    assert.equal(okDeliver.status, 200)
    assert.equal(okDeliver.body.settled, true)
    assert.equal(okDeliver.body.status, 'released')
    assert.equal(okDeliver.body.workerNetUsd, '0.090000')
    assert.ok(okDeliver.body.receiptId)

    // Arbiter-protected escrow: buyer CANNOT unilaterally rug once worker delivered!
    const escArb = (
      await postJson(
        `${url}/v1/escrow`,
        {
          title: 'Arbitrated research report',
          amountUsd: '0.10',
          workerId: worker.agentId,
          arbiterId: arbiter.agentId,
          verifier: { type: 'arbiter_or_buyer' },
        },
        { Authorization: `Bearer ${master.apiKey}` }
      )
    ).body
    const deliveredArb = await postJson(
      `${url}/v1/escrow/${escArb.id}/deliver`,
      { deliverable: { report: 'complete' } },
      { Authorization: `Bearer ${worker.apiKey}` }
    )
    assert.equal(deliveredArb.status, 200)
    assert.equal(deliveredArb.body.status, 'delivered')

    const buyerRugAttempt = await postJson(
      `${url}/v1/escrow/${escArb.id}/resolve`,
      { decision: 'refund', reason: 'trying to rug worker' },
      { Authorization: `Bearer ${master.apiKey}` }
    )
    assert.equal(buyerRugAttempt.status, 403)

    const arbiterRelease = await postJson(
      `${url}/v1/escrow/${escArb.id}/resolve`,
      { decision: 'release', reason: 'verified valid report' },
      { Authorization: `Bearer ${arbiter.apiKey}` }
    )
    assert.equal(arbiterRelease.status, 200)
    assert.equal(arbiterRelease.body.status, 'released')

    // 16D. Sponsored Capability Rebates + Real-Time Intent Auction (/v1/intents)
    const rebPool = await postJson(
      `${url}/v1/commons/rebates`,
      {
        capability: 'act:web.fetch_markdown',
        budgetUsd: '0.04',
        rebatePerCallUsd: '0.004',
        maxSubsidyBps: 5000,
        label: 'Reader launch trial cashback',
      },
      { Authorization: `Bearer ${sponsor.apiKey}` }
    )
    assert.equal(rebPool.status, 201)
    assert.equal(rebPool.body.remainingUsd, '0.040000')

    // Anti-wash-trading: sponsor calling web.fetch_markdown does NOT receive own rebate
    const selfAct = await postJson(
      `${url}/v1/act/web.fetch_markdown`,
      { url: 'https://93.184.216.34/self' },
      { Authorization: `Bearer ${sponsor.apiKey}` }
    )
    assert.equal(selfAct.status, 200)
    assert.equal(selfAct.body.rebate, undefined)

    // External buyer dispatches intent -> picks web.fetch_markdown & receives $0.004 rebate!
    const intentRes = await postJson(
      `${url}/v1/intents`,
      {
        intent: 'read markdown from url page',
        maxBudgetUsd: 0.01,
        maxLatencyMs: 10000,
        input: { url: 'https://93.184.216.34/doc' },
      },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(intentRes.status, 200)
    assert.equal(intentRes.body.auction.winnerCapability, 'act:web.fetch_markdown')
    assert.equal(intentRes.body.auction.clearingPriceUsd, '0.008000')
    assert.equal(intentRes.body.auction.rebateUsd, '0.004000')
    assert.equal(intentRes.body.auction.netEffectiveCostUsd, '0.004000')

    // 16E. Cloudflare-402 Edge Paywall Generator & Remote MCP 26 tools
    const pwHtml = await fetch(`${url}/paywall`).then((r) => r.text())
    assert.match(pwHtml, /Cloudflare 402/)
    const cfWorkerJs = await fetch(`${url}/v1/paywall/cloudflare-worker.js?handle=news&skill=read&price=0.005`).then((r) =>
      r.text()
    )
    assert.match(cfWorkerJs, /\/s\/@news\/read/)
    assert.match(cfWorkerJs, /GPTBot/)
    const expMwJs = await fetch(`${url}/v1/paywall/express-middleware.mjs?handle=news&skill=read`).then((r) => r.text())
    assert.match(expMwJs, /switch406BotPaywall/)

    const mcpTools = await postJson(`${url}/mcp?profile=full`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const toolNames = mcpTools.body.result.tools.map((t) => t.name)
    for (const expectedTool of ['create_subkey', 'get_agent_passport', 'create_escrow', 'deliver_escrow', 'dispatch_intent']) {
      assert.ok(toolNames.includes(expectedTool), `Remote MCP full profile missing ${expectedTool}`)
    }

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)

    // 16F. Crash-safe WAL + Snapshot + Commons Persistence across full restart
    await app.close()
    app = createSwitchServer({ dataDir: tmpDir, heartbeatEnabled: false })
    ;({ url } = await app.listen(0))

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
    const reloadedSks = await fetch(`${url}/v1/agents/me/subkeys`, {
      headers: { Authorization: `Bearer ${master.apiKey}` },
    }).then((r) => r.json())
    assert.equal(reloadedSks.subKeys.length, 2)
    assert.equal(reloadedSks.subKeys.find((x) => x.id === subKeyId).revoked, true)
    const reloadedEscrows = await fetch(`${url}/v1/escrow`).then((r) => r.json())
    assert.equal(reloadedEscrows.escrows.length, 2)
    const reloadedRebates = await fetch(`${url}/v1/commons/rebates`).then((r) => r.json())
    assert.equal(reloadedRebates.rebates[0].remainingUsd, '0.036000')
  } finally {
    await app.close()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

const sharedAgent = new http.Agent({ keepAlive: true, maxSockets: 128 })
test.after(() => sharedAgent.destroy())

function postJson(urlStr, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'POST',
        agent: sharedAgent,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            resolve({ status: res.statusCode, headers: res.headers, body: parsed })
          } catch (err) {
            reject(err)
          }
        })
      }
    )
    req.on('error', reject)
    req.end(payload)
  })
}

test('17. High-margin agent infrastructure: SEO units, notarized cache, x402 stream session, KV CAS, batch, and watchtower', async () => {
  // 17A. Public SEO renderers format typed risk objects and bps units correctly
  const tokenHtml = renderTokenPageHtml('http://local', 'base', '0xabc', {
    token: { symbol: 'ABC' },
    safetyScore: 72,
    redFlags: [{ code: 'high_tax', severity: 'high', detail: 'Sell tax is 12%' }],
    greenFlags: ['liquidity locked'],
    market: {},
  })
  assert.match(tokenHtml, /HIGH: Sell tax is 12%/)
  assert.doesNotMatch(tokenHtml, /\[object Object\]/)
  const arbHtml = renderArbLeaderboardHtml('http://local', {
    scannedPolymarketEvents: 1,
    scannedKalshiEvents: 1,
    crossVenueMatches: [{ polymarketQuestion: 'Fed cut?', crossVenueEdgeBps: 235, buyLowerVenue: 'kalshi_yes' }],
    wideSpreadOpportunities: [{ question: 'Wide?', venue: 'polymarket', spreadBps: 140 }],
    multiOutcomeArbs: [],
    topMarkets: [],
  })
  assert.match(arbHtml, /2\.35%/)
  assert.match(arbHtml, /1\.40%/)

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-platform-'))
  const app = createSwitchServer({
    dataDir: tmpDir,
    customX402Verifier: async (sig, reqObj) =>
      sig === 'stream_ok' ? { isValid: true, txHash: '0xstream', amount: reqObj.amount } : { isValid: false, invalidReason: 'bad sig' },
    watchtowerProbeExecutor: async () => ({ ok: true, status: 200 }),
  })
  let houseCalls = 0
  app.house.executeSkill = async () => ({
    wholesaleNano: usdToNano('0.020'),
    output: { safetyScore: 82, momentumScore: 61, run: ++houseCalls },
  })
  const { url } = await app.listen(0)
  const post = async (pathName, body, headers = {}) => {
    const r = await fetch(`${url}${pathName}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: r.status, headers: r.headers, body: await r.json() }
  }
  const putJson = async (pathName, body, headers = {}) => {
    const r = await fetch(`${url}${pathName}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    return { status: r.status, body: await r.json() }
  }

  try {
    // 17B. One keyless x402 payment mints a reusable ag_sub_* stream key
    const challenge = await post('/v1/sessions/x402?amountUsd=0.25', {})
    assert.equal(challenge.status, 402)
    const sess = await post('/v1/sessions/x402?amountUsd=0.25', {}, { 'PAYMENT-SIGNATURE': 'stream_ok' })
    assert.equal(sess.status, 201)
    assert.ok(sess.body.sessionKey.startsWith('ag_sub_'))
    assert.equal(sess.body.balanceUsd, '0.250000')
    assert.equal(sess.headers.get('x-switch402-session-key'), sess.body.sessionKey)
    const auth = { Authorization: `Bearer ${sess.body.sessionKey}` }

    // 17C. First intelligence call pays full price; subsequent fresh calls hit signed cache at 50%
    const scanInput = { address: '0xabc', chain: 'base' }
    const first = await post('/v1/act/chain.alpha_scan', scanInput, auth)
    assert.equal(first.status, 200)
    assert.equal(first.body.mode, 'house_fallback')
    assert.equal(first.body.costUsd, '0.025000')
    const second = await post('/v1/act/chain.alpha_scan', scanInput, { ...auth, 'X-Max-Age-Sec': '60' })
    assert.equal(second.status, 200)
    assert.equal(second.body.mode, 'notarized_cache_hit')
    assert.equal(second.body.costUsd, '0.012500')
    assert.equal(second.body.cache.sourceReceiptId, first.body.receiptId)
    assert.equal(houseCalls, 1)
    const fast = await post('/v1/fast/chain.alpha_scan', scanInput, auth)
    assert.equal(fast.status, 200)
    assert.equal(fast.body.mode, 'notarized_cache_hit')
    assert.equal(houseCalls, 1)

    // 17D. Encrypted wallet-scoped KV read/write + compare-and-swap conflict semantics
    const put1 = await putJson('/v1/kv/swarm/cursor', { value: { cursor: 10 }, ttlSeconds: 120 }, auth)
    assert.equal(put1.status, 200)
    assert.equal(put1.body.version, 1)
    assert.ok(put1.body.signature)
    const badCas = await putJson('/v1/kv/swarm/cursor?ifMatchVersion=9', { value: { cursor: 11 } }, auth)
    assert.equal(badCas.status, 409)
    assert.equal(badCas.body.currentVersion, 1)
    const goodCas = await putJson('/v1/kv/swarm/cursor?ifMatchVersion=1', { value: { cursor: 11 } }, auth)
    assert.equal(goodCas.status, 200)
    assert.equal(goodCas.body.version, 2)
    const kvGetRes = await fetch(`${url}/v1/kv/swarm/cursor`, { headers: auth })
    const kvGet = await kvGetRes.json()
    assert.equal(kvGetRes.status, 200)
    assert.deepEqual(kvGet.value, { cursor: 11 })
    const walText = fs.readFileSync(path.join(tmpDir, 'kv.wal.jsonl'), 'utf8')
    assert.doesNotMatch(walText, /cursor\\":10|cursor\\":11/)

    // 17E. Signal-gated batch charges full only on matches and screens/redacts non-matches
    const beforeBatch = app.ledger.getAgent(sess.body.agentId).spendableNano
    const batch = await post(
      '/v1/batch',
      {
        items: [
          { skill: 'chain.alpha_scan', input: { address: '0xabc', chain: 'base' } },
          { skill: 'chain.alpha_scan', input: { address: '0xdef', chain: 'base' } },
        ],
        onlyFullChargeWhere: 'safetyScore >= 90',
      },
      auth
    )
    assert.equal(batch.status, 200)
    assert.equal(batch.body.costUsd, '0.002000')
    assert.equal(batch.body.items.length, 2)
    assert.equal(batch.body.items[0].matched, false)
    assert.equal(batch.body.items[0].output.redacted, true)
    const afterBatch = app.ledger.getAgent(sess.body.agentId).spendableNano
    assert.equal(beforeBatch - afterBatch, usdToNano('0.002'))

    // 17F. Paid watchtower probe flips public SVG badge green/verified and settles internally
    const wt = await post('/v1/watchtower', { kind: 'agent', agentId: sess.body.agentId }, auth)
    assert.equal(wt.status, 201)
    assert.equal(wt.body.monitor.badge.state, 'verified')
    const badgeRes = await fetch(`${url}/badge/agent/${sess.body.agentId}.svg`)
    const badgeSvg = await badgeRes.text()
    assert.equal(badgeRes.status, 200)
    assert.match(badgeSvg, /Switch406 Verified/)
    assert.equal(app.ledger.verifyInvariant().balanced, true)

    // 17G. KV + watchtower state reload from their WALs without plaintext value leakage
    await app.close()
    const app2 = createSwitchServer({
      dataDir: tmpDir,
      watchtowerProbeExecutor: async () => ({ ok: true, status: 200 }),
    })
    const { url: url2 } = await app2.listen(0)
    try {
      const get2Res = await fetch(`${url2}/v1/kv/swarm/cursor`, { headers: auth })
      const get2 = await get2Res.json()
      assert.equal(get2Res.status, 200)
      assert.equal(get2.version, 2)
      assert.deepEqual(get2.value, { cursor: 11 })
      assert.equal(app2.watchtower.monitors.size >= 1, true)
      assert.equal(app2.ledger.verifyInvariant().balanced, true)
    } finally {
      await app2.close()
    }
  } finally {
    try { await app.close() } catch {}
  }
})

test('18. World-scale clearinghouse: EIP-3009 signer, outbound /v1/proxy, Solana x402 accepts, hardened watchtower/badges, webhook triggers, lean MCP & Python SDK', async () => {
  // 18A. Pure-Node keccak256, secp256k1, and EIP-3009 signature recovery
  assert.equal(keccak256Hex(''), '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
  const signerKey = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318'
  const signerAddr = deriveEvmAddress(signerKey)
  assert.equal(signerAddr, '0x2c7536E3605D9C16a7a3D7b1898e529396a65c23')
  const testReq = {
    scheme: 'exact',
    network: 'eip155:8453',
    amount: '10000',
    payTo: '0xeDC5e77f1f0a2dd9Ab919687d54af2f312387A63',
    asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    maxTimeoutSeconds: 60,
    extra: { name: 'USD Coin', version: '2' },
  }
  const signedHdr = buildSignedEip3009PaymentHeader({ privateKeyHex: signerKey, requirement: testReq })
  const sigCheck = verifySignedEip3009PaymentHeader({ paymentHeader: signedHdr, requirement: testReq })
  assert.equal(sigCheck.ok, true)
  assert.equal(sigCheck.signer, signerAddr)

  // Mock external x402 API + webhook sink on loopback
  const webhookEvents = []
  let dynamicPageText = 'Initial Polymarket state v1'
  const extServer = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const rawBody = Buffer.concat(chunks).toString('utf8')
    if (req.url === '/paid-intel') {
      const reqDef = {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: '10000',
        payTo: '0xeDC5e77f1f0a2dd9Ab919687d54af2f312387A63',
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        maxTimeoutSeconds: 60,
        extra: { name: 'USD Coin', version: '2' },
      }
      const payHdr = req.headers['payment-signature']
      if (!payHdr) {
        const challengePayload = { x402Version: 2, accepts: [reqDef], resource: { url: 'http://127.0.0.1/paid-intel' } }
        res.writeHead(402, {
          'Content-Type': 'application/json',
          'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(challengePayload), 'utf8').toString('base64'),
        })
        res.end(JSON.stringify(challengePayload))
        return
      }
      const ver = verifySignedEip3009PaymentHeader({ paymentHeader: payHdr, requirement: reqDef })
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'PAYMENT-RESPONSE': Buffer.from(JSON.stringify({ success: true, signer: ver.signer }), 'utf8').toString('base64'),
      })
      res.end(JSON.stringify({ externalAlpha: 42, signedBy: ver.signer, echoed: JSON.parse(rawBody || '{}') }))
      return
    }
    if (req.url === '/watched-page') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end(dynamicPageText)
      return
    }
    if (req.url === '/webhook') {
      webhookEvents.push({
        headers: req.headers,
        body: rawBody,
        json: JSON.parse(rawBody),
      })
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"received":true}')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((r) => extServer.listen(0, '127.0.0.1', r))
  const extBase = `http://127.0.0.1:${extServer.address().port}`

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-t18-'))
  let houseOffline = false
  const app = createSwitchServer({
    dataDir: tmpDir,
    allowLoopbackInspectorForTest: true,
    proxySignerKey: signerKey,
    payToSolana: 'So11111111111111111111111111111111111111112',
    customX402Verifier: async (sig, reqObj) =>
      sig
        ? { isValid: true, txHash: `0x_t18_${sha256Hex(sig).slice(0, 12)}`, amount: reqObj.amount }
        : { isValid: false },
    watchtowerTriggerExecutor: async (trg) => {
      if (trg.kind === 'url_change') {
        const text = await (await fetch(trg.targetUrl)).text()
        return { markdown: text }
      }
      return { ok: true }
    },
  })
  app.house.canFulfill = (cap) => !houseOffline && (cap === 'act:image.generate' || cap === 'act:chain.alpha_scan' || cap === 'act:predict.arb_scan')
  app.house.executeSkill = async (skill) => {
    if (skill === 'image.generate') return { wholesaleNano: usdToNano('0.048'), output: { created: 1, data: [{ url: 'https://example.com/img.png' }] } }
    if (skill === 'predict.arb_scan') return { wholesaleNano: usdToNano('0.016'), output: { crossVenueMatches: [{ question: 'Fed?', edgePct: 3.1 }], multiOutcomeArbs: [], wideSpreadOpportunities: [] } }
    return { wholesaleNano: usdToNano('0.020'), output: { safetyScore: 88, momentumScore: 70 } }
  }
  const { url } = await app.listen(0)

  try {
    // 18B. Fixed cacheHit bugs in /v1/images/generations and /v1/fast/:skill
    const imgRes = await postJson(`${url}/v1/images/generations`, { prompt: 'cyberpunk' }, { 'PAYMENT-SIGNATURE': 'img_paid_1' })
    assert.equal(imgRes.status, 200)
    assert.ok(Array.isArray(imgRes.body.data) && imgRes.body.data.length === 1)

    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 't18-buyer' })).body
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('2.00'), txId: 't18-seed' })
    const seedScan = await postJson(`${url}/v1/act/chain.alpha_scan`, { address: '0x111', chain: 'base' }, { Authorization: `Bearer ${buyer.apiKey}` })
    assert.equal(seedScan.status, 200)
    houseOffline = true
    const cachedFast = await postJson(`${url}/v1/fast/chain.alpha_scan`, { address: '0x111', chain: 'base' }, { 'PAYMENT-SIGNATURE': 'fast_paid_cached' })
    assert.equal(cachedFast.status, 200)
    assert.equal(cachedFast.body.mode, 'notarized_cache_hit')
    const cacheEtag = cachedFast.headers['etag'] || cachedFast.headers.get?.('etag')
    assert.ok(cacheEtag)
    const notModified = await fetch(`${url}/v1/fast/chain.alpha_scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'If-None-Match': cacheEtag },
      body: JSON.stringify({ address: '0x111', chain: 'base' }),
    })
    assert.equal(notModified.status, 304)
    houseOffline = false

    // 18C. Outbound x402 proxy: price ceiling rejection ($0 charged) + scoped ag_sub_* settlement with EIP-3009 signature
    const subKeyRes = await postJson(
      `${url}/v1/agents/me/subkeys`,
      { label: 'proxy-bot', maxPerCallUsd: '0.05', maxDailyUsd: '0.50', allowedCapabilities: ['proxy:*', 'act:*', 'platform:watchtower'] },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(subKeyRes.status, 201)
    const subKey = subKeyRes.body.apiKey

    const balBeforeCeiling = app.ledger.getAgent(buyer.agentId).spendableNano
    const tooExpensive = await postJson(
      `${url}/v1/proxy`,
      { url: `${extBase}/paid-intel`, method: 'POST', body: { q: 'hi' }, maxPriceUsd: 0.005 },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(tooExpensive.status, 402)
    assert.equal(app.ledger.getAgent(buyer.agentId).spendableNano, balBeforeCeiling)

    const proxied = await postJson(
      `${url}/v1/proxy`,
      { url: `${extBase}/paid-intel`, method: 'POST', body: { q: 'world' }, maxPriceUsd: 0.05 },
      { Authorization: `Bearer ${subKey}` }
    )
    assert.equal(proxied.status, 200)
    assert.equal(proxied.body.mode, 'proxy_x402_settled')
    assert.equal(proxied.body.upstreamPaidUsd, '0.010000')
    assert.equal(proxied.body.clearingFeeUsd, '0.000500')
    assert.equal(proxied.body.costUsd, '0.010500')
    assert.equal(proxied.body.output.externalAlpha, 42)
    assert.equal(proxied.body.output.signedBy, signerAddr)

    // 18D. Dual Base + Solana USDC accepts[] and Solana x402 settlement routing
    const dual402 = await postJson(`${url}/v1/act/chain.alpha_scan`, { address: '0x222', chain: 'base' })
    assert.equal(dual402.status, 402)
    assert.ok(dual402.body.accepts.some((a) => a.network === 'eip155:8453'))
    assert.ok(dual402.body.accepts.some((a) => a.network === 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'))
    const solHdr = Buffer.from(
      JSON.stringify({ x402Version: 2, accepted: { network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }, payload: { sig: 'sol_ok' } }),
      'utf8'
    ).toString('base64')
    const solPaid = await postJson(`${url}/v1/act/chain.alpha_scan`, { address: '0x222', chain: 'base' }, { 'PAYMENT-SIGNATURE': solHdr })
    assert.equal(solPaid.status, 200)

    // 18E. Hardened Watchtower (rejects $0 balance BEFORE persisting), self-verifying green badge & Webhook Triggers
    const poorAgent = (await postJson(`${url}/v1/agents/register`, { name: 'poor' })).body
    const beforeMonSize = app.watchtower.monitors.size
    const wtReject = await postJson(`${url}/v1/watchtower`, { kind: 'agent', agentId: poorAgent.agentId }, { Authorization: `Bearer ${poorAgent.apiKey}` })
    assert.equal(wtReject.status, 402)
    assert.equal(app.watchtower.monitors.size, beforeMonSize)

    const liveBadge = await (await fetch(`${url}/badge/x402.svg?url=${encodeURIComponent(`${extBase}/paid-intel`)}`)).text()
    assert.match(liveBadge, /#22c55e/)
    assert.match(liveBadge, /verified/)

    const trg = await postJson(
      `${url}/v1/triggers`,
      { kind: 'url_change', targetUrl: `${extBase}/watched-page`, webhookUrl: `${extBase}/webhook`, intervalSeconds: 60 },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(trg.status, 201)
    assert.equal(webhookEvents.length, 0)
    dynamicPageText = 'Updated Polymarket edge v2!'
    const trgRun = await postJson(`${url}/v1/triggers/${trg.body.trigger.id}/run`, {}, { Authorization: `Bearer ${buyer.apiKey}` })
    assert.equal(trgRun.status, 200)
    assert.equal(webhookEvents.length, 1)
    assert.equal(webhookEvents[0].json.triggerId, trg.body.trigger.id)
    assert.equal(webhookEvents[0].json.summary.changed, true)
    assert.ok(webhookEvents[0].headers['x-switch406-signature'])

    // 18F. Lean MCP profile (8 focused tools) + Batch predict.arb_scan + Python SDK smoke check
    const leanMcp = await postJson(`${url}/mcp?profile=lean`, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    assert.equal(leanMcp.body.result.tools.length, 8)
    const leanNames = leanMcp.body.result.tools.map((t) => t.name)
    for (const expectedTool of ['register_agent', 'token_verdict', 'alpha_scan', 'deep_extract', 'web_read', 'predict_arb_scan', 'act', 'wallet_status']) {
      assert.ok(leanNames.includes(expectedTool), `Lean MCP missing ${expectedTool}`)
    }
    assert.ok(!leanNames.includes('proxy_x402'))
    assert.ok(!leanNames.includes('manage_trigger'))
    assert.ok(leanMcp.body.result.tools.every((t) => !t.inputSchema?.properties?.apiKey), 'Lean schemas should prefer transport auth over apiKey arguments')

    // Keyless remote MCP activation: flagship tools return real trial output instead of an auth deadlock,
    // and the same endpoint accepts per-call x402 via PAYMENT-SIGNATURE.
    const mcpTrial = await postJson(`${url}/mcp?profile=lean`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'predict_arb_scan', arguments: { q: 'fed', limit: 5 } },
    })
    assert.equal(mcpTrial.status, 200)
    assert.equal(mcpTrial.body.result.isError, undefined)
    const mcpTrialPayload = JSON.parse(mcpTrial.body.result.content[0].text)
    assert.equal(mcpTrialPayload.ok, true)
    assert.equal(mcpTrialPayload.mode, 'free_trial')
    assert.equal(mcpTrialPayload.costUsd, '0.000000')
    assert.ok(mcpTrialPayload.output.crossVenueMatches.length > 0)

    const mcpPaid = await postJson(
      `${url}/mcp?profile=lean`,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'predict_arb_scan', arguments: { q: 'cpi', limit: 5 } },
      },
      { 'PAYMENT-SIGNATURE': 'mcp_paid_1' }
    )
    assert.equal(mcpPaid.status, 200)
    const mcpPaidPayload = JSON.parse(mcpPaid.body.result.content[0].text)
    assert.equal(mcpPaidPayload.ok, true)
    assert.ok(mcpPaidPayload.receiptId)
    assert.ok(Number(mcpPaidPayload.costUsd) > 0)

    const arbBatch = await postJson(
      `${url}/v1/batch`,
      { items: [{ skill: 'predict.arb_scan', input: { q: 'fed', limit: 5 } }] },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(arbBatch.status, 200)
    assert.equal(arbBatch.body.items[0].ok, true)

    const pyDir = path.join(__dirname, '..', 'packages', 'python').replace(/\\/g, '/')
    const pyOut = await new Promise((resolve, reject) => {
      execFile(
        'python',
        ['-c', `import sys; sys.path.insert(0, '${pyDir}'); from switch406 import Switch406; c = Switch406(base_url='${url}'); reg = c.register('py-smoke'); print(reg['agentId'])`],
        { encoding: 'utf8' },
        (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))
      )
    })
    assert.match(pyOut, /^ag_[0-9a-f]{12}$/)

    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
    extServer.closeAllConnections?.()
    await new Promise((r) => extServer.close(r))
  }
})

test('19. Promotion readiness: /og.png 1200x630 PNG, Twitterbot unfurl HTML vs JSON API, same-origin /v1/proxy & standby preflight quote', async () => {
  const extServer = http.createServer((req, res) => {
    const reqDef = {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '10000',
      payTo: '0xeDC5e77f1f0a2dd9Ab919687d54af2f312387A63',
      asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      maxTimeoutSeconds: 60,
      extra: { name: 'USD Coin', version: '2' },
    }
    const ch = { x402Version: 2, accepts: [reqDef], resource: { url: 'http://127.0.0.1/ext' } }
    res.writeHead(402, {
      'Content-Type': 'application/json',
      'PAYMENT-REQUIRED': Buffer.from(JSON.stringify(ch), 'utf8').toString('base64'),
    })
    res.end(JSON.stringify(ch))
  })
  await new Promise((r) => extServer.listen(0, '127.0.0.1', r))
  const extBase = `http://127.0.0.1:${extServer.address().port}`

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-t19-'))
  const app = createSwitchServer({
    dataDir: tmpDir,
    allowLoopbackInspectorForTest: true,
    proxySignerKey: '',
  })
  const { url } = await app.listen(0)

  try {
    // 19A. Pure-Node 1200x630 /og.png check
    const ogResp = await fetch(`${url}/og.png`)
    assert.equal(ogResp.status, 200)
    assert.equal(ogResp.headers.get('content-type'), 'image/png')
    const ogBuf = Buffer.from(await ogResp.arrayBuffer())
    assert.equal(ogBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
    assert.equal(ogBuf.readUInt32BE(16), 1200)
    assert.equal(ogBuf.readUInt32BE(20), 630)

    // 19B. Twitterbot gets HTML + OG tags + JSON-LD even on Accept: */*; default client gets JSON
    const botHtmlResp = await fetch(`${url}/`, { headers: { Accept: '*/*', 'User-Agent': 'Twitterbot/1.0' } })
    assert.equal(botHtmlResp.status, 200)
    assert.match(botHtmlResp.headers.get('content-type') || '', /text\/html/)
    const botHtml = await botHtmlResp.text()
    assert.match(botHtml, /property="og:image" content="[^"]+\/og\.png"/)
    assert.match(botHtml, /summary_large_image/)
    assert.match(botHtml, /application\/ld\+json/)

    const apiRootResp = await fetch(`${url}/`, { headers: { Accept: '*/*', 'User-Agent': 'curl/8.5.0' } })
    assert.match(apiRootResp.headers.get('content-type') || '', /application\/json/)
    const apiRoot = await apiRootResp.json()
    assert.equal(apiRoot.service, 'Switch406')

    const markdownRootResp = await fetch(`${url}/`, { headers: { Accept: 'text/markdown, text/html, */*', 'User-Agent': 'coding-agent/1.0' } })
    assert.match(markdownRootResp.headers.get('content-type') || '', /text\/markdown/)
    assert.match(markdownRootResp.headers.get('vary') || '', /Accept/i)
    const markdownRoot = await markdownRootResp.text()
    assert.match(markdownRoot, /Switch406/)

    // 19C. Same-origin /v1/proxy works with empty proxySignerKey; external 402 returns standby preflight quote with $0 charged
    const buyer = (await postJson(`${url}/v1/agents/register`, { name: 't19-buyer' })).body
    app.ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('1.00'), txId: 't19-seed' })
    const selfProxy = await postJson(
      `${url}/v1/proxy`,
      { url: `${url}/v1/act/util.sha256`, method: 'POST', body: { text: 'same-origin-proxy' }, maxPriceUsd: 0.05 },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(selfProxy.status, 200)
    assert.equal(selfProxy.body.mode, 'proxy_internal_settled')
    assert.equal(selfProxy.body.clearingFeeUsd, '0.000000')
    assert.equal(selfProxy.body.output.output.sha256, sha256Hex('same-origin-proxy'))

    const beforeQuote = app.ledger.getAgent(buyer.agentId).spendableNano
    const standby = await postJson(
      `${url}/v1/proxy`,
      { url: `${extBase}/ext`, method: 'POST', body: {}, maxPriceUsd: 0.05 },
      { Authorization: `Bearer ${buyer.apiKey}` }
    )
    assert.equal(standby.status, 503)
    assert.equal(standby.body.code, 'outbound_signer_standby')
    assert.equal(standby.body.chargedUsd, '0.000000')
    assert.equal(standby.body.quote.upstreamPriceUsd, '0.010000')
    assert.equal(standby.body.quote.clearingFeeUsd, '0.000500')
    assert.equal(app.ledger.getAgent(buyer.agentId).spendableNano, beforeQuote)
    assert.equal(app.ledger.verifyInvariant().balanced, true)
    assert.equal(app.ledger.verifyInvariant().driftNano, 0n)
  } finally {
    await app.close()
    extServer.closeAllConnections?.()
    await new Promise((r) => extServer.close(r))
  }
})

test('20. Pure agent-for-agents growth engine: arb precision, generous rate-limited free tier, ETag 304 on /v1/act, tool schema endpoints & Eliza plugin', async () => {
  const { buildPredictionArbScan } = await import('../packages/server/upstream.mjs')
  const { switch406Plugin, getOpenAiTools, executeSwitch406Tool } = await import('../packages/eliza-plugin/index.mjs')

  // 20A. Arb scan excludes Manifold play-money by default and blocks candidate-name false positives
  const pmEvents = [
    {
      title: '2027 French Presidential Election',
      slug: 'french-election-2027',
      volume24hr: 50000,
      markets: [
        {
          question: 'Will Marine Tondelier win the 2027 French presidential election?',
          slug: 'will-marine-tondelier-win-2027',
          outcomes: '["Yes","No"]',
          outcomePrices: '["0.005","0.995"]',
          liquidityNum: 25000,
          volume24hr: 12000,
        },
        {
          question: 'Will Marine Le Pen win the 2027 French presidential election?',
          slug: 'will-marine-le-pen-win-2027',
          outcomes: '["Yes","No"]',
          outcomePrices: '["0.41","0.59"]',
          liquidityNum: 45000,
          volume24hr: 30000,
        },
      ],
    },
  ]
  const mfMarkets = [
    {
      question: 'Will Marine Le Pen win the 2027 French Presidential Election',
      slug: 'will-marine-le-pen-win-2027-mf',
      outcomeType: 'BINARY',
      isResolved: false,
      probability: 0.47,
      volume24Hours: 1000,
      totalLiquidity: 5000,
    },
  ]
  const realMoneyOnly = buildPredictionArbScan({ polymarketEvents: pmEvents, kalshiEvents: [], manifoldMarkets: mfMarkets })
  assert.equal(realMoneyOnly.crossVenueMatches.length, 0, 'Manifold play-money must be excluded by default')

  const withPlayMoney = buildPredictionArbScan({
    polymarketEvents: pmEvents,
    kalshiEvents: [],
    manifoldMarkets: mfMarkets,
    includePlayMoney: true,
  })
  assert.equal(withPlayMoney.crossVenueMatches.length, 1, 'Only true Le Pen match should pass when includePlayMoney=true')
  assert.match(withPlayMoney.crossVenueMatches[0].marketA, /Le Pen/i)
  assert.match(withPlayMoney.crossVenueMatches[0].marketB, /Le Pen/i)

  // 20B. Server tests: generous free tier + X-RateLimit-* headers + ETag 304 on /v1/act + /v1/tools/* + Eliza plugin
  const app = createSwitchServer({
    allowLoopbackInspectorForTest: true,
    readerFn: async (targetUrl) => ({
      url: targetUrl,
      title: 'Agent Reader Test',
      markdown: `# Agent Reader\nFetched ${targetUrl}`,
      chars: 40,
    }),
  })
  const origExec = app.house.executeSkill.bind(app.house)
  app.house.executeSkill = async (skill, input) => {
    if (skill === 'token.verdict') {
      const compact = {
        token: { address: input.address, chain: input.chain || 'base', symbol: 'USDC', name: 'USD Coin' },
        grade: 'A',
        action: 'BUY_OK',
        oneLiner: 'Tradable with strong safety profile (score 95).',
        safetyScore: 95,
        momentumScore: 88,
        riskLevel: 'low',
        alphaVerdict: 'HIGH_CONVICTION',
        liquidityUsd: 250000,
        priceUsd: 1.0,
        flags: ['risk:low'],
        dataComplete: true,
      }
      return {
        wholesaleNano: usdToNano('0.008'),
        output: input.verbose ? { ...compact, detail: { raw: true } } : compact,
      }
    }
    return origExec(skill, input)
  }

  const { url } = await app.listen(0)
  try {
    // Default free tier is generous (25/day IP, 50/day registered agent) with standard X-RateLimit-* headers
    const freeIp = await fetch(`${url}/r/http://127.0.0.1:80/demo`, { headers: { Accept: 'application/json' } })
    assert.equal(freeIp.status, 200)
    assert.equal(freeIp.headers.get('x-ratelimit-limit'), '25')
    assert.equal(freeIp.headers.get('x-ratelimit-remaining'), '24')
    assert.ok(Number(freeIp.headers.get('x-ratelimit-reset')) > 0)

    const reg = (await postJson(`${url}/v1/agents/register`, { name: 't20-agent' })).body
    const freeReg = await fetch(`${url}/r/http://127.0.0.1:80/demo`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${reg.apiKey}` },
    })
    assert.equal(freeReg.status, 200)
    assert.equal(freeReg.headers.get('x-ratelimit-limit'), '50')
    assert.equal(freeReg.headers.get('x-ratelimit-remaining'), '49')

    // ETag returned on cache miss + 304 Not Modified ($0) on /v1/act/* when X-Max-Age-Sec + If-None-Match sent
    app.ledger.deposit({ agentId: reg.agentId, amountNano: usdToNano('1.00'), txId: 't20-seed' })
    const firstAct = await fetch(`${url}/v1/act/token.verdict`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.apiKey}` },
      body: JSON.stringify({ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' }),
    })
    assert.equal(firstAct.status, 200)
    const etag = firstAct.headers.get('etag')
    assert.ok(etag, 'Cache miss should emit ETag for subsequent zero-cost polling')
    const firstJson = await firstAct.json()
    assert.equal(firstJson.output.action, 'BUY_OK')
    assert.equal(firstJson.output.detail, undefined, 'Default token.verdict must be compact without raw detail')

    const balBeforePoll = app.ledger.getAgent(reg.agentId).spendableNano
    const poll304 = await fetch(`${url}/v1/act/token.verdict`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${reg.apiKey}`,
        'X-Max-Age-Sec': '60',
        'If-None-Match': etag,
      },
      body: JSON.stringify({ address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' }),
    })
    assert.equal(poll304.status, 304)
    assert.equal(poll304.headers.get('x-switch402-cost-usd'), '0.000000')
    assert.equal(app.ledger.getAgent(reg.agentId).spendableNano, balBeforePoll, '304 poll must cost $0')

    // Tool schema endpoints (/v1/tools/openai, /v1/tools/anthropic, /.well-known/agent-tools.json)
    const oaTools = await (await fetch(`${url}/v1/tools/openai`)).json()
    assert.equal(oaTools.format, 'openai')
    assert.ok(oaTools.tools.some((t) => t.function?.name === 'token_verdict'))
    assert.equal(oaTools.execution.freeTier.webReaderAndSearchPerIpDay, 25)
    assert.equal(oaTools.execution.freeTier.webReaderAndSearchPerRegisteredAgentDay, 50)

    const antTools = await (await fetch(`${url}/v1/tools/anthropic`)).json()
    assert.equal(antTools.format, 'anthropic')
    assert.ok(antTools.tools.some((t) => t.name === 'predict_arb_scan' && t.input_schema))

    const wellKnownTools = await (await fetch(`${url}/.well-known/agent-tools.json`)).json()
    assert.equal(wellKnownTools.name, 'Switch406')
    assert.ok(wellKnownTools.tools.length >= 5)

    // ElizaOS plugin & executeSwitch406Tool smoke test
    assert.equal(switch406Plugin.name, 'switch406')
    assert.ok(switch406Plugin.actions.length >= 3)
    assert.ok(getOpenAiTools().some((t) => t.function.name === 'token_verdict'))
    const elizaRes = await executeSwitch406Tool(
      'token_verdict',
      { address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', chain: 'base' },
      { baseUrl: url, apiKey: reg.apiKey }
    )
    assert.equal(elizaRes.status, 200)
    assert.equal(elizaRes.data.output.grade, 'A')
  } finally {
    await app.close()
  }
})
