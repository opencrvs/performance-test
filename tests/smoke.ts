/**
 * Smoke test — validates the full VU workflow end-to-end.
 *
 * Intentionally small: 1 VU, 5 iterations, relaxed thresholds.
 * Purpose: catch broken endpoints before running a full load test.
 *
 * Run locally:
 *   yarn test:smoke
 */

import { check, sleep } from 'k6'
import { textSummary } from 'https://jslib.k6.io/k6-summary/0.0.2/index.js'
import type { Options } from 'k6/options'
import { getSession } from '../src/session'
import {
  assignEvent,
  createEvent,
  declareEvent,
  findUser,
  registerEvent,
  searchByTrackingId,
  uploadFiles
} from '../src/client'
import {
  generateRecord,
  loadEventSetup,
  pickEventType,
  type EventSetup
} from '../src/events'
import { smokeThresholds } from '../src/thresholds'

/** k6 adds these tags to the requests of the scenario, but not to the requests of setup(). */
const SCENARIO_TAGS = { phase: 'smoke' }

export const options: Options = {
  scenarios: {
    smoke: {
      executor: 'shared-iterations',
      vus: 1,
      iterations: 5,
      tags: SCENARIO_TAGS
    }
  },
  thresholds: smokeThresholds
}

export const setup = loadEventSetup

export default function (setup: EventSetup) {
  const { token, userId } = getSession()
  const eventType = pickEventType(setup)

  // ── Step 1: Create event ──────────────────────────────────────────────────
  const event = createEvent(token, eventType)

  check(event, {
    'event created: has id': (e) => Boolean(e?.id),
    'event created: has trackingId': (e) => Boolean(e?.trackingId)
  })

  if (!event?.id) {
    console.error('createEvent returned no id — skipping iteration')
    return
  }

  const record = generateRecord(setup, event)

  // ── Step 2: Declare ───────────────────────────────────────────────────────
  uploadFiles(token, record.declaration, record.declareAnnotation)
  declareEvent(token, event.id, record.declaration, record.declareAnnotation)

  // ── Step 3: Search for the event ──────────────────────────────────────────
  sleep(1.5)
  const searchResult = searchByTrackingId(token, eventType, event.trackingId)

  check(searchResult, {
    'search: event found': (r) => (r?.total ?? 0) > 0
  })

  // ── Step 4: Assign to self ────────────────────────────────────────────────
  assignEvent(token, event.id, userId)

  // ── Step 5: Register ──────────────────────────────────────────────────────
  uploadFiles(token, record.registerAnnotation)
  registerEvent(token, event.id, record.declaration, record.registerAnnotation)

  // ── Step 6: Find user ─────────────────────────────────────────────────────
  findUser(token, userId)

  sleep(1)
}

export function handleSummary(data: unknown) {
  return {
    stdout: textSummary(data, { indent: ' ', enableColors: false }),
    'summary.json': JSON.stringify(data)
  }
}
