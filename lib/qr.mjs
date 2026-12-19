// Minimal QR Code encoder (byte mode, error correction level M, versions 1-20).
// The admin setup page needs a scannable otpauth QR and the engine ships no
// image/QR dependency, so the encoder is small and self-contained.
//
// References: ISO/IEC 18004 tables for block layout, alignment positions,
// Reed-Solomon over GF(256), format/version BCH codes and the eight masks.

// Level M tables for versions 1-20. A symbol has BLOCKS_M blocks; the total
// data+EC codewords and total EC codewords come from the QR specification.
const TOTAL_CODEWORDS = [
  0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346,
  404, 466, 532, 581, 655, 733, 815, 901, 991, 1085,
]
const BLOCKS_M = [
  0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5,
  5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
]
const EC_CODEWORDS_M = [
  0, 10, 16, 26, 36, 48, 64, 72, 88, 110, 130,
  150, 176, 198, 216, 240, 280, 308, 338, 364, 416,
]
const MAX_VERSION = 20

function alignmentPositions(version) {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const size = 17 + 4 * version
  const intervals = Math.ceil((size - 13) / (2 * count - 2)) * 2
  const positions = [size - 7]
  for (let i = 1; i < count - 1; i += 1) positions[i] = positions[i - 1] - intervals
  positions.push(6)
  return positions.reverse()
}

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const EXP = new Array(512)
const LOG = new Array(256)
{
  let value = 1
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = value
    LOG[value] = i
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]
}

function gfMul(a, b) {
  if (!a || !b) return 0
  return EXP[LOG[a] + LOG[b]]
}

function generatorPolynomial(ecCount) {
  let poly = [1]
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array(poly.length + 1).fill(0)
    const factor = EXP[i]
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], factor)
    }
    poly = next
  }
  return poly
}

function reedSolomon(data, ecCount) {
  const gen = generatorPolynomial(ecCount)
  const remainder = new Array(ecCount).fill(0)
  for (const byte of data) {
    const factor = byte ^ remainder[0]
    remainder.shift()
    remainder.push(0)
    if (!factor) continue
    for (let i = 0; i < ecCount; i += 1) {
      remainder[i] ^= gfMul(gen[i + 1], factor)
    }
  }
  return remainder
}

function dataCodewordCount(version) {
  return TOTAL_CODEWORDS[version] - EC_CODEWORDS_M[version]
}

function blockLayout(version) {
  const total = TOTAL_CODEWORDS[version]
  const dataTotal = dataCodewordCount(version)
  const blocks = BLOCKS_M[version]
  const group2 = total % blocks
  const group1 = blocks - group2
  const totalPerBlock1 = Math.floor(total / blocks)
  const dataPerBlock1 = Math.floor(dataTotal / blocks)
  const ecPerBlock = totalPerBlock1 - dataPerBlock1
  const layout = []
  for (let i = 0; i < group1; i += 1) layout.push([totalPerBlock1, dataPerBlock1, ecPerBlock])
  for (let i = 0; i < group2; i += 1) layout.push([totalPerBlock1 + 1, dataPerBlock1 + 1, ecPerBlock])
  return layout
}

function byteCapacity(version) {
  const countBits = version < 10 ? 8 : 16
  return Math.floor((dataCodewordCount(version) * 8 - 4 - countBits) / 8)
}

function chooseVersion(byteLength) {
  for (let version = 1; version <= MAX_VERSION; version += 1) {
    if (byteLength <= byteCapacity(version)) return version
  }
  throw new Error(`QR payload is too large (${byteLength} bytes)`)
}

function encodeCodewords(bytes, version) {
  const bits = []
  const push = (value, length) => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1)
  }
  push(0b0100, 4)
  push(bytes.length, version < 10 ? 8 : 16)
  for (const byte of bytes) push(byte, 8)
  const dataBits = dataCodewordCount(version) * 8
  const terminator = Math.min(4, dataBits - bits.length)
  for (let i = 0; i < terminator; i += 1) bits.push(0)
  while (bits.length % 8 !== 0) bits.push(0)
  const data = []
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0
    for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j]
    data.push(byte)
  }
  let pad = true
  while (data.length < dataCodewordCount(version)) {
    data.push(pad ? 0xec : 0x11)
    pad = !pad
  }
  const blocks = []
  let offset = 0
  for (const [, dataWords, ecWords] of blockLayout(version)) {
    const blockData = data.slice(offset, offset + dataWords)
    offset += dataWords
    blocks.push({ data: blockData, ec: reedSolomon(blockData, ecWords) })
  }
  const maxData = Math.max(...blocks.map((block) => block.data.length))
  const maxEc = Math.max(...blocks.map((block) => block.ec.length))
  const out = []
  for (let i = 0; i < maxData; i += 1) {
    for (const block of blocks) if (i < block.data.length) out.push(block.data[i])
  }
  for (let i = 0; i < maxEc; i += 1) {
    for (const block of blocks) if (i < block.ec.length) out.push(block.ec[i])
  }
  if (out.length !== TOTAL_CODEWORDS[version]) {
    throw new Error('QR codeword layout does not match the version table')
  }
  return out
}

