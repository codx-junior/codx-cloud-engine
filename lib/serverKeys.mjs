// Authorized SSH keys of one server. The NoCloud seed is the source of truth:
// every path that changes a server's keys (create, rebuild, attach, detach)
// rewrites it, so the guest, the seed and the server page agree.

import { db } from './db.mjs'
import * as access from './access.mjs'
import * as engine from './qemu.mjs'
import { sshFingerprint } from './sshKeys.mjs'

function keyComment(publicKey) {
  const parts = String(publicKey || '').trim().split(/\s+/)
  return parts.length > 2 ? parts.slice(2).join(' ') : ''
}

// The tenant keys enrolled on a server, joined with the registry entry that
// registered each one. A key that was unregistered from the project but is
// still enrolled on the server stays visible (registered: false) so the
// operator can still remove it from the machine.
export function attachedSshKeys(server, { managementKey = access.managementPublicKey() } = {}) {
  const keys = engine.seedTenantKeysFor(server.id, managementKey)
  return keys.map((publicKey) => {
    let fingerprint = ''
    try {
      fingerprint = sshFingerprint(publicKey)
    } catch {
      fingerprint = ''
    }
    const active = fingerprint
      ? db
          .prepare('select * from ssh_keys where fingerprint = ? and deleted_at is null order by id desc limit 1')
          .get(fingerprint)
      : null
    const any = active
      ? active
      : fingerprint
        ? db.prepare('select * from ssh_keys where fingerprint = ? order by id desc limit 1').get(fingerprint)
        : null
    return {
      id: active?.id ?? null,
      name: active?.name || any?.name || keyComment(publicKey) || 'ssh key',
      fingerprint: fingerprint || any?.fingerprint || '',
      public_key: publicKey,
      registered: Boolean(active),
      unregistered: Boolean(any && !active),
      created: active?.created || null,
    }
  })
}

// Find a currently registered SSH key by id or name (the Hetzner addressable
// fields). Kept here so every route resolves keys the same way.
export function registeredSshKey(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  return (
    db
      .prepare('select * from ssh_keys where (id = ? or name = ?) and deleted_at is null')
      .get(Number(text) || 0, text) || null
  )
}

// Resolve an identifier used against a server's attached-key list: a registry
// id/name, a fingerprint, or a public key (with or without its comment).
export function findAttachedSshKey(server, identifier, options = {}) {
  const wanted = String(identifier ?? '').trim()
  if (!wanted) return null
  const attached = attachedSshKeys(server, options)
  const registry = registeredSshKey(wanted)
  const decoded = (() => {
    try {
      return decodeURIComponent(wanted)
    } catch {
      return wanted
    }
  })()
  return (
    attached.find((key) => key.id !== null && String(key.id) === wanted) ||
    attached.find((key) => key.name === wanted || key.name === decoded) ||
    attached.find((key) => key.fingerprint && (key.fingerprint === wanted || key.fingerprint === decoded)) ||
    attached.find((key) => key.public_key === wanted || key.public_key === decoded) ||
    (registry
      ? attached.find((key) => key.fingerprint && key.fingerprint === registry.fingerprint) || null
      : null)
  )
}
