// Monitoring: netdata on the hypervisor, plus a per-instance sampler.
//
// The host graphs are netdata's: it already runs here, keeps the history, and
// knows the disks, interfaces and alarms. The console never reimplements them.
//
// A virtual server is a QEMU process, so its CPU, memory and disk I/O come from
// /proc/<qemu-pid>. The sampler keeps a small SQLite history per server so the
// graphs survive a controller restart; nothing is extrapolated. The guest
// network is *not* visible to the host (QEMU user-mode networking has no public
// byte counters), so it is reported as unavailable, never as zero.

import { execFileSync } from 'node:child_process'
import { readFileSync, statfsSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { db, DATA_DIR, now } from './db.mjs'
import * as catalog from './catalog.mjs'
import * as engine from './qemu.mjs'
import * as templates from './templates.mjs'
import * as appDeployments from './appDeployments.mjs'
import { attachedSshKeys } from './serverKeys.mjs'
import {
  countStatuses,
  cpuPercentFrom,
  downsampleRows,
  guestCpuUsage,
  netdataCpuSeries,
  netdataIoSeries,
  netdataLoadSeries,
  netdataMemorySeries,
  netdataNetworkSeries,
  netdataUptimeSeries,
  normalizeFilters,
  parseBtime,
  parseGuestCpuStat,
  parseMeminfo,
  parseProcIo,
  parseProcStat,
  parseProcStatus,
  parseRange,
  rateFrom,
  serverMatches,
  sortServers,
  toHetznerSeries,
} from './metrics.mjs'

const NETDATA_URL = String(process.env.CJ_NETDATA_URL ?? 'http://127.0.0.1:19999')
  .trim()
  .replace(/\/+$/, '')
const NETDATA_TIMEOUT_MS = Math.max(500, Number(process.env.CJ_NETDATA_TIMEOUT_MS) || 4000)
const HOST_CACHE_MS = Math.max(0, Number(process.env.CJ_MONITOR_CACHE_MS) || 2000)
const DEFAULT_INTERVAL_MS = Math.max(2000, Number(process.env.CJ_MONITOR_INTERVAL_MS) || 60000)
const PERSIST_MIN_MS = Math.max(5000, DEFAULT_INTERVAL_MS)
const RETENTION_HOURS = Math.max(1, Number(process.env.CJ_MONITOR_RETENTION_HOURS) || 24)

const sysconf = (name, fallback) => {
  try {
    const value = Number(execFileSync('getconf', [name], { encoding: 'utf8', timeout: 2000 }).trim())
    return Number.isFinite(value) && value > 0 ? value : fallback
  } catch {
    return fallback
  }
}

const CLK_TCK = sysconf('CLK_TCK', 100)
const PAGE_SIZE = sysconf('PAGESIZE', 4096)

function bootTime() {
  try {
    return parseBtime(readFileSync('/proc/stat', 'utf8'))
  } catch {
    return null
  }
}

const BOOT_TIME = bootTime()

const readText = (file) => {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

const isoSeconds = (date = new Date()) => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

// ---------------------------------------------------------------------------
// netdata
// ---------------------------------------------------------------------------

async function netdata(pathname) {
  if (!NETDATA_URL) throw new Error('CJ_NETDATA_URL is empty')
  const response = await fetch(`${NETDATA_URL}${pathname}`, {
    signal: AbortSignal.timeout(NETDATA_TIMEOUT_MS),
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`netdata answered HTTP ${response.status}`)
  return response.json()
}

async function netdataChart(chart, range) {
  const query = new URLSearchParams({
    chart,
    after: `-${range.seconds}`,
    points: String(range.points),
    format: 'json',
  })
  return netdata(`/api/v1/data?${query.toString()}`)
}

const hostCache = new Map()

function diskUsage(target) {
  try {
    const stat = statfsSync(target)
    const total = stat.bsize * stat.blocks
    const free = stat.bsize * stat.bavail
    const used = Math.max(0, total - stat.bsize * stat.bfree)
    return {
      path: target,
      total_gb: Math.round((total / 1024 ** 3) * 10) / 10,
      used_gb: Math.round((used / 1024 ** 3) * 10) / 10,
      available_gb: Math.round((free / 1024 ** 3) * 10) / 10,
      percent: total > 0 ? Math.round((used / total) * 1000) / 10 : null,
    }
  } catch {
    return null
  }
}

function alarmSummary(payload) {
  const alarms = payload?.alarms && typeof payload.alarms === 'object' ? Object.values(payload.alarms) : []
  const summary = { normal: 0, warning: 0, critical: 0, undefined: 0, open: [] }
  for (const alarm of alarms) {
    const status = String(alarm?.status || '').toUpperCase()
    if (status === 'CLEAR') summary.normal += 1
    else if (status === 'WARNING') {
      summary.warning += 1
      summary.open.push({ name: alarm.name, status, value: alarm.value, units: alarm.units, chart: alarm.chart })
    } else if (status === 'CRITICAL') {
      summary.critical += 1
      summary.open.push({ name: alarm.name, status, value: alarm.value, units: alarm.units, chart: alarm.chart })
    } else {
      summary.undefined += 1
    }
  }
  summary.open = summary.open.slice(0, 20)
  return summary
}

export async function hostMetrics(rangeInput = '15m') {
  const range = parseRange(rangeInput)
  const cached = hostCache.get(range.key)
  if (cached && Date.now() - cached.at < HOST_CACHE_MS) return { ...cached.value, cached: true }

  const failed = []
  const settle = async (name, promise) => {
    try {
      return await promise
    } catch (error) {
      failed.push(`${name}: ${error.message}`)
      return null
    }
  }

  const [info, alarms, cpu, ram, load, io, network, uptime] = await Promise.all([
    settle('info', netdata('/api/v1/info')),
    settle('alarms', netdata('/api/v1/alarms?all')),
    settle('cpu', netdataChart('system.cpu', range)),
    settle('memory', netdataChart('system.ram', range)),
    settle('load', netdataChart('system.load', range)),
    settle('disk', netdataChart('system.io', range)),
    settle('network', netdataChart('system.net', range)),
    settle('uptime', netdataChart('system.uptime', range)),
  ])

  if (!info && !cpu && !ram && !load && !io && !network) {
    const value = {
      available: false,
      source: 'netdata',
      range: { key: range.key, seconds: range.seconds },
      fetched_at: isoSeconds(),
      reason: failed.length
        ? `netdata did not answer at ${NETDATA_URL}: ${failed[0]}`
        : `netdata did not answer at ${NETDATA_URL}`,
      errors: failed,
    }
    hostCache.set(range.key, { at: Date.now(), value })
    return value
  }

  const cpuSeries = cpu ? netdataCpuSeries(cpu) : []
  const memorySeries = ram ? netdataMemorySeries(ram) : []
  const loadSeries = load ? netdataLoadSeries(load) : []
  const ioSeries = io ? netdataIoSeries(io) : []
  const networkSeries = network ? netdataNetworkSeries(network) : []
  const last = (series, field) => {
    if (!series.length) return null
    const value = series[series.length - 1][field]
    return value === undefined ? null : value
  }
  const uptimeSeries = uptime ? netdataUptimeSeries(uptime) : []
  const uptimeSeconds = uptimeSeries.length ? uptimeSeries[uptimeSeries.length - 1].seconds : null
  const memory = memorySeries.length ? memorySeries[memorySeries.length - 1] : null
  const cpuLatest = cpuSeries.length ? cpuSeries[cpuSeries.length - 1] : null

  const value = {
    available: true,
    source: 'netdata',
    range: { key: range.key, seconds: range.seconds },
    fetched_at: isoSeconds(),
    errors: failed,
    netdata: {
      hostname: info?.hostname || null,
      version: info?.version || null,
      os: [info?.os_name, info?.os_version].filter(Boolean).join(' ') || null,
      kernel: info?.kernel_version || null,
      cores: info?.cores_total ? Number(info.cores_total) : null,
      ram_total_mb: info?.ram_total ? Math.round(Number(info.ram_total) / 1024 ** 2) : null,
      url: NETDATA_URL,
    },
    host: {
      cpu_percent: cpuLatest?.value ?? null,
      memory_percent: memory?.percent ?? null,
      memory_used_mb: memory?.used ?? null,
      memory_total_mb: memory?.total ?? null,
      load1: last(loadSeries, 'load1'),
      load5: last(loadSeries, 'load5'),
      load15: last(loadSeries, 'load15'),
      uptime_seconds: uptimeSeconds === null ? null : Math.round(uptimeSeconds),
      core_count: info?.cores_total ? Number(info.cores_total) : os.cpus().length,
      os: [info?.os_name, info?.os_version].filter(Boolean).join(' ') || os.release(),
    },
    disks: [diskUsage('/'), diskUsage(DATA_DIR)].filter(Boolean),
    alarms: alarmSummary(alarms),
    series: {
      cpu: { unit: '%', points: cpuSeries },
      memory: { unit: 'MiB', points: memorySeries },
      load: { unit: 'load', points: loadSeries },
      disk: { unit: 'KiB/s', points: ioSeries },
      network: { unit: 'kilobits/s', points: networkSeries },
    },
  }
  hostCache.set(range.key, { at: Date.now(), value })
  return value
}

// ---------------------------------------------------------------------------
// Per-instance sampling
// ---------------------------------------------------------------------------

const lastSamples = new Map()
const currentSamples = new Map()
const lastPersisted = new Map()

// Guest memory comes from qemu-guest-agent, not from /proc on the host. Cache it
// because one sample costs a `guest-exec` round trip; the collector refreshes it
// every interval, and a UI read between collections reuses the last value. The
// TTL is deliberately longer than the process interval: memory moves slowly and
// the agent round trip is the expensive part of the collector.
const guestMemory = new Map()
const guestInflight = new Map()
const GUEST_MEMORY_TTL_MS = Math.max(5000, Number(process.env.CJ_GUEST_MEMORY_TTL_MS) || 300000)
// A failed probe must not look like a five-minute outage. Retry on the next
// collector tick; only a successful reading is cached for the longer TTL.
const GUEST_MEMORY_ERROR_TTL_MS = Math.min(GUEST_MEMORY_TTL_MS, Math.max(5000, DEFAULT_INTERVAL_MS))

export function guestMemoryFor(serverId) {
  const entry = guestMemory.get(Number(serverId))
  return entry ? { ...entry.value } : null
}

// `net.connect` answers with raw errno text when the guest-agent socket is
// missing or closed. The dashboard prints this string, so turn the two common
// cases into something an operator can act on instead of a path that explains
// nothing. Anything else is passed through (truncated) for debugging.
function guestAgentReason(error) {
  const message = String(error?.message || error || '')
  // The socket is created by QEMU when it starts: a VM launched before the
  // channel existed can never get it back through a guest reboot, only through a
  // power cycle (a fresh QEMU process with the current launch arguments).
  if (/^connect ENOENT/.test(message)) return 'guest agent channel is not attached (power cycle this VM to attach it)'
  if (/^connect ECONNREFUSED/.test(message)) return 'guest agent is not answering'
  return (message || 'guest agent did not answer').slice(0, 160)
}

async function sampleGuestMemory(row) {
  if (!engine.isRunning(row.id)) {
    guestMemory.delete(row.id)
    return null
  }
  const cached = guestMemory.get(row.id)
  const ttl = cached?.value?.available ? GUEST_MEMORY_TTL_MS : GUEST_MEMORY_ERROR_TTL_MS
  if (cached && Date.now() - cached.atMs < ttl) return cached.value
  if (guestInflight.has(row.id)) return guestInflight.get(row.id)
  const promise = (async () => {
    const at = isoSeconds()
    try {
      const result = await engine.qgaExec(row, ['/bin/cat', '/proc/meminfo'], { timeout: 6000 })
      if (Number(result.exitcode) !== 0) {
        throw new Error(result.stderr.trim() || `guest cat exited ${result.exitcode}`)
      }
      const parsed = parseMeminfo(result.stdout)
      if (!parsed) throw new Error('guest /proc/meminfo could not be parsed')
      const value = { available: true, source: 'qemu-guest-agent', at, ...parsed }
      guestMemory.set(row.id, { atMs: Date.now(), value })
      return value
    } catch (error) {
      const value = {
        available: false,
        source: 'qemu-guest-agent',
        at,
        reason: guestAgentReason(error),
      }
      guestMemory.set(row.id, { atMs: Date.now(), value })
      return value
    } finally {
      guestInflight.delete(row.id)
    }
  })()
  guestInflight.set(row.id, promise)
  return promise
}

// Guest CPU is the guest's own /proc/stat, read through the same agent. It is
// the number `top` shows; cpu_percent above stays the QEMU process reading.
// The collector asks for a fresh delta every tick, so the TTL only matters for
// read paths that reuse the last value between samples.
const guestCpu = new Map()
const guestCpuInflight = new Map()
const guestCpuPrevious = new Map()
const GUEST_CPU_TTL_MS = Math.max(5000, Number(process.env.CJ_GUEST_CPU_TTL_MS) || Math.max(5000, DEFAULT_INTERVAL_MS))
const GUEST_CPU_ERROR_TTL_MS = Math.min(GUEST_CPU_TTL_MS, Math.max(5000, DEFAULT_INTERVAL_MS))

export function guestCpuFor(serverId) {
  const entry = guestCpu.get(Number(serverId))
  return entry ? { ...entry.value } : null
}

async function sampleGuestCpu(row, { force = false } = {}) {
  if (!engine.isRunning(row.id)) {
    guestCpu.delete(row.id)
    guestCpuPrevious.delete(row.id)
    return null
  }
  const cached = guestCpu.get(row.id)
  const ttl = cached?.value?.available ? GUEST_CPU_TTL_MS : GUEST_CPU_ERROR_TTL_MS
  if (!force && cached && Date.now() - cached.atMs < ttl) return cached.value
  if (guestCpuInflight.has(row.id)) return guestCpuInflight.get(row.id)
  const promise = (async () => {
    const atMs = Date.now()
    const at = isoSeconds(new Date(atMs))
    try {
      const result = await engine.qgaExec(row, ['/bin/cat', '/proc/stat'], { timeout: 6000 })
      if (Number(result.exitcode) !== 0) {
        throw new Error(result.stderr.trim() || `guest cat exited ${result.exitcode}`)
      }
      const counters = parseGuestCpuStat(result.stdout)
      if (!counters) throw new Error('guest /proc/stat could not be parsed')
      const previous = guestCpuPrevious.get(row.id)
      // A reboot resets every counter. `btime` distinguishes that from a delta;
      // without a trustworthy identity, fall back to the since-boot average.
      const sameBoot =
        Boolean(previous) &&
        previous.btime !== null &&
        counters.btime !== null &&
        previous.btime === counters.btime &&
        counters.total >= previous.total
      const usage = guestCpuUsage(sameBoot ? previous : null, counters)
      if (!usage) throw new Error('guest CPU counters did not advance')
      const value = {
        available: true,
        source: 'qemu-guest-agent',
        at,
        percent: usage.percent,
        cores: counters.cpus || null,
        user_percent: usage.user_percent,
        system_percent: usage.system_percent,
        irq_percent: usage.irq_percent,
        iowait_percent: usage.iowait_percent,
        steal_percent: usage.steal_percent,
        idle_percent: usage.idle_percent,
        window_seconds: sameBoot ? Math.max(0, Math.round((atMs - previous.atMs) / 1000)) : null,
        since_boot: !sameBoot,
      }
      guestCpu.set(row.id, { atMs, value })
      guestCpuPrevious.set(row.id, { ...counters, atMs })
      return value
    } catch (error) {
      const value = {
        available: false,
        source: 'qemu-guest-agent',
        at,
        reason: guestAgentReason(error),
      }
      guestCpu.set(row.id, { atMs, value })
      return value
    } finally {
      guestCpuInflight.delete(row.id)
    }
  })()
  guestCpuInflight.set(row.id, promise)
  return promise
}

const insertSample = db.prepare(
  `insert or replace into server_metrics
     (server_id, at, cpu_percent, cpu_cores, memory_mb, read_bps, write_bps, threads, uptime_seconds,
      guest_memory_used_mb, guest_memory_free_mb, guest_memory_available_mb, guest_memory_total_mb,
      guest_memory_cache_mb, guest_memory_percent, guest_memory_available_percent,
      guest_cpu_percent, guest_cpu_user_percent, guest_cpu_system_percent, guest_cpu_irq_percent,
      guest_cpu_iowait_percent, guest_cpu_steal_percent, guest_cpu_idle_percent)
   values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
)

function persistSample(row, sample, { force = false } = {}) {
  if (!sample.available) return
  const previous = lastPersisted.get(row.id) || 0
  // A read path can refresh a live card, but it must not keep the history
  // write rate above the collector cadence (the collector passes force).
  if (!force && Date.now() - previous < PERSIST_MIN_MS) return
  lastPersisted.set(row.id, Date.now())
  const cachedGuest = guestMemoryFor(row.id)
  const guest = sample.guest_memory?.available
    ? sample.guest_memory
    : cachedGuest?.available
      ? cachedGuest
      : null
  const cachedGuestCpu = guestCpuFor(row.id)
  const guestCpu = sample.guest_cpu?.available
    ? sample.guest_cpu
    : cachedGuestCpu?.available
      ? cachedGuestCpu
      : null
  insertSample.run(
    row.id,
    sample.at,
    sample.cpu_percent,
    sample.cpu_cores,
    sample.memory_mb,
    sample.read_bps,
    sample.write_bps,
    sample.threads,
    sample.process_uptime_seconds,
    guest?.used_mb ?? null,
    guest?.free_mb ?? null,
    guest?.available_mb ?? null,
    guest?.total_mb ?? null,
    guest?.cache_mb ?? null,
    guest?.percent ?? null,
    guest?.available_percent ?? null,
    guestCpu?.percent ?? null,
    guestCpu?.user_percent ?? null,
    guestCpu?.system_percent ?? null,
    guestCpu?.irq_percent ?? null,
    guestCpu?.iowait_percent ?? null,
    guestCpu?.steal_percent ?? null,
    guestCpu?.idle_percent ?? null
  )
}

export function sampleServer(row, { persist = false } = {}) {
  const atMs = Date.now()
  const cached = currentSamples.get(row.id)
  if (cached && atMs - cached.atMs < 1000) return cached.sample
  const pid = engine.readPid(row.id)
  if (!pid) {
    lastSamples.delete(row.id)
    currentSamples.delete(row.id)
    return {
      available: false,
      source: 'proc',
      reason: 'no QEMU process for this server',
      at: isoSeconds(new Date(atMs)),
    }
  }
  const stat = parseProcStat(readText(`/proc/${pid}/stat`))
  if (!stat) {
    lastSamples.delete(row.id)
    currentSamples.delete(row.id)
    return {
      available: false,
      source: 'proc',
      reason: `QEMU process ${pid} is not readable`,
      pid,
      at: isoSeconds(new Date(atMs)),
    }
  }
  const status = parseProcStatus(readText(`/proc/${pid}/status`))
  const io = parseProcIo(readText(`/proc/${pid}/io`))
  const cpus = Math.max(1, Number(row.cpus) || 1)
  const cpuSeconds = (Number(stat.utime || 0) + Number(stat.stime || 0)) / CLK_TCK
  const memoryMb =
    status.vmRssKb !== null
      ? status.vmRssKb / 1024
      : stat.rssPages !== null
        ? (stat.rssPages * PAGE_SIZE) / 1024 ** 2
        : null
  const processUptime =
    BOOT_TIME && stat.starttime !== null
      ? Math.max(0, atMs / 1000 - (BOOT_TIME + stat.starttime / CLK_TCK))
      : null

  const previous = lastSamples.get(row.id)
  const sameProcess = previous && previous.pid === pid
  const deltaWall = sameProcess ? (atMs - previous.atMs) / 1000 : 0
  const deltaCpu = sameProcess ? cpuSeconds - previous.cpuSeconds : 0
  const cpuPercent = sameProcess && deltaWall > 0.5
    ? cpuPercentFrom(deltaCpu, deltaWall, cpus)
    : processUptime && processUptime > 1
      ? cpuPercentFrom(cpuSeconds, processUptime, cpus)
      : null
  const readBps =
    sameProcess && io.readBytes !== null && previous.readBytes !== null
      ? rateFrom(io.readBytes - previous.readBytes, deltaWall)
      : null
  const writeBps =
    sameProcess && io.writeBytes !== null && previous.writeBytes !== null
      ? rateFrom(io.writeBytes - previous.writeBytes, deltaWall)
      : null

  const sample = {
    available: true,
    source: 'proc',
    at: isoSeconds(new Date(atMs)),
    pid,
    state: stat.state,
    cpus,
    cpu_percent: cpuPercent,
    cpu_cores: cpuPercent === null ? null : Math.round((cpuPercent / 100) * cpus * 100) / 100,
    memory_mb: memoryMb === null ? null : Math.round(memoryMb * 10) / 10,
    memory_percent:
      memoryMb === null || !row.memory ? null : Math.round((memoryMb / (Number(row.memory) * 1024)) * 1000) / 10,
    read_bps: readBps,
    write_bps: writeBps,
    threads: status.threads ?? stat.threads,
    process_uptime_seconds: processUptime === null ? null : Math.round(processUptime),
    // QEMU user-mode networking keeps its counters inside the slirp stack;
    // there is no per-process interface the host can query. Say so.
    network: {
      available: false,
      reason: 'QEMU user-mode networking does not expose guest byte counters to the host',
    },
    disk_image: (() => {
      try {
        const file = engine.diskPath(row.id)
        const statFile = statSync(file)
        return {
          allocated_gb: Math.round((statFile.size / 1024 ** 3) * 100) / 100,
          virtual_gb: Number(row.disk) || null,
        }
      } catch {
        return null
      }
    })(),
  }

  if (sample.available) {
    lastSamples.set(row.id, {
      pid,
      atMs,
      cpuSeconds,
      readBytes: io.readBytes,
      writeBytes: io.writeBytes,
    })
    currentSamples.set(row.id, { atMs, sample })
  }
  if (persist) persistSample(row, sample)
  return sample
}

function sinceIso(seconds) {
  return isoSeconds(new Date(Date.now() - Math.max(1, Number(seconds) || 1) * 1000))
}

export function historyFor(serverId, seconds, points = 120) {
  const rows = db
    .prepare(
      `select at, cpu_percent, memory_mb, read_bps, write_bps,
              guest_memory_used_mb, guest_memory_available_mb, guest_memory_percent,
              guest_cpu_percent
         from server_metrics
        where server_id = ? and at >= ?
        order by at`
    )
    .all(serverId, sinceIso(seconds))
  return downsampleRows(rows, points, [
    'cpu_percent',
    'memory_mb',
    'read_bps',
    'write_bps',
    'guest_memory_used_mb',
    'guest_memory_available_mb',
    'guest_memory_percent',
    'guest_cpu_percent',
  ])
}

function serverJson(row, range, { persist = false, includeAppLog = false } = {}) {
  const type = templates.typeForServer(row) || null
  const image = catalog.IMAGES.find((item) => item.id === row.image_id) || null
  const location = catalog.LOCATIONS.find((item) => item.id === row.location_id) || null
  const samples = sampleServer(row, { persist })
  const guest = guestMemoryFor(row.id)
  const guestCpuSample = guestCpuFor(row.id)
  const metrics = {
    ...samples,
    // `memory_mb` above is the QEMU process RSS (host view). `guest_memory` is
    // what the VM itself reports and is the number the dashboard must use.
    guest_memory: guest || {
      available: false,
      source: 'qemu-guest-agent',
      reason: 'waiting for the first guest sample',
    },
    // `cpu_percent` above is the QEMU process (host view), which also counts
    // host-side work such as 9p file service. `guest_cpu` is the guest's own
    // /proc/stat — the number `top` shows.
    guest_cpu: guestCpuSample || {
      available: false,
      source: 'qemu-guest-agent',
      reason: 'waiting for the first guest sample',
    },
  }
  return {
    id: row.id,
    name: row.name,
    hostname: row.hostname,
    status: row.status,
    created: row.created,
    updated: row.updated,
    cpus: row.cpus,
    memory: row.memory,
    disk: row.disk,
    server_type: type ? { id: type.id, name: type.name, cores: type.cores, memory: type.memory, disk: type.disk } : null,
    image: image ? { id: image.id, name: image.name } : null,
    location: location ? { id: location.id, name: location.name } : null,
    http_port: row.http_port,
    ssh_port: row.ssh_port,
    ssh_public: Boolean(row.ssh_public),
    // The server page shows the keys enrolled on this machine; list responses
    // stay small and skip the seed read.
    ...(includeAppLog ? { ssh_keys: attachedSshKeys(row) } : {}),
    app: appDeployments.serverAppJson(row.id, { includeLog: includeAppLog, includeHistory: includeAppLog }),
    metrics,
    history: historyFor(row.id, range.seconds, range.points),
  }
}

export function listServers(rangeInput = '15m', filterInput = {}) {
  const range = parseRange(rangeInput)
  const raw = { ...filterInput }
  if (raw.type && (raw.typeId === undefined || raw.typeId === null || raw.typeId === '')) {
    const found = templates.findServerType(raw.type)
    if (found) raw.typeId = found.id
  }
  if (raw.location && (raw.locationId === undefined || raw.locationId === null || raw.locationId === '')) {
    const found = catalog.findLocation(raw.location)
    if (found) raw.locationId = found.id
  }
  const filters = normalizeFilters(raw)
  const rows = db.prepare('select * from servers where deleted_at is null order by id').all()
  const counts = countStatuses(rows)
  for (const row of rows) {
    if (['running', 'starting', 'rebuilding'].includes(row.status) && engine.isRunning(row.id)) {
      sampleServer(row, { persist: true })
    }
  }
  const servers = rows
    .filter((row) => serverMatches(row, filters))
    .map((row) => serverJson(row, range))
  return {
    range: { key: range.key, seconds: range.seconds },
    fetched_at: isoSeconds(),
    filters,
    counts,
    servers: sortServers(servers, filters),
  }
}

export function findServer(id, rangeInput = '15m') {
  const row = db.prepare('select * from servers where id = ? and deleted_at is null').get(Number(id))
  if (!row) return null
  const range = parseRange(rangeInput)
  sampleServer(row, { persist: true })
  return {
    range: { key: range.key, seconds: range.seconds },
    fetched_at: isoSeconds(),
    server: serverJson(row, range, { includeAppLog: true }),
  }
}

export async function overview(rangeInput = '15m', filterInput = {}) {
  const [host, servers] = await Promise.all([hostMetrics(rangeInput), Promise.resolve(listServers(rangeInput, filterInput))])
  return { fetched_at: isoSeconds(), host, servers }
}

// ---------------------------------------------------------------------------
// Hetzner-shaped metrics (/v1/servers/:id/metrics)
// ---------------------------------------------------------------------------

export function hetznerMetrics(row, { types = ['cpu', 'disk', 'network'], start, end, step = 60 } = {}) {
  const endDate = end ? new Date(end) : new Date()
  const startDate = start ? new Date(start) : new Date(endDate.getTime() - 30 * 60 * 1000)
  const endMs = Number.isFinite(endDate.getTime()) ? endDate.getTime() : Date.now()
  const startMs = Number.isFinite(startDate.getTime()) ? startDate.getTime() : endMs - 30 * 60 * 1000
  const safeStart = Math.max(startMs, endMs - 24 * 60 * 60 * 1000)
  const rows = db
    .prepare(
      `select at, cpu_percent, memory_mb, read_bps, write_bps,
              guest_memory_used_mb, guest_memory_available_mb, guest_memory_total_mb,
              guest_cpu_percent
         from server_metrics
        where server_id = ? and at >= ? and at <= ?
        order by at`
    )
    .all(row.id, isoSeconds(new Date(safeStart)), isoSeconds(new Date(endMs)))
  return {
    start: new Date(safeStart).toISOString(),
    end: new Date(endMs).toISOString(),
    step: Math.max(30, Math.min(3600, Number(step) || 60)),
    time_series: toHetznerSeries(
      downsampleRows(rows, 240, [
        'cpu_percent',
        'memory_mb',
        'read_bps',
        'write_bps',
        'guest_memory_used_mb',
        'guest_memory_available_mb',
        'guest_memory_total_mb',
        'guest_cpu_percent',
      ]),
      { cpus: row.cpus, types }
    ),
  }
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

let collector = null
let lastPrune = 0
let lastError = 0

function prune() {
  const cutoff = isoSeconds(new Date(Date.now() - RETENTION_HOURS * 60 * 60 * 1000))
  try {
    db.prepare('delete from server_metrics where at < ?').run(cutoff)
  } catch (error) {
    if (Date.now() - lastError > 60000) {
      lastError = Date.now()
      console.error('[monitor] could not prune samples:', error.message)
    }
  }
}

let sampling = false

export async function sampleRunning() {
  if (sampling) return
  sampling = true
  try {
    const rows = db
      .prepare("select * from servers where deleted_at is null and status in ('running','starting','rebuilding')")
      .all()
    const work = []
    for (const row of rows) {
      if (!engine.isRunning(row.id)) continue
      work.push({ row, sample: sampleServer(row, { persist: false }) })
    }
    // Guest sampling is a round trip to each VM; run them in parallel so one
    // slow agent cannot delay every other card.
    await Promise.all(
      work.map(async ({ row, sample }) => {
        try {
          const [guestMemorySample, guestCpuSample] = await Promise.all([
            sampleGuestMemory(row),
            // CPU is a delta between ticks, so the collector asks for a fresh
            // reading every interval instead of reusing the cached one.
            sampleGuestCpu(row, { force: true }),
          ])
          sample.guest_memory = guestMemorySample
          sample.guest_cpu = guestCpuSample
          persistSample(row, sample, { force: true })
        } catch (error) {
          if (Date.now() - lastError > 60000) {
            lastError = Date.now()
            console.error(`[monitor] could not sample server ${row.id}:`, error.message)
          }
        }
      })
    )
    if (Date.now() - lastPrune > 60 * 60 * 1000) {
      lastPrune = Date.now()
      prune()
    }
  } finally {
    sampling = false
  }
}

export function startCollector({ intervalMs = DEFAULT_INTERVAL_MS } = {}) {
  if (collector) return collector
  const interval = Math.max(2000, Math.min(300000, Number(intervalMs) || DEFAULT_INTERVAL_MS))
  void sampleRunning()
  collector = setInterval(() => { void sampleRunning() }, interval)
  collector.unref?.()
  return collector
}

export function stopCollector() {
  if (!collector) return
  clearInterval(collector)
  collector = null
}

export function retentionHours() {
  return RETENTION_HOURS
}

export function dataDir() {
  return path.resolve(DATA_DIR)
}

export { now }
