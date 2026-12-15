// Pure metric helpers shared by the collector, the admin API and the tests.
//
// Nothing in this file touches the filesystem, the database or the network: it
// turns netdata payloads and /proc text into the small shapes the console
// charts, and it filters rows for the deep-linkable server views. Keeping it
// pure means the arithmetic can be tested without a live hypervisor.

export const RANGES = {
  '5m': { key: '5m', label: '5m', seconds: 300, points: 50 },
  '15m': { key: '15m', label: '15m', seconds: 900, points: 90 },
  '1h': { key: '1h', label: '1h', seconds: 3600, points: 120 },
  '6h': { key: '6h', label: '6h', seconds: 21600, points: 144 },
  '24h': { key: '24h', label: '24h', seconds: 86400, points: 144 },
}

export const DEFAULT_RANGE = '15m'

export function parseRange(value) {
  const key = String(value || '').trim()
  return RANGES[key] || RANGES[DEFAULT_RANGE]
}

export function rangeWindow(range, nowMs = Date.now()) {
  const end = Number(nowMs)
  return { start: new Date(end - range.seconds * 1000).toISOString(), end: new Date(end).toISOString() }
}

export function round(value, digits = 2) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  const factor = 10 ** digits
  return Math.round(number * factor) / factor
}

export function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

// CPU is tracked as a percentage of the instance's allocated vCPUs. 100% means
// the whole VM is busy, which is the number an operator expects on a card; the
// Hetzner-shaped API converts it back to "percent of one vCPU" when it answers.
export function cpuPercentFrom(deltaCpuSeconds, deltaWallSeconds, cpus) {
  const cpu = Number(deltaCpuSeconds)
  const wall = Number(deltaWallSeconds)
  const cores = Math.max(1, Number(cpus) || 1)
  if (!Number.isFinite(cpu) || !Number.isFinite(wall) || wall <= 0 || cpu < 0) return null
  return round(clamp((cpu / wall / cores) * 100, 0, 100), 2)
}

// A rate from two cumulative counters. The first sample has no rate: null is
// honest, zero is not (nothing was measured yet).
export function rateFrom(deltaValue, deltaSeconds) {
  const value = Number(deltaValue)
  const seconds = Number(deltaSeconds)
  if (!Number.isFinite(value) || !Number.isFinite(seconds) || seconds <= 0 || value < 0) return null
  return round(value / seconds, 2)
}

// ---------------------------------------------------------------------------
// /proc parsing
// ---------------------------------------------------------------------------

// Field numbers follow proc(5). The command name can contain spaces and
// parentheses, so split after the last ')' instead of on whitespace.
export function parseProcStat(text) {
  const source = String(text || '')
  const open = source.indexOf('(')
  const close = source.lastIndexOf(')')
  if (open < 0 || close < open) return null
  const fields = source.slice(close + 1).trim().split(/\s+/)
  if (fields.length < 22) return null
  const number = (index) => {
    const value = Number(fields[index])
    return Number.isFinite(value) ? value : null
  }
  return {
    comm: source.slice(open + 1, close),
    state: fields[0],
    utime: number(11),
    stime: number(12),
    threads: number(17),
    starttime: number(19),
    vsize: number(20),
    rssPages: number(21),
  }
}

export function parseProcStatus(text) {
  const out = { vmRssKb: null, threads: null }
  for (const line of String(text || '').split('\n')) {
    const match = line.match(/^(VmRSS|Threads):\s+(\d+)/)
    if (!match) continue
    if (match[1] === 'VmRSS') out.vmRssKb = Number(match[2])
    else out.threads = Number(match[2])
  }
  return out
}

export function parseProcIo(text) {
  const out = { readBytes: null, writeBytes: null }
  for (const line of String(text || '').split('\n')) {
    const match = line.match(/^(read_bytes|write_bytes):\s+(\d+)/)
    if (!match) continue
    if (match[1] === 'read_bytes') out.readBytes = Number(match[2])
    else out.writeBytes = Number(match[2])
  }
  return out
}

export function parseBtime(procStatText) {
  const match = String(procStatText || '').match(/^btime\s+(\d+)/m)
  return match ? Number(match[1]) : null
}

// ---------------------------------------------------------------------------
// /proc/stat (read inside the guest)
// ---------------------------------------------------------------------------
//
// The guest is the only place that can say what its own `top` shows. On the
// host, /proc/<qemu-pid>/stat also counts the work QEMU does on the guest's
// behalf (virtio-9p shares, emulation, I/O threads); that work is real host
// CPU, but the guest's vCPUs are halted while it happens. Keep both readings:
// the guest number answers "is the server busy?", the QEMU number answers
// "what is this guest costing the hypervisor?".
//
// The aggregate `cpu` line (not `cpu0`, `cpu1`, …) is the whole guest. The
// trailing `guest`/`guest_nice` fields are already included in `user`/`nice`
// by proc(5), so they are not added on top. Older kernels end at `idle` (four
// fields) or `steal` (eight); a short line is padded with zeros, not rejected.
const CPU_STAT_FIELDS = ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal']

