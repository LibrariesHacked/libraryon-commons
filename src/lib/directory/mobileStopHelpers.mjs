/**
 * @fileoverview Pure helpers for normalizing, formatting, and evaluating MobileLibraries.org stop records.
 */

export const MOBILE_LIBRARIES_BASE_URL = 'https://www.mobilelibraries.org'
export const MOBILE_LIBRARIES_API_BASE = 'https://api.mobilelibraries.org/api'

const WEEKDAY_CODES = {
  MO: 'Monday',
  TU: 'Tuesday',
  WE: 'Wednesday',
  TH: 'Thursday',
  FR: 'Friday',
  SA: 'Saturday',
  SU: 'Sunday'
}

const ORDINAL_LABELS = {
  1: '1st',
  2: '2nd',
  3: '3rd',
  4: '4th',
  5: '5th',
  '-1': 'Last'
}

const UK_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'long',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false
})

/**
 * Clean a nullable string value.
 * @param {unknown} value
 * @returns {string}
 */
function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Deduplicate non-empty string values while preserving order.
 * @param {unknown[]} values
 * @returns {string[]}
 */
function uniqueStrings(values) {
  const seen = new Set()
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const cleaned = cleanString(value)
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned)
      out.push(cleaned)
    }
  }
  return out
}

export function formatMobileStopTitle(stop) {
  const name = cleanString(stop?.name)
  const community = cleanString(stop?.community)
  if (!name) return community || 'Mobile library stop'
  if (!community) return name
  if (name.toLowerCase().includes(community.toLowerCase())) return name
  return `${community} — ${name}`
}

/**
 * Convert a string into a URL-safe slug segment.
 * @param {string} text
 * @returns {string}
 */
export function slugifyStopSegment(text) {
  return cleanString(text)
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
}

/**
 * Build the canonical slug for a mobile library stop page.
 * @param {{ id: number|string, name?: string }} stop
 * @returns {string}
 */
export function mobileStopSlug(stop) {
  const nameSlug = slugifyStopSegment(stop?.name || '')
  return nameSlug ? `mobile-${stop.id}-${nameSlug}` : `mobile-${stop.id}`
}

/**
 * Build the external MobileLibraries.org stop page URL.
 * @param {number|string} id
 * @returns {string}
 */
export function mobileStopUrl(id) {
  return `${MOBILE_LIBRARIES_BASE_URL}/stops/${id}`
}

/**
 * Build the external iCalendar (.ics) download URL for a stop.
 * @param {number|string} id
 * @returns {string}
 */
export function mobileStopIcsUrl(id) {
  return `${MOBILE_LIBRARIES_API_BASE}/stops/${id}/ics`
}

/**
 * Build the external PDF timetable flyer URL for a stop.
 * @param {number|string} id
 * @returns {string}
 */
export function mobileStopPdfUrl(id) {
  return `${MOBILE_LIBRARIES_API_BASE}/stops/${id}/pdf`
}

/**
 * Format an HH:mm:ss or HH:mm time string to HH:mm.
 * @param {unknown} value
 * @returns {string}
 */
export function formatStopTime(value) {
  const raw = cleanString(value)
  const match = raw.match(/^(\d{2}:\d{2})/)
  return match ? match[1] : raw
}

/**
 * Parse a BYDAY token like "2WE" or "-1FR" or "MO" into a human-readable phrase.
 * @param {string} token
 * @returns {string}
 */
function formatByDayToken(token) {
  const match = token
    .trim()
    .toUpperCase()
    .match(/^(-?\d+)?([A-Z]{2})$/)
  if (!match) return token
  const ordinal = match[1] ? ORDINAL_LABELS[match[1]] || match[1] : ''
  const day = WEEKDAY_CODES[match[2]] || match[2]
  return ordinal ? `${ordinal} ${day}` : day
}

/**
 * Format an iCalendar RRULE string into plain English.
 * @param {unknown} rrule
 * @returns {string}
 */
