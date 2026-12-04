import { deflateSync } from 'node:zlib'

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const FONT_5X7 = {
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '/': ['00001', '00010', '00100', '00100', '01000', '10000', '00000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '%': ['11001', '11010', '00100', '00100', '01011', '10011', '00000'],
  '$': ['00100', '01111', '10100', '01110', '00101', '11110', '00100'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii')
  const lenBuf = Buffer.alloc(4)
  lenBuf.writeUInt32BE(data.length, 0)
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf])
}

function fillRect(rgb, width, height, x0, y0, w, h, color) {
  const [r, g, b] = color
  const xEnd = Math.min(width, x0 + w)
  const yEnd = Math.min(height, y0 + h)
  for (let y = Math.max(0, y0); y < yEnd; y++) {
    for (let x = Math.max(0, x0); x < xEnd; x++) {
      const idx = (y * width + x) * 3
      rgb[idx] = r
      rgb[idx + 1] = g
      rgb[idx + 2] = b
    }
  }
}

function drawText(rgb, width, height, xStart, yStart, text, scale, color) {
  const upper = String(text || '').toUpperCase()
  let cx = xStart
  for (const ch of upper) {
    const glyph = FONT_5X7[ch] || FONT_5X7[' ']
    for (let gy = 0; gy < 7; gy++) {
      const row = glyph[gy]
      for (let gx = 0; gx < 5; gx++) {
        if (row[gx] === '1') {
          fillRect(rgb, width, height, cx + gx * scale, yStart + gy * scale, scale, scale, color)
        }
      }
    }
    cx += 6 * scale
  }
}

let cachedOgPng = null

/**
 * Pure-Node zero-dependency 1200x630 PNG social preview card for `/og.png`.
 * @returns {Buffer}
 */
export function renderSwitch406OgPng() {
  if (cachedOgPng) return cachedOgPng
  const width = 1200
  const height = 630
  const rgb = Buffer.alloc(width * height * 3)

  // Fill deep slate background (#080c14)
  fillRect(rgb, width, height, 0, 0, width, height, [8, 12, 20])
  // Outer border (#1e293b) + inner card (#101726)
  fillRect(rgb, width, height, 48, 48, 1104, 534, [30, 41, 59])
  fillRect(rgb, width, height, 50, 50, 1100, 530, [16, 23, 38])
  // Top accent bar (#4ade80 green -> #38bdf8 cyan)
  fillRect(rgb, width, height, 50, 50, 550, 8, [74, 222, 128])
  fillRect(rgb, width, height, 600, 50, 550, 8, [56, 189, 248])

  drawText(rgb, width, height, 96, 108, 'SWITCH406', 10, [74, 222, 128])
  drawText(rgb, width, height, 96, 212, 'UNIVERSAL X402 CLEARINGHOUSE & AGENT GRID', 4, [56, 189, 248])
  drawText(rgb, width, height, 96, 286, 'PAY ANY X402 API WITH SPEND-CAPPED KEYS', 3, [226, 232, 240])
  drawText(rgb, width, height, 96, 338, '50% FAST CACHE - WEBHOOK TRIGGERS - KEEP 90%', 3, [148, 163, 184])
  drawText(rgb, width, height, 96, 390, 'POLYMARKET ARB + MULTI-CHAIN ALPHA + LEAN MCP', 3, [148, 163, 184])

  // Footer pill
  fillRect(rgb, width, height, 96, 470, 840, 56, [20, 40, 32])
  drawText(rgb, width, height, 118, 488, 'HTTPS://SWITCH406.COM  -  BASE & SOLANA USDC', 3, [74, 222, 128])

  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0
    rgb.copy(raw, y * stride + 1, y * width * 3, (y + 1) * width * 3)
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB color type
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  cachedOgPng = Buffer.concat([
    PNG_SIG,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  return cachedOgPng
}
