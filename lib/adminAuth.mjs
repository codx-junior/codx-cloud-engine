// Single admin account: the username and password in .env bootstrap the first
// login; afterwards the password hash and TOTP secret live in SQLite so the
// required first-login password change and 2FA enrollment persist.
//
// Changing CJ_ADMIN_USER or CJ_ADMIN_PASSWORD in .env changes the bootstrap
// fingerprint. That resets the account to the first-login state (password
// change + 2FA enrollment again), which is the documented recovery path when
// the authenticator is lost.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { db, now, transaction } from './db.mjs'

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const KEY_BYTES = 64
const MAX_MEMORY = 64 * 1024 * 1024

export const ADMIN_PASSWORD_RESET_TTL_MS = 30 * 60 * 1000

export function normalizeAdminUsername(value) {
  const username = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._@+-]{1,64}$/.test(username)) {
    throw new Error('admin username must be 1-64 letters, numbers, dots, dashes, underscores, @ or +')
  }
  return username
}

export function validateAdminPassword(value) {
  const password = String(value ?? '')
  if (password.length < 12) throw new Error('password must be at least 12 characters')
  if (password.length > 256) throw new Error('password must be at most 256 characters')
  if (/[\x00-\x1f\x7f]/u.test(password)) throw new Error('password must not contain control characters')
  return password
}