export function formatRruleFrequency(rrule) {
  const raw = cleanString(rrule)
  if (!raw) return ''

  const parts = Object.fromEntries(
    raw
      .replace(/^RRULE:/i, '')
      .split(';')
      .map((part) => part.split('='))
      .filter(([k, v]) => k && v)
      .map(([k, v]) => [k.trim().toUpperCase(), v.trim().toUpperCase()])
  )

  const freq = parts.FREQ
  const interval = Number.parseInt(parts.INTERVAL || '1', 10) || 1
  const byDay = parts.BYDAY ? parts.BYDAY.split(',').map(formatByDayToken) : []

  if (freq === 'WEEKLY') {
    if (interval === 1) return 'Every week'
    return `Every ${interval} weeks`
  }

  if (freq === 'MONTHLY') {
    const unit = interval === 1 ? 'of the month' : `every ${interval} months`
    if (byDay.length === 1) return `${byDay[0]} ${unit}`
    if (byDay.length > 1) {
      const last = byDay[byDay.length - 1]
      const head = byDay.slice(0, -1).join(', ')
      return `${head} and ${last} ${unit}`
    }
    return interval === 1 ? 'Every month' : `Every ${interval} months`
  }

  if (freq === 'DAILY') {
    return interval === 1 ? 'Every day' : `Every ${interval} days`
  }

  if (freq === 'YEARLY') {
    return interval === 1 ? 'Every year' : `Every ${interval} years`
  }

  return raw
}

/**
 * Normalize a raw stop object from MobileLibraries.org `/api/stops` into compact stored form.
 * @param {Record<string, any>} raw
 * @returns {Record<string, any> | null}
 */
export function normalizeMobileStop(raw) {
  if (!raw || raw.id == null) return null
  if (
    raw.latitude == null ||
    raw.longitude == null ||
    raw.latitude === '' ||
    raw.longitude === ''
  ) {
    return null
  }
  const latitude = Number(raw.latitude)
  const longitude = Number(raw.longitude)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null

  const authorityCode = cleanString(raw.local_authority_code)
  const name = cleanString(raw.name)
  if (!authorityCode || !name) return null

  const arrivals = (Array.isArray(raw.arrival_times) ? raw.arrival_times : [])
    .map(formatStopTime)
    .filter(Boolean)
  const departures = (Array.isArray(raw.departure_times) ? raw.departure_times : [])
    .map(formatStopTime)
    .filter(Boolean)

  const schedule = uniqueStrings(
    (Array.isArray(raw.route_schedule) ? raw.route_schedule : []).map((entry) => {
      const cleaned = cleanString(entry)
      // Store as YYYY-MM-DDTHH:mm to keep the committed JSON compact while retaining visit time.
      const match = cleaned.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})/)
      return match ? match[1] : cleaned
    })
  ).sort()

  return {
    id: Number(raw.id),
    name,
    community: cleanString(raw.community),
    address: cleanString(raw.address),
    postcode: cleanString(raw.postcode),
    authorityCode,
    authorityName: cleanString(raw.local_authority_name),
    type: raw.type === 'Private' ? 'Private' : 'Public',
    latitude: Math.round(latitude * 1e5) / 1e5,
    longitude: Math.round(longitude * 1e5) / 1e5,
    days: uniqueStrings(raw.route_days),
    arrivals,
    departures,
    frequencies: uniqueStrings(raw.route_frequencies),
    routes: uniqueStrings(raw.route_names),
    mobiles: uniqueStrings(raw.mobile_names),
    timetable: cleanString(raw.timetable),
    routeStart: cleanString(raw.route_start) ? cleanString(raw.route_start).slice(0, 10) : null,
    routeEnd: cleanString(raw.route_end) ? cleanString(raw.route_end).slice(0, 10) : null,
    schedule
  }
}

/**
 * Pair a stop's days, arrival/departure times, frequencies, routes, and vehicles into structured visit slots.
 * @param {Record<string, any>} stop
 * @returns {Array<{ day: string, arrival: string, departure: string, frequency: string, frequencyRule: string, route: string, mobile: string }>}
 */
export function buildStopVisitSlots(stop) {
  const arrivals = Array.isArray(stop?.arrivals) ? stop.arrivals : []
  const departures = Array.isArray(stop?.departures) ? stop.departures : []
  const days = Array.isArray(stop?.days) ? stop.days : []
  const frequencies = Array.isArray(stop?.frequencies) ? stop.frequencies : []
  const routes = Array.isArray(stop?.routes) ? stop.routes : []
  const mobiles = Array.isArray(stop?.mobiles) ? stop.mobiles : []

  const count = Math.max(days.length, arrivals.length, departures.length, 1)
  const slots = []

  for (let index = 0; index < count; index += 1) {
    const day = days[index] || days[0] || ''
    const arrival = arrivals[index] || arrivals[0] || ''
    const departure = departures[index] || departures[0] || ''
    const frequencyRule = frequencies[index] || frequencies[0] || ''
    const frequency = formatRruleFrequency(frequencyRule)
    const route = routes[index] || routes[0] || ''
    const mobile = mobiles[index] || mobiles[0] || ''
    if (day || arrival || departure || frequency || route || mobile) {
      slots.push({ day, arrival, departure, frequency, frequencyRule, route, mobile })
    }
  }

  return slots
}

