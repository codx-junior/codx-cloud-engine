// Pure SSH public-key helpers: validation, canonical form and fingerprint.
//
// Keys are registered in the project (the `ssh_keys` table) and later enrolled
// in a guest's /root/.ssh/authorized_keys, either when the server is created or
// from the server page. Both paths use the same parser so a key that passes
// registration can never fail (or inject shell syntax) when it reaches a guest.

import { createHash } from 'node:crypto'

// OpenSSH key types in common use, plus their certificate forms. The list is
// intentionally explicit: rejecting an unknown type is safer than writing an
// arbitrary first token into authorized_keys.
const KEY_TYPE =
  /^(?:ssh-(?:rsa|dss|ed25519)(?:-cert-v01@openssh\.com)?|ecdsa-sha2-nistp(?:256|384|521)(?:-cert-v01@openssh\.com)?|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/
// Base64 as it appears in an OpenSSH public key. Padding is optional in
// authorized_keys, so accept both forms and compare against the canonical blob.
const BASE64_BLOB = /^[A-Za-z0-9+/]+={0,2}$/
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/

// Canonicalize a pasted public key. Returns `type blob[ comment]` on success and
// throws an Error with a user-readable reason otherwise.
export function normalizePublicKey(value) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error('public_key is required')
  if (CONTROL_CHARS.test(text)) throw new Error('public_key must not contain control characters or newlines')
  const parts = text.split(/\s+/)
  if (parts.length < 2) throw new Error('public_key must contain a key type and a base64 key')
  const [type, blob, ...rest] = parts
  if (!KEY_TYPE.test(type)) throw new Error(`unsupported SSH key type: ${type}`)
  if (!BASE64_BLOB.test(blob)) throw new Error('public_key must contain a base64 key body')
  const decoded = Buffer.from(blob, 'base64')
  if (!decoded.length) throw new Error('public_key has an empty key body')
  const canonical = decoded.toString('base64').replace(/=+$/, '')
  if (canonical !== blob.replace(/=+$/, '')) throw new Error('public_key key body is not valid base64')
  const comment = rest.join(' ').trim()
  if (comment.length > 256) throw new Error('public_key comment is limited to 256 characters')
  return `${type} ${blob}${comment ? ` ${comment}` : ''}`
}

// The base64 wire blob of a public key (second whitespace-separated field).
export function sshKeyBlob(publicKey) {
  const text = String(publicKey ?? '').trim()
  if (!text) return ''
  const parts = text.split(/\s+/)
  return parts.length >= 2 ? parts[1] : ''
}

// OpenSSH-compatible fingerprint over the decoded key blob.
export function sshFingerprint(publicKey) {
  const blob = sshKeyBlob(publicKey)
  if (!blob) throw new Error('not an SSH public key')
  const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')
  return `SHA256:${digest}`
}

// True when two public keys carry the same key blob (comments may differ).
export function sameSshKey(left, right) {
  const a = sshKeyBlob(left)
  const b = sshKeyBlob(right)
  return Boolean(a) && a === b
}
