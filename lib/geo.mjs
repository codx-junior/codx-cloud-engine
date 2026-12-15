// IP -> country lookup for the traffic-origin map.
//
// The collector looks the client IP up at ingest and stores the two-letter
// country code. The raw address is kept separately in traffic_events for the
// traffic retention window (CJ_TRAFFIC_STORE_IP=0 disables it) so operators can
// see and filter sources; security hourly aggregates never carry an IP.
//
// Data source: DB-IP Lite country database (https://db-ip.com), CC BY 4.0.
// The binary is not committed; `npm run geoip:update` (or install.sh) downloads
// the current month into var/geoip/dbip-country-lite.mmdb. Without it the map
// shows "unknown" and everything else keeps working.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
let Reader = null
try {
  ;({ Reader } = require('mmdb-lib'))
} catch (error) {
  // The map is optional: a missing reader must not stop the API from booting.
  console.warn(`[geo] mmdb-lib is not available: ${error.message}`)
}

const DEFAULT_PATH = path.resolve(import.meta.dirname, '..', 'var', 'geoip', 'dbip-country-lite.mmdb')

let reader = null
let loadError = ''
let loadedPath = ''

function dbPath() {
  return path.resolve(String(process.env.CJ_GEOIP_DB || DEFAULT_PATH))
}

export function normalizeIp(value) {
  let ip = String(value || '').trim()
  if (!ip) return ''
  // ClientHost is normally a bare address, but be tolerant of host:port and
  // IPv4-mapped IPv6 forms in front of different proxies.
  ip = ip.replace(/^\[|\]$/g, '')
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) ip = mapped[1]
  if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'))
  return ip
}

function isPrivate(ip) {
  if (!ip) return true
  if (ip === '::1' || ip === '::') return true
  if (/^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true
  if (/^169\.254\./.test(ip)) return true
  if (/^fe80:/i.test(ip) || /^fc00:/i.test(ip) || /^fd[0-9a-f]{2}:/i.test(ip)) return true
  return false
}

function load() {
  const file = dbPath()
  if (reader && loadedPath === file) return reader
  reader = null
  loadedPath = file
  loadError = ''
  if (!existsSync(file)) {
    loadError = `geo database not found at ${file}`
    return null
  }
  if (!Reader) {
    loadError = 'mmdb-lib is not installed'
    return null
  }
  try {
    reader = new Reader(readFileSync(file))
  } catch (error) {
    loadError = `cannot read ${file}: ${error.message}`
  }
  return reader
}

export function geoAvailable() {
  return Boolean(load())
}

export function countryForIp(value) {
  const ip = normalizeIp(value)
  if (!ip || isPrivate(ip)) return ''
  const database = load()
  if (!database) return ''
  try {
    const record = database.get(ip)
    const code = record?.country?.iso_code
    return code ? String(code).toUpperCase().slice(0, 2) : ''
  } catch {
    return ''
  }
}

export function geoStatus() {
  const file = dbPath()
  const database = load()
  let modified = null
  let bytes = 0
  try {
    const stat = statSync(file)
    modified = stat.mtime.toISOString()
    bytes = stat.size
  } catch {}
  return {
    available: Boolean(database),
    path: file,
    bytes,
    modified_at: modified,
    error: database ? '' : loadError || 'geo database unavailable',
    attribution: 'IP geolocation by DB-IP (https://db-ip.com), CC BY 4.0',
  }
}
