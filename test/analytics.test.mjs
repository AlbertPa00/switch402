import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NanoLedger } from '../packages/server/ledger.mjs'
import { usdToNano } from '../packages/protocol/index.mjs'

test('analytics: payerKey threads through reservation into SETTLE events and analytics.jsonl', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw402-an-'))
  const ledger = new NanoLedger({ dataDir: dir })

  const seller = ledger.registerAgent({ name: 'seller' })
  const buyer = ledger.registerAgent({ name: 'buyer' })

  // fund the buyer directly (test-only: use deposit)
  ledger.deposit({ agentId: buyer.agentId, amountNano: usdToNano('1.00'), rail: 'test', txId: 'tx_1' })

  // reserve with payerKey and settle p2p
  const rsv = ledger.reserve(buyer.agentId, usdToNano('0.02'), 'call', null, 'w:0xabc')
  assert.ok(rsv, 'reservation created')
  const st = ledger.settleP2P({
    reservationId: rsv,
    buyerId: buyer.agentId,
    sellerId: seller.agentId,
    capability: 'act:token.verdict',
    grossNano: usdToNano('0.01'),
    units: 1,
    latencyMs: 5,
  })
  assert.ok(st.receiptId)

  // house + platform settles without payerKey (should still log)
  const rsv2 = ledger.reserve(buyer.agentId, usdToNano('0.02'), 'call', null, 'w:0xabc')
  ledger.settleHouse({ reservationId: rsv2, buyerId: buyer.agentId, capability: 'llm:test', wholesaleNano: usdToNano('0.008') })

  ledger.consumeSandboxCall(buyer.agentId)

  // analytics file exists with the right events
  const file = path.join(dir, 'analytics.jsonl')
  assert.ok(fs.existsSync(file), 'analytics.jsonl written')
  const events = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const types = events.map((e) => e.type)
  assert.ok(types.includes('SETTLE_P2P'))
  assert.ok(types.includes('SETTLE_HOUSE'))
  assert.ok(types.includes('SANDBOX_USE'))
  const p2p = events.find((e) => e.type === 'SETTLE_P2P')
  assert.equal(p2p.payerKey, 'w:0xabc')
  assert.equal(p2p.capability, 'act:token.verdict')
  assert.equal(p2p.grossNano, usdToNano('0.01').toString())

  // WAL events carry payerKey too
  const wal = fs.readFileSync(path.join(dir, 'ledger.wal.jsonl'), 'utf8')
  assert.ok(wal.includes('"payerKey":"w:0xabc"'))

  ledger.close()
  fs.rmSync(dir, { recursive: true, force: true })
})
