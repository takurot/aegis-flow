// Shared by the build and browser. Check numeric tokens before Number can round them.
const MAX_DEPTH = 32
const MAX_ARRAY = 10_000
const MAX_FIELDS = 128
const MAX_STRING = 16_384

export function requireLab(condition, message) {
  if (!condition) throw new Error(`Invalid Lab artifact: ${message}`)
}

export function checkBytes(bytes, limit) {
  requireLab(bytes instanceof Uint8Array && bytes.length > 0 && bytes.length <= limit, 'size outside limits')
}

export function fields(value, required, name, optional = []) {
  requireLab(value !== null && typeof value === 'object' && !Array.isArray(value)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key)), `${name} fields`)
}

export const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
export const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_STRING
export const uint = value => Number.isSafeInteger(value) && value >= 0
export const textList = value => Array.isArray(value) && value.every(text)

export async function sha256Hex(bytes) {
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function parseBoundedJson(bytes, limit) {
  checkBytes(bytes, limit)
  let source
  try {
    // Keep a leading BOM visible so it is rejected as part of the JSON grammar.
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error('Invalid Lab artifact: malformed UTF-8')
  }
  const parser = new JsonReader(source)
  const value = parser.value(0)
  parser.space()
  requireLab(parser.offset === source.length, 'unexpected trailing JSON input')
  return value
}

class JsonReader {
  constructor(source) {
    this.source = source
    this.offset = 0
    this.whitespace = /[\t\n\r ]*/y
    this.string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y
    this.number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y
  }

  token(regex) {
    regex.lastIndex = this.offset
    const match = regex.exec(this.source)
    if (match) this.offset = regex.lastIndex
    return match?.[0]
  }

  space() {
    this.token(this.whitespace)
  }

  consume(character) {
    this.space()
    if (this.source[this.offset] !== character) return false
    this.offset += 1
    return true
  }

  readString() {
    const token = this.token(this.string)
    requireLab(token !== undefined && token.length <= MAX_STRING * 6 + 2, 'invalid JSON string token')
    const value = JSON.parse(token)
    requireLab(value.length <= MAX_STRING, 'JSON string size outside limits')
    requireLab(!/[\uD800-\uDFFF]/u.test(value), 'JSON string contains invalid Unicode')
    return value
  }

  value(depth) {
    this.space()
    const next = this.source[this.offset]
    if (next === '"') return this.readString()
    if (next === '{' || next === '[') {
      requireLab(depth < MAX_DEPTH, 'JSON nesting outside limits')
      return next === '{' ? this.object(depth) : this.array(depth)
    }
    for (const [keyword, value] of [['null', null], ['true', true], ['false', false]]) {
      if (this.source.startsWith(keyword, this.offset)) {
        this.offset += keyword.length
        return value
      }
    }
    const numberToken = this.token(this.number)
    requireLab(numberToken !== undefined, 'invalid JSON value')
    const number = Number(numberToken)
    requireLab(/^(?:0|[1-9][0-9]*)$/u.test(numberToken) && uint(number), 'unsupported JSON integer token')
    return number
  }

  object(depth) {
    this.offset += 1
    const entries = new Map()
    if (this.consume('}')) return {}
    do {
      this.space()
      const key = this.readString()
      requireLab(!entries.has(key), 'duplicate JSON field')
      requireLab(entries.size < MAX_FIELDS && this.consume(':'), 'invalid JSON object or too many fields')
      entries.set(key, this.value(depth + 1))
    } while (this.consume(','))
    requireLab(this.consume('}'), 'unclosed JSON object')
    return Object.fromEntries(entries)
  }

  array(depth) {
    this.offset += 1
    const values = []
    if (this.consume(']')) return values
    do {
      requireLab(values.length < MAX_ARRAY, 'JSON array size outside limits')
      values.push(this.value(depth + 1))
    } while (this.consume(','))
    requireLab(this.consume(']'), 'unclosed JSON array')
    return values
  }
}
