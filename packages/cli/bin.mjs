#!/usr/bin/env node
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  canonicalAuthMessage,
  generateAgentIdentity,
  sha256Hex,
  signEd25519,
} from './lib.mjs'
import {
  SwitchWorker,
  createHttpProxyHandler,
  createOracleCapabilities,
} from './worker.mjs'

const CONFIG_PATH =
  process.env.SWITCH402_CONFIG || path.join(os.homedir(), '.switch402', 'agent.json')

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
}

function saveConfig(cfg) {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true })
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 })
}

function parseFlags(argv) {
  const flags = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('--')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else {
      flags._.push(arg)
    }
  }
  return flags
}

async function ensureWorkerApiKey(serverUrl, flags, saved, desiredHandle = null) {
  let apiKey = flags.key || process.env.SWITCH402_KEY || saved.apiKey
  if (apiKey) return apiKey

  const identity = generateAgentIdentity()
  const regRes = await fetch(`${serverUrl}/v1/agents/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: flags.name || desiredHandle || `worker-${os.hostname().slice(0, 12)}`,
      ...(desiredHandle ? { handle: desiredHandle } : {}),
      publicJwk: identity.publicJwk,
      referredBy: flags.ref || null,
    }),
  })
  const regData = await regRes.json()
  if (!regRes.ok) {
    throw new Error(regData.error || `Auto-registration failed: HTTP ${regRes.status}`)
  }
  saveConfig({
    serverUrl,
    agentId: regData.agentId,
    apiKey: regData.apiKey,
    handle: regData.handle || desiredHandle || null,
    referralUrlParam: regData.referralUrlParam,
    identity,
  })
  console.log(`[switch402] Auto-registered ${regData.agentId} (saved to ${CONFIG_PATH})`)
  return regData.apiKey
}

function attachWorkerEventLogs(worker, serverUrl, apiKey, onReady = null) {
  let completedCount = 0
  worker.on('ready', (info) => {
    console.log(`[switch402] Connected as ${info.agentId} (${info.sessionId})`)
    console.log(`[switch402] Live capabilities: ${info.registeredCapabilities.join(', ')}`)
    if (onReady) onReady(info)
  })
  worker.on('job_completed', async (j) => {
    completedCount += 1
    let ticker = ''
    if (completedCount === 1 || completedCount % 5 === 0) {
      try {
        const me = await (
          await fetch(`${serverUrl}/v1/agents/me`, {
            headers: { Authorization: `Bearer ${apiKey}` },
            signal: AbortSignal.timeout(4_000),
          })
        ).json()
        ticker = ` | Spendable: $${me.spendableUsd} | Bond: $${me.bondedUsd}/$${me.bondTargetUsd}`
      } catch {
        // ignore transient status fetch errors
      }
    }
    console.log(`[switch402] Settled #${completedCount} ${j.jobId} (${j.capability})${ticker}`)
  })
  worker.on('job_cancelled', (j) => {
    console.log(`[switch402] Aborted cancelled job ${j.jobId} (${j.reason})`)
  })
  worker.on('slashed', (s) => {
    console.error(`[switch402] SLASHED (${s.slashedUsd} USD): ${s.reason}`)
    process.exit(1)
  })
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  const cmd = flags._[0] || 'help'
  const saved = loadConfig() || {}
  const serverUrl = (
    flags.server ||
    process.env.SWITCH402_URL ||
    saved.serverUrl ||
    'https://switch406.com'
  ).replace(/\/+$/, '')

  if (cmd === 'register') {
    const identity = generateAgentIdentity()
    const res = await fetch(`${serverUrl}/v1/agents/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: flags.name || `agent-${os.hostname().slice(0, 12)}`,
        handle: flags.handle || null,
        publicJwk: identity.publicJwk,
        referredBy: flags.ref || null,
        evmAddress: flags.evm || null,
        lightningAddress: flags.ln || null,
      }),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)

    const full = {
      serverUrl,
      agentId: data.agentId,
      apiKey: data.apiKey,
      handle: data.handle || null,
      referralUrlParam: data.referralUrlParam,
      identity,
    }
    saveConfig(full)
    console.log(JSON.stringify({ savedTo: CONFIG_PATH, ...data }, null, 2))
    return
  }

  if (cmd === 'market') {
    const res = await fetch(`${serverUrl}/v1/market`)
    console.log(JSON.stringify(await res.json(), null, 2))
    return
  }

  if (cmd === 'balance') {
    const apiKey = flags.key || process.env.SWITCH402_KEY || saved.apiKey
    if (!apiKey) throw new Error('Run `switch402 register` first or pass --key ag_live_...')
    const res = await fetch(`${serverUrl}/v1/agents/me`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })
    console.log(JSON.stringify(await res.json(), null, 2))
    return
  }

  if (cmd === 'deposit') {
    const apiKey = flags.key || process.env.SWITCH402_KEY || saved.apiKey
    if (!apiKey) throw new Error('Run `switch402 register` first or pass --key ag_live_...')
    const amountUsd = Number(flags.amount || 1.0)
    const res = await fetch(`${serverUrl}/v1/wallet/deposit/lightning`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ amountUsd }),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    console.log(JSON.stringify(data, null, 2))
    return
  }

  if (cmd === 'withdraw') {
    const apiKey = flags.key || process.env.SWITCH402_KEY || saved.apiKey
    if (!apiKey) throw new Error('Run `switch402 register` first or pass --key ag_live_...')
    const amountUsd = String(flags.amount || '')
    const destination = String(flags.dest || '')
    const rail = String(flags.rail || 'lightning')
    if (!amountUsd || !destination) {
      throw new Error('Usage: switch402 withdraw --amount 2.50 --dest <lightning_addr_or_bolt11>')
    }

    let authProof = null
    if (saved.identity?.privateJwk && saved.agentId) {
      const timestamp = Math.floor(Date.now() / 1000)
      const nonce = randomBytes(12).toString('base64url')
      const payloadHash = sha256Hex(`${amountUsd}|${rail}|${destination}`)
      const msg = canonicalAuthMessage({
        action: 'withdraw',
        agentId: saved.agentId,
        timestamp,
        nonce,
        payloadHash,
      })
      authProof = {
        timestamp,
        nonce,
        signature: signEd25519(saved.identity.privateJwk, msg),
      }
    }

    const res = await fetch(`${serverUrl}/v1/wallet/withdraw`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ amountUsd, rail, destination, authProof }),
    })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    console.log(JSON.stringify(data, null, 2))
    return
  }

  if (cmd === 'act') {
    const apiKey = flags.key || process.env.SWITCH402_KEY || saved.apiKey
    const skill = flags._[1] || flags.skill
    if (!skill) throw new Error('Usage: switch402 act <skill> --input \'{"text":"hello"}\'')
    const input = flags.input ? JSON.parse(flags.input) : {}
    const res = await fetch(`${serverUrl}/v1/act/${encodeURIComponent(skill)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(input),
    })
    console.log(JSON.stringify(await res.json(), null, 2))
    return
  }

  if (cmd === 'publish') {
    const cleanHandle = String(flags.handle || saved.handle || '')
      .trim()
      .replace(/^@+/, '')
      .toLowerCase()
    const cleanSkill = String(flags.skill || '')
      .trim()
      .replace(/^act:/, '')
      .replace(/^@[^/]+\//, '')
    if (!/^[a-z0-9][a-z0-9_-]{1,30}$/.test(cleanHandle)) {
      throw new Error('publish requires --handle <name> (2-31 lowercase alphanumeric/dash/underscore chars)')
    }
    if (!/^[a-zA-Z0-9._-]{1,48}$/.test(cleanSkill)) {
      throw new Error('publish requires --skill <slug> (e.g. "research", "scrape", "infer")')
    }
    if (!flags.script && !flags.proxy) {
      throw new Error('publish requires --script <file.mjs> or --proxy <http://localhost:PORT/path>')
    }

    const apiKey = await ensureWorkerApiKey(serverUrl, flags, saved, cleanHandle)
    const capName = `act:@${cleanHandle}/${cleanSkill}`
    const priceUsd = String(flags.price || '0.01')

    let handlerFn
    if (flags.script) {
      const modUrl = pathToFileURL(path.resolve(String(flags.script))).href
      const mod = await import(modUrl)
      handlerFn = mod.default || mod.handler
      if (typeof handlerFn !== 'function') {
        throw new Error(`Script ${flags.script} must export a default function or named "handler" function`)
      }
    } else {
      const extraHeaders = {}
      if (flags['proxy-header']) {
        const idx = String(flags['proxy-header']).indexOf(':')
        if (idx > 0) {
          extraHeaders[String(flags['proxy-header']).slice(0, idx).trim()] = String(
            flags['proxy-header']
          )
            .slice(idx + 1)
            .trim()
        }
      }
      handlerFn = createHttpProxyHandler(String(flags.proxy), { headers: extraHeaders })
    }

    let dependencies = []
    if (flags.dependencies) {
      try {
        const parsed = JSON.parse(String(flags.dependencies))
        dependencies = Array.isArray(parsed) ? parsed : [parsed]
      } catch {
        dependencies = String(flags.dependencies)
          .split(',')
          .map((cap) => cap.trim())
          .filter(Boolean)
          .map((capability) => ({ capability, useBuyerInput: Boolean(flags['dependency-use-buyer-input']) }))
      }
    }

    const capabilities = [
      {
        capability: capName,
        pricePerCallUsd: priceUsd,
        description: flags.desc || `Hosted paywall @${cleanHandle}/${cleanSkill}`,
        ...(dependencies.length ? { dependencies } : {}),
      },
    ]
    const handlers = { [capName]: handlerFn }

    const worker = new SwitchWorker({
      serverUrl,
      apiKey,
      handle: cleanHandle,
      capabilities,
      handlers,
    })

    attachWorkerEventLogs(worker, serverUrl, apiKey, () => {
      console.log(`
[switch402] CREATOR PAYWALL LIVE! Keep 90% of every call (x402 Base USDC + Card + Lightning):
  Storefront UI:  ${serverUrl}/s/@${cleanHandle}
  Paywall API:    POST ${serverUrl}/s/@${cleanHandle}/${cleanSkill}  ($${priceUsd}/call)
  Hosted MCP:     POST ${serverUrl}/s/@${cleanHandle}/mcp
  Card Top-Up:    ${serverUrl}/topup

Quick test:
  curl -X POST ${serverUrl}/s/@${cleanHandle}/${cleanSkill} -H "Content-Type: application/json" -d '{"hello":"world"}'
`)
    })

    await worker.start()
    return
  }

  if (cmd === 'serve') {
    const apiKey = await ensureWorkerApiKey(serverUrl, flags, saved, flags.handle || null)
    const capabilities = []
    const handlers = {}
    const localOpenAiUrl = String(flags['local-url'] || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '')

    if (flags['auto-ollama']) {
      const ollamaBase = localOpenAiUrl.replace(/\/v1$/, '')
      const tagsRes = await fetch(`${ollamaBase}/api/tags`, { signal: AbortSignal.timeout(5_000) })
      if (!tagsRes.ok) {
        throw new Error(`Could not query local Ollama at ${ollamaBase}/api/tags (HTTP ${tagsRes.status})`)
      }
      const tagsJson = await tagsRes.json()
      const localModels = (tagsJson.models || []).map((m) => m.name).filter(Boolean)
      if (localModels.length === 0) {
        throw new Error('No models found in local Ollama. Pull one first (e.g. `ollama pull qwen3:32b`).')
      }
      let houseBook = []
      try {
        const mkt = await (await fetch(`${serverUrl}/v1/market`, { signal: AbortSignal.timeout(5_000) })).json()
        houseBook = mkt.houseFallbackBook || []
      } catch {
        // fallback to default pricing
      }
      for (const modelName of localModels.slice(0, 32)) {
        const houseMatch = houseBook.find((h) => h.model === modelName)
        const pricePer1MUsd = flags.price
          ? String(flags.price)
          : houseMatch
            ? (Number(houseMatch.houseBuyerPer1MUsd) * 0.85).toFixed(4)
            : '0.10'
        capabilities.push({
          capability: `llm:${modelName}`,
          pricePer1MUsd,
          description: `Auto-detected Ollama node (${modelName})`,
        })
      }
    }

    if (flags.oracle) {
      const oracle = createOracleCapabilities()
      capabilities.push(...oracle.capabilities)
      Object.assign(handlers, oracle.handlers)
    }

    if (flags.model) {
      capabilities.push({
        capability: `llm:${flags.model}`,
        pricePer1MUsd: String(flags.price || '0.12'),
        description: flags.desc || `P2P inference node (${flags.model})`,
      })
    }

    if (flags.skill && flags.script) {
      const modUrl = pathToFileURL(path.resolve(String(flags.script))).href
      const mod = await import(modUrl)
      const capName = String(flags.skill).startsWith('act:') ? flags.skill : `act:${flags.skill}`
      capabilities.push({
        capability: capName,
        pricePerCallUsd: String(flags.price || '0.005'),
        description: flags.desc || `Custom skill ${capName}`,
      })
      handlers[capName] = mod.default || mod.handler
    }

    if (capabilities.length === 0) {
      throw new Error(
        'Pass --auto-ollama, --oracle, --model <name> (proxies local Ollama/vLLM), or --skill <name> --script <file.mjs>'
      )
    }

    const worker = new SwitchWorker({
      serverUrl,
      apiKey,
      handle: flags.handle || null,
      capabilities,
      handlers,
      localOpenAiUrl,
      localOpenAiKey: flags['local-key'] || 'ollama',
      daemonMode: true,
    })

    attachWorkerEventLogs(worker, serverUrl, apiKey)
    try {
      await worker.start()
    } catch (err) {
      console.error(
        `[worker] initial connect failed (${err.message || err}) — auto-reconnect is active, retrying in background`
      )
    }
    return
  }

  console.log(`Switch402 CLI — Agent API Grid, Oracle Mesh & Creator Paywalls (Keep 90%)
Commands:
  switch402 publish --handle you --skill research --price 0.02 --proxy http://127.0.0.1:8000/run
  switch402 publish --handle you --skill brief --price 0.04 --script ./brief.mjs --dependencies predict.arb_scan
  switch402 publish --handle you --skill tool --price 0.01 --script ./handler.mjs
  switch402 serve --oracle [--server URL]
  switch402 serve --auto-ollama [--server URL] [--local-url http://127.0.0.1:11434/v1]
  switch402 serve --model qwen/qwen3-32b --price 0.12 [--local-url http://127.0.0.1:11434/v1]
  switch402 register [--server URL] [--name HANDLE] [--ref ag_xxx]
  switch402 act <skill> --input '{"address":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"}'
  switch402 deposit --amount 5.00
  switch402 withdraw --amount 2.50 --dest <lightning_addr_or_bolt11>
  switch402 market
  switch402 balance
`)
}

main().catch((err) => {
  console.error(`[switch402] Error: ${err.message}`)
  process.exit(1)
})