function bchTypeInfo(data) {
  let value = data << 10
  const generator = 0x537
  for (let bit = 14; bit >= 10; bit -= 1) {
    if (value & (1 << bit)) value ^= generator << (bit - 10)
  }
  return ((data << 10) | value) ^ 0x5412
}

function bchTypeNumber(version) {
  let value = version << 12
  const generator = 0x1f25
  for (let bit = 17; bit >= 12; bit -= 1) {
    if (value & (1 << bit)) value ^= generator << (bit - 12)
  }
  return (version << 12) | value
}

function maskBit(mask, row, col) {
  switch (mask) {
    case 0: return (row + col) % 2 === 0
    case 1: return row % 2 === 0
    case 2: return col % 3 === 0
    case 3: return (row + col) % 3 === 0
    case 4: return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0
    case 5: return ((row * col) % 2) + ((row * col) % 3) === 0
    case 6: return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0
    case 7: return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0
    default: return false
  }
}

function setFunction(matrix, row, col, dark) {
  if (row < 0 || col < 0 || row >= matrix.length || col >= matrix.length) return
  matrix[row][col] = dark
}

function placeFinder(matrix, row, col, size) {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      if (row + r < 0 || row + r >= size || col + c < 0 || col + c >= size) continue
      const dark =
        (r >= 0 && r <= 6 && (c === 0 || c === 6)) ||
        (c >= 0 && c <= 6 && (r === 0 || r === 6)) ||
        (r >= 2 && r <= 4 && c >= 2 && c <= 4)
      matrix[row + r][col + c] = dark
    }
  }
}

function placeAlignment(matrix, version) {
  const positions = alignmentPositions(version)
  const last = positions.length - 1
  for (let i = 0; i < positions.length; i += 1) {
    for (let j = 0; j < positions.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue
      const row = positions[i]
      const col = positions[j]
      for (let r = -2; r <= 2; r += 1) {
        for (let c = -2; c <= 2; c += 1) {
          const dark = Math.max(Math.abs(r), Math.abs(c)) !== 1
          setFunction(matrix, row + r, col + c, dark)
        }
      }
    }
  }
}

function placeTiming(matrix) {
  const size = matrix.length
  for (let i = 8; i < size - 8; i += 1) {
    if (matrix[6][i] === null) matrix[6][i] = i % 2 === 0
    if (matrix[i][6] === null) matrix[i][6] = i % 2 === 0
  }
}

function placeFormatInfo(matrix, mask) {
  const size = matrix.length
  // Error correction level M is encoded as 00.
  const bits = bchTypeInfo((0 << 3) | mask)
  for (let i = 0; i < 15; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    if (i < 6) matrix[i][8] = dark
    else if (i < 8) matrix[i + 1][8] = dark
    else matrix[size - 15 + i][8] = dark
  }
  for (let i = 0; i < 15; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    if (i < 8) matrix[8][size - i - 1] = dark
    else if (i < 9) matrix[8][15 - i - 1 + 1] = dark
    else matrix[8][15 - i - 1] = dark
  }
  matrix[size - 8][8] = true
}

function placeVersionInfo(matrix, version) {
  if (version < 7) return
  const size = matrix.length
  const bits = bchTypeNumber(version)
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    matrix[Math.floor(i / 3)][(i % 3) + size - 8 - 3] = dark
  }
  for (let i = 0; i < 18; i += 1) {
    const dark = ((bits >>> i) & 1) === 1
    matrix[(i % 3) + size - 8 - 3][Math.floor(i / 3)] = dark
  }
}

