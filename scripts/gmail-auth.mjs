#!/usr/bin/env node
// One-time consent flow for the Gmail sender. It writes the refresh token to
// var/gmail-refresh-token (mode 0600); the service reads that file on every
// send, so only a .env change for the client id/secret needs a restart.
import http from 'node:http'
import path from 'node:path'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline/promises'
import { loadDotEnv } from '../lib/dotenv.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
loadDotEnv(path.join(ROOT, '.env'))

const { gmailScope, mailConfig, refreshTokenFile } = await import('../lib/mail.mjs')

const args = process.argv.slice(2)
let port = 8765
let redirectUri = ''
let manual = false
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index]
  if (arg === '--port') {
    port = Number(args[++index])
  } else if (arg.startsWith('--port=')) {
    port = Number(arg.slice('--port='.length))
  } else if (arg === '--redirect-uri') {
    redirectUri = String(args[++index] || '')
  } else if (arg.startsWith('--redirect-uri=')) {
    redirectUri = arg.slice('--redirect-uri='.length)
  } else if (arg === '--manual') {
    manual = true
  } else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node scripts/gmail-auth.mjs [--port 8765] [--redirect-uri <uri>] [--manual]')
    console.log('')
    console.log('The default redirect URI is http://localhost:<port>/oauth2/callback.')
    console.log('Add it to the Google OAuth client (Authorized redirect URIs) before starting.')
    console.log('Use --manual with an already-registered redirect URI and paste the code/URL back.')
    process.exit(0)
  } else {
    console.error(`Unknown argument: ${arg}`)
    process.exit(2)
  }
}

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid port')
  process.exit(2)
}

const config = mailConfig()
if (!config.clientId || !config.clientSecret) {
  console.error('Missing Gmail OAuth client: set CJ_GMAIL_CLIENT_ID and CJ_GMAIL_CLIENT_SECRET in .env')
  process.exit(1)
}

if (!redirectUri) redirectUri = `http://localhost:${port}/oauth2/callback`
const state = randomBytes(16).toString('hex')
const authorizeUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
authorizeUrl.searchParams.set('client_id', config.clientId)
authorizeUrl.searchParams.set('redirect_uri', redirectUri)
authorizeUrl.searchParams.set('response_type', 'code')
authorizeUrl.searchParams.set('scope', gmailScope())
authorizeUrl.searchParams.set('access_type', 'offline')
authorizeUrl.searchParams.set('prompt', 'consent')
authorizeUrl.searchParams.set('include_granted_scopes', 'true')
authorizeUrl.searchParams.set('state', state)
if (config.from && config.from.includes('@')) authorizeUrl.searchParams.set('login_hint', config.from)

async function exchange(code) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: redirectUri,
      code,
    }).toString(),
  })
  let payload = {}
  try {
    payload = await response.json()
  } catch {}
  if (!response.ok || !payload.refresh_token) {
    const reason = payload.error_description || payload.error || `HTTP ${response.status}`
    throw new Error(`Token exchange failed: ${reason}`)
  }
  const target = refreshTokenFile()
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  writeFileSync(target, `${payload.refresh_token}\n`, { mode: 0o600 })
  try {
    chmodSync(target, 0o600)
  } catch {}
  console.log(`Saved Gmail refresh token to ${target}`)
  console.log('Password-reset email is ready; restart the service if .env changed.')
}

function codeFromInput(value) {
  const input = String(value || '').trim()
  if (!input) return ''
  try {
    const url = new URL(input)
    if (url.searchParams.get('error')) throw new Error(`Google returned: ${url.searchParams.get('error')}`)
    if (url.searchParams.get('state') && url.searchParams.get('state') !== state) {
      throw new Error('The OAuth state did not match this login attempt')
    }
    return url.searchParams.get('code') || ''
  } catch (error) {
    if (error instanceof TypeError) return input
    throw error
  }
}

if (manual) {
  console.log('Open this URL, approve Gmail send access, then paste the redirected URL or code:')
  console.log(authorizeUrl.toString())
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question('Redirected URL or code: ')
  rl.close()
  try {
    const code = codeFromInput(answer)
    if (!code) throw new Error('No authorization code found')
    await exchange(code)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
} else {
  let settle
  const finished = new Promise((resolve) => {
    settle = resolve
  })
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${port}`)
    if (url.pathname !== '/oauth2/callback') {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    const error = url.searchParams.get('error')
    const code = url.searchParams.get('code')
    const returnedState = url.searchParams.get('state')
    if (error || !code || returnedState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end(error ? `Google returned ${error}. You can close this window.` : 'Invalid OAuth callback. You can close this window.')
      settle({ error: error || 'Invalid OAuth callback' })
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Gmail authorized. You can close this window.')
    settle({ code })
  })
  server.once('error', (error) => settle({ error: error.message }))
  server.listen(port, '127.0.0.1', () => {
    console.log('Add this redirect URI to the Google OAuth client if it is not already listed:')
    console.log(`  ${redirectUri}`)
    console.log('')
    console.log('Open this URL in a browser:')
    console.log(authorizeUrl.toString())
    console.log('')
    console.log(`Waiting for the callback on ${redirectUri} ...`)
  })
  const result = await finished
  server.close()
  if (result.error) {
    console.error(result.error)
    process.exit(1)
  }
  try {
    await exchange(result.code)
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}
