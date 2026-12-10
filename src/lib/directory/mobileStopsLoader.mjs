/**
 * @fileoverview Loads synced MobileLibraries.org stop records and joins them with UK library authorities.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { authorities, searchRecords } from './directoryLoader.mjs'
import {
  buildStopVisitSlots,
  formatMobileScheduleSummary,
  formatMobileStopTitle,
  mobileStopIcsUrl,
  mobileStopPdfUrl,
  mobileStopSlug,
  mobileStopUrl
} from './mobileStopHelpers.mjs'

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const STOPS_PATH = path.join(ROOT_DIR, 'src', 'data', 'mobiles', 'stops.json')
const METADATA_PATH = path.join(ROOT_DIR, 'src', 'data', 'mobiles', 'metadata.json')

const authorityByCode = new Map(
  authorities
    .filter((authority) => authority?.gss || authority?.code)
    .map((authority) => [authority.gss || authority.code, authority])
)

/**
 * Load JSON safely from disk if the file exists.
 * @param {string} filePath
 * @param {any} fallback
 * @returns {any}
 */
function readJsonOrFallback(filePath, fallback) {
  if (!existsSync(filePath)) return fallback
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

/**
 * Build compact upcoming visit strings ("YYYY-MM-DD|HH:mm|HH:mm") for the search index window.
 * @param {Record<string, any>} stop
 * @param {Date} [referenceDate]
 * @returns {string[]}
 */
function compactUpcomingVisits(stop, referenceDate = new Date()) {
  const schedule = Array.isArray(stop?.schedule) ? stop.schedule : []
  if (!schedule.length) return []

  const slots = buildStopVisitSlots(stop)
  const startWindow = new Date(referenceDate.getTime() - 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
  const endWindow = new Date(referenceDate.getTime() + 45 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)

  const visits = []
  for (const entry of schedule) {
    const date = entry.slice(0, 10)
    if (date < startWindow || date > endWindow) continue
    const arrival = entry.slice(11, 16)
    const slot = slots.find((item) => item.arrival === arrival) || slots[0] || {}
    const departure = slot.departure || ''
    visits.push(`${date}|${arrival || slot.arrival || ''}|${departure}`)
  }
  return visits
}

const rawStops = readJsonOrFallback(STOPS_PATH, [])
export const mobileStopsMetadata = readJsonOrFallback(METADATA_PATH, null)

/** @type {Array<Record<string, any>>} */
export const mobileStops = []

/** @type {Map<string, Record<string, any>>} */
export const mobileStopByUrl = new Map()

/** @type {Map<string, Array<Record<string, any>>>} */
export const mobileStopsByAuthority = new Map()

for (const stop of Array.isArray(rawStops) ? rawStops : []) {
  const authority = authorityByCode.get(stop.authorityCode)
  if (!authority) continue

  const slug = mobileStopSlug(stop)
  const url = `/libraries/${authority.slug}/mobile/${slug}/`
  const displayName = formatMobileStopTitle(stop)
  const summary = formatMobileScheduleSummary(stop)
  const slots = buildStopVisitSlots(stop)

  const enriched = {
    ...stop,
    displayName,
    slug,
    url,
    summary,
    slots,
    authoritySlug: authority.slug,
    authorityName: authority.name,
    country: authority.country,
    externalUrl: mobileStopUrl(stop.id),
    icsUrl: mobileStopIcsUrl(stop.id),
    pdfUrl: mobileStopPdfUrl(stop.id),
    mobileVisits: compactUpcomingVisits(stop)
  }

  mobileStops.push(enriched)
  mobileStopByUrl.set(url, enriched)

  if (!mobileStopsByAuthority.has(authority.slug)) {
    mobileStopsByAuthority.set(authority.slug, [])
  }
  mobileStopsByAuthority.get(authority.slug).push(enriched)
}

/**
 * Search-index records for mobile library stops, shaped compatibly with canonical library searchRecords.
 */
export const mobileSearchRecords = mobileStops.map((stop) => ({
  name: stop.displayName || stop.name,
  url: stop.url,
  address: stop.address,
  postcode: stop.postcode,
  town: stop.community || '',
  authority: stop.authoritySlug,
  authorityName: stop.authorityName,
  country: stop.country,
  services: [],
  accessibility: [],
  hours: [],
  closed: false,
  latitude: stop.latitude,
  longitude: stop.longitude,
  kind: 'mobile',
  mobileSummary: stop.summary,
  mobileType: stop.type,
  mobileRoutes: stop.routes,
  mobileVehicles: stop.mobiles,
  mobileVisits: stop.mobileVisits
}))

/**
 * Combined search records for both static library buildings and mobile library stops.
 */
export const allSearchRecords = [...searchRecords, ...mobileSearchRecords]