export function parseGuestCpuStat(text) {
  let counters = null
  let btime = null
  let cpus = 0
  for (const line of String(text || '').split('\n')) {
    if (/^cpu\s/.test(line)) {
      const values = line.trim().split(/\s+/).slice(1).map(Number)
      if (values.length < 4 || values.some((value) => !Number.isFinite(value))) continue
      counters = {}
      CPU_STAT_FIELDS.forEach((name, index) => {
        counters[name] = values[index] ?? 0
      })
    } else if (/^cpu\d+\s/.test(line)) {
      cpus += 1
    } else if (/^btime\s/.test(line)) {
      const value = Number(line.trim().split(/\s+/)[1])
      if (Number.isFinite(value)) btime = value
    }
  }
  if (!counters) return null
  counters.total = CPU_STAT_FIELDS.reduce((sum, name) => sum + counters[name], 0)
  return { ...counters, btime, cpus }
}

// Percent of the guest's own allocated vCPUs, like the host sampler's
// cpuPercentFrom. `before` is the previous /proc/stat reading; without one the
// window is the whole boot, which is honest but an average, not `top` now.
// I/O wait and steal are reported separately and not counted as usage: the
// vCPU is halted while waiting or while the host will not schedule it.
export function guestCpuUsage(before, after) {
  if (!after) return null
  if (before && before.btime !== null && after.btime !== null && before.btime !== after.btime) return null
  const baseline = before || { user: 0, nice: 0, system: 0, idle: 0, iowait: 0, irq: 0, softirq: 0, steal: 0 }
  const delta = (name) => Math.max(0, Number(after[name] || 0) - Number(baseline[name] || 0))
  const parts = {
    user: delta('user') + delta('nice'),
    system: delta('system'),
    irq: delta('irq') + delta('softirq'),
    iowait: delta('iowait'),
    steal: delta('steal'),
    idle: delta('idle'),
  }
  const total = Object.values(parts).reduce((sum, value) => sum + value, 0)
  if (!(total > 0)) return null
  const percent = (value) => round(clamp((value / total) * 100, 0, 100), 2)
  return {
    percent: percent(parts.user + parts.system + parts.irq),
    user_percent: percent(parts.user),
    system_percent: percent(parts.system),
    irq_percent: percent(parts.irq),
    iowait_percent: percent(parts.iowait),
    steal_percent: percent(parts.steal),
    idle_percent: percent(parts.idle),
  }
}

// ---------------------------------------------------------------------------
// /proc/meminfo (read inside the guest)
// ---------------------------------------------------------------------------
//
// The host's QEMU process resident size is NOT the guest's memory pressure: it
// includes every resident guest page, page cache included. The guest knows the
// number that matters — MemAvailable — so the console asks the guest agent for
// it. MemAvailable already subtracts what the kernel can reclaim, which is why
// the dashboard can say "6.8 GiB free" while `free` shows 200 MiB free.
export function parseMeminfo(text) {
  const fields = {}
  for (const line of String(text || '').split('\n')) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB\s*$/.exec(line.trim())
    if (match) fields[match[1]] = Number(match[2])
  }
  const totalKb = Number(fields.MemTotal)
  if (!Number.isFinite(totalKb) || totalKb <= 0) return null
  const availableKb = Number.isFinite(fields.MemAvailable)
    ? fields.MemAvailable
    : Number.isFinite(fields.MemFree)
      ? fields.MemFree
      : 0
  const freeKb = Number.isFinite(fields.MemFree) ? fields.MemFree : 0
  const cacheKb = Math.max(
    0,
    (fields.Buffers || 0) + (fields.Cached || 0) + (fields.SReclaimable || 0) - (fields.Shmem || 0)
  )
  const usedKb = Math.max(0, totalKb - availableKb)
  const mb = (value) => round(value / 1024, 1)
  return {
    total_mb: mb(totalKb),
    free_mb: mb(freeKb),
    available_mb: mb(availableKb),
    used_mb: mb(usedKb),
    cache_mb: mb(cacheKb),
    percent: round((usedKb / totalKb) * 100, 1),
    available_percent: round((availableKb / totalKb) * 100, 1),
  }
}

// ---------------------------------------------------------------------------
// netdata payloads
// ---------------------------------------------------------------------------

