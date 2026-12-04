/**
 * @fileoverview Syncs mobile library stop records from MobileLibraries.org into src/data/mobiles/.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MOBILE_LIBRARIES_API_BASE,
  normalizeMobileStop
} from '../src/lib/directory/mobileStopHelpers.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_OUTPUT_DIR = path.join(ROOT_DIR, 'src', 'data', 'mobiles')
const AUTHORITIES_LOOKUP_PATH = path.join(
  ROOT_DIR,
  'src',
  'data',
  'cms-lookups',
  'authorities.json'
)
const DEFAULT_STOPS_URL = `${MOBILE_LIBRARIES_API_BASE}/stops?limit=20000`
const MIN_EXPECTED_STOPS = 100
const FETCH_TIMEOUT_MS = 30_000

/**
 * Load known authority GSS codes from the generated CMS lookup table.
 * @param {string} [lookupPath]
 * @returns {Set<string>}
 */
export function loadKnownAuthorityCodes(lookupPath = AUTHORITIES_LOOKUP_PATH) {
  const records = JSON.parse(readFileSync(lookupPath, 'utf8'))
  return new Set(
    (Array.isArray(records) ? records : [])
      .map((entry) => (typeof entry?.code === 'string' ? entry.code.trim() : ''))
      .filter(Boolean)
  )
}

/**
 * Fetch JSON array from a single URL with timeout.
 * @param {string} url
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function fetchStopsFromUrl(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'LibraryCommons-MobileSync/1.0 (+https://libraryon.org)'
    }
  })
  if (!response.ok) {
    throw new Error(`MobileLibraries.org API returned HTTP ${response.status} for ${url}`)
  }
  const payload = await response.json()
  if (!Array.isArray(payload)) {
    throw new Error(`MobileLibraries.org API response from ${url} was not a JSON array`)
  }
  return payload
}

/**
 * Fetch raw mobile stop records from MobileLibraries.org with retry and optional fallback URL.
 * @param {string} [url]
 * @param {string} [fallbackUrl]
 * @returns {Promise<{ rawStops: Array<Record<string, any>>, sourceUrl: string }>}
 */
export async function fetchRawMobileStops(
  url = process.env.MOBILE_STOPS_API_URL || DEFAULT_STOPS_URL,
  fallbackUrl = process.env.MOBILE_STOPS_FALLBACK_URL || ''
) {
  const candidates = [url, url, ...(fallbackUrl ? [fallbackUrl] : [])]
  let lastError = null
  for (const candidate of candidates) {
    try {
      const rawStops = await fetchStopsFromUrl(candidate)
      return { rawStops, sourceUrl: candidate }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError
}

/**
 * Normalize, validate, and sort raw stops against known UK library authorities.
 * @param {Array<Record<string, any>>} rawStops
 * @param {Set<string>} knownAuthorityCodes
 * @returns {{ stops: Array<Record<string, any>>, skippedInvalid: number, skippedUnknownAuthority: number }}
 */
export function prepareMobileStops(rawStops, knownAuthorityCodes) {
  const stops = []
  const seenIds = new Set()
  let skippedInvalid = 0
  let skippedUnknownAuthority = 0

  for (const raw of Array.isArray(rawStops) ? rawStops : []) {
    const normalized = normalizeMobileStop(raw)
    if (!normalized) {
      skippedInvalid += 1
      continue
    }
    if (knownAuthorityCodes.size > 0 && !knownAuthorityCodes.has(normalized.authorityCode)) {
      skippedUnknownAuthority += 1
      continue
    }
    if (seenIds.has(normalized.id)) continue
    seenIds.add(normalized.id)
    stops.push(normalized)
  }

  stops.sort((a, b) => a.id - b.id)
  return { stops, skippedInvalid, skippedUnknownAuthority }
}

/**
 * Serialize stops with one compact JSON object per line for minimal git diffs and fast build parsing.
 * @param {Array<Record<string, any>>} stops
 * @returns {string}
 */
export function serializeStopsJson(stops) {
  if (!stops.length) return '[]\n'
  return `[\n  ${stops.map((stop) => JSON.stringify(stop)).join(',\n  ')}\n]\n`
}

/**
 * Sync mobile stops to disk with an abort-on-empty guard.
 * @param {{ outputDir?: string, rawStops?: Array<Record<string, any>>, minExpected?: number }} [options]
 */
export async function syncMobileStops(options = {}) {
  const outputDir = options.outputDir || DEFAULT_OUTPUT_DIR
  const minExpected = options.minExpected ?? MIN_EXPECTED_STOPS
  const knownAuthorityCodes = loadKnownAuthorityCodes()
  const fetched = options.rawStops
    ? { rawStops: options.rawStops, sourceUrl: DEFAULT_STOPS_URL }
    : await fetchRawMobileStops()
  const { rawStops, sourceUrl } = fetched

  const { stops, skippedInvalid, skippedUnknownAuthority } = prepareMobileStops(
    rawStops,
    knownAuthorityCodes
  )

  if (stops.length < minExpected) {
    throw new Error(
      `Refusing to overwrite mobile stops: expected at least ${minExpected} valid stops, got ${stops.length}`
    )
  }

  const stopsPath = path.join(outputDir, 'stops.json')
  const metadataPath = path.join(outputDir, 'metadata.json')
  const serializedStops = serializeStopsJson(stops)

  if (existsSync(stopsPath) && existsSync(metadataPath)) {
    const existingStops = readFileSync(stopsPath, 'utf8')
    if (existingStops === serializedStops) {
      const existingMetadata = JSON.parse(readFileSync(metadataPath, 'utf8'))
      return { ...existingMetadata, unchanged: true }
    }
  }

  mkdirSync(outputDir, { recursive: true })
  writeFileSync(stopsPath, serializedStops, 'utf8')

  const publicStops = stops.filter((stop) => stop.type === 'Public').length
  const privateStops = stops.length - publicStops
  const authorityCount = new Set(stops.map((stop) => stop.authorityCode)).size

  const metadata = {
    lastUpdated: new Date().toISOString(),
    source: 'https://www.mobilelibraries.org',
    apiUrl: sourceUrl,
    totalStops: stops.length,
    publicStops,
    privateStops,
    authorityCount,
    skippedInvalid,
    skippedUnknownAuthority
  }
  writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, 'utf8')

  return metadata
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  syncMobileStops()
    .then((metadata) => {
      if (metadata.unchanged) {
        console.log(
          `Mobile stops unchanged (${metadata.totalStops} stops across ${metadata.authorityCount} authorities).`
        )
        return
      }
      console.log(
        `Synced ${metadata.totalStops} mobile stops (${metadata.publicStops} public, ${metadata.privateStops} private) across ${metadata.authorityCount} authorities.`
      )
      if (metadata.skippedInvalid || metadata.skippedUnknownAuthority) {
        console.log(
          `Skipped ${metadata.skippedInvalid} invalid stops and ${metadata.skippedUnknownAuthority} stops with unknown authority codes.`
        )
      }
    })
    .catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
}
