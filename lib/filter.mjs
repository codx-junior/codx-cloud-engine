// A small SQL-like filter language over the analytics event columns.
//
// This is deliberately not raw SQL. Operators can write
//
//   status >= 400 AND path LIKE '/api/%' AND country = 'ES'
//   bot = 1 OR threat = 'dotfiles'
//   client_ip IN ('203.0.113.10', '198.51.100.7')
//   duration_ms BETWEEN 100 AND 2000
//
// The parser only accepts allowlisted columns, a fixed set of operators and
// literal values; every value becomes a bound SQLite parameter and column
// names come from the table below. There are no functions, subqueries, joins or
// comments, so the expression cannot escape the traffic_events row.


export class FilterError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FilterError'
    this.status = 400
    this.code = 'invalid_filter'
  }
}

const normalizeAddress = (value) => {
  let ip = String(value).trim().replace(/^\[|\]$/g, '')
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i)
  if (mapped) ip = mapped[1]
  return ip
}

const FIELDS = {
  ip: { column: 'client_ip', type: 'text', normalize: (value) => normalizeAddress(value) },
  client_ip: { column: 'client_ip', type: 'text', normalize: (value) => normalizeAddress(value) },
  country: { column: 'country', type: 'text', normalize: (value) => String(value).toUpperCase() },
  server_id: { column: 'server_id', type: 'int' },
  // The server label is the name operators see and click. It is resolved from
  // the server row (whose id the traffic row keeps), not copied into every
  // request, so renaming a server also updates historical queries.
  server: {
    column: "lower((select name from servers where servers.id = traffic_events.server_id))",
    type: 'text',
    normalize: (value) => String(value).toLowerCase(),
  },
  host: { column: 'host', type: 'text' },
  path: { column: 'path', type: 'text' },
  method: { column: 'method', type: 'text', normalize: (value) => String(value).toUpperCase() },
  status: { column: 'status', type: 'int' },
  bytes: { column: 'bytes', type: 'int' },
  duration_ms: { column: 'duration_ms', type: 'int' },
  visitor: { column: 'visitor', type: 'text' },
  device: { column: 'device', type: 'text', normalize: (value) => String(value).toLowerCase() },
  bot: { column: 'bot', type: 'bool' },
  pageview: { column: 'pageview', type: 'bool' },
  source: { column: 'source', type: 'text', normalize: (value) => String(value).toLowerCase() },
  referrer_host: { column: 'referrer_host', type: 'text' },
  referrer: { column: 'referrer_host', type: 'text' },
  threat: { column: 'threat', type: 'text', normalize: (value) => String(value).toLowerCase() },
  threat_category: { column: 'threat_category', type: 'text', normalize: (value) => String(value).toLowerCase() },
  category: { column: 'threat_category', type: 'text', normalize: (value) => String(value).toLowerCase() },
  severity: { column: 'severity', type: 'text', normalize: (value) => String(value).toLowerCase() },
  effective: { column: 'effective', type: 'bool' },
  blocked: { column: 'blocked', type: 'bool' },
  at: { column: 'at', type: 'time' },
}

export const FILTER_FIELDS = Object.freeze(
  Object.fromEntries(Object.entries(FIELDS).map(([name, definition]) => [name, { column: definition.column, type: definition.type }]))
)

const KEYWORDS = new Set(['and', 'or', 'not', 'like', 'in', 'is', 'null', 'between', 'true', 'false'])
const MAX_QUERY = 2000
const MAX_TOKENS = 300