// netdata's v1 data endpoint returns rows newest-first, one column per
// dimension, with the first column being the unix timestamp in seconds.
export function chartRows(payload) {
  const labels = Array.isArray(payload?.labels) ? payload.labels.map(String) : []
  const data = Array.isArray(payload?.data) ? payload.data : []
  const rows = []
  for (const row of data) {
    if (!Array.isArray(row) || row.length < 2) continue
    const at = Number(row[0]) * 1000
    if (!Number.isFinite(at)) continue
    const values = {}
    for (let index = 1; index < labels.length; index += 1) {
      const value = Number(row[index])
      if (Number.isFinite(value)) values[labels[index]] = value
    }
    rows.push({ at, values })
  }
  return rows.sort((left, right) => left.at - right.at)
}

function pick(values, names) {
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(values, name)) return Number(values[name])
  }
  return null
}

function absPick(values, names) {
  const value = pick(values, names)
  return value === null ? null : Math.abs(value)
}

export function netdataCpuSeries(payload) {
  return chartRows(payload).map((row) => {
    let total = 0
    const breakdown = {}
    for (const [name, value] of Object.entries(row.values)) {
      if (name === 'idle') continue
      breakdown[name] = round(value, 2)
      total += value
    }
    return { at: row.at, value: round(clamp(total, 0, 100), 2), breakdown }
  })
}

export function netdataMemorySeries(payload) {
  return chartRows(payload).map((row) => {
    const used = pick(row.values, ['used'])
    const free = pick(row.values, ['free'])
    const cached = pick(row.values, ['cached'])
    const buffers = pick(row.values, ['buffers'])
    const parts = [used, free, cached, buffers].filter((value) => value !== null && value >= 0)
    const total = parts.length ? parts.reduce((sum, value) => sum + value, 0) : null
    return {
      at: row.at,
      used: round(used),
      free: round(free),
      cached: round(cached),
      buffers: round(buffers),
      total: round(total),
      percent: used !== null && total ? round(clamp((used / total) * 100, 0, 100), 2) : null,
    }
  })
}

export function netdataLoadSeries(payload) {
  return chartRows(payload).map((row) => ({
    at: row.at,
    load1: round(pick(row.values, ['load1'])),
    load5: round(pick(row.values, ['load5'])),
    load15: round(pick(row.values, ['load15'])),
  }))
}

export function netdataIoSeries(payload) {
  return chartRows(payload).map((row) => ({
    at: row.at,
    read: round(absPick(row.values, ['in', 'read'])),
    write: round(absPick(row.values, ['out', 'write'])),
  }))
}

// netdata has renamed the network dimensions over the years; accept both the
// public labels (`received`/`sent`) and the raw counter names.
export function netdataNetworkSeries(payload) {
  return chartRows(payload).map((row) => ({
    at: row.at,
    rx: round(absPick(row.values, ['received', 'InOctets', 'in'])),
    tx: round(absPick(row.values, ['sent', 'OutOctets', 'out'])),
  }))
}

export function netdataUptimeSeries(payload) {
  return chartRows(payload).map((row) => ({
    at: row.at,
    seconds: round(pick(row.values, ['uptime'])),
  }))
}

// ---------------------------------------------------------------------------
// history
// ---------------------------------------------------------------------------

function average(values) {
  const finite = values.filter((value) => Number.isFinite(Number(value)))
  if (!finite.length) return null
  return round(finite.reduce((sum, value) => sum + Number(value), 0) / finite.length, 2)
}

// Downsample by averaging fixed buckets. Timestamps come from the middle of
// each bucket so a tooltip still points at a real sample.
export function downsampleRows(rows, maxPoints = 180, fields = ['cpu_percent', 'memory_mb', 'read_bps', 'write_bps']) {
  const source = Array.isArray(rows) ? rows : []
  const limit = Math.max(1, Number(maxPoints) || 180)
  if (source.length <= limit) return source.map((row) => ({ ...row }))
  const bucket = source.length / limit
  const out = []
  for (let index = 0; index < limit; index += 1) {
    const start = Math.floor(index * bucket)
    const end = Math.max(start + 1, Math.floor((index + 1) * bucket))
    const slice = source.slice(start, end)
    if (!slice.length) continue
    const point = { at: slice[Math.floor(slice.length / 2)].at }
    for (const field of fields) {
      point[field] = average(slice.map((row) => row[field]))
    }
    out.push(point)
  }
  return out
}

