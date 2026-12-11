import http from "k6/http";
import { check } from "k6";
import { randomBytes } from "k6/crypto";
import { config } from "./config";
import type {
  ActionUpdate,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";
import {
  type AreaRef,
  getFileValues,
  type LocationRef,
  SAMPLE_FILES,
} from "./declaration";

function uuidv4(): string {
  const b = new Uint8Array(randomBytes(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(
    16,
    20,
  )}-${h.slice(20)}`;
}

// ─── tRPC helpers ─────────────────────────────────────────────────────────────

function headers(token: string) {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

/**
 * tRPC mutation (POST).
 * Wire format: POST {eventsUrl}/{procedure}?batch=1
 * Body: {"0": <input>}
 * Response: [{"result": {"data": <output>}}]
 */
function call(token: string, procedure: string, input: object) {
  const res = http.post(
    `${config.eventsUrl}/${procedure}?batch=1`,
    JSON.stringify({ "0": input }),
    { headers: headers(token), tags: { name: procedure } },
  );
  const ok = check(res, {
    [`${procedure}: status 200`]: (r) => r.status === 200,
  });
  if (!ok) {
    console.error(
      `${procedure} ${res.status}: ${String(res.body).substring(0, 300)}`,
    );
  }
  return res;
}

/**
 * tRPC query (GET).
 * Wire format: GET {eventsUrl}/{procedure}?batch=1&input=<encoded>
 * NOTE: Give no input to a procedure that takes none. `JSON.stringify` then drops it and sends `{}`, as the tRPC client does.
 */
function query(token: string, procedure: string, input?: object | string) {
  const encoded = encodeURIComponent(JSON.stringify({ "0": input }));
  const res = http.get(
    `${config.eventsUrl}/${procedure}?batch=1&input=${encoded}`,
    { headers: headers(token), tags: { name: procedure } },
  );
  const ok = check(res, {
    [`${procedure}: status 200`]: (r) => r.status === 200,
  });
  if (!ok) {
    console.error(
      `${procedure} ${res.status}: ${String(res.body).substring(0, 300)}`,
    );
  }
  return res;
}

/** Extracts the result payload from a tRPC batch response. Returns null on non-JSON or unexpected shape. */
function unwrap<T>(res: ReturnType<typeof http.post>): T | null {
  try {
    const batch = res.json() as Array<{ result: { data: T } }>;
    return batch[0]?.result?.data ?? null;
  } catch {
    return null;
  }
}

// ─── Event CRUD ───────────────────────────────────────────────────────────────

export interface EventRef {
  id: UUID;
  type: string;
  trackingId: string;
}

export function createEvent(token: string, type: string): EventRef | null {
  const res = call(token, "event.create", {
    transactionId: uuidv4(),
    type,
  });
  return unwrap<EventRef>(res);
}

export function getEvent(token: string, eventId: string): unknown {
  const res = query(token, "event.get", { eventId, waitFor: false });
  return unwrap<unknown>(res);
}

export function findUser(token: string, userId: string): unknown {
  const res = query(token, "user.get", userId);
  return unwrap<unknown>(res);
}

/**
 * Returns each event configuration with all of its versions.
 * The events service parses the configurations before it sends them, so they have all of their default values.
 */
export function getEventConfigurations(
  token: string,
): VersionedEventConfig[] | null {
  return unwrap<VersionedEventConfig[]>(query(token, "event.config.get"));
}

export function listLocations(token: string): LocationRef[] | null {
  return unwrap<LocationRef[]>(
    query(token, "locations.list", { isActive: true }),
  );
}

export function listAdministrativeAreas(token: string): AreaRef[] | null {
  return unwrap<AreaRef[]>(
    query(token, "administrativeAreas.list", { isActive: true }),
  );
}

// ─── Search operations ────────────────────────────────────────────────────────

/** A search term for a field of the declaration, e.g. child.name. */
export interface FieldTerm {
  fieldId: string;
  term: string;
}

export interface SearchResult {
  results: Array<{ id: string; trackingId: string }>;
  total: number;
}

function search(
  token: string,
  eventType: string,
  clause: object,
): SearchResult | null {
  const res = call(token, "event.search", {
    query: { type: "and", clauses: [{ eventType, ...clause }] },
    limit: 10,
    offset: 0,
  });
  return unwrap<SearchResult>(res);
}

export function searchByTrackingId(
  token: string,
  eventType: string,
  trackingId: string,
): SearchResult | null {
  return search(token, eventType, {
    trackingId: { type: "exact", term: trackingId },
  });
}

/** BRN = registration number assigned at the REGISTERED step. */
export function searchByBRN(
  token: string,
  eventType: string,
  brn: string,
): SearchResult | null {
  return search(token, eventType, {
    "legalStatuses.REGISTERED.registrationNumber": { type: "exact", term: brn },
  });
}

/** Fuzzy match on a name field, e.g. child.name. */
export function searchByName(
  token: string,
  eventType: string,
  name: FieldTerm,
): SearchResult | null {
  return search(token, eventType, {
    data: { [name.fieldId]: { type: "fuzzy", term: name.term } },
  });
}

/** Exact match on an ID field, e.g. mother.nid. */
export function searchByNID(
  token: string,
  eventType: string,
  nid: FieldTerm,
): SearchResult | null {
  return search(token, eventType, {
    data: { [nid.fieldId]: { type: "exact", term: nid.term } },
  });
}

/** Exact match on a date field and fuzzy match on a name field. */
export function searchByDoBAndName(
  token: string,
  eventType: string,
  dob: FieldTerm,
  name: FieldTerm,
): SearchResult | null {
  return search(token, eventType, {
    data: {
      [dob.fieldId]: { type: "exact", term: dob.term },
      [name.fieldId]: { type: "fuzzy", term: name.term },
    },
  });
}

export type EventStatus =
  | "CREATED"
  | "NOTIFIED"
  | "DECLARED"
  | "REGISTERED"
  | "ARCHIVED";

export function searchByStatus(
  token: string,
  eventType: string,
  status: EventStatus,
): SearchResult | null {
  return search(token, eventType, { status: { type: "exact", term: status } });
}

/** flag — e.g. 'rejected', 'incomplete', 'correction-requested', 'potential-duplicate'. */
export function searchByFlag(
  token: string,
  eventType: string,
  flag: string,
): SearchResult | null {
  return search(token, eventType, { flags: { anyOf: [flag] } });
}

// ─── Files ────────────────────────────────────────────────────────────────────

/** k6 reads files only in the init context. The path is relative to the bundle in `dist/`. */
const sampleBytes = new Map(
  SAMPLE_FILES.map(({ filename }) => [
    filename,
    open(`../fixtures/${filename}`, "b"),
  ]),
);

/**
 * Uploads the sample file of each file value in the values, as the client does when a user adds a file.
 * The documents service stores the file at `{path}{transactionId}.{extension}`, so the upload gets the path of the value.
 */
export function uploadFiles(token: string, ...values: ActionUpdate[]): void {
  for (const file of values.flatMap(getFileValues)) {
    const name = file.path.split("/").pop() ?? "";
    const res = http.post(
      `${config.gatewayUrl}/upload`,
      {
        file: http.file(
          sampleBytes.get(file.originalFilename) ?? "",
          file.originalFilename,
          file.type,
        ),
        transactionId: name.slice(0, name.lastIndexOf(".")),
        path: file.path.slice(0, file.path.length - name.length),
      },
      {
        headers: { Authorization: `Bearer ${token}` },
        tags: { name: "upload" },
      },
    );
    check(res, {
      "upload: stored at the path of the value": (r) =>
        r.status === 200 && r.body === file.path,
    });
  }
}

// ─── Actions ──────────────────────────────────────────────────────────────────

export function declareEvent(
  token: string,
  eventId: string,
  declaration: ActionUpdate,
  annotation: ActionUpdate,
): void {
  call(token, "event.actions.declare.request", {
    eventId,
    transactionId: uuidv4(),
    declaration,
    annotation,
    waitFor: false,
  });
}

export function assignEvent(
  token: string,
  eventId: string,
  assignedTo: string,
): void {
  call(token, "event.actions.assignment.assign", {
    type: "ASSIGN",
    eventId,
    transactionId: uuidv4(),
    assignedTo,
    declaration: {},
    waitFor: false,
  });
}

export function registerEvent(
  token: string,
  eventId: string,
  declaration: ActionUpdate,
  annotation: ActionUpdate,
): void {
  call(token, "event.actions.register.request", {
    type: "REGISTER",
    eventId,
    transactionId: uuidv4(),
    declaration,
    annotation,
    waitFor: false,
  });
}

// ─── Workqueue polling ────────────────────────────────────────────────────────

export function workqueueCount(
  token: string,
  userId: string,
  locationId: string,
): void {
  const slugs = [
    {
      slug: "assigned-to-you",
      query: {
        type: "and",
        clauses: [
          {
            assignedTo: { type: "exact", term: userId },
          },
        ],
      },
    },
    {
      slug: "recent",
      query: {
        type: "and",
        clauses: [
          {
            updatedAt: { type: "timePeriod", term: "last7Days" },
            updatedBy: { type: "exact", term: userId },
          },
        ],
      },
    },
    {
      slug: "requires-completion",
      query: {
        type: "and",
        clauses: [
          {
            updatedAtLocation: { type: "within", location: locationId },
            flags: { anyOf: ["incomplete"], noneOf: ["rejected"] },
          },
        ],
      },
    },
    {
      slug: "potential-duplicate",
      query: {
        type: "and",
        clauses: [
          {
            "legalStatuses.DECLARED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: { anyOf: ["potential-duplicate"] },
          },
        ],
      },
    },
    {
      slug: "pending-updates",
      query: {
        type: "and",
        clauses: [
          {
            createdAtLocation: { type: "within", location: locationId },
            flags: { anyOf: ["rejected"] },
          },
        ],
      },
    },
    {
      slug: "pending-approval",
      query: {
        type: "and",
        clauses: [
          {
            status: { type: "exact", term: "DECLARED" },
            "legalStatuses.DECLARED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: {
              anyOf: ["approval-required-for-late-registration"],
              noneOf: ["potential-duplicate"],
            },
          },
        ],
      },
    },
    {
      slug: "pending-registration",
      query: {
        type: "and",
        clauses: [
          {
            status: { type: "exact", term: "DECLARED" },
            "legalStatuses.DECLARED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: {
              anyOf: ["validated"],
              noneOf: [
                "approval-required-for-late-registration",
                "potential-duplicate",
              ],
            },
          },
        ],
      },
    },
    {
      slug: "escalated",
      query: {
        type: "and",
        clauses: [
          {
            createdAtLocation: { type: "within", location: locationId },
            flags: {
              anyOf: [
                "escalated-to-registrar-general",
                "escalated-to-provincial-registrar",
              ],
            },
          },
        ],
      },
    },
    {
      slug: "in-external-validation",
      query: {
        type: "and",
        clauses: [
          {
            updatedAtLocation: { type: "within", location: locationId },
            flags: { anyOf: ["register:requested"] },
          },
        ],
      },
    },
    {
      slug: "pending-certification",
      query: {
        type: "and",
        clauses: [
          {
            "legalStatuses.REGISTERED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: {
              anyOf: ["pending-first-certificate-issuance"],
              noneOf: ["revoked", "correction-requested"],
            },
          },
        ],
      },
    },
    {
      slug: "pending-issuance",
      query: {
        type: "and",
        clauses: [
          {
            "legalStatuses.REGISTERED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: {
              anyOf: ["certified-copy-printed-in-advance-of-issuance"],
              noneOf: ["revoked", "correction-requested"],
            },
          },
        ],
      },
    },
    {
      slug: "correction-requested",
      query: {
        type: "and",
        clauses: [
          {
            "legalStatuses.REGISTERED.createdAtLocation": {
              type: "within",
              location: locationId,
            },
            flags: { anyOf: ["correction-requested"], noneOf: ["revoked"] },
          },
        ],
      },
    },
  ];

  const res = http.post(
    `${config.eventsUrl}/workqueue.count?batch=1`,
    JSON.stringify({ "0": slugs }),
    { headers: headers(token), tags: { name: "workqueue.count" } },
  );
  check(res, { "workqueue.count: 200": (r) => r.status === 200 });
}

export function workqueueSearch(token: string, locationId: string): void {
  const res = http.post(
    `${config.eventsUrl}/event.search?batch=1`,
    JSON.stringify({
      "0": {
        query: {
          type: "and",
          clauses: [
            {
              status: { type: "exact", term: "DECLARED" },
              "legalStatuses.DECLARED.createdAtLocation": {
                type: "within",
                location: locationId,
              },
              flags: {
                anyOf: ["validated"],
                noneOf: [
                  "approval-required-for-late-registration",
                  "potential-duplicate",
                ],
              },
            },
          ],
        },
        offset: 0,
        limit: 10,
        sort: [{ field: "updatedAt", direction: "desc" }],
      },
    }),
    { headers: headers(token), tags: { name: "workqueue.search" } },
  );
  check(res, { "workqueue.search: 200": (r) => r.status === 200 });
}
