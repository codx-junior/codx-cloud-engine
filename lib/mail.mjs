// Minimal transactional email delivery through the Gmail API.
//
// The engine has no npm dependencies for this: token refresh and message
// submission are plain fetch() calls. Configuration is read per send so an
// operator can drop the one-time refresh token into var/gmail-refresh-token
// (created by `npm run gmail:auth`) without editing .env.
import { readFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DATA_DIR = path.resolve(process.env.CJ_CLOUD_DATA || path.join(ROOT, 'var'))
const REFRESH_TOKEN_FILE = path.join(DATA_DIR, 'gmail-refresh-token')
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const GMAIL_SEND_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send'
const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.send'

function envValue(...names) {
  for (const name of names) {
    const value = process.env[name]
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim()
  }
  return ''
}

export function refreshTokenFile() {
  return REFRESH_TOKEN_FILE
}

export function gmailScope() {
  return GMAIL_SCOPE
}

function readRefreshTokenFile() {
  try {
    return readFileSync(REFRESH_TOKEN_FILE, 'utf8').trim()
  } catch {
    return ''
  }
}

export function mailConfig() {
  return {
    clientId: envValue('CJ_GMAIL_CLIENT_ID', 'GOOGLE_CLIENT_ID'),
    clientSecret: envValue('CJ_GMAIL_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET'),
    refreshToken: envValue('CJ_GMAIL_REFRESH_TOKEN', 'GOOGLE_REFRESH_TOKEN') || readRefreshTokenFile(),
    from: envValue('CJ_MAIL_FROM', 'CJ_ADMIN_EMAIL'),
    tokenUrl: envValue('CJ_GMAIL_TOKEN_URL') || TOKEN_URL,
    sendUrl: envValue('CJ_GMAIL_API_URL') || GMAIL_SEND_URL,
  }
}

export function mailConfigured() {
  const config = mailConfig()
  return Boolean(config.clientId && config.clientSecret && config.refreshToken && config.from)
}

function headerValue(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
}

function encodeHeader(value) {
  const raw = headerValue(value)
  return /^[\x20-\x7e]*$/.test(raw) ? raw : `=?UTF-8?B?${Buffer.from(raw, 'utf8').toString('base64')}?=`
}

function buildMessage({ from, to, subject, text }) {
  const sender = headerValue(from)
  const recipient = headerValue(to)
  if (!sender || !recipient) throw new Error('email requires a sender and recipient')
  const body = Buffer.from(String(text ?? ''), 'utf8')
    .toString('base64')
    .replace(/.{1,76}/g, '$&\r\n')
  return [
    `From: ${sender}`,
    `To: ${recipient}`,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n')
}

let cachedAccess = null

async function accessToken(config) {
  const cacheKey = `${config.clientId}\0${config.refreshToken}\0${config.tokenUrl}`
  if (cachedAccess && cachedAccess.key === cacheKey && cachedAccess.expiresAt > Date.now() + 60_000) {
    return cachedAccess.token
  }
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: config.refreshToken,
    }).toString(),
  })
  let payload = {}
  try {
    payload = await response.json()
  } catch {}
  if (!response.ok || !payload.access_token) {
    const reason = payload.error_description || payload.error || `HTTP ${response.status}`
    throw new Error(`Gmail OAuth token refresh failed: ${reason}`)
  }
  const ttlSeconds = Number(payload.expires_in) || 3600
  cachedAccess = {
    key: cacheKey,
    token: payload.access_token,
    expiresAt: Date.now() + ttlSeconds * 1000,
  }
  return payload.access_token
}

async function submitGmail(config, raw) {
  const token = await accessToken(config)
  const response = await fetch(config.sendUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw }),
  })
  let payload = {}
  try {
    payload = await response.json()
  } catch {}
  if (!response.ok) {
    const detail = payload.error?.message || payload.error?.status || `HTTP ${response.status}`
    const error = new Error(`Gmail send failed: ${detail}`)
    error.status = response.status
    throw error
  }
  return payload
}

export async function sendMail({ from, to, subject, text }) {
  const config = mailConfig()
  if (!config.clientId || !config.clientSecret || !config.refreshToken) {
    throw new Error('Gmail delivery is not configured (missing OAuth client or refresh token)')
  }
  const message = buildMessage({ from: from || config.from, to, subject, text })
  const raw = Buffer.from(message, 'utf8').toString('base64url')
  try {
    return await submitGmail(config, raw)
  } catch (error) {
    if (error.status === 401) {
      cachedAccess = null
      return submitGmail(config, raw)
    }
    throw error
  }
}

export function resetMailCache() {
  cachedAccess = null
}
