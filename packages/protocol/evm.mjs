import { createHmac, randomBytes } from 'node:crypto'

const MASK64 = 0xffffffffffffffffn
const SECP_P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const SECP_GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n
const SECP_GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n
const SECP_SQRT_EXP = (SECP_P + 1n) / 4n

const KECCAK_RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
]

const KECCAK_ROT = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
]

function rotl64(x, n) {
  const k = BigInt(n)
  return k === 0n ? x : ((x << k) | (x >> (64n - k))) & MASK64
}

function keccakF1600(s) {
  const b = new Array(25).fill(0n)
  const c = new Array(5).fill(0n)
  const d = new Array(5).fill(0n)
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]
    }
    for (let x = 0; x < 5; x++) {
      d[x] = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1)
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) s[x + 5 * y] ^= d[x]
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) {
        const newY = (2 * x + 3 * y) % 5
        b[y + 5 * newY] = rotl64(s[x + 5 * y], KECCAK_ROT[x][y])
      }
    }
    for (let y = 0; y < 5; y++) {
      const off = 5 * y
      for (let x = 0; x < 5; x++) {
        s[off + x] = b[off + x] ^ ((~b[off + ((x + 1) % 5)] & MASK64) & b[off + ((x + 2) % 5)])
      }
    }
    s[0] ^= KECCAK_RC[round]
  }
}

/**
 * Pure-Node Keccak-256 (Ethereum / EIP-712 standard 0x01 domain separator).
 * @param {string | Buffer | Uint8Array} input
 * @returns {Buffer}
 */
export function keccak256(input) {
  const data = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input)
  const rate = 136
  const padLen = rate - (data.length % rate)
  const padded = Buffer.alloc(data.length + padLen)
  data.copy(padded)
  padded[data.length] = 0x01
  padded[padded.length - 1] |= 0x80

  const state = new Array(25).fill(0n)
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < 17; i++) {
      state[i] ^= padded.readBigUInt64LE(off + i * 8)
    }
    keccakF1600(state)
  }
  const out = Buffer.alloc(32)
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(state[i], i * 8)
  return out
}

export function keccak256Hex(input) {
  return `0x${keccak256(input).toString('hex')}`
}

export function toChecksumAddress(address) {
  const hex = String(address || '').trim().toLowerCase().replace(/^0x/, '')
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`Invalid EVM address: ${address}`)
  const hash = keccak256(hex).toString('hex')
  let out = '0x'
  for (let i = 0; i < 40; i++) {
    out += parseInt(hash[i], 16) >= 8 ? hex[i].toUpperCase() : hex[i]
  }
  return out
}

function mod(a, m) {
  const r = a % m
  return r >= 0n ? r : r + m
}

function modPow(base, exp, m) {
  let res = 1n
  let b = mod(base, m)
  let e = exp
  while (e > 0n) {
    if (e & 1n) res = (res * b) % m
    b = (b * b) % m
    e >>= 1n
  }
  return res
}

function modInv(a, m) {
  return modPow(mod(a, m), m - 2n, m)
}

function jacDouble(p) {
  const [x, y, z] = p
  if (z === 0n || y === 0n) return [0n, 1n, 0n]
  const xx = (x * x) % SECP_P
  const yy = (y * y) % SECP_P
  const yyyy = (yy * yy) % SECP_P
  const s = (4n * x * yy) % SECP_P
  const m = (3n * xx) % SECP_P
  const nx = mod(m * m - 2n * s, SECP_P)
  const ny = mod(m * (s - nx) - 8n * yyyy, SECP_P)
  const nz = (2n * y * z) % SECP_P
  return [nx, ny, nz]
}

function jacAdd(p, q) {
  const [x1, y1, z1] = p
  const [x2, y2, z2] = q
  if (z1 === 0n) return q
  if (z2 === 0n) return p
  const z1z1 = (z1 * z1) % SECP_P
  const z2z2 = (z2 * z2) % SECP_P
  const u1 = (x1 * z2z2) % SECP_P
  const u2 = (x2 * z1z1) % SECP_P
  const s1 = (y1 * z2 * z2z2) % SECP_P
  const s2 = (y2 * z1 * z1z1) % SECP_P
  if (u1 === u2) return s1 === s2 ? jacDouble(p) : [0n, 1n, 0n]
  const h = mod(u2 - u1, SECP_P)
  const hh = (h * h) % SECP_P
  const hhh = (h * hh) % SECP_P
  const r = mod(s2 - s1, SECP_P)
  const v = (u1 * hh) % SECP_P
  const x3 = mod(r * r - hhh - 2n * v, SECP_P)
  const y3 = mod(r * (v - x3) - s1 * hhh, SECP_P)
  const z3 = (h * z1 * z2) % SECP_P
  return [x3, y3, z3]
}

function toAffine(p) {
  const [x, y, z] = p
  if (z === 0n) return null
  const zInv = modInv(z, SECP_P)
  const zInv2 = (zInv * zInv) % SECP_P
  return [(x * zInv2) % SECP_P, (y * zInv2 * zInv) % SECP_P]
}

