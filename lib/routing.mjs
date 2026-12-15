// Small, pure routing helpers. They decide what a dashboard deep link is and
// which post-login redirect is safe; keeping them here lets the tests cover the
// open-redirect edge cases without starting the HTTP server.

const DASHBOARD = '/dashboard'

export function isDashboardPath(pathname) {
  const value = String(pathname || '')
  return value === DASHBOARD || value.startsWith(`${DASHBOARD}/`)
}

export function dashboardSection(pathname) {
  const value = String(pathname || '').split('?')[0].replace(/\/+$/, '')
  if (!isDashboardPath(value)) return null
  const parts = value.split('/').filter(Boolean)
  return { section: parts[1] || 'overview', id: parts[2] || null, parts: parts.slice(1) }
}

// Only our own dashboard is a valid `next`. Anything absolute, protocol
// relative or outside /dashboard falls back to the overview.
export function safeNext(value, fallback = DASHBOARD) {
  const text = String(value || '')
  if (!text.startsWith('/') || text.startsWith('//') || text.includes('\\')) return fallback
  let decoded = text
  try {
    decoded = decodeURIComponent(text)
  } catch {}
  if (decoded.startsWith('//') || decoded.includes('\\')) return fallback
  if (decoded.split('?')[0].split('/').includes('..')) return fallback
  if (!isDashboardPath(text.split('?')[0])) return fallback
  return text
}
