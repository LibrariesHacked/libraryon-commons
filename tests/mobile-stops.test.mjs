/**
 * @fileoverview Tests for MobileLibraries.org stop normalization, nightly sync guards, unified search compaction, and live open status.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildStopVisitSlots,
  formatMobileScheduleSummary,
  formatMobileStopTitle,
  formatRruleFrequency,
  getUpcomingStopVisits,
  isMobileStopOpenAt,
  mobileStopIcsUrl,
  mobileStopPdfUrl,
  mobileStopSlug,
  mobileStopUrl,
  normalizeMobileStop
} from '../src/lib/directory/mobileStopHelpers.mjs'
import {
  allSearchRecords,
  mobileSearchRecords,
  mobileStopByUrl,
  mobileStops
} from '../src/lib/directory/mobileStopsLoader.mjs'
import {
  compactDirectory,
  expandDirectory,
  isLibraryOpenAt,
  matchesLibrary
} from '../src/lib/directory/searchHelpers.mjs'
import { libraryMapFeatures } from '../src/lib/directory/geoHelpers.mjs'
import { generateMobileStopSchema } from '../src/lib/site/seoHelpers.mjs'
import { prepareMobileStops, syncMobileStops } from '../scripts/sync-mobile-stops.mjs'

test('formatRruleFrequency converts MobileLibraries.org RRULE strings into plain English', () => {
  assert.equal(formatRruleFrequency('FREQ=WEEKLY;INTERVAL=1'), 'Every week')
  assert.equal(formatRruleFrequency('FREQ=WEEKLY;INTERVAL=2'), 'Every 2 weeks')
  assert.equal(formatRruleFrequency('FREQ=WEEKLY;INTERVAL=4'), 'Every 4 weeks')
  assert.equal(formatRruleFrequency('FREQ=MONTHLY;BYDAY=2WE'), '2nd Wednesday of the month')
  assert.equal(formatRruleFrequency('FREQ=MONTHLY;BYDAY=-1FR'), 'Last Friday of the month')
  assert.equal(
    formatRruleFrequency('FREQ=MONTHLY;BYDAY=1TH,3TH'),
    '1st Thursday and 3rd Thursday of the month'
  )
  assert.equal(formatRruleFrequency(''), '')
})

test('normalizeMobileStop and prepareMobileStops validate coordinates, GSS codes, and sort by id', () => {
  const knownCodes = new Set(['E10000008'])
  const rawStops = [
    {
      id: 42,
      name: 'Village Hall',
      community: 'Broadhembury',
      address: 'Broadhembury Village Hall',
      postcode: 'EX14 3ND',
      local_authority_code: 'E10000008',
      local_authority_name: 'Devon',
      type: 'Public',
      latitude: 50.8245123,
      longitude: -3.1976543,
      route_days: ['Monday'],
      arrival_times: ['12:40:00'],
      departure_times: ['13:00:00'],
      route_frequencies: ['FREQ=WEEKLY;INTERVAL=2'],
      route_names: ['East Devon Route 1'],
      mobile_names: ['Tiverton Mobile'],
      timetable: 'https://example.org/timetable',
      route_start: '2026-01-01T00:00:00.000Z',
      route_end: null,
      route_schedule: ['2026-12-14T12:40:00.000Z']
    },
    {
      id: 7,
      name: 'Unknown Authority Stop',
      local_authority_code: 'E99999999',
      latitude: 51.5,
      longitude: -0.1
    },
    {
      id: 8,
      name: 'Missing Coords',
      local_authority_code: 'E10000008',
      latitude: null,
      longitude: null
    }
  ]

  const prepared = prepareMobileStops(rawStops, knownCodes)
  assert.equal(prepared.stops.length, 1)
  assert.equal(prepared.skippedInvalid, 1)
  assert.equal(prepared.skippedUnknownAuthority, 1)

  const stop = prepared.stops[0]
  assert.equal(stop.id, 42)
  assert.equal(stop.arrivals[0], '12:40')
  assert.equal(stop.departures[0], '13:00')
  assert.deepEqual(stop.schedule, ['2026-12-14T12:40'])
  assert.equal(mobileStopSlug(stop), 'mobile-42-village-hall')
  assert.equal(mobileStopUrl(42), 'https://www.mobilelibraries.org/stops/42')
  assert.equal(mobileStopIcsUrl(42), 'https://api.mobilelibraries.org/api/stops/42/ics')
  assert.equal(mobileStopPdfUrl(42), 'https://api.mobilelibraries.org/api/stops/42/pdf')
  assert.equal(formatMobileScheduleSummary(stop), 'Monday 12:40–13:00 · Every 2 weeks')
  assert.equal(formatMobileStopTitle(stop), 'Broadhembury — Village Hall')
  assert.equal(
    formatMobileStopTitle({ name: 'Broadhembury Village Hall', community: 'Broadhembury' }),
    'Broadhembury Village Hall'
  )
  assert.equal(buildStopVisitSlots(stop)[0].frequency, 'Every 2 weeks')
})

test('syncMobileStops aborts before overwriting existing data when API returns too few stops', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'mobile-sync-test-'))
  try {
    const stopsFile = path.join(tempDir, 'stops.json')
    writeFileSync(stopsFile, '[{"id":1}]\n', 'utf8')
    await assert.rejects(
      syncMobileStops({ outputDir: tempDir, rawStops: [], minExpected: 10 }),
      /Refusing to overwrite mobile stops/
    )
    assert.equal(readFileSync(stopsFile, 'utf8'), '[{"id":1}]\n')

    const validStop = {
      id: 42,
      name: 'Village Hall',
      local_authority_code: 'E10000008',
      latitude: 50.82,
      longitude: -3.19
    }
    const first = await syncMobileStops({
      outputDir: tempDir,
      rawStops: [validStop],
      minExpected: 1
    })
    assert.equal(first.unchanged, undefined)
    const second = await syncMobileStops({
      outputDir: tempDir,
      rawStops: [validStop],
      minExpected: 1
    })
    assert.equal(second.unchanged, true)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('mobileStopsLoader joins synced stops to UK authorities and allSearchRecords', () => {
  assert.ok(mobileStops.length > 7000, 'Expected synced mobile stops dataset to be loaded')
  assert.equal(mobileSearchRecords.length, mobileStops.length)
  assert.ok(allSearchRecords.length > mobileStops.length)

  const sample = mobileStops[0]
  assert.ok(sample.authoritySlug)
  assert.ok(sample.authorityName)
  assert.match(sample.url, /^\/libraries\/[^/]+\/mobile\/mobile-\d+/)
  assert.equal(mobileStopByUrl.get(sample.url)?.id, sample.id)
})

test('compactDirectory and expandDirectory preserve mobile stop metadata without inflating building rows', () => {
  const staticLib = {
    name: 'Exeter Library',
    url: '/libraries/devon/exeter/',
    address: 'Castle Street',
    postcode: 'EX4 3PQ',
    town: 'Exeter',
    authority: 'devon',
    authorityName: 'Devon',
    country: 'England',
    services: ['Books'],
    accessibility: [],
    hours: { Monday: [['09:00', '17:00']] },
    closed: false,
    latitude: 50.7256,
    longitude: -3.5309
  }
  const mobileStop = {
    name: 'Broadhembury Village Hall',
    url: '/libraries/devon/mobile/mobile-42-broadhembury-village-hall/',
    address: 'Broadhembury',
    postcode: 'EX14 3ND',
    town: 'Broadhembury',
    authority: 'devon',
    authorityName: 'Devon',
    country: 'England',
    services: [],
    accessibility: [],
    hours: [],
    closed: false,
    latitude: 50.8245,
    longitude: -3.1977,
    kind: 'mobile',
    mobileSummary: 'Monday 12:40–13:00 · Every 2 weeks',
    mobileType: 'Public',
    mobileVisits: ['2026-12-14|12:40|13:00']
  }

  const compacted = compactDirectory([staticLib, mobileStop])
  assert.equal(compacted.rows[0].length, 12)
  assert.equal(compacted.rows[1].length, 16)

  const expanded = expandDirectory(compacted)
  assert.equal(expanded[0].kind, undefined)
  assert.equal(expanded[1].kind, 'mobile')
  assert.equal(expanded[1].mobileSummary, 'Monday 12:40–13:00 · Every 2 weeks')
  assert.equal(expanded[1].mobileType, 'Public')
  assert.deepEqual(expanded[1].mobileVisits, ['2026-12-14|12:40|13:00'])

  const openDate = new Date('2026-12-14T12:45:00Z')
  const closedDate = new Date('2026-12-14T13:15:00Z')
  assert.equal(isLibraryOpenAt(expanded[1], openDate), true)
  assert.equal(isLibraryOpenAt(expanded[1], closedDate), false)
  assert.equal(matchesLibrary(expanded[1], { kind: 'mobile', openNow: true, now: openDate }), true)
  assert.equal(matchesLibrary(expanded[0], { kind: 'mobile' }), false)
  assert.equal(matchesLibrary(expanded[1], { kind: 'library' }), false)

  const features = libraryMapFeatures([expanded[0], expanded[1]])
  assert.equal(features.features[0].properties.kind, 'library')
  assert.equal(features.features[1].properties.kind, 'mobile')
  assert.equal(features.features[1].properties.mobileSummary, 'Monday 12:40–13:00 · Every 2 weeks')
})

test('isMobileStopOpenAt and getUpcomingStopVisits evaluate stop schedules in UK time', () => {
  const stop = normalizeMobileStop({
    id: 99,
    name: 'Test Stop',
    local_authority_code: 'E10000008',
    latitude: 50.8,
    longitude: -3.2,
    route_days: ['Monday'],
    arrival_times: ['12:40:00'],
    departure_times: ['13:00:00'],
    route_frequencies: ['FREQ=WEEKLY;INTERVAL=2'],
    route_schedule: ['2026-12-14T12:40:00.000Z', '2026-12-28T12:40:00.000Z']
  })
  assert.equal(isMobileStopOpenAt(stop, new Date('2026-12-14T12:50:00Z')), true)
  assert.equal(isMobileStopOpenAt(stop, new Date('2026-12-21T12:50:00Z')), false)
  const upcoming = getUpcomingStopVisits(stop, new Date('2026-12-14T13:05:00Z'), 5)
  assert.equal(upcoming.length, 1)
  assert.equal(upcoming[0].date, '2026-12-28')
})

test('generateMobileStopSchema emits CivicStructure JSON-LD with coordinates and schedule', () => {
  const sample = mobileStops[0]
  const schema = generateMobileStopSchema(sample, {
    name: sample.authorityName,
    slug: sample.authoritySlug
  })
  assert.equal(schema['@type'], 'CivicStructure')
  assert.equal(schema.name, sample.name)
  assert.equal(schema.geo['@type'], 'GeoCoordinates')
  assert.equal(schema.isPartOf['@type'], 'GovernmentOrganization')
})