function pointMul(k, px = SECP_GX, py = SECP_GY) {
  let acc = [0n, 1n, 0n]
  let addend = [px, py, 1n]
  let scalar = mod(k, SECP_N)
  while (scalar > 0n) {
    if (scalar & 1n) acc = jacAdd(acc, addend)
    addend = jacDouble(addend)
    scalar >>= 1n
  }
  return toAffine(acc)
}

function parsePrivKey(privateKeyHex) {
  const hex = String(privateKeyHex || '').trim().replace(/^0x/, '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error('Expected 32-byte hex EVM private key')
  const d = BigInt(`0x${hex}`)
  if (d <= 0n || d >= SECP_N) throw new Error('EVM private key out of curve range')
  return { d, keyBuf: Buffer.from(hex, 'hex') }
}

function bigIntToBuf32(n) {
  return Buffer.from(mod(n, 1n << 256n).toString(16).padStart(64, '0'), 'hex')
}

function rfc6979K(keyBuf, digest32, attempt = 0) {
  let v = Buffer.alloc(32, 0x01)
  let k = Buffer.alloc(32, 0x00)
  const h1 = attempt > 0
    ? Buffer.concat([digest32, Buffer.from([attempt & 0xff])])
    : digest32
  k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x00]), keyBuf, h1])).digest()
  v = createHmac('sha256', k).update(v).digest()
  k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x01]), keyBuf, h1])).digest()
  v = createHmac('sha256', k).update(v).digest()
  while (true) {
    v = createHmac('sha256', k).update(v).digest()
    const candidate = BigInt(`0x${v.toString('hex')}`)
    if (candidate >= 1n && candidate < SECP_N) return candidate
    k = createHmac('sha256', k).update(Buffer.concat([v, Buffer.from([0x00])])).digest()
    v = createHmac('sha256', k).update(v).digest()
  }
}

export function deriveEvmAddress(privateKeyHex) {
  const { d } = parsePrivKey(privateKeyHex)
  const [x, y] = pointMul(d)
  const pub64 = Buffer.concat([bigIntToBuf32(x), bigIntToBuf32(y)])
  return toChecksumAddress(`0x${keccak256(pub64).subarray(12).toString('hex')}`)
}

export function secp256k1SignDigest(privateKeyHex, digest32) {
  const { d, keyBuf } = parsePrivKey(privateKeyHex)
  const zBuf = Buffer.isBuffer(digest32) ? digest32 : Buffer.from(String(digest32).replace(/^0x/, ''), 'hex')
  if (zBuf.length !== 32) throw new Error('Expected 32-byte digest')
  const z = BigInt(`0x${zBuf.toString('hex')}`)
  for (let attempt = 0; attempt < 32; attempt++) {
    const k = rfc6979K(keyBuf, zBuf, attempt)
    const pt = pointMul(k)
    if (!pt) continue
    const [rx, ry] = pt
    const r = rx % SECP_N
    if (r === 0n) continue
    let s = (modInv(k, SECP_N) * mod(z + r * d, SECP_N)) % SECP_N
    if (s === 0n) continue
    let recId = (rx >= SECP_N ? 2 : 0) | Number(ry & 1n)
    if (s > SECP_N / 2n) {
      s = SECP_N - s
      recId ^= 1
    }
    const v = 27 + recId
    const rHex = r.toString(16).padStart(64, '0')
    const sHex = s.toString(16).padStart(64, '0')
    return {
      rHex: `0x${rHex}`,
      sHex: `0x${sHex}`,
      v,
      signatureHex: `0x${rHex}${sHex}${v.toString(16).padStart(2, '0')}`,
    }
  }
  throw new Error('Failed to generate valid secp256k1 signature')
}

export function secp256k1RecoverAddress(digest32, signatureHex) {
  const zBuf = Buffer.isBuffer(digest32) ? digest32 : Buffer.from(String(digest32).replace(/^0x/, ''), 'hex')
  const sigClean = String(signatureHex || '').trim().replace(/^0x/, '').toLowerCase()
  if (zBuf.length !== 32 || !/^[0-9a-f]{130}$/.test(sigClean)) {
    throw new Error('Invalid digest or 65-byte EVM signature')
  }
  const r = BigInt(`0x${sigClean.slice(0, 64)}`)
  const s = BigInt(`0x${sigClean.slice(64, 128)}`)
  const rawV = parseInt(sigClean.slice(128, 130), 16)
  const recId = rawV >= 27 ? rawV - 27 : rawV
  if (r <= 0n || r >= SECP_N || s <= 0n || s >= SECP_N || recId < 0 || recId > 3) {
    throw new Error('Signature scalar out of range')
  }
  const x = r + (recId >= 2 ? SECP_N : 0n)
  if (x >= SECP_P) throw new Error('Recovered X coordinate exceeds field prime')
  const ySq = mod(x * x * x + 7n, SECP_P)
  let y = modPow(ySq, SECP_SQRT_EXP, SECP_P)
  if ((y * y) % SECP_P !== ySq) throw new Error('Point is not on secp256k1')
  if (Number(y & 1n) !== (recId & 1)) y = SECP_P - y

  const z = BigInt(`0x${zBuf.toString('hex')}`)
  const rInv = modInv(r, SECP_N)
  const u1 = mod(-z * rInv, SECP_N)
  const u2 = mod(s * rInv, SECP_N)
  const [gx, gy] = pointMul(u1, SECP_GX, SECP_GY) || [0n, 0n]
  const [rx, ry] = pointMul(u2, x, y) || [0n, 0n]
  const qPt = toAffine(jacAdd(u1 === 0n ? [0n, 1n, 0n] : [gx, gy, 1n], [rx, ry, 1n]))
  if (!qPt) throw new Error('Failed to recover signer point')
  const pub64 = Buffer.concat([bigIntToBuf32(qPt[0]), bigIntToBuf32(qPt[1])])
  return toChecksumAddress(`0x${keccak256(pub64).subarray(12).toString('hex')}`)
}