export function hashPassword(password) {
  const salt = randomBytes(16)
  const derived = scryptSync(String(password), salt, KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEMORY,
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('base64url')}$${derived.toString('base64url')}`
}

export function verifyPassword(password, stored) {
  const parts = String(stored || '').split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const N = Number(parts[1])
  const r = Number(parts[2])
  const p = Number(parts[3])
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  if (N < 1024 || N > 1048576 || r < 1 || r > 32 || p < 1 || p > 4) return false
  let expected
  try {
    expected = Buffer.from(parts[5], 'base64url')
  } catch {
    return false
  }
  if (!expected.length) return false
  let derived
  try {
    derived = scryptSync(String(password), Buffer.from(parts[4], 'base64url'), expected.length, {
      N,
      r,
      p,
      maxmem: Math.max(MAX_MEMORY, 128 * N * r + 1024 * 1024),
    })
  } catch {
    return false
  }
  return derived.length === expected.length && timingSafeEqual(derived, expected)
}

function bootstrapSecret(username, password) {
  return `${username}\0${password}`
}

export function getAdminAccount() {
  return db.prepare('select * from admin_account where id = 1').get() || null
}

// Called once at startup. A changed .env username/password resets the account
// to bootstrap state; otherwise the stored password and TOTP stay authoritative.
export function ensureAdminAccount({ username, password }) {
  const normalized = normalizeAdminUsername(username)
  const initial = validateAdminPassword(password)
  const fingerprintSource = bootstrapSecret(normalized, initial)
  const existing = getAdminAccount()
  const at = now()
  if (!existing) {
    db.prepare(
      `insert into admin_account
         (id, username, password_hash, bootstrap_fingerprint, password_changed, totp_secret, totp_enabled, created, updated)
       values (1, ?, ?, ?, 0, null, 0, ?, ?)`
    ).run(normalized, hashPassword(initial), hashPassword(fingerprintSource), at, at)
    return getAdminAccount()
  }
  if (!verifyPassword(fingerprintSource, existing.bootstrap_fingerprint)) {
    clearAdminPasswordResetTokens()
    db.prepare(
      `update admin_account
          set username = ?, password_hash = ?, bootstrap_fingerprint = ?, password_changed = 0,
              totp_secret = null, totp_enabled = 0, updated = ?
        where id = 1`
    ).run(normalized, hashPassword(initial), hashPassword(fingerprintSource), at)
    return getAdminAccount()
  }
  // Same bootstrap credentials. Before the first-login change the env password
  // is authoritative; keep the stored hash in sync if it ever drifted.
  if (!existing.password_changed && (existing.username !== normalized || !verifyPassword(initial, existing.password_hash))) {
    db.prepare(
      `update admin_account
          set username = ?, password_hash = ?, updated = ?
        where id = 1`
    ).run(normalized, hashPassword(initial), at)
    return getAdminAccount()
  }
  return existing
}

export function adminNeedsSetup(account = getAdminAccount()) {
  return !account || !account.password_changed || !account.totp_enabled
}

export function verifyAdminLogin(username, password) {
  const account = getAdminAccount()
  if (!account) return null
  const userCandidate = String(username ?? '').trim()
  const passwordCandidate = String(password ?? '')
  // Check both fields every time so a wrong username costs the same.
  const userOk =
    Buffer.byteLength(userCandidate) === Buffer.byteLength(account.username) &&
    timingSafeEqual(Buffer.from(userCandidate), Buffer.from(account.username))
  const passwordOk = verifyPassword(passwordCandidate, account.password_hash)
  return userOk && passwordOk ? account : null
}

export function verifyAdminPassword(password) {
  const account = getAdminAccount()
  return Boolean(account && verifyPassword(String(password ?? ''), account.password_hash))
}

export function setAdminPassword(password) {
  const next = validateAdminPassword(password)
  const at = now()
  transaction(() => {
    db.prepare(
      `update admin_account
          set password_hash = ?, password_changed = 1, updated = ?
        where id = 1`
    ).run(hashPassword(next), at)
    db.prepare('delete from admin_password_resets').run()
  })
  return getAdminAccount()
}

function resetTokenHash(token) {
  return createHash('sha256').update(String(token ?? '')).digest('base64url')
}

export function clearAdminPasswordResetTokens() {
  db.prepare('delete from admin_password_resets').run()
}

export function deleteAdminPasswordResetToken(token) {
  db.prepare('delete from admin_password_resets where token_hash = ?').run(resetTokenHash(token))
}

// Creates a single-use token and replaces any earlier outstanding link.
export function createAdminPasswordResetToken({ ttlMs = ADMIN_PASSWORD_RESET_TTL_MS, ip = '' } = {}) {
  const token = randomBytes(32).toString('base64url')
  const at = now()
  const nowMs = Date.now()
  const expiresAt = nowMs + Math.max(60_000, Number(ttlMs) || ADMIN_PASSWORD_RESET_TTL_MS)
  transaction(() => {
    db.prepare('delete from admin_password_resets where expires_at <= ?').run(nowMs)
    db.prepare('delete from admin_password_resets').run()
    db.prepare(
      'insert into admin_password_resets (token_hash, expires_at, created, requested_ip) values (?, ?, ?, ?)'
    ).run(resetTokenHash(token), expiresAt, at, String(ip || '').slice(0, 128))
  })
  return { token, expiresAt }
}

export function adminPasswordResetTokenValid(token) {
  if (!token) return false
  const hash = resetTokenHash(token)
  const row = db.prepare('select expires_at from admin_password_resets where token_hash = ?').get(hash)
  if (!row) return false
  if (Number(row.expires_at) <= Date.now()) {
    db.prepare('delete from admin_password_resets where token_hash = ?').run(hash)
    return false
  }
  return true
}

// Consumes the link and sets a new password. TOTP is cleared because email
// recovery is also the documented way back in when the authenticator is lost;
// the next sign-in enrolls a fresh authenticator before the console opens.
export function resetAdminPasswordWithToken(token, password) {
  const next = validateAdminPassword(password)
  if (!token) return null
  const hash = resetTokenHash(token)
  const at = now()
  const changed = transaction(() => {
    const removed = db
      .prepare('delete from admin_password_resets where token_hash = ? and expires_at > ?')
      .run(hash, Date.now())
    if (!removed.changes) return false
    db.prepare(
      `update admin_account
          set password_hash = ?, password_changed = 1, totp_secret = null, totp_enabled = 0, updated = ?
        where id = 1`
    ).run(hashPassword(next), at)
    db.prepare('delete from admin_password_resets').run()
    return true
  })
  return changed ? getAdminAccount() : null
}

// Local break-glass recovery used by scripts/admin-reset-password.mjs. The
// operator already has host access here, so this does not require email.
export function resetAdminAccess(password, { keepTotp = false } = {}) {
  const next = validateAdminPassword(password)
  const at = now()
  transaction(() => {
    db.prepare(
      `update admin_account
          set password_hash = ?, password_changed = 1,
              totp_secret = case when ? then totp_secret else null end,
              totp_enabled = case when ? then totp_enabled else 0 end,
              updated = ?
        where id = 1`
    ).run(hashPassword(next), keepTotp ? 1 : 0, keepTotp ? 1 : 0, at)
    db.prepare('delete from admin_password_resets').run()
  })
  return getAdminAccount()
}

export function setPendingTotpSecret(secret) {
  const at = now()
  db.prepare(
    `update admin_account
        set totp_secret = ?, totp_enabled = 0, updated = ?
      where id = 1 and totp_enabled = 0`
  ).run(String(secret), at)
  return getAdminAccount()
}

export function enableAdminTotp() {
  const at = now()
  db.prepare(
    `update admin_account
        set totp_enabled = 1, updated = ?
      where id = 1 and totp_secret is not null`
  ).run(at)
  return getAdminAccount()
}
