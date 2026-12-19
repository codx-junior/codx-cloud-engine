// RFC 6238 TOTP (SHA-1, 6 digits, 30-second steps) and the otpauth URI an
// authenticator app reads from the setup QR. No external dependency: Node's
// crypto is enough for HMAC and constant-time comparison.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(buffer) {
  const bytes = Buffer.from(buffer)
  let bits = 0
  let value = 0
  let output = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
    value &= (1 << bits) - 1
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
  return output
}

export function base32Decode(text) {
  const clean = String(text ?? '')
    .toUpperCase()
    .replace(/[\s=-]/g, '')
  let bits = 0
  let value = 0
  const output = []
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char)
    if (index < 0) throw new Error('invalid base32 secret')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
    if (bits > 0) value &= (1 << bits) - 1
  }
  return Buffer.from(output)
}

export function generateTotpSecret(bytes = 20) {
  return base32Encode(randomBytes(bytes))
}

export function totpCode(secret, { time = Date.now(), step = 30, digits = 6, algorithm = 'sha1' } = {}) {
  const key = base32Decode(secret)
  const counter = Math.floor(time / 1000 / step)
  const message = Buffer.alloc(8)
  message.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  message.writeUInt32BE(counter >>> 0, 4)
  const digest = createHmac(algorithm.toLowerCase(), key).update(message).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 10 ** digits).padStart(digits, '0')
}

// Returns the matched time step, or false. The window lets the server accept
// one step of clock drift in either direction.
export function verifyTotp(secret, token, { time = Date.now(), step = 30, digits = 6, algorithm = 'sha1', window = 1 } = {}) {
  const candidate = String(token ?? '').replace(/[\s-]/g, '')
  if (!new RegExp(`^\\d{${digits}}$`).test(candidate)) return false
  let key
  try {
    key = base32Decode(secret)
  } catch {
    return false
  }
  if (!key.length) return false
  const current = Math.floor(time / 1000 / step)
  const left = Buffer.from(candidate)
  for (let offset = -window; offset <= window; offset += 1) {
    const code = totpCodeForStep(key, current + offset, { digits, algorithm })
    const right = Buffer.from(code)
    if (left.length === right.length && timingSafeEqual(left, right)) return current + offset
  }
  return false
}

function totpCodeForStep(key, counter, { digits, algorithm }) {
  const message = Buffer.alloc(8)
  message.writeUInt32BE(Math.floor(counter / 0x100000000), 0)
  message.writeUInt32BE(counter >>> 0, 4)
  const digest = createHmac(algorithm.toLowerCase(), key).update(message).digest()
  const offset = digest[digest.length - 1] & 0x0f
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  return String(binary % 10 ** digits).padStart(digits, '0')
}

export function otpauthUri({ issuer, account, secret, digits = 6, period = 30, algorithm = 'SHA1' } = {}) {
  const label = `${issuer}:${account}`
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm,
    digits: String(digits),
    period: String(period),
  })
  // Build the label segment explicitly: URLSearchParams would encode ":" and
  // the app label is a path segment, not a query value.
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`
}
