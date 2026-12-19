// Small .env reader for the command-line helpers. The service itself receives
// its environment from systemd; CLI scripts run without that loader, so they
// merge the checkout's .env while keeping an already-set process value.
import { readFileSync } from 'node:fs'

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/

export function parseDotEnv(raw) {
  const values = {}
  for (const line of String(raw).split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue
    const match = LINE.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    } else {
      const hash = value.indexOf(' #')
      if (hash >= 0) value = value.slice(0, hash).trim()
    }
    values[match[1]] = value
  }
  return values
}

export function loadDotEnv(file, env = process.env) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return false
  }
  for (const [key, value] of Object.entries(parseDotEnv(raw))) {
    if (env[key] === undefined) env[key] = value
  }
  return true
}
