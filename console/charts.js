// Dependency-free SVG charts for the operator console.
//
// The dashboard only needs a few shapes: a time series (line or area), a
// stacked breakdown, and a sparkline in a table. Drawing them as SVG keeps the
// console one static bundle and makes "no data" explicit instead of a flat
// line at zero.

const COLORS = ['#dc28aa', '#3ddc97', '#5aa9ff', '#f5b942', '#ff5d6c', '#b48cff']

export function chartColor(index) {
  return COLORS[index % COLORS.length]
}

export function clamp(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return min
  return Math.min(max, Math.max(min, number))
}

export function niceMax(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return 1
  const exponent = Math.floor(Math.log10(number))
  const power = 10 ** exponent
  const fraction = number / power
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10
  return nice * power
}

export function formatValue(value, unit = '') {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return '—'
  const number = Number(value)
  if (unit === '%') return `${number.toFixed(number >= 10 ? 1 : 2)}%`
  if (unit === 'load') return number.toFixed(2)
  if (unit === 'MiB') return number >= 1024 ? `${(number / 1024).toFixed(2)} GiB` : `${number.toFixed(1)} MiB`
  if (unit === 'KiB/s') return number >= 1024 ? `${(number / 1024).toFixed(2)} MiB/s` : `${number.toFixed(1)} KiB/s`
  if (unit === 'kilobits/s') return number >= 1000 ? `${(number / 1000).toFixed(2)} Mbit/s` : `${number.toFixed(1)} kbit/s`
  if (unit === 'bytes/s') {
    if (number >= 1024 ** 2) return `${(number / 1024 ** 2).toFixed(2)} MiB/s`
    if (number >= 1024) return `${(number / 1024).toFixed(2)} KiB/s`
    return `${number.toFixed(0)} B/s`
  }
  return number.toFixed(number >= 10 ? 1 : 2)
}

