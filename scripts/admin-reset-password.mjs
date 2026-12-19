#!/usr/bin/env node
// Break-glass admin recovery. Run on the engine host when the console password
// or authenticator is lost. The new password is printed once (or supplied with
// --password) and is not written to .env.
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { loadDotEnv } from '../lib/dotenv.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
loadDotEnv(path.join(ROOT, '.env'))

const { getAdminAccount, resetAdminAccess } = await import('../lib/adminAuth.mjs')

function usage() {
  console.error('Usage: node scripts/admin-reset-password.mjs [--password <new-password>] [--keep-totp]')
  console.error('')
  console.error('Without --password a random 24-character password is generated and printed once.')
  console.error('By default the authenticator is cleared so the next sign-in enrolls a new one;')
  console.error('pass --keep-totp to keep the current authenticator.')
}

let password = ''
let keepTotp = false
for (let index = 2; index < process.argv.length; index += 1) {
  const arg = process.argv[index]
  if (arg === '--password') {
    password = process.argv[++index] || ''
  } else if (arg.startsWith('--password=')) {
    password = arg.slice('--password='.length)
  } else if (arg === '--keep-totp') {
    keepTotp = true
  } else if (arg === '--help' || arg === '-h') {
    usage()
    process.exit(0)
  } else {
    console.error(`Unknown argument: ${arg}`)
    usage()
    process.exit(2)
  }
}

const account = getAdminAccount()
if (!account) {
  console.error('No admin account exists yet. Start the service once, then rerun this command.')
  process.exit(1)
}

if (!password) {
  password = randomBytes(18).toString('base64url')
}

try {
  const updated = resetAdminAccess(password, { keepTotp })
  console.log('Admin password reset.')
  console.log(`  user:     ${updated.username}`)
  console.log(`  password: ${password}`)
  console.log(`  2FA:      ${keepTotp && updated.totp_enabled ? 'kept' : 'cleared; the next sign-in enrolls a new authenticator'}`)
  console.log('')
  console.log('Sign in at /login with this password. Existing sessions were signed out.')
} catch (error) {
  console.error(`Could not reset the admin password: ${error.message}`)
  process.exit(1)
}