// The public API is Hetzner-shaped: CPU in "percent of one vCPU" and disk
// bandwidth in bytes/s. Network is genuinely unavailable for QEMU user-mode
// networking, so it is omitted instead of reported as zero.
// CPU prefers the guest reading when present (what the tenant's `top` uses) and
// falls back to the QEMU process for rows collected before guest CPU existed.
export function toHetznerSeries(rows, { cpus = 1, types = ['cpu', 'disk', 'network'] } = {}) {
  const wanted = new Set(types)
  const series = {}
  const list = Array.isArray(rows) ? rows : []
  const cpuValue = (row) => (row.guest_cpu_percent !== null && row.guest_cpu_percent !== undefined ? row.guest_cpu_percent : row.cpu_percent)
  const valuesFor = (field, transform = (value) => value) =>
    list
      .filter((row) => row[field] !== null && row[field] !== undefined)
      .map((row) => [Math.floor(new Date(row.at).getTime() / 1000), transform(row[field])])
      .filter(([at, value]) => Number.isFinite(at) && Number.isFinite(Number(value)))
      .map(([at, value]) => [at, String(value)])
  if (wanted.has('cpu')) {
    series.cpu = {
      values: list
        .filter((row) => cpuValue(row) !== null && cpuValue(row) !== undefined)
        .map((row) => [Math.floor(new Date(row.at).getTime() / 1000), round(Number(cpuValue(row)) * Math.max(1, cpus), 2)])
        .filter(([at, value]) => Number.isFinite(at) && Number.isFinite(value))
        .map(([at, value]) => [at, String(value)]),
    }
  }
  if (wanted.has('memory')) {
    // Non-Hetzner extension used by our own console/platform: the guest's own
    // MemUsed/MemAvailable, not QEMU's resident size. The keys stay separate so
    // a consumer that only knows standard Hetzner series ignores them.
    series.memory = { values: valuesFor('guest_memory_used_mb') }
    series['memory.available'] = { values: valuesFor('guest_memory_available_mb') }
    series['memory.total'] = { values: valuesFor('guest_memory_total_mb') }
  }
  if (wanted.has('disk')) {
    series['disk.0.bandwidth.read'] = { values: valuesFor('read_bps') }
    series['disk.0.bandwidth.write'] = { values: valuesFor('write_bps') }
  }
  if (wanted.has('network')) {
    // No source: leave the keys out rather than claim zero traffic.
  }
  return series
}

// ---------------------------------------------------------------------------
// filters
// ---------------------------------------------------------------------------

export function normalizeFilters(input = {}) {
  const list = (value) =>
    (Array.isArray(value) ? value : String(value || '').split(','))
      .flatMap((item) => String(item || '').split(','))
      .map((item) => item.trim())
      .filter(Boolean)
  const optionalNumber = (value) => {
    if (value === undefined || value === null || value === '') return null
    const number = Number(value)
    return Number.isFinite(number) ? number : null
  }
  return {
    q: String(input.q || '').trim().toLowerCase(),
    status: list(input.status),
    typeId: optionalNumber(input.typeId),
    image: String(input.image || '').trim(),
    locationId: optionalNumber(input.locationId),
    sort: ['id', 'name', 'cpu', 'memory', 'created'].includes(input.sort) ? input.sort : 'id',
    direction: input.direction === 'desc' ? 'desc' : 'asc',
  }
}

export function serverMatches(row, filters = {}) {
  const query = String(filters.q || '').toLowerCase()
  if (query) {
    const haystack = `${row.id} ${row.name} ${row.hostname}`.toLowerCase()
    if (!haystack.includes(query)) return false
  }
  if (filters.status?.length && !filters.status.includes(row.status)) return false
  if (filters.typeId !== null && filters.typeId !== undefined && Number(row.server_type_id) !== Number(filters.typeId)) {
    return false
  }
  if (filters.image && String(row.image_name) !== String(filters.image)) return false
  if (filters.locationId !== null && filters.locationId !== undefined && Number(row.location_id) !== Number(filters.locationId)) {
    return false
  }
  return true
}

export function countStatuses(rows) {
  const counts = { total: 0 }
  for (const row of rows || []) {
    counts.total += 1
    counts[row.status] = (counts[row.status] || 0) + 1
  }
  return counts
}

export function sortServers(rows, filters = {}) {
  const field = filters.sort || 'id'
  const direction = filters.direction === 'desc' ? -1 : 1
  const value = (row) => {
    if (field === 'name') return String(row.name || '').toLowerCase()
    if (field === 'created') return String(row.created || '')
    if (field === 'cpu') return Number(row.metrics?.guest_cpu?.percent ?? row.metrics?.cpu_percent ?? -1)
    if (field === 'memory') return Number(row.metrics?.guest_memory?.used_mb ?? row.metrics?.memory_mb ?? -1)
    return Number(row.id) || 0
  }
  return [...(rows || [])].sort((left, right) => {
    const a = value(left)
    const b = value(right)
    return (a < b ? -1 : a > b ? 1 : 0) * direction
  })
}