export function formatTime(at, rangeSeconds = 3600) {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  if (rangeSeconds >= 86400) {
    return date.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

export function formatDuration(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value < 0) return '—'
  const total = Math.round(value)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  if (days) return `${days}d ${hours}h`
  if (hours) return `${hours}h ${minutes}m`
  if (minutes) return `${minutes}m ${secs}s`
  return `${secs}s`
}

function axisMax(series, explicit) {
  if (explicit !== null && explicit !== undefined) return Math.max(0.0001, Number(explicit))
  let max = 0
  for (const item of series) {
    for (const point of item.points || []) {
      const value = Number(point.value)
      if (Number.isFinite(value) && value > max) max = value
    }
  }
  return niceMax(max || 1)
}

function seriesPoints(series, start, end, width, height, max, stacked) {
  const left = 42
  const right = 8
  const top = 10
  const bottom = 20
  const plotWidth = Math.max(1, width - left - right)
  const plotHeight = Math.max(1, height - top - bottom)
  const xOf = (at) => left + ((Number(at) - start) / Math.max(1, end - start)) * plotWidth
  const yOf = (value) => top + plotHeight - (clamp(value, 0, max) / Math.max(0.0001, max)) * plotHeight

  if (!stacked) {
    return series.map((item) => ({
      ...item,
      points: (item.points || [])
        .filter((point) => Number.isFinite(Number(point.at)) && Number.isFinite(Number(point.value)))
        .map((point) => ({ at: Number(point.at), value: Number(point.value), x: xOf(point.at), y: yOf(point.value) })),
    }))
  }

  // Stacked: union the timestamps in order and carry each series forward.
  // netdata's memory series share timestamps, so this is a direct sum there.
  const timestamps = [...new Set(series.flatMap((item) => (item.points || []).map((point) => Number(point.at))))]
    .filter((at) => Number.isFinite(at))
    .sort((a, b) => a - b)
  const byTime = series.map((item) => new Map((item.points || []).map((point) => [Number(point.at), Number(point.value)])))
  const running = new Array(series.length).fill(0)
  const layers = series.map((item) => ({ ...item, points: [] }))
  for (const at of timestamps) {
    let base = 0
    for (let index = 0; index < series.length; index += 1) {
      const value = byTime[index].get(at)
      const current = Number.isFinite(value) ? value : running[index]
      running[index] = current
      layers[index].points.push({
        at,
        value: current,
        x: xOf(at),
        y: yOf(base + current),
        baseY: yOf(base),
        total: base + current,
      })
      base += current
    }
  }
  return layers
}

function pathOf(points) {
  if (!points.length) return ''
  return points.map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ')
}

export function sparkline(values, { width = 120, height = 28, color = '#dc28aa' } = {}) {
  const points = (Array.isArray(values) ? values : [])
    .map((point) => {
      if (point === null || point === undefined) return NaN
      return typeof point === 'number' ? point : Number(point?.value)
    })
    .filter((value) => Number.isFinite(value))
  if (points.length < 2) return ''
  const max = Math.max(...points, 0.0001)
  const min = Math.min(...points, 0)
  const spread = Math.max(max - min, 0.0001)
  const step = width / (points.length - 1)
  const path = points
    .map((value, index) => `${(index * step).toFixed(2)},${(height - 2 - ((value - min) / spread) * (height - 4)).toFixed(2)}`)
    .join(' ')
  return `<svg class="cj-spark-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="trend">
    <polyline points="${path}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" />
  </svg>`
}

// The main entry: returns the markup, then wires the hover readout. Every
// chart gets a stable x window (start/end) so two charts in the same view line
// up even when their samples arrive a second apart.
export function renderTimeChart(container, config) {
  if (!container) return
  const {
    series = [],
    unit = '',
    start,
    end,
    max = null,
    height = 150,
    stacked = false,
    empty = 'No samples in this range yet.',
  } = config
  const width = Math.max(300, Math.round(container.clientWidth || 640))
  const usable = series.filter((item) => (item.points || []).length)
  if (!usable.length) {
    container.innerHTML = `<div class="cj-chart-empty">${empty}</div>`
    return
  }
  const yMax = axisMax(usable, max)
  const startMs = Number(start)
  const endMs = Number(end)
  const layers = seriesPoints(usable, startMs, endMs, width, height, yMax, stacked)
  const left = 42
  const right = 8
  const top = 10
  const bottom = 20
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  const xOf = (at) => left + ((Number(at) - startMs) / Math.max(1, endMs - startMs)) * plotWidth
  const yOf = (value) => top + plotHeight - (clamp(value, 0, yMax) / yMax) * plotHeight

  const ticks = []
  const tickCount = 3
  for (let index = 0; index <= tickCount; index += 1) {
    const value = (yMax / tickCount) * index
    ticks.push({ value, y: yOf(value) })
  }

  const timeMarks = [startMs, startMs + (endMs - startMs) / 2, endMs]
  const rangeSeconds = (endMs - startMs) / 1000
  const defs = []
  const areas = []
  const lines = []

  if (stacked) {
    for (const layer of layers) {
      if (!layer.points.length) continue
      const forward = layer.points.map((point) => `${point.x.toFixed(2)},${point.y.toFixed(2)}`)
      const backward = [...layer.points].reverse().map((point) => `${point.x.toFixed(2)},${point.baseY.toFixed(2)}`)
      areas.push(
        `<path d="M${forward.join(' L')} L${backward.join(' L')} Z" fill="${layer.color}" fill-opacity="0.55" stroke="${layer.color}" stroke-width="1" />`
      )
    }
  } else {
    for (const item of layers) {
      const line = pathOf(item.points)
      if (!line) continue
      if (item.fill !== false) {
        const area = `${line} L${xOf(item.points[item.points.length - 1].at).toFixed(2)},${(top + plotHeight).toFixed(2)} L${xOf(item.points[0].at).toFixed(2)},${(top + plotHeight).toFixed(2)} Z`
        const gradientId = `grad-${String(item.key || item.label || 'series').replace(/[^a-zA-Z0-9_-]/g, '-')}`
        defs.push(
          `<linearGradient id="${gradientId}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${item.color}" stop-opacity=".32"/><stop offset="1" stop-color="${item.color}" stop-opacity="0"/></linearGradient>`
        )
        areas.push(`<path d="${area}" fill="url(#${gradientId})" />`)
      }
      lines.push(
        `<path d="${line}" fill="none" stroke="${item.color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" />`
      )
    }
  }

  const legend = usable
    .map(
      (item) =>
        `<span class="cj-legend-item"><i style="background:${item.color}"></i>${escapeHtml(item.label || item.key || '')}</span>`
    )
    .join('')

  container.innerHTML = `<div class="cj-chart">
    <div class="cj-chart-legend">${legend}<span class="cj-chart-unit">${escapeHtml(unit)}</span></div>
    <div class="cj-chart-canvas" data-chart>
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(config.label || 'time series')}">
        ${defs.join('')}
        ${ticks
          .map(
            (tick) =>
              `<line x1="${left}" x2="${width - right}" y1="${tick.y.toFixed(2)}" y2="${tick.y.toFixed(2)}" class="cj-grid-line" />
               <text x="${left - 6}" y="${(tick.y + 3).toFixed(2)}" class="cj-axis-text" text-anchor="end">${escapeHtml(formatValue(tick.value, unit))}</text>`
          )
          .join('')}
        ${timeMarks
          .map(
            (at, index) =>
              `<text x="${xOf(at).toFixed(2)}" y="${height - 4}" class="cj-axis-text" text-anchor="${index === 0 ? 'start' : index === 2 ? 'end' : 'middle'}">${escapeHtml(formatTime(at, rangeSeconds))}</text>`
          )
          .join('')}
        ${areas.join('')}
        ${lines.join('')}
        <line class="cj-hover-line" x1="0" x2="0" y1="${top}" y2="${top + plotHeight}" style="display:none" />
        <rect class="cj-hover-overlay" x="${left}" y="${top}" width="${plotWidth}" height="${plotHeight}" fill="transparent" />
      </svg>
      <div class="cj-chart-tip" style="display:none"></div>
    </div>
  </div>`

  const svg = container.querySelector('svg')
  const overlay = container.querySelector('.cj-hover-overlay')
  const hoverLine = container.querySelector('.cj-hover-line')
  const tip = container.querySelector('.cj-chart-tip')

  const nearest = (at) => {
    let best = null
    let bestDistance = Infinity
    for (const item of layers) {
      for (const point of item.points || []) {
        const distance = Math.abs(Number(point.at) - at)
        if (distance < bestDistance) {
          bestDistance = distance
          best = { at: Number(point.at) }
        }
      }
    }
    return best
  }

  overlay.addEventListener('mousemove', (event) => {
    const bounds = svg.getBoundingClientRect()
    const ratio = (event.clientX - bounds.left) / Math.max(1, bounds.width)
    const at = startMs + ratio * (endMs - startMs)
    const found = nearest(at)
    if (!found) return
    const x = xOf(found.at)
    const scale = bounds.width / width
    hoverLine.setAttribute('x1', x.toFixed(2))
    hoverLine.setAttribute('x2', x.toFixed(2))
    hoverLine.style.display = 'block'
    const rows = layers
      .map((item) => {
        const point = (item.points || []).find((entry) => Number(entry.at) === found.at)
        const value = stacked ? point?.total : point?.value
        return `<div><i style="background:${item.color}"></i><span>${escapeHtml(item.label || '')}</span><strong>${escapeHtml(formatValue(value, unit))}</strong></div>`
      })
      .join('')
    tip.innerHTML = `<div class="cj-tip-time">${escapeHtml(formatTime(found.at, rangeSeconds))}</div>${rows}`
    tip.style.display = 'block'
    const px = Math.max(8, Math.min(x * scale - 80, bounds.width - 168))
    tip.style.left = `${px}px`
    tip.style.top = '8px'
  })
  overlay.addEventListener('mouseleave', () => {
    hoverLine.style.display = 'none'
    tip.style.display = 'none'
  })
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character])
}