function tokenize(source) {
  const tokens = []
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === "'") {
      let value = ''
      let cursor = index + 1
      let closed = false
      while (cursor < source.length) {
        if (source[cursor] === "'") {
          if (source[cursor + 1] === "'") {
            value += "'"
            cursor += 2
            continue
          }
          closed = true
          cursor += 1
          break
        }
        value += source[cursor]
        cursor += 1
      }
      if (!closed) throw new FilterError('unterminated string literal')
      tokens.push({ type: 'string', value, at: index })
      index = cursor
    } else if (/[0-9]/.test(char) || (char === '-' && /[0-9]/.test(source[index + 1] || ''))) {
      const match = source.slice(index).match(/^-?\d+(?:\.\d+)?/)
      tokens.push({ type: 'number', value: Number(match[0]), at: index })
      index += match[0].length
    } else if (/[A-Za-z_]/.test(char)) {
      const match = source.slice(index).match(/^[A-Za-z_][A-Za-z0-9_]*/)
      tokens.push({ type: 'ident', value: match[0], at: index })
      index += match[0].length
    } else {
      const two = source.slice(index, index + 2)
      if (['!=', '<>', '>=', '<='].includes(two)) {
        tokens.push({ type: 'op', value: two, at: index })
        index += 2
      } else if (['=', '<', '>', '(', ')', ','].includes(char)) {
        tokens.push({ type: 'op', value: char, at: index })
        index += 1
      } else {
        throw new FilterError(`unexpected character "${char}" at ${index + 1}`)
      }
    }
    if (tokens.length > MAX_TOKENS) throw new FilterError('query is too long')
  }
  return tokens
}

class Parser {
  constructor(tokens) {
    this.tokens = tokens
    this.position = 0
    this.params = []
    this.fields = new Set()
    this.depth = 0
  }

  peek() {
    return this.tokens[this.position] || null
  }

  next() {
    return this.tokens[this.position++] || null
  }

  keyword(word) {
    const token = this.peek()
    return token && token.type === 'ident' && token.value.toLowerCase() === word
  }

  matchKeyword(word) {
    if (!this.keyword(word)) return false
    this.position += 1
    return true
  }

  expectKeyword(word) {
    if (!this.matchKeyword(word)) throw new FilterError(`expected ${word.toUpperCase()}`)
  }

  matchOp(value) {
    const token = this.peek()
    if (token && token.type === 'op' && token.value === value) {
      this.position += 1
      return true
    }
    return false
  }

  expectOp(value) {
    if (!this.matchOp(value)) throw new FilterError(`expected "${value}"`)
  }

  parse() {
    if (!this.tokens.length) throw new FilterError('empty filter')
    this.depth += 1
    const expression = this.parseOr()
    this.depth -= 1
    if (this.position < this.tokens.length) {
      throw new FilterError(`unexpected token "${this.peek().value}"`)
    }
    return { sql: expression, params: this.params, fields: [...this.fields] }
  }

  parseOr() {
    let left = this.parseAnd()
    while (this.matchKeyword('or')) {
      left = `(${left} OR ${this.parseAnd()})`
    }
    return left
  }

  parseAnd() {
    let left = this.parseNot()
    while (this.matchKeyword('and')) {
      left = `(${left} AND ${this.parseNot()})`
    }
    return left
  }

  parseNot() {
    if (this.matchKeyword('not')) return `(NOT ${this.parseNot()})`
    return this.parsePrimary()
  }

  parsePrimary() {
    if (this.matchOp('(')) {
      this.depth += 1
      if (this.depth > 40) throw new FilterError('filter is nested too deeply')
      const inner = this.parseOr()
      this.depth -= 1
      this.expectOp(')')
      return `(${inner})`
    }
    return this.parseComparison()
  }

  parseField() {
    const token = this.next()
    if (!token || token.type !== 'ident') throw new FilterError('expected a field name')
    const name = token.value.toLowerCase()
    const definition = FIELDS[name]
    if (!definition) {
      throw new FilterError(`unknown field "${token.value}"; allowed: ${Object.keys(FIELDS).join(', ')}`)
    }
    this.fields.add(name)
    return definition
  }