/**
 * Build a concise one-line schedule summary for search results and map popups.
 * @param {Record<string, any>} stop
 * @returns {string}
 */
export function formatMobileScheduleSummary(stop) {
  const slots = buildStopVisitSlots(stop)
  if (!slots.length) return 'Mobile library stop'
  const first = slots[0]
  const dayText =
    slots.length > 1 && stop.days?.length > 1
      ? stop.days.map((d) => d.slice(0, 3)).join(' & ')
      : first.day
  const timeText =
    first.arrival && first.departure
      ? `${first.arrival}–${first.departure}`
      : first.arrival || first.departure || ''
  const when = [dayText, timeText].filter(Boolean).join(' ')
  const freq = first.frequency
  return [when, freq].filter(Boolean).join(' · ') || 'Mobile library stop'
}

/**
 * Convert a Date into UK local parts { date: 'YYYY-MM-DD', weekday: 'Monday', minutes: number }.
 * @param {Date} now
 * @returns {{ date: string, weekday: string, minutes: number }}
 */
function ukNowParts(now = new Date()) {
  const parts = Object.fromEntries(UK_FORMATTER.formatToParts(now).map((p) => [p.type, p.value]))
  const hour = Number.parseInt(parts.hour === '24' ? '0' : parts.hour, 10)
  const minute = Number.parseInt(parts.minute, 10)
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    minutes: hour * 60 + minute
  }
}

/**
 * Parse HH:mm into minutes since midnight.
 * @param {string} hhmm
 * @returns {number | null}
 */
function parseMinutes(hhmm) {
  const match = cleanString(hhmm).match(/^(\d{2}):(\d{2})/)
  if (!match) return null
  return Number.parseInt(match[1], 10) * 60 + Number.parseInt(match[2], 10)
}

/**
 * Check whether a mobile library stop is currently open/visiting at the given Date.
 * @param {Record<string, any>} stop
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isMobileStopOpenAt(stop, now = new Date()) {
  if (!stop) return false
  const { date, weekday, minutes } = ukNowParts(now)
  const slots = buildStopVisitSlots(stop)
  if (!slots.length) return false

  if (stop.routeEnd && stop.routeEnd < date) return false
  if (stop.routeStart && stop.routeStart > date) return false

  const schedule = Array.isArray(stop.schedule) ? stop.schedule : []
  if (schedule.length > 0) {
    const todaysVisits = schedule.filter((entry) => entry.startsWith(date))
    if (!todaysVisits.length) return false
    return todaysVisits.some((entry) => {
      const entryTime = entry.slice(11, 16)
      const matchingSlot = slots.find((s) => s.arrival === entryTime) || slots[0]
      const start = parseMinutes(entryTime || matchingSlot.arrival)
      const end = parseMinutes(matchingSlot.departure)
      if (start == null || end == null) return false
      return minutes >= start && minutes < end
    })
  }

  return slots.some((slot) => {
    if (slot.day && slot.day.toLowerCase() !== weekday.toLowerCase()) return false
    const start = parseMinutes(slot.arrival)
    const end = parseMinutes(slot.departure)
    if (start == null || end == null) return false
    return minutes >= start && minutes < end
  })
}

/**
 * Return upcoming scheduled visits for a mobile stop from `now` onwards.
 * @param {Record<string, any>} stop
 * @param {Date} [now]
 * @param {number} [limit]
 * @returns {Array<{ date: string, arrival: string, departure: string, iso: string }>}
 */
export function getUpcomingStopVisits(stop, now = new Date(), limit = 6) {
  const schedule = Array.isArray(stop?.schedule) ? stop.schedule : []
  if (!schedule.length) return []

  const { date, minutes } = ukNowParts(now)
  const slots = buildStopVisitSlots(stop)
  const upcoming = []

  for (const entry of schedule) {
    const visitDate = entry.slice(0, 10)
    const entryTime = entry.slice(11, 16)
    if (visitDate < date) continue

    const matchingSlot = slots.find((s) => s.arrival === entryTime) || slots[0] || {}
    const arrival = entryTime || matchingSlot.arrival || ''
    const departure = matchingSlot.departure || ''

    if (visitDate === date) {
      const endMinutes = parseMinutes(departure || arrival)
      if (endMinutes != null && minutes >= endMinutes) continue
    }

    upcoming.push({ date: visitDate, arrival, departure, iso: entry })
    if (upcoming.length >= limit) break
  }

  return upcoming
}
