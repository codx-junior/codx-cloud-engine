#!/usr/bin/env node
// Download the current DB-IP Lite country database for the traffic-origin map.
//
//   node scripts/geoip-update.mjs [--force]
//
// DB-IP publishes a monthly file. The database is not committed: this script
// writes var/geoip/dbip-country-lite.mmdb (or CJ_GEOIP_DB) atomically, so a
// failed download never replaces a working database.
//
// Attribution: IP geolocation by DB-IP (https://db-ip.com), CC BY 4.0.

import { existsSync, mkdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

const ROOT = path.resolve(import.meta.dirname, '..')
const target = path.resolve(process.env.CJ_GEOIP_DB || path.join(ROOT, 'var', 'geoip', 'dbip-country-lite.mmdb'))
const force = process.argv.includes('--force')

function monthCandidates(now = new Date()) {
  const list = []
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  for (let index = 0; index < 3; index += 1) {
    list.push(`${cursor.getUTCFullYear()}-${String(cursor.getUTCMonth() + 1).padStart(2, '0')}`)
    cursor.setUTCMonth(cursor.getUTCMonth() - 1)
  }
  return list
}

async function download(month) {
  const url = `https://download.db-ip.com/free/dbip-country-lite-${month}.mmdb.gz`
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  const compressed = Buffer.from(await response.arrayBuffer())
  if (compressed[0] !== 0x1f || compressed[1] !== 0x8b) throw new Error(`${url} did not return gzip`)
  const database = gunzipSync(compressed)
  if (database.length < 1024 * 1024) throw new Error(`${url} produced an implausibly small database`)
  return { url, database }
}

if (!force && existsSync(target)) {
  const age = Date.now() - statSync(target).mtimeMs
  if (age < 35 * 24 * 3600 * 1000) {
    console.log(`geoip: ${target} is current (${Math.round(age / 86400000)}d old); use --force to refresh`)
    process.exit(0)
  }
}

mkdirSync(path.dirname(target), { recursive: true })
let lastError = null
for (const month of monthCandidates()) {
  try {
    const { url, database } = await download(month)
    const temporary = `${target}.tmp`
    writeFileSync(temporary, database, { mode: 0o644 })
    renameSync(temporary, target)
    console.log(`geoip: wrote ${target} from ${url} (${(database.length / 1024 / 1024).toFixed(1)} MiB)`)
    process.exit(0)
  } catch (error) {
    lastError = error
    console.warn(`geoip: ${month} failed: ${error.message}`)
  }
}
console.error(`geoip: could not download a database: ${lastError?.message || 'unknown error'}`)
process.exit(1)
