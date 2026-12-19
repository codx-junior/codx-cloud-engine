// Shared admin browser-session helper for integration tests. It performs the
// real first-login flow (username + password, forced password change, TOTP
// enrollment from the setup page) and returns the resulting session cookie.
import assert from 'node:assert/strict'
import { totpCode } from '../../lib/totp.mjs'

export function sessionCookieFrom(response) {
  const header = response.headers.get('set-cookie') || ''
  const match = header.match(/(?:^|,\s*)cj_admin=([^;]+)/)
  assert.ok(match, `expected a cj_admin cookie, got: ${header}`)
  return `cj_admin=${match[1]}`
}

export function totpSecretFrom(html) {
  const match = String(html).match(/id="totp-secret">([A-Z2-7]+)</)
  assert.ok(match, 'setup page did not include a TOTP secret')
  return match[1]
}

export async function firstLogin(base, { username = 'admin', password, next = '/dashboard', redirect = 'manual' } = {}) {
  const response = await fetch(`${base}/login`, {
    method: 'POST',
    redirect,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password, next }).toString(),
  })
  return { response, cookie: sessionCookieFrom(response) }
}

export async function completeFirstLogin(
  base,
  { username = 'admin', password, newPassword = 'new-admin-password-123', next = '/dashboard' } = {}
) {
  const login = await firstLogin(base, { username, password, next })
  assert.equal(login.response.status, 302)
  assert.equal(login.response.headers.get('location'), '/setup')
  let cookie = login.cookie

  const passwordPage = await fetch(`${base}/setup`, { headers: { Cookie: cookie } })
  assert.equal(passwordPage.status, 200)
  assert.match(await passwordPage.text(), /name="new_password"/)

  const changed = await fetch(`${base}/setup/password`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({
      current_password: password,
      new_password: newPassword,
      confirm_password: newPassword,
    }).toString(),
  })
  assert.equal(changed.status, 302)
  assert.equal(changed.headers.get('location'), '/setup')
  cookie = sessionCookieFrom(changed)

  const totpPage = await fetch(`${base}/setup`, { headers: { Cookie: cookie } })
  assert.equal(totpPage.status, 200)
  const html = await totpPage.text()
  assert.match(html, /<svg[^>]+role="img"/)
  const secret = totpSecretFrom(html)

  const saved = await fetch(`${base}/setup/2fa`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie },
    body: new URLSearchParams({ code: totpCode(secret) }).toString(),
  })
  assert.equal(saved.status, 302)
  assert.equal(saved.headers.get('location'), '/dashboard')
  cookie = sessionCookieFrom(saved)
  return { cookie, secret, newPassword }
}
