/**
 * Load test — open-workload ramp to answer:
 * "How many simultaneous real users can OpenCRVS handle?"
 *
 * ── Open workload model: ramping-arrival-rate ────────────────────────────────
 *
 * We control the rate at which new workflow cycles start (open model). k6's
 * ramping-arrival-rate executor allocates exactly the number of VUs needed to
 * sustain the target rate given the observed iteration duration.
 *
 * Because every iteration includes realistic think time, the VU count at any
 * instant equals the number of concurrent logged-in users (Little's Law).
 *
 * ── Background polling ───────────────────────────────────────────────────────
 *
 * The OpenCRVS client polls two endpoints every ~20 s while the user is on the
 * workqueue view:
 *
 *   1. workqueue.count  — badge counts for every workqueue tab
 *   2. event.search     — paginated list for the currently-visible tab
 *
 * These fire continuously while the user is *not* inside a record (creating,
 * viewing, or editing). Each persona models this differently:
 *
 *   registrar  Polls workqueue → picks a case → stops polling while inside
 *              the registration workflow → returns to workqueue → polls again.
 *
 *   searcher   Polls workqueue → performs searches → views record → polls again.
 *
 *   reader     Polls workqueue → searches a name → views a record → polls again.
 *
 * ── Three user personas ──────────────────────────────────────────────────────
 *
 *   registrar  (50 % of arrivals)  Avg cycle: ~3.5 min
 *   searcher   (30 % of arrivals)  Avg cycle: ~2 min
 *   reader     (20 % of arrivals)  Avg cycle: ~6 min (mostly polling)
 *
 * ── Reading the result ───────────────────────────────────────────────────────
 *
 *   The peak VU count in the summary = peak concurrent real users.
 *
 * Run locally:
 *   yarn test:load
 */

import { check, sleep } from "k6";
import { textSummary } from "https://jslib.k6.io/k6-summary/0.0.2/index.js";
import type { Options } from "k6/options";
import { getSession } from "../src/session";
import {
  assignEvent,
  createEvent,
  declareEvent,
  findUser,
  getEvent,
  registerEvent,
  searchByName,
  searchByTrackingId,
  type SearchResult,
  uploadFiles,
  workqueueCount,
  workqueueSearch,
} from "../src/client";
import {
  generateNameSearch,
  generateRecord,
  loadEventSetup,
  pickEventType,
  type EventSetup,
} from "../src/events";
import { productionThresholds } from "../src/thresholds";
import baseline from "./load.baseline.json";

// ─── Configuration ────────────────────────────────────────────────────────────

const MAX_RATE = parseFloat(__ENV.MAX_RATE ?? "5");
const MAX_VUS = parseInt(__ENV.MAX_VUS ?? "1200", 10);

/** How often the client polls workqueue endpoints (seconds). */
const POLL_INTERVAL = 20;

// ─── Session bootstrap ───────────────────────────────────────────────────────

interface VUContext {
  token: string;
  userId: string;
  locationId: string;
}

/**
 * Authenticate and resolve the user's administrative location.
 * Called once at the start of every VU iteration.
 */
function getVUContext(): VUContext | null {
  const { token, userId } = getSession();
  const user = findUser(token, userId) as {
    administrativeAreaId?: string;
  } | null;

  if (!user?.administrativeAreaId) {
    console.error(`Could not resolve locationId for user ${userId}`);
    return null;
  }

  return { token, userId, locationId: user.administrativeAreaId };
}

// ─── Polling helpers ──────────────────────────────────────────────────────────

function pollWorkqueue(ctx: VUContext): void {
  workqueueCount(ctx.token, ctx.userId, ctx.locationId);
  workqueueSearch(ctx.token, ctx.locationId);
}

/**
 * Simulate a user sitting on the workqueue page for `durationS` seconds.
 * Fires both polling queries immediately, then every POLL_INTERVAL seconds.
 */
function stayOnWorkqueue(ctx: VUContext, durationS: number): void {
  const deadline = Date.now() + durationS * 1000;

  // Initial poll on page load
  pollWorkqueue(ctx);

  while (Date.now() < deadline) {
    const remaining = (deadline - Date.now()) / 1000;
    const waitTime = Math.min(POLL_INTERVAL, remaining);
    if (waitTime <= 0) break;
    sleep(waitTime);
    if (Date.now() < deadline) {
      pollWorkqueue(ctx);
    }
  }
}

// ─── Think time helper ────────────────────────────────────────────────────────

function think(minS: number, maxS: number): void {
  sleep(minS + Math.random() * (maxS - minS));
}

