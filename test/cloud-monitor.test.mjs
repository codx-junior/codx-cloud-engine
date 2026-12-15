// Pure helpers behind the console's monitoring graphs and deep links.
//
//   npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RANGES,
  chartRows,
  countStatuses,
  cpuPercentFrom,
  downsampleRows,
  guestCpuUsage,
  netdataCpuSeries,
  netdataIoSeries,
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
} from '../lib/metrics.mjs'
import { dashboardSection, isDashboardPath, safeNext } from '../lib/routing.mjs'

test('parseRange only accepts known windows and falls back to 15m', () => {
  assert.equal(parseRange('5m').seconds, RANGES['5m'].seconds)
  assert.equal(parseRange('24h').seconds, 86400)
  assert.equal(parseRange('nonsense').key, '15m')
  assert.equal(parseRange('').key, '15m')
})

test('parseProcStat handles a command name with spaces and parentheses', () => {
  const line =
    '42 (qemu system (x86) 64) S 1 2 3 4 5 6 7 8 9 10 111 222 0 0 20 0 5 0 333 4096 17 18446744073709551615'
  const stat = parseProcStat(line)
  assert.equal(stat.comm, 'qemu system (x86) 64')
  assert.equal(stat.state, 'S')
  assert.equal(stat.utime, 111)
  assert.equal(stat.stime, 222)
  assert.equal(stat.threads, 5)
  assert.equal(stat.starttime, 333)
  assert.equal(stat.vsize, 4096)
  assert.equal(stat.rssPages, 17)
  assert.equal(parseProcStat('nope'), null)
})

test('parseProcStatus and parseProcIo read only the fields they need', () => {
  assert.deepEqual(parseProcStatus('Name:\tqemu\nVmRSS:\t  660 kB\nThreads:\t8\n'), { vmRssKb: 660, threads: 8 })
  assert.deepEqual(parseProcIo('rchar: 1\nread_bytes: 2048\nwrite_bytes: 4096\n'), { readBytes: 2048, writeBytes: 4096 })
  assert.deepEqual(parseProcIo('rchar: 1\n'), { readBytes: null, writeBytes: null })
})

test('parseMeminfo uses MemAvailable and keeps cache separate', () => {
  const mem = parseMeminfo(
    [
      'MemTotal:        8131756 kB',
      'MemFree:          204820 kB',
      'MemAvailable:    7098460 kB',
      'Buffers:          130224 kB',
      'Cached:          6640836 kB',
      'SReclaimable:      12345 kB',
      'Shmem:              1000 kB',
      '',
    ].join('\n')
  )
  assert.equal(mem.total_mb, 7941.2)
  assert.equal(mem.free_mb, 200)
  assert.equal(mem.available_mb, 6932.1)
  assert.equal(mem.used_mb, 1009.1)
  assert.equal(mem.percent, 12.7)
  assert.equal(mem.available_percent, 87.3)
  assert.ok(mem.cache_mb > 6000)
  assert.equal(parseMeminfo('nope'), null)
})

test('parseBtime finds the boot second', () => {
  assert.equal(parseBtime('cpu  1 2 3\nbtime 1797058202\n'), 1797058202)
  assert.equal(parseBtime('nothing'), null)
})

test('parseGuestCpuStat reads the aggregate cpu line, core count and btime', () => {
  const parsed = parseGuestCpuStat(
    [
      'cpu  100 2 50 800 5 1 2 3 4 5',
      'cpu0 100 2 50 800 5 1 2 3 4 5',
      'cpu1 0 0 0 0 0 0 0 0 0 0',
      'intr 1 2 3',
      'btime 1797232896',
    ].join('\n')
  )
  assert.equal(parsed.user, 100)
  assert.equal(parsed.system, 50)
  assert.equal(parsed.idle, 800)
  assert.equal(parsed.iowait, 5)
  assert.equal(parsed.irq, 1)
  assert.equal(parsed.softirq, 2)
  assert.equal(parsed.steal, 3)
  assert.equal(parsed.total, 963)
  assert.equal(parsed.btime, 1797232896)
  assert.equal(parsed.cpus, 2)
  assert.equal(parseGuestCpuStat('cpu  1 2'), null)
  assert.equal(parseGuestCpuStat('nope'), null)
})

test('guestCpuUsage keeps iowait and steal out of the used percentage', () => {
  const before = parseGuestCpuStat('cpu  100 0 50 800 10 0 0 0 0 0\n')
  const after = parseGuestCpuStat('cpu  120 0 60 900 20 0 0 5 0 0\n')
  const usage = guestCpuUsage(before, after)
  // delta: user 20, system 10, iowait 10, steal 5, idle 100 => total 145
  assert.equal(usage.percent, 20.69)
  assert.equal(usage.user_percent, 13.79)
  assert.equal(usage.system_percent, 6.9)
  assert.equal(usage.iowait_percent, 6.9)
  assert.equal(usage.steal_percent, 3.45)
  assert.equal(usage.idle_percent, 68.97)
  assert.equal(guestCpuUsage(before, before), null, 'a stalled guest has no usage')
  assert.equal(guestCpuUsage(null, after).percent, 16.29, 'the first sample is the since-boot average')
  const booted = parseGuestCpuStat('cpu  100 0 50 800 10 0 0 0 0 0\nbtime 100\n')
  const rebooted = parseGuestCpuStat('cpu  10 0 5 80 1 0 0 0 0 0\nbtime 200\n')
  assert.equal(guestCpuUsage(booted, rebooted), null, 'a reboot resets the counters')
})

