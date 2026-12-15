// Hostname and admin-cookie-zone helpers.
//
// The admin session cookie is deliberately scoped to an admin-only subtree
// (for example cloud.example.com), never to the registrable domain that also
// contains tenant hosts. These pure helpers keep that invariant testable.

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/

export function normalizeHostname(value) {
  const host = String(value ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!host || host.length > 253 || !HOSTNAME_RE.test(host)) {
    throw new Error('invalid DNS hostname')
  }
  return host
}

export function normalizeDomain(value) {
  const host = normalizeHostname(String(value ?? '').trim().replace(/^\.+/, ''))
  return host
}

// True when host is domain itself or a subdomain of domain.
export function hostWithinDomain(host, domain) {
  const h = normalizeHostname(host)
  const d = normalizeDomain(domain)
  return h === d || h.endsWith(`.${d}`)
}