// ─── Arrival-rate stages ──────────────────────────────────────────────────────

const RATE_STAGES = [
  { duration: "3m", target: 0.05 },
  { duration: "5m", target: 0.1 },
  { duration: "5m", target: 0.2 },
  { duration: "5m", target: 0.4 },
  { duration: "5m", target: 0.6 },
  { duration: "5m", target: 0.8 },
  { duration: "10m", target: 1.0 },
];

function rateStages(weight: number) {
  return RATE_STAGES.map((s) => ({
    duration: s.duration,
    target: Math.max(1, Math.round(MAX_RATE * s.target * weight)),
  }));
}

// ─── Options ──────────────────────────────────────────────────────────────────

/** The share of the VUs of a scenario that k6 creates before the test starts. */
const PRE_ALLOCATED_SHARE = 0.1;

/**
 * The VUs of a scenario with the given share of MAX_VUS.
 * k6 creates the other VUs when the arrival rate needs them, so the VUs that are not needed yet use no memory.
 */
function vus(share: number) {
  const maxVUs = Math.round(MAX_VUS * share);
  return {
    preAllocatedVUs: Math.round(maxVUs * PRE_ALLOCATED_SHARE),
    maxVUs,
  };
}

/** k6 adds these tags to the requests of the scenarios, but not to the requests of setup(). */
const SCENARIO_TAGS = { phase: "load" };

export const options: Options = {
  scenarios: {
    registrar: {
      executor: "ramping-arrival-rate",
      timeUnit: "1s",
      stages: rateStages(0.5),
      ...vus(0.5),
      exec: "registrarVU",
      tags: SCENARIO_TAGS,
    },
    searcher: {
      executor: "ramping-arrival-rate",
      timeUnit: "1s",
      stages: rateStages(0.3),
      ...vus(0.2),
      exec: "searcherVU",
      tags: SCENARIO_TAGS,
    },
    reader: {
      executor: "ramping-arrival-rate",
      timeUnit: "1s",
      stages: rateStages(0.2),
      ...vus(0.3),
      exec: "readerVU",
      tags: SCENARIO_TAGS,
    },
  },

  thresholds: {
    ...productionThresholds,
    // Only the requests of the scenarios. The requests of setup() are slow and must not stop the test.
    "http_req_duration{phase:load}": [
      { threshold: "p(95)<2000", abortOnFail: true, delayAbortEval: "30s" },
    ],
    'http_req_duration{name:"workqueue.count"}': ["p(95)<3000"],
    'http_req_duration{name:"workqueue.search"}': ["p(95)<3000"],
  },
};

export const setup = loadEventSetup;

// ─── Persona workflows ───────────────────────────────────────────────────────

/**
 * Registrar: workqueue (polling) → registration workflow → workqueue (polling).
 *
 * Timeline:
 *   [workqueue 30-60s] → [create+declare 60-120s] → [search+assign+register 20-50s] → [workqueue 30-90s]
 */
export function registrarVU(setup: EventSetup): void {
  const ctx = getVUContext();
  if (!ctx) return;
  const eventType = pickEventType(setup);

  // Phase 1: Browsing the workqueue (30–60 s)
  stayOnWorkqueue(ctx, 30 + Math.random() * 30);

  // Phase 2: Inside the registration form — no polling

  // Step 1: Create event
  const event = createEvent(ctx.token, eventType);
  check(event, { "registrar: event created": (e) => Boolean(e?.id) });
  if (!event?.id) return;
  const record = generateRecord(setup, event);

  // Filling in the declaration (60–120 s). The client uploads each attachment when the user adds it.
  think(60, 120);
  uploadFiles(ctx.token, record.declaration, record.declareAnnotation);

  // Step 2: Declare
  declareEvent(
    ctx.token,
    event.id,
    record.declaration,
    record.declareAnnotation,
  );
  think(5, 15);

  // Step 3: Search by tracking ID
  const result = searchByTrackingId(ctx.token, eventType, event.trackingId);
  check(result, { "registrar: search found": (r) => (r?.total ?? 0) > 0 });
  think(10, 30);

  // Step 4: Assign to self
  assignEvent(ctx.token, event.id, ctx.userId);
  think(5, 10);

  // Step 5: Register. The registrar signs before the registration.
  uploadFiles(ctx.token, record.registerAnnotation);
  registerEvent(
    ctx.token,
    event.id,
    record.declaration,
    record.registerAnnotation,
  );

  // Phase 3: Back on workqueue before next case (30–90 s)
  stayOnWorkqueue(ctx, 30 + Math.random() * 60);
}

