// Pure pieces of the admin auth flow: RFC 6238 TOTP vectors, base32/otpauth
// formatting and a known-good QR matrix (level M, version 1).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  otpauthUri,
  totpCode,
  verifyTotp,
} from '../lib/totp.mjs'
import { qrMatrix, qrSvg } from '../lib/qr.mjs'

const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'))

test('TOTP matches the RFC 6238 SHA-1 test vectors', () => {
  assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  const cases = [
    [59000, '287082'],
    [1111111109000, '081804'],
    [1111111111000, '050471'],
    [1234567890000, '005924'],
    [2000000000000, '279037'],
    [20000000000000, '353130'],
  ]
  for (const [time, expected] of cases) {
    assert.equal(totpCode(RFC_SECRET, { time }), expected, `time ${time}`)
  }
})

test('TOTP verification enforces digits and the clock-drift window', () => {
  const time = 1234567890000
  const code = totpCode(RFC_SECRET, { time })
  assert.equal(verifyTotp(RFC_SECRET, code, { time }), Math.floor(time / 1000 / 30))
  assert.equal(verifyTotp(RFC_SECRET, code, { time: time + 30000 }), Math.floor(time / 1000 / 30))
  assert.equal(verifyTotp(RFC_SECRET, code, { time: time + 90000 }), false)
  assert.equal(verifyTotp(RFC_SECRET, '12345', { time }), false)
  assert.equal(verifyTotp(RFC_SECRET, 'abcdef', { time }), false)
  assert.equal(verifyTotp('not base32!', code, { time }), false)
})

test('base32 secrets round-trip and the otpauth URI keeps its label readable', () => {
  const secret = generateTotpSecret()
  assert.match(secret, /^[A-Z2-7]{32}$/)
  assert.equal(base32Decode(secret).length, 20)
  assert.equal(base32Encode(base32Decode(RFC_SECRET)), RFC_SECRET)
  const uri = otpauthUri({ issuer: 'codx-cloud-engine', account: 'admin@example.test', secret })
  assert.match(uri, /^otpauth:\/\/totp\/codx-cloud-engine%3Aadmin%40example\.test\?/)
  const params = new URL(uri.replace('otpauth://', 'https://')).searchParams
  assert.equal(params.get('secret'), secret)
  assert.equal(params.get('issuer'), 'codx-cloud-engine')
  assert.equal(params.get('digits'), '6')
  assert.equal(params.get('period'), '30')
})

test('QR encoding matches a known version-1 matrix and renders SVG', () => {
  const expected = [
    '111111101011001111111',
    '100000101110001000001',
    '101110101110101011101',
    '101110100101001011101',
    '101110101000101011101',
    '100000100011101000001',
    '111111101010101111111',
    '000000000101100000000',
    '100111111000110010111',
    '111100000010110001100',
    '001010101010010000111',
    '100100001001010100100',
    '011111101000000011010',
    '000000001000111111010',
    '111111101110111010100',
    '100000101001111011101',
    '101110101101100101010',
    '101110101011011000000',
    '101110100111111111111',
    '100000100100101111111',
    '111111101011111000000',
  ]
  const result = qrMatrix('hello world!')
  assert.equal(result.version, 1)
  assert.equal(result.mask, 6)
  const actual = result.matrix.map((row) => row.map((value) => (value ? '1' : '0')).join(''))
  assert.deepEqual(actual, expected)
  const svg = qrSvg('hello world!')
  assert.match(svg, /^<svg [^>]+role="img"/)
  assert.match(svg, /<path d="M/)
  assert.match(svg, /viewBox="0 0 29 29"/)
  assert.equal(qrMatrix('x'.repeat(650)).version, 20)
  assert.throws(() => qrMatrix('x'.repeat(700)), /too large/)
})
