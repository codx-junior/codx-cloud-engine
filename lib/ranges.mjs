// Shared time-window vocabulary for the analytics and security reports.
//
// Kept in its own module so lib/traffic.mjs and lib/security.mjs can agree on
// the buckets without importing each other (traffic imports security for the
// classifier; security must not import traffic back).

export const TRAFFIC_RANGES = {
  '1h': { key: '1h', seconds: 3600, bucket: 300 },
  '6h': { key: '6h', seconds: 21600, bucket: 900 },
  '24h': { key: '24h', seconds: 86400, bucket: 3600 },
  '7d': { key: '7d', seconds: 604800, bucket: 21600 },
}

export function parseTrafficRange(value) {
  return TRAFFIC_RANGES[value] || TRAFFIC_RANGES['24h']
}

export function rangeWindow(range, now = Date.now()) {
  const spec = parseTrafficRange(range)
  const to = Math.round(Number(now) || Date.now())
  const from = to - spec.seconds * 1000
  return {
    spec,
    from,
    to,
    bucket: spec.bucket * 1000,
    previousFrom: from - spec.seconds * 1000,
  }
}