/** Searches a first name in a random event type. Returns `null` when the form of the event has no name field. */
function searchByRandomName(
  ctx: VUContext,
  setup: EventSetup,
): SearchResult | null {
  const search = generateNameSearch(setup);

  return search ? searchByName(ctx.token, search.eventType, search.name) : null;
}

/**
 * Searcher: workqueue (polling) → search + view record → workqueue (polling).
 *
 * Timeline:
 *   [workqueue 20-40s] → [search a name + review 20-40s] → [view record 15-30s] → [workqueue 30-60s]
 */
export function searcherVU(setup: EventSetup): void {
  const ctx = getVUContext();
  if (!ctx) return;

  // Phase 1: Workqueue (20–40 s)
  stayOnWorkqueue(ctx, 20 + Math.random() * 20);

  // Phase 2: Performs a name search — leaves workqueue view
  const result = searchByRandomName(ctx, setup);

  // User scans results (20–40 s)
  think(20, 40);

  // Opens a random record if any were found
  if (result && result.results.length > 0) {
    const randomRecord =
      result.results[Math.floor(Math.random() * result.results.length)];
    getEvent(ctx.token, randomRecord.id);
    // Reads the record (15–30 s)
    think(15, 30);
  }

  // Phase 3: Back to workqueue (30–60 s)
  stayOnWorkqueue(ctx, 30 + Math.random() * 30);
}

/**
 * Reader (supervisor): workqueue (polling) → searches a name → views a random
 * record → back to workqueue (polling).
 *
 * Mostly idle. The bulk of the session is workqueue polling.
 *
 * Timeline:
 *   [workqueue 120-180s] → [search a name + review 20-40s] → [view record 30-60s] → [workqueue 180-300s]
 */
export function readerVU(setup: EventSetup): void {
  const ctx = getVUContext();
  if (!ctx) return;

  // Phase 1: Sitting on workqueue (120–180 s)
  stayOnWorkqueue(ctx, 120 + Math.random() * 60);

  // Phase 2: Searches for a name
  const result = searchByRandomName(ctx, setup);

  // Scans results (20–40 s)
  think(20, 40);

  // Opens a random record
  if (result && result.results.length > 0) {
    const randomRecord =
      result.results[Math.floor(Math.random() * result.results.length)];
    getEvent(ctx.token, randomRecord.id);
    // Reads the record details (30–60 s)
    think(30, 60);
  }

  // Phase 3: Back to workqueue for a long idle stretch (180–300 s)
  stayOnWorkqueue(ctx, 180 + Math.random() * 120);
}

// ─── Summary ──────────────────────────────────────────────────────────────────

const baselineP95: Record<string, number> = baseline.p95;

const formatChange = (now: number, base: number) => {
  const percentage = Math.round(((now - base) / base) * 100);
  return `${percentage > 0 ? "+" : ""}${percentage}%`;
};

type Metric = {
  type: "counter" | "gauge" | "rate" | "trend";
  values: Record<string, number>;
};

type SummaryData = {
  metrics: Record<string, Metric>;
};

const ENDPOINT_PREFIX = 'http_req_duration{name:"' as const;
type EndpointKey = `${typeof ENDPOINT_PREFIX}${string}"}`;

const isEndpoint = (entry: [string, Metric]): entry is [EndpointKey, Metric] =>
  entry[0].startsWith(ENDPOINT_PREFIX);

const formatEndpoint = ([key, metric]: [EndpointKey, any]) => {
  const name = key.slice(key.indexOf('"') + 1, -2);
  const now = Math.round(metric.values["p(95)"]);
  const base = baselineP95[name];

  if (base === undefined) {
    return `➖ ${name}  p95 ${now}ms (no baseline)`;
  }

  // Mark as a regression only when p95 is either 20% or 50ms slower than the baseline.
  const isRegression = now - base > 50 || now > base * 1.2;

  return `${isRegression ? "⚠️" : "✅"} ${name}  p95 ${now}ms (base ${base}ms, ${formatChange(now, base)})`;
};
const slackSummary = ({ metrics }: SummaryData) => {
  const endpoints = Object.entries(metrics)
    .filter(isEndpoint)
    .map(formatEndpoint);

  return [
    `baseline: core ${baseline.core}, ${baseline.date}`,
    ...endpoints,
  ].join("\n");
};

export function handleSummary(data: SummaryData) {
  return {
    stdout:
      textSummary(data, { indent: " ", enableColors: false }) +
      "\n" +
      JSON.stringify({ slack_summary: slackSummary(data) }) +
      "\n",
    "summary.json": JSON.stringify(data),
  };
}