function placeData(matrix, codewords, mask) {
  const size = matrix.length
  let row = size - 1
  let direction = -1
  let bitIndex = 7
  let byteIndex = 0
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1
    for (;;) {
      for (let c = 0; c < 2; c += 1) {
        const targetCol = col - c
        if (matrix[row][targetCol] !== null) continue
        let dark = false
        if (byteIndex < codewords.length) {
          dark = ((codewords[byteIndex] >>> bitIndex) & 1) === 1
        }
        if (maskBit(mask, row, targetCol)) dark = !dark
        matrix[row][targetCol] = dark
        bitIndex -= 1
        if (bitIndex < 0) {
          byteIndex += 1
          bitIndex = 7
        }
      }
      row += direction
      if (row < 0 || row >= size) {
        row -= direction
        direction = -direction
        break
      }
    }
  }
}

function penalty(matrix) {
  const size = matrix.length
  let score = 0
  const runScore = (length) => (length >= 5 ? 3 + (length - 5) : 0)
  for (let row = 0; row < size; row += 1) {
    let run = 1
    for (let col = 1; col < size; col += 1) {
      if (matrix[row][col] === matrix[row][col - 1]) run += 1
      else {
        score += runScore(run)
        run = 1
      }
    }
    score += runScore(run)
  }
  for (let col = 0; col < size; col += 1) {
    let run = 1
    for (let row = 1; row < size; row += 1) {
      if (matrix[row][col] === matrix[row - 1][col]) run += 1
      else {
        score += runScore(run)
        run = 1
      }
    }
    score += runScore(run)
  }
  for (let row = 0; row < size - 1; row += 1) {
    for (let col = 0; col < size - 1; col += 1) {
      const value = matrix[row][col]
      if (
        value === matrix[row][col + 1] &&
        value === matrix[row + 1][col] &&
        value === matrix[row + 1][col + 1]
      ) {
        score += 3
      }
    }
  }
  const patterns = [
    [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0],
    [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1],
  ]
  const matches = (values, start, pattern) => {
    for (let i = 0; i < pattern.length; i += 1) {
      if (values[start + i] !== Boolean(pattern[i])) return false
    }
    return true
  }
  for (let row = 0; row < size; row += 1) {
    const values = []
    for (let col = 0; col < size; col += 1) values.push(matrix[row][col])
    for (let start = 0; start + 11 <= size; start += 1) {
      for (const pattern of patterns) if (matches(values, start, pattern)) score += 40
    }
  }
  for (let col = 0; col < size; col += 1) {
    const values = []
    for (let row = 0; row < size; row += 1) values.push(matrix[row][col])
    for (let start = 0; start + 11 <= size; start += 1) {
      for (const pattern of patterns) if (matches(values, start, pattern)) score += 40
    }
  }
  let dark = 0
  for (const row of matrix) for (const value of row) if (value) dark += 1
  const percent = (dark * 100) / (size * size)
  score += Math.floor(Math.abs(percent - 50) / 5) * 10
  return score
}

function buildMatrix(version, codewords, mask) {
  const size = 17 + 4 * version
  const matrix = Array.from({ length: size }, () => new Array(size).fill(null))
  placeFinder(matrix, 0, 0, size)
  placeFinder(matrix, size - 7, 0, size)
  placeFinder(matrix, 0, size - 7, size)
  placeAlignment(matrix, version)
  placeTiming(matrix)
  placeFormatInfo(matrix, mask)
  placeVersionInfo(matrix, version)
  placeData(matrix, codewords, mask)
  return matrix
}

export function qrMatrix(text, { mask: forcedMask = null } = {}) {
  const bytes = Buffer.from(String(text), 'utf8')
  const version = chooseVersion(bytes.length)
  const codewords = encodeCodewords(bytes, version)
  let best = null
  for (let mask = 0; mask < 8; mask += 1) {
    if (forcedMask !== null && mask !== forcedMask) continue
    const matrix = buildMatrix(version, codewords, mask)
    const score = penalty(matrix)
    if (!best || score < best.score) best = { matrix, mask, score, version }
  }
  return best
}

export function qrSvg(text, { margin = 4, dark = '#0e0e12', light = '#ffffff', label = 'QR code' } = {}) {
  const { matrix } = qrMatrix(text)
  const size = matrix.length
  const extent = size + margin * 2
  const path = []
  for (let row = 0; row < size; row += 1) {
    for (let col = 0; col < size; col += 1) {
      if (!matrix[row][col]) continue
      path.push(`M${col + margin} ${row + margin}h1v1h-1z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${extent} ${extent}" width="240" height="240" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${extent}" height="${extent}" fill="${light}"/><path d="${path.join('')}" fill="${dark}"/></svg>`
}