  coerce(definition, token) {
    if (!token) throw new FilterError('expected a value')
    if (definition.type === 'time') {
      if (token.type === 'number') return token.value
      if (token.type === 'string') {
        const parsed = Date.parse(token.value)
        if (!Number.isFinite(parsed)) throw new FilterError(`"${token.value}" is not an ISO date/time`)
        return parsed
      }
      throw new FilterError('time values must be quoted ISO timestamps or epoch milliseconds')
    }
    if (definition.type === 'int') {
      let number = null
      if (token.type === 'number') number = token.value
      else if (token.type === 'string' && /^-?\d+$/.test(token.value)) number = Number(token.value)
      if (!Number.isInteger(number)) throw new FilterError(`expected an integer, got "${token.value}"`)
      return number
    }
    if (definition.type === 'bool') {
      if (token.type === 'ident' && ['true', 'false'].includes(token.value.toLowerCase())) {
        return token.value.toLowerCase() === 'true' ? 1 : 0
      }
      if (token.type === 'number' && (token.value === 0 || token.value === 1)) return token.value
      if (token.type === 'string' && ['true', 'false', '0', '1'].includes(token.value.toLowerCase())) {
        const text = token.value.toLowerCase()
        return text === 'true' || text === '1' ? 1 : 0
      }
      throw new FilterError('expected true, false, 0 or 1')
    }
    if (token.type !== 'string') throw new FilterError('expected a quoted string')
    return definition.normalize ? definition.normalize(token.value) : token.value
  }

  parseComparison() {
    const definition = this.parseField()
    const column = definition.column
    const isText = definition.type === 'text'

    if (this.matchKeyword('is')) {
      const negated = this.matchKeyword('not')
      this.expectKeyword('null')
      return `${column} IS ${negated ? 'NOT ' : ''}NULL`
    }

    let negated = false
    if (this.matchKeyword('not')) negated = true

    if (this.matchKeyword('like')) {
      if (!isText) throw new FilterError('LIKE only applies to text fields')
      const value = this.coerce(definition, this.next())
      this.params.push(value)
      return `${column} ${negated ? 'NOT ' : ''}LIKE ?`
    }

    if (this.matchKeyword('in')) {
      this.expectOp('(')
      const values = []
      if (this.matchOp(')')) throw new FilterError('IN needs at least one value')
      for (;;) {
        values.push(this.coerce(definition, this.next()))
        if (this.matchOp(')')) break
        this.expectOp(',')
        if (values.length >= 100) throw new FilterError('IN list is limited to 100 values')
      }
      this.params.push(...values)
      return `${column} ${negated ? 'NOT ' : ''}IN (${values.map(() => '?').join(', ')})`
    }

    if (this.matchKeyword('between')) {
      const low = this.coerce(definition, this.next())
      this.expectKeyword('and')
      const high = this.coerce(definition, this.next())
      this.params.push(low, high)
      return `${negated ? 'NOT ' : ''}(${column} BETWEEN ? AND ?)`
    }

    if (negated) throw new FilterError('NOT must be followed by LIKE, IN or BETWEEN')

    const token = this.next()
    if (!token || token.type !== 'op' || !['=', '!=', '<>', '>=', '<=', '>', '<'].includes(token.value)) {
      throw new FilterError(`expected a comparison operator after ${column}`)
    }
    if (definition.type === 'bool' && !['=', '!=', '<>'].includes(token.value)) {
      throw new FilterError('boolean fields only support = and !=')
    }
    const value = this.coerce(definition, this.next())
    this.params.push(value)
    const operator = token.value === '<>' ? '!=' : token.value
    return `${column} ${operator} ?`
  }
}

export function compileFilter(input) {
  // Accept an optional leading WHERE so a pasted SQL predicate (`WHERE status
  // = 404`) works, but never a full SELECT statement.
  const source = String(input ?? '').trim().replace(/^where\s+/i, '')
  if (!source) return null
  if (source.length > MAX_QUERY) throw new FilterError(`filter is limited to ${MAX_QUERY} characters`)
  const tokens = tokenize(source)
  const result = new Parser(tokens).parse()
  return { sql: result.sql, params: result.params, fields: result.fields }
}

// Exposed for the UI help text and tests.
export function fieldNames() {
  return Object.keys(FIELDS)
}