test('cpuPercentFrom is a percentage of the allocated vCPUs and clamps', () => {
  assert.equal(cpuPercentFrom(1, 1, 1), 100)
  assert.equal(cpuPercentFrom(1, 1, 2), 50)
  assert.equal(cpuPercentFrom(2, 1, 2), 100)
  assert.equal(cpuPercentFrom(3, 1, 1), 100)
  assert.equal(cpuPercentFrom(-1, 1, 1), null)
  assert.equal(cpuPercentFrom(1, 0, 1), null)
})

test('rateFrom refuses to invent a rate for a reset or the first sample', () => {
  assert.equal(rateFrom(1000, 10), 100)
  assert.equal(rateFrom(-1, 10), null)
  assert.equal(rateFrom(1000, 0), null)
})

test('chartRows sorts netdata rows oldest-first and maps labels', () => {
  const rows = chartRows({
    labels: ['time', 'free', 'used'],
    data: [
      [20, 5, 15],
      [10, 8, 12],
    ],
  })
  assert.deepEqual(rows.map((row) => row.at), [10000, 20000])
  assert.deepEqual(rows.map((row) => row.values.used), [12, 15])
})

test('netdata cpu is the sum without idle, memory carries the percentage', () => {
  const cpu = netdataCpuSeries({
    labels: ['time', 'user', 'system', 'idle'],
    data: [[100, 10, 5, 85]],
  })
  assert.equal(cpu[0].value, 15)
  assert.equal(cpu[0].breakdown.user, 10)

  const memory = netdataMemorySeries({
    labels: ['time', 'free', 'used', 'cached', 'buffers'],
    data: [[100, 500, 300, 150, 50]],
  })
  assert.equal(memory[0].total, 1000)
  assert.equal(memory[0].percent, 30)
})

test('disk and network charts normalise netdata sign and dimension names', () => {
  const io = netdataIoSeries({ labels: ['time', 'in', 'out'], data: [[100, 12, -34]] })
  assert.deepEqual(io[0], { at: 100000, read: 12, write: 34 })
  const rx = netdataNetworkSeries({ labels: ['time', 'received', 'sent'], data: [[100, 5, -6]] })
  assert.deepEqual(rx[0], { at: 100000, rx: 5, tx: 6 })
  const legacy = netdataNetworkSeries({ labels: ['time', 'InOctets', 'OutOctets'], data: [[100, 7, 8]] })
  assert.deepEqual(legacy[0], { at: 100000, rx: 7, tx: 8 })
  assert.equal(netdataUptimeSeries({ labels: ['time', 'uptime'], data: [[100, 1234]] })[0].seconds, 1234)
})

test('downsampleRows bounds the point count and keeps averages', () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({
    at: `2026-01-01T00:00:${String(index % 60).padStart(2, '0')}Z`,
    cpu_percent: index,
    memory_mb: index * 2,
  }))
  const sampled = downsampleRows(rows, 10)
  assert.equal(sampled.length, 10)
  assert.ok(sampled[0].at)
  assert.ok(sampled[9].cpu_percent > sampled[0].cpu_percent)
})

test('toHetznerSeries multiplies cpu by the vCPU count and keeps bytes/s disk', () => {
  const rows = [
    { at: '2026-01-01T00:00:00Z', cpu_percent: 25, read_bps: 1000, write_bps: 2000 },
    { at: '2026-01-01T00:01:00Z', cpu_percent: null, read_bps: null, write_bps: 3000 },
  ]
  const series = toHetznerSeries(rows, { cpus: 2, types: ['cpu', 'disk', 'network'] })
  assert.equal(series.cpu.values.length, 1)
  assert.equal(series.cpu.values[0][1], '50')
  assert.equal(series['disk.0.bandwidth.read'].values.length, 1)
  assert.equal(series['disk.0.bandwidth.write'].values.length, 2)
  assert.equal(series['network.0.bandwidth.in'], undefined)
})

test('toHetznerSeries prefers guest CPU and falls back to the QEMU reading', () => {
  const rows = [
    { at: '2026-01-01T00:00:00Z', cpu_percent: 80, guest_cpu_percent: 10 },
    { at: '2026-01-01T00:01:00Z', cpu_percent: 20, guest_cpu_percent: null },
  ]
  const series = toHetznerSeries(rows, { cpus: 2, types: ['cpu'] })
  assert.deepEqual(series.cpu.values.map(([, value]) => value), ['20', '40'])
})

