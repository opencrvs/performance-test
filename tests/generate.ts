/**
 * Creates registered records through the API. Each record gets a random event type.
 *
 * The bundle needs only the k6 binary and the sample files in `fixtures/`.
 *
 * Environment variables:
 *   COUNT          – the number of records (default 100)
 *   VUS            – the number of parallel users (default 5)
 *   EVENT_WEIGHTS  – the mix of event types, e.g. "birth=1,death=1". By default, all event types get the same share.
 *
 * Run:
 *   yarn generate-data:api
 */

import type { Options } from 'k6/options'
import { getSession } from '../src/session'
import {
  assignEvent,
  createEvent,
  declareEvent,
  registerEvent,
  uploadFiles
} from '../src/client'
import {
  generateRecord,
  loadEventSetup,
  pickEventType,
  type EventSetup
} from '../src/events'

export const options: Options = {
  vus: Number(__ENV.VUS ?? 5),
  iterations: Number(__ENV.COUNT ?? 100)
}

export function setup(): EventSetup {
  return loadEventSetup('equal')
}

export default function (setup: EventSetup) {
  const { token, userId } = getSession()
  const event = createEvent(token, pickEventType(setup))
  if (!event?.id) {
    return
  }

  const record = generateRecord(setup, event)

  uploadFiles(token, record.declaration, record.declareAnnotation)
  declareEvent(token, event.id, record.declaration, record.declareAnnotation)

  assignEvent(token, event.id, userId)

  uploadFiles(token, record.registerAnnotation)
  registerEvent(token, event.id, record.declaration, record.registerAnnotation)
}