function encAddress32(addr) {
  return Buffer.from(String(addr).trim().toLowerCase().replace(/^0x/, '').padStart(64, '0'), 'hex')
}

function encUint256(val) {
  return bigIntToBuf32(BigInt(val))
}

function encBytes32(hex) {
  const clean = String(hex).trim().toLowerCase().replace(/^0x/, '').padStart(64, '0')
  return Buffer.from(clean.slice(0, 64), 'hex')
}

const EIP712_DOMAIN_TYPEHASH = keccak256('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)')
const TRANSFER_AUTH_TYPEHASH = keccak256(
  'TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)'
)

export function eip3009TransferDigest({ name = 'USD Coin', version = '2', chainId = 8453, verifyingContract, authorization }) {
  const domainSep = keccak256(
    Buffer.concat([
      EIP712_DOMAIN_TYPEHASH,
      keccak256(String(name)),
      keccak256(String(version)),
      encUint256(chainId),
      encAddress32(verifyingContract),
    ])
  )
  const structHash = keccak256(
    Buffer.concat([
      TRANSFER_AUTH_TYPEHASH,
      encAddress32(authorization.from),
      encAddress32(authorization.to),
      encUint256(authorization.value),
      encUint256(authorization.validAfter),
      encUint256(authorization.validBefore),
      encBytes32(authorization.nonce),
    ])
  )
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domainSep, structHash]))
}

export function buildSignedEip3009PaymentHeader({ privateKeyHex, requirement, resource = null }) {
  const from = deriveEvmAddress(privateKeyHex)
  const to = toChecksumAddress(requirement.payTo)
  const asset = toChecksumAddress(requirement.asset)
  const chainId = Number(String(requirement.network || 'eip155:8453').split(':')[1] || 8453)
  const validBefore = Math.floor(Date.now() / 1000) + Math.min(Math.max(Number(requirement.maxTimeoutSeconds || 60), 15), 3600)
  const nonce = `0x${randomBytes(32).toString('hex')}`
  const authorization = {
    from,
    to,
    value: String(requirement.amount),
    validAfter: '0',
    validBefore: String(validBefore),
    nonce,
  }
  const digest = eip3009TransferDigest({
    name: requirement.extra?.name || 'USD Coin',
    version: requirement.extra?.version || '2',
    chainId,
    verifyingContract: asset,
    authorization,
  })
  const { signatureHex } = secp256k1SignDigest(privateKeyHex, digest)
  const payload = {
    x402Version: 2,
    ...(resource ? { resource } : {}),
    accepted: requirement,
    payload: {
      signature: signatureHex,
      authorization,
    },
  }
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

export function verifySignedEip3009PaymentHeader({ paymentHeader, requirement }) {
  const parsed = JSON.parse(Buffer.from(String(paymentHeader), 'base64').toString('utf8'))
  const auth = parsed?.payload?.authorization
  const sig = parsed?.payload?.signature
  if (!auth || !sig) throw new Error('Missing EIP-3009 authorization or signature')
  const chainId = Number(String(requirement.network || 'eip155:8453').split(':')[1] || 8453)
  const digest = eip3009TransferDigest({
    name: requirement.extra?.name || 'USD Coin',
    version: requirement.extra?.version || '2',
    chainId,
    verifyingContract: toChecksumAddress(requirement.asset),
    authorization: auth,
  })
  const recovered = secp256k1RecoverAddress(digest, sig)
  if (recovered.toLowerCase() !== String(auth.from).toLowerCase()) {
    throw new Error(`Signature signer mismatch: recovered ${recovered} != ${auth.from}`)
  }
  if (String(auth.to).toLowerCase() !== String(requirement.payTo).toLowerCase()) {
    throw new Error(`payTo mismatch: ${auth.to} != ${requirement.payTo}`)
  }
  if (BigInt(auth.value) < BigInt(requirement.amount)) {
    throw new Error(`amount too low: ${auth.value} < ${requirement.amount}`)
  }
  return { ok: true, signer: recovered, authorization: auth }
}