test('toHetznerSeries exposes guest memory as used/available/total', () => {
  const rows = [
    {
      at: '2026-01-01T00:00:00Z',
      guest_memory_used_mb: 1000,
      guest_memory_available_mb: 7000,
      guest_memory_total_mb: 8000,
    },
  ]
  const series = toHetznerSeries(rows, { types: ['memory'] })
  assert.equal(series.memory.values[0][1], '1000')
  assert.equal(series['memory.available'].values[0][1], '7000')
  assert.equal(series['memory.total'].values[0][1], '8000')
})

test('filters normalise comma lists and match by name, status and type', () => {
  const filters = normalizeFilters({ status: 'running,off', typeId: 2, image: 'ubuntu-24.04', q: 'WEB' })
  assert.deepEqual(filters.status, ['running', 'off'])
  const server = {
    id: 7,
    name: 'web-1',
    hostname: 'web-1.vm.example.test',
    status: 'running',
    server_type_id: 2,
    image_name: 'ubuntu-24.04',
    location_id: 1,
  }
  assert.equal(serverMatches(server, filters), true)
  assert.equal(serverMatches(server, { ...filters, q: 'db' }), false)
  assert.equal(serverMatches(server, { ...filters, status: ['off'] }), false)
  assert.equal(serverMatches(server, { ...filters, typeId: 1 }), false)
  assert.equal(serverMatches(server, { ...filters, image: 'debian-12' }), false)
})

test('sorting by memory uses the guest reading when it exists', () => {
  const rows = [
    { id: 1, name: 'a', status: 'running', metrics: { memory_mb: 8000, guest_memory: { used_mb: 500 } } },
    { id: 2, name: 'b', status: 'running', metrics: { memory_mb: 2000, guest_memory: { used_mb: 1500 } } },
  ]
  assert.deepEqual(sortServers(rows, { sort: 'memory', direction: 'desc' }).map((row) => row.id), [2, 1])
})

test('sorting by CPU uses the guest reading when it exists', () => {
  const rows = [
    { id: 1, name: 'a', metrics: { cpu_percent: 90, guest_cpu: { percent: 5 } } },
    { id: 2, name: 'b', metrics: { cpu_percent: 20, guest_cpu: { percent: 50 } } },
    { id: 3, name: 'c', metrics: { cpu_percent: 30, guest_cpu: { available: false } } },
  ]
  assert.deepEqual(sortServers(rows, { sort: 'cpu', direction: 'desc' }).map((row) => row.id), [2, 3, 1])
})

test('countStatuses and sortServers are stable enough for the table', () => {
  const rows = [
    { id: 2, name: 'b', status: 'off', metrics: { cpu_percent: 1 } },
    { id: 1, name: 'a', status: 'running', metrics: { cpu_percent: 10 } },
    { id: 3, name: 'c', status: 'running', metrics: { cpu_percent: 5 } },
  ]
  assert.deepEqual(countStatuses(rows), { total: 3, off: 1, running: 2 })
  assert.deepEqual(sortServers(rows, { sort: 'cpu', direction: 'desc' }).map((row) => row.id), [1, 3, 2])
  assert.deepEqual(sortServers(rows, { sort: 'name' }).map((row) => row.id), [1, 2, 3])
})

test('dashboard deep links are recognised and only the dashboard is a safe next', () => {
  assert.equal(isDashboardPath('/dashboard'), true)
  assert.equal(isDashboardPath('/dashboard/servers'), true)
  assert.equal(isDashboardPath('/dashboardevil'), false)
  assert.deepEqual(dashboardSection('/dashboard/servers/5'), { section: 'servers', id: '5', parts: ['servers', '5'] })
  assert.equal(dashboardSection('/dashboard')?.section, 'overview')
  assert.equal(dashboardSection('/dashboard/')?.section, 'overview')
  assert.equal(dashboardSection('/v1/servers'), null)
  assert.equal(safeNext('/dashboard/servers?status=running'), '/dashboard/servers?status=running')
  assert.equal(safeNext('https://evil.example/'), '/dashboard')
  assert.equal(safeNext('//evil.example/'), '/dashboard')
  assert.equal(safeNext('/dashboard/../v1'), '/dashboard')
  assert.equal(safeNext('/dashboardevil'), '/dashboard')
  assert.equal(safeNext('javascript:alert(1)'), '/dashboard')
})

test('chart helpers keep units readable and never draw a fake zero', async () => {
  const charts = await import('../console/charts.js')
  assert.equal(charts.niceMax(0), 1)
  assert.equal(charts.niceMax(3.2), 5)
  assert.equal(charts.niceMax(120), 200)
  assert.equal(charts.formatValue(null, '%'), '—')
  assert.equal(charts.formatValue(12.5, '%'), '12.5%')
  assert.equal(charts.formatValue(2048, 'MiB'), '2.00 GiB')
  assert.equal(charts.formatDuration(3661), '1h 1m')
  assert.equal(charts.sparkline([1]), '')
  assert.match(charts.sparkline([1, 2, 3]), /<polyline/)
})
