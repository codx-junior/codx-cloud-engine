// Server, image, location and price catalog.
//
// The catalog is deployment data, not source code. Point CJ_CATALOG_FILE at a
// JSON file to supply the deployment production catalog; otherwise the repository's
// neutral example catalog is used. The JSON shape is documented by
// config/catalog.example.json.

import { readFileSync } from 'node:fs'
import path from 'node:path'

const DEFAULT_CATALOG_FILE = path.join(import.meta.dirname, '..', 'config', 'catalog.example.json')
const configured = String(process.env.CJ_CATALOG_FILE || '').trim()
export const CATALOG_FILE = configured ? path.resolve(configured) : DEFAULT_CATALOG_FILE

let data
try {
  data = JSON.parse(readFileSync(CATALOG_FILE, 'utf8'))
} catch (error) {
  throw new Error(`could not read catalog ${CATALOG_FILE}: ${error.message}`)
}

function requireArray(name) {
  if (!Array.isArray(data[name])) throw new Error(`catalog ${CATALOG_FILE}: ${name} must be an array`)
  return data[name]
}
function requireObject(name) {
  if (!data[name] || typeof data[name] !== 'object' || Array.isArray(data[name])) {
    throw new Error(`catalog ${CATALOG_FILE}: ${name} must be an object`)
  }
  return data[name]
}

export const LOCATIONS = requireArray('locations')
export const DATACENTERS = requireArray('datacenters')
export const IMAGES = requireArray('images')
export const SERVER_TYPES = requireArray('serverTypes')
export const TYPE_ALIASES = requireObject('typeAliases')
export const PRICING = requireObject('pricing')
export const CURRENCY = String(data.currency ?? 'EUR')
export const VAT_RATE = String(data.vatRate ?? '0.00')
export const HOST_ARCH = process.arch === 'arm64' ? 'arm' : 'x86'
export const DEFAULT_LOCATION = LOCATIONS[0] || null

export function typeAvailable(type) {
  return !type?.architecture || type.architecture === HOST_ARCH
}

export function findType(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value)
  const direct = SERVER_TYPES.find((type) => String(type.id) === text || type.name === text)
  if (direct) return direct
  const lower = text.toLowerCase()
  const alias = TYPE_ALIASES[lower] || TYPE_ALIASES[text]
  if (alias) return SERVER_TYPES.find((type) => type.name === alias) || null
  return SERVER_TYPES.find((type) => type.name.toLowerCase() === lower) || null
}

export function findImage(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value)
  return IMAGES.find((image) => String(image.id) === text || image.name === text) || null
}

export function findLocation(value) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value)
  return LOCATIONS.find((location) => String(location.id) === text || location.name === text) || null
}

export function datacenterFor(locationName) {
  return DATACENTERS.find((datacenter) => datacenter.location?.name === locationName) || DATACENTERS[0] || null
}

export function pricing() {
  return {
    currency: CURRENCY,
    vat_rate: VAT_RATE,
    server_types: SERVER_TYPES.map((type) => ({
      id: type.id,
      name: type.name,
      prices: type.prices,
      architecture: type.architecture,
      cpu_vendor: type.cpu_vendor,
      available: typeAvailable(type),
    })),
    ...PRICING,
  }
}
