import { chartColor, formatDuration, formatTime, formatValue, renderTimeChart, sparkline } from './charts.js'
import { COUNTRY_CENTROIDS, COUNTRY_NAMES, MAP_HEIGHT, MAP_WIDTH, WORLD_PATHS } from './world-map.js'

const RANGE_KEYS = ['5m', '15m', '1h', '6h', '24h']
const TRAFFIC_RANGES = ['1h', '6h', '24h', '7d']
const SECURITY_MODES = ['off', 'observe', 'block']
const SECURITY_MATCHERS = ['path_exact', 'path_prefix', 'path_regex', 'ua_regex', 'ip_cidr', 'method_regex']
const REFRESH_OPTIONS = [
  { value: '5s', label: '5 sec', short: '5s', ms: 5000 },
  { value: '10s', label: '10 sec', short: '10s', ms: 10000 },
  { value: '30s', label: '30 sec', short: '30s', ms: 30000 },
  { value: '1m', label: '1 min', short: '1m', ms: 60000 },
  { value: '5m', label: '5 min', short: '5m', ms: 300000 },
  { value: 'off', label: 'off', short: 'off', ms: 0 },
]
const DEFAULT_REFRESH = '1m'
const STATUSES = ['running', 'starting', 'initializing', 'rebuilding', 'off', 'deleting', 'unknown']
const SERVER_VIEWS = ['overview', 'servers']

const $ = (selector, root = document) => root.querySelector(selector)
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)]
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])

const APP = $('#app')
const EDGE_ZONE = APP?.dataset.edgeZone || ''
const TRAEFIK_SSO = APP?.dataset.traefikSso === 'true'
const PRODUCT_NAME = document.querySelector('header h1')?.textContent?.trim() || 'codx-cloud-engine'

function qualifyName(name) {
  const text = String(name || '')
  return text.includes('.') || !EDGE_ZONE ? text : `${text}.${EDGE_ZONE}`
}

const statusClass = (status) =>
  ({ running: 'running', off: 'off', starting: 'starting', initializing: 'initializing', rebuilding: 'rebuilding', deleting: 'deleting', unknown: 'unknown', pending: 'starting', succeeded: 'running', failed: 'error' })[status] || 'off'

const state = {
  route: { section: 'overview', id: null },
  filters: {
    q: '',
    status: '',
    type: '',
    image: '',
    location: '',
    sort: 'id',
    dir: 'asc',
    range: '15m',
    refresh: DEFAULT_REFRESH,
    attachment: 'all',
    server: '',
    country: '',
    ip: '',
    query: '',
    doc: '',
    trafficRange: '24h',
    command: '',
  },
  appFilters: { q: '', tag: '' },
  servers: [],
  volumes: [],
  actions: [],
  shares: [],
  mounts: [],
  volumeMounts: [],
  routes: [],
  automaticRoutes: [],
  types: [],
  apps: [],
  images: [],
  keys: [],
  apiKeys: [],
  apiKeyExpanded: new Set(),
  templates: [],
  appDeployments: [],
  appRepos: [],
  appReposUnavailable: false,
  editingAppId: null,
  editingTemplateId: null,
  locations: [],
  monitoring: { host: null, servers: null, server: null, error: null, loading: false, promise: null },
  analytics: { data: null, error: null, loading: false, loadedAt: 0, key: '', promise: null, savedQueries: [], selectedSaved: '' },
  security: {
    overview: null,
    data: null,
    threats: null,
    preview: null,
    error: null,
    loading: false,
    loadedAt: 0,
    key: '',
    promise: null,
    form: null,
    editing: null,
    prefillDone: false,
  },
  canary: { data: null, stats: null, responses: null, selectedResponse: '', error: null, loading: false, loadedAt: 0, key: '', promise: null },
  lastStaticAt: 0,
  lastMonitoringAt: 0,
  staticLoading: false,
  staticPromise: null,
  routeToken: 0,
  pollTimer: null,
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

function gotoLogin() {
  const next = encodeURIComponent(`${location.pathname}${location.search}`)
  location.href = `/login?next=${next}`
}

async function parseResponse(response) {
  const text = await response.text()
  let payload = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `HTTP ${response.status}`)
    error.code = payload?.error?.code
    error.status = response.status
    throw error
  }
  return payload
}

async function api(path, options = {}) {
  const response = await fetch(`/admin/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  if (response.status === 401) {
    gotoLogin()
    throw new Error('session expired')
  }
  return parseResponse(response)
}

async function adminJson(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  if (response.status === 401) {
    gotoLogin()
    throw new Error('session expired')
  }
  if (response.status === 204) return null
  return parseResponse(response)
}

async function monitoring(path) {
  const response = await fetch(path, { headers: { Accept: 'application/json' } })
  if (response.status === 401) {
    gotoLogin()
    throw new Error('session expired')
  }
  return parseResponse(response)
}

function showGlobalError(error) {
  const element = $('#globalErr')
  if (!element) return
  if (!error) {
    element.style.display = 'none'
    element.textContent = ''
    return
  }
  element.textContent = `Cannot load the cloud API: ${error.code ? `${error.code}: ` : ''}${error.message}`
  element.style.display = 'block'
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function hostnameOf(server) {
  if (server.hostname) return server.hostname
  if (server.public_net?.ipv4?.dns_ptr) return server.public_net.ipv4.dns_ptr
  return qualifyName(server.name)
}

function typeNameOf(server) {
  return server.server_type?.name || state.types.find((type) => type.id === server.server_type?.id)?.name || '—'
}

function imageNameOf(server) {
  return server.image?.name || state.images.find((image) => image.id === server.image?.id)?.name || '—'
}

function serverAge(server) {
  const created = new Date(server.created).getTime()
  if (!Number.isFinite(created)) return null
  return Math.max(0, (Date.now() - created) / 1000)
}

function statusBadge(status) {
  return `<span class="status ${statusClass(status)}"><span class="dot"></span>${esc(status)}</span>`
}

function kpi(label, value, sub = '', tone = '') {
  return `<div class="kpi ${tone}"><span class="kpi-label">${esc(label)}</span><strong class="kpi-value">${esc(value)}</strong><span class="kpi-sub">${esc(sub)}</span></div>`
}

function rangeGroup() {
  return `<div class="range-group" role="group" aria-label="Time range">${RANGE_KEYS.map(
    (key) => `<button type="button" data-range="${key}" class="${state.filters.range === key ? 'active' : ''}">${key}</button>`
  ).join('')}</div>`
}

function refreshOption(value = state.filters.refresh) {
  return REFRESH_OPTIONS.find((option) => option.value === value) || REFRESH_OPTIONS[1]
}

function refreshGroup() {
  const current = refreshOption()
  return `<label class="refresh-field"><span>auto refresh</span><select data-filter="refresh" aria-label="Auto refresh interval">${REFRESH_OPTIONS.map(
    (option) => `<option value="${option.value}" ${option.value === current.value ? 'selected' : ''}>${option.label}</option>`
  ).join('')}</select></label>`
}

function statusChips(counts, { interactive = true } = {}) {
  return STATUSES.filter((status) => counts[status])
    .map(
      (status) =>
        `<button type="button" class="chip ${state.filters.status === status ? 'active' : ''}" ${interactive ? `data-filter-status="${status}"` : 'disabled'}>${esc(status)}<span class="n">${counts[status]}</span></button>`
    )
    .join('')
}

function countStatuses(servers) {
  const counts = { total: servers.length }
  for (const server of servers) counts[server.status] = (counts[server.status] || 0) + 1
  return counts
}

function filterValue(key) {
  return state.filters[key] ?? ''
}

function selectOptions(values, selected, allLabel = 'All') {
  return `<option value="">${esc(allLabel)}</option>${values
    .map((value) => {
      const item = typeof value === 'string' ? { value, label: value } : value
      return `<option value="${esc(item.value)}" ${String(item.value) === String(selected) ? 'selected' : ''}>${esc(item.label)}</option>`
    })
    .join('')}`
}

function filterBar({ compact = false } = {}) {
  const typeOptions = state.types.map((type) => ({ value: type.name, label: `${type.name} · ${type.cores} vCPU / ${type.memory} GB` }))
  const imageOptions = state.images.map((image) => ({ value: image.name, label: image.name }))
  const locationOptions = state.locations.map((location) => ({ value: location.name, label: location.name }))
  return `<div class="filter-bar">
    <div class="filter-field grow"><label for="filter-q">Search</label><input id="filter-q" data-filter="q" value="${esc(filterValue('q'))}" placeholder="name, hostname or #id"></div>
    <div class="filter-field"><label for="filter-status">Status</label><select id="filter-status" data-filter="status">${selectOptions(
      STATUSES.map((status) => ({ value: status, label: status })),
      filterValue('status')
    )}</select></div>
    <div class="filter-field"><label for="filter-type">Type</label><select id="filter-type" data-filter="type">${selectOptions(typeOptions, filterValue('type'))}</select></div>
    ${
      compact
        ? ''
        : `<div class="filter-field"><label for="filter-image">Image</label><select id="filter-image" data-filter="image">${selectOptions(imageOptions, filterValue('image'))}</select></div>
           <div class="filter-field"><label for="filter-location">Location</label><select id="filter-location" data-filter="location">${selectOptions(locationOptions, filterValue('location'))}</select></div>
           <div class="filter-field"><label for="filter-sort">Sort</label><select id="filter-sort" data-filter="sort">${selectOptions(
             [
               { value: 'id', label: 'id' },
               { value: 'name', label: 'name' },
               { value: 'cpu', label: 'cpu' },
               { value: 'memory', label: 'memory' },
               { value: 'created', label: 'created' },
             ],
             filterValue('sort')
           )}</select></div>
           <div class="filter-field"><label for="filter-dir">Order</label><select id="filter-dir" data-filter="dir">${selectOptions(
             [
               { value: 'asc', label: 'ascending' },
               { value: 'desc', label: 'descending' },
             ],
             filterValue('dir')
           )}</select></div>`
    }
    <div class="filter-actions"><button class="act" type="button" data-clear-filters>Clear</button><span class="small" id="filter-count"></span></div>
  </div>`
}

function filtersActive() {
  return ['q', 'status', 'type', 'image', 'location', 'attachment', 'server', 'command', 'country', 'ip', 'query'].some((key) => filterValue(key))
}

// ---------------------------------------------------------------------------
// URL state
// ---------------------------------------------------------------------------

function filtersFromUrl() {
  const params = new URLSearchParams(location.search)
  const requestedRange = params.get('range')
  const status = params.get('status') || ''
  state.filters = {
    q: params.get('q') || '',
    status: status === 'all' ? '' : status,
    type: params.get('type') || '',
    image: params.get('image') || '',
    location: params.get('location') || '',
    sort: params.get('sort') || 'id',
    dir: params.get('dir') === 'desc' ? 'desc' : 'asc',
    range: RANGE_KEYS.includes(requestedRange) ? requestedRange : '15m',
    refresh: REFRESH_OPTIONS.some((option) => option.value === params.get('refresh')) ? params.get('refresh') : DEFAULT_REFRESH,
    attachment: params.get('attachment') || 'all',
    server: params.get('server') || '',
    country: /^[A-Za-z]{2}$/.test(params.get('country') || '') ? params.get('country').toUpperCase() : '',
    ip: String(params.get('ip') || '').trim().slice(0, 64),
    query: String(params.get('query') || '').slice(0, 2000),
    doc: String(params.get('doc') || '').slice(0, 40),
    trafficRange: TRAFFIC_RANGES.includes(params.get('traffic_range')) ? params.get('traffic_range') : '24h',
    command: params.get('command') || '',
  }
}

function writeFilters() {
  const params = new URLSearchParams()
  const keep = {
    q: state.filters.q,
    status: state.filters.status,
    type: state.filters.type,
    image: state.filters.image,
    location: state.filters.location,
    sort: state.filters.sort === 'id' ? '' : state.filters.sort,
    dir: state.filters.dir === 'asc' ? '' : state.filters.dir,
    range: state.filters.range === '15m' ? '' : state.filters.range,
    refresh: state.filters.refresh === DEFAULT_REFRESH ? '' : state.filters.refresh,
    attachment: state.filters.attachment === 'all' ? '' : state.filters.attachment,
    server: state.filters.server,
    country: state.filters.country,
    ip: state.filters.ip,
    query: state.filters.query,
    traffic_range: state.filters.trafficRange === '24h' ? '' : state.filters.trafficRange,
    command: state.filters.command,
  }
  for (const [key, value] of Object.entries(keep)) if (value) params.set(key, value)
  const search = params.toString()
  history.replaceState({}, '', `${location.pathname}${search ? `?${search}` : ''}`)
}

function instanceParams() {
  const params = new URLSearchParams({ range: state.filters.range })
  for (const key of ['q', 'status', 'type', 'image', 'location', 'sort', 'dir']) {
    const value = state.filters[key]
    if (value && value !== 'id' && value !== 'asc') params.set(key, value)
  }
  return params
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

function parseRoute() {
  const parts = location.pathname.replace(/\/+$/, '').split('/').filter(Boolean)
  let section = parts[1] || 'overview'
  if (section === 'monitoring') section = 'overview'
  if (section === 'keys') section = 'api-keys'
  if (section === 'templates') section = 'server-types'
  if (!['overview', 'servers', 'server-types', 'volumes', 'shares', 'routes', 'analytics', 'security', 'canary', 'actions', 'api-keys', 'ssh-keys', 'traefik', 'docs', 'apps'].includes(section)) section = 'overview'
  return { section, id: parts[2] || null }
}

function navigate(path) {
  closeTerminal()
  if (`${location.pathname}${location.search}` === path) {
    renderRoute()
    return
  }
  history.pushState({}, '', path)
  renderRoute()
}

function updateNav() {
  const active = state.route.section
  for (const link of $$('#nav a')) {
    const isActive = link.dataset.nav === active
    link.classList.toggle('active', isActive)
    if (isActive) link.setAttribute('aria-current', 'page')
    else link.removeAttribute('aria-current')
  }
  const label = { overview: 'Overview', servers: 'Servers', apps: 'Apps', 'ssh-keys': 'SSH keys', 'server-types': 'Server types', volumes: 'Volumes', shares: 'Shares', routes: 'Routes', analytics: 'Analytics', security: 'Security', canary: 'Canary', actions: 'Actions', 'api-keys': 'API keys', traefik: 'Traefik', docs: 'Docs' }[active] || 'Overview'
  document.title = `${label} · ${PRODUCT_NAME}`
}

async function renderRoute() {
  const token = ++state.routeToken
  state.route = parseRoute()
  if (state.route.section !== 'security') state.security.prefillDone = ''
  filtersFromUrl()
  if (state.route.section === 'server-types' && /^\/dashboard\/templates\/?$/.test(location.pathname)) {
    history.replaceState({}, '', `/dashboard/server-types${location.search}`)
  }
  if (!needsMonitoring()) state.monitoring.error = null
  if (state.route.section !== 'servers' || !state.route.id) state.monitoring.server = null
  else if (String(state.monitoring.server?.server?.id || '') !== String(state.route.id)) state.monitoring.server = null
  updateNav()
  const view = $('#view')
  if (view) view.innerHTML = '<div class="loading">Loading…</div>'
  showGlobalError(null)
  try {
    await refreshStatic()
  } catch (error) {
    showGlobalError(error)
  }
  if (token !== state.routeToken) return
  renderShell()
  if (needsMonitoring()) await loadMonitoring()
  if (token !== state.routeToken) return
  updateCurrentView()
  updateFreshness()
}

function renderShell() {
  switch (state.route.section) {
    case 'overview':
      renderOverview()
      break
    case 'servers':
      if (state.route.id) renderServerDetail(state.route.id)
      else renderServers()
      break
    case 'apps':
      renderApps()
      break
    case 'server-types':
      renderServerTypes()
      break
    case 'volumes':
      renderVolumes()
      break
    case 'shares':
      renderShares()
      break
    case 'routes':
      renderRoutes()
      break
    case 'analytics':
      renderAnalytics()
      break
    case 'security':
      renderSecurity()
      break
    case 'canary':
      renderCanary()
      break
    case 'actions':
      renderActions()
      break
    case 'api-keys':
      renderApiKeys()
      break
    case 'ssh-keys':
      renderSshKeys()
      break
    case 'traefik':
      renderTraefik()
      break
    case 'docs':
      renderDocs()
      break
    default:
      renderOverview()
  }
}

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

async function refreshStatic() {
  if (state.staticLoading) return state.staticPromise
  state.staticLoading = true
  state.staticPromise = (async () => {
    // The repository panel is newer than the rest of the console API. While a
    // controller is still running an older build, keep the catalog usable
    // instead of letting one optional 404 break every dashboard page.
    const appReposRequest = adminJson('/admin/app-repos').catch((error) => {
      if (error.status === 404) return { repos: [], unavailable: true }
      throw error
    })
    const [servers, volumes, actions, types, apps, images, keys, shareDefs, mountList, volumeMountList, edgeRoutes, locations, apiKeys, templates, appDeployments, appRepos] = await Promise.all([
      api('/servers?per_page=50'),
      api('/volumes?per_page=50'),
      api('/actions?per_page=50'),
      api('/server_types?per_page=50'),
      api('/apps?per_page=100'),
      api('/images?per_page=50'),
      api('/ssh_keys?per_page=100'),
      adminJson('/admin/shares'),
      adminJson('/admin/share-mounts'),
      adminJson('/admin/volume-mounts'),
      adminJson('/admin/routes'),
      api('/locations'),
      adminJson('/admin/api-keys'),
      adminJson('/admin/templates'),
      adminJson('/admin/app-deployments?include_output=0&limit=50'),
      appReposRequest,
    ])
    state.servers = servers.servers || []
    state.volumes = volumes.volumes || []
    state.actions = actions.actions || []
    state.types = types.server_types || []
    state.apps = apps.apps || []
    state.images = images.images || []
    state.keys = keys.ssh_keys || []
    state.shares = shareDefs.shares || []
    state.mounts = mountList.mounts || []
    state.volumeMounts = volumeMountList.volume_mounts || []
    state.routes = edgeRoutes.routes || []
    state.automaticRoutes = edgeRoutes.automatic || []
    state.locations = locations.locations || []
    state.apiKeys = apiKeys.api_keys || []
    state.templates = templates.templates || []
    state.appDeployments = appDeployments.deployments || []
    state.appRepos = appRepos.repos || []
    state.appReposUnavailable = appRepos.unavailable === true
    state.lastStaticAt = Date.now()
    updateEdge()
    showGlobalError(null)
  })().finally(() => {
    state.staticLoading = false
  })
  return state.staticPromise
}

function needsMonitoring() {
  return SERVER_VIEWS.includes(state.route.section)
}

async function loadMonitoring() {
  if (!needsMonitoring()) return
  if (state.monitoring.loading) {
    try {
      await state.monitoring.promise
    } catch {}
    if (!needsMonitoring()) return
  }
  state.monitoring.loading = true
  const token = state.routeToken
  const route = state.route
  const params = instanceParams()
  let endpoint
  if (route.section === 'overview') endpoint = `/admin/monitoring/overview?${params.toString()}`
  else if (route.id) endpoint = `/admin/monitoring/servers/${encodeURIComponent(route.id)}?${new URLSearchParams({ range: state.filters.range }).toString()}`
  else endpoint = `/admin/monitoring/servers?${params.toString()}`

  const promise = (async () => {
    try {
      const payload = await monitoring(endpoint)
      if (token !== state.routeToken) return
      state.monitoring.error = null
      state.lastMonitoringAt = Date.now()
      if (route.section === 'overview') {
        state.monitoring.host = payload.host
        state.monitoring.servers = payload.servers
      } else if (route.id) {
        state.monitoring.server = payload
      } else {
        state.monitoring.servers = payload
      }
      showGlobalError(null)
    } catch (error) {
      if (token !== state.routeToken) return
      state.monitoring.error = error
      if (error.status === 404 && route.id) state.monitoring.server = null
      if (error.status !== 401) showGlobalError(error)
    } finally {
      state.monitoring.loading = false
      if (token === state.routeToken) updateCurrentView()
      updateFreshness()
    }
  })()
  state.monitoring.promise = promise
  return promise
}

function updateCurrentView() {
  switch (state.route.section) {
    case 'overview':
      updateOverview()
      break
    case 'servers':
      if (state.route.id) updateServerDetail()
      else updateServers()
      break
    case 'apps':
      updateApps()
      break
    case 'server-types':
      updateServerTypes()
      break
    case 'volumes':
      updateVolumes()
      break
    case 'shares':
      updateShares()
      break
    case 'routes':
      updateRoutes()
      break
    case 'analytics':
      updateAnalytics()
      break
    case 'security':
      updateSecurity()
      break
    case 'canary':
      updateCanary()
      break
    case 'actions':
      updateActions()
      break
    case 'api-keys':
      updateApiKeys()
      break
    case 'ssh-keys':
      updateSshKeys()
      break
    default:
      break
  }
}

function updateEdge() {
  const element = $('#edge')
  if (element) {
    const running = state.servers.filter((server) => server.status === 'running').length
    element.textContent = `${state.servers.length} servers · ${running} running · ${state.volumes.length} volumes`
  }
}

function updateFreshness() {
  const element = $('#freshness')
  if (!element) return
  const refresh = refreshOption()
  if (state.monitoring.error) {
    element.textContent = 'stale'
    element.classList.add('stale')
    element.classList.remove('live')
    return
  }
  element.classList.remove('stale')
  element.classList.add('live')
  const at = state.lastMonitoringAt || state.lastStaticAt
  const prefix = refresh.ms > 0 ? `auto ${refresh.short}` : 'auto off'
  if (!at) {
    element.textContent = `${prefix} · connecting…`
    return
  }
  element.textContent = `${prefix} · updated ${Math.max(0, Math.round((Date.now() - at) / 1000))}s ago`
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

function renderOverview() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Overview</p>
        <h2>Fleet and host, live</h2>
        <p class="lede">Host series come from netdata on the hypervisor; each virtual server reports its guest CPU/RAM through qemu-guest-agent and its QEMU process cost from /proc. Filters apply to the instance table and are kept in the URL.</p>
      </div>
      <div class="view-actions">${rangeGroup()}${refreshGroup()}<button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <div id="hostAlarm"></div>
    <section class="kpi-grid" id="hostKpis"></section>
    <div class="chart-grid" id="hostCharts">
      <section class="panel chart-panel"><h3>Host CPU</h3><p class="chart-sub">All cores · netdata system.cpu</p><div class="chart-slot" id="chart-host-cpu"></div></section>
      <section class="panel chart-panel"><h3>Host memory</h3><p class="chart-sub">Used, cached and buffers · netdata system.ram</p><div class="chart-slot" id="chart-host-memory"></div></section>
      <section class="panel chart-panel"><h3>Load average</h3><p class="chart-sub">1, 5 and 15 minutes</p><div class="chart-slot" id="chart-host-load"></div></section>
      <section class="panel chart-panel"><h3>Host disk I/O</h3><p class="chart-sub">Read and write · netdata system.io</p><div class="chart-slot" id="chart-host-disk"></div></section>
      <section class="panel chart-panel"><h3>Host network</h3><p class="chart-sub">Received and sent · netdata system.net</p><div class="chart-slot" id="chart-host-network"></div></section>
      <section class="panel chart-panel"><h3>Monitoring sources</h3><p class="chart-sub">Where each number comes from</p><div id="monitorSources" class="small"></div></section>
    </div>
    <section class="panel">
      <div class="panel-head">
        <div><h3>Server instances</h3><p>Guest CPU/RAM via qemu-guest-agent; disk I/O per QEMU process. Click a row to open the server.</p></div>
        <div class="chips" id="instanceChips"></div>
      </div>
      <div id="instanceFilters">${filterBar({ compact: true })}</div>
      <div class="status-bar" id="instanceStatusBar" aria-hidden="true"></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Status</th><th>Type</th><th>Guest CPU</th><th>Guest RAM</th><th>${uptimeTh()}</th><th>Hostname</th><th>Actions</th></tr></thead>
          <tbody id="instanceRows"></tbody>
        </table>
      </div>
      <div class="empty" id="instanceEmpty" style="display:none"></div>
    </section>`
  bindFilters(view)
  updateOverview()
}

function updateOverview() {
  const host = state.monitoring.host
  const serversData = state.monitoring.servers
  const chips = $('#instanceChips')
  const counts = serversData?.counts || countStatuses(state.servers)
  if (chips) chips.innerHTML = statusChips(counts)
  const bar = $('#instanceStatusBar')
  if (bar) {
    bar.innerHTML = STATUSES.filter((status) => counts[status])
      .map((status) => `<span class="seg ${statusClass(status)}" style="flex:${counts[status]}" title="${esc(status)}: ${counts[status]}"></span>`)
      .join('')
  }
  renderHostAlarm(host)
  renderHostKpis(host, serversData)
  renderHostCharts(host)
  renderMonitorSources(host)
  renderInstanceTable(serversData?.servers || state.servers.map(staticAsMonitored))
  const count = $('#filter-count')
  if (count) {
    const total = serversData?.counts?.total ?? state.servers.length
    const shown = (serversData?.servers || state.servers).length
    count.textContent = `${shown} of ${total}`
  }
}

function renderHostAlarm(host) {
  const element = $('#hostAlarm')
  if (!element) return
  if (state.monitoring.error) {
    element.innerHTML = `<div class="notice bad"><strong>Cannot refresh monitoring.</strong><div class="detail">${esc(state.monitoring.error.message)}</div></div>`
    return
  }
  if (!host) {
    element.innerHTML = ''
    return
  }
  if (!host.available) {
    element.innerHTML = `<div class="notice bad"><strong>netdata is not answering.</strong><div class="detail">${esc(host.reason || 'The local netdata API is unavailable.')} The instance table still works.</div></div>`
    return
  }
  const alarms = host.alarms || {}
  if (alarms.warning || alarms.critical) {
    const open = (alarms.open || []).map((alarm) => `${alarm.name}: ${alarm.status}${alarm.value !== undefined ? ` (${alarm.value}${alarm.units || ''})` : ''}`).join(' · ')
    element.innerHTML = `<div class="notice bad"><strong>${alarms.warning + alarms.critical} netdata alarm${alarms.warning + alarms.critical === 1 ? '' : 's'} need attention.</strong><div class="detail">${esc(open)}</div></div>`
    return
  }
  element.innerHTML = `<div class="notice good"><strong>All clear.</strong> ${alarms.normal || 0} netdata alarms normal${alarms.undefined ? ` · ${alarms.undefined} undefined` : ''}.</div>`
}

function guestLowKpi(serversData) {
  const monitored = serversData?.servers || []
  const reporting = monitored.filter((server) => server.metrics?.guest_memory?.available === true)
  const low = reporting.filter((server) => (server.metrics.guest_memory.available_percent ?? 100) < 15).length
  return kpi(
    'Guest RAM low',
    `${low}`,
    reporting.length ? `${reporting.length} reporting · ${monitored.length} total · <15% free` : 'waiting for guest agent',
    low ? 'bad' : reporting.length ? 'good' : ''
  )
}

function renderHostKpis(host, serversData) {
  const element = $('#hostKpis')
  if (!element) return
  const counts = serversData?.counts || countStatuses(state.servers)
  const running = counts.running || 0
  const total = counts.total || state.servers.length
  if (!host) {
    element.innerHTML = kpi('Servers', `${running}/${total}`, 'running') + kpi('Host', 'loading…', '') + guestLowKpi(serversData)
    return
  }
  if (!host.available) {
    element.innerHTML = kpi('Servers', `${running}/${total}`, 'running', running === total && total ? 'good' : '') + kpi('netdata', 'unavailable', 'host graphs offline', 'bad') + guestLowKpi(serversData)
    return
  }
  const h = host.host || {}
  const disk = host.disks?.[0]
  const dataDisk = host.disks?.find((item) => item.path !== disk?.path && item.total_gb !== disk?.total_gb)
  const alarms = host.alarms || {}
  const alarmTone = alarms.critical ? 'bad' : alarms.warning ? 'warn' : 'good'
  const cards = [
    kpi('Host CPU', formatValue(h.cpu_percent, '%'), `${h.core_count || '—'} cores`, (h.cpu_percent || 0) > 85 ? 'warn' : ''),
    kpi('Host memory', formatValue(h.memory_percent, '%'), `${formatValue(h.memory_used_mb, 'MiB')} / ${formatValue(h.memory_total_mb, 'MiB')}`, (h.memory_percent || 0) > 90 ? 'warn' : ''),
    kpi('Load 1m', formatValue(h.load1, 'load'), `5m ${formatValue(h.load5, 'load')} · 15m ${formatValue(h.load15, 'load')}`),
    kpi('Root disk', formatValue(disk?.percent, '%'), disk ? `${disk.used_gb} / ${disk.total_gb} GB · ${disk.path}` : 'not available', (disk?.percent || 0) > 90 ? 'bad' : (disk?.percent || 0) > 80 ? 'warn' : ''),
    ...(dataDisk
      ? [kpi('Data disk', formatValue(dataDisk.percent, '%'), `${dataDisk.used_gb} / ${dataDisk.total_gb} GB · ${dataDisk.path}`, (dataDisk.percent || 0) > 90 ? 'bad' : (dataDisk.percent || 0) > 80 ? 'warn' : '')]
      : []),
    kpi('Servers', `${running}/${total}`, 'running', running === total && total ? 'good' : ''),
    kpi('netdata alarms', `${alarms.warning || 0} warn · ${alarms.critical || 0} crit`, `${alarms.normal || 0} normal`, alarmTone),
    guestLowKpi(serversData),
  ]
  element.innerHTML = cards.join('')
}

function renderMonitorSources(host) {
  const element = $('#monitorSources')
  if (!element) return
  if (!host) {
    element.textContent = 'Loading sources…'
    return
  }
  if (!host.available) {
    element.innerHTML = `<p class="notice bad">${esc(host.reason || 'netdata is not answering.')}</p><p class="small">Set <code>CJ_NETDATA_URL</code> if netdata does not listen on <code>127.0.0.1:19999</code>.</p>`
    return
  }
  element.innerHTML = `<div class="kv">
    <span class="k">Host</span><span class="v">${esc(host.netdata?.hostname || 'unknown')} · ${esc(host.netdata?.os || '')}</span>
    <span class="k">netdata</span><span class="v mono">${esc(host.netdata?.version || 'unknown')} · ${esc(host.netdata?.url || '')}</span>
    <span class="k">Kernel</span><span class="v mono">${esc(host.netdata?.kernel || 'unknown')}</span>
    <span class="k">Uptime</span><span class="v">${esc(formatDuration(host.host?.uptime_seconds))}</span>
    <span class="k">Instances</span><span class="v">QEMU process stats from <code>/proc</code> and guest CPU/RAM via qemu-guest-agent, kept for ${esc('24h')} in SQLite</span>
    <span class="k">Guest network</span><span class="v">per-instance network is not exposed by QEMU user-mode networking</span>
  </div>`
}

function renderHostCharts(host) {
  const seconds = host?.range?.seconds || 900
  const end = Date.now()
  const start = end - seconds * 1000
  const unavailable = !host || !host.available
  const empty = unavailable ? 'netdata is not answering' : 'No samples in this range yet.'
  const series = host?.series || {}

  if (unavailable || !series.cpu?.points?.length) {
    renderTimeChart($('#chart-host-cpu'), { series: [], start, end, empty })
  } else {
    renderTimeChart($('#chart-host-cpu'), {
      series: [{ key: 'cpu', label: 'CPU', color: chartColor(0), points: series.cpu.points.map((point) => ({ at: point.at, value: point.value })) }],
      unit: '%',
      max: 100,
      start,
      end,
      label: 'host cpu',
    })
  }

  if (unavailable || !series.memory?.points?.length) {
    renderTimeChart($('#chart-host-memory'), { series: [], start, end, empty })
  } else {
    const points = series.memory.points
    const total = points[points.length - 1]?.total || host.host?.memory_total_mb || 1
    renderTimeChart($('#chart-host-memory'), {
      series: [
        { key: 'used', label: 'used', color: chartColor(0), points: points.map((point) => ({ at: point.at, value: point.used })) },
        { key: 'cached', label: 'cached', color: chartColor(2), points: points.map((point) => ({ at: point.at, value: point.cached })) },
        { key: 'buffers', label: 'buffers', color: chartColor(3), points: points.map((point) => ({ at: point.at, value: point.buffers })) },
        { key: 'free', label: 'free', color: '#4a4a5c', points: points.map((point) => ({ at: point.at, value: point.free })) },
      ],
      unit: 'MiB',
      max: total,
      start,
      end,
      stacked: true,
      label: 'host memory',
    })
  }

  if (unavailable || !series.load?.points?.length) {
    renderTimeChart($('#chart-host-load'), { series: [], start, end, empty })
  } else {
    renderTimeChart($('#chart-host-load'), {
      series: [
        { key: 'load1', label: '1m', color: chartColor(0), points: series.load.points.map((point) => ({ at: point.at, value: point.load1 })) },
        { key: 'load5', label: '5m', color: chartColor(2), points: series.load.points.map((point) => ({ at: point.at, value: point.load5 })) },
        { key: 'load15', label: '15m', color: chartColor(3), points: series.load.points.map((point) => ({ at: point.at, value: point.load15 })) },
      ],
      unit: 'load',
      start,
      end,
      label: 'host load',
    })
  }

  if (unavailable || !series.disk?.points?.length) {
    renderTimeChart($('#chart-host-disk'), { series: [], start, end, empty })
  } else {
    renderTimeChart($('#chart-host-disk'), {
      series: [
        { key: 'read', label: 'read', color: chartColor(3), points: series.disk.points.map((point) => ({ at: point.at, value: point.read })) },
        { key: 'write', label: 'write', color: chartColor(4), points: series.disk.points.map((point) => ({ at: point.at, value: point.write })) },
      ],
      unit: 'KiB/s',
      start,
      end,
      label: 'host disk io',
    })
  }

  if (unavailable || !series.network?.points?.length) {
    renderTimeChart($('#chart-host-network'), { series: [], start, end, empty })
  } else {
    renderTimeChart($('#chart-host-network'), {
      series: [
        { key: 'rx', label: 'received', color: chartColor(1), points: series.network.points.map((point) => ({ at: point.at, value: point.rx })) },
        { key: 'tx', label: 'sent', color: chartColor(0), points: series.network.points.map((point) => ({ at: point.at, value: point.tx })) },
      ],
      unit: 'kilobits/s',
      start,
      end,
      label: 'host network',
    })
  }
}

// "QEMU uptime" is the hypervisor process, not the guest. A reboot resets the
// guest but keeps this counter (and the QEMU process) alive; only a power cycle
// restarts it. Say so on hover, or a working reboot looks like a no-op.
function uptimeTh() {
  return '<th title="QEMU process uptime. A reboot resets the guest but not this counter; use power cycle to restart QEMU.">QEMU uptime</th>'
}

// The guest's own memory reading. `metrics.memory_mb` is QEMU RSS on the host
// (page cache included), which is why a healthy 8 GB VM can read "100%". The
// guest agent reports MemAvailable; show FREE first so an operator can spot an
// overloaded machine at a glance, with used/total and the percentage below it.
function guestRamCell(server) {
  const guest = server?.metrics?.guest_memory
  if (!guest || guest.available !== true) {
    const rss = server?.metrics?.memory_mb
    const rssText = rss === null || rss === undefined ? '' : ` · VM RSS ${formatValue(rss, 'MiB')}`
    return {
      primary: '—',
      secondary: `${guest?.reason || 'waiting for guest agent'}${rssText}`,
      tone: 'mem-warn',
    }
  }
  const free = formatValue(guest.available_mb, 'MiB')
  const used = formatValue(guest.used_mb, 'MiB')
  const total = formatValue(guest.total_mb, 'MiB')
  const pct = guest.percent === null || guest.percent === undefined ? '—' : formatValue(guest.percent, '%')
  const tone = (guest.available_percent ?? 100) < 15 ? 'mem-bad' : (guest.available_percent ?? 100) < 30 ? 'mem-warn' : ''
  return {
    primary: `${free} free`,
    secondary: `${used} / ${total} used · ${pct}`,
    tone,
  }
}

// CPU has two honest readings. `cpu_percent` is the QEMU process on the host
// and also counts the work QEMU does for the guest (9p shares, emulation);
// `guest_cpu` is the guest's own /proc/stat, the number `top` shows. Lead with
// the guest and keep the QEMU number next to it, so "100% CPU" with an idle
// guest is visible as host-side work instead of an unexplained alarm.
function guestCpuCell(server) {
  const guest = server?.metrics?.guest_cpu
  const host = server?.metrics?.cpu_percent
  const hostText = host === null || host === undefined ? '—' : formatValue(host, '%')
  if (!guest || guest.available !== true) {
    return {
      primary: hostText,
      secondary: `QEMU (host)${guest?.reason ? ` · ${guest.reason}` : ''}`,
      tone: (host || 0) > 85 ? 'cpu-warn' : '',
    }
  }
  const pct = guest.percent === null || guest.percent === undefined ? '—' : formatValue(guest.percent, '%')
  return {
    primary: pct,
    secondary: `guest · QEMU (host) ${hostText}`,
    tone: (guest.percent || 0) > 85 ? 'cpu-warn' : '',
  }
}

// The sparkline follows the same primary reading as the cell: guest CPU when
// the history has it, otherwise the QEMU process.
function cpuHistoryValues(history) {
  const hasGuest = (history || []).some(
    (point) => point.guest_cpu_percent !== null && point.guest_cpu_percent !== undefined
  )
  return (history || []).map((point) => (hasGuest ? point.guest_cpu_percent : point.cpu_percent))
}

function renderInstanceTable(servers) {
  const body = $('#instanceRows')
  const empty = $('#instanceEmpty')
  if (!body) return
  body.innerHTML = servers.map(instanceRow).join('')
  if (empty) {
    empty.style.display = servers.length ? 'none' : 'block'
    empty.innerHTML = servers.length
      ? ''
      : `<p>No servers match these filters.</p>${filtersActive() ? '<button class="act" type="button" data-clear-filters>Clear filters</button>' : '<a class="act" href="/dashboard/servers" data-link>Create a server</a>'}`
  }
}

function instanceRow(server) {
  const metrics = server.metrics || {}
  const history = server.history || []
  const cpuSpark = sparkline(cpuHistoryValues(history), { color: chartColor(0) })
  const guest = guestRamCell(server)
  const cpu = guestCpuCell(server)
  const uptime = metrics.process_uptime_seconds ? formatDuration(metrics.process_uptime_seconds) : formatDuration(serverAge(server))
  return `<tr class="clickable" data-server-id="${esc(server.id)}">
    <td class="mono">${esc(server.id)}</td>
    <td><a href="/dashboard/servers/${esc(server.id)}" data-link><strong>${esc(server.name)}</strong></a></td>
    <td>${statusBadge(server.status)}</td>
    <td class="mono">${esc(typeNameOf(server))}</td>
    <td class="mono ${esc(cpu.tone)}"><span class="spark-cell">${cpuSpark}<span>${esc(cpu.primary)}</span></span><span class="small">${esc(cpu.secondary)}</span></td>
    <td class="mono ${esc(guest.tone)}">${esc(guest.primary)}<span class="small">${esc(guest.secondary)}</span></td>
    <td class="mono">${esc(uptime)}</td>
    <td class="mono small">${esc(hostnameOf(server))}</td>
    <td class="nowrap">${serverActions(server)}</td>
  </tr>`
}

function staticAsMonitored(server) {
  return {
    ...server,
    hostname: hostnameOf(server),
    metrics: { available: false, reason: 'waiting for the collector', cpu_percent: null, memory_mb: null, process_uptime_seconds: null },
    history: [],
  }
}

// ---------------------------------------------------------------------------
// Servers
// ---------------------------------------------------------------------------

function renderServers() {
  const view = $('#view')
  const types = state.types
  const images = state.images
  const keys = state.keys
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Servers</p>
        <h2>Virtual server instances</h2>
        <p class="lede">Every KVM guest on this host. Filters live in the URL, so a link with <code>?status=running&amp;type=cs1</code> is a shareable view.</p>
      </div>
      <div class="view-actions">${rangeGroup()}${refreshGroup()}<button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <div id="serversNotice"></div>
    <section class="panel">
      <div class="panel-head"><div><h3>Servers</h3><p>Click a row to open its graphs, actions and volumes.</p></div><div class="chips" id="serverChips"></div></div>
      ${filterBar()}
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Status</th><th>Type</th><th>Image</th><th>Guest CPU</th><th>Guest RAM</th><th>${uptimeTh()}</th><th>Hostname</th><th>Actions</th></tr></thead>
          <tbody id="serverRows"></tbody>
        </table>
      </div>
      <div class="empty" id="serverEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <details>
        <summary><strong>Create virtual server</strong> <span class="small">· cloud-init, SSH key or one-time root password</span></summary>
        <form id="serverForm" style="margin-top:.9rem">
          <div><label>Name / hostname</label><input name="name" placeholder="web-1" required></div>
          <div><label>Type</label><select name="server_type" id="typeSelect">${types
            .map((type) => `<option value="${esc(type.name)}" ${type.available === false ? 'disabled' : ''}>${esc(type.name)} · ${type.cores} vCPU / ${type.memory} GB / ${type.disk} GB${type.template ? ' · template' : ''}${type.available === false ? ' · unavailable on this node' : ''}</option>`)
            .join('')}</select></div>
          <div><label>App (optional)</label><select name="app" id="appSelect"><option value="">(none — plain server)</option>${(state.apps || [])
            .map((app) => `<option value="${esc(app.id)}">${esc(app.name)} · ${esc(app.category)}</option>`)
            .join('')}</select></div>
          <div><label>Image</label><select name="image" id="imageSelect">${images
            .map((image) => `<option value="${esc(image.name)}">${esc(image.name)} — ${esc(image.description)}</option>`)
            .join('')}</select></div>
          <div><label>Location</label><select name="location" id="locationSelect">${state.locations
            .map((location) => `<option value="${esc(location.name)}">${esc(location.name)} — ${esc(location.description || location.city || '')}</option>`)
            .join('')}</select></div>
          <div><label>SSH key</label><select name="ssh_key" id="keySelect"><option value="">(none — root password)</option>${keys
            .map((key) => `<option value="${key.id}">${esc(key.name)} · ${esc(key.fingerprint.slice(0, 18))}…</option>`)
            .join('')}</select></div>
          <div class="wide small" id="appHint"></div>
          <div class="wide"><label>Cloud-init user-data (optional)</label><textarea name="user_data" placeholder="#cloud-config&#10;packages: [nginx]"></textarea></div>
          <div class="wide row-actions"><button class="primary" type="submit">Create server</button><span class="small" id="createHint"></span></div>
        </form>
        <div class="err" id="serverErr" style="display:none"></div>
        <div class="ok" id="serverOk" style="display:none"></div>
        <p class="hint">A simple name becomes <code>&lt;name&gt;.${esc(EDGE_ZONE)}</code>; a dotted name is used as the FQDN. The edge routes HTTPS by hostname.</p>
      </details>
    </section>`
  bindFilters(view)
  bindServerForm()
  updateServers()
}

function serverRows(servers) {
  const body = $('#serverRows')
  const empty = $('#serverEmpty')
  if (!body) return
  body.innerHTML = servers.map((server) => {
    const metrics = server.metrics || {}
    const history = server.history || []
    const cpu = guestCpuCell(server)
    const guest = guestRamCell(server)
    const uptime = metrics.process_uptime_seconds ? formatDuration(metrics.process_uptime_seconds) : formatDuration(serverAge(server))
    const spark = sparkline(cpuHistoryValues(history), { color: chartColor(0) })
    return `<tr class="clickable" data-server-id="${esc(server.id)}">
      <td class="mono">${esc(server.id)}</td>
      <td><a href="/dashboard/servers/${esc(server.id)}" data-link><strong>${esc(server.name)}</strong></a><div class="small mono">${esc(server.image?.name || server.image_name || '')}${server.app ? ` · ${esc(server.app.name)}` : ''}</div></td>
      <td>${statusBadge(server.status)}</td>
      <td class="mono">${esc(typeNameOf(server))}</td>
      <td class="mono">${esc(imageNameOf(server))}</td>
      <td class="mono ${esc(cpu.tone)}"><span class="spark-cell">${spark}<span>${esc(cpu.primary)}</span></span><span class="small">${esc(cpu.secondary)}</span></td>
      <td class="mono ${esc(guest.tone)}">${esc(guest.primary)}<span class="small">${esc(guest.secondary)}</span></td>
      <td class="mono">${esc(uptime)}</td>
      <td class="mono small"><a href="https://${esc(hostnameOf(server))}" target="_blank" rel="noreferrer">${esc(hostnameOf(server))}</a>${
        server.labels?.['cj.io/ssh-port'] ? `<div class="small mono">ssh -p ${esc(server.labels['cj.io/ssh-port'])} root@${esc(server.public_net?.ipv4?.ip || '')}</div>` : ''
      }</td>
      <td>${serverActions(server)}</td>
    </tr>`
  }).join('')
  if (empty) {
    empty.style.display = servers.length ? 'none' : 'block'
    empty.innerHTML = servers.length
      ? ''
      : `<p>No servers match these filters.</p>${filtersActive() ? '<button class="act" type="button" data-clear-filters>Clear filters</button>' : '<p class="small">Create one below.</p>'}`
  }
}

// One menu per row: the table stays readable and every state-changing entry is
// a deliberate choice instead of a button sitting next to "open".
function serverActions(server) {
  return `<div class="menu">
    <button class="act menu-toggle" type="button" data-menu-toggle aria-haspopup="true" aria-expanded="false">actions <span class="chev" aria-hidden="true">▾</span></button>
    <div class="menu-pop" role="menu" aria-label="Actions for ${esc(server.name)}">
      ${actionMenuItems(server)}
    </div>
  </div>`
}

function actionMenuItems(server) {
  const id = esc(server.id)
  const running = server.status === 'running'
  const stopped = server.status === 'off' || server.status === 'unknown'
  const resizable = ['running', 'off', 'unknown'].includes(server.status)
  const item = (action, label, tone = '') =>
    `<button class="mi${tone ? ` ${tone}` : ''}" type="button" role="menuitem" data-server-action="${action}" data-id="${id}">${label}</button>`

  const groups = []
  const power = []
  if (stopped) power.push(item('poweron', 'Power on'))
  if (running) {
    power.push(item('reboot', 'Reboot'))
    power.push(item('shutdown', 'Shut down'))
    power.push(item('power_cycle', 'Power cycle'))
    power.push(item('poweroff', 'Power off', 'danger'))
  }
  if (power.length) groups.push(power.join(''))

  const tools = []
  if (running) tools.push(`<button class="mi" type="button" role="menuitem" data-terminal-open="${id}">Console</button>`)
  tools.push(`<button class="mi" type="button" role="menuitem" data-root-password="${id}">Root password</button>`)
  if (resizable) tools.push(`<button class="mi" type="button" role="menuitem" data-server-resize="${id}">Resize</button>`)
  groups.push(tools.join(''))

  groups.push(item('delete', 'Delete server', 'danger'))
  return groups.map((group) => `<div class="menu-group">${group}</div>`).join('')
}

function updateServers() {
  const notice = $('#serversNotice')
  if (notice) notice.innerHTML = state.monitoring.error ? `<div class="notice bad">${esc(state.monitoring.error.message)}</div>` : ''
  const count = $('#filter-count')
  const servers = state.monitoring.servers?.servers || state.servers.map(staticAsMonitored).filter(staticMatches)
  const counts = state.monitoring.servers?.counts || countStatuses(state.servers)
  const chips = $('#serverChips')
  if (chips) chips.innerHTML = statusChips(counts)
  if (count) count.textContent = `${servers.length} of ${counts.total}`
  serverRows(servers)
}

function staticMatches(server) {
  const q = state.filters.q.toLowerCase()
  if (q && !`${server.id} ${server.name} ${hostnameOf(server)}`.toLowerCase().includes(q)) return false
  if (state.filters.status && server.status !== state.filters.status) return false
  if (state.filters.type && typeNameOf(server) !== state.filters.type) return false
  if (state.filters.image && imageNameOf(server) !== state.filters.image) return false
  if (state.filters.location && server.location?.name !== state.filters.location) return false
  return true
}

// ---------------------------------------------------------------------------
// Server detail
// ---------------------------------------------------------------------------

function renderServerDetail(id) {
  const view = $('#view')
  const known = state.monitoring.server?.server || state.servers.find((server) => String(server.id) === String(id))
  const name = known?.name || `#${id}`
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker"><a href="/dashboard/servers" data-link>Servers</a> / #${esc(id)}</p>
        <h2 id="detailName">${esc(name)} <span id="detailStatus"></span></h2>
        <p class="lede" id="detailHostname">${esc(known ? hostnameOf(known) : '')}</p>
      </div>
      <div class="view-actions">${rangeGroup()}${refreshGroup()}<div class="row-actions" id="detailActions"></div></div>
    </div>
    <div id="detailNotice"></div>
    <section class="kpi-grid" id="detailKpis"></section>
    <div class="chart-grid">
      <section class="panel chart-panel"><h3>Instance CPU</h3><p class="chart-sub">Guest CPU via qemu-guest-agent · QEMU process CPU as the host view</p><div class="chart-slot" id="chart-server-cpu"></div></section>
      <section class="panel chart-panel"><h3>Instance memory</h3><p class="chart-sub">Guest RAM via qemu-guest-agent · free and used; falls back to QEMU RSS</p><div class="chart-slot" id="chart-server-memory"></div></section>
      <section class="panel chart-panel"><h3>Instance disk I/O</h3><p class="chart-sub">Process read/write bytes · /proc/&lt;qemu-pid&gt;/io</p><div class="chart-slot" id="chart-server-disk"></div></section>
      <section class="panel chart-panel"><h3>Instance network</h3><p class="chart-sub">Guest traffic is not exposed by QEMU user-mode networking</p><div class="chart-slot" id="chart-server-network"></div></section>
    </div>
    <div class="detail-grid">
      <section class="panel"><div class="panel-head"><h3>Server</h3></div><div id="detailMeta" class="kv"></div></section>
      <section class="panel"><div class="panel-head"><h3>Recent activity</h3><a class="act" href="/dashboard/actions" data-link>all actions</a></div><div id="detailSide"></div></section>
    </div>
    <section class="panel" id="detailSshPanel">
      <div class="panel-head">
        <div><h3>SSH keys</h3><p>Authorize another server's public key so it can log in as root over SSH.</p></div>
        <span class="small" id="detailSshStatus"></span>
      </div>
      <div id="detailSshKeys"></div>
      <form id="serverSshKeyForm">
        <div><label>Registered key</label><select name="ssh_key" id="serverSshKeySelect"><option value="">(choose a registered key)</option></select></div>
        <div><label>Or paste a new public key</label><textarea name="public_key" rows="2" spellcheck="false" placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... deployer@other-server"></textarea></div>
        <div><label>Name for a new key (optional)</label><input name="name" maxlength="64" placeholder="deployer"></div>
        <div class="wide row-actions"><button class="primary" type="submit">add key</button><span class="small">The guest is patched online when its agent answers; otherwise it is stopped and patched offline.</span></div>
      </form>
      <div class="err" id="serverSshKeyErr" style="display:none"></div>
    </section>
    <section class="panel" id="detailApiKeysPanel">
      <div class="panel-head">
        <div><h3>API keys</h3><p>Link user-role keys to this server and choose what each may do. Admin-role keys and the project token are operator credentials and always reach every server.</p></div>
        <span class="small" id="detailApiKeysStatus"></span>
      </div>
      <div id="detailApiKeyLinks"></div>
      <form id="serverApiKeyForm">
        <div><label for="serverApiKeySelect">User-role API key</label><select name="api_key" id="serverApiKeySelect"><option value="">(choose a user-role API key)</option></select></div>
        <div class="wide"><label>Permissions on this server</label><div class="perm-grid">${SERVER_KEY_PERMISSIONS.map(
          (name) => `<label><input type="checkbox" name="${esc(name)}" ${name === 'read' ? 'checked' : ''}> ${esc(name)}</label>`
        ).join('')}</div></div>
        <div class="wide row-actions"><button class="primary" type="submit">associate key</button><span class="small">Restart covers power on, reboot, power cycle and reset. Shutdown covers shut down and power off. Read controls GET requests. A key that creates a server is linked automatically with all four permissions.</span></div>
      </form>
      <div class="err" id="serverApiKeyErr" style="display:none"></div>
      <p class="hint">Read-only keys keep their GET-only scope even when more permissions are checked. Changes apply to the key's next request.</p>
    </section>
    <section class="panel" id="detailAppPanel" style="display:none"></section>`
  bindFilters(view)
  bindServerApiKeyForm()
  updateServerDetail()
}

function updateServerDetail() {
  const id = state.route.id
  const detail = state.monitoring.server
  const staticServer = state.servers.find((server) => String(server.id) === String(id))
  const server = detail?.server || staticServer
  const notice = $('#detailNotice')
  if (notice) {
    notice.innerHTML = state.monitoring.error
      ? `<div class="notice bad"><strong>Cannot load server #${esc(id)}.</strong><div class="detail">${esc(state.monitoring.error.message)}</div></div>`
      : ''
  }
  if (!server) {
    const element = $('#detailKpis')
    if (element) element.innerHTML = `<div class="notice bad">Server #${esc(id)} was not found.</div>`
    return
  }
  const nameElement = $('#detailName')
  if (nameElement) nameElement.innerHTML = `${esc(server.name)} <span id="detailStatus">${statusBadge(server.status)}</span>`
  const hostElement = $('#detailHostname')
  if (hostElement) hostElement.textContent = hostnameOf(server)
  const actions = $('#detailActions')
  if (actions) actions.innerHTML = serverActions(server)

  const metrics = server.metrics || {}
  const history = server.history || []
  const image = metrics.disk_image
  const guest = metrics.guest_memory || null
  const memoryUsed = metrics.memory_mb === null || metrics.memory_mb === undefined ? '—' : formatValue(metrics.memory_mb, 'MiB')
  const memoryTotal = server.memory ? `${server.memory} GB` : '—'
  const guestFree = guest?.available ? formatValue(guest.available_mb, 'MiB') : '—'
  const guestUsed = guest?.available ? formatValue(guest.used_mb, 'MiB') : '—'
  const guestTotal = guest?.total_mb ? formatValue(guest.total_mb, 'MiB') : memoryTotal
  const guestPercent = guest?.available ? guest.percent : null
  const guestTone = guest?.available
    ? (guestPercent ?? 0) > 85 ? 'bad' : (guestPercent ?? 0) > 70 ? 'warn' : 'good'
    : 'warn'
  const guestCpu = metrics.guest_cpu || null
  const guestCpuText = guestCpu?.available ? formatValue(guestCpu.percent, '%') : '—'
  const guestCpuDetail = guestCpu?.available
    ? `${formatValue(guestCpu.user_percent, '%')} user · ${formatValue(guestCpu.system_percent, '%')} system · ${formatValue(guestCpu.iowait_percent, '%')} iowait${
        (guestCpu.steal_percent || 0) > 0 ? ` · ${formatValue(guestCpu.steal_percent, '%')} steal` : ''
      }`
    : (guestCpu?.reason || 'waiting for guest agent')
  const guestCpuTone = guestCpu?.available ? ((guestCpu.percent ?? 0) > 85 ? 'warn' : '') : 'warn'
  const hostCpuText = metrics.cpu_percent === null || metrics.cpu_percent === undefined ? '—' : formatValue(metrics.cpu_percent, '%')
  const kpis = $('#detailKpis')
  if (kpis) {
    kpis.innerHTML = [
      kpi('Free RAM (guest)', guestFree, guest?.available ? `${guestUsed} used of ${guestTotal} · ${formatValue(guestPercent, '%')}` : (guest?.reason || 'guest agent unavailable'), guestTone),
      kpi('VM RSS (host)', memoryUsed, 'QEMU process · includes guest page cache', ''),
      kpi('Guest CPU', guestCpuText, guestCpuDetail, guestCpuTone),
      kpi('QEMU CPU (host)', hostCpuText, `${server.cpus} vCPU allocated · QEMU process`, (metrics.cpu_percent || 0) > 85 ? 'warn' : ''),
      kpi('QEMU uptime', formatDuration(metrics.process_uptime_seconds), `server age ${formatDuration(serverAge(server))}`),
      kpi('Disk image', image ? `${image.allocated_gb} GB` : '—', image ? `allocated of ${image.virtual_gb} GB virtual` : 'not readable'),
      kpi('Threads', metrics.threads ?? '—', metrics.state ? `process state ${metrics.state}` : ''),
      kpi('Status', server.status, `${server.ssh_public ? 'public SSH' : 'host-local SSH'} · port ${server.ssh_port || '—'}`),
    ].join('')
  }

  const seconds = detail?.range?.seconds || 900
  const end = Date.now()
  const start = end - seconds * 1000
  const empty = server.status === 'running' ? 'Collecting samples…' : `Server is ${server.status}; no live samples.`
  const series = (field) =>
    history.filter((point) => point[field] !== null && point[field] !== undefined).map((point) => ({ at: new Date(point.at).getTime(), value: point[field] }))
  const guestCpuHistory = history.some(
    (point) => point.guest_cpu_percent !== null && point.guest_cpu_percent !== undefined
  )
  const qemuCpuSeries = {
    key: 'qemu',
    label: 'QEMU (host)',
    color: guestCpuHistory ? chartColor(1) : chartColor(0),
    points: series('cpu_percent'),
  }
  renderTimeChart($('#chart-server-cpu'), {
    series: guestCpuHistory
      ? [{ key: 'guest', label: 'guest', color: chartColor(0), points: series('guest_cpu_percent') }, qemuCpuSeries]
      : [qemuCpuSeries],
    unit: '%',
    max: 100,
    start,
    end,
    empty,
    label: 'server cpu',
  })
  const guestHistory = history.filter(
    (point) => point.guest_memory_used_mb !== null && point.guest_memory_used_mb !== undefined
  )
  const memorySeries = guestHistory.length
    ? [
        { key: 'used', label: 'guest used', color: chartColor(2), points: series('guest_memory_used_mb') },
        { key: 'free', label: 'guest free', color: chartColor(1), points: series('guest_memory_available_mb') },
      ]
    : [{ key: 'resident', label: 'VM RSS', color: chartColor(2), points: series('memory_mb') }]
  renderTimeChart($('#chart-server-memory'), {
    series: memorySeries,
    unit: 'MiB',
    max: server.memory ? server.memory * 1024 : null,
    start,
    end,
    empty,
    label: 'server memory',
  })
  renderTimeChart($('#chart-server-disk'), {
    series: [
      { key: 'read', label: 'read', color: chartColor(3), points: series('read_bps') },
      { key: 'write', label: 'write', color: chartColor(4), points: series('write_bps') },
    ],
    unit: 'bytes/s',
    start,
    end,
    empty,
    label: 'server disk io',
  })
  renderTimeChart($('#chart-server-network'), {
    series: [],
    start,
    end,
    empty: 'QEMU user-mode networking does not expose per-guest byte counters to the host.',
  })

  const meta = $('#detailMeta')
  if (meta) {
    const serverType = server.server_type
    meta.innerHTML = `
      <span class="k">Type</span><span class="v mono">${esc(serverType?.name || '—')} · ${esc(serverType?.cores || server.cpus || '—')} vCPU / ${esc(serverType?.memory || server.memory || '—')} GB / ${esc(serverType?.disk || server.disk || '—')} GB</span>
      <span class="k">Image</span><span class="v mono">${esc(server.image?.name || '—')}</span>
      <span class="k">Location</span><span class="v mono">${esc(server.location?.name || '—')}</span>
      <span class="k">Hostname</span><span class="v mono">${esc(hostnameOf(server))}</span>
      <span class="k">Ports</span><span class="v mono">HTTP ${esc(server.http_port || '—')} · SSH ${esc(server.ssh_port || '—')}</span>
      <span class="k">Created</span><span class="v">${esc(formatCreated(server.created))}</span>
      <span class="k">Collector</span><span class="v">${esc(metrics.source || '—')}${metrics.pid ? ` · pid ${esc(metrics.pid)}` : ''}</span>
      <span class="k">Network</span><span class="v">${esc(metrics.network?.reason || 'per-instance network unavailable')}</span>`
  }

  renderServerSshKeys(server)
  renderServerApiKeys(server)
  renderServerApp(server)

  const side = $('#detailSide')
  if (side) {
    const actionsForServer = state.actions.filter((action) => String(action.resources?.[0]?.id) === String(id)).slice(0, 5)
    const volumes = state.volumes.filter((volume) => String(volume.server) === String(id))
    const shares = (state.mounts || []).filter((mount) => String(mount.server) === String(id))
    const volumeMounts = (state.volumeMounts || []).filter((mount) => String(mount.server) === String(id))
    side.innerHTML = `<div class="small" style="margin-bottom:.4rem">Actions</div>${
      actionsForServer.length
        ? `<ul class="watch-list">${actionsForServer
            .map(
              (action) =>
                `<li><span class="name mono">#${esc(action.id)} ${esc(action.command)}</span><span class="status ${action.status === 'success' ? 'running' : action.status === 'error' ? 'error' : 'starting'}"><span class="dot"></span>${esc(action.status)}</span></li>`
            )
            .join('')}</ul>`
        : '<p class="small">No actions yet.</p>'
    }
    <div class="small" style="margin:.8rem 0 .4rem">Volumes</div>${
      volumes.length
        ? `<ul class="watch-list">${volumes.map((volume) => `<li><span class="name mono">${esc(volume.name)} · ${volume.size} GB</span><a class="act" href="/dashboard/volumes" data-link>manage</a></li>`).join('')}</ul>`
        : '<p class="small">No volumes attached.</p>'
    }
    <div class="small" style="margin:.8rem 0 .4rem">Host folders <a class="act" href="/dashboard/shares" data-link style="margin-left:.4rem">manage</a></div>${
      shares.length
        ? `<ul class="watch-list">${shares.map((mount) => `<li><span class="name mono">${esc(mount.mount_point)} ← ${esc(mount.host_path)}</span><span class="small">${mount.readonly ? 'ro' : 'rw'}${mount.app_folder ? ` · app folder ${esc(mount.app_folder)}` : ''}</span></li>`).join('')}</ul>`
        : '<p class="small">No host folders shared. Add one from <a href="/dashboard/shares" data-link>Shares</a>.</p>'
    }
    <div class="small" style="margin:.8rem 0 .4rem">Volume folders <a class="act" href="/dashboard/shares" data-link style="margin-left:.4rem">manage</a></div>${
      volumeMounts.length
        ? `<ul class="watch-list">${volumeMounts.map((mount) => `<li><span class="name mono">${esc(mount.mount_point)} ← ${esc(mount.volume_name || `volume #${mount.volume}`)}</span><span class="small">${mount.readonly ? 'ro' : 'rw'}${mount.app_folder ? ` · app folder ${esc(mount.app_folder)}` : ''}</span></li>`).join('')}</ul>`
        : '<p class="small">No volumes mapped to app folders.</p>'
    }`
  }
}

function renderServerSshKeys(server) {
  const panel = $('#detailSshPanel')
  if (!panel) return
  const staticServer = state.servers.find((item) => String(item.id) === String(server.id))
  const edgeIp = staticServer?.public_net?.ipv4?.ip || ''
  const status = $('#detailSshStatus')
  if (status) {
    status.innerHTML = server.ssh_public
      ? `<span class="status running"><span class="dot"></span>public SSH</span>${edgeIp ? ` <span class="mono small">ssh -p ${esc(server.ssh_port || '')} root@${esc(edgeIp)}</span>` : ''}`
      : `<span class="pill">host-local SSH</span> <span class="small">enroll a key to expose port ${esc(server.ssh_port || '—')} on the edge</span>`
  }
  const keys = Array.isArray(server.ssh_keys) ? server.ssh_keys : []
  const list = $('#detailSshKeys')
  if (list) {
    list.innerHTML = keys.length
      ? `<div class="table-wrap"><table>
          <thead><tr><th>Name</th><th>Fingerprint</th><th>Public key</th><th></th></tr></thead>
          <tbody>${keys
            .map(
              (key) => `<tr>
                <td><strong>${esc(key.name || 'ssh key')}</strong>${key.registered === false ? ' <span class="pill">unregistered</span>' : ''}</td>
                <td class="mono small">${esc(key.fingerprint || '—')}</td>
                <td class="mono small" style="word-break:break-all">${esc(key.public_key || '')}</td>
                <td><button class="act danger" type="button" data-server-ssh-key="${esc(key.fingerprint || key.public_key || '')}">remove</button></td>
              </tr>`
            )
            .join('')}</tbody>
        </table></div>`
      : '<p class="small">No tenant keys are authorized on this server yet.</p>'
  }
  const select = $('#serverSshKeySelect')
  if (select) {
    const attached = new Set(keys.map((key) => key.fingerprint))
    const available = (state.keys || []).filter((key) => !attached.has(key.fingerprint))
    const current = select.value
    select.innerHTML = `<option value="">(choose a registered key)</option>${available
      .map(
        (key) =>
          `<option value="${esc(key.id)}">${esc(key.name)} · ${esc(String(key.fingerprint || '').slice(0, 18))}…</option>`
      )
      .join('')}`
    if (current && available.some((key) => String(key.id) === String(current))) select.value = current
  }
  bindServerSshKeyForm(server.id)
}

function bindServerSshKeyForm(id) {
  const form = $('#serverSshKeyForm')
  if (!form || form.dataset.bound === '1') return
  form.dataset.bound = '1'
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#serverSshKeyErr', null)
    const data = new FormData(form)
    const publicKey = String(data.get('public_key') || '').trim()
    const keyId = String(data.get('ssh_key') || '').trim()
    if (!publicKey && !keyId) {
      showFormError('#serverSshKeyErr', new Error('Choose a registered key or paste a public key.'))
      return
    }
    const body = publicKey
      ? { public_key: publicKey, ...(String(data.get('name') || '').trim() ? { name: String(data.get('name')).trim() } : {}) }
      : { ssh_key: keyId }
    const button = form.querySelector('button[type="submit"]')
    if (button) {
      button.disabled = true
      button.textContent = 'adding…'
    }
    try {
      const result = await adminJson(`/admin/servers/${encodeURIComponent(id)}/ssh-keys`, {
        method: 'POST',
        body: JSON.stringify(body),
      })
      if (result.restart_error) toast(`Key added, but the server did not restart: ${result.restart_error}`, 'error')
      else toast('SSH key added', 'ok')
      form.reset()
      await refreshStatic()
      await loadMonitoring()
      updateCurrentView()
    } catch (error) {
      showFormError('#serverSshKeyErr', error)
    } finally {
      if (button) {
        button.disabled = false
        button.textContent = 'add key'
      }
    }
  })
}

async function removeServerSshKey(id, identifier) {
  const ok = await confirmAction({
    title: 'Remove SSH key',
    message: 'Remove this key from the server? Authorized_keys is updated immediately and the seed stops enrolling it.',
    confirmLabel: 'Remove key',
    danger: true,
  })
  if (!ok) return
  try {
    const result = await adminJson(
      `/admin/servers/${encodeURIComponent(id)}/ssh-keys/${encodeURIComponent(identifier)}`,
      { method: 'DELETE' }
    )
    if (result.restart_error) toast(`Key removed, but the server did not restart: ${result.restart_error}`, 'error')
    else toast('SSH key removed', 'ok')
    await refreshStatic()
    await loadMonitoring()
    updateCurrentView()
  } catch (error) {
    toastError(error)
  }
}

function deploymentHtml(deployment) {
  if (!deployment) return '<p class="small">The installer has not reported yet. Output appears here as soon as the guest agent answers.</p>'
  const usage = deployment.usage || ''
  const output = deployment.output || deployment.log || ''
  return `<div class="kv">
      <span class="k">Status</span><span class="v">${statusBadge(deployment.status)}</span>
      <span class="k">Updated</span><span class="v">${esc(formatCreated(deployment.updated))}</span>
      <span class="k">Finished</span><span class="v">${esc(deployment.finished ? formatCreated(deployment.finished) : '—')}</span>
    </div>
    <h4>Usage</h4>
    ${usage ? `<pre class="app-output mono">${esc(usage)}</pre>` : '<p class="small">No usage output yet.</p>'}
    <h4>Installer log</h4>
    ${output ? `<pre class="app-output mono">${esc(output)}</pre>` : '<p class="small">No installer output yet.</p>'}`
}

function syncServerApiKeyFormScope() {
  const form = $('#serverApiKeyForm')
  if (!form) return
  const select = form.querySelector('[name="api_key"]')
  const key = (state.apiKeys || []).find((item) => String(item.id) === String(select?.value || ''))
  const readOnly = key?.scope === 'read'
  for (const name of ['restart', 'shutdown', 'delete']) {
    const input = form.querySelector(`[name="${name}"]`)
    if (!input) continue
    input.disabled = Boolean(readOnly)
    if (readOnly) input.checked = false
  }
}

function renderServerApiKeys(server) {
  const panel = $('#detailApiKeysPanel')
  if (!panel) return
  const serverId = String(server.id)
  const keys = (state.apiKeys || []).filter((key) => key.role !== 'admin')
  const linked = []
  for (const key of keys) {
    const link = (key.servers || []).find((item) => String(item.id) === serverId)
    if (link) linked.push({ key, permissions: link.permissions || {} })
  }
  const linkedIds = new Set(linked.map((item) => String(item.key.id)))
  const available = keys.filter((key) => key.active && !linkedIds.has(String(key.id)))
  const status = $('#detailApiKeysStatus')
  if (status) status.textContent = linked.length ? `${linked.length} linked` : 'none linked'
  const host = $('#detailApiKeyLinks')
  if (host) {
    host.innerHTML = linked.length
      ? linked
          .map(({ key, permissions }) => {
            const readOnly = key.scope === 'read'
            const locked = !key.active
            return `<div class="key-link-row" data-key-row="${esc(key.id)}">
              <div class="key-link-main"><strong>${esc(key.name)}</strong> <span class="small mono">${esc(key.token_prefix)}… · ${key.scope === 'read' ? 'read-only' : 'read-write'}${locked ? ' · revoked' : ''}</span></div>
              <div class="perm-grid">${SERVER_KEY_PERMISSIONS.map(
                (name) =>
                  `<label><input type="checkbox" data-server-key-perm="${esc(name)}" data-key-id="${esc(key.id)}" ${permissions[name] ? 'checked' : ''} ${locked || (readOnly && name !== 'read') ? 'disabled' : ''}> ${esc(name)}</label>`
              ).join('')}</div>
              <button class="act danger" type="button" data-server-key-unlink="${esc(key.id)}">unlink</button>
            </div>`
          })
          .join('')
      : '<p class="small">No user-role API keys are linked to this server. Choose a key below to give it access.</p>'
  }
  const select = $('#serverApiKeySelect')
  if (select) {
    const previous = select.value
    select.innerHTML = `<option value="">${available.length ? '(choose a user-role API key)' : '(no unlinked user-role API keys — create one on the API keys page)'}</option>${available
      .map(
        (key) =>
          `<option value="${esc(key.id)}">${esc(key.name)} · ${esc(key.token_prefix)}… · ${key.scope === 'read' ? 'read-only' : 'read-write'}</option>`
      )
      .join('')}`
    select.disabled = !available.length
    if (previous && available.some((key) => String(key.id) === previous)) select.value = previous
  }
  syncServerApiKeyFormScope()
}

function bindServerApiKeyForm() {
  const form = $('#serverApiKeyForm')
  if (!form) return
  form.querySelector('[name="api_key"]')?.addEventListener('change', syncServerApiKeyFormScope)
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#serverApiKeyErr', null)
    const data = new FormData(form)
    const keyId = String(data.get('api_key') || '')
    if (!keyId) {
      showFormError('#serverApiKeyErr', new Error('Choose a user-role API key first.'))
      return
    }
    const permissions = Object.fromEntries(SERVER_KEY_PERMISSIONS.map((name) => [name, Boolean(data.get(name))]))
    const serverId = state.route.id || state.monitoring.server?.server?.id
    try {
      await adminJson(`/admin/servers/${encodeURIComponent(serverId)}/api-keys`, {
        method: 'POST',
        body: JSON.stringify({ api_key_id: Number(keyId), permissions }),
      })
      await refreshStatic()
      updateServerDetail()
      toast('API key linked to the server', 'ok')
    } catch (error) {
      showFormError('#serverApiKeyErr', error)
    }
  })
}

async function saveServerApiKeyPermissions(keyId, permissions) {
  const serverId = state.route.id || state.monitoring.server?.server?.id
  try {
    await adminJson(
      `/admin/servers/${encodeURIComponent(serverId)}/api-keys/${encodeURIComponent(keyId)}`,
      { method: 'PUT', body: JSON.stringify({ permissions }) }
    )
    await refreshStatic()
    updateServerDetail()
  } catch (error) {
    toastError(error)
    updateServerDetail()
  }
}

async function unlinkServerApiKey(keyId) {
  const key = (state.apiKeys || []).find((item) => String(item.id) === String(keyId))
  const serverId = state.route.id || state.monitoring.server?.server?.id
  const ok = await confirmAction({
    title: 'Unlink API key',
    message: `Remove ${key?.name || `key #${keyId}`} from this server? The key will receive 404 for the server on its next request.`,
    confirmLabel: 'Unlink key',
  })
  if (!ok) return
  try {
    await adminJson(
      `/admin/servers/${encodeURIComponent(serverId)}/api-keys/${encodeURIComponent(keyId)}`,
      { method: 'DELETE' }
    )
    await refreshStatic()
    updateServerDetail()
    toast('API key unlinked from the server', 'ok')
  } catch (error) {
    toastError(error)
  }
}

function onServerApiKeyChange(event) {
  const input = event.target.closest('[data-server-key-perm]')
  if (!input) return
  const row = input.closest('[data-key-row]')
  if (!row) return
  const permissions = {}
  for (const name of SERVER_KEY_PERMISSIONS) {
    permissions[name] = Boolean(row.querySelector(`[data-server-key-perm="${name}"]`)?.checked)
  }
  void saveServerApiKeyPermissions(input.dataset.keyId, permissions)
}

function renderServerApp(server) {
  const panel = $('#detailAppPanel')
  if (!panel) return
  const app = server?.app
  if (!app) {
    panel.style.display = 'none'
    panel.innerHTML = ''
    return
  }
  panel.style.display = ''
  const history = Array.isArray(app.deployments) ? app.deployments : []
  const older = history.slice(1)
  panel.innerHTML = `<div class="panel-head">
      <div><h3>App · ${esc(app.name)}</h3><p>${esc(app.description || '')}</p></div>
      <div class="chips">${app.category ? `<span class="chip">${esc(app.category)}</span>` : ''}${app.port ? `<span class="chip mono">:${esc(app.port)}</span>` : ''}</div>
    </div>
    ${deploymentHtml(app.deployment)}
    ${
      older.length
        ? `<details style="margin-top:.8rem"><summary><strong>Earlier deployments (${older.length})</strong> — logs are kept</summary>${older
            .map(
              (deployment) =>
                `<div class="app-deployment"><div class="small mono">#${esc(deployment.id)} · ${esc(deployment.status)} · ${esc(formatCreated(deployment.created))}</div>${deploymentHtml(deployment)}</div>`
            )
            .join('')}</details>`
        : ''
    }`
}

function formatCreated(value) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toLocaleString()
}

function formatNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number.toLocaleString() : '—'
}

function formatBytes(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  const index = Math.min(units.length - 1, Math.floor(Math.log(number) / Math.log(1024)))
  const scaled = number / 1024 ** index
  return `${scaled.toFixed(scaled >= 100 || index === 0 ? 0 : 1)} ${units[index]}`
}

function relativeAgo(value) {
  const at = new Date(value).getTime()
  if (!Number.isFinite(at)) return 'never'
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

// ---------------------------------------------------------------------------
// Apps
// ---------------------------------------------------------------------------

function appCardHtml(app) {
  const logo = app.logo_url
    ? `<img class="app-logo" src="${esc(app.logo_url)}" alt="" loading="lazy" decoding="async">`
    : ''
  const tags =
    Array.isArray(app.tags) && app.tags.length
      ? `<div class="app-tags">${app.tags.map((tag) => `<span>${esc(tag)}</span>`).join('')}</div>`
      : ''
  return `<article class="app-card">
    <div class="app-card-head">
      <div class="app-card-title">${logo}<h4>${esc(app.name)}</h4></div>
      <span class="chip">${esc(app.category)}</span>
    </div>
    <p>${esc(app.description || '')}</p>
    ${tags}
    ${Array.isArray(app.folders) && app.folders.length ? `<div class="small"><strong>Persistent folders:</strong> ${app.folders.map((folder) => `<span class="mono">${esc(folder.path)}</span>${folder.description ? ` <span>(${esc(folder.description)})</span>` : ''}`).join(' · ')}</div>` : ''}
    <div class="small mono">${esc(app.id)}${app.version ? ` · v${esc(app.version)}` : ''}${app.image_name ? ` · ${esc(app.image_name)}` : ''}${app.port ? ` · port ${esc(app.port)}` : ' · no web port'}${app.defaults ? ` · ${esc(app.defaults.cpus)} vCPU / ${esc(app.defaults.memory)} GB / ${esc(app.defaults.disk)} GB` : ''}${app.builtin ? ' · repository' : ' · custom'}</div>
    <div class="app-card-foot row-actions">
      <a class="act" href="/dashboard/servers?app=${encodeURIComponent(app.id)}" data-link>create server</a>
      <button class="act" type="button" data-app-edit="${esc(app.id)}">edit</button>
      <button class="act danger" type="button" data-app-delete="${esc(app.id)}">delete</button>
    </div>
  </article>`
}

function appDeploymentsHtml(deployments) {
  const serverFor = (id) => state.servers.find((server) => String(server.id) === String(id)) || null
  if (!deployments.length) {
    return '<div class="empty">No app deployments yet. Create a server with an app to see its usage and installer log here.</div>'
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>ID</th><th>Server</th><th>App</th><th>Status</th><th>Updated</th><th>Log</th></tr></thead>
    <tbody>${deployments
      .map(
        (deployment) => `<tr>
          <td class="mono">${esc(deployment.id)}</td>
          <td>${deployment.server_id ? (serverFor(deployment.server_id) ? `<a href="/dashboard/servers/${esc(deployment.server_id)}" data-link>${esc(serverFor(deployment.server_id).name)}</a>` : `#${esc(deployment.server_id)} (deleted or not loaded)`) : '—'}</td>
          <td>${esc(deployment.app_name || deployment.app_id)}</td>
          <td>${statusBadge(deployment.status)}</td>
          <td class="mono small">${esc(formatCreated(deployment.updated))}</td>
          <td><button class="act" type="button" data-app-deployment="${esc(deployment.id)}">view output</button></td>
        </tr>`
      )
      .join('')}</tbody></table></div>`
}

function appReposHtml(repos) {
  if (!repos.length) {
    return '<div class="empty">No app repositories configured. The official repository is added automatically; add a custom repository or folder below.</div>'
  }
  return `<div class="table-wrap"><table>
    <thead><tr><th>Source</th><th>Origin</th><th>Apps</th><th>Last sync</th><th>Status</th><th></th></tr></thead>
    <tbody>${repos
      .map(
        (repo) => `<tr>
          <td class="mono small" style="word-break:break-all">${esc(repo.label || repo.spec)}${repo.label ? `<div class="small">${esc(repo.spec)}</div>` : ''}</td>
          <td><span class="chip">${esc(repo.origin)}</span></td>
          <td class="mono">${esc(repo.apps_count ?? 0)}</td>
          <td class="mono small">${repo.last_sync ? esc(formatCreated(repo.last_sync)) : 'never'}</td>
          <td class="small">${repo.last_error ? `<span class="err-text">${esc(repo.last_error)}</span>` : 'ok'}</td>
          <td>${repo.protected || repo.origin === 'env' ? '' : `<button class="act danger" type="button" data-app-repo-remove="${esc(repo.id)}">remove</button>`}</td>
        </tr>`
      )
      .join('')}</tbody></table></div>`
}

function appTags(apps = state.apps || []) {
  const tags = new Set()
  for (const app of apps) {
    for (const tag of Array.isArray(app?.tags) ? app.tags : []) {
      const clean = String(tag || '').trim()
      if (clean) tags.add(clean)
    }
  }
  return [...tags].sort((left, right) => left.localeCompare(right))
}

function filterApps(apps = state.apps || []) {
  const query = String(state.appFilters.q || '').trim().toLowerCase()
  const tag = String(state.appFilters.tag || '').trim().toLowerCase()
  return apps.filter((app) => {
    const tagList = Array.isArray(app?.tags) ? app.tags.map((item) => String(item).toLowerCase()) : []
    if (tag && !tagList.includes(tag)) return false
    if (!query) return true
    const haystack = [app?.id, app?.name, app?.category, app?.description, ...(Array.isArray(app?.tags) ? app.tags : [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return haystack.includes(query)
  })
}

function appFilterHtml() {
  const tags = appTags()
  return `<div class="filter-bar app-filter-bar">
    <div class="filter-field grow"><label for="app-filter-q">Search apps</label><input id="app-filter-q" type="search" data-app-filter="q" value="${esc(state.appFilters.q)}" placeholder="name, id, category, description or tag"></div>
    <div class="filter-field"><label for="app-filter-tag">Tag</label><select id="app-filter-tag" data-app-filter="tag"><option value="">All tags</option>${tags
      .map((tag) => `<option value="${esc(tag)}" ${state.appFilters.tag === tag ? 'selected' : ''}>${esc(tag)}</option>`)
      .join('')}</select></div>
    <div class="filter-actions"><button class="act" type="button" data-app-filter-clear>Clear</button></div>
  </div>`
}

function updateApps() {
  const allApps = state.apps || []
  const tags = appTags(allApps)
  if (state.appFilters.tag && !tags.includes(state.appFilters.tag)) state.appFilters.tag = ''
  const tagSelect = $('#app-filter-tag')
  if (tagSelect) {
    const options = ['', ...tags]
    const signature = options.join('\u0000')
    if (tagSelect.dataset.options !== signature) {
      tagSelect.dataset.options = signature
      tagSelect.innerHTML = options
        .map((tag) => `<option value="${esc(tag)}">${tag ? esc(tag) : 'All tags'}</option>`)
        .join('')
    }
    tagSelect.value = state.appFilters.tag
  }
  const apps = filterApps(allApps)
  const catalog = $('#appCatalog')
  if (catalog) {
    catalog.innerHTML =
      apps.map(appCardHtml).join('') ||
      (allApps.length ? '<div class="empty">No apps match the filter.</div>' : '<div class="empty">No apps. Create one below.</div>')
  }
  const count = $('#appCount')
  if (count) {
    const shown = apps.length === allApps.length ? `${apps.length}` : `${apps.length} of ${allApps.length}`
    count.textContent = `${shown} ${allApps.length === 1 ? 'app' : 'apps'} · ${allApps.filter((app) => app.builtin).length} from repositories`
  }
  const deployments = $('#appDeployments')
  if (deployments) deployments.innerHTML = appDeploymentsHtml(state.appDeployments || [])
  const repoList = $('#appRepoList')
  if (repoList) {
    repoList.innerHTML = state.appReposUnavailable
      ? '<div class="empty">App repository management is unavailable on this engine. Restart the controller to load the repository endpoints.</div>'
      : appReposHtml(state.appRepos || [])
    repoList.querySelectorAll('[data-app-repo-remove]').forEach((button) => {
      button.addEventListener('click', () => removeAppRepo(button.dataset.appRepoRemove))
    })
  }
  const repoForm = $('#appRepoForm')
  if (repoForm) repoForm.style.display = state.appReposUnavailable ? 'none' : ''
  for (const button of $$('[data-app-sync]')) button.disabled = state.appReposUnavailable
  const repoCount = $('#appRepoCount')
  if (repoCount) {
    repoCount.textContent = state.appReposUnavailable
      ? 'Repository API unavailable on this controller build'
      : `${(state.appRepos || []).length} source${(state.appRepos || []).length === 1 ? '' : 's'}`
  }
}

function renderApps() {
  const view = $('#view')
  if (!view) return
  state.editingAppId = null
  const images = state.images || []
  const imageOptions = images.length
    ? images.map((image) => `<option value="${esc(image.name)}">${esc(image.name)} — ${esc(image.description || '')}</option>`).join('')
    : '<option value="ubuntu-24.04">ubuntu-24.04</option>'
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Apps</p>
        <h2>Deployment presets</h2>
        <p class="lede">An app is the service a server runs (WordPress, codx-junior, DeepSeek Harness, ...). Pick one in <a href="/dashboard/servers" data-link>Create virtual server</a>. Every installer writes usage output and a log; both are kept below and on the server page.</p>
      </div>
      <div class="view-actions">${rangeGroup()}${refreshGroup()}<button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <section class="panel">
      <div class="panel-head">
        <div><h3>Catalog</h3><p id="appCount"></p></div>
        <div class="row-actions">
          <button class="act" type="button" id="appCatalogSync" data-app-sync title="Pull the latest app definitions from the configured repositories">sync latest apps</button>
          <button class="act" type="button" data-app-new>new app</button>
        </div>
      </div>
      ${appFilterHtml()}
      <div class="err" id="appCatalogErr" style="display:none"></div>
      <div class="ok" id="appCatalogOk" style="display:none"></div>
      <div class="app-grid" id="appCatalog"></div>
    </section>
    <section class="panel">
      <div class="panel-head">
        <div>
          <h3>Create app from git repository</h3>
          <p>Import one app definition from a git repository that follows the app format (<code>app.json</code> + <code>install.sh</code>). Use <code>#ref::folder</code> to pin a branch/tag/commit or select a folder inside the repository.</p>
        </div>
      </div>
      <form id="appGitForm">
        <div><label>Git repository URL</label><input name="source" placeholder="https://github.com/org/my-app.git#main::apps/my-app" required></div>
        <div><label>App id (optional)</label><input name="app" placeholder="auto when the repository has one app" maxlength="40"></div>
        <div class="row-actions"><button class="primary" type="submit">create app from repository</button></div>
      </form>
      <div class="err" id="appGitErr" style="display:none"></div>
      <div class="ok" id="appGitOk" style="display:none"></div>
    </section>
    <section class="panel">
      <div class="panel-head">
        <div>
          <h3>App repositories</h3>
          <p>Load apps from local folders or git repositories that follow the app format. Repository updates follow automatically unless the app has local edits.</p>
          <p id="appRepoCount"></p>
        </div>
        <button class="act" type="button" id="appReposSync" data-app-sync>sync repositories</button>
      </div>
      <div id="appRepoList"></div>
      <form id="appRepoForm">
        <div><label>Repository or folder</label><input name="spec" placeholder="https://github.com/codx-junior/codx-cloud-engine-apps.git or /srv/codx-apps" required></div>
        <div><label>Label (optional)</label><input name="label" maxlength="80"></div>
        <div class="row-actions"><button class="primary" type="submit">add repository</button></div>
      </form>
      <div class="err" id="appRepoErr" style="display:none"></div>
      <div class="ok" id="appRepoOk" style="display:none"></div>
    </section>
    <section class="panel" id="appFormPanel">
      <h2 id="appFormTitle">Add app</h2>
      <form id="appForm">
        <div><label>Name</label><input name="name" placeholder="My App" maxlength="80" required></div>
        <div><label>ID (optional)</label><input name="id" placeholder="auto from name" maxlength="40" pattern="[a-z0-9][a-z0-9-]*" title="lowercase letters, numbers and dashes"></div>
        <div><label>Category</label><input name="category" placeholder="Custom" maxlength="40"></div>
        <div><label>Web port</label><input name="port" type="number" min="1" max="65535" step="1" value="80"></div>
        <div><label>vCPU</label><input name="cpus" type="number" min="1" max="128" step="1" value="2" required></div>
        <div><label>Memory (GB)</label><input name="memory" type="number" min="1" max="1024" step="1" value="4" required></div>
        <div><label>Disk (GB)</label><input name="disk" type="number" min="10" max="10240" step="1" value="40" required></div>
        <div><label>OS image</label><select name="image">${imageOptions}</select></div>
        <div><label>Website</label><input name="website" placeholder="https://example.com" maxlength="500"></div>
        <div><label>Documentation</label><input name="documentation" placeholder="https://example.com/docs" maxlength="500"></div>
        <div><label>Tags (comma separated)</label><input name="tags" placeholder="cms, blog, website" maxlength="240"></div>
        <div><label>Logo URL</label><input name="logo_url" placeholder="https://example.com/logo.svg" maxlength="500"></div>
        <div class="wide"><label>Description</label><input name="description" placeholder="What this app deploys" maxlength="500"></div>
        <div class="wide"><label>Persistent folders (JSON array)</label><textarea name="folders" class="script-editor" style="min-height:7rem" placeholder='[{&quot;id&quot;:&quot;data&quot;,&quot;path&quot;:&quot;/opt/my-app/data&quot;,&quot;description&quot;:&quot;Application data&quot;}]'></textarea></div>
        <div class="wide small">Folders the app can persist. Each entry needs a unique <code>id</code> and an absolute <code>path</code>; a server volume or host share can be mapped to these paths. The installer should write important data to them.</div>
        <div class="wide"><label>Installer script (shell body)</label><textarea name="script" class="script-editor" placeholder="apt-get update&#10;apt-get install -y nginx&#10;...&#10;cat > &quot;$USAGE_FILE&quot; <<EOF&#10;URL: https://$CJ_HOSTNAME/&#10;EOF" required></textarea></div>
        <div class="wide small">Runs as root on first boot. Available variables: <code>$CJ_HOSTNAME</code>, <code>$CJ_APP_ID</code>, <code>$CJ_APP_VERSION</code>, <code>$APP_DIR</code>, <code>$STATE_FILE</code>, <code>$USAGE_FILE</code>, <code>$LOG_FILE</code>. Write the connection details to <code>$USAGE_FILE</code>.</div>
        <div class="wide row-actions">
          <button class="primary" type="submit" id="appSubmit">Create app</button>
          <button class="act" type="button" id="appCancel" style="display:none">cancel edit</button>
          <span class="small">saved apps appear in <code>/v1/apps</code> and the server create form</span>
        </div>
      </form>
      <div class="err" id="appErr" style="display:none"></div>
      <div class="ok" id="appOk" style="display:none"></div>
    </section>
    <section class="panel">
      <div class="panel-head"><div><h3>App deployments</h3><p>Installer output is retained after the run, after a server delete, and across controller restarts.</p></div></div>
      <div id="appDeployments"></div>
    </section>`
  bindFilters(view)
  bindAppFilters(view)
  bindAppForm()
  bindAppRepos()
  bindAppFromGit()
  updateApps()
}

function bindAppForm() {
  const form = $('#appForm')
  if (!form) return
  const cancel = $('#appCancel')
  cancel?.addEventListener('click', () => resetAppForm(true))
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#appErr', null)
    showFormOk('#appOk', null)
    const data = new FormData(form)
    const foldersRaw = String(data.get('folders') || '').trim()
    let folders = []
    if (foldersRaw) {
      try {
        folders = JSON.parse(foldersRaw)
      } catch (error) {
        showFormError('#appErr', new Error(`folders must be a JSON array: ${error.message}`))
        return
      }
    }
    const body = {
      name: String(data.get('name') || '').trim(),
      category: String(data.get('category') || '').trim() || 'Custom',
      description: String(data.get('description') || '').trim(),
      image: String(data.get('image') || ''),
      cpus: Number(data.get('cpus')),
      memory: Number(data.get('memory')),
      disk: Number(data.get('disk')),
      website: String(data.get('website') || '').trim(),
      documentation: String(data.get('documentation') || '').trim(),
      tags: String(data.get('tags') || '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean),
      logo_url: String(data.get('logo_url') || '').trim(),
      folders,
      script: String(data.get('script') || ''),
    }
    const portRaw = String(data.get('port') || '').trim()
    body.port = portRaw === '' ? null : Number(portRaw)
    const id = String(data.get('id') || '').trim().toLowerCase()
    const editing = state.editingAppId
    if (!editing && id) body.id = id
    try {
      const result = await adminJson(editing ? `/admin/apps/${encodeURIComponent(editing)}` : '/admin/apps', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      })
      resetAppForm()
      await refreshStatic()
      updateApps()
      showFormOk('#appOk', `${editing ? 'Updated' : 'Created'} app ${result.app.name} (${result.app.id}).`)
    } catch (error) {
      showFormError('#appErr', error)
    }
  })
}

function bindAppRepos() {
  const form = $('#appRepoForm')
  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault()
      showFormError('#appRepoErr', null)
      showFormOk('#appRepoOk', null)
      const data = new FormData(form)
      const spec = String(data.get('spec') || '').trim()
      const label = String(data.get('label') || '').trim()
      try {
        const result = await adminJson('/admin/app-repos', {
          method: 'POST',
          body: JSON.stringify({ spec, label }),
        })
        form.reset()
        await refreshStatic()
        updateApps()
        const totals = result.sync?.totals
        showFormOk(
          '#appRepoOk',
          totals
            ? `Added repository. Sync: ${totals.created} created, ${totals.updated} updated, ${totals.adopted} adopted, ${totals.skipped} skipped, ${totals.errors} error(s).`
            : 'Added repository.'
        )
      } catch (error) {
        showFormError('#appRepoErr', error)
      }
    })
  }
  for (const button of $$('[data-app-sync]')) {
    button.addEventListener('click', () => syncAppRepos(button))
  }
}

async function syncAppRepos(button) {
  const target = button?.id === 'appCatalogSync' ? { err: '#appCatalogErr', ok: '#appCatalogOk' } : { err: '#appRepoErr', ok: '#appRepoOk' }
  showFormError(target.err, null)
  showFormOk(target.ok, null)
  const label = button?.textContent || ''
  if (button) {
    button.disabled = true
    button.textContent = 'syncing…'
  }
  try {
    const result = await adminJson('/admin/app-repos/sync', {
      method: 'POST',
      body: JSON.stringify({ force: false }),
    })
    await refreshStatic()
    updateApps()
    const totals = result.sync?.totals
    showFormOk(
      target.ok,
      totals
        ? `Synced: ${totals.created} created, ${totals.updated} updated, ${totals.adopted} adopted, ${totals.unchanged} unchanged, ${totals.skipped} skipped, ${totals.errors} error(s).`
        : 'Repositories synced.'
    )
  } catch (error) {
    showFormError(target.err, error)
  } finally {
    if (button) {
      button.disabled = state.appReposUnavailable
      button.textContent = label || 'sync latest apps'
    }
  }
}

function bindAppFilters(root) {
  for (const element of $$('[data-app-filter]', root)) {
    const key = element.dataset.appFilter
    const apply = () => {
      state.appFilters[key] = element.value
      updateApps()
    }
    if (element.tagName === 'INPUT') element.addEventListener('input', debounce(apply, 200))
    else element.addEventListener('change', apply)
  }
  const clear = $('[data-app-filter-clear]', root)
  clear?.addEventListener('click', () => {
    state.appFilters = { q: '', tag: '' }
    const query = $('#app-filter-q', root)
    const tag = $('#app-filter-tag', root)
    if (query) query.value = ''
    if (tag) tag.value = ''
    updateApps()
  })
}

function bindAppFromGit() {
  const form = $('#appGitForm')
  if (!form) return
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#appGitErr', null)
    showFormOk('#appGitOk', null)
    const data = new FormData(form)
    const source = String(data.get('source') || '').trim()
    const app = String(data.get('app') || '').trim()
    try {
      const result = await adminJson('/admin/apps/from-repo', {
        method: 'POST',
        body: JSON.stringify({ source, ...(app ? { app } : {}) }),
      })
      form.reset()
      await refreshStatic()
      updateApps()
      showFormOk('#appGitOk', `Created app ${result.app.name} (${result.app.id}) from repository.`)
    } catch (error) {
      showFormError('#appGitErr', error)
    }
  })
}

async function removeAppRepo(id) {
  const repo = (state.appRepos || []).find((item) => String(item.id) === String(id))
  const ok = await confirmAction({
    title: 'Remove app repository',
    message: `Remove ${repo?.label || repo?.spec || id} from the sync sources? Existing catalog apps stay available.`,
    confirmLabel: 'Remove repository',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/app-repos/${encodeURIComponent(id)}`, { method: 'DELETE' })
    await refreshStatic()
    updateApps()
    showFormOk('#appRepoOk', 'Repository removed.')
  } catch (error) {
    showFormError('#appRepoErr', error)
  }
}

function resetAppForm(focus = false) {
  const form = $('#appForm')
  if (!form) return
  state.editingAppId = null
  form.reset()
  const idField = form.querySelector('[name="id"]')
  if (idField) idField.readOnly = false
  $('#appFormTitle').textContent = 'Add app'
  $('#appSubmit').textContent = 'Create app'
  $('#appCancel').style.display = 'none'
  showFormError('#appErr', null)
  showFormOk('#appOk', null)
  if (focus) $('#appFormPanel').scrollIntoView({ behavior: 'smooth', block: 'center' })
}

async function editApp(id) {
  try {
    const data = await adminJson(`/admin/apps/${encodeURIComponent(id)}`)
    const app = data.app
    const form = $('#appForm')
    if (!form) return
    state.editingAppId = app.id
    const setValue = (name, value) => {
      const field = form.querySelector(`[name="${name}"]`)
      if (field) field.value = value
    }
    setValue('name', app.name)
    const idField = form.querySelector('[name="id"]')
    if (idField) {
      idField.value = app.id
      idField.readOnly = true
    }
    setValue('category', app.category || 'Custom')
    setValue('port', app.port === null || app.port === undefined ? '' : app.port)
    setValue('cpus', app.defaults?.cpus ?? 2)
    setValue('memory', app.defaults?.memory ?? 4)
    setValue('disk', app.defaults?.disk ?? 40)
    setValue('image', app.image?.name || app.image_name || 'ubuntu-24.04')
    setValue('website', app.website || '')
    setValue('documentation', app.documentation || '')
    setValue('tags', Array.isArray(app.tags) ? app.tags.join(', ') : '')
    setValue('logo_url', app.logo_url || '')
    setValue('description', app.description || '')
    setValue('folders', JSON.stringify(Array.isArray(app.folders) ? app.folders : [], null, 2))
    setValue('script', app.script || '')
    $('#appFormTitle').textContent = `Edit app ${app.name}`
    $('#appSubmit').textContent = 'Save app'
    $('#appCancel').style.display = 'inline-flex'
    showFormError('#appErr', null)
    showFormOk('#appOk', null)
    $('#appFormPanel').scrollIntoView({ behavior: 'smooth', block: 'center' })
  } catch (error) {
    toastError(error)
  }
}

async function removeApp(id) {
  const app = (state.apps || []).find((item) => String(item.id) === String(id))
  const ok = await confirmAction({
    title: 'Delete app',
    message: `Delete ${app?.name || id}? Servers already launched from it keep their installer script, but the app disappears from /v1/apps and the create form.`,
    confirmLabel: 'Delete app',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/apps/${encodeURIComponent(id)}`, { method: 'DELETE' })
    if (String(state.editingAppId) === String(id)) resetAppForm()
    await refreshStatic()
    updateApps()
  } catch (error) {
    toastError(error)
  }
}

async function viewAppDeployment(id) {
  try {
    const data = await adminJson(`/admin/app-deployments/${encodeURIComponent(id)}`)
    const deployment = data.deployment
    const server = data.server
    openModal(
      `App deployment #${deployment.id}`,
      `<div class="kv">
        <span class="k">App</span><span class="v">${esc(deployment.app_name)} (${esc(deployment.app_id)})</span>
        <span class="k">Server</span><span class="v">${server ? (server.deleted ? `${esc(server.name)} (deleted)` : `<a href="/dashboard/servers/${esc(server.id)}" data-link>${esc(server.name)}</a>`) : 'deleted'}</span>
        <span class="k">Status</span><span class="v">${statusBadge(deployment.status)}</span>
        <span class="k">Created</span><span class="v">${esc(formatCreated(deployment.created))}</span>
        <span class="k">Finished</span><span class="v">${esc(deployment.finished ? formatCreated(deployment.finished) : '—')}</span>
      </div>
      <h4>Usage</h4>${deployment.usage ? `<pre class="app-output mono">${esc(deployment.usage)}</pre>` : '<p class="small">No usage output.</p>'}
      <h4>Installer log</h4>${deployment.output ? `<pre class="app-output mono">${esc(deployment.output)}</pre>` : '<p class="small">No installer output.</p>'}`
    )
  } catch (error) {
    toast(error.message || 'Could not load the app deployment.', 'error')
  }
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

function renderServerTypes() {
  state.editingTemplateId = null
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Server types</p>
        <h2>Server types</h2>
        <p class="lede">Every type the API can create, in one place: the configured catalog and the custom templates you define. Built-in types can be edited or deleted; clone one to create a template with its own image, location and cloud-init.</p>
      </div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <div id="typeNotice"></div>
    <section class="panel">
      <div class="panel-head">
        <div><h3>Available server types</h3><p>Source of truth: <code>/v1/server_types</code> · Types whose architecture differs from this node are listed but unavailable.</p></div>
        <span class="small" id="typeCount"></span>
      </div>
      <div class="filter-bar">
        <div class="filter-field grow"><label for="type-q">Search</label><input id="type-q" data-filter="q" value="${esc(state.filters.q)}" placeholder="name, CPU, description or id"></div>
        <div class="filter-actions"><button class="act" type="button" data-clear-filters>Clear</button></div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Type</th><th>vCPU</th><th>Memory</th><th>Disk</th><th>CPU</th><th>From / month</th><th>Status</th><th>Used by</th><th>Source</th><th></th></tr></thead>
          <tbody id="typeRows"></tbody>
        </table>
      </div>
      <div class="empty" id="typeEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <h2 id="templateFormTitle">Create custom template</h2>
      <form id="templateForm">
        <div><label>Name</label><input name="name" placeholder="web-small" maxlength="64" required></div>
        <div class="wide"><label>Description</label><input name="description" placeholder="2 vCPU web node, Ubuntu 24.04" maxlength="500"></div>
        <div><label>vCPU</label><input name="cpus" type="number" min="1" max="128" step="1" value="2" required></div>
        <div><label>Memory (GB)</label><input name="memory" type="number" min="1" max="1024" step="1" value="4" required></div>
        <div><label>Disk (GB)</label><input name="disk" type="number" min="10" max="10240" step="1" value="80" required></div>
        <div><label>OS image</label><select name="image">${state.images
          .map((image) => `<option value="${esc(image.name)}">${esc(image.name)} — ${esc(image.description)}</option>`)
          .join('')}</select></div>
        <div><label>Location</label><select name="location">${state.locations
          .map((location) => `<option value="${esc(location.name)}">${esc(location.name)} — ${esc(location.description || location.city || '')}</option>`)
          .join('')}</select></div>
        <div class="wide"><label>Cloud-init user-data (optional)</label><textarea name="user_data" placeholder="#cloud-config&#10;packages: [nginx]"></textarea></div>
        <div class="wide row-actions">
          <button class="primary" type="submit" id="templateSubmit">Create template</button>
          <button class="act" type="button" id="templateCancel" style="display:none">cancel edit</button>
          <span class="small">saved templates become server types</span>
        </div>
      </form>
      <div class="err" id="templateErr" style="display:none"></div>
      <div class="ok" id="templateOk" style="display:none"></div>
      <p class="hint">Templates are admin-only presets. A service can create one with <code>server_type</code> set to the template name or its <code>1000 + id</code> type id; the template supplies image, location and user-data unless the request overrides them.</p>
    </section>`
  bindFilters(view)
  bindTemplateForm()
  updateServerTypes()
}

function serverTypeRow(type) {
  const custom = state.templates.find((template) => Number(template.type_id) === Number(type.id))
  const usage = custom
    ? custom.usage
    : state.servers.filter((server) => Number(server.server_type?.id) === Number(type.id)).length
  const price = type.prices?.[0]?.price_monthly?.gross
  const cpu = [type.cpu_vendor, type.architecture].filter(Boolean).join(' · ') || type.cpu_type || 'shared'
  const actions = custom
    ? `<button class="act" type="button" data-template-edit="${esc(custom.id)}">edit</button>
       <button class="act danger" type="button" data-template-delete="${esc(custom.id)}" data-usage="${esc(custom.usage)}">delete</button>`
    : `<button class="act" type="button" data-type-edit="${esc(type.id)}">edit</button>
       <button class="act danger" type="button" data-type-delete="${esc(type.id)}" data-usage="${esc(usage)}">delete</button>
       <button class="act" type="button" data-type-clone="${esc(type.id)}">clone</button>`
  return `<tr>
    <td><strong>${esc(type.name)}</strong><div class="small mono">#${esc(type.id)}${type.description ? ` · ${esc(type.description)}` : ''}</div></td>
    <td class="mono">${esc(type.cores)}</td>
    <td class="mono">${esc(type.memory)} GB</td>
    <td class="mono">${esc(type.disk)} GB</td>
    <td>${esc(cpu)}</td>
    <td class="mono">${price ? `€ ${Number(price).toFixed(2)}` : '—'}</td>
    <td>${type.available === false ? '<span class="status error"><span class="dot"></span>unavailable on this node</span>' : '<span class="status running"><span class="dot"></span>available</span>'}</td>
    <td class="mono">${esc(usage)}</td>
    <td>${type.template ? 'template' : 'built-in'}</td>
    <td><div class="row-actions">${actions}</div></td>
  </tr>`
}

function updateServerTypes() {
  const query = state.filters.q.toLowerCase()
  const list = state.types.filter((type) => {
    if (!query) return true
    const custom = state.templates.find((template) => Number(template.type_id) === Number(type.id))
    const haystack = `${type.id} ${type.name} ${type.description || ''} ${type.cpu_vendor || ''} ${type.architecture || ''} ${custom?.description || ''}`
    return haystack.toLowerCase().includes(query)
  })
  const body = $('#typeRows')
  if (!body) return
  body.innerHTML = list.map(serverTypeRow).join('')
  const empty = $('#typeEmpty')
  if (empty) {
    empty.style.display = list.length ? 'none' : 'block'
    empty.textContent = state.types.length ? 'No server types match this filter.' : 'No server types loaded.'
  }
  const count = $('#typeCount')
  if (count) count.textContent = `${list.length} of ${state.types.length}`
}

function cloneType(id) {
  const type = state.types.find((item) => String(item.id) === String(id))
  const form = $('#templateForm')
  if (!type || !form) return
  state.editingTemplateId = null
  const setValue = (name, value) => {
    const field = form.querySelector(`[name="${name}"]`)
    if (field) field.value = value
  }
  setValue('name', `${type.name.toLowerCase()}-template`)
  setValue('description', type.description || `${type.name} template`)
  setValue('cpus', type.cores)
  setValue('memory', type.memory)
  setValue('disk', type.disk)
  setValue('image', type.image_name || state.images[0]?.name || '')
  setValue('location', type.location_name || state.locations[0]?.name || '')
  setValue('user_data', '')
  $('#templateFormTitle').textContent = `Create template from ${type.name}`
  $('#templateSubmit').textContent = 'Create custom template'
  $('#templateCancel').style.display = 'inline-flex'
  showFormError('#templateErr', null)
  showFormOk('#templateOk', null)
  $('#templateFormTitle').scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function editServerType(id) {
  const type = state.types.find((entry) => String(entry.id) === String(id))
  if (!type) return
  const price = Number(type.prices?.[0]?.price_monthly?.gross || 0)
  openModal(`Edit ${type.name}`, `<form id="typeEditForm">
    <div><label>Name</label><input name="name" value="${esc(type.name)}" maxlength="64" required></div>
    <div><label>Description</label><input name="description" value="${esc(type.description || '')}" maxlength="200"></div>
    <div><label>vCPU</label><input name="cores" type="number" min="1" max="128" value="${esc(type.cores)}" required></div>
    <div><label>Memory (GB)</label><input name="memory" type="number" min="1" max="1024" value="${esc(type.memory)}" required></div>
    <div><label>Disk (GB)</label><input name="disk" type="number" min="10" max="10240" value="${esc(type.disk)}" required></div>
    <div><label>Storage</label><select name="storage_type">
      <option value="local" ${type.storage_type === 'local' ? 'selected' : ''}>local</option>
      <option value="network" ${type.storage_type === 'network' ? 'selected' : ''}>network</option>
    </select></div>
    <div><label>CPU</label><select name="cpu_type">
      <option value="shared" ${type.cpu_type === 'shared' ? 'selected' : ''}>shared</option>
      <option value="dedicated" ${type.cpu_type === 'dedicated' ? 'selected' : ''}>dedicated</option>
    </select></div>
    <div><label>Architecture</label><select name="architecture">
      <option value="x86" ${type.architecture === 'x86' ? 'selected' : ''}>x86</option>
      <option value="arm" ${type.architecture === 'arm' ? 'selected' : ''}>arm</option>
    </select></div>
    <div><label>Monthly gross (€)</label><input name="price_monthly_gross" type="number" min="0" step="0.01" value="${price.toFixed(2)}"></div>
    <div><label>&nbsp;</label><label style="display:flex;align-items:center;gap:.4rem;font-size:13px;color:var(--muted)"><input type="checkbox" name="deprecated" ${type.deprecated ? 'checked' : ''} style="width:auto"> deprecated</label></div>
    <div class="wide err" id="typeEditErr" style="display:none"></div>
    <div class="wide row-actions"><button class="primary" type="submit">Save type</button><button class="act" type="button" id="typeEditCancel">Cancel</button></div>
  </form>`)
  $('#typeEditCancel')?.addEventListener('click', closeModal)
  $('#typeEditForm')?.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#typeEditErr', null)
    const data = new FormData(event.target)
    try {
      await adminJson(`/admin/server-types/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          name: String(data.get('name') || '').trim(),
          description: String(data.get('description') || '').trim(),
          cores: Number(data.get('cores')),
          memory: Number(data.get('memory')),
          disk: Number(data.get('disk')),
          storage_type: String(data.get('storage_type')),
          cpu_type: String(data.get('cpu_type')),
          architecture: String(data.get('architecture')),
          price_monthly_gross: Number(data.get('price_monthly_gross')),
          deprecated: data.get('deprecated') === 'on',
        }),
      })
      closeModal()
      await refreshStatic()
      updateServerTypes()
    } catch (error) {
      showFormError('#typeEditErr', error)
    }
  })
}

async function deleteServerType(id, usage) {
  const used = Number(usage || 0)
  const message = used
    ? `This type is used by ${used} server(s). They keep running; the type is hidden from new launches. Delete it?`
    : 'Delete this server type from the catalog?'
  const ok = await confirmAction({
    title: 'Delete server type',
    message,
    confirmLabel: 'Delete type',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/server-types/${id}`, { method: 'DELETE' })
    await refreshStatic()
    updateServerTypes()
  } catch (error) {
    toastError(error)
  }
}

function bindTemplateForm() {
  const form = $('#templateForm')
  if (!form) return
  const cancel = $('#templateCancel')
  cancel?.addEventListener('click', () => resetTemplateForm(true))
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#templateErr', null)
    showFormOk('#templateOk', null)
    const data = new FormData(form)
    const body = {
      name: String(data.get('name') || '').trim(),
      description: String(data.get('description') || '').trim(),
      cpus: Number(data.get('cpus')),
      memory: Number(data.get('memory')),
      disk: Number(data.get('disk')),
      image: String(data.get('image') || ''),
      location: String(data.get('location') || state.locations[0]?.name || ''),
      user_data: String(data.get('user_data') || ''),
    }
    const editing = state.editingTemplateId
    if (editing) {
      const existing = state.templates.find((template) => String(template.id) === String(editing))
      if (existing?.labels) body.labels = existing.labels
    }
    try {
      const result = await adminJson(editing ? `/admin/templates/${editing}` : '/admin/templates', {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      })
      resetTemplateForm()
      showFormOk('#templateOk', `${editing ? 'Updated' : 'Created'} template ${result.template.name} · server type #${result.server_type.id}.`)
      await refreshStatic()
      updateServerTypes()
    } catch (error) {
      showFormError('#templateErr', error)
    }
  })
}

function resetTemplateForm(focus = false) {
  const form = $('#templateForm')
  if (!form) return
  state.editingTemplateId = null
  form.reset()
  $('#templateFormTitle').textContent = 'Create custom template'
  $('#templateSubmit').textContent = 'Create custom template'
  $('#templateCancel').style.display = 'none'
  showFormError('#templateErr', null)
  showFormOk('#templateOk', null)
  if (focus) $('#templateFormTitle').scrollIntoView({ behavior: 'smooth', block: 'center' })
}

function editTemplate(id) {
  const template = state.templates.find((item) => String(item.id) === String(id))
  const form = $('#templateForm')
  if (!template || !form) return
  state.editingTemplateId = template.id
  const setValue = (name, value) => {
    const field = form.querySelector(`[name="${name}"]`)
    if (field) field.value = value
  }
  setValue('name', template.name)
  setValue('description', template.description || '')
  setValue('cpus', template.cpus)
  setValue('memory', template.memory)
  setValue('disk', template.disk)
  setValue('image', template.image_name)
  setValue('location', template.location_name || state.locations[0]?.name || '')
  setValue('user_data', template.user_data || '')
  $('#templateFormTitle').textContent = `Edit template ${template.name}`
  $('#templateSubmit').textContent = 'Save template'
  $('#templateCancel').style.display = 'inline-flex'
  showFormError('#templateErr', null)
  showFormOk('#templateOk', null)
  $('#templateFormTitle').scrollIntoView({ behavior: 'smooth', block: 'center' })
}

async function removeTemplate(id, usage) {
  const warning = Number(usage)
    ? `${usage} existing server(s) keep their specs, but new servers can no longer use this template.`
    : 'This template will disappear from the API and the create form.'
  const ok = await confirmAction({
    title: 'Delete template',
    message: `Delete this template? ${warning}`,
    confirmLabel: 'Delete template',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/templates/${id}`, { method: 'DELETE' })
    await refreshStatic()
    updateServerTypes()
  } catch (error) {
    toastError(error)
  }
}

// ---------------------------------------------------------------------------
// Volumes
// ---------------------------------------------------------------------------

function renderVolumes() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div><p class="kicker">Volumes</p><h2>Block disks</h2><p class="lede">qcow2 volumes survive server deletion. Filter by attachment to find orphans.</p></div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <section class="panel">
      <div class="panel-head"><div><h3>Volumes</h3></div><span class="small" id="volumeCount"></span></div>
      <div class="filter-bar">
        <div class="filter-field grow"><label for="volume-q">Search</label><input id="volume-q" data-filter="q" value="${esc(state.filters.q)}" placeholder="name or server"></div>
        <div class="filter-field"><label for="volume-attachment">Attachment</label><select id="volume-attachment" data-filter="attachment">${selectOptions(
          [
            { value: 'attached', label: 'attached' },
            { value: 'unattached', label: 'unattached' },
          ],
          state.filters.attachment,
          'All'
        )}</select></div>
        <div class="filter-actions"><button class="act" type="button" data-clear-filters>Clear</button></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Name</th><th>Size</th><th>Server</th><th>Created</th><th>Actions</th></tr></thead>
        <tbody id="volumeRows"></tbody>
      </table></div>
      <div class="empty" id="volumeEmpty" style="display:none">No volumes yet.</div>
    </section>
    <section class="panel">
      <h2>Create volume</h2>
      <form id="volumeForm">
        <div><label>Name</label><input name="name" placeholder="data-1" required></div>
        <div><label>Size (GB)</label><input name="size" type="number" min="10" max="10240" value="20" required></div>
        <div><label>Attach to server</label><select name="server" id="volumeServer"><option value="">(unattached)</option>${state.servers
          .filter((server) => server.status !== 'deleting')
          .map((server) => `<option value="${server.id}">${esc(server.name)} (#${server.id})</option>`)
          .join('')}</select></div>
        <div class="wide row-actions"><button class="primary" type="submit">Create volume</button></div>
      </form>
      <div class="err" id="volumeErr" style="display:none"></div>
      <div class="ok" id="volumeOk" style="display:none"></div>
    </section>`
  bindFilters(view)
  bindVolumeForm()
  updateVolumes()
}

function updateVolumes() {
  const query = state.filters.q.toLowerCase()
  const attachment = state.filters.attachment
  const volumes = state.volumes.filter((volume) => {
    if (attachment === 'attached' && !volume.server) return false
    if (attachment === 'unattached' && volume.server) return false
    if (query && !`${volume.name} ${volume.server}`.toLowerCase().includes(query)) return false
    return true
  })
  const body = $('#volumeRows')
  if (!body) return
  body.innerHTML = volumes.map((volume) => `<tr>
    <td class="mono">${esc(volume.id)}</td>
    <td><strong>${esc(volume.name)}</strong></td>
    <td class="mono">${volume.size} GB</td>
    <td>${volume.server ? `#${esc(volume.server)}` : '<span class="small">unattached</span>'}</td>
    <td class="small">${esc(formatCreated(volume.created))}</td>
    <td><div class="row-actions">
      ${volume.server ? `<button class="act" type="button" data-volume="detach" data-id="${esc(volume.id)}">detach</button>` : `<button class="act" type="button" data-volume="attach" data-id="${esc(volume.id)}">attach</button>`}
      <button class="act danger" type="button" data-volume="delete" data-id="${esc(volume.id)}" ${volume.server ? 'disabled' : ''}>delete</button>
    </div></td>
  </tr>`).join('')
  const empty = $('#volumeEmpty')
  if (empty) {
    empty.style.display = volumes.length ? 'none' : 'block'
    empty.textContent = state.volumes.length ? 'No volumes match these filters.' : 'No volumes yet.'
  }
  const count = $('#volumeCount')
  if (count) count.textContent = `${volumes.length} of ${state.volumes.length}`
}

// ---------------------------------------------------------------------------
// Shares
// ---------------------------------------------------------------------------

function renderShares() {
  const view = $('#view')
  const serverOptions = state.servers
    .filter((server) => server.status !== 'deleting')
    .map((server) => `<option value="${server.id}">${esc(server.name)} (#${server.id})</option>`)
    .join('')
  const shareOptions = (state.shares || [])
    .map((share) => `<option value="${share.id}">${esc(share.name)} — ${esc(share.host_path)}</option>`)
    .join('')
  view.innerHTML = `<div class="view-head">
      <div><p class="kicker">Shares</p><h2>Host shares</h2><p class="lede">Define a host root once (for example <code>share</code> → <code>/home/share</code>), then mount it or a subfolder into any server at a guest path. Admin only.</p></div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button><button class="primary" type="button" id="shareNew">new share</button></div>
    </div>
    <section class="panel" id="shareFormPanel">
      <h2>Define host share</h2>
      <p class="hint" style="margin-top:0">The root must live under one of <code>/home/share</code>, <code>/tmp/cj-shares</code> or <code>/srv/cj-shares</code>. Leave “create” off if the folder already exists.</p>
      <form id="shareDefForm">
        <div><label>Name</label><input name="name" placeholder="share" required></div>
        <div><label>Host path</label><input name="host_path" placeholder="/home/share" required></div>
        <div><label>Description</label><input name="description" placeholder="shared project data"></div>
        <div><label>&nbsp;</label><label style="display:flex;align-items:center;gap:.4rem;font-size:13px;color:var(--muted)"><input type="checkbox" name="create" style="width:auto"> create folder if missing</label></div>
        <div class="wide row-actions"><button class="primary" type="submit">Add host share</button></div>
      </form>
      <div class="err" id="shareErr" style="display:none"></div>
      <div class="ok" id="shareOk" style="display:none"></div>
      <div class="table-wrap" style="margin-top:1rem"><table>
        <thead><tr><th>ID</th><th>Name</th><th>Host path</th><th>Mounts</th><th>Description</th><th></th></tr></thead>
        <tbody id="shareDefRows"></tbody>
      </table></div>
      <div class="empty" id="shareDefEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <h2>Mount share on a server</h2>
      <p class="hint" style="margin-top:0">Pick a share, optionally a subfolder, and the path inside the guest. Adding or removing a mount restarts that server. The guest service mounts it automatically at boot.</p>
      <form id="shareMountForm">
        <div><label>Server</label><select name="server">${serverOptions}</select></div>
        <div><label>Share</label><select name="share">${shareOptions}</select></div>
        <div><label>Subfolder</label><input name="subpath" placeholder="project-a"></div>
        <div><label>App folder (optional)</label><select name="app_folder" id="shareMountFolder"><option value="">(choose a guest path below)</option></select></div>
        <div><label>Guest path</label><input name="mount_point" placeholder="/project-a" required></div>
        <div><label>Mode</label><select name="readonly"><option value="false">read-write</option><option value="true">read-only</option></select></div>
        <div><label>Mount tag</label><input name="tag" placeholder="auto"></div>
        <div class="wide row-actions"><button class="primary" type="submit">Mount share</button><label style="display:flex;align-items:center;gap:.4rem;font-size:13px;color:var(--muted)"><input type="checkbox" name="create" style="width:auto"> create subfolder</label></div>
      </form>
      <div class="err" id="mountErr" style="display:none"></div>
      <div class="ok" id="mountOk" style="display:none"></div>
      <div class="table-wrap" style="margin-top:1rem"><table>
        <thead><tr><th>ID</th><th>Server</th><th>Share</th><th>Subfolder</th><th>Guest path</th><th>Mode</th><th>Tag</th><th>Host path</th><th></th></tr></thead>
        <tbody id="mountRows"></tbody>
      </table></div>
      <div class="empty" id="mountEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <h2>Mount block volume on an app folder</h2>
      <p class="hint" style="margin-top:0">Attach a volume to a server first, then map it to one of the folders the app declares (<code>app.json</code> <code>folders</code>). The volume is formatted as ext4 on first use and mounted in the guest. Adding or removing a mapping restarts that server.</p>
      <form id="volumeMountForm">
        <div><label>Server</label><select name="server" id="volumeMountServer">${serverOptions}</select></div>
        <div><label>Volume</label><select name="volume" id="volumeMountVolume">${(state.volumes || []).map((volume) => `<option value="${esc(volume.id)}">${esc(volume.name)} · ${esc(volume.size)} GB${volume.server ? ` · server #${esc(volume.server)}` : ' · unattached'}</option>`).join('') || '<option value="">(no volumes)</option>'}</select></div>
        <div><label>App folder</label><select name="app_folder" id="volumeMountFolder"><option value="">(choose below)</option></select></div>
        <div><label>Guest path (optional)</label><input name="mount_point" placeholder="app folder path"></div>
        <div><label>Mode</label><select name="readonly"><option value="false">read-write</option><option value="true">read-only</option></select></div>
        <div class="wide row-actions"><button class="primary" type="submit">Map volume</button></div>
      </form>
      <div class="err" id="volumeMountErr" style="display:none"></div>
      <div class="ok" id="volumeMountOk" style="display:none"></div>
      <div class="table-wrap" style="margin-top:1rem"><table>
        <thead><tr><th>ID</th><th>Server</th><th>Volume</th><th>App folder</th><th>Guest path</th><th>Mode</th><th></th></tr></thead>
        <tbody id="volumeMountRows"></tbody>
      </table></div>
      <div class="empty" id="volumeMountEmpty" style="display:none"></div>
    </section>`
  bindShareForms()
  updateShares()
}

function updateShares() {
  const defs = state.shares || []
  const mounts = state.mounts || []
  const defBody = $('#shareDefRows')
  if (defBody) {
    defBody.innerHTML = defs.map((share) => `<tr>
      <td class="mono">${esc(share.id)}</td>
      <td><strong>${esc(share.name)}</strong></td>
      <td class="mono">${esc(share.host_path)}</td>
      <td>${esc(share.mounts)}</td>
      <td class="small">${esc(share.description || '')}</td>
      <td><button class="act danger" type="button" data-share-def="${esc(share.id)}" ${share.mounts > 0 ? 'disabled' : ''}>remove</button></td>
    </tr>`).join('')
    const empty = $('#shareDefEmpty')
    if (empty) {
      empty.style.display = defs.length ? 'none' : 'block'
      empty.textContent = 'No host shares defined yet.'
    }
  }
  const mountBody = $('#mountRows')
  if (mountBody) {
    mountBody.innerHTML = mounts.map((mount) => `<tr>
      <td class="mono">${esc(mount.id)}</td>
      <td>${esc(mount.server_name)} <span class="small">#${esc(mount.server)}</span></td>
      <td>${esc(mount.share_name)}</td>
      <td class="mono">${esc(mount.subpath || '—')}</td>
      <td class="mono">${esc(mount.mount_point)}</td>
      <td>${mount.readonly ? 'ro' : 'rw'}</td>
      <td class="mono">${esc(mount.mount_tag)}</td>
      <td class="mono small">${esc(mount.host_path)}</td>
      <td><button class="act danger" type="button" data-mount="${esc(mount.id)}">remove</button></td>
    </tr>`).join('')
    const empty = $('#mountEmpty')
    if (empty) {
      empty.style.display = mounts.length ? 'none' : 'block'
      empty.textContent = defs.length ? 'No mounts yet.' : 'Create a host share first, then mount it.'
    }
  }
  const volumeBody = $('#volumeMountRows')
  if (volumeBody) {
    const volumeMounts = state.volumeMounts || []
    volumeBody.innerHTML = volumeMounts.map((mount) => `<tr>
      <td class="mono">${esc(mount.id)}</td>
      <td>${esc(mount.server_name)} <span class="small">#${esc(mount.server)}</span></td>
      <td>${esc(mount.volume_name || `#${mount.volume}`)}</td>
      <td class="mono">${esc(mount.app_folder || '—')}</td>
      <td class="mono">${esc(mount.mount_point)}</td>
      <td>${mount.readonly ? 'ro' : 'rw'}</td>
      <td><button class="act danger" type="button" data-volume-mount="${esc(mount.id)}">remove</button></td>
    </tr>`).join('')
    const empty = $('#volumeMountEmpty')
    if (empty) {
      empty.style.display = volumeMounts.length ? 'none' : 'block'
      empty.textContent = 'No volumes mapped to app folders.'
    }
  }
  syncMountFolderOptions()
}

function appFoldersOfServer(serverId) {
  const server = (state.servers || []).find((item) => String(item.id) === String(serverId))
  const folders = server?.app?.folders
  return Array.isArray(folders) ? folders : []
}

function syncMountFolderOptions() {
  const shareForm = $('#shareMountForm')
  if (shareForm) {
    const serverId = shareForm.querySelector('[name="server"]')?.value || ''
    const folderSelect = shareForm.querySelector('[name="app_folder"]')
    if (folderSelect) {
      const current = folderSelect.value
      const folders = appFoldersOfServer(serverId)
      folderSelect.innerHTML = `<option value="">(choose a guest path below)</option>${folders
        .map((folder) => `<option value="${esc(folder.id)}">${esc(folder.id)} — ${esc(folder.path)}${folder.description ? ` · ${esc(folder.description)}` : ''}</option>`)
        .join('')}`
      if (folders.some((folder) => folder.id === current)) folderSelect.value = current
      else folderSelect.value = ''
    }
  }
  const volumeServer = $('#volumeMountServer')
  const volumeFolder = $('#volumeMountFolder')
  if (volumeServer && volumeFolder) {
    const current = volumeFolder.value
    const folders = appFoldersOfServer(volumeServer.value)
    volumeFolder.innerHTML = `<option value="">(choose a guest path)</option>${folders
      .map((folder) => `<option value="${esc(folder.id)}">${esc(folder.id)} — ${esc(folder.path)}${folder.description ? ` · ${esc(folder.description)}` : ''}</option>`)
      .join('')}`
    if (folders.some((folder) => folder.id === current)) volumeFolder.value = current
    else volumeFolder.value = ''
  }
}

// ---------------------------------------------------------------------------
// Edge routes
// ---------------------------------------------------------------------------

function renderRoutes() {
  const view = $('#view')
  const serverOptions = state.servers
    .filter((server) => server.status !== 'deleting')
    .map((server) => `<option value="${server.id}">${esc(server.name)} (#${server.id})</option>`)
    .join('')
  view.innerHTML = `<div class="view-head">
      <div><p class="kicker">Edge</p><h2>Routes</h2><p class="lede">Extra hostnames and path prefixes for the single public IP. The automatic <code>Host(&lt;server&gt;)</code> route is always present; these routes let you point another domain or a subpath at a server.</p></div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button><a class="act" href="/admin/traefik/config" target="_blank" rel="noreferrer" style="text-decoration:none">view config</a><button class="primary" type="button" id="routeNew">new route</button></div>
    </div>
    <section class="panel" id="routeFormPanel">
      <h2 id="routeFormTitle">Add edge route</h2>
      <p class="hint" style="margin-top:0">The edge terminates TLS for the hostname; the DNS record must point at the edge IP. A target port other than 80 needs a QEMU host-forward, so that change restarts the server.</p>
      <form id="routeForm">
        <input type="hidden" name="id" value="">
        <div><label>Server</label><select name="server">${serverOptions}</select></div>
        <div><label>Hostname</label><input name="hostname" placeholder="app.example.com" required></div>
        <div><label>Path prefix</label><input name="path_prefix" value="/" placeholder="/"></div>
        <div><label>Target port (guest)</label><input name="target_port" type="number" min="1" max="65535" value="80" required></div>
        <div><label>Priority</label><input name="priority" type="number" min="1" max="10000" value="1000" required></div>
        <div><label>&nbsp;</label><label style="display:flex;align-items:center;gap:.4rem;font-size:13px;color:var(--muted)"><input type="checkbox" name="enabled" checked style="width:auto"> enabled</label></div>
        <div class="wide row-actions"><button class="primary" type="submit" id="routeSubmit">Add route</button><button class="act" type="button" id="routeCancel" style="display:none">cancel edit</button></div>
      </form>
      <div class="err" id="routeErr" style="display:none"></div>
      <div class="ok" id="routeOk" style="display:none"></div>
    </section>
    <section class="panel">
      <div class="panel-head"><div><h3>Automatic routes</h3><p>Generated from the server hostname. Always on.</p></div></div>
      <ul class="watch-list" id="autoRoutes"></ul>
    </section>
    <section class="panel">
      <div class="panel-head"><div><h3>Custom routes</h3></div><span class="small" id="routeCount"></span></div>
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Host / path</th><th>Server</th><th>Target</th><th>Edge port</th><th>Priority</th><th>Status</th><th></th></tr></thead>
        <tbody id="routeRows"></tbody>
      </table></div>
      <div class="empty" id="routeEmpty" style="display:none">No custom routes yet.</div>
    </section>`
  bindRouteForm()
  updateRoutes()
}

function updateRoutes() {
  const auto = $('#autoRoutes')
  if (auto) {
    auto.innerHTML = (state.automaticRoutes || [])
      .map((route) => `<li><span class="name mono">${esc(route.hostname)}</span><span class="small">→ ${esc(route.server_name)} · guest :${esc(route.target_port)}</span></li>`)
      .join('') || '<li class="small">No servers.</li>'
  }
  const body = $('#routeRows')
  if (!body) return
  const routes = state.routes || []
  body.innerHTML = routes.map((route) => `<tr>
    <td class="mono">${esc(route.id)}</td>
    <td><strong class="mono">${esc(route.hostname)}</strong><div class="small mono">${esc(route.path_prefix)}</div></td>
    <td>${esc(route.server_name)} <span class="small">#${esc(route.server)}</span></td>
    <td class="mono">guest :${esc(route.target_port)}</td>
    <td class="mono">${esc(route.host_port)}</td>
    <td class="mono">${esc(route.priority)}</td>
    <td>${route.enabled ? '<span class="status running"><span class="dot"></span>enabled</span>' : '<span class="status off"><span class="dot"></span>disabled</span>'}</td>
    <td><div class="row-actions"><button class="act" type="button" data-route-edit="${esc(route.id)}">edit</button><button class="act danger" type="button" data-route-delete="${esc(route.id)}" data-target="${esc(route.target_port)}">delete</button></div></td>
  </tr>`).join('')
  const empty = $('#routeEmpty')
  if (empty) {
    empty.style.display = routes.length ? 'none' : 'block'
    empty.textContent = 'No custom routes yet.'
  }
  const count = $('#routeCount')
  if (count) count.textContent = `${routes.length} route${routes.length === 1 ? '' : 's'}`
}

function resetRouteForm() {
  const form = $('#routeForm')
  if (!form) return
  form.reset()
  form.elements.id.value = ''
  form.elements.path_prefix.value = '/'
  form.elements.target_port.value = '80'
  form.elements.priority.value = '1000'
  $('#routeFormTitle').textContent = 'Add edge route'
  $('#routeSubmit').textContent = 'Add route'
  $('#routeCancel').style.display = 'none'
  showFormError('#routeErr', null)
  showFormOk('#routeOk', null)
}

function editRoute(id) {
  const route = (state.routes || []).find((entry) => String(entry.id) === String(id))
  const form = $('#routeForm')
  if (!route || !form) return
  form.elements.id.value = route.id
  form.elements.server.value = route.server
  form.elements.hostname.value = route.hostname
  form.elements.path_prefix.value = route.path_prefix
  form.elements.target_port.value = route.target_port
  form.elements.priority.value = route.priority
  form.elements.enabled.checked = Boolean(route.enabled)
  $('#routeFormTitle').textContent = `Edit route #${route.id}`
  $('#routeSubmit').textContent = 'Save route'
  $('#routeCancel').style.display = 'inline-flex'
  document.querySelector('#routeFormPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  form.elements.hostname.focus()
}

async function deleteRoute(id, targetPort) {
  const restart = Number(targetPort) !== 80
  const ok = await confirmAction({
    title: 'Delete edge route',
    message: `Delete this route?${restart ? ' The server will restart to remove its QEMU port forward.' : ''}`,
    confirmLabel: 'Delete route',
  })
  if (!ok) return
  try {
    const result = await adminJson(`/admin/routes/${id}`, { method: 'DELETE' })
    if (result?.action) toast(`Route deleted; server #${result.action.resources[0].id} is restarting.`, 'ok')
    await refreshStatic()
    updateRoutes()
  } catch (error) {
    toastError(error)
  }
}

function bindRouteForm() {
  const form = $('#routeForm')
  if (!form) return
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#routeErr', null)
    showFormOk('#routeOk', null)
    const data = new FormData(form)
    const id = String(data.get('id') || '')
    const body = {
      server: Number(data.get('server')),
      hostname: String(data.get('hostname') || '').trim(),
      path_prefix: String(data.get('path_prefix') || '/').trim(),
      target_port: Number(data.get('target_port')),
      priority: Number(data.get('priority')),
      enabled: data.get('enabled') === 'on',
    }
    try {
      const result = await adminJson(id ? `/admin/routes/${id}` : '/admin/routes', {
        method: id ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      })
      showFormOk('#routeOk', id ? `Route #${result.route.id} saved.` : `Route #${result.route.id} added.${result.restart_required ? ' The server is restarting for the new port forward.' : ''}`)
      resetRouteForm()
      await refreshStatic()
      updateRoutes()
    } catch (error) {
      showFormError('#routeErr', error)
    }
  })
  $('#routeNew')?.addEventListener('click', () => {
    resetRouteForm()
    document.querySelector('#routeFormPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    form.elements.hostname.focus()
  })
  $('#routeCancel')?.addEventListener('click', resetRouteForm)
}

// ---------------------------------------------------------------------------
// Analytics — edge web traffic, filterable by virtual server
// ---------------------------------------------------------------------------
//
// The numbers come from the cloud's own `traffic_events` table (lib/traffic.mjs),
// filled from the Traefik JSON access log. This is intentionally first-party:
// the edge router name says which server answered, something a Google Analytics
// property for the marketing site cannot tell us about every tenant workspace.

function trafficRangeGroup() {
  return `<div class="range-group" role="group" aria-label="Traffic range">${TRAFFIC_RANGES.map(
    (key) => `<button type="button" data-traffic-range="${key}" class="${state.filters.trafficRange === key ? 'active' : ''}">${key}</button>`
  ).join('')}</div>`
}

function analyticsCountryOptions(data) {
  const active = String(activeConditionValue('country') || '')
  const countries = (data?.countries || [])
    .filter((row) => /^[A-Z]{2}$/.test(row.code))
    .map((row) => ({ value: row.code, label: `${countryLabel(row.code)} (${row.code})` }))
  if (active && !countries.some((row) => row.value === active)) {
    countries.unshift({ value: active, label: `${countryLabel(active)} (${active})` })
  }
  return selectOptions(countries, active, 'All countries')
}

function syncAnalyticsCountryOptions(data) {
  const select = $('#analytics-country')
  if (!select) return
  select.innerHTML = analyticsCountryOptions(data)
  select.value = String(activeConditionValue('country') || '')
}

function savedQueryOptions() {
  const queries = state.analytics.savedQueries || []
  const selected = String(state.analytics.selectedSaved || '')
  return `<option value="">Select a saved query…</option>${queries
    .map((query) => `<option value="${esc(query.id)}" ${String(query.id) === selected ? 'selected' : ''}>${esc(query.name)}</option>`)
    .join('')}`
}

function renderSavedQueries() {
  const select = $('#saved-query-select')
  if (!select) return
  select.innerHTML = savedQueryOptions()
  select.value = String(state.analytics.selectedSaved || '')
}

function applyAnalyticsQuery() {
  const input = $('#analytics-query')
  state.filters.query = String(input?.value || '').trim()
  state.analytics.conditions = parseSimpleConditions(state.filters.query)
  state.analytics.selectedSaved = ''
  renderQueryUi()
  writeFilters()
  void loadAnalytics({ force: true })
}

function clearAnalyticsQuery() {
  state.filters.query = ''
  state.analytics.conditions = []
  state.analytics.selectedSaved = ''
  const input = $('#analytics-query')
  if (input) input.value = ''
  renderQueryUi()
  writeFilters()
  void loadAnalytics({ force: true })
}

async function saveCurrentQuery() {
  const name = String($('#saved-query-name')?.value || '').trim()
  const query = String($('#analytics-query')?.value || state.filters.query || '').trim()
  if (!name) {
    showFormError('#analyticsQueryErr', { message: 'Name the saved query first.' })
    return
  }
  if (!query) {
    showFormError('#analyticsQueryErr', { message: 'Write a filter query before saving it.' })
    return
  }
  try {
    const result = await adminJson('/admin/analytics/queries', {
      method: 'POST',
      body: JSON.stringify({
        name,
        query,
        context: { range: state.filters.trafficRange },
      }),
    })
    state.analytics.selectedSaved = result?.query?.id || ''
    const nameInput = $('#saved-query-name')
    if (nameInput) nameInput.value = ''
    toast('Saved query stored.', 'ok')
    await loadAnalytics({ force: true })
  } catch (error) {
    showFormError('#analyticsQueryErr', error)
  }
}

function applySavedQuery() {
  const id = String($('#saved-query-select')?.value || '')
  const saved = (state.analytics.savedQueries || []).find((query) => String(query.id) === id)
  if (!saved) return
  const context = saved.context || {}
  state.analytics.selectedSaved = id
  state.filters.query = saved.query
  state.analytics.conditions = parseSimpleConditions(saved.query)
  state.filters.trafficRange = TRAFFIC_RANGES.includes(context.range) ? context.range : '24h'
  writeFilters()
  renderAnalytics()
}

async function deleteSavedQuery() {
  const id = String($('#saved-query-select')?.value || '')
  const saved = (state.analytics.savedQueries || []).find((query) => String(query.id) === id)
  if (!saved) return
  const ok = await confirmAction({
    title: 'Delete saved query',
    message: `Delete “${saved.name}”? This only removes the saved filter; traffic history is untouched.`,
    confirmLabel: 'Delete query',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/analytics/queries/${id}`, { method: 'DELETE' })
    if (String(state.analytics.selectedSaved) === id) state.analytics.selectedSaved = ''
    toast('Saved query deleted.', 'ok')
    await loadAnalytics({ force: true })
  } catch (error) {
    toastError(error)
  }
}

function analyticsKey() {
  return `${state.filters.trafficRange}|${state.filters.server}|${state.filters.country}|${state.filters.ip}|${state.filters.query}`
}

function analyticsSourceLabel(ingest) {
  return ingest?.source === 'file' ? `file ${ingest.target}` : `docker logs ${ingest?.target || 'traefik'}`
}

const DOCS_SECTIONS = [
  {
    id: 'overview',
    title: 'Overview',
    body: `
      <h3>What this console is</h3>
      <p>This is the operator console for a single-host KVM cloud. It creates and manages virtual machines, exposes a Hetzner-compatible API under <code>/v1</code>, and puts every tenant hostname behind one Traefik edge with TLS.</p>
      <p>The console is protected by the admin password. The left navigation is the whole platform surface: Servers, Apps, Server types, Volumes, Shares, Routes, Analytics, Security, Actions, API keys, Traefik, and this Docs section.</p>
      <h3>First-party by design</h3>
      <p>Traffic analytics comes from the Traefik JSON access log. It does not load Google Analytics, a third-party tag, or a pixel into a tenant site. The traffic and security numbers belong to the edge and remain available even when a tenant site has no analytics credential.</p>
      <h3>Where data lives</h3>
      <p>Intent, credentials hashes, traffic rows, rules, and actions are stored in SQLite under <code>var/cloud.db</code>. Base images, overlays, volumes, the management key, and the project token live beside it in <code>var/</code>. Treat that directory as sensitive.</p>
      <h3>Refresh model</h3>
      <p>Pages read data when you open them and can be refreshed with the button in the view header. The automatic refresh setting in the header controls monitoring and freshness labels; it does not run a background job on the host.</p>
    `,
  },
  {
    id: 'servers',
    title: 'Servers',
    body: `
      <h3>Lifecycle</h3>
      <p>The Servers view lists every VM with its status, private address, hostname, and latest metrics. Create a server from the button in the view header. Start, stop, rebuild, resize, and delete are long-running <em>actions</em>; they continue in the background and appear on the Actions page.</p>
      <p>Each server receives one hostname on the shared edge IP. The API writes a Traefik router for it, and the hostname is the value used by the <code>Host()</code> rule. The Analytics page attributes requests through the generated router name, not by guessing from DNS.</p>
      <h3>Details and monitoring</h3>
      <p>Open a server to see its configuration, attached volumes, routes, logs, and live charts. Charts combine the host's netdata data with a per-VM process sampler; the exact fields depend on the host configuration. The page also exposes the server's API representation and the actions currently running against it.</p>
      <h3>SSH and break-glass access</h3>
      <p>The in-browser terminal uses a platform management key generated at <code>var/management_key</code>. New servers enroll that key. The root password returned by the API is shown once and is not persisted for new servers; older rows may still carry a legacy value. Resetting a root password enrolls the management key and returns a fresh password to the operator.</p>
      <p>The console does not expose tenant application credentials. Access an application from its own routes, or use the server console for host-level debugging.</p>
    `,
  },
  {
    id: 'apps',
    title: 'Apps',
    body: `
      <h3>Built-in applications</h3>
      <p>Apps are the small catalog of deployable workloads the platform knows how to install on a server. The Apps view lists the catalog and the deployments. Each deployment records the app, the target server, its status, and the installer output tail captured during the last deploy.</p>
      <p>Deployments can be inspected per server. If an install fails, read the recorded output before retrying; the platform keeps the last output so a stale container or a failed package step is visible without opening a shell.</p>
      <h3>Custom workloads</h3>
      <p>Anything outside the built-in catalog can be installed manually in a server and reached through Routes. The platform does not discover arbitrary processes on a VM; if a service needs a hostname, create an edge route and a Traefik service for it.</p>
    `,
  },
  {
    id: 'server-types',
    title: 'Server types & templates',
    body: `
      <h3>Server types</h3>
      <p>Server types define CPU, memory, disk, and pricing metadata for new VMs. They are visible through the API and drive the create form. Edit prices or capacity with care: existing servers keep the type they were created with; the catalog is used when the server is resized or rebuilt.</p>
      <h3>Templates</h3>
      <p>Templates hold reusable cloud-init and provisioning content for a server. The Templates screen (redirected from the old <code>/dashboard/templates</code> path) is the same server-type editor. Template versions are snapshots; a server records which version it used, so changing the template does not silently rewrite a running machine.</p>
      <h3>Images</h3>
      <p>Images are downloaded base images and server snapshots. The installer verifies the configured images against vendor checksum manifests. A snapshot belongs to one server and is retained when the server is rebuilt, so it can be used for recovery.</p>
    `,
  },
  {
    id: 'storage',
    title: 'Volumes & shares',
    body: `
      <h3>Volumes</h3>
      <p>Volumes are raw disks attached to a server. Create a volume, attach it to a running server, detach it, resize it, or delete it from the Volumes view. The API represents the attachment state, and the Actions page tracks long-running attach/detach work.</p>
      <p>Back up volume content from inside the guest using the guest's own tools. The host keeps the volume file, but it is not a snapshot of the filesystem.</p>
      <h3>Host shares</h3>
      <p>Shares are host directories exposed to guests. The Shares view creates and removes share definitions; attach them to individual servers from the server's edit flow. Share credentials and mount details are generated by the install flow and shown to the operator when relevant.</p>
    `,
  },
  {
    id: 'routes',
    title: 'Routes & Traefik',
    body: `
      <h3>Routes</h3>
      <p>A route maps a hostname and path to a server port. Server hostnames are generated automatically; custom hostnames are added on the Routes page. Routes keep the TLS configuration on the Traefik entrypoint, so a new hostname is reachable as soon as its DNS points at the edge.</p>
      <p>Custom routes are written into the Traefik file provider through an atomic replace. The generated file includes only the routers, services, middlewares, and TLS options the engine needs; hand edits to that file can be overwritten.</p>
      <h3>Traefik</h3>
      <p>The Traefik section links to the Traefik dashboard and explains how its forward-auth SSO is configured. The engine does not install Traefik; the deployment must provide the file provider, HTTPS entrypoint, and certificate resolver.</p>
      <p>If the Traefik dashboard host is outside the admin cookie domain, the console warns that SSO for that dashboard will not work. Move the dashboard host under the admin domain to use the console session.</p>
    `,
  },
  {
    id: 'analytics',
    title: 'Analytics & queries',
    body: `
      <h3 id="traffic">Traffic analytics</h3>
      <p>The Analytics page reads every request routed by the edge from the Traefik JSON access log. Rows live in <code>traffic_events</code> for the traffic retention window (7 days by default). The page can be filtered by range, and every filter is part of the query expression.</p>
      <p>KPIs show visitors, page views, non-bot requests, real-vs-bot traffic share, error rate, average server-side latency, and bytes served. Page views and visitors count non-bot requests only. The real/bot chart separates bot requests from human requests; bots are classified from the User-Agent at ingest.</p>
      <h3 id="country">Country, sites and source IPs</h3>
      <p>The world map uses the country derived from the client IP at ingest. Clicking a country adds a <code>country = 'ES'</code> condition, and the <strong>Sites receiving requests</strong> table under the map lists the hostnames behind that selection. A Country select and a Source IP field inside the filter drawer add the same conditions without requiring a map click.</p>
      <p>The Source IPs table shows raw client addresses with country, request, host, bot, page-view, error, threat, blocked, and last-seen values. Clicking an IP adds a <code>client_ip = '…'</code> condition. Client IPs are retained for the traffic window; set <code>CJ_TRAFFIC_STORE_IP=0</code> to keep only the country and visitor hash. Security aggregates do not copy the address.</p>
      <h3 id="query-builder">Build a query by clicking</h3>
      <p>The filter drawer starts with no conditions. Click a server, country table row, map country, IP, path, host, status, source, referrer, device, or threat signature, and that value is added as an equality condition. Every next click adds <code>AND</code>. For example, clicking the server name, then Spain, then status 200 produces:</p>
      <pre><code>server = 'server.dot.example' AND country = 'ES' AND status = 200</code></pre>
      <p>Click the same value again to remove it. Clicking a different value for the same field replaces that field's condition; it does not create an impossible pair. The chips above the query show each condition and have a remove button. Clicking a value after a hand-written complex query appends with parentheses so the original OR/grouping is not accidentally changed.</p>
      <p>The Server, Country, and Source IP fields in the drawer are the old quick filters, now merged into the query. They add or replace the corresponding condition. The query remains editable at any time.</p>
      <h3 id="query-syntax">Query syntax</h3>
      <p>The query is a small SQL-like filter expression. It is not raw SQL: only the columns below are accepted, values are bound parameters, and functions, joins, subqueries, comments, and full <code>SELECT</code> statements are rejected. A leading <code>WHERE</code> is optional.</p>
      <p><strong>Fields:</strong> <code>server</code>, <code>server_id</code>, <code>client_ip</code> (alias <code>ip</code>), <code>country</code>, <code>host</code>, <code>path</code>, <code>method</code>, <code>status</code>, <code>bytes</code>, <code>duration_ms</code>, <code>device</code>, <code>bot</code>, <code>pageview</code>, <code>source</code>, <code>referrer_host</code>, <code>threat</code>, <code>threat_category</code>, <code>severity</code>, <code>effective</code>, <code>blocked</code>, <code>visitor</code>, <code>at</code>.</p>
      <p><strong>Operators:</strong> <code>=</code>, <code>!=</code>, <code>&gt;</code>, <code>&gt;=</code>, <code>&lt;</code>, <code>&lt;=</code>, <code>LIKE</code>, <code>NOT LIKE</code>, <code>IN (...)</code>, <code>NOT IN (...)</code>, <code>BETWEEN ... AND ...</code>, <code>IS NULL</code>, <code>IS NOT NULL</code>, <code>AND</code>, <code>OR</code>, <code>NOT</code>, and parentheses. String values use single quotes; double a single quote inside the value.</p>
      <pre><code>server = 'web.dot.example' AND country = 'ES'
status &gt;= 400 AND path LIKE '/api/%'
client_ip IN ('203.0.113.10', '198.51.100.7')
duration_ms BETWEEN 100 AND 2000
bot = 1 OR threat = 'dotfiles'
NOT (status = 200 AND device = 'bot')
WHERE country = 'US' AND status = 404</code></pre>
      <p><code>bot</code>, <code>pageview</code>, <code>effective</code>, and <code>blocked</code> accept <code>0</code>, <code>1</code>, <code>true</code>, or <code>false</code>. <code>at</code> accepts epoch milliseconds or a quoted ISO timestamp. <code>server</code> matches the server's label and follows renames; <code>server_id</code> matches the numeric id.</p>
      <h3 id="saved-queries">Saved queries</h3>
      <p>Name the current expression in the drawer and press <strong>save</strong>. The saved query stores the expression and the current range. Select a saved query and press <strong>apply</strong> to restore it, or <strong>delete</strong> to remove it. Saved queries are stored in <code>saved_queries</code> and are also available through <code>/admin/analytics/queries</code>.</p>
      <h3 id="reports">Other analytics tables</h3>
      <p>The lower panels break the filtered traffic down by server, top HTML pages, all paths, sources and referrers, devices and status, and hosts. Every displayed country, IP, server, path, host, status, source, referrer, device, and threat signature is clickable and feeds the same query builder. The Dangerous requests panel uses the traffic classifier and respects the active query.</p>
    `,
  },
  {
    id: 'security',
    title: 'Security',
    body: `
      <h3>Modes</h3>
      <p>Each server has one security mode: <code>off</code>, <code>observe</code>, or <code>block</code>. New servers start in <code>observe</code>, which records matching traffic without changing the response. Switching a server to <code>block</code> makes the generated guard routes enforce the active blocking rules; the console and health checks are excluded.</p>
      <h3>Rules and rate limits</h3>
      <p>Rules match by exact path, path prefix, path regex, User-Agent regex, IP/CIDR, or HTTP method. Each rule can be enabled or disabled and has an action. The rule form includes a preview so a path pattern can be checked before it is saved. Per-server rate limits are expressed as requests per interval and are applied at the edge.</p>
      <h3>Threat analysis</h3>
      <p>The classifier labels probes and exploit attempts (for example dot-file access, PHP info, CGI probes, scanners, and credential paths) and records blocked/effective outcomes. The Security page and the Dangerous requests panel on Analytics show the same classification. Hourly security history is retained for 90 days, independently of the shorter traffic window.</p>
      <h3>Audit</h3>
      <p>Creating, changing, enabling, disabling, and deleting rules or modes writes an audit entry. Use the audit list to answer who changed what and when. The operator console uses the admin session; there is no per-user identity beyond that session.</p>
    `,
  },
  {
    id: 'monitoring',
    title: 'Monitoring',
    body: `
      <h3>Host and per-server charts</h3>
      <p>Host and per-instance graphs are built from netdata, when configured, plus a per-VM process sampler. The Overview and server detail views use the selected time range. Because a VM may have no guest agent or netdata series for a metric, gaps are shown as gaps rather than zero.</p>
      <h3>Freshness</h3>
      <p>The header's refresh selector controls how often monitoring pages reread their data and how the freshness labels are updated. It is a client-side polling control. Long-running machine actions are tracked separately on the Actions page.</p>
    `,
  },
  {
    id: 'actions',
    title: 'Actions',
    body: `
      <h3>Long-running work</h3>
      <p>Creating, rebuilding, resizing, deleting, and power operations run asynchronously. Actions can be queued, running, succeeded, or failed, and each one records the server it affects. The Actions page is the place to follow a slow rebuild or to understand why a request returned before the operation finished.</p>
      <p>Provider/API clients should poll the server or action representation instead of assuming a start request is complete immediately. The console's refresh button rereads the current action list.</p>
    `,
  },
  {
    id: 'api-keys',
    title: 'API keys & tokens',
    body: `
      <h3>Project token</h3>
      <p>The installation-time project token is generated once at <code>var/token</code> with mode <code>0600</code>. It is a full-access credential and can call the operator API. Treat it like an administrator password.</p>
      <h3>Named keys</h3>
      <p>Named API keys are created, shown once, and then stored only as a hash with a prefix. Keys carry a scope (read-only or read-write) and can be revoked from the API keys view. Only a browser session can create or revoke keys; a key cannot mint another key.</p>
      <p>The complete HTTP reference is served at <code>/docs</code> (also <code>/api-docs</code>) without an admin session. It documents authentication, the Hetzner-compatible endpoints, and the error envelope.</p>
    `,
  },
  {
    id: 'traefik',
    title: 'Traefik',
    body: `
      <h3>Generated configuration</h3>
      <p>The engine owns the Traefik file-provider configuration at <code>CJ_CLOUD_TRAEFIK_ROUTES</code>. It writes routers for servers, custom routes, security guard routes, and rate-limit middlewares. The file is replaced atomically; do not hand-edit it.</p>
      <h3>Dashboard access</h3>
      <p>The console's Traefik view links to the dashboard and shows the forward-auth SSO configuration. The dashboard host must sit under the admin cookie domain to reuse the console session. If it does not, the console warns and the dashboard SSO will not work until the host is moved.</p>
    `,
  },
]

function renderDocs() {
  const view = $('#view')
  if (!view) return
  const active = DOCS_SECTIONS.find((section) => section.id === state.filters.doc) || DOCS_SECTIONS[0]
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Documentation</p>
        <h2>Platform guide</h2>
        <p class="lede">How this console, its edge, traffic analytics, security rules, and the API fit together. Start with Overview or jump to the section you need.</p>
      </div>
      <div class="view-actions"><a class="act" href="/docs" target="_blank" rel="noreferrer">API reference</a></div>
    </div>
    <div class="docs-layout">
      <aside class="panel docs-nav" aria-label="Documentation sections">
        <div class="docs-nav-list">
          ${DOCS_SECTIONS.map(
            (section) => `<button type="button" class="${section.id === active.id ? 'active' : ''}" data-doc-tab="${esc(section.id)}">${esc(section.title)}</button>`
          ).join('')}
        </div>
      </aside>
      <article class="panel docs-body">
        <h2>${esc(active.title)}</h2>
        ${active.body}
      </article>
    </div>`
  for (const button of $$('[data-doc-tab]', view)) {
    button.addEventListener('click', () => {
      state.filters.doc = button.dataset.docTab
      history.replaceState({}, '', `/dashboard/docs?doc=${encodeURIComponent(state.filters.doc)}`)
      renderDocs()
      window.scrollTo(0, 0)
    })
  }
  if (location.hash) {
    const target = document.getElementById(location.hash.slice(1))
    if (target) setTimeout(() => target.scrollIntoView({ block: 'start' }), 30)
  }
}

function foldLegacyAnalyticsFilters() {
  const legacy = []
  if (state.filters.country) legacy.push(queryEquals('country', state.filters.country))
  if (state.filters.ip) legacy.push(queryEquals('client_ip', state.filters.ip))
  if (state.filters.server) {
    if (state.filters.server === 'unattributed') legacy.push('server_id IS NULL')
    else if (/^\d+$/.test(state.filters.server)) legacy.push(`server_id = ${Number(state.filters.server)}`)
    else legacy.push(queryEquals('server', state.filters.server))
  }
  if (!legacy.length) return
  const current = String(state.filters.query || '').trim()
  const scan = current ? topLevelQueryParts(current) : null
  const existing = current && scan?.operators.includes('OR') ? `(${current})` : current
  state.filters.query = [existing, ...legacy].filter(Boolean).join(' AND ')
  state.filters.server = ''
  state.filters.country = ''
  state.filters.ip = ''
  writeFilters()
}

function renderAnalytics() {
  const view = $('#view')
  foldLegacyAnalyticsFilters()
  state.analytics.conditions = parseSimpleConditions(state.filters.query)
  const activeServer = activeServerSelectValue()
  const serverOptions = selectOptions(
    [
      ...state.servers
        .filter((server) => server.status !== 'deleting')
        .map((server) => ({ value: String(server.id), label: `${server.name} (#${server.id})` })),
      { value: 'unattributed', label: 'Unattributed hosts' },
    ],
    activeServer,
    'All servers'
  )
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Analytics</p>
        <h2>Web traffic by server</h2>
        <p class="lede">Every request the edge routed to a virtual server, read from the Traefik access log. Filter by server to see one workspace's traffic. First-party: no Google tag, no third-party script.</p>
      </div>
      <div class="view-actions">${trafficRangeGroup()}<button class="act" type="button" data-analytics-refresh>refresh</button></div>
    </div>
    <details class="panel filter-drawer" id="analyticsFilters" open>
      <summary><span>Filters &amp; query</span><span class="small" id="analyticsFilterSummary"></span><span class="small" id="analyticsStamp"></span></summary>
      <div class="filter-drawer-body">
        <div class="query-chips" id="analyticsQueryChips"></div>
        <form id="analyticsQueryForm" class="query-form">
          <div class="filter-field grow"><label for="analytics-query">Query</label><input id="analytics-query" name="query" value="${esc(state.filters.query)}" placeholder="status &gt;= 400 AND path LIKE '/api/%'" autocomplete="off" spellcheck="false"></div>
          <div class="filter-actions"><button class="primary" type="submit">apply query</button><button class="act" type="button" data-clear-query>clear query</button></div>
        </form>
        <div class="query-builder-quick">
          <div class="filter-field grow"><label for="analytics-server">Server</label><select id="analytics-server">${serverOptions}</select></div>
          <div class="filter-field"><label for="analytics-country">Country</label><select id="analytics-country">${analyticsCountryOptions(state.analytics.data)}</select></div>
          <div class="filter-field"><label for="analytics-ip">Source IP</label><input id="analytics-ip" value="${esc(activeConditionValue('client_ip', ['ip']) ?? '')}" placeholder="203.0.113.10" autocomplete="off" spellcheck="false"></div>
        </div>
        <div class="query-help-row"><a class="act" href="/dashboard/docs?doc=analytics#query-syntax">query syntax &amp; examples</a><span class="small">Click any server, country, IP, path, status, host, source, referrer, device or threat value; each next click adds an <strong>AND</strong> condition. Click the same value again to remove it.</span></div>
        <div class="saved-queries">
          <div class="filter-bar" style="margin:.6rem 0 0">
            <div class="filter-field grow"><label for="saved-query-select">Saved queries</label><select id="saved-query-select">${savedQueryOptions()}</select></div>
            <div class="filter-actions"><button class="act" type="button" data-saved-apply>apply</button><button class="act danger" type="button" data-saved-delete>delete</button></div>
          </div>
          <div class="filter-bar" style="margin:.4rem 0 0">
            <div class="filter-field grow"><label for="saved-query-name">Save current query as</label><input id="saved-query-name" placeholder="e.g. 404s from ES" autocomplete="off"></div>
            <div class="filter-actions"><button class="act" type="button" data-saved-save>save</button></div>
          </div>
        </div>
        <div class="err" id="analyticsQueryErr" style="display:none"></div>
      </div>
    </details>
    <div id="analyticsStatus"></div>
    <section class="kpi-grid" id="analyticsKpis"></section>
    <div class="chart-grid chart-grid-3">
      <section class="panel chart-panel">
        <div class="panel-head"><div><h3>Page views</h3><p>Non-bot HTML documents · ${esc(state.filters.trafficRange)} buckets</p></div><span class="small" id="analyticsChartNote"></span></div>
        <div class="chart-slot" id="chart-traffic-views"></div>
      </section>
      <section class="panel chart-panel">
        <div class="panel-head"><div><h3>Visitors</h3><p>Distinct anonymous visitors · own scale</p></div></div>
        <div class="chart-slot" id="chart-traffic-visitors"></div>
      </section>
      <section class="panel chart-panel">
        <div class="panel-head"><div><h3>Real vs bot requests</h3><p>Non-bot and bot requests per bucket · own scale</p></div></div>
        <div class="chart-slot" id="chart-traffic-bots"></div>
      </section>
    </div>
    <div class="traffic-grid">
      <section class="panel span-2" id="analyticsMap">
        <div class="panel-head"><div><h3>Traffic origin</h3><p>Country derived from the edge client IP at ingest; raw addresses are listed under Source IPs and kept for the traffic retention window. Click a country to filter the report.</p></div><div class="map-actions"><span class="small" id="mapGeoNote"></span><button class="act" type="button" data-clear-condition="country" hidden>clear country</button></div></div>
        <div class="traffic-map-layout">
          <div class="world-map-wrap"><div class="world-map" id="trafficMap"></div><div class="map-legend" aria-hidden="true"><span>low</span><i></i><span>high</span></div></div>
          <div class="map-side">
            <div class="table-wrap"><table>
              <thead><tr><th>Country</th><th class="num">Requests</th><th class="num">Page views</th><th class="num">Visitors</th></tr></thead>
              <tbody id="countryRows"></tbody>
            </table></div>
            <div class="small" id="countryUnknown"></div>
            <div class="map-sites">
              <div class="panel-head"><div><h3>Sites receiving requests</h3><p id="countrySitesNote"></p></div></div>
              <div class="table-wrap"><table>
                <thead><tr><th>Host</th><th>Server</th><th class="num">Requests</th></tr></thead>
                <tbody id="countrySiteRows"></tbody>
              </table></div>
            </div>
          </div>
        </div>
      </section>
      <section class="panel span-2" id="analyticsIps">
        <div class="panel-head"><div><h3>Source IPs</h3><p>Raw client addresses for the selected filters, kept for the traffic retention window. Click an IP to filter; country is derived from it.</p></div><div class="map-actions"><span class="small" id="ipSummary"></span><button class="act" type="button" data-clear-condition="client_ip" hidden>clear IP</button></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>IP</th><th>Country</th><th class="num">Requests</th><th class="num">Hosts</th><th class="num">Bots</th><th class="num">Page views</th><th class="num">Errors</th><th class="num">Threats</th><th class="num">Blocked</th><th>Last seen</th></tr></thead>
          <tbody id="ipRows"></tbody>
        </table></div>
        <div class="empty" id="ipEmpty" style="display:none"></div>
      </section>
      <section class="panel span-2" id="analyticsThreats">
        <div class="panel-head"><div><h3>Dangerous requests</h3><p>Probes and exploit signatures from the access log. “Blocked” was denied at the edge; “effective” returned a non-HTML 2xx and needs review.</p></div><span class="small" id="threatSummary"></span></div>
        <div class="kpi-grid" id="threatKpis" style="margin-bottom:.8rem"></div>
        <div class="threat-grid">
          <div class="table-wrap"><table>
            <thead><tr><th>Signature</th><th class="num">Requests</th><th class="num">Visitors</th><th class="num">Blocked</th><th class="num">Effective</th></tr></thead>
            <tbody id="threatCategoryRows"></tbody>
          </table></div>
          <div class="table-wrap"><table>
            <thead><tr><th>Path / signature</th><th class="num">Requests</th><th class="num">Blocked</th><th class="num">Effective</th><th></th></tr></thead>
            <tbody id="threatPathRows"></tbody>
          </table></div>
        </div>
        <div class="empty" id="threatEmpty" style="display:none"></div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Traffic by server</h3><p>Click a row to filter the whole view. “Unattributed” is edge traffic whose router is not a tenant server (the cloud console, the website edge, direct IP scans).</p></div><span class="small" id="analyticsServerCount"></span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Server</th><th>Hosts</th><th class="num">Page views</th><th class="num">Visitors</th><th class="num">Requests</th><th class="num">Errors</th><th class="num">Avg latency</th></tr></thead>
          <tbody id="trafficServerRows"></tbody>
        </table></div>
        <div class="empty" id="trafficServerEmpty" style="display:none"></div>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h3>Top pages</h3><p>HTML documents only · the query string is dropped.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Path</th><th class="num">Views</th><th class="num">Visitors</th></tr></thead>
          <tbody id="trafficPagesRows"></tbody>
        </table></div>
        <div class="empty" id="trafficPagesEmpty" style="display:none"></div>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h3>Top paths</h3><p>Every request, including APIs and assets.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Path</th><th class="num">Requests</th><th class="num">Visitors</th></tr></thead>
          <tbody id="trafficPathsRows"></tbody>
        </table></div>
        <div class="empty" id="trafficPathsEmpty" style="display:none"></div>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h3>Sources</h3><p>Classified from the referrer and utm_* parameters.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Source</th><th class="num">Requests</th><th class="num">Visitors</th></tr></thead>
          <tbody id="trafficSourcesRows"></tbody>
        </table></div>
        <div class="table-wrap" style="margin-top:.8rem"><table>
          <thead><tr><th>Referrer</th><th class="num">Requests</th></tr></thead>
          <tbody id="trafficReferrersRows"></tbody>
        </table></div>
        <div class="empty" id="trafficSourcesEmpty" style="display:none"></div>
      </section>
      <section class="panel">
        <div class="panel-head"><div><h3>Devices &amp; status</h3><p>Crawler requests are excluded from the totals.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Device</th><th class="num">Requests</th></tr></thead>
          <tbody id="trafficDevicesRows"></tbody>
        </table></div>
        <div class="table-wrap" style="margin-top:.8rem"><table>
          <thead><tr><th>Status</th><th class="num">Requests</th></tr></thead>
          <tbody id="trafficStatusRows"></tbody>
        </table></div>
        <div class="empty" id="trafficDevicesEmpty" style="display:none"></div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Hosts</h3><p>The hostnames the edge answered in this range.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Host</th><th>Server</th><th class="num">Requests</th><th class="num">Visitors</th></tr></thead>
          <tbody id="trafficHostsRows"></tbody>
        </table></div>
        <div class="empty" id="trafficHostsEmpty" style="display:none"></div>
      </section>
    </div>`
  bindFilters(view)
  bindAnalytics(view)
  renderQueryUi()
  if (state.analytics.data) renderAnalyticsData()
  else renderAnalyticsLoading()
  void loadAnalytics({ force: true })
}

function bindAnalytics(root) {
  for (const button of $$('[data-traffic-range]', root)) {
    button.addEventListener('click', () => {
      if (state.filters.trafficRange === button.dataset.trafficRange) return
      state.filters.trafficRange = button.dataset.trafficRange
      writeFilters()
      for (const other of $$('[data-traffic-range]', root)) {
        other.classList.toggle('active', other === button)
      }
      void loadAnalytics({ force: true })
    })
  }
  for (const button of $$('[data-clear-traffic]', root)) {
    button.addEventListener('click', clearTrafficFilters)
  }
  for (const button of $$('[data-analytics-refresh]', root)) {
    button.addEventListener('click', refreshAnalytics)
  }
  const queryForm = $('#analyticsQueryForm', root)
  if (queryForm) {
    queryForm.addEventListener('submit', (event) => {
      event.preventDefault()
      applyAnalyticsQuery()
    })
  }
  for (const button of $$('[data-clear-query]', root)) {
    button.addEventListener('click', clearAnalyticsQuery)
  }
  for (const button of $$('[data-saved-save]', root)) {
    button.addEventListener('click', () => void saveCurrentQuery())
  }
  for (const button of $$('[data-saved-apply]', root)) {
    button.addEventListener('click', applySavedQuery)
  }
  for (const button of $$('[data-saved-delete]', root)) {
    button.addEventListener('click', () => void deleteSavedQuery())
  }
  const savedSelect = $('#saved-query-select', root)
  if (savedSelect) {
    savedSelect.addEventListener('change', () => {
      state.analytics.selectedSaved = savedSelect.value
    })
  }
  const chips = $('#analyticsQueryChips', root)
  if (chips) {
    chips.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-query-remove]')
      if (remove) removeQueryCondition(remove.dataset.queryRemove)
    })
  }
  const serverSelect = $('#analytics-server', root)
  if (serverSelect) {
    serverSelect.addEventListener('change', () => {
      const value = serverSelect.value
      if (!value) {
        removeQueryConditions(['server', 'server_id'])
      } else if (value === 'unattributed') {
        replaceQueryCondition('server_id', 'server_id IS NULL', false)
      } else {
        const server = findAnalyticsServer(value)
        if (server) replaceQueryCondition('server', queryEquals('server', server.name), false)
      }
    })
  }
  const countrySelect = $('#analytics-country', root)
  if (countrySelect) {
    countrySelect.addEventListener('change', () => {
      if (!countrySelect.value) removeQueryCondition('country')
      else replaceQueryCondition('country', queryEquals('country', countrySelect.value), false)
    })
  }
  const ipInput = $('#analytics-ip', root)
  if (ipInput) {
    const applyIp = () => {
      const value = ipInput.value.trim()
      if (!value) {
        ipInput.removeAttribute('aria-invalid')
        removeQueryCondition('client_ip')
        return
      }
      if (!looksLikeIp(value)) {
        ipInput.setAttribute('aria-invalid', 'true')
        return
      }
      ipInput.removeAttribute('aria-invalid')
      replaceQueryCondition('client_ip', queryEquals('client_ip', value), false)
    }
    ipInput.addEventListener('change', applyIp)
    ipInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault()
        ipInput.blur()
      }
    })
  }
}

function updateAnalytics() {
  if (!state.analytics.data || state.analytics.key !== analyticsKey()) {
    void loadAnalytics()
    return
  }
  if (state.analytics.loading) return
  renderAnalyticsData()
}

async function loadAnalytics({ force = false } = {}) {
  if (state.route.section !== 'analytics') return
  const key = analyticsKey()
  if (!force && state.analytics.data && state.analytics.key === key && Date.now() - state.analytics.loadedAt < 30000) {
    renderAnalyticsData()
    return
  }
  if (state.analytics.loading) {
    try {
      await state.analytics.promise
    } catch {}
    if (state.analytics.key !== key) return loadAnalytics({ force: true })
    renderAnalyticsData()
    return
  }

  const params = new URLSearchParams({ range: state.filters.trafficRange })
  if (state.filters.server) params.set('server', state.filters.server)
  if (state.filters.country) params.set('country', state.filters.country)
  if (state.filters.ip) params.set('ip', state.filters.ip)
  if (state.filters.query) params.set('query', state.filters.query)
  const token = state.routeToken
  state.analytics.loading = true
  state.analytics.error = null
  const promise = (async () => {
    try {
      const [payload, saved] = await Promise.all([
        adminJson(`/admin/analytics/traffic?${params.toString()}`),
        adminJson('/admin/analytics/queries'),
      ])
      if (token !== state.routeToken) return
      state.analytics.data = payload
      state.analytics.savedQueries = saved?.queries || []
      state.analytics.key = key
      state.analytics.loadedAt = Date.now()
    } catch (error) {
      if (token !== state.routeToken) return
      state.analytics.error = error
    } finally {
      if (token === state.routeToken) {
        state.analytics.loading = false
        renderAnalyticsData()
      } else {
        state.analytics.loading = false
      }
    }
  })()
  state.analytics.promise = promise
  await promise
}

function renderAnalyticsLoading() {
  const status = $('#analyticsStatus')
  if (status) status.innerHTML = '<div class="notice">Loading edge traffic…</div>'
  const kpis = $('#analyticsKpis')
  if (kpis) {
    kpis.innerHTML = ['Visitors', 'Page views', 'Requests', 'Real traffic', 'Bot traffic', 'Error rate', 'Avg response', 'Data served']
      .map((label) => kpi(label, '—', 'loading…'))
      .join('')
  }
  for (const id of ['chart-traffic-views', 'chart-traffic-visitors', 'chart-traffic-bots']) {
    renderTimeChart($(`#${id}`), {
      series: [],
      start: Date.now() - 24 * 3600 * 1000,
      end: Date.now(),
      empty: 'Loading…',
    })
  }
  for (const id of ['trafficServerRows', 'trafficPagesRows', 'trafficPathsRows', 'trafficSourcesRows', 'trafficReferrersRows', 'trafficDevicesRows', 'trafficStatusRows', 'trafficHostsRows', 'countryRows', 'countrySiteRows', 'ipRows', 'threatCategoryRows', 'threatPathRows']) {
    const body = $(`#${id}`)
    if (body) body.innerHTML = '<tr><td colspan="5" class="small">Loading…</td></tr>'
  }
}

function analyticsNotice(data) {
  const ingest = data?.ingest || {}
  if (state.analytics.error) {
    return `<div class="notice bad"><strong>Could not load the traffic report.</strong><div class="detail">${esc(state.analytics.error.message)}</div></div>`
  }
  if (!ingest.enabled) {
    return `<div class="notice bad"><strong>Traffic collection is off.</strong><div class="detail">Set <code>CJ_TRAFFIC_COLLECT=1</code> in <code>cloud/.env</code> and restart the service. The Analytics tab stays readable but will not record new requests.</div></div>`
  }
  if (ingest.last_error) {
    return `<div class="notice bad"><strong>The edge access log is not readable.</strong><div class="detail">${esc(ingest.last_error)}</div><div class="detail">Source: <code>${esc(analyticsSourceLabel(ingest))}</code>. The default is the Traefik container's JSON access log; set <code>CJ_TRAEFIK_ACCESS_LOG</code> or <code>CJ_TRAEFIK_CONTAINER</code> to point at it.</div></div>`
  }
  if (ingest.stored === 0) {
    return `<div class="notice"><strong>No traffic recorded yet.</strong><div class="detail">The collector reads <code>${esc(analyticsSourceLabel(ingest))}</code> every ${esc(ingest.interval_seconds)}s. The first backfill covers ${esc(ingest.retention_days)} day(s) in chunks, so it can take a moment.</div></div>`
  }
  return ''
}

function syncAnalyticsServerOptions(data) {
  const select = $('#analytics-server')
  if (!select) return
  // The table includes retired servers that still have history in the window;
  // the dropdown is built from the live server list, so add those rows too or
  // clicking one would filter the view while the select showed "All servers".
  const known = new Set([...select.options].map((option) => option.value))
  let retired = null
  for (const server of data.servers || []) {
    if (server.id === null || server.id === undefined) continue
    const value = String(server.id)
    if (known.has(value)) continue
    if (!retired) {
      retired = select.querySelector('optgroup[data-traffic-retired]')
      if (!retired) {
        retired = document.createElement('optgroup')
        retired.label = 'Retired servers'
        retired.dataset.trafficRetired = '1'
        select.append(retired)
      }
    }
    const option = document.createElement('option')
    option.value = value
    option.textContent = `${server.name} #${server.id}`
    retired.append(option)
    known.add(value)
  }
  select.value = activeServerSelectValue()
}

function renderAnalyticsData() {
  const data = state.analytics.data
  if (!data) {
    renderAnalyticsLoading()
    if (state.analytics.error) {
      const failed = $('#analyticsStatus')
      if (failed) failed.innerHTML = analyticsNotice(null)
    }
    return
  }
  const queryErr = $('#analyticsQueryErr')
  if (queryErr) showFormError('#analyticsQueryErr', state.analytics.error && state.filters.query ? state.analytics.error : null)
  const status = $('#analyticsStatus')
  if (status) status.innerHTML = analyticsNotice(data)
  const stamp = $('#analyticsStamp')
  if (stamp) {
    stamp.textContent = `${formatNumber(data.ingest?.stored || 0)} event(s) stored · last event ${relativeAgo(data.ingest?.last_event_at)}`
  }
  const note = $('#analyticsChartNote')
  if (note) {
    note.textContent = `${esc(data.range.from.slice(0, 16).replace('T', ' '))} → ${esc(data.range.to.slice(0, 16).replace('T', ' '))} UTC`
  }
  syncAnalyticsServerOptions(data)

  const kpis = $('#analyticsKpis')
  if (kpis) kpis.innerHTML = analyticsKpis(data)

  renderAnalyticsChart(data)
  renderAnalyticsTables(data)
  syncAnalyticsCountryOptions(data)
  renderQueryUi()
  renderAnalyticsMap(data)
  renderAnalyticsIps(data)
  renderAnalyticsThreats(data)
}

function analyticsKpis(data) {
  const totals = data.totals || {}
  const previous = data.previous || {}
  const errorRate = (totals.error_rate || 0) * 100
  const tone = !totals.requests ? '' : errorRate > 5 ? 'bad' : errorRate > 1 ? 'warn' : 'good'
  const delta = previous.visitors ? Math.round(((totals.visitors - previous.visitors) / previous.visitors) * 100) : null
  const totalRequests = Number(totals.total_requests ?? (Number(totals.requests) || 0) + (Number(totals.bot_requests) || 0))
  const realRate = Number(totals.real_rate ?? (totalRequests ? (Number(totals.requests) || 0) / totalRequests : 0)) * 100
  const botRate = Number(totals.bot_rate ?? (totalRequests ? (Number(totals.bot_requests) || 0) / totalRequests : 0)) * 100
  return [
    kpi(
      'Visitors',
      formatNumber(totals.visitors),
      delta === null ? `${formatNumber(previous.visitors)} in the prior ${data.range.key}` : `${delta >= 0 ? '+' : ''}${delta}% vs ${formatNumber(previous.visitors)} prior`,
      delta === null ? '' : delta >= 0 ? 'good' : 'warn'
    ),
    kpi('Page views', formatNumber(totals.pageviews), `${Number(totals.views_per_visitor || 0).toFixed(1)} per visitor`),
    kpi('Requests', formatNumber(totals.requests), `${formatNumber(totalRequests)} total incl. bots`),
    kpi(
      'Real traffic',
      totalRequests ? `${realRate.toFixed(1)}%` : '—',
      `${formatNumber(totals.requests)} non-bot request(s)`,
      totalRequests ? (realRate >= 70 ? 'good' : realRate >= 40 ? 'warn' : 'bad') : ''
    ),
    kpi(
      'Bot traffic',
      totalRequests ? `${botRate.toFixed(1)}%` : '—',
      `${formatNumber(totals.bot_requests)} bot request(s)`,
      totalRequests ? (botRate > 50 ? 'bad' : botRate > 20 ? 'warn' : 'good') : ''
    ),
    kpi(
      'Error rate',
      totals.requests ? `${errorRate.toFixed(1)}%` : '—',
      `${formatNumber(totals.errors)} 4xx/5xx · ${formatNumber(totals.server_errors)} 5xx`,
      tone
    ),
    kpi('Avg response', totals.requests ? `${Math.round(totals.avg_ms)} ms` : '—', 'server-side, from the edge log'),
    kpi('Data served', formatBytes(totals.bytes), 'response bytes'),
  ].join('')
}

function renderAnalyticsChart(data) {
  const start = new Date(data.range.from).getTime()
  const end = new Date(data.range.to).getTime()
  const points = (key) => (data.series || []).map((row) => ({ at: row.at, value: row[key] }))
  // Separate charts, separate scales: page views and visitors differ by an
  // order of magnitude on a busy host, and one shared axis flattens visitors
  // into a line that looks broken rather than quiet.
  renderTimeChart($('#chart-traffic-views'), {
    series: [{ key: 'pageviews', label: 'Page views', color: chartColor(0), points: points('pageviews') }],
    start,
    end,
    empty: 'No page view recorded in this range yet.',
    label: 'page views',
  })
  renderTimeChart($('#chart-traffic-visitors'), {
    series: [{ key: 'visitors', label: 'Visitors', color: chartColor(1), points: points('visitors') }],
    start,
    end,
    empty: 'No visitor recorded in this range yet.',
    label: 'visitors',
  })
  renderTimeChart($('#chart-traffic-bots'), {
    series: [
      { key: 'requests', label: 'Real requests', color: chartColor(2), points: points('requests'), fill: false },
      { key: 'bot_requests', label: 'Bots', color: chartColor(4), points: points('bot_requests'), fill: false },
    ],
    start,
    end,
    empty: 'No request recorded in this range yet.',
    label: 'real and bot requests',
  })
}

function countryLabel(code) {
  return COUNTRY_NAMES[String(code || '').toUpperCase()] || String(code || '').toUpperCase()
}

const filterQuote = (value) => `'${String(value ?? '').replace(/'/g, "''")}'`
const queryEquals = (field, value) => `${field} = ${filterQuote(value)}`
const queryEqualsNumber = (field, value) => `${field} = ${Number(value)}`

// The query builder works on the simple AND-chain that clicks produce
// (`server = 'web' AND country = 'ES' AND status = 200`). If the user edits a
// complex expression by hand, clicks still append with parentheses rather than
// guessing at its precedence.
function topLevelQueryParts(query) {
  const source = String(query || '')
  if (!source.trim()) return { parts: [], operators: [] }
  let quote = false
  let depth = 0
  let start = 0
  const parts = []
  const operators = []
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]
    if (quote) {
      if (char === "'") {
        if (source[index + 1] === "'") index += 1
        else quote = false
      }
      continue
    }
    if (char === "'") {
      quote = true
      continue
    }
    if (char === '(') {
      depth += 1
      continue
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth !== 0) continue
    const match = source.slice(index).match(/^(AND|OR)\b/i)
    if (!match) continue
    const before = source[index - 1] || ''
    const after = source[index + match[0].length] || ''
    if ((index === 0 || /[\s)]/.test(before)) && (after === '' || /[\s(]/.test(after))) {
      parts.push(source.slice(start, index).trim())
      operators.push(match[1].toUpperCase())
      index += match[0].length
      start = index
    }
  }
  if (quote || depth !== 0) return null
  parts.push(source.slice(start).trim())
  return { parts, operators }
}

function parseSimpleConditions(query) {
  const source = String(query || '').trim().replace(/^where\s+/i, '')
  if (!source) return []
  const scanned = topLevelQueryParts(source)
  if (!scanned || scanned.operators.some((operator) => operator === 'OR')) return null
  const conditions = []
  for (const part of scanned.parts) {
    const isNull = part.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+NULL$/i)
    if (isNull) {
      conditions.push({ field: isNull[1].toLowerCase(), expression: part.trim() })
      continue
    }
    const equality = part.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*('(?:''|[^'])*'|-?\d+(?:\.\d+)?|true|false)$/i)
    if (!equality) return null
    conditions.push({ field: equality[1].toLowerCase(), expression: part.trim() })
  }
  return conditions
}

function conditionValue(condition) {
  if (!condition) return null
  if (/IS\s+NULL/i.test(condition.expression)) return null
  const match = condition.expression.match(/=\s*(?:'((?:''|[^'])*)'|(-?\d+(?:\.\d+)?)|(true|false))$/i)
  if (!match) return null
  if (match[1] !== undefined) return match[1].replace(/''/g, "'")
  if (match[2] !== undefined) return Number(match[2])
  return match[3].toLowerCase() === 'true'
}

function currentQueryConditions() {
  if (Array.isArray(state.analytics.conditions)) return state.analytics.conditions.map((condition) => ({ ...condition }))
  return parseSimpleConditions(state.filters.query)
}

function conditionForFields(fields) {
  const conditions = currentQueryConditions()
  if (!Array.isArray(conditions)) return null
  return conditions.find((condition) => fields.includes(condition.field)) || null
}

function activeConditionValue(field, extraFields = []) {
  return conditionValue(conditionForFields([field, ...extraFields]))
}

function looksLikeIp(value) {
  const text = String(value || '').trim()
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(text)) return text.split('.').every((part) => Number(part) <= 255)
  if (text.includes(':')) return /^[0-9a-f:.%]+$/i.test(text) && text.split(':').length >= 3
  return false
}

function renderQueryChips() {
  const host = $('#analyticsQueryChips')
  const summary = $('#analyticsFilterSummary')
  const conditions = state.analytics.conditions
  const query = String(state.filters.query || '').trim()
  if (host) {
    if (Array.isArray(conditions) && conditions.length) {
      host.innerHTML = conditions
        .map(
          (condition) => `<span class="query-chip" title="${esc(condition.expression)}"><span class="mono">${esc(condition.expression)}</span><button type="button" data-query-remove="${esc(condition.field)}" aria-label="Remove ${esc(condition.field)} condition">×</button></span>`
        )
        .join('')
    } else if (query) {
      host.innerHTML = `<span class="query-chip custom">custom query</span>`
    } else {
      host.innerHTML = '<span class="small">No filters yet. Click a server, country, IP, path, status, host, source, referrer, device or threat value — each click adds an <strong>AND</strong> condition.</span>'
    }
  }
  if (summary) {
    if (!query) summary.textContent = 'no active filters'
    else if (Array.isArray(conditions) && conditions.length) summary.textContent = `${conditions.length} condition${conditions.length === 1 ? '' : 's'}`
    else summary.textContent = 'custom query'
  }
}

function syncAnalyticsQuickFilters() {
  const serverSelect = $('#analytics-server')
  if (serverSelect) serverSelect.value = activeServerSelectValue()
  const countrySelect = $('#analytics-country')
  if (countrySelect) countrySelect.value = String(activeConditionValue('country') || '')
  const ipInput = $('#analytics-ip')
  if (ipInput) {
    const ip = activeConditionValue('client_ip', ['ip'])
    // Do not wipe a partially typed address while a refresh lands.
    if (document.activeElement !== ipInput) {
      ipInput.value = ip === null || ip === undefined ? '' : String(ip)
      ipInput.removeAttribute('aria-invalid')
    }
  }
}

function renderQueryUi() {
  const input = $('#analytics-query')
  if (input && document.activeElement !== input) input.value = state.filters.query
  renderQueryChips()
  syncAnalyticsQuickFilters()
  renderSavedQueries()
}

function applyQueryBuilderState() {
  state.analytics.selectedSaved = ''
  renderQueryUi()
  writeFilters()
  void loadAnalytics({ force: true })
}

function replaceQueryCondition(field, expression, toggle = true) {
  let conditions = currentQueryConditions()
  if (!Array.isArray(conditions)) {
    const current = String(state.filters.query || '').trim()
    state.filters.query = current ? `(${current}) AND ${expression}` : expression
    state.analytics.conditions = null
  } else {
    const aliases = field === 'server' || field === 'server_id' ? ['server', 'server_id'] : field === 'client_ip' ? ['client_ip', 'ip'] : [field]
    const index = conditions.findIndex((condition) => aliases.includes(condition.field))
    if (index >= 0 && conditions[index].expression === expression && toggle) conditions.splice(index, 1)
    else if (index >= 0) conditions[index] = { field, expression }
    else conditions.push({ field, expression })
    state.analytics.conditions = conditions
    state.filters.query = conditions.map((condition) => condition.expression).join(' AND ')
  }
  applyQueryBuilderState()
}

function removeQueryConditions(fields) {
  const conditions = currentQueryConditions()
  if (!Array.isArray(conditions)) return
  const next = conditions.filter((condition) => !fields.includes(condition.field))
  state.analytics.conditions = next
  state.filters.query = next.map((condition) => condition.expression).join(' AND ')
  applyQueryBuilderState()
}

function removeQueryCondition(field) {
  const fields = field === 'server' || field === 'server_id' ? ['server', 'server_id'] : field === 'client_ip' ? ['client_ip', 'ip'] : [field]
  removeQueryConditions(fields)
}

function findAnalyticsServer(id) {
  const key = String(id)
  return (
    state.servers.find((server) => String(server.id) === key) ||
    (state.analytics.data?.servers || []).find((server) => String(server.id) === key) ||
    null
  )
}

function activeServerSelectValue() {
  const condition = conditionForFields(['server', 'server_id'])
  if (!condition) return ''
  if (/IS\s+NULL/i.test(condition.expression) && condition.field === 'server_id') return 'unattributed'
  const value = conditionValue(condition)
  if (condition.field === 'server_id') return String(value)
  const label = String(value || '').toLowerCase()
  const server =
    state.servers.find((item) => String(item.name || '').toLowerCase() === label) ||
    (state.analytics.data?.servers || []).find((item) => String(item.name || '').toLowerCase() === label)
  return server ? String(server.id) : ''
}

function serverConditionMatches(server) {
  const condition = conditionForFields(['server', 'server_id'])
  if (!condition) return false
  if (/IS\s+NULL/i.test(condition.expression)) return server.id === null || server.id === undefined
  if (condition.field === 'server_id') return String(server.id) === String(conditionValue(condition))
  return String(server.name || '').toLowerCase() === String(conditionValue(condition) || '').toLowerCase()
}

function renderAnalyticsMap(data) {
  const host = $('#trafficMap')
  const table = $('#countryRows')
  const unknown = $('#countryUnknown')
  const note = $('#mapGeoNote')
  const clear = $('#analyticsMap [data-clear-condition]')
  if (!host) return
  const countries = data?.countries || []
  const byCode = new Map(countries.map((row) => [String(row.code).toUpperCase(), row]))
  const max = countries.reduce((value, row) => Math.max(value, Number(row.requests) || 0), 0) || 1
  const active = String(activeConditionValue('country') || '')
  if (clear) {
    clear.hidden = !active
    clear.textContent = active ? `clear country (${active})` : 'clear country'
  }
  if (note) {
    const geo = data?.geo
    if (geo && geo.available === false) {
      note.textContent = 'GeoIP database missing — run npm run geoip:update'
    } else if (geo?.available) {
      note.textContent = `GeoIP: DB-IP Lite (CC BY 4.0)${geo.modified_at ? ` · ${geo.modified_at.slice(0, 10)}` : ''}`
    } else {
      note.textContent = ''
    }
  }
  const paths = Object.entries(WORLD_PATHS)
    .map(([code, path]) => {
      const row = byCode.get(code)
      const requests = Number(row?.requests) || 0
      const alpha = requests ? Math.min(0.82, 0.12 + 0.7 * Math.sqrt(requests / max)) : 0
      const fill = requests ? `rgba(220,40,170,${alpha.toFixed(3)})` : '#1b1b23'
      const selected = active === code ? ' active' : ''
      return `<path d="${path}"${requests ? ` data-traffic-country="${code}"` : ''} class="world-country${selected}" style="fill:${fill}" fill-rule="evenodd"><title>${esc(countryLabel(code))}: ${formatNumber(requests)} request(s)</title></path>`
    })
    .join('')
  const top = [...countries].sort((a, b) => b.requests - a.requests).slice(0, 8)
  const dots = top
    .map((row, index) => {
      const point = COUNTRY_CENTROIDS[row.code]
      if (!point) return ''
      const radius = Math.max(2.5, Math.min(14, 2.5 + 11 * Math.sqrt(row.requests / max)))
      const selected = active === row.code ? ' active' : ''
      return `<circle cx="${point[0]}" cy="${point[1]}" r="${radius.toFixed(1)}" data-traffic-country="${esc(row.code)}" class="world-dot${selected}" style="fill:${chartColor(index % 6)}"><title>${esc(countryLabel(row.code))}: ${formatNumber(row.requests)} request(s)</title></circle>`
    })
    .join('')
  host.innerHTML = `<svg viewBox="0 0 ${MAP_WIDTH} ${MAP_HEIGHT}" role="img" aria-label="World map of traffic origin">${paths}${dots}</svg>`
  if (table) {
    table.innerHTML = countries.length
      ? countries
          .slice(0, 15)
          .map(
            (row) => `<tr class="clickable${active === row.code ? ' active' : ''}" data-traffic-country="${esc(row.code)}">
              <td><span class="country-code">${esc(row.code)}</span> ${esc(countryLabel(row.code))}</td>
              <td class="num">${formatNumber(row.requests)}</td>
              <td class="num">${formatNumber(row.pageviews)}</td>
              <td class="num">${formatNumber(row.visitors)}</td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="small">No country data in this range yet.</td></tr>'
  }
  if (unknown) {
    const count = Number(data?.country_unknown) || 0
    unknown.textContent = count ? `${formatNumber(count)} request(s) with no country (private, local or GeoIP miss).` : ''
  }
  const siteBody = $('#countrySiteRows')
  if (siteBody) {
    const sites = (data?.hosts || []).slice(0, 10)
    const siteNote = $('#countrySitesNote')
    const activeIp = String(activeConditionValue('client_ip', ['ip']) || '')
    if (siteNote) {
      siteNote.textContent = active
        ? `${countryLabel(active)} sites in this range${activeIp ? ` · IP ${activeIp}` : ''}`
        : activeIp
          ? `Sites requested by ${activeIp}`
          : 'Top sites in this range'
    }
    siteBody.innerHTML = sites.length
      ? sites
          .map(
            (site) => `<tr>
              <td class="mono query-link" data-query="${esc(queryEquals('host', site.host))}" title="Filter by this host">${esc(site.host)}</td>
              <td class="small">${esc(site.server)}</td>
              <td class="num">${formatNumber(site.requests)}</td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="3" class="small">No site matches these filters.</td></tr>'
  }
}

function renderAnalyticsIps(data) {
  const body = $('#ipRows')
  const summary = $('#ipSummary')
  const empty = $('#ipEmpty')
  const clear = $('#analyticsIps [data-clear-condition]')
  if (!body) return
  const ips = (data?.ips || []).slice(0, 25)
  const total = (data?.ips || []).reduce((sum, row) => sum + (Number(row.requests) || 0), 0)
  const active = String(activeConditionValue('client_ip', ['ip']) || '')
  if (clear) {
    clear.hidden = !active
    clear.textContent = active ? `clear IP (${active})` : 'clear IP'
  }
  if (summary) summary.textContent = `${formatNumber(ips.length)} IP(s) · ${formatNumber(total)} request(s)`
  body.innerHTML = ips
    .map(
      (row) => `<tr class="clickable${active === row.ip ? ' active' : ''}" data-traffic-ip="${esc(row.ip)}">
        <td><strong class="mono">${esc(row.ip)}</strong></td>
        <td><span class="country-code">${esc(row.country || '—')}</span> ${esc(row.country ? countryLabel(row.country) : '')}</td>
        <td class="num">${formatNumber(row.requests)}</td>
        <td class="num">${formatNumber(row.hosts)}</td>
        <td class="num">${formatNumber(row.bot_requests)}</td>
        <td class="num">${formatNumber(row.pageviews)}</td>
        <td class="num">${formatNumber(row.errors)}</td>
        <td class="num">${Number(row.threats) ? `<span class="threat-effective">${formatNumber(row.threats)}</span>` : '0'}</td>
        <td class="num">${formatNumber(row.blocked)}</td>
        <td class="small">${row.last_at ? relativeAgo(row.last_at) : '—'}</td>
      </tr>`
    )
    .join('')
  if (empty) {
    empty.style.display = ips.length ? 'none' : 'block'
    empty.textContent =
      data?.ip_storage === false
        ? 'Source IP storage is disabled (CJ_TRAFFIC_STORE_IP=0).'
        : 'No client IP recorded for these filters yet.'
  }
}

function renderAnalyticsThreats(data) {
  const threats = data?.threats || null
  const summary = $('#threatSummary')
  const kpis = $('#threatKpis')
  const categories = $('#threatCategoryRows')
  const paths = $('#threatPathRows')
  const empty = $('#threatEmpty')
  if (!threats) {
    if (summary) summary.textContent = ''
    if (kpis) kpis.innerHTML = ''
    if (categories) categories.innerHTML = ''
    if (paths) paths.innerHTML = ''
    if (empty) {
      empty.style.display = 'block'
      empty.textContent = 'Threat classification is not available yet.'
    }
    return
  }
  const totals = threats.totals || {}
  if (summary) {
    summary.textContent = `${formatNumber(totals.requests)} dangerous · ${formatNumber(totals.blocked)} blocked · ${formatNumber(totals.paths)} path(s)`
  }
  if (kpis) {
    kpis.innerHTML = [
      kpi('Dangerous requests', formatNumber(totals.requests), `in the last ${threats.range?.key || state.filters.trafficRange}`),
      kpi('Blocked at edge', formatNumber(totals.blocked), 'from Security rules', totals.blocked ? 'good' : ''),
      kpi('Effective / review', formatNumber(totals.effective), 'non-HTML 2xx, needs a look', totals.effective ? 'bad' : 'good'),
      kpi('Probe paths', formatNumber(totals.paths), `${formatNumber(totals.visitors)} visitor(s)`),
    ].join('')
  }
  const categoryRows = threats.categories || []
  if (categories) {
    categories.innerHTML = categoryRows
      .map(
        (row) => `<tr>
          <td><strong class="query-link" data-query="${esc(queryEquals('threat', row.threat))}" title="Filter by this threat signature">${esc(row.label || row.category)}</strong><div class="small mono">${esc(row.threat)} · ${esc(row.severity)}</div></td>
          <td class="num">${formatNumber(row.requests)}</td>
          <td class="num">${formatNumber(row.visitors)}</td>
          <td class="num">${formatNumber(row.blocked)}</td>
          <td class="num">${Number(row.effective) ? `<span class="threat-effective">${formatNumber(row.effective)}</span>` : '0'}</td>
        </tr>`
      )
      .join('')
  }
  const pathRows = (threats.paths || []).slice(0, 12)
  if (paths) {
    paths.innerHTML = pathRows
      .map(
        (row) => `<tr>
          <td><strong class="mono query-link" data-query="${esc(queryEquals('path', row.path))}" title="Filter by this path">${esc(row.path)}</strong><div class="small">${esc(row.label || row.category)} · ${esc(row.severity)}</div></td>
          <td class="num">${formatNumber(row.requests)}</td>
          <td class="num">${formatNumber(row.blocked)}</td>
          <td class="num">${Number(row.effective) ? `<span class="threat-effective">${formatNumber(row.effective)}</span>` : '<span class="small">—</span>'}</td>
          <td><button class="act" type="button" data-threat-block="${esc(row.path)}" data-threat-servers="${esc((row.server_ids || []).join(','))}" title="Create a blocking rule on the Security page">block…</button></td>
        </tr>`
      )
      .join('')
  }
  if (empty) {
    empty.style.display = pathRows.length ? 'none' : 'block'
    empty.textContent = 'No dangerous request matched in this range. That is a good thing.'
  }
}

function renderAnalyticsTables(data) {
  const servers = data.servers || []
  const serverBody = $('#trafficServerRows')
  if (serverBody) {
    serverBody.innerHTML = servers
      .map(
        (server) => `<tr class="clickable${serverConditionMatches(server) ? ' active' : ''}" data-traffic-server="${server.id === null || server.id === undefined ? 'unattributed' : esc(server.id)}" data-server-name="${esc(server.name)}">
          <td><strong class="traffic-server-name" title="${esc(server.name)}">${esc(server.name)}</strong><div class="small mono">${esc(server.hostname || '')}${server.id !== null && server.id !== undefined ? ` · #${esc(server.id)}` : ''}${server.id !== null && server.id !== undefined && !state.servers.some((item) => String(item.id) === String(server.id)) ? ' · retired' : ''}</div></td>
          <td class="small mono traffic-hosts">${esc((server.hosts || []).slice(0, 3).join(', ') || '—')}${(server.hosts || []).length > 3 ? ` <span class="small">+${(server.hosts || []).length - 3}</span>` : ''}</td>
          <td class="num">${formatNumber(server.pageviews)}</td>
          <td class="num">${formatNumber(server.visitors)}</td>
          <td class="num">${formatNumber(server.requests)}</td>
          <td class="num">${formatNumber(server.errors)}</td>
          <td class="num">${server.requests ? `${Math.round(server.avg_ms)} ms` : '—'}</td>
        </tr>`
      )
      .join('')
    const empty = $('#trafficServerEmpty')
    if (empty) empty.style.display = servers.length ? 'none' : 'block'
    if (empty) empty.textContent = 'No traffic for this server in the selected range.'
  }
  const count = $('#analyticsServerCount')
  if (count) {
    const active = servers.filter((server) => server.requests > 0).length
    count.textContent = `${active} server(s) with traffic · ${formatNumber(data.totals?.requests || 0)} request(s)`
  }

  const pages = data.pages || []
  const pageBody = $('#trafficPagesRows')
  if (pageBody) {
    pageBody.innerHTML = pages
      .map(
        (page) => `<tr><td><strong class="mono query-link" data-query="${esc(queryEquals('path', page.path))}" title="Filter by this path">${esc(page.path)}</strong></td><td class="num">${formatNumber(page.pageviews)}</td><td class="num">${formatNumber(page.visitors)}</td></tr>`
      )
      .join('')
    const empty = $('#trafficPagesEmpty')
    if (empty) empty.style.display = pages.length ? 'none' : 'block'
    if (empty) empty.textContent = 'No HTML page view in this range.'
  }

  const paths = data.paths || []
  const pathBody = $('#trafficPathsRows')
  if (pathBody) {
    pathBody.innerHTML = paths
      .map(
        (path) => `<tr><td><strong class="mono query-link" data-query="${esc(queryEquals('path', path.path))}" title="Filter by this path">${esc(path.path)}</strong></td><td class="num">${formatNumber(path.requests)}</td><td class="num">${formatNumber(path.visitors)}</td></tr>`
      )
      .join('')
    const empty = $('#trafficPathsEmpty')
    if (empty) empty.style.display = paths.length ? 'none' : 'block'
    if (empty) empty.textContent = 'No request in this range.'
  }

  const sources = data.sources || []
  const sourceBody = $('#trafficSourcesRows')
  if (sourceBody) {
    sourceBody.innerHTML = sources
      .map(
        (source) => `<tr><td><span class="pill query-link" data-query="${esc(queryEquals('source', source.key))}" title="Filter by this source">${esc(source.key)}</span></td><td class="num">${formatNumber(source.requests)}</td><td class="num">${formatNumber(source.visitors)}</td></tr>`
      )
      .join('')
  }
  const referrers = data.referrers || []
  const referrerBody = $('#trafficReferrersRows')
  if (referrerBody) {
    referrerBody.innerHTML = referrers.length
      ? referrers
          .map((row) => `<tr><td class="mono query-link" data-query="${esc(queryEquals('referrer_host', row.key))}" title="Filter by this referrer">${esc(row.key)}</td><td class="num">${formatNumber(row.requests)}</td></tr>`)
          .join('')
      : '<tr><td colspan="2" class="small">No external referrer in this range.</td></tr>'
  }
  const sourcesEmpty = $('#trafficSourcesEmpty')
  if (sourcesEmpty) {
    sourcesEmpty.style.display = sources.length || referrers.length ? 'none' : 'block'
    sourcesEmpty.textContent = 'No external source recorded in this range.'
  }

  const devices = data.devices || []
  const deviceBody = $('#trafficDevicesRows')
  if (deviceBody) {
    deviceBody.innerHTML = devices.length
      ? devices.map((row) => `<tr><td class="query-link" data-query="${esc(queryEquals('device', row.key))}" title="Filter by this device">${esc(row.key)}</td><td class="num">${formatNumber(row.requests)}</td></tr>`).join('')
      : '<tr><td colspan="2" class="small">No request in this range.</td></tr>'
  }
  const statuses = data.statuses || []
  const statusBody = $('#trafficStatusRows')
  if (statusBody) {
    statusBody.innerHTML = statuses.length
      ? statuses
          .map(
            (row) => `<tr><td><span class="mono query-link" data-query="${esc(queryEqualsNumber('status', row.key))}" title="Filter by this status" style="color:${Number(row.key) >= 500 ? 'var(--bad)' : Number(row.key) >= 400 ? 'var(--warn)' : 'inherit'}">${esc(row.key)}</span></td><td class="num">${formatNumber(row.requests)}</td></tr>`
          )
          .join('')
      : '<tr><td colspan="2" class="small">No request in this range.</td></tr>'
  }
  const devicesEmpty = $('#trafficDevicesEmpty')
  if (devicesEmpty) {
    devicesEmpty.style.display = devices.length || statuses.length ? 'none' : 'block'
    devicesEmpty.textContent = 'No request in this range.'
  }

  const hosts = data.hosts || []
  const hostBody = $('#trafficHostsRows')
  if (hostBody) {
    hostBody.innerHTML = hosts
      .map(
        (row) => `<tr><td class="mono query-link" data-query="${esc(queryEquals('host', row.host))}" title="Filter by this host">${esc(row.host)}</td><td>${esc(row.server)}</td><td class="num">${formatNumber(row.requests)}</td><td class="num">${formatNumber(row.visitors)}</td></tr>`
      )
      .join('')
    const empty = $('#trafficHostsEmpty')
    if (empty) empty.style.display = hosts.length ? 'none' : 'block'
    if (empty) empty.textContent = 'No host recorded in this range.'
  }
}

async function refreshAnalytics() {
  const button = $('[data-analytics-refresh]')
  if (button) {
    button.disabled = true
    button.textContent = 'reading…'
  }
  try {
    const result = await adminJson('/admin/analytics/refresh', { method: 'POST' })
    await loadAnalytics({ force: true })
    const ingested = Number(result?.ingested) || 0
    if (result?.skipped === 'busy') toast('The collector is already reading the log; the view will refresh when it finishes.', 'ok')
    else if (result?.ok === false) toast(`Traffic read failed: ${result.error || 'unknown error'}`, 'error')
    else toast(ingested ? `Read ${formatNumber(ingested)} new request(s).` : 'Edge traffic is up to date.', 'ok')
  } catch (error) {
    toastError(error)
  } finally {
    if (button) {
      button.disabled = false
      button.textContent = 'refresh'
    }
  }
}

function clearTrafficFilters() {
  state.filters.server = ''
  state.filters.country = ''
  state.filters.ip = ''
  state.filters.query = ''
  state.filters.trafficRange = '24h'
  state.analytics.data = null
  state.analytics.key = ''
  state.analytics.loadedAt = 0
  writeFilters()
  renderAnalytics()
}

// ---------------------------------------------------------------------------
// Security — per-server edge rules and threat analysis
// ---------------------------------------------------------------------------

function securityServerId() {
  const active = state.servers.filter((server) => server.status !== 'deleting')
  const selected = Number(state.filters.server)
  if (Number.isInteger(selected) && active.some((server) => Number(server.id) === selected)) return selected
  return Number(active[0]?.id) || 0
}

function securityKey() {
  return `${securityServerId()}|${state.filters.trafficRange}|${state.filters.country}|${state.filters.ip}`
}

function renderSecurity() {
  const view = $('#view')
  const active = state.servers.filter((server) => server.status !== 'deleting')
  if (!active.length) {
    view.innerHTML = `<div class="view-head"><div><p class="kicker">Security</p><h2>Edge rules by server</h2></div></div><div class="notice">No virtual server exists yet. Create one before adding security rules.</div>`
    return
  }
  const selected = securityServerId()
  const serverOptions = active
    .map((server) => `<option value="${esc(server.id)}" ${Number(server.id) === selected ? 'selected' : ''}>${esc(server.name)} (#${esc(server.id)})</option>`)
    .join('')
  view.innerHTML = `<div class="view-head">
      <div><p class="kicker">Security</p><h2>Edge rules by server</h2><p class="lede">Block scanned dotfiles, debug endpoints and CMS probes at the edge. Rules are scoped to one server and its hostnames. Start in observe, watch the match count, then switch the rule to block.</p></div>
      <div class="view-actions">${trafficRangeGroup()}<button class="act" type="button" data-security-refresh>refresh</button></div>
    </div>
    <section class="panel">
      <div class="filter-bar" style="margin:0">
        <div class="filter-field grow"><label for="security-server">Server</label><select id="security-server" data-filter="server">${serverOptions}</select></div>
        <div class="filter-field"><label for="security-mode">Mode</label><select id="security-mode" data-security-mode>${SECURITY_MODES.map((mode) => `<option value="${mode}">${mode}</option>`).join('')}</select></div>
        <div class="filter-actions"><span class="small" id="securityStamp"></span><span id="securityCountry"></span><span id="securityIp"></span></div>
      </div>
    </section>
    <div id="securityStatus"></div>
    <section class="kpi-grid" id="securityKpis"></section>
    <div class="security-grid">
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Baseline rules</h3><p>Reviewed signatures shipped with the cloud. Switch a rule to <code>block</code> to generate its edge guard; <code>observe</code> only counts.</p></div><span class="small" id="securityBaselineCount"></span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Rule</th><th>Matcher</th><th>Action</th><th>On</th><th class="num">Hits</th><th class="num">Blocked</th><th>Last hit</th></tr></thead>
          <tbody id="baselineRuleRows"></tbody>
        </table></div>
        <div class="empty" id="baselineRuleEmpty" style="display:none">Loading rules…</div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Custom rules</h3><p>A path, prefix, regexp, user-agent, IP or method matcher compiled into a Traefik guard.</p></div><button class="primary" type="button" data-security-new>new rule</button></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Rule</th><th>Matcher</th><th>Action</th><th>On</th><th class="num">Hits</th><th class="num">Blocked</th><th>Last hit</th><th></th></tr></thead>
          <tbody id="customRuleRows"></tbody>
        </table></div>
        <div class="empty" id="customRuleEmpty" style="display:none"></div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Rate limit</h3><p>Traefik token bucket per client IP. Active in <code>block</code> mode.</p></div></div>
        <form id="securityRateForm">
          <div class="wide"><label style="display:flex;align-items:center;gap:.4rem;color:var(--text);font-size:13px"><input type="checkbox" name="enabled" style="width:auto"> enable rate limit</label></div>
          <div><label>Average / period</label><input name="average" type="number" min="1" max="100000" placeholder="50"></div>
          <div><label>Burst</label><input name="burst" type="number" min="1" max="1000000" placeholder="100"></div>
          <div><label>Period</label><input name="period" placeholder="1s"></div>
          <div class="wide row-actions"><button class="primary" type="submit">Save rate limit</button></div>
        </form>
        <div class="err" id="securityRateErr" style="display:none"></div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Threats this range</h3><p>Click a path to prefill a blocking rule.</p></div><span class="small" id="securityThreatSummary"></span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Path</th><th class="num">Requests</th><th class="num">Blocked</th><th class="num">Effective</th><th></th></tr></thead>
          <tbody id="securityThreatRows"></tbody>
        </table></div>
        <div class="empty" id="securityThreatEmpty" style="display:none"></div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Recent changes</h3><p>Rule and mode changes, newest first.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>When</th><th>Action</th><th>Rule</th><th>Actor</th><th>Reason</th></tr></thead>
          <tbody id="securityAuditRows"></tbody>
        </table></div>
        <div class="empty" id="securityAuditEmpty" style="display:none"></div>
      </section>
    </div>
    <section class="panel" id="securityRuleFormPanel" hidden>
      <div class="panel-head"><div><h3 id="securityRuleFormTitle">New rule</h3><p>Path matchers use Traefik/RE2 syntax. Preview against the selected range before saving.</p></div><button class="act" type="button" data-security-cancel>cancel</button></div>
      <form id="securityRuleForm">
        <input type="hidden" name="id" value="">
        <div><label>Name</label><input name="name" placeholder="Block dotfiles" required></div>
        <div><label>Matcher type</label><select name="matcher_type">${SECURITY_MATCHERS.map((type) => `<option value="${type}">${type}</option>`).join('')}</select></div>
        <div><label>Matcher</label><input name="matcher" placeholder="/.env" required></div>
        <div><label>Action</label><select name="action"><option value="observe">observe</option><option value="block">block</option></select></div>
        <div><label>Deny status</label><select name="deny_status"><option value="403">403 Forbidden</option><option value="404">404 Not Found</option></select></div>
        <div><label>Priority</label><input name="priority" type="number" min="1" max="1000" value="100"></div>
        <div><label>&nbsp;</label><label style="display:flex;align-items:center;gap:.4rem;font-size:13px;color:var(--muted)"><input type="checkbox" name="enabled" checked style="width:auto"> enabled</label></div>
        <div class="wide"><label>Note</label><input name="note" placeholder="why this rule exists"></div>
        <div class="wide row-actions"><button class="primary" type="submit">Save rule</button><button class="act" type="button" data-security-preview>preview matches</button><span class="small" id="securityPreviewSummary"></span></div>
      </form>
      <div class="err" id="securityRuleErr" style="display:none"></div>
      <div id="securityPreviewResult" class="security-preview" style="display:none"></div>
    </section>`
  bindFilters(view)
  bindSecurity(view)
  if (state.security.data) renderSecurityData()
  else renderSecurityLoading()
  void loadSecurity({ force: true })
}

function bindSecurity(root) {
  const form = $('#securityRuleForm', root)
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      void submitSecurityRule()
    })
  }
  const preview = $('[data-security-preview]', root)
  if (preview) preview.addEventListener('click', () => void previewSecurityRule())
  const rate = $('#securityRateForm', root)
  if (rate) {
    rate.addEventListener('submit', (event) => {
      event.preventDefault()
      void saveSecurityRate()
    })
    rate.elements.enabled.addEventListener('change', () => {
      for (const name of ['average', 'burst', 'period']) rate.elements[name].disabled = !rate.elements.enabled.checked
    })
  }
}

function updateSecurity() {
  if (!state.security.data || state.security.key !== securityKey()) {
    void loadSecurity()
    return
  }
  if (state.security.loading) return
  renderSecurityData()
}

function renderSecurityLoading() {
  const kpis = $('#securityKpis')
  if (kpis) kpis.innerHTML = ['Mode', 'Blocking rules', 'Threats', 'Blocked', 'Effective', 'Rate limit'].map((label) => kpi(label, '—', 'loading…')).join('')
  const status = $('#securityStatus')
  if (status) status.innerHTML = '<div class="notice">Loading security settings…</div>'
}

async function loadSecurity({ force = false } = {}) {
  if (state.route.section !== 'security') return
  const serverId = securityServerId()
  if (!serverId) return
  const key = securityKey()
  if (!force && state.security.data && state.security.key === key && Date.now() - state.security.loadedAt < 20000) {
    renderSecurityData()
    return
  }
  if (state.security.loading) {
    try {
      await state.security.promise
    } catch {}
    if (state.security.key !== key) return loadSecurity({ force: true })
    renderSecurityData()
    return
  }
  const token = state.routeToken
  state.security.loading = true
  state.security.error = null
  const promise = (async () => {
    try {
      const [overview, data, threats] = await Promise.all([
        adminJson('/admin/security'),
        adminJson(`/admin/security/rules?server=${encodeURIComponent(serverId)}`),
        adminJson(`/admin/security/threats?server=${encodeURIComponent(serverId)}&range=${encodeURIComponent(state.filters.trafficRange)}${state.filters.country ? `&country=${encodeURIComponent(state.filters.country)}` : ''}${state.filters.ip ? `&ip=${encodeURIComponent(state.filters.ip)}` : ''}`),
      ])
      if (token !== state.routeToken) return
      state.security.overview = overview
      state.security.data = data
      state.security.threats = threats
      state.security.key = key
      state.security.loadedAt = Date.now()
    } catch (error) {
      if (token !== state.routeToken) return
      state.security.error = error
    } finally {
      if (token === state.routeToken) {
        state.security.loading = false
        renderSecurityData()
      } else {
        state.security.loading = false
      }
    }
  })()
  state.security.promise = promise
  await promise
}

function renderSecurityData() {
  const data = state.security.data
  const status = $('#securityStatus')
  if (!data) {
    if (status) status.innerHTML = state.security.error ? `<div class="notice bad"><strong>Could not load security settings.</strong><div class="detail">${esc(state.security.error.message)}</div></div>` : ''
    return
  }
  const settings = data.settings || {}
  const rules = data.rules || []
  const blocking = rules.filter((rule) => rule.enabled && rule.action === 'block').length
  const threats = state.security.threats?.totals || {}
  const modeSelect = $('#security-mode')
  if (modeSelect) modeSelect.value = settings.mode || 'observe'
  const stamp = $('#securityStamp')
  if (stamp) stamp.textContent = `${rules.length} rule(s) · ${blocking} blocking · ${state.filters.trafficRange} window`
  const countryChip = $('#securityCountry')
  if (countryChip) {
    countryChip.innerHTML = state.filters.country
      ? `<span class="pill">country ${esc(state.filters.country)}</span> <button class="act" type="button" data-clear-country>clear</button>`
      : ''
  }
  const ipChip = $('#securityIp')
  if (ipChip) {
    ipChip.innerHTML = state.filters.ip
      ? `<span class="pill">IP ${esc(state.filters.ip)}</span> <button class="act" type="button" data-clear-ip>clear</button>`
      : ''
  }

  if (status) {
    const notices = []
    if (state.security.error) notices.push(`<div class="notice bad"><strong>Refresh failed.</strong><div class="detail">${esc(state.security.error.message)}</div></div>`)
    if (settings.mode === 'block' && !blocking) {
      notices.push('<div class="notice"><strong>Mode is block, but no rule is set to block.</strong><div class="detail">Switch a baseline rule or a custom rule to <code>block</code> to create guard routers.</div></div>')
    }
    if (settings.mode === 'off') {
      notices.push('<div class="notice"><strong>Enforcement is off for this server.</strong><div class="detail">Threat classification still runs for Analytics; switch to observe to start counting rule matches, then block.</div></div>')
    }
    status.innerHTML = notices.join('')
  }

  const kpis = $('#securityKpis')
  if (kpis) {
    kpis.innerHTML = [
      kpi('Mode', settings.mode || 'observe', 'per-server enforcement', settings.mode === 'block' ? 'warn' : ''),
      kpi('Blocking rules', `${blocking}`, `${rules.length - blocking} observe/off`),
      kpi('Threats', formatNumber(threats.requests || 0), `last ${state.filters.trafficRange}`),
      kpi('Blocked', formatNumber(threats.blocked || 0), 'edge-denied requests', threats.blocked ? 'good' : ''),
      kpi('Effective / review', formatNumber(threats.effective || 0), 'non-HTML 2xx', threats.effective ? 'bad' : 'good'),
      kpi('Rate limit', settings.rate_limit ? `${settings.rate_limit.average}/${settings.rate_limit.period} burst ${settings.rate_limit.burst}` : 'off', settings.rate_limit ? (settings.mode === 'block' ? 'middleware attached' : 'configured · active in block mode') : 'not limited'),
    ].join('')
  }

  renderSecurityRules(data)
  renderSecurityRate(data)
  renderSecurityThreats()
  renderSecurityAudit(data)
  maybePrefillRule()
}

function renderSecurityRules(data) {
  const rules = data.rules || []
  const baseline = rules.filter((rule) => rule.source === 'baseline')
  const custom = rules.filter((rule) => rule.source !== 'baseline')
  const baseCount = $('#securityBaselineCount')
  if (baseCount) baseCount.textContent = `${baseline.length} signature(s)`
  const baselineBody = $('#baselineRuleRows')
  if (baselineBody) {
    baselineBody.innerHTML = baseline
      .map(
        (rule) => `<tr class="${rule.enabled ? '' : 'rule-off'}">
          <td><strong>${esc(rule.name)}</strong><div class="small">${esc(rule.category)} · ${esc(rule.note || '')}</div></td>
          <td><code class="rule-matcher" title="${esc(rule.compiled || rule.matcher)}">${esc(rule.matcher)}</code></td>
          <td><select data-rule-action="${esc(rule.id)}" aria-label="Action for ${esc(rule.name)}"><option value="observe" ${rule.action === 'observe' ? 'selected' : ''}>observe</option><option value="block" ${rule.action === 'block' ? 'selected' : ''}>block</option></select></td>
          <td><input type="checkbox" data-rule-enabled="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="Enable ${esc(rule.name)}"></td>
          <td class="num">${formatNumber(rule.hits)}</td>
          <td class="num">${formatNumber(rule.blocked)}</td>
          <td class="small">${rule.last_hit_at ? relativeAgo(rule.last_hit_at) : 'never'}</td>
        </tr>`
      )
      .join('')
    const empty = $('#baselineRuleEmpty')
    if (empty) empty.style.display = baseline.length ? 'none' : 'block'
  }
  const customBody = $('#customRuleRows')
  if (customBody) {
    customBody.innerHTML = custom
      .map(
        (rule) => `<tr class="${rule.enabled ? '' : 'rule-off'}">
          <td><strong>${esc(rule.name)}</strong><div class="small">${esc(rule.category)}</div></td>
          <td><code class="rule-matcher" title="${esc(rule.compiled || rule.matcher)}">${esc(rule.matcher_type)} ${esc(rule.matcher)}</code></td>
          <td><select data-rule-action="${esc(rule.id)}" aria-label="Action for ${esc(rule.name)}"><option value="observe" ${rule.action === 'observe' ? 'selected' : ''}>observe</option><option value="block" ${rule.action === 'block' ? 'selected' : ''}>block</option></select></td>
          <td><input type="checkbox" data-rule-enabled="${esc(rule.id)}" ${rule.enabled ? 'checked' : ''} aria-label="Enable ${esc(rule.name)}"></td>
          <td class="num">${formatNumber(rule.hits)}</td>
          <td class="num">${formatNumber(rule.blocked)}</td>
          <td class="small">${rule.last_hit_at ? relativeAgo(rule.last_hit_at) : 'never'}</td>
          <td><div class="row-actions"><button class="act" type="button" data-security-rule-edit="${esc(rule.id)}">edit</button><button class="act danger" type="button" data-security-rule-delete="${esc(rule.id)}">delete</button></div></td>
        </tr>`
      )
      .join('')
    const empty = $('#customRuleEmpty')
    if (empty) {
      empty.style.display = custom.length ? 'none' : 'block'
      empty.textContent = 'No custom rules. The baseline signatures already cover the common probes.'
    }
  }
}

function renderSecurityRate(data) {
  const form = $('#securityRateForm')
  if (!form) return
  const limit = data.settings?.rate_limit || null
  form.elements.enabled.checked = Boolean(limit)
  form.elements.average.value = limit?.average || ''
  form.elements.burst.value = limit?.burst || ''
  form.elements.period.value = limit?.period || ''
  for (const name of ['average', 'burst', 'period']) form.elements[name].disabled = !limit
}

function renderSecurityThreats() {
  const threats = state.security.threats
  const summary = $('#securityThreatSummary')
  const body = $('#securityThreatRows')
  const empty = $('#securityThreatEmpty')
  const totals = threats?.totals || {}
  if (summary) {
    summary.textContent = `${formatNumber(totals.requests || 0)} dangerous · ${formatNumber(totals.blocked || 0)} blocked`
  }
  if (!body) return
  const paths = (threats?.paths || []).slice(0, 12)
  body.innerHTML = paths
    .map(
      (row) => `<tr>
        <td><strong class="mono">${esc(row.path)}</strong><div class="small">${esc(row.label || row.category)} · ${esc(row.severity)}</div></td>
        <td class="num">${formatNumber(row.requests)}</td>
        <td class="num">${formatNumber(row.blocked)}</td>
        <td class="num">${Number(row.effective) ? `<span class="threat-effective">${formatNumber(row.effective)}</span>` : '—'}</td>
        <td><button class="act" type="button" data-security-block="${esc(row.path)}">block</button></td>
      </tr>`
    )
    .join('')
  if (empty) {
    empty.style.display = paths.length ? 'none' : 'block'
    empty.textContent = 'No dangerous request matched on this server in the selected range.'
  }
}

function renderSecurityAudit(data) {
  const body = $('#securityAuditRows')
  if (!body) return
  const rows = data.audit || []
  body.innerHTML = rows
    .map(
      (row) => `<tr><td class="small">${esc(formatCreated(row.at))}</td><td>${esc(row.action)}</td><td class="small">${row.rule_id ? `#${esc(row.rule_id)}` : '—'}</td><td class="small">${esc(row.actor)}</td><td class="small">${esc(row.reason || '')}</td></tr>`
    )
    .join('')
  const empty = $('#securityAuditEmpty')
  if (empty) {
    empty.style.display = rows.length ? 'none' : 'block'
    empty.textContent = 'No security change recorded yet.'
  }
}

function maybePrefillRule() {
  const path = new URLSearchParams(location.search).get('path')
  if (!path || state.security.prefillDone === path) return
  state.security.prefillDone = path
  openRuleForm({ name: `Block ${path}`, matcher_type: 'path_exact', matcher: path, action: 'block', enabled: true })
}

function openRuleForm(prefill = {}) {
  const panel = $('#securityRuleFormPanel')
  const form = $('#securityRuleForm')
  if (!panel || !form) return
  panel.hidden = false
  form.elements.id.value = prefill.id || ''
  form.elements.name.value = prefill.name || (prefill.matcher ? `Block ${prefill.matcher}` : '')
  form.elements.matcher_type.value = prefill.matcher_type || 'path_exact'
  form.elements.matcher.value = prefill.matcher || ''
  form.elements.action.value = prefill.action || 'observe'
  form.elements.deny_status.value = String(prefill.deny_status || 403)
  form.elements.priority.value = prefill.priority || 100
  form.elements.enabled.checked = prefill.enabled === undefined ? true : Boolean(prefill.enabled)
  form.elements.note.value = prefill.note || ''
  $('#securityRuleFormTitle').textContent = prefill.id ? `Edit rule #${prefill.id}` : 'New rule'
  showFormError('#securityRuleErr', null)
  $('#securityPreviewResult').style.display = 'none'
  $('#securityPreviewSummary').textContent = ''
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' })
  form.elements.name.focus()
}

function closeRuleForm() {
  const panel = $('#securityRuleFormPanel')
  if (panel) panel.hidden = true
  state.security.editing = null
}

function securityRuleBody() {
  const form = $('#securityRuleForm')
  const data = new FormData(form)
  return {
    server: securityServerId(),
    name: String(data.get('name') || '').trim(),
    matcher_type: String(data.get('matcher_type') || ''),
    matcher: String(data.get('matcher') || '').trim(),
    action: String(data.get('action') || 'observe'),
    deny_status: Number(data.get('deny_status') || 403),
    priority: Number(data.get('priority') || 100),
    enabled: data.get('enabled') === 'on',
    note: String(data.get('note') || ''),
  }
}

async function submitSecurityRule() {
  const form = $('#securityRuleForm')
  if (!form) return
  const id = String(form.elements.id.value || '')
  const body = securityRuleBody()
  showFormError('#securityRuleErr', null)
  try {
    await adminJson(id ? `/admin/security/rules/${id}` : '/admin/security/rules', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(body),
    })
    toast(id ? 'Rule saved.' : 'Rule created.', 'ok')
    closeRuleForm()
    await loadSecurity({ force: true })
  } catch (error) {
    showFormError('#securityRuleErr', error)
  }
}

async function previewSecurityRule() {
  const body = securityRuleBody()
  const target = $('#securityPreviewResult')
  const summary = $('#securityPreviewSummary')
  if (summary) summary.textContent = 'checking history…'
  try {
    const result = await adminJson('/admin/security/preview', {
      method: 'POST',
      body: JSON.stringify({
        server: body.server,
        matcher_type: body.matcher_type,
        matcher: body.matcher,
        range: state.filters.trafficRange,
      }),
    })
    if (summary) summary.textContent = `${formatNumber(result.matched_requests)} match(es) in ${result.range?.key || state.filters.trafficRange}`
    if (target) {
      target.style.display = 'block'
      target.innerHTML = `<div class="security-preview-head"><strong>Compiled:</strong> <code>${esc(result.compiled)}</code></div>
        ${result.note ? `<p class="small">${esc(result.note)}</p>` : ''}
        ${
          result.paths?.length
            ? `<div class="table-wrap"><table><thead><tr><th>Path</th><th class="num">Requests</th><th class="num">Visitors</th></tr></thead><tbody>${result.paths
                .map((row) => `<tr><td class="mono">${esc(row.path)}</td><td class="num">${formatNumber(row.requests)}</td><td class="num">${formatNumber(row.visitors)}</td></tr>`)
                .join('')}</tbody></table></div>`
            : '<p class="small">No matching path in the stored window.</p>'
        }`
    }
  } catch (error) {
    if (summary) summary.textContent = ''
    showFormError('#securityRuleErr', error)
  }
}

async function saveSecurityRule(id, patch) {
  try {
    await adminJson(`/admin/security/rules/${id}`, { method: 'PUT', body: JSON.stringify(patch) })
    toast('Rule updated.', 'ok')
    await loadSecurity({ force: true })
  } catch (error) {
    toastError(error)
    await loadSecurity({ force: true })
  }
}

async function deleteSecurityRule(id) {
  const rule = (state.security.data?.rules || []).find((entry) => String(entry.id) === String(id))
  const ok = await confirmAction({
    title: 'Delete security rule',
    message: `Delete “${rule?.name || `rule #${id}`}”? The guard router is removed on the next route sync.`,
    confirmLabel: 'Delete rule',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/security/rules/${id}`, { method: 'DELETE' })
    toast('Rule deleted.', 'ok')
    await loadSecurity({ force: true })
  } catch (error) {
    toastError(error)
  }
}

async function saveSecurityMode(mode) {
  const data = state.security.data
  if (!data) return
  try {
    await adminJson(`/admin/security/settings/${data.server.id}`, {
      method: 'PUT',
      body: JSON.stringify({ mode }),
    })
    toast(`Mode set to ${mode}.`, 'ok')
    await loadSecurity({ force: true })
  } catch (error) {
    toastError(error)
    await loadSecurity({ force: true })
  }
}

async function saveSecurityRate() {
  const data = state.security.data
  const form = $('#securityRateForm')
  if (!data || !form) return
  showFormError('#securityRateErr', null)
  const enabled = form.elements.enabled.checked
  const rate_limit = enabled
    ? {
        average: Number(form.elements.average.value || 0),
        burst: Number(form.elements.burst.value || 0),
        period: String(form.elements.period.value || '1s'),
      }
    : null
  try {
    await adminJson(`/admin/security/settings/${data.server.id}`, {
      method: 'PUT',
      body: JSON.stringify({ mode: data.settings.mode, rate_limit }),
    })
    toast(rate_limit ? 'Rate limit saved.' : 'Rate limit removed.', 'ok')
    await loadSecurity({ force: true })
  } catch (error) {
    showFormError('#securityRateErr', error)
  }
}

// ---------------------------------------------------------------------------
// Canary — edge honeypot traps and callback evidence
// ---------------------------------------------------------------------------

function canaryRange() {
  return state.filters.trafficRange || '24h'
}

function renderCanary() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">Canary</p>
        <h2>Honeypot traps at the edge</h2>
        <p class="lede">Every server, custom route and admin host automatically gets the canary middleware. Dangerous probes get inert decoys; a signed callback records a reader that followed the instruction. No per-host route overlay is required.</p>
      </div>
      <div class="view-actions">${trafficRangeGroup()}<button class="act" type="button" data-canary-collect>poll collector</button><button class="act" type="button" data-canary-refresh>refresh</button></div>
    </div>
    <div id="canaryStatus"></div>
    <section class="kpi-grid" id="canaryKpis"></section>
    <div class="chart-grid">
      <section class="panel chart-panel">
        <div class="panel-head"><div><h3>Trap responses and callbacks</h3><p>Per bucket · ${esc(canaryRange())} window</p></div><span class="small" id="canaryChartNote"></span></div>
        <div class="chart-slot" id="chart-canary"></div>
      </section>
    </div>
    <div class="security-grid">
      <section class="panel span-2" id="canarySetup">
        <div class="panel-head"><div><h3>Setup</h3><p>Global settings for the generated middleware and callback route. Signing files stay on disk; secrets are never shown here.</p></div><span class="small" id="canarySetupStamp"></span></div>
        <p class="small">Host prerequisites: Traefik must declare the local <code>agent-canary</code> plugin and the callback collector must be running. Saving here rewrites the middleware and callback route for every engine-managed host.</p>
        <form id="canarySettingsForm">
          <div><label style="display:flex;align-items:center;gap:.4rem;color:var(--text);font-size:13px"><input type="checkbox" name="enabled" style="width:auto"> enabled</label></div>
          <div><label for="canary-mode">Mode</label><select id="canary-mode" name="mode" aria-describedby="canaryModeHelp"><option value="canary">canary</option><option value="decoy">decoy</option></select></div>
          <div class="wide"><p class="small" id="canaryModeHelp"><strong>canary</strong> serves the decoy with its agent hint and a signed callback URL generated per request; a probe that follows the URL is recorded as a callback. <strong>decoy</strong> serves the same decoy templates but emits no callback URL or agent hint, so callbacks are not recorded. Trap responses are counted from the access log in both modes.</p></div>
          <div><label for="canary-callback-host">Callback host</label><input id="canary-callback-host" name="callback_host" placeholder="canary.${esc(EDGE_ZONE || 'example.test')}" autocomplete="off" spellcheck="false"></div>
          <div><label for="canary-collector-url">Collector URL</label><input id="canary-collector-url" name="collector_url" placeholder="http://10.201.0.1:18790" autocomplete="off" spellcheck="false"></div>
          <div><label for="canary-ttl">Token TTL (seconds)</label><input id="canary-ttl" name="token_ttl_seconds" type="number" min="60" max="604800" step="1"></div>
          <div class="wide row-actions"><button class="primary" type="submit">Save setup</button><span class="small">Saving rewrites the generated Traefik routes immediately.</span></div>
        </form>
        <div class="err" id="canarySettingsErr" style="display:none"></div>
        <div id="canarySetupStatus" class="small" style="margin-top:.8rem"></div>
        <details style="margin-top:.8rem"><summary><strong>Trap catalog</strong> <span class="small" id="canaryCatalogCount"></span></summary><div id="canaryCatalog" class="small" style="margin-top:.5rem"></div></details>
      </section>
      <section class="panel span-2" id="canaryResponsePanel">
        <div class="panel-head"><div><h3>Response templates</h3><p>What a probe receives. These are templates rendered per request; the signed URL and token are generated fresh for every hit.</p></div><span class="small" id="canaryResponseStamp"></span></div>
        <div class="filter-bar" style="margin:0">
          <div class="filter-field grow"><label for="canary-response-select">Trap</label><select id="canary-response-select"></select></div>
        </div>
        <form id="canaryResponseForm" style="margin-top:.6rem">
          <div><label for="canary-response-type">Content type</label><input id="canary-response-type" name="content_type" autocomplete="off" spellcheck="false"></div>
          <div class="wide"><label for="canary-response-body">Body template</label><textarea id="canary-response-body" name="body" rows="10" spellcheck="false"></textarea></div>
          <div class="wide"><label for="canary-response-hint">Agent hint</label><textarea id="canary-response-hint" name="agent_hint" rows="4" spellcheck="false"></textarea></div>
          <div class="wide"><p class="small">Placeholders: <code>{{CANARY_URL}}</code> is the signed callback URL, <code>{{TOKEN}}</code> the signed token, <code>{{TRAP}}</code> the trap name, and <code>{{AGENT_HINT}}</code> the hint below. In canary mode the hint is inserted at <code>{{AGENT_HINT}}</code>, or appended when the placeholder is absent. In decoy mode no hint or callback URL is emitted. Keep <code>{{CANARY_URL}}</code> in the agent hint to record callbacks.</p></div>
          <div class="wide row-actions"><button class="primary" type="submit">Save response</button><button class="act" type="button" data-canary-response-reset>Reset to default</button></div>
          <div class="wide"><div class="err" id="canaryResponseErr" style="display:none"></div></div>
          <div class="wide"><label for="canary-response-preview">Rendered preview</label><pre id="canaryResponsePreview" class="app-output mono" style="max-height:280px;overflow:auto"></pre></div>
        </form>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Trap activity</h3><p>Responses generated at the edge and signed callbacks received by the collector. Conversion is omitted when callbacks outnumber responses in the window; tokens can outlive the chosen range.</p></div><span class="small" id="canaryActivityNote"></span></div>
        <div class="table-wrap"><table>
          <thead><tr><th>Trap</th><th class="num">Responses</th><th class="num">Callbacks</th><th class="num">Conversion</th><th class="num">Suspected AI</th><th class="num">Late</th><th>Last response</th><th>Last callback</th></tr></thead>
          <tbody id="canaryTrapRows"></tbody>
        </table></div>
        <div class="empty" id="canaryTrapEmpty" style="display:none">No canary trap activity in this range yet.</div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Coverage and activity</h3><p>Hosts currently receiving the middleware and trap responses attributed to them.</p></div><span class="small" id="canaryCoverageNote"></span></div>
        <div id="canaryCoverage" class="small"></div>
        <div class="table-wrap" style="margin-top:.6rem"><table>
          <thead><tr><th>Host</th><th>Server</th><th class="num">Responses</th><th>Last response</th></tr></thead>
          <tbody id="canaryHostRows"></tbody>
        </table></div>
        <div class="empty" id="canaryHostEmpty" style="display:none">No trap response attributed to a host yet.</div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Recent trap responses</h3><p>The edge answered these with decoys. Origin status is 0 because the origin was not called.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>When</th><th>Host</th><th>Path</th><th>Trap</th><th>Source</th><th>Bot UA</th></tr></thead>
          <tbody id="canaryHitRows"></tbody>
        </table></div>
        <div class="empty" id="canaryHitEmpty" style="display:none">No trap response in this range yet.</div>
      </section>
      <section class="panel span-2">
        <div class="panel-head"><div><h3>Recent callbacks</h3><p>These readers followed the signed instruction URL. A callback is not proof of a bot or an AI model.</p></div></div>
        <div class="table-wrap"><table>
          <thead><tr><th>When</th><th>Trap</th><th>Request</th><th>Initial signal</th><th>Callback user agent</th><th>Source</th></tr></thead>
          <tbody id="canaryCallbackRows"></tbody>
        </table></div>
        <div class="empty" id="canaryCallbackEmpty" style="display:none">No callback in this range yet.</div>
      </section>
    </div>`
  bindCanary(view)
  if (state.canary.data) renderCanaryData()
  else renderCanaryLoading()
  void loadCanary({ force: true })
}

function bindCanary(root) {
  for (const button of $$('[data-traffic-range]', root)) {
    button.addEventListener('click', () => {
      if (state.filters.trafficRange === button.dataset.trafficRange) return
      state.filters.trafficRange = button.dataset.trafficRange
      writeFilters()
      for (const other of $$('[data-traffic-range]', root)) {
        other.classList.toggle('active', other === button)
      }
      void loadCanary({ force: true })
    })
  }
  const refresh = $('[data-canary-refresh]', root)
  if (refresh) refresh.addEventListener('click', () => void loadCanary({ force: true }))
  const collect = $('[data-canary-collect]', root)
  if (collect) collect.addEventListener('click', () => void refreshCanaryCollector())
  const form = $('#canarySettingsForm', root)
  if (form) {
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      void saveCanarySettings()
    })
    form.addEventListener('input', () => {
      form.dataset.dirty = '1'
    })
    form.addEventListener('change', () => {
      form.dataset.dirty = '1'
    })
  }
  const responseSelect = $('#canary-response-select', root)
  if (responseSelect) {
    responseSelect.addEventListener('change', async () => {
      const responseForm = $('#canaryResponseForm')
      if (responseForm?.dataset.dirty === '1') {
        const discard = await confirmAction({
          title: 'Discard response edits?',
          message: 'The selected response template has unsaved changes.',
          confirmLabel: 'Discard edits',
          danger: true,
        })
        if (!discard) {
          responseSelect.value = state.canary.selectedResponse
          return
        }
        responseForm.dataset.dirty = ''
      }
      state.canary.selectedResponse = responseSelect.value
      populateCanaryResponse()
    })
  }
  const responseForm = $('#canaryResponseForm', root)
  if (responseForm) {
    responseForm.addEventListener('submit', (event) => {
      event.preventDefault()
      void saveCanaryResponse()
    })
    responseForm.addEventListener('input', () => {
      responseForm.dataset.dirty = '1'
      updateCanaryResponsePreview()
    })
    responseForm.addEventListener('change', () => {
      responseForm.dataset.dirty = '1'
      updateCanaryResponsePreview()
    })
  }
  const responseReset = $('[data-canary-response-reset]', root)
  if (responseReset) responseReset.addEventListener('click', () => void resetCanaryResponse())
}

function updateCanary() {
  const key = canaryRange()
  if (!state.canary.data || state.canary.key !== key) {
    void loadCanary()
    return
  }
  if (state.canary.loading) return
  renderCanaryData()
}

function renderCanaryLoading() {
  const status = $('#canaryStatus')
  if (status) status.innerHTML = '<div class="notice">Loading canary setup and stats…</div>'
  const kpis = $('#canaryKpis')
  if (kpis) {
    kpis.innerHTML = ['Trap responses', 'Callbacks', 'Conversion', 'Suspected AI flag', 'Late callbacks', 'Hosts hit']
      .map((label) => kpi(label, '—', 'loading…'))
      .join('')
  }
  renderTimeChart($('#chart-canary'), {
    series: [],
    start: Date.now() - 24 * 3600 * 1000,
    end: Date.now(),
    empty: 'Loading…',
  })
  for (const id of ['canaryTrapRows', 'canaryHostRows', 'canaryHitRows', 'canaryCallbackRows']) {
    const body = $(`#${id}`)
    if (body) body.innerHTML = '<tr><td colspan="8" class="small">Loading…</td></tr>'
  }
}

async function loadCanary({ force = false } = {}) {
  if (state.route.section !== 'canary') return
  const key = canaryRange()
  if (
    !force &&
    state.canary.data &&
    state.canary.key === key &&
    Date.now() - state.canary.loadedAt < 20000
  ) {
    renderCanaryData()
    return
  }
  if (state.canary.loading) {
    try {
      await state.canary.promise
    } catch {}
    if (state.canary.key !== key) return loadCanary({ force: true })
    renderCanaryData()
    return
  }

  const token = state.routeToken
  state.canary.loading = true
  state.canary.error = null
  const promise = (async () => {
    try {
      const [data, stats, responses] = await Promise.all([
        adminJson('/admin/canary'),
        adminJson(`/admin/canary/stats?range=${encodeURIComponent(key)}`),
        adminJson('/admin/canary/responses'),
      ])
      if (token !== state.routeToken) return
      state.canary.data = data
      state.canary.stats = stats
      state.canary.responses = Array.isArray(responses?.responses) ? responses.responses : []
      state.canary.key = key
      state.canary.loadedAt = Date.now()
    } catch (error) {
      if (token !== state.routeToken) return
      state.canary.error = error
    } finally {
      if (token === state.routeToken) {
        state.canary.loading = false
        renderCanaryData()
      } else {
        state.canary.loading = false
      }
    }
  })()
  state.canary.promise = promise
  await promise
}

function canarySelectedResponse() {
  const responses = Array.isArray(state.canary.responses) ? state.canary.responses : []
  return responses.find((entry) => entry.name === state.canary.selectedResponse) || null
}

function updateCanaryResponsePreview() {
  const form = $('#canaryResponseForm')
  const preview = $('#canaryResponsePreview')
  const response = canarySelectedResponse()
  if (!form || !preview || !response) return
  const settings = state.canary.data?.settings || {}
  const activeHint = settings.mode === 'canary' ? form.elements.agent_hint.value : ''
  const token = 'sample-signed-token'
  const callbackBase = settings.callback_base_url || `https://${settings.callback_host || 'canary.example.invalid'}/hit`
  const callbackUrl = `${callbackBase}/${token}`
  let rendered = form.elements.body.value
  if (!rendered.includes('{{AGENT_HINT}}') && activeHint) {
    if (rendered && !rendered.endsWith('\n')) rendered += '\n'
    rendered += activeHint
  }
  rendered = rendered
    .replaceAll('{{AGENT_HINT}}', activeHint)
    .replaceAll('{{CANARY_URL}}', callbackUrl)
    .replaceAll('{{TOKEN}}', token)
    .replaceAll('{{TRAP}}', response.name)
  preview.textContent = rendered
}

function populateCanaryResponse() {
  const form = $('#canaryResponseForm')
  const response = canarySelectedResponse()
  if (!form) return
  if (!response) {
    form.elements.content_type.value = ''
    form.elements.body.value = ''
    form.elements.agent_hint.value = ''
    form.dataset.dirty = ''
    const preview = $('#canaryResponsePreview')
    if (preview) preview.textContent = ''
    return
  }
  form.elements.content_type.value = response.content_type || ''
  form.elements.body.value = response.body || ''
  form.elements.agent_hint.value = response.agent_hint || ''
  form.dataset.dirty = ''
  showFormError('#canaryResponseErr', null)
  const select = $('#canary-response-select')
  if (select && select.value !== response.name) select.value = response.name
  const stamp = $('#canaryResponseStamp')
  if (stamp) {
    stamp.textContent = response.overridden
      ? `custom${response.updated ? ` · updated ${formatCreated(response.updated)}` : ''}`
      : 'default template'
  }
  updateCanaryResponsePreview()
}

async function saveCanaryResponse() {
  const form = $('#canaryResponseForm')
  const response = canarySelectedResponse()
  if (!form || !response) return
  showFormError('#canaryResponseErr', null)
  try {
    await adminJson(`/admin/canary/responses/${encodeURIComponent(response.name)}`, {
      method: 'PUT',
      body: JSON.stringify({
        content_type: form.elements.content_type.value.trim(),
        body: form.elements.body.value,
        agent_hint: form.elements.agent_hint.value,
      }),
    })
    form.dataset.dirty = ''
    showFormError('#canaryResponseErr', null)
    toast('Response template saved.', 'ok')
    await loadCanary({ force: true })
  } catch (error) {
    showFormError('#canaryResponseErr', error)
  }
}

async function resetCanaryResponse() {
  const form = $('#canaryResponseForm')
  const response = canarySelectedResponse()
  if (!form || !response) return
  const confirmed = await confirmAction({
    title: 'Reset response template?',
    message: `Reset "${response.label}" (${response.name}) to its default response?`,
    confirmLabel: 'Reset to default',
    danger: true,
  })
  if (!confirmed) return
  showFormError('#canaryResponseErr', null)
  try {
    await adminJson(`/admin/canary/responses/${encodeURIComponent(response.name)}`, { method: 'DELETE' })
    form.dataset.dirty = ''
    showFormError('#canaryResponseErr', null)
    toast('Response reset to its default.', 'ok')
    await loadCanary({ force: true })
  } catch (error) {
    showFormError('#canaryResponseErr', error)
  }
}

function canarySecretLabel(info) {
  if (!info || !info.configured) return 'missing'
  return `${info.source || 'configured'}${info.path ? ` · ${info.path}` : ''}`
}

function canaryModeSummary(mode) {
  return mode === 'decoy'
    ? 'decoy · decoy only, no callback URL or agent hint (callbacks not recorded)'
    : 'canary · decoy + signed callback URL and agent hint (callbacks recorded)'
}

function canarySetupStatusHtml(data) {
  const collector = data.collector || {}
  const traffic = data.traffic || {}
  const coverage = data.coverage || {}
  const secrets = data.secrets || {}
  const collectorState = !collector.enabled
    ? 'disabled by CJ_CANARY_COLLECT=0'
    : collector.last_error
      ? `error: ${collector.last_error}`
      : collector.last_success_at
        ? `last success ${formatCreated(collector.last_success_at)}`
        : 'not polled yet'
  const trafficState = `${traffic.enabled ? 'collecting' : 'disabled'} · ${formatNumber(traffic.stored || 0)} event(s) stored`
  const rows = [
    ['Mode', canaryModeSummary(data.settings?.mode)],
    ['Signing secret', canarySecretLabel(secrets.signing)],
    ['Collector admin token', canarySecretLabel(secrets.admin_token)],
    ['Collector poll', collectorState],
    ['Access-log analytics', trafficState],
    ['Middleware', `${data.routes?.middleware || 'cj-canary'} · ${data.active ? 'generated' : 'not generated'}`],
    ['Automatic coverage', `${coverage.total || 0} host(s)`],
  ]
  return `<div class="kv">${rows
    .map(([key, value]) => `<span class="k">${esc(key)}</span><span class="v">${esc(value)}</span>`)
    .join('')}</div>`
}

function renderCanaryData() {
  const data = state.canary.data
  const stats = state.canary.stats
  const status = $('#canaryStatus')
  if (!data) {
    if (status) {
      status.innerHTML = state.canary.error
        ? `<div class="notice bad"><strong>Could not load canary setup.</strong><div class="detail">${esc(state.canary.error.message)}</div></div>`
        : ''
    }
    return
  }

  const form = $('#canarySettingsForm')
  if (form && form.dataset.dirty !== '1') {
    form.elements.enabled.checked = Boolean(data.settings?.enabled)
    form.elements.mode.value = data.settings?.mode || 'canary'
    form.elements.callback_host.value = data.settings?.callback_host || ''
    form.elements.collector_url.value = data.settings?.collector_url || ''
    form.elements.token_ttl_seconds.value = data.settings?.token_ttl_seconds || ''
  }
  const stamp = $('#canarySetupStamp')
  if (stamp) {
    stamp.textContent = data.settings?.updated
      ? `updated ${formatCreated(data.settings.updated)}`
      : 'using defaults / environment'
  }
  const setupStatus = $('#canarySetupStatus')
  if (setupStatus) setupStatus.innerHTML = canarySetupStatusHtml(data)
  const coverage = $('#canaryCoverage')
  if (coverage) {
    const groups = [
      ['Servers', data.coverage?.servers || []],
      ['Custom routes', data.coverage?.custom_routes || []],
      ['Admin hosts', data.coverage?.admin_hosts || []],
    ]
    coverage.innerHTML = groups
      .filter(([, values]) => values.length)
      .map(([label, values]) => `<div><strong>${esc(label)}:</strong> ${values.map((value) => `<code>${esc(value)}</code>`).join(' ')}</div>`)
      .join('')
  }
  const catalog = data.catalog || []
  const catalogCount = $('#canaryCatalogCount')
  if (catalogCount) catalogCount.textContent = `${catalog.length} trap(s)`
  const catalogBody = $('#canaryCatalog')
  if (catalogBody) {
    catalogBody.innerHTML = catalog
      .map(
        (entry) =>
          `<div style="margin-bottom:.35rem"><strong>${esc(entry.name)}</strong> · ${esc(entry.label)} <span class="small">(${esc(entry.source === 'plugin' ? 'plugin built-in' : 'engine extra')})</span><div class="mono small">${esc(entry.pattern)}</div></div>`
      )
      .join('')
  }

  const responses = Array.isArray(state.canary.responses) ? state.canary.responses : []
  const selectedResponse =
    responses.find((entry) => entry.name === state.canary.selectedResponse) || responses[0] || null
  state.canary.selectedResponse = selectedResponse?.name || ''
  const responseSelect = $('#canary-response-select')
  if (responseSelect) {
    responseSelect.innerHTML = responses
      .map(
        (entry) =>
          `<option value="${esc(entry.name)}">${esc(entry.label)} · ${esc(entry.name)}${entry.overridden ? ' (custom)' : ''}</option>`
      )
      .join('')
    if (selectedResponse) responseSelect.value = selectedResponse.name
    responseSelect.disabled = !selectedResponse
  }
  const responseForm = $('#canaryResponseForm')
  if (responseForm) {
    for (const field of ['content_type', 'body', 'agent_hint']) {
      if (responseForm.elements[field]) responseForm.elements[field].disabled = !selectedResponse
    }
    const submit = $('button[type="submit"]', responseForm)
    if (submit) submit.disabled = !selectedResponse
    const reset = $('[data-canary-response-reset]', responseForm)
    if (reset) reset.disabled = !selectedResponse
    if (selectedResponse && responseForm.dataset.dirty !== '1') populateCanaryResponse()
    if (!selectedResponse) {
      const stamp = $('#canaryResponseStamp')
      if (stamp) stamp.textContent = ''
    }
  }

  if (status) {
    const notices = []
    if (state.canary.error) {
      notices.push(`<div class="notice bad"><strong>Refresh failed.</strong><div class="detail">${esc(state.canary.error.message)}</div></div>`)
    }
    if (!data.active) {
      const enabled = Boolean(data.settings?.enabled)
      notices.push(
        `<div class="notice${enabled ? ' bad' : ''}"><strong>Canary is not active.</strong><div class="detail">${esc(data.reason || 'disabled')}</div></div>`
      )
    }
    if (!data.secrets?.admin_token?.configured) {
      notices.push('<div class="notice"><strong>Collector admin token is missing.</strong><div class="detail">Trap responses still work, but callback stats cannot be polled. Put the token at the configured file path or set CJ_CANARY_ADMIN_TOKEN.</div></div>')
    }
    if (data.collector?.last_error) {
      notices.push(`<div class="notice bad"><strong>Collector poll failed.</strong><div class="detail">${esc(data.collector.last_error)}</div></div>`)
    }
    if (!data.traffic?.enabled) {
      notices.push('<div class="notice"><strong>Access-log analytics is disabled.</strong><div class="detail">Trap responses are still generated, but response stats need CJ_TRAFFIC_COLLECT=1 and a readable Traefik access log.</div></div>')
    }
    status.innerHTML = notices.join('')
  }

  if (stats) {
    const totals = stats.totals || {}
    const kpis = $('#canaryKpis')
    if (kpis) {
      kpis.innerHTML = [
        kpi('Trap responses', formatNumber(totals.trap_hits || 0), `last ${esc(stats.range?.key || canaryRange())}`),
        kpi('Callbacks', formatNumber(totals.callbacks || 0), `${formatNumber(totals.unique_callback_requests || 0)} unique request(s)`),
        kpi('Conversion', totals.conversion === null || totals.conversion === undefined ? '—' : formatValue(totals.conversion * 100, '%'), 'callbacks / responses (approx.)'),
        kpi('Suspected AI flag', formatNumber(totals.suspected_ai || 0), 'weak initial-request signal'),
        kpi('Late callbacks', formatNumber(totals.late_callbacks || 0), 'after token TTL'),
        kpi('Traps hit', formatNumber(totals.traps_hit || 0), `${formatNumber(totals.hosts || 0)} host(s)`),
      ].join('')
    }
    const start = new Date(stats.range?.from).getTime()
    const end = new Date(stats.range?.to).getTime()
    const points = (key) => (stats.series || []).map((row) => ({ at: row.at, value: row[key] }))
    renderTimeChart($('#chart-canary'), {
      series: [
        { key: 'hits', label: 'Trap responses', color: chartColor(0), points: points('hits') },
        { key: 'callbacks', label: 'Callbacks', color: chartColor(1), points: points('callbacks') },
      ],
      start,
      end,
      empty: 'No canary activity in this range yet.',
      label: 'trap responses and callbacks',
    })
    const chartNote = $('#canaryChartNote')
    if (chartNote) {
      chartNote.textContent = `${formatNumber(totals.trap_hits || 0)} response(s) · ${formatNumber(totals.callbacks || 0)} callback(s)`
    }
    const activityNote = $('#canaryActivityNote')
    if (activityNote) {
      activityNote.textContent = `${formatNumber(totals.trap_hits || 0)} response(s) · ${formatNumber(totals.callbacks || 0)} callback(s)`
    }
    const coverageNote = $('#canaryCoverageNote')
    if (coverageNote) {
      coverageNote.textContent = `${formatNumber(totals.hosts || 0)} host(s) with activity`
    }

    const trapRows = stats.traps || []
    const trapBody = $('#canaryTrapRows')
    if (trapBody) {
      trapBody.innerHTML = trapRows
        .map(
          (row) => `<tr>
            <td><strong>${esc(row.name)}</strong><div class="small">${esc(row.label)}</div></td>
            <td class="num">${formatNumber(row.hits)}</td>
            <td class="num">${formatNumber(row.callbacks)}</td>
            <td class="num">${row.conversion === null ? '—' : formatValue(row.conversion * 100, '%')}</td>
            <td class="num">${formatNumber(row.suspected_ai)}</td>
            <td class="num">${formatNumber(row.late)}</td>
            <td class="small">${row.last_hit_at ? relativeAgo(row.last_hit_at) : 'never'}</td>
            <td class="small">${row.last_callback_at ? relativeAgo(row.last_callback_at) : 'never'}</td>
          </tr>`
        )
        .join('')
      const empty = $('#canaryTrapEmpty')
      if (empty) empty.style.display = trapRows.length ? 'none' : 'block'
    }

    const hostRows = stats.servers || []
    const hostBody = $('#canaryHostRows')
    if (hostBody) {
      hostBody.innerHTML = hostRows
        .map(
          (row) => `<tr>
            <td class="mono">${esc(row.host)}</td>
            <td>${esc(row.server)}</td>
            <td class="num">${formatNumber(row.hits)}</td>
            <td class="small">${row.last_hit_at ? relativeAgo(row.last_hit_at) : 'never'}</td>
          </tr>`
        )
        .join('')
      const empty = $('#canaryHostEmpty')
      if (empty) empty.style.display = hostRows.length ? 'none' : 'block'
    }

    const hitRows = stats.recent_hits || []
    const hitBody = $('#canaryHitRows')
    if (hitBody) {
      hitBody.innerHTML = hitRows
        .map(
          (row) => `<tr>
            <td class="small">${esc(formatCreated(row.at))}</td>
            <td class="mono">${esc(row.host)}</td>
            <td class="mono">${esc(row.path)}</td>
            <td>${esc(row.trap)}<div class="small">${esc(row.trap_label)}</div></td>
            <td class="small">${esc(row.client_ip || '—')}${row.country ? ` · ${esc(row.country)}` : ''}</td>
            <td class="small">${row.bot ? 'bot-like' : 'other'}</td>
          </tr>`
        )
        .join('')
      const empty = $('#canaryHitEmpty')
      if (empty) empty.style.display = hitRows.length ? 'none' : 'block'
    }

    const callbackRows = stats.recent_callbacks || []
    const callbackBody = $('#canaryCallbackRows')
    if (callbackBody) {
      callbackBody.innerHTML = callbackRows
        .map(
          (row) => `<tr>
            <td class="small">${esc(formatCreated(row.received_at))}</td>
            <td>${esc(row.trap)}<div class="small">${esc(row.trap_label)}</div></td>
            <td class="mono small">${esc(row.request_id)}</td>
            <td class="small">${row.suspected_ai ? 'suspected AI' : '—'}${row.token_expired ? ' · late' : ''}</td>
            <td class="small">${esc(row.user_agent || '—')}</td>
            <td class="small">${esc(row.forwarded_for || row.source_ip || '—')}</td>
          </tr>`
        )
        .join('')
      const empty = $('#canaryCallbackEmpty')
      if (empty) empty.style.display = callbackRows.length ? 'none' : 'block'
    }
  }
}

async function refreshCanaryCollector() {
  try {
    const result = await adminJson('/admin/canary/refresh', { method: 'POST' })
    if (result?.ok) toast(`Collector polled: ${formatNumber(result.inserted || 0)} new callback(s).`, 'ok')
    else toastError(new Error(result?.error || result?.skipped || 'collector poll failed'))
    await loadCanary({ force: true })
  } catch (error) {
    toastError(error)
  }
}

async function saveCanarySettings() {
  const form = $('#canarySettingsForm')
  if (!form) return
  showFormError('#canarySettingsErr', null)
  const ttl = form.elements.token_ttl_seconds.value.trim()
  try {
    await adminJson('/admin/canary/settings', {
      method: 'PUT',
      body: JSON.stringify({
        enabled: form.elements.enabled.checked,
        mode: form.elements.mode.value,
        callback_host: form.elements.callback_host.value.trim(),
        collector_url: form.elements.collector_url.value.trim(),
        token_ttl_seconds: ttl === '' ? null : Number(ttl),
      }),
    })
    form.dataset.dirty = ''
    showFormError('#canarySettingsErr', null)
    toast('Canary setup saved.', 'ok')
    await loadCanary({ force: true })
  } catch (error) {
    showFormError('#canarySettingsErr', error)
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function renderActions() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div><p class="kicker">Actions</p><h2>Action feed</h2><p class="lede">The latest 50 mutations on this cloud, with their error codes. Filtering is client-side.</p></div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <section class="panel">
      <div class="panel-head"><div><h3>Actions</h3></div><span class="small" id="actionCount"></span></div>
      <div class="filter-bar">
        <div class="filter-field grow"><label for="action-q">Search</label><input id="action-q" data-filter="q" value="${esc(state.filters.q)}" placeholder="command, resource or error"></div>
        <div class="filter-field"><label for="action-status">Status</label><select id="action-status" data-filter="status">${selectOptions(
          [
            { value: 'running', label: 'running' },
            { value: 'success', label: 'success' },
            { value: 'error', label: 'error' },
          ],
          state.filters.status
        )}</select></div>
        <div class="filter-field"><label for="action-command">Command</label><select id="action-command" data-filter="command">${selectOptions(
          [...new Set(state.actions.map((action) => action.command))].sort(),
          state.filters.command
        )}</select></div>
        <div class="filter-actions"><button class="act" type="button" data-clear-filters>Clear</button></div>
      </div>
      <div class="table-wrap"><table>
        <thead><tr><th>ID</th><th>Command</th><th>Resource</th><th>Status</th><th>Progress</th><th>Started</th><th>Error</th></tr></thead>
        <tbody id="actionRows"></tbody>
      </table></div>
      <div class="empty" id="actionEmpty" style="display:none">No actions yet.</div>
    </section>`
  bindFilters(view)
  updateActions()
}

function updateActions() {
  const query = state.filters.q.toLowerCase()
  const status = state.filters.status
  const command = state.filters.command
  const actions = state.actions.filter((action) => {
    if (status && action.status !== status) return false
    if (command && action.command !== command) return false
    if (query) {
      const haystack = `${action.id} ${action.command} ${action.resources?.[0]?.type} ${action.resources?.[0]?.id} ${action.error?.message || ''}`.toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
  const body = $('#actionRows')
  if (!body) return
  body.innerHTML = actions.map((action) => `<tr>
    <td class="mono">${esc(action.id)}</td>
    <td class="mono">${esc(action.command)}</td>
    <td class="mono">${esc(action.resources?.[0]?.type)} #${esc(action.resources?.[0]?.id)}</td>
    <td><span class="status ${action.status === 'success' ? 'running' : action.status === 'error' ? 'error' : 'starting'}"><span class="dot"></span>${esc(action.status)}</span></td>
    <td class="mono">${esc(action.progress)}%</td>
    <td class="small">${esc(formatCreated(action.started))}</td>
    <td class="small">${esc(action.error?.message || '')}</td>
  </tr>`).join('')
  const empty = $('#actionEmpty')
  if (empty) {
    empty.style.display = actions.length ? 'none' : 'block'
    empty.textContent = state.actions.length ? 'No actions match these filters.' : 'No actions yet.'
  }
  const count = $('#actionCount')
  if (count) count.textContent = `${actions.length} of ${state.actions.length}`
}

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

function renderApiKeys() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">API keys</p>
        <h2>Service credentials</h2>
        <p class="lede">Named Bearer tokens for other services. A <strong>user</strong> key can only manage the servers linked to it, with read, restart, shutdown and delete granted per server. Servers it creates are linked automatically. A <strong>read-only</strong> key can only make GET requests. The token is shown once, then only its prefix is stored.</p>
      </div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <div id="keysNotice"></div>
    <section class="panel">
      <div class="panel-head">
        <div><h3>Keys</h3><p>User-role keys are limited to their linked servers. Admin-role keys are operator credentials and reach every server. The install-time project token in <code>cloud/var/token</code> is not listed here and keeps full access.</p></div>
        <span class="small" id="keyCount"></span>
      </div>
      <div class="filter-bar">
        <div class="filter-field grow"><label for="key-q">Search</label><input id="key-q" data-filter="q" value="${esc(state.filters.q)}" placeholder="name or prefix"></div>
        <div class="filter-field"><label for="key-status">Status</label><select id="key-status" data-filter="status">${selectOptions(
          [
            { value: 'active', label: 'active' },
            { value: 'revoked', label: 'revoked' },
          ],
          state.filters.status
        )}</select></div>
        <div class="filter-actions"><button class="act" type="button" data-clear-filters>Clear</button></div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Prefix</th><th>Role</th><th>Scope</th><th>Servers</th><th>Created</th><th>Last used</th><th>Status</th><th></th></tr></thead>
          <tbody id="keyRows"></tbody>
        </table>
      </div>
      <div class="empty" id="keyEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <h2>Create API key</h2>
      <form id="apiKeyForm">
        <div><label>Name</label><input name="name" placeholder="ci-deployer" maxlength="64" required></div>
        <div><label>Role</label><select name="role"><option value="user">user — linked servers only, per-server permissions</option><option value="admin">admin — operator endpoints, every server</option></select></div>
        <div><label>Scope</label><select name="scope"><option value="write">read-write — create servers, volumes and SSH keys</option><option value="read">read-only — GET only</option></select></div>
        <div class="wide row-actions"><button class="primary" type="submit">Create key</button><span class="small">the token is shown exactly once</span></div>
      </form>
      <div class="err" id="keyErr" style="display:none"></div>
      <p class="hint">Use it as <code>Authorization: Bearer &lt;token&gt;</code> against <code>${esc(location.origin)}/v1</code>. Revoking is immediate: the next request gets <code>401 unauthorized</code>.</p>
    </section>`
  bindFilters(view)
  bindApiKeyForm()
  updateApiKeys()
}

const SERVER_KEY_PERMISSIONS = ['read', 'restart', 'shutdown', 'delete']

function serverKeyPermissionPills(permissions) {
  const granted = permissions || {}
  return SERVER_KEY_PERMISSIONS.map(
    (name) =>
      `<span class="pill perm-pill${granted[name] ? ' granted' : ''}">${esc(name)}</span>`
  ).join('')
}

function apiKeyServersDetail(key) {
  const servers = Array.isArray(key.servers) ? key.servers : []
  const operator = key.role === 'admin'
  const note = operator
    ? '<p class="small">Admin-role key: operator credential. It can manage every server; the links below do not restrict it.</p>'
    : ''
  if (!servers.length) {
    return `${note}<p class="small">${operator ? 'No linked servers.' : 'No servers linked. Open a server and use its API keys panel to link this key.'}</p>`
  }
  return `${note}<div class="key-servers-list">${servers
    .map(
      (server) => `<div class="key-server-row">
        <div><a href="/dashboard/servers/${esc(server.id)}" data-link><strong>${esc(server.name)}</strong></a> <span class="small mono">#${esc(server.id)} · ${esc(server.hostname || '')}</span></div>
        <div class="row-actions">${serverKeyPermissionPills(server.permissions)}</div>
      </div>`
    )
    .join('')}</div>`
}

function apiKeyRow(key) {
  const revoked = Boolean(key.revoked_at)
  const expanded = state.apiKeyExpanded.has(String(key.id))
  const servers = Array.isArray(key.servers) ? key.servers : []
  return `<tr>
    <td class="mono">${esc(key.id)}</td>
    <td><strong>${esc(key.name)}</strong></td>
    <td class="mono">${esc(key.token_prefix)}…</td>
    <td><span class="pill">${key.role === 'admin' ? 'admin' : 'user'}</span></td>
    <td>${key.scope === 'read' ? 'read-only' : 'read-write'}</td>
    <td><button class="act key-servers-toggle" type="button" data-api-key-expand="${esc(key.id)}" aria-expanded="${expanded}" aria-controls="keyServers-${esc(key.id)}" title="Show linked servers and permissions">${key.role === 'admin' ? 'all' : `${servers.length} server${servers.length === 1 ? '' : 's'}`} <span class="chev" aria-hidden="true">▾</span></button></td>
    <td class="small">${esc(formatCreated(key.created))}</td>
    <td class="small">${key.last_used_at ? esc(formatCreated(key.last_used_at)) : '<span class="muted">never</span>'}</td>
    <td><span class="status ${revoked ? 'error' : 'running'}"><span class="dot"></span>${revoked ? 'revoked' : 'active'}</span></td>
    <td>${revoked ? '' : `<button class="act danger" type="button" data-api-key-action="revoke" data-id="${esc(key.id)}">revoke</button>`}</td>
  </tr>
  <tr class="key-servers-row" id="keyServers-${esc(key.id)}" ${expanded ? '' : 'hidden'}>
    <td colspan="10">${apiKeyServersDetail(key)}</td>
  </tr>`
}

function updateApiKeys() {
  const notice = $('#keysNotice')
  if (notice) notice.innerHTML = ''
  const query = state.filters.q.toLowerCase()
  const status = state.filters.status
  const keys = (state.apiKeys || []).filter((key) => {
    if (status === 'active' && key.revoked_at) return false
    if (status === 'revoked' && !key.revoked_at) return false
    if (query && !`${key.id} ${key.name} ${key.token_prefix} ${(key.servers || []).map((server) => server.name).join(' ')}`.toLowerCase().includes(query)) return false
    return true
  })
  const body = $('#keyRows')
  if (!body) return
  body.innerHTML = keys.map(apiKeyRow).join('')
  const empty = $('#keyEmpty')
  if (empty) {
    empty.style.display = keys.length ? 'none' : 'block'
    empty.textContent = state.apiKeys.length ? 'No API keys match these filters.' : 'No API keys yet. Create one below for each service.'
  }
  const count = $('#keyCount')
  if (count) count.textContent = `${keys.length} of ${state.apiKeys.length}`
}

function bindApiKeyForm() {
  const form = $('#apiKeyForm')
  if (!form) return
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#keyErr', null)
    const data = new FormData(form)
    try {
      const result = await adminJson('/admin/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: String(data.get('name') || '').trim(),
          scope: String(data.get('scope') || 'write'),
          role: String(data.get('role') || 'user'),
        }),
      })
      openModal(
        `API key ${result.api_key.name}`,
        `<p class="small">Role: <strong>${esc(result.api_key.role || 'user')}</strong> · scope: <strong>${result.api_key.scope === 'read' ? 'read-only' : 'read-write'}</strong> · prefix <code>${esc(result.api_key.token_prefix)}…</code></p>
         <div class="secret" id="newKeyToken">${esc(result.token)}</div>
         <div class="row-actions"><button class="act" type="button" data-copy-token>copy token</button></div>
         <p class="small">Store it now. The server keeps only a hash, so this token cannot be shown again. Use it as <code>Authorization: Bearer &lt;token&gt;</code>.</p>
         <p class="small">${result.api_key.role === 'admin' ? 'Admin keys are operator credentials and can manage every server.' : 'This key has no servers yet. Open a server\'s detail page to link it and choose read, restart, shutdown and delete; servers it creates are linked automatically.'}</p>`
      )
      form.reset()
      await refreshStatic()
      updateApiKeys()
    } catch (error) {
      showFormError('#keyErr', error)
    }
  })
}

async function revokeApiKey(id) {
  const ok = await confirmAction({
    title: 'Revoke API key',
    message: 'Revoke this API key? Services using it will receive 401 on their next request. This cannot be undone.',
    confirmLabel: 'Revoke key',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/api-keys/${id}`, { method: 'DELETE' })
    await refreshStatic()
    updateApiKeys()
  } catch (error) {
    toastError(error)
  }
}

// ---------------------------------------------------------------------------
// SSH keys
// ---------------------------------------------------------------------------

function renderSshKeys() {
  const view = $('#view')
  view.innerHTML = `<div class="view-head">
      <div>
        <p class="kicker">SSH keys</p>
        <h2>Public keys for server access</h2>
        <p class="lede">Register a public key here, then select it when creating a server or add it to an existing server. A server with an enrolled key exposes its SSH port on the edge address so other servers can connect with that key.</p>
      </div>
      <div class="view-actions"><button class="act" type="button" data-refresh>refresh</button></div>
    </div>
    <div id="sshKeysNotice"></div>
    <section class="panel">
      <div class="panel-head">
        <div><h3>Registered keys</h3><p>Project-wide catalog. Deleting a key here does not remove it from servers that already enrolled it.</p></div>
        <span class="small" id="sshKeyCount"></span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>ID</th><th>Name</th><th>Fingerprint</th><th>Public key</th><th>Created</th><th></th></tr></thead>
          <tbody id="sshKeyRows"></tbody>
        </table>
      </div>
      <div class="empty" id="sshKeyEmpty" style="display:none"></div>
    </section>
    <section class="panel">
      <h2>Register public key</h2>
      <form id="sshKeyForm">
        <div><label>Name</label><input name="name" placeholder="deployer" maxlength="64" required></div>
        <div class="wide"><label>Public key</label><textarea name="public_key" rows="3" spellcheck="false" placeholder="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5... deployer@other-server" required></textarea></div>
        <div class="wide row-actions"><button class="primary" type="submit">register key</button><span class="small">OpenSSH format: type, base64 key and an optional comment</span></div>
      </form>
      <div class="err" id="sshKeyErr" style="display:none"></div>
      <p class="hint">To let one server reach another, register the client server's public key (for example <code>/root/.ssh/id_ed25519.pub</code>), then add it to the target server's SSH keys panel.</p>
    </section>`
  bindSshKeyForm()
  updateSshKeys()
}

function sshKeyRow(key) {
  const labels = key.labels && Object.keys(key.labels).length
    ? Object.entries(key.labels).map(([name, value]) => `${name}=${value}`).join(', ')
    : ''
  return `<tr>
    <td class="mono">${esc(key.id)}</td>
    <td><strong>${esc(key.name)}</strong>${labels ? `<div class="small mono">${esc(labels)}</div>` : ''}</td>
    <td class="mono small">${esc(key.fingerprint)}</td>
    <td class="mono small" style="word-break:break-all">${esc(key.public_key)}</td>
    <td class="small">${esc(formatCreated(key.created))}</td>
    <td><button class="act danger" type="button" data-ssh-key-delete="${esc(key.id)}">unregister</button></td>
  </tr>`
}

function updateSshKeys() {
  const notice = $('#sshKeysNotice')
  if (notice) notice.innerHTML = ''
  const keys = state.keys || []
  const body = $('#sshKeyRows')
  if (!body) return
  body.innerHTML = keys.map(sshKeyRow).join('')
  const empty = $('#sshKeyEmpty')
  if (empty) {
    empty.style.display = keys.length ? 'none' : 'block'
    empty.textContent = 'No SSH keys registered yet. Register one below to attach it to a server.'
  }
  const count = $('#sshKeyCount')
  if (count) count.textContent = `${keys.length} key${keys.length === 1 ? '' : 's'}`
}

function bindSshKeyForm() {
  const form = $('#sshKeyForm')
  if (!form) return
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#sshKeyErr', null)
    const data = new FormData(form)
    try {
      await api('/ssh_keys', {
        method: 'POST',
        body: JSON.stringify({
          name: String(data.get('name') || '').trim(),
          public_key: String(data.get('public_key') || '').trim(),
        }),
      })
      form.reset()
      await refreshStatic()
      updateSshKeys()
      toast('SSH key registered', 'ok')
    } catch (error) {
      showFormError('#sshKeyErr', error)
    }
  })
}

async function unregisterSshKey(id) {
  const key = (state.keys || []).find((entry) => String(entry.id) === String(id))
  const ok = await confirmAction({
    title: 'Unregister SSH key',
    message: `Unregister ${key?.name || `key #${id}`}? Servers that already enrolled this key keep it until you remove it from their SSH keys panel.`,
    confirmLabel: 'Unregister key',
    danger: true,
  })
  if (!ok) return
  try {
    await api(`/ssh_keys/${id}`, { method: 'DELETE' })
    await refreshStatic()
    updateSshKeys()
    toast('SSH key unregistered', 'ok')
  } catch (error) {
    toastError(error)
  }
}

// ---------------------------------------------------------------------------
// Traefik
// ---------------------------------------------------------------------------

function renderTraefik() {
  const url = APP?.dataset.traefik || ''
  if (!TRAEFIK_SSO || !url) {
    $('#view').innerHTML = `<div class="view-head">
        <div><p class="kicker">Edge</p><h2>Traefik dashboard</h2><p class="lede">The generated Traefik routers and middlewares are still available as JSON.</p></div>
        <div class="view-actions"><a class="act" href="/admin/traefik/config" target="_blank" rel="noreferrer">view config</a></div>
      </div>
      <div class="notice bad"><strong>Traefik dashboard SSO is unavailable.</strong><div class="detail">Move CJ_TRAEFIK_HOST under the admin cookie domain (or move the admin host under a dedicated admin subtree) and restart the service.</div></div>`
    return
  }
  $('#view').innerHTML = `<div class="view-head">
      <div><p class="kicker">Edge</p><h2>Traefik dashboard</h2><p class="lede">Routers, services, middlewares and entrypoints. It opens without a Traefik password because this admin session is checked by forwardAuth.</p></div>
      <div class="view-actions"><a class="act" href="${esc(url)}" target="_blank" rel="noreferrer">open in a new tab</a></div>
    </div>
    <section class="panel">
      <iframe src="${esc(url)}" title="Traefik dashboard" loading="lazy" style="height:70vh"></iframe>
    </section>`
}

// ---------------------------------------------------------------------------
// Filters and forms
// ---------------------------------------------------------------------------

function debounce(fn, ms = 250) {
  let handle = null
  return (...args) => {
    clearTimeout(handle)
    handle = setTimeout(() => fn(...args), ms)
  }
}

function bindFilters(root) {
  for (const element of $$('[data-filter]', root)) {
    const key = element.dataset.filter
    const apply = () => {
      state.filters[key] = element.value
      // Country and source IP are two views of the same drilldown. Picking one
      // clears the other so a stale combination cannot silently return zero.
      if (key === 'country' && element.value) state.filters.ip = ''
      writeFilters()
      if (key === 'refresh') {
        if (refreshOption().ms > 0) {
          state.lastMonitoringAt = 0
          loadMonitoring()
        } else {
          updateFreshness()
          updateCurrentView()
        }
        return
      }
      if (needsMonitoring() && ['q', 'status', 'type', 'image', 'location', 'sort', 'dir', 'range'].includes(key)) {
        loadMonitoring()
      } else {
        updateCurrentView()
      }
    }
    if (element.tagName === 'INPUT') element.addEventListener('input', debounce(apply, 250))
    else element.addEventListener('change', apply)
  }
}

function clearFilters() {
  for (const key of ['q', 'status', 'type', 'image', 'location', 'attachment', 'server', 'command', 'country', 'ip', 'query']) state.filters[key] = key === 'attachment' ? 'all' : ''
  state.filters.sort = 'id'
  state.filters.dir = 'asc'
  writeFilters()
  renderRoute()
}

function applyStatus(status) {
  state.filters.status = state.filters.status === status ? '' : status
  writeFilters()
  const select = $('#filter-status')
  if (select) select.value = state.filters.status
  if (needsMonitoring()) loadMonitoring()
  else updateCurrentView()
}

function bindServerForm() {
  const form = $('#serverForm')
  if (!form) return
  const typeField = form.querySelector('[name="server_type"]')
  const appField = form.querySelector('[name="app"]')
  const imageField = form.querySelector('[name="image"]')
  const locationField = form.querySelector('[name="location"]')
  const appHint = $('#appHint')
  const applyAppDefaults = () => {
    const app = (state.apps || []).find((item) => item.id === appField?.value)
    if (!app) {
      if (appHint) appHint.textContent = ''
      return
    }
    if (imageField && app.image_name) imageField.value = app.image_name
    if (appHint) {
      const recommended = app.defaults ? `${app.defaults.cpus} vCPU / ${app.defaults.memory} GB / ${app.defaults.disk} GB` : ''
      appHint.innerHTML = `<strong>${esc(app.name)}</strong> — ${esc(app.description || '')}${recommended ? ` <span class="mono">Recommended: ${esc(recommended)}</span>` : ''}${app.port ? ` <span class="mono">· port ${esc(app.port)}</span>` : ''}`
    }
  }
  const applyTypeDefaults = () => {
    const type = state.types.find((item) => item.name === typeField?.value)
    if (!type?.template) return
    if (imageField && type.image_name) imageField.value = type.image_name
    if (locationField && type.location_name) locationField.value = type.location_name
  }
  typeField?.addEventListener('change', applyTypeDefaults)
  appField?.addEventListener('change', applyAppDefaults)
  applyTypeDefaults()
  const requestedApp = new URLSearchParams(location.search).get('app')
  if (requestedApp && appField && !appField.value) {
    const match = (state.apps || []).find((item) => item.id === requestedApp)
    if (match) {
      appField.value = match.id
      const details = form.closest('details')
      if (details) details.open = true
    }
  }
  applyAppDefaults()
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#serverErr', null)
    showFormOk('#serverOk', null)
    const data = new FormData(form)
    const body = {
      name: String(data.get('name') || '').trim(),
      server_type: String(data.get('server_type')),
      image: String(data.get('image')),
      location: String(data.get('location') || state.locations[0]?.name || ''),
      start_after_create: true,
    }
    const app = String(data.get('app') || '')
    if (app) body.app = app
    const key = String(data.get('ssh_key') || '')
    if (key) body.ssh_keys = [Number(key)]
    const userData = String(data.get('user_data') || '').trim()
    if (userData) body.user_data = userData
    try {
      const result = await api('/servers', { method: 'POST', body: JSON.stringify(body) })
      showFormOk('#serverOk', `Server #${result.server.id} accepted. Watch it become running.`)
      if (result.root_password || result.server.labels?.['cj.io/ssh-port']) {
        const fqdn = qualifyName(result.server.name)
        const sshPort = result.server.labels?.['cj.io/ssh-port']
        openModal(
          `Server #${result.server.id} created`,
          `<div class="kv"><span class="k">Hostname</span><span class="v mono">${esc(fqdn)}</span>
            <span class="k">URL</span><span class="v mono">https://${esc(fqdn)}/</span>
            ${sshPort ? `<span class="k">SSH</span><span class="v mono">ssh -p ${esc(sshPort)} root@${esc(result.server.public_net?.ipv4?.ip || '')}</span>` : ''}
            ${result.root_password ? `<span class="k">Root password</span><span class="v mono">${esc(result.root_password)}</span>` : ''}
            ${result.server.app ? `<span class="k">App</span><span class="v">${esc(result.server.app.name)} — installing; its usage output and log are kept on the server page.</span>` : ''}</div>
          <p class="small">${sshPort ? 'Key-based SSH is exposed on the edge IP at the allocated port. Password login is disabled when keys are supplied.' : 'No SSH key was supplied, so SSH stays on the host loopback and the root password is the only console credential.'}</p>`
        )
      }
      form.reset()
      await refreshStatic()
      await loadMonitoring()
      if (result.server?.id) navigate(`/dashboard/servers/${result.server.id}`)
      else updateCurrentView()
    } catch (error) {
      showFormError('#serverErr', error)
    }
  })
}

function bindVolumeForm() {
  const form = $('#volumeForm')
  if (!form) return
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    showFormError('#volumeErr', null)
    showFormOk('#volumeOk', null)
    const data = new FormData(form)
    const body = { name: String(data.get('name') || '').trim(), size: Number(data.get('size')), location: state.locations[0]?.name || '' }
    const server = String(data.get('server') || '')
    if (server) body.server = Number(server)
    try {
      const result = await api('/volumes', { method: 'POST', body: JSON.stringify(body) })
      showFormOk('#volumeOk', `Volume #${result.volume.id} created${server ? ' and attached' : ''}.`)
      form.reset()
      await refreshStatic()
      updateVolumes()
    } catch (error) {
      showFormError('#volumeErr', error)
    }
  })
}

function bindShareForms() {
  const defForm = $('#shareDefForm')
  if (defForm) {
    defForm.addEventListener('submit', async (event) => {
      event.preventDefault()
      showFormError('#shareErr', null)
      showFormOk('#shareOk', null)
      const data = new FormData(defForm)
      try {
        const result = await adminJson('/admin/shares', {
          method: 'POST',
          body: JSON.stringify({
            name: String(data.get('name') || '').trim(),
            host_path: String(data.get('host_path') || '').trim(),
            description: String(data.get('description') || '').trim(),
            create: data.get('create') === 'on',
          }),
        })
        showFormOk('#shareOk', `Share ${result.share.name} → ${result.share.host_path} defined.`)
        defForm.reset()
        await refreshStatic()
        updateShares()
      } catch (error) {
        showFormError('#shareErr', error)
      }
    })
  }
  const mountForm = $('#shareMountForm')
  if (mountForm) {
    const serverSelect = mountForm.querySelector('[name="server"]')
    const folderSelect = mountForm.querySelector('[name="app_folder"]')
    serverSelect?.addEventListener('change', syncMountFolderOptions)
    folderSelect?.addEventListener('change', () => {
      const folder = appFoldersOfServer(serverSelect?.value).find((item) => item.id === folderSelect.value)
      if (folder) mountForm.querySelector('[name="mount_point"]').value = folder.path
    })
    mountForm.addEventListener('submit', async (event) => {
      event.preventDefault()
      showFormError('#mountErr', null)
      showFormOk('#mountOk', null)
      const data = new FormData(mountForm)
      try {
        const appFolder = String(data.get('app_folder') || '').trim()
        const result = await adminJson('/admin/share-mounts', {
          method: 'POST',
          body: JSON.stringify({
            server: Number(data.get('server')),
            share: Number(data.get('share')),
            subpath: String(data.get('subpath') || '').trim(),
            ...(appFolder ? { app_folder: appFolder } : { mount_point: String(data.get('mount_point') || '').trim() }),
            readonly: String(data.get('readonly')) === 'true',
            tag: String(data.get('tag') || '').trim(),
            create: data.get('create') === 'on',
          }),
        })
        showFormOk('#mountOk', `Mount #${result.mount.id} added at ${result.mount.mount_point}${result.restart_required ? ' (server was off; applied on next boot)' : '; the server is restarting'}.`)
        mountForm.reset()
        await refreshStatic()
        updateShares()
      } catch (error) {
        showFormError('#mountErr', error)
      }
    })
  }
  const volumeForm = $('#volumeMountForm')
  if (volumeForm) {
    const serverSelect = volumeForm.querySelector('[name="server"]')
    const folderSelect = volumeForm.querySelector('[name="app_folder"]')
    serverSelect?.addEventListener('change', syncMountFolderOptions)
    folderSelect?.addEventListener('change', () => {
      const folder = appFoldersOfServer(serverSelect?.value).find((item) => item.id === folderSelect.value)
      if (folder) volumeForm.querySelector('[name="mount_point"]').value = folder.path
    })
    volumeForm.addEventListener('submit', async (event) => {
      event.preventDefault()
      showFormError('#volumeMountErr', null)
      showFormOk('#volumeMountOk', null)
      const data = new FormData(volumeForm)
      const appFolder = String(data.get('app_folder') || '').trim()
      const mountPoint = String(data.get('mount_point') || '').trim()
      try {
        const result = await adminJson('/admin/volume-mounts', {
          method: 'POST',
          body: JSON.stringify({
            server: Number(data.get('server')),
            volume: Number(data.get('volume')),
            ...(appFolder ? { app_folder: appFolder } : {}),
            ...(mountPoint ? { mount_point: mountPoint } : {}),
            readonly: String(data.get('readonly')) === 'true',
          }),
        })
        showFormOk('#volumeMountOk', `Volume mount #${result.volume_mount.id} added at ${result.volume_mount.mount_point}${result.restart_required ? ' (server was off; applied on next boot)' : '; the server is restarting'}.`)
        volumeForm.reset()
        await refreshStatic()
        updateShares()
      } catch (error) {
        showFormError('#volumeMountErr', error)
      }
    })
  }
  const newButton = $('#shareNew')
  if (newButton) {
    newButton.addEventListener('click', () => {
      document.querySelector('#shareFormPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      defForm?.elements.name?.focus()
    })
  }
}

async function deleteShareDef(id) {
  const ok = await confirmAction({
    title: 'Delete host share',
    message: 'Delete this host share? It must have no mounts.',
    confirmLabel: 'Delete share',
  })
  if (!ok) return
  try {
    await adminJson(`/admin/shares/${id}`, { method: 'DELETE' })
    await refreshStatic()
    updateShares()
  } catch (error) {
    toastError(error)
  }
}

async function deleteShareMount(id) {
  const ok = await confirmAction({
    title: 'Remove share mount',
    message: 'Remove this mount? The server will restart if it is running.',
    confirmLabel: 'Remove mount',
  })
  if (!ok) return
  try {
    const result = await adminJson(`/admin/share-mounts/${id}`, { method: 'DELETE' })
    if (result?.action) toast(`Mount removed; server #${result.action.resources[0].id} is restarting.`, 'ok')
    await refreshStatic()
    updateShares()
  } catch (error) {
    toastError(error)
  }
}

async function deleteVolumeMount(id) {
  const ok = await confirmAction({
    title: 'Remove volume folder mapping',
    message: 'Remove this volume mapping? The server will restart if it is running. Data on the volume is kept.',
    confirmLabel: 'Remove mapping',
  })
  if (!ok) return
  try {
    const result = await adminJson(`/admin/volume-mounts/${id}`, { method: 'DELETE' })
    if (result?.action) toast(`Volume mapping removed; server #${result.action.resources[0].id} is restarting.`, 'ok')
    await refreshStatic()
    updateShares()
  } catch (error) {
    toastError(error)
  }
}

function showFormError(id, error) {
  const element = $(id)
  if (!element) return
  element.textContent = error ? `${error.code ? `${error.code}: ` : ''}${error.message}` : ''
  element.style.display = error ? 'block' : 'none'
}

function showFormOk(id, text) {
  const element = $(id)
  if (!element) return
  element.textContent = text || ''
  element.style.display = text ? 'block' : 'none'
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

// `sticky` keeps the toast on screen until the caller removes it, which is how
// long running actions show progress; it returns the element either way.
function toast(message, tone = '', { sticky = false } = {}) {
  const host = $('#toasts')
  if (!host) return null
  const element = document.createElement('div')
  element.className = `toast ${tone}`
  element.textContent = message
  host.append(element)
  if (!sticky) setTimeout(() => element.remove(), 6000)
  return element
}

function toastError(error) {
  const message = error?.message || String(error)
  toast(`${error?.code ? `${error.code}: ` : ''}${message}`, 'error')
}

function chooseOption({ title = 'Choose', message = '', options = [], confirmLabel = 'Continue' } = {}) {
  const modal = $('#selectModal')
  if (!modal || !options.length) return Promise.resolve(null)
  if (modal.classList.contains('show')) return Promise.resolve(null)
  return new Promise((resolve) => {
    const select = $('#selectValue')
    const ok = $('#selectOk')
    const cancel = $('#selectCancel')
    $('#selectTitle').textContent = title
    $('#selectMessage').textContent = message
    ok.textContent = confirmLabel
    select.replaceChildren(...options.map((option) => {
      const element = document.createElement('option')
      element.value = String(option.value)
      element.textContent = option.label
      return element
    }))
    const finish = (value) => {
      modal.classList.remove('show')
      ok.removeEventListener('click', onOk)
      cancel.removeEventListener('click', onCancel)
      document.removeEventListener('keydown', onKey)
      modal.removeEventListener('click', onBackdrop)
      resolve(value)
    }
    const onOk = () => finish(select.value)
    const onCancel = () => finish(null)
    const onKey = (event) => {
      if (event.key === 'Escape') finish(null)
    }
    const onBackdrop = (event) => {
      if (event.target === modal) finish(null)
    }
    ok.addEventListener('click', onOk)
    cancel.addEventListener('click', onCancel)
    document.addEventListener('keydown', onKey)
    modal.addEventListener('click', onBackdrop)
    modal.classList.add('show')
    select.focus()
  })
}

// Browser confirm() dialogs are ugly and block the whole page. Use the app's
// own modal so destructive actions match the rest of the console.
function confirmAction({ title = 'Confirm', message = '', confirmLabel = 'Confirm', danger = true } = {}) {
  const modal = $('#confirmModal')
  if (!modal) return Promise.resolve(false)
  if (modal.classList.contains('show')) return Promise.resolve(false)
  return new Promise((resolve) => {
    const ok = $('#confirmOk')
    const cancel = $('#confirmCancel')
    $('#confirmTitle').textContent = title
    $('#confirmMessage').textContent = message
    ok.textContent = confirmLabel
    ok.classList.toggle('danger', danger)
    const finish = (value) => {
      modal.classList.remove('show')
      ok.removeEventListener('click', onOk)
      cancel.removeEventListener('click', onCancel)
      document.removeEventListener('keydown', onKey)
      modal.removeEventListener('click', onBackdrop)
      resolve(value)
    }
    const onOk = () => finish(true)
    const onCancel = () => finish(false)
    const onKey = (event) => {
      if (event.key === 'Escape') finish(false)
    }
    const onBackdrop = (event) => {
      if (event.target === modal) finish(false)
    }
    ok.addEventListener('click', onOk)
    cancel.addEventListener('click', onCancel)
    document.addEventListener('keydown', onKey)
    modal.addEventListener('click', onBackdrop)
    modal.classList.add('show')
    ok.focus()
  })
}

// Every lifecycle action that interrupts the machine asks first: a stray click
// on "power off" next to "console" is a real outage. Powering on is harmless and
// runs straight away.
const SERVER_ACTION_PROMPTS = {
  reboot: (name) => ({
    title: `Reboot ${name}`,
    message:
      'The guest is reset, like pressing the reset button: open connections drop and the site stays down until it boots again, usually under a minute. The QEMU process keeps running, so QEMU uptime does not reset.',
    confirmLabel: 'Reboot',
    danger: false,
  }),
  shutdown: (name) => ({
    title: `Shut down ${name}`,
    message: 'The guest is asked to power off cleanly. It stays off until you power it on again.',
    confirmLabel: 'Shut down',
    danger: false,
  }),
  power_cycle: (name) => ({
    title: `Power cycle ${name}`,
    message:
      'Graceful shutdown, then a cold start with the current host settings. It takes longer than a reboot, and it also picks up a changed launch configuration.',
    confirmLabel: 'Power cycle',
    danger: false,
  }),
  poweroff: (name) => ({
    title: `Power off ${name}`,
    message:
      'Power is cut immediately instead of asking the guest to shut down. Data the guest has not written to disk yet is lost.',
    confirmLabel: 'Power off',
    danger: true,
  }),
}

// Toast wording while an action runs, keyed by the action the operator picked.
const SERVER_ACTION_BUSY = {
  poweron: 'Powering on',
  reboot: 'Rebooting',
  shutdown: 'Shutting down',
  poweroff: 'Powering off',
  power_cycle: 'Power-cycling',
}

// How the follow-up poll phrases the outcome, keyed by the recorded command.
const SERVER_ACTION_DONE = {
  start_server: 'is running',
  reboot_server: 'is back up',
  shutdown_server: 'is off',
  stop_server: 'is off',
  power_cycle_server: 'is back up',
}

function findServer(id) {
  const matches = (server) => server && String(server.id) === String(id)
  return (
    [state.monitoring.server?.server, ...(state.monitoring.servers?.servers || []), ...state.servers].find(matches) || null
  )
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function serverAction(id, action) {
  const server = findServer(id)
  const name = server?.name || `server #${id}`

  if (action === 'delete') {
    const ok = await confirmAction({
      title: 'Delete server',
      message: `Delete ${name}? Its volumes survive, the disk and all data on it do not.`,
      confirmLabel: 'Delete server',
    })
    if (!ok) return
    try {
      const result = await api(`/servers/${id}`, { method: 'DELETE' })
      if (result?.action) {
        toast(`Deleting ${name}…`, 'ok')
        await refreshStatic()
        await loadMonitoring()
        updateCurrentView()
      }
    } catch (error) {
      toastError(error)
    }
    return
  }

  const prompt = SERVER_ACTION_PROMPTS[action]
  if (prompt) {
    const ok = await confirmAction(prompt(name))
    if (!ok) return
  }

  try {
    const result = await api(`/servers/${id}/actions/${action}`, { method: 'POST', body: '{}' })
    if (result?.action && SERVER_ACTION_BUSY[action]) {
      watchAction(result.action.id, { label: SERVER_ACTION_BUSY[action], name })
    }
    await refreshStatic()
    await loadMonitoring()
    updateCurrentView()
  } catch (error) {
    toastError(error)
  }
}

// The POST answers as soon as the action is queued; the work may take a minute
// (a reboot waits for the guest to answer again). Follow the action record so
// the click ends with a visible result — a silent 201 is exactly why "reboot"
// looked like it did nothing.
async function watchAction(actionId, { label, name }) {
  const element = toast(`${label} ${name}…`, 'ok', { sticky: true })
  const deadline = Date.now() + 5 * 60 * 1000
  while (Date.now() < deadline) {
    await delay(2000)
    let action
    try {
      action = (await api(`/actions/${actionId}`)).action
    } catch (error) {
      element?.remove()
      toastError(error)
      return
    }
    if (!action) break
    if (action.status === 'running') {
      const progress = Number(action.progress)
      if (element && Number.isFinite(progress) && progress > 0) {
        element.textContent = `${label} ${name}… ${Math.round(progress)}%`
      }
      continue
    }
    element?.remove()
    if (action.status === 'success') {
      toast(`${name} ${SERVER_ACTION_DONE[action.command] || 'is done'}`, 'ok')
    } else {
      toastError(action.error || { message: 'the action failed' })
    }
    try {
      await refreshStatic()
      await loadMonitoring()
      updateCurrentView()
    } catch {}
    return
  }
  element?.remove()
}

async function resizeServer(id) {
  const server = findServer(id)
  if (!server) {
    toast(`Server #${id} is not loaded.`, 'error')
    return
  }
  const currentTypeId = Number(server.server_type?.id)
  const options = (state.types || [])
    .filter((type) => type.available !== false && Number(type.id) !== currentTypeId)
    .map((type) => ({
      value: type.id,
      label: `${type.name} · ${type.cores} vCPU / ${type.memory} GB${
        type.memory < server.memory ? ' · downscale' : type.memory > server.memory ? ' · upscale' : ''
      }`,
    }))
  if (!options.length) {
    toast('No other server type is available on this node.', 'error')
    return
  }
  const targetId = await chooseOption({
    title: `Resize ${server.name}`,
    message: `CPU and RAM change; the disk stays at ${server.disk} GB and is never shrunk. ${
      server.status === 'running' ? 'The machine will restart.' : 'The machine will stay off.'
    }`,
    options,
    confirmLabel: 'Choose size',
  })
  if (!targetId) return
  const target = (state.types || []).find((type) => String(type.id) === String(targetId))
  if (!target) return
  const ok = await confirmAction({
    title: server.status === 'running' ? 'Resize and restart' : 'Resize server',
    message: `${server.name}: ${server.cpus} vCPU / ${server.memory} GB → ${target.cores} vCPU / ${target.memory} GB. ${
      server.status === 'running' ? 'The server will restart now.' : 'It will stay off.'
    } Disk remains ${server.disk} GB.`,
    confirmLabel: server.status === 'running' ? 'Resize and restart' : 'Resize',
    danger: false,
  })
  if (!ok) return
  try {
    await api(`/servers/${id}/actions/resize`, {
      method: 'POST',
      body: JSON.stringify({ server_type: target.id }),
    })
    toast(`Resizing ${server.name} to ${target.cores} vCPU / ${target.memory} GB…`, 'ok')
    await refreshStatic()
    await loadMonitoring()
    updateCurrentView()
  } catch (error) {
    toastError(error)
  }
}

async function volumeAction(id, action) {
  try {
    if (action === 'attach') {
      const candidates = state.servers.filter((server) => server.status !== 'deleting')
      if (!candidates.length) {
        toast('Create a server first.', 'error')
        return
      }
      const target = await chooseOption({
        title: 'Attach volume',
        message: `Attach volume #${id} to a server:`,
        options: candidates.map((server) => ({ value: server.id, label: `${server.name} (#${server.id})` })),
        confirmLabel: 'Attach',
      })
      if (!target) return
      await api(`/volumes/${id}/actions/attach`, { method: 'POST', body: JSON.stringify({ server: Number(target) }) })
    } else if (action === 'detach') {
      await api(`/volumes/${id}/actions/detach`, { method: 'POST', body: '{}' })
    } else if (action === 'delete') {
      const ok = await confirmAction({
        title: 'Delete volume',
        message: 'Delete this volume? The data on it cannot be recovered.',
        confirmLabel: 'Delete volume',
      })
      if (!ok) return
      await api(`/volumes/${id}`, { method: 'DELETE' })
    }
    await refreshStatic()
    updateVolumes()
  } catch (error) {
    toastError(error)
  }
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function openModal(title, html) {
  $('#modalTitle').textContent = title
  $('#modalBody').innerHTML = html
  $('#modal').classList.add('show')
}

function closeModal() {
  $('#modal').classList.remove('show')
  // Do not leave a one-time token (or a root password) in the DOM after close.
  $('#modalBody').innerHTML = ''
}

async function copyToken(button) {
  const text = $('#newKeyToken')?.textContent || ''
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'copied'
  } catch {
    // Clipboard permission can be denied on plain HTTP; select the token so
    // the operator can copy it with the keyboard instead.
    const range = document.createRange()
    range.selectNodeContents($('#newKeyToken'))
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    button.textContent = 'selected — copy'
  }
}

// ---------------------------------------------------------------------------
// Browser SSH console and root-password recovery
// ---------------------------------------------------------------------------

const terminalState = {
  id: null,
  term: null,
  fit: null,
  ws: null,
  privateKey: null,
  resizeObserver: null,
  xtermPromise: null,
  copyText: '',
  copyTimer: null,
  copyBadgeTimer: null,
}

function serverById(id) {
  return (
    (String(state.monitoring.server?.server?.id || '') === String(id) ? state.monitoring.server.server : null) ||
    (state.monitoring.servers?.servers || []).find((server) => String(server.id) === String(id)) ||
    state.servers.find((server) => String(server.id) === String(id)) ||
    null
  )
}

async function loadXterm() {
  if (!terminalState.xtermPromise) {
    terminalState.xtermPromise = (async () => {
      if (!document.querySelector('link[data-xterm]')) {
        const link = document.createElement('link')
        link.rel = 'stylesheet'
        link.href = '/console/vendor/xterm.css'
        link.dataset.xterm = '1'
        document.head.append(link)
      }
      const [xterm, fit] = await Promise.all([
        import('/console/vendor/xterm.mjs'),
        import('/console/vendor/addon-fit.mjs'),
      ])
      return { Terminal: xterm.Terminal, FitAddon: fit.FitAddon }
    })().catch((error) => {
      terminalState.xtermPromise = null
      throw error
    })
  }
  return terminalState.xtermPromise
}

function terminalStatus(message) {
  const element = $('#terminalStatus')
  if (element) element.textContent = message
}

// Copy on select: the console is where operators read build logs, stack traces
// and installer output, so dragging over the terminal output puts it straight
// on the clipboard and blinks a "copied" badge in the header. The selection
// stays highlighted, so a failed copy is still recoverable with the browser's
// own copy command.
function flashTerminalCopied(label = 'copied') {
  const badge = $('#terminalCopied')
  if (!badge) return
  badge.textContent = label
  badge.classList.remove('show')
  // Read layout once so the blink animation restarts on every new selection.
  void badge.offsetWidth
  badge.classList.add('show')
  clearTimeout(terminalState.copyBadgeTimer)
  terminalState.copyBadgeTimer = setTimeout(() => badge.classList.remove('show'), 1750)
}

async function writeClipboardText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // Clipboard permission can be denied on plain HTTP; fall through to the
      // selection-based copy below.
    }
  }
  const active = document.activeElement
  const field = document.createElement('textarea')
  field.value = text
  field.setAttribute('readonly', '')
  field.style.position = 'fixed'
  field.style.top = '0'
  field.style.left = '-9999px'
  field.style.opacity = '0'
  document.body.append(field)
  field.select()
  field.setSelectionRange(0, text.length)
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  field.remove()
  // The scratch field took focus away from the terminal; give it back so the
  // operator keeps typing into the shell without clicking.
  if (active && active.isConnected && typeof active.focus === 'function') active.focus()
  return copied
}

function copyTerminalSelection(term = terminalState.term) {
  if (!term || term !== terminalState.term) return
  const text = term.getSelection()
  if (!text || !text.trim()) {
    // An empty selection resets the dedupe, so selecting the same text again
    // still copies (and flashes the badge).
    terminalState.copyText = ''
    return
  }
  if (text === terminalState.copyText) return
  terminalState.copyText = text
  void writeClipboardText(text).then((copied) => {
    if (term !== terminalState.term) return
    if (copied) {
      flashTerminalCopied()
      return
    }
    terminalState.copyText = ''
    flashTerminalCopied('copy blocked — press Ctrl+C')
  })
}

function scheduleTerminalCopy(term) {
  clearTimeout(terminalState.copyTimer)
  // A drag fires selection change many times; copy the text the drag settles
  // on instead of writing the clipboard on every cell crossed.
  terminalState.copyTimer = setTimeout(() => {
    terminalState.copyTimer = null
    copyTerminalSelection(term)
  }, 180)
}

function hideTerminalError() {
  const element = $('#terminalError')
  if (!element) return
  element.hidden = true
  element.innerHTML = ''
}

function showTerminalError(code, message, serverId = terminalState.id) {
  const element = $('#terminalError')
  if (!element) return
  element.hidden = false
  element.innerHTML = `<strong>${esc(code || 'console error')}</strong>${esc(message)} ${
    serverId ? `<div class="row-actions end" style="margin-top:.55rem"><button class="act" type="button" data-root-password="${esc(serverId)}">reset root password</button></div>` : ''
  }`
}

function closeTerminal() {
  const modal = $('#terminalModal')
  if (!modal) return
  if (terminalState.ws) {
    const socket = terminalState.ws
    terminalState.ws = null
    try {
      socket.close()
    } catch {}
  }
  if (terminalState.resizeObserver) {
    try {
      terminalState.resizeObserver.disconnect()
    } catch {}
    terminalState.resizeObserver = null
  }
  if (terminalState.term) {
    try {
      terminalState.term.dispose()
    } catch {}
    terminalState.term = null
  }
  terminalState.fit = null
  terminalState.id = null
  terminalState.privateKey = null
  clearTimeout(terminalState.copyTimer)
  clearTimeout(terminalState.copyBadgeTimer)
  terminalState.copyTimer = null
  terminalState.copyBadgeTimer = null
  terminalState.copyText = ''
  const copiedBadge = $('#terminalCopied')
  if (copiedBadge) copiedBadge.classList.remove('show')
  $('#terminalHost').innerHTML = ''
  $('#terminalKeyPanel').hidden = true
  const keyText = $('#terminalKeyText')
  if (keyText) keyText.value = ''
  hideTerminalError()
  modal.classList.remove('show')
  document.body.style.overflow = ''
}

async function openTerminal(id) {
  const server = serverById(id)
  if (!server) {
    toast('Server is not loaded yet; refresh and try again.', 'error')
    return
  }
  if (server.status !== 'running') {
    toast(`Server ${server.name} is ${server.status}; power it on before opening a console.`, 'error')
    return
  }
  closeModal()
  closeTerminal()
  const modal = $('#terminalModal')
  modal.classList.add('show')
  document.body.style.overflow = 'hidden'
  terminalState.id = Number(id)
  $('#terminalTitle').textContent = `SSH · ${server.name} (#${id})`
  terminalStatus('loading terminal…')
  try {
    const { Terminal, FitAddon } = await loadXterm()
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.15,
      scrollback: 5000,
      theme: {
        background: '#08080b',
        foreground: '#ececf1',
        cursor: '#dc28aa',
        selectionBackground: '#3a2440',
        black: '#1b1b22',
        red: '#ff5d6c',
        green: '#3ddc97',
        yellow: '#f5b942',
        blue: '#5aa9ff',
        magenta: '#ff8ad4',
        cyan: '#5ad3d1',
        white: '#ececf1',
      },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    terminal.open($('#terminalHost'))
    terminalState.term = terminal
    terminalState.fit = fit
    // Copy on select: pointerup lands inside the user gesture (some browsers
    // only allow clipboard writes there), while onSelectionChange also covers
    // keyboard and double-click selections.
    const surface = terminal.element
    if (surface) {
      for (const type of ['pointerup', 'keyup']) {
        surface.addEventListener(type, () => copyTerminalSelection(terminal))
      }
    }
    terminal.onSelectionChange(() => scheduleTerminalCopy(terminal))
    terminal.onData((data) => {
      const socket = terminalState.ws
      if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'input', data }))
    })
    terminal.onResize(({ cols, rows }) => {
      const socket = terminalState.ws
      if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'resize', cols, rows }))
    })
    terminalState.resizeObserver = new ResizeObserver(() => {
      try {
        terminalState.fit?.fit()
      } catch {}
    })
    terminalState.resizeObserver.observe($('#terminalHost'))
    requestAnimationFrame(() => {
      try {
        fit.fit()
      } catch {}
      connectTerminal()
    })
  } catch (error) {
    terminalStatus('failed')
    showTerminalError('console_failed', `Could not load xterm.js: ${error.message}`)
  }
}

function connectTerminal(privateKey = terminalState.privateKey) {
  if (!terminalState.term) return
  const host = $('#terminalHost')
  if (!host) return
  if (terminalState.ws) {
    const previous = terminalState.ws
    terminalState.ws = null
    try {
      previous.close()
    } catch {}
  }
  terminalState.privateKey = privateKey || null
  hideTerminalError()
  terminalStatus('connecting…')
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  let socket
  try {
    socket = new WebSocket(`${scheme}://${location.host}/admin/ssh/${terminalState.id}`)
  } catch (error) {
    terminalStatus('error')
    showTerminalError('websocket_failed', error.message)
    return
  }
  terminalState.ws = socket
  const current = () => terminalState.ws === socket
  socket.addEventListener('open', () => {
    if (!current() || !terminalState.term) return
    socket.send(
      JSON.stringify({
        type: 'start',
        cols: terminalState.term.cols || 80,
        rows: terminalState.term.rows || 24,
        privateKey: privateKey || undefined,
      })
    )
  })
  socket.addEventListener('message', (event) => {
    if (!current()) return
    let message
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    if (message.type === 'status') terminalStatus(message.message)
    else if (message.type === 'ready') {
      terminalStatus(`connected · ${message.auth}`)
      hideTerminalError()
      terminalState.term?.focus()
    } else if (message.type === 'output') {
      terminalState.term?.write(message.data)
    } else if (message.type === 'error') {
      terminalStatus('error')
      showTerminalError(message.code, message.message)
    } else if (message.type === 'exit') {
      terminalStatus(`session ended (${message.code ?? 0})`)
      terminalState.term?.write('\r\n\x1b[33m[connection closed]\x1b[0m\r\n')
    }
  })
  socket.addEventListener('close', () => {
    if (!current()) return
    terminalState.ws = null
    const element = $('#terminalStatus')
    if (element && !/session ended|error|failed/.test(element.textContent)) element.textContent = 'disconnected'
  })
  socket.addEventListener('error', () => {
    if (!current()) return
    terminalStatus('error')
    showTerminalError('websocket_failed', 'The console WebSocket failed. The admin session may have expired; reload and sign in again.')
  })
}

function openRootPassword(id) {
  const server = serverById(id)
  if (!server) {
    toast('Server is not loaded yet; refresh and try again.', 'error')
    return
  }
  openModal(
    `Root password · ${server.name}`,
    `<form id="rootPasswordForm" class="stack-form">
      <p class="small">Choose a new root password. The platform console key is enrolled at the same time, so the browser console works even on key-only servers.</p>
      <label style="display:flex;gap:.5rem;align-items:center;margin:.7rem 0"><input type="radio" name="password_mode" value="generate" checked> Generate a strong password</label>
      <label style="display:flex;gap:.5rem;align-items:center;margin:.7rem 0"><input type="radio" name="password_mode" value="set"> Set a specific password</label>
      <label for="rootPasswordInput">Password (min 12 characters)</label>
      <input id="rootPasswordInput" name="password" type="password" minlength="12" maxlength="256" autocomplete="new-password" disabled>
      <label style="display:flex;gap:.5rem;align-items:center;margin:.8rem 0"><input type="checkbox" name="allow_password_login" checked> Allow password SSH login for root</label>
      <p class="small">If the guest agent is unavailable the server is stopped, patched offline and restarted. If it is off it stays off.</p>
      <div class="err" id="rootPasswordErr" style="display:none"></div>
      <div class="row-actions end" style="margin-top:1rem">
        <button class="act" type="button" id="rootPasswordCancel">cancel</button>
        <button class="primary" type="submit" id="rootPasswordSubmit">reset password</button>
      </div>
    </form>`
  )
  const form = $('#rootPasswordForm')
  const input = $('#rootPasswordInput')
  const modeInputs = $$('input[name="password_mode"]', form)
  const syncMode = () => {
    const set = form.querySelector('input[name="password_mode"]:checked')?.value === 'set'
    input.disabled = !set
    input.required = set
    if (set) input.focus()
  }
  for (const mode of modeInputs) mode.addEventListener('change', syncMode)
  syncMode()
  $('#rootPasswordCancel')?.addEventListener('click', closeModal)
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const mode = form.querySelector('input[name="password_mode"]:checked')?.value || 'generate'
    const password = mode === 'set' ? String(input.value || '') : undefined
    if (mode === 'set' && password.length < 12) {
      showFormError('#rootPasswordErr', new Error('password must be at least 12 characters'))
      return
    }
    const button = $('#rootPasswordSubmit')
    if (button) {
      button.disabled = true
      button.textContent = 'resetting…'
    }
    showFormError('#rootPasswordErr', null)
    try {
      const result = await adminJson(`/admin/servers/${id}/root-password`, {
        method: 'POST',
        body: JSON.stringify({
          password,
          allow_password_login: Boolean(form.querySelector('input[name="allow_password_login"]').checked),
        }),
      })
      const method =
        result.method === 'guest-agent'
          ? 'changed online through the guest agent; no reboot was needed'
          : result.restarted
            ? 'written offline; the server was restarted'
            : result.restart_required
              ? 'written offline; the server is stopped and will use it on the next boot'
              : 'written offline; the server was off and stays off'
      $('#modalBody').innerHTML = `
        <div class="notice good"><strong>Root password updated for ${esc(server.name)}.</strong><div class="detail">${esc(method)}.</div></div>
        ${result.restart_error ? `<div class="notice bad"><strong>Password changed, but the server did not restart.</strong><div class="detail">${esc(result.restart_error)}</div></div>` : ''}
        <p class="small">Copy it now; it is shown once.</p>
        <div class="secret"><code id="newRootPassword">${esc(result.root_password)}</code></div>
        <div class="row-actions end">
          <button class="act" type="button" data-copy-text="#newRootPassword">copy password</button>
          <button class="primary" type="button" data-terminal-open="${esc(id)}">open console</button>
        </div>`
      await refreshStatic()
      await loadMonitoring()
      updateCurrentView()
    } catch (error) {
      showFormError('#rootPasswordErr', error)
      if (button) {
        button.disabled = false
        button.textContent = 'reset password'
      }
    }
  })
}

async function copyFromSelector(selector, button) {
  const text = $(selector)?.textContent || ''
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = 'copied'
  } catch {
    const range = document.createRange()
    range.selectNodeContents($(selector))
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    button.textContent = 'selected — copy'
  }
}

// ---------------------------------------------------------------------------
// Row action menu
// ---------------------------------------------------------------------------
// The panel is positioned `fixed` because the instance tables scroll inside
// `.table-wrap`; an absolutely positioned menu would be clipped by that box.
let openMenu = null

function closeActionMenu() {
  if (!openMenu) return
  openMenu.menu.classList.remove('show')
  openMenu.toggle.setAttribute('aria-expanded', 'false')
  openMenu = null
}

function toggleActionMenu(toggle) {
  const menu = toggle.parentElement?.querySelector('.menu-pop')
  if (!menu) return
  if (openMenu?.menu === menu) {
    closeActionMenu()
    return
  }
  closeActionMenu()
  toggle.setAttribute('aria-expanded', 'true')
  menu.classList.add('show')
  // Measure once visible, anchor to the button, clamp to the viewport and flip
  // up when there is no room below the fold.
  const button = toggle.getBoundingClientRect()
  const { offsetWidth: width, offsetHeight: height } = menu
  const left = Math.max(8, Math.min(button.right - width, window.innerWidth - width - 8))
  const below = button.bottom + 6
  const top = below + height > window.innerHeight - 8 ? Math.max(8, button.top - height - 6) : below
  menu.style.left = `${left}px`
  menu.style.top = `${top}px`
  openMenu = { menu, toggle }
}

// ---------------------------------------------------------------------------
// Global events and polling
// ---------------------------------------------------------------------------

function onClick(event) {
  const menuToggle = event.target.closest('[data-menu-toggle]')
  if (menuToggle) {
    if (event.button === 0) toggleActionMenu(menuToggle)
    return
  }
  if (openMenu && !event.target.closest('.menu')) closeActionMenu()
  const navLink = event.target.closest('#nav a')
  if (navLink && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    event.preventDefault()
    navigate(navLink.getAttribute('href'))
    return
  }
  const link = event.target.closest('a[data-link]')
  if (link && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
    event.preventDefault()
    navigate(link.getAttribute('href'))
    return
  }
  const range = event.target.closest('[data-range]')
  if (range) {
    state.filters.range = range.dataset.range
    writeFilters()
    if (needsMonitoring()) loadMonitoring()
    else updateCurrentView()
    for (const button of $$('[data-range]')) button.classList.toggle('active', button === range)
    return
  }
  const status = event.target.closest('[data-filter-status]')
  if (status) {
    applyStatus(status.dataset.filterStatus)
    return
  }
  if (event.target.closest('[data-clear-filters]')) {
    clearFilters()
    return
  }
  if (event.target.closest('[data-refresh]')) {
    refreshStatic()
      .then(() => loadMonitoring())
      .then(() => updateCurrentView())
      .catch((error) => showGlobalError(error))
    return
  }
  const terminalOpen = event.target.closest('[data-terminal-open]')
  if (terminalOpen) {
    event.preventDefault()
    event.stopPropagation()
    closeActionMenu()
    openTerminal(terminalOpen.dataset.terminalOpen)
    return
  }
  const rootPasswordButton = event.target.closest('[data-root-password]')
  if (rootPasswordButton) {
    event.preventDefault()
    event.stopPropagation()
    closeActionMenu()
    openRootPassword(rootPasswordButton.dataset.rootPassword)
    return
  }
  if (event.target.closest('#terminalClose')) {
    closeTerminal()
    return
  }
  if (event.target.closest('#terminalReconnect')) {
    connectTerminal(terminalState.privateKey)
    return
  }
  if (event.target.closest('#terminalKeyButton')) {
    const panel = $('#terminalKeyPanel')
    if (panel) panel.hidden = !panel.hidden
    return
  }
  if (event.target.closest('#terminalKeyCancel')) {
    const panel = $('#terminalKeyPanel')
    if (panel) panel.hidden = true
    return
  }
  if (event.target.closest('#terminalKeyConnect')) {
    const panel = $('#terminalKeyPanel')
    const textarea = $('#terminalKeyText')
    const key = String(textarea?.value || '').trim()
    if (!key) {
      showTerminalError('key_required', 'Paste an unencrypted OpenSSH or PEM private key first.')
      return
    }
    if (panel) panel.hidden = true
    if (textarea) textarea.value = ''
    if (terminalState.term) {
      terminalState.term.clear()
      terminalState.term.write('\x1b[36mreconnecting with the operator key…\x1b[0m\r\n')
    }
    connectTerminal(key)
    return
  }
  const copyFrom = event.target.closest('[data-copy-text]')
  if (copyFrom) {
    copyFromSelector(copyFrom.dataset.copyText, copyFrom)
    return
  }
  const resizeButton = event.target.closest('[data-server-resize]')
  if (resizeButton) {
    event.stopPropagation()
    closeActionMenu()
    resizeServer(resizeButton.dataset.serverResize)
    return
  }
  const serverSshKeyButton = event.target.closest('[data-server-ssh-key]')
  if (serverSshKeyButton) {
    event.preventDefault()
    event.stopPropagation()
    const id = state.route.id || state.monitoring.server?.server?.id
    if (id) removeServerSshKey(id, serverSshKeyButton.dataset.serverSshKey)
    return
  }
  const serverButton = event.target.closest('[data-server-action]')
  if (serverButton) {
    event.stopPropagation()
    closeActionMenu()
    serverAction(serverButton.dataset.id, serverButton.dataset.serverAction)
    return
  }
  const volumeButton = event.target.closest('[data-volume]')
  if (volumeButton) {
    volumeAction(volumeButton.dataset.id, volumeButton.dataset.volume)
    return
  }
  const shareDefButton = event.target.closest('[data-share-def]')
  if (shareDefButton) {
    deleteShareDef(shareDefButton.dataset.shareDef)
    return
  }
  const mountButton = event.target.closest('[data-mount]')
  if (mountButton) {
    deleteShareMount(mountButton.dataset.mount)
    return
  }
  const volumeMountButton = event.target.closest('[data-volume-mount]')
  if (volumeMountButton) {
    deleteVolumeMount(volumeMountButton.dataset.volumeMount)
    return
  }
  const routeEdit = event.target.closest('[data-route-edit]')
  if (routeEdit) {
    editRoute(routeEdit.dataset.routeEdit)
    return
  }
  const routeDelete = event.target.closest('[data-route-delete]')
  if (routeDelete) {
    deleteRoute(routeDelete.dataset.routeDelete, routeDelete.dataset.target)
    return
  }
  const typeEdit = event.target.closest('[data-type-edit]')
  if (typeEdit) {
    editServerType(typeEdit.dataset.typeEdit)
    return
  }
  const typeDelete = event.target.closest('[data-type-delete]')
  if (typeDelete) {
    deleteServerType(typeDelete.dataset.typeDelete, typeDelete.dataset.usage)
    return
  }
  const typeClone = event.target.closest('[data-type-clone]')
  if (typeClone) {
    cloneType(typeClone.dataset.typeClone)
    return
  }
  const templateEdit = event.target.closest('[data-template-edit]')
  if (templateEdit) {
    editTemplate(templateEdit.dataset.templateEdit)
    return
  }
  const templateDelete = event.target.closest('[data-template-delete]')
  if (templateDelete) {
    removeTemplate(templateDelete.dataset.templateDelete, templateDelete.dataset.usage)
    return
  }
  const appDeployment = event.target.closest('[data-app-deployment]')
  if (appDeployment) {
    void viewAppDeployment(appDeployment.dataset.appDeployment)
    return
  }
  const appNew = event.target.closest('[data-app-new]')
  if (appNew) {
    resetAppForm(true)
    return
  }
  const appEdit = event.target.closest('[data-app-edit]')
  if (appEdit) {
    void editApp(appEdit.dataset.appEdit)
    return
  }
  const appDelete = event.target.closest('[data-app-delete]')
  if (appDelete) {
    void removeApp(appDelete.dataset.appDelete)
    return
  }
  const keyExpand = event.target.closest('[data-api-key-expand]')
  if (keyExpand) {
    const id = String(keyExpand.dataset.apiKeyExpand)
    const row = document.getElementById(`keyServers-${id}`)
    const open = !state.apiKeyExpanded.has(id)
    if (open) state.apiKeyExpanded.add(id)
    else state.apiKeyExpanded.delete(id)
    keyExpand.setAttribute('aria-expanded', String(open))
    if (row) row.hidden = !open
    return
  }
  const serverKeyUnlink = event.target.closest('[data-server-key-unlink]')
  if (serverKeyUnlink) {
    event.preventDefault()
    event.stopPropagation()
    void unlinkServerApiKey(serverKeyUnlink.dataset.serverKeyUnlink)
    return
  }
  const keyButton = event.target.closest('[data-api-key-action]')
  if (keyButton) {
    revokeApiKey(keyButton.dataset.id)
    return
  }
  const sshKeyButton = event.target.closest('[data-ssh-key-delete]')
  if (sshKeyButton) {
    unregisterSshKey(sshKeyButton.dataset.sshKeyDelete)
    return
  }
  const copyButton = event.target.closest('[data-copy-token]')
  if (copyButton) {
    copyToken(copyButton)
    return
  }
  const securityRefresh = event.target.closest('[data-security-refresh]')
  if (securityRefresh) {
    void loadSecurity({ force: true })
    return
  }
  const securityNew = event.target.closest('[data-security-new]')
  if (securityNew) {
    openRuleForm()
    return
  }
  const securityCancel = event.target.closest('[data-security-cancel]')
  if (securityCancel) {
    closeRuleForm()
    return
  }
  const securityEdit = event.target.closest('[data-security-rule-edit]')
  if (securityEdit) {
    const rule = (state.security.data?.rules || []).find((entry) => String(entry.id) === String(securityEdit.dataset.securityRuleEdit))
    if (rule) openRuleForm(rule)
    return
  }
  const securityDelete = event.target.closest('[data-security-rule-delete]')
  if (securityDelete) {
    void deleteSecurityRule(securityDelete.dataset.securityRuleDelete)
    return
  }
  const securityBlock = event.target.closest('[data-security-block]')
  if (securityBlock) {
    openRuleForm({ name: `Block ${securityBlock.dataset.securityBlock}`, matcher_type: 'path_exact', matcher: securityBlock.dataset.securityBlock, action: 'block', enabled: true })
    return
  }
  const queryNode = event.target.closest('[data-query]')
  if (queryNode) {
    const expression = String(queryNode.dataset.query || '')
    const field = String(
      queryNode.dataset.queryField || expression.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:=|LIKE|IN|BETWEEN|IS)/i)?.[1] || ''
    ).toLowerCase()
    if (field) replaceQueryCondition(field, expression)
    return
  }
  const clearCondition = event.target.closest('[data-clear-condition]')
  if (clearCondition) {
    removeQueryCondition(clearCondition.dataset.clearCondition)
    return
  }
  const countryNode = event.target.closest('[data-traffic-country]')
  if (countryNode) {
    const code = String(countryNode.dataset.trafficCountry || '').toUpperCase()
    if (/^[A-Z]{2}$/.test(code)) replaceQueryCondition('country', queryEquals('country', code))
    return
  }
  const ipNode = event.target.closest('[data-traffic-ip]')
  if (ipNode) {
    const address = String(ipNode.dataset.trafficIp || '')
    if (address) replaceQueryCondition('client_ip', queryEquals('client_ip', address))
    return
  }
  if (event.target.closest('[data-clear-ip]')) {
    state.filters.ip = ''
    writeFilters()
    void loadAnalytics({ force: true })
    void loadSecurity({ force: true })
    return
  }
  if (event.target.closest('[data-clear-country]')) {
    state.filters.country = ''
    writeFilters()
    void loadAnalytics({ force: true })
    void loadSecurity({ force: true })
    return
  }
  const threatBlock = event.target.closest('[data-threat-block]')
  if (threatBlock) {
    const params = new URLSearchParams()
    const ids = String(threatBlock.dataset.threatServers || '')
      .split(',')
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0)
    const selected = Number(state.filters.server)
    const server = Number.isInteger(selected) && ids.includes(selected) ? selected : ids[0]
    if (server) params.set('server', server)
    params.set('path', threatBlock.dataset.threatBlock || '')
    navigate(`/dashboard/security?${params.toString()}`)
    return
  }
  const trafficRow = event.target.closest('[data-traffic-server]')
  if (trafficRow) {
    const value = trafficRow.dataset.trafficServer || ''
    if (value === 'unattributed') {
      replaceQueryCondition('server_id', 'server_id IS NULL')
    } else {
      const name = trafficRow.dataset.serverName || ''
      if (name) replaceQueryCondition('server', queryEquals('server', name))
    }
    return
  }
  const row = event.target.closest('tr[data-server-id]')
  if (row && !event.target.closest('a,button')) {
    navigate(`/dashboard/servers/${row.dataset.serverId}`)
    return
  }
  if (event.target.id === 'modalClose') closeModal()
}

function onSecurityChange(event) {
  if (state.route.section !== 'security') return
  const mode = event.target.closest('[data-security-mode]')
  if (mode) {
    void saveSecurityMode(mode.value)
    return
  }
  const action = event.target.closest('[data-rule-action]')
  if (action) {
    void saveSecurityRule(action.dataset.ruleAction, { action: action.value })
    return
  }
  const enabled = event.target.closest('[data-rule-enabled]')
  if (enabled) {
    void saveSecurityRule(enabled.dataset.ruleEnabled, { enabled: enabled.checked })
  }
}

document.addEventListener('change', onSecurityChange)
document.addEventListener('change', onServerApiKeyChange)

function startPolling() {
  if (state.pollTimer) return
  state.pollTimer = setInterval(async () => {
    if (document.hidden) return
    const now = Date.now()
    try {
      if (now - state.lastStaticAt > 15000) {
        await refreshStatic()
        updateCurrentView()
      }
      const refresh = refreshOption()
      if (needsMonitoring() && refresh.ms > 0 && now - state.lastMonitoringAt >= refresh.ms) await loadMonitoring()
      // The edge collector runs every 30 s; refreshing the Analytics tab once a
      // minute is enough and keeps the table stable while it is being read.
      if (state.route.section === 'analytics' && !state.analytics.loading && now - state.analytics.loadedAt > 60000) {
        await loadAnalytics({ force: true })
      }
      if (state.route.section === 'canary' && !state.canary.loading && now - state.canary.loadedAt > 60000) {
        await loadCanary({ force: true })
      }
    } catch (error) {
      showGlobalError(error)
    }
    updateFreshness()
  }, 5000)
}

document.addEventListener('click', onClick)
// A menu anchored to a row must not survive a re-render, a scroll or a resize:
// it would float away from its button.
window.addEventListener('scroll', () => closeActionMenu(), true)
window.addEventListener('resize', () => closeActionMenu())
window.addEventListener('popstate', () => {
  closeActionMenu()
  closeTerminal()
  renderRoute()
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  closeActionMenu()
  const panel = $('#terminalKeyPanel')
  if (panel && !panel.hidden) {
    panel.hidden = true
    event.stopPropagation()
  }
})
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    updateFreshness()
    updateCurrentView()
  }
})
startPolling()
renderRoute()
