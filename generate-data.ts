/**
 * Event seeder.
 *
 * Inserts randomised events into app.events with varied action chains
 * into app.event_actions, directly via pg. Designed for local development only.
 *
 * The seeder gets the event configurations from the running OpenCRVS. Each
 * record gets a random event, and its declaration follows the form of that
 * event.
 *
 * Usage:
 *   yarn seed-events [--count <number>] [-n <number>]
 *
 * Options:
 *   --count, -n  Total number of events to generate (default: unlimited)
 *
 * Environment variables:
 *   EVENTS_POSTGRES_URL  – default: postgres://events_app:app_password@localhost:5432/events
 *   BATCH_SIZE           – events per batch (default 100)
 *   SLEEP_MS             – pause between batches in ms (default 0)
 *   GATEWAY_URL          – default: http://localhost:7070
 *   EVENTS_URL           – default: http://localhost:5555
 *   CRVS_USERNAME        – the user that reads the event configurations (default r.flnrtzbz)
 *   CRVS_PASSWORD        – default: test
 *   S3_*                 – the bucket for the files of the records. See src/bucket.ts.
 *
 */

import { Pool } from "pg";
import { randomUUID } from "crypto";
import { z } from "zod";
import { createClient } from "@opencrvs/toolkit/api";
import {
  ActionUpdate,
  DeclarationActions,
  SetAdministrativeAreaPayload,
  SetLocationPayload,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";
import { createFileStore, RecordFile } from "./src/bucket";
import {
  createHierarchyPicker,
  createVersionResolver,
  generateAnnotation,
  generateDeclaration,
  getFileValues,
} from "./src/declaration";

// ─── Configuration ───────────────────────────────────────────────────────────

const EVENTS_POSTGRES_URL =
  process.env.EVENTS_POSTGRES_URL ??
  "postgres://events_app:app_password@localhost:5432/events";

const BATCH_SIZE = Number(process.env.BATCH_SIZE) || 100;
const SLEEP_MS = Number(process.env.SLEEP_MS) || 0;

/** Parse --count / -n from CLI args. Returns Infinity when not set. */
function parseMaxEvents(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--count" || args[i] === "-n") && args[i + 1]) {
      const n = Number(args[i + 1]);
      if (Number.isFinite(n) && n > 0) return Math.floor(n);
      console.error(`❌ Invalid value for ${args[i]}: "${args[i + 1]}"`);
      process.exit(1);
    }
  }
  return Infinity;
}

const MAX_EVENTS = parseMaxEvents();

// The same names and defaults as in src/config.ts of the k6 tests.
const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:7070";
const EVENTS_URL = process.env.EVENTS_URL ?? "http://localhost:5555";

/** A seeded user. Each user can read the event configurations. */
const USERNAME = process.env.CRVS_USERNAME ?? "r.flnrtzbz";
const PASSWORD = process.env.CRVS_PASSWORD ?? "test";

/** Test environments accept this code for two-factor authentication. */
const VERIFICATION_CODE = "000000";

// ─── Types ───────────────────────────────────────────────────────────────────

interface DbUser {
  id: string;
  role: string;
}

interface ActionRow {
  id: string;
  action_type: string;
  status: "Requested" | "Accepted" | "Rejected";
  event_id: string;
  created_by: string;
  created_by_role: string;
  created_by_user_type: "user" | "system";
  created_at_location: string;
  created_at: Date;
  assigned_to: string | null;
  registration_number: string | null;
  request_id: string | null;
  transaction_id: string;
  custom_action_type: string | null;
  content: object | null;
  annotation: object | null;
  declaration: object;
  original_action_id: string | null;
  created_by_signature: string | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const TRACKING_ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** Random 3-char prefix, fixed for the lifetime of the process. */
const TRACKING_ID_PREFIX = Array.from(
  { length: 3 },
  () => TRACKING_ID_CHARS[Math.floor(Math.random() * TRACKING_ID_CHARS.length)],
).join("");

let trackingIdCounter = 0;

/**
 * Generate a short alphanumeric tracking ID (8 chars, uppercase).
 * Last 5 chars are a base-36 counter: tracking_id is UNIQUE and the batched
 * insert has no retry, so one duplicate aborts the run.
 */
function generateTrackingId(): string {
  const suffix = (trackingIdCounter++)
    .toString(36)
    .toUpperCase()
    .padStart(5, "0");
  return `${TRACKING_ID_PREFIX}${suffix}`;
}

/** Generate a 12-char alphanumeric registration number like 47WDGH7FYFF3. */
function generateRegistrationNumber(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let num = "";
  for (let i = 0; i < 12; i++) {
    num += chars[Math.floor(Math.random() * chars.length)];
  }
  return num;
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

/** Generate a random date within the last 3 years. */
function randomBaseDate(): Date {
  const now = Date.now();
  const threeYearsMs = 3 * 365.25 * 24 * 60 * 60 * 1000;
  return new Date(now - Math.random() * threeYearsMs);
}

/** Advance a date by 1–48 hours (random). */
function advanceDate(d: Date): Date {
  const hoursMs = (1 + Math.random() * 47) * 60 * 60 * 1000;
  return new Date(d.getTime() + hoursMs);
}

/** Advance a date by 1–5 seconds (for Requested→Accepted pairs). */
function advanceDateBySeconds(d: Date): Date {
  const secondsMs = (1 + Math.random() * 4) * 1000;
  return new Date(d.getTime() + secondsMs);
}

// ─── Event configuration ─────────────────────────────────────────────────────

const AuthenticateResponse = z.object({ nonce: z.string() });
const VerifyCodeResponse = z.object({ token: z.string() });

async function getToken(): Promise<string> {
  const authenticateResponse = await fetch(`${GATEWAY_URL}/auth/authenticate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: USERNAME, password: PASSWORD }),
  });
  const { nonce } = AuthenticateResponse.parse(
    await authenticateResponse.json(),
  );

  const verifyResponse = await fetch(`${GATEWAY_URL}/auth/verifyCode`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ nonce, code: VERIFICATION_CODE }),
  });
  const { token } = VerifyCodeResponse.parse(await verifyResponse.json());

  return token;
}

/** Returns each event configuration with all of its versions. */
async function getEventConfigurations(): Promise<VersionedEventConfig[]> {
  const client = createClient(EVENTS_URL, `Bearer ${await getToken()}`);

  return VersionedEventConfig.array().parse(
    await client.event.config.get.query(),
  );
}

// ─── Action chain templates ──────────────────────────────────────────────────

type ActionSpec = {
  actionType: string;
  status: "Requested" | "Accepted" | "Rejected";
  /** Which transaction-id group this action belongs to: 'init' or 'main'. */
  txGroup: "init" | "main";
  /** If true, the declaration JSONB is populated. */
  hasDeclaration?: boolean;
  /** If true, annotation is populated. */
  hasAnnotation?: boolean;
  /** Extra fields to set. */
  extras?: Partial<
    Pick<
      ActionRow,
      | "assigned_to"
      | "registration_number"
      | "request_id"
      | "content"
      | "custom_action_type"
    >
  >;
};

type ChainTemplate = {
  /** Human-readable name for logging/debugging. */
  name: string;
  weight: number;
  /** Build the action specs (may depend on runtime-random values). */
  build: (ctx: { userId: string; registrationNumber: string }) => ActionSpec[];
};

const CHAIN_TEMPLATES: ChainTemplate[] = [
  // ── Draft only ──
  {
    name: "draft",
    weight: 5,
    build: () => [
      { actionType: "CREATE", status: "Requested", txGroup: "init" },
      { actionType: "CREATE", status: "Accepted", txGroup: "init" },
    ],
  },

  // ── Declared (pending review) ──
  {
    name: "declared",
    weight: 15,
    build: ({ userId }) => [
      { actionType: "CREATE", status: "Requested", txGroup: "init" },
      { actionType: "CREATE", status: "Accepted", txGroup: "init" },
      {
        actionType: "ASSIGN",
        status: "Requested",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "ASSIGN",
        status: "Accepted",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "DECLARE",
        status: "Requested",
        txGroup: "main",
        hasDeclaration: true,
        hasAnnotation: true,
      },
      { actionType: "DECLARE", status: "Accepted", txGroup: "main" },
    ],
  },

  // ── Declared then unassigned ──
  {
    name: "declared-unassigned",
    weight: 8,
    build: ({ userId }) => [
      { actionType: "CREATE", status: "Requested", txGroup: "init" },
      { actionType: "CREATE", status: "Accepted", txGroup: "init" },
      {
        actionType: "ASSIGN",
        status: "Requested",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "ASSIGN",
        status: "Accepted",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "DECLARE",
        status: "Requested",
        txGroup: "main",
        hasDeclaration: true,
        hasAnnotation: true,
      },
      { actionType: "DECLARE", status: "Accepted", txGroup: "main" },
      { actionType: "UNASSIGN", status: "Requested", txGroup: "main" },
      { actionType: "UNASSIGN", status: "Accepted", txGroup: "main" },
    ],
  },

  // ── Fully registered ──
  {
    name: "registered",
    weight: 25,
    build: ({ userId, registrationNumber }) => [
      { actionType: "CREATE", status: "Requested", txGroup: "init" },
      { actionType: "CREATE", status: "Accepted", txGroup: "init" },
      {
        actionType: "ASSIGN",
        status: "Requested",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "ASSIGN",
        status: "Accepted",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "DECLARE",
        status: "Requested",
        txGroup: "main",
        hasDeclaration: true,
        hasAnnotation: true,
      },
      { actionType: "DECLARE", status: "Accepted", txGroup: "main" },
      {
        actionType: "REGISTER",
        status: "Requested",
        txGroup: "main",
        hasAnnotation: true,
      },
      {
        actionType: "REGISTER",
        status: "Accepted",
        txGroup: "main",
        extras: { registration_number: registrationNumber },
      },
      { actionType: "UNASSIGN", status: "Requested", txGroup: "main" },
      { actionType: "UNASSIGN", status: "Accepted", txGroup: "main" },
    ],
  },

  // ── Registered + certificate printed ──
  {
    name: "registered-printed",
    weight: 15,
    build: ({ userId, registrationNumber }) => [
      { actionType: "CREATE", status: "Requested", txGroup: "init" },
      { actionType: "CREATE", status: "Accepted", txGroup: "init" },
      {
        actionType: "ASSIGN",
        status: "Requested",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "ASSIGN",
        status: "Accepted",
        txGroup: "init",
        extras: { assigned_to: userId },
      },
      {
        actionType: "DECLARE",
        status: "Requested",
        txGroup: "main",
        hasDeclaration: true,
        hasAnnotation: true,
      },
      { actionType: "DECLARE", status: "Accepted", txGroup: "main" },
      {
        actionType: "REGISTER",
        status: "Requested",
        txGroup: "main",
        hasAnnotation: true,
      },
      {
        actionType: "REGISTER",
        status: "Accepted",
        txGroup: "main",
        extras: { registration_number: registrationNumber },
      },
      { actionType: "UNASSIGN", status: "Requested", txGroup: "main" },
      { actionType: "UNASSIGN", status: "Accepted", txGroup: "main" },
      { actionType: "PRINT_CERTIFICATE", status: "Requested", txGroup: "main" },
      { actionType: "PRINT_CERTIFICATE", status: "Accepted", txGroup: "main" },
    ],
  },
];

// Build a weighted picker from the templates.
const TOTAL_WEIGHT = CHAIN_TEMPLATES.reduce((s, t) => s + t.weight, 0);

function pickChainTemplate(): ChainTemplate {
  let r = Math.random() * TOTAL_WEIGHT;
  for (const t of CHAIN_TEMPLATES) {
    r -= t.weight;
    if (r <= 0) return t;
  }
  return CHAIN_TEMPLATES[CHAIN_TEMPLATES.length - 1];
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const pool = new Pool({ connectionString: EVENTS_POSTGRES_URL });

  // Graceful shutdown
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    console.log("\n⏳ Finishing current batch then shutting down…");
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // ── Bootstrap: load event configurations from the API, places & users from DB ──
  const configurations = await getEventConfigurations();
  if (configurations.length === 0) {
    console.error("❌ The country config has no events.");
    await pool.end();
    process.exit(1);
  }
  const versionResolvers = configurations.map(createVersionResolver);
  console.log(
    `📋 Loaded events: ${configurations.map(({ id }) => id).join(", ")}`,
  );

  const { rows: locationRows } = await pool.query(
    `SELECT id, name, location_type AS "locationType",
            administrative_area_id AS "administrativeAreaId"
       FROM app.locations
      WHERE deleted_at IS NULL`,
  );
  if (locationRows.length === 0) {
    console.error(
      "❌ No locations found in app.locations — seed locations first.",
    );
    await pool.end();
    process.exit(1);
  }
  const locations = SetLocationPayload.array().parse(locationRows);
  const locationIds = locations.map((r) => r.id);
  console.log(`📍 Loaded ${locationIds.length} locations`);

  const { rows: administrativeAreaRows } = await pool.query(
    `SELECT id, name, parent_id AS "parentId"
       FROM app.administrative_areas
      WHERE deleted_at IS NULL`,
  );
  const hierarchy = createHierarchyPicker(
    SetAdministrativeAreaPayload.array().parse(administrativeAreaRows),
    locations,
  );
  const storeFiles = createFileStore();

  const { rows: userRows } = await pool.query<DbUser>(
    "SELECT id, role FROM app.users WHERE status = $1",
    ["active"],
  );
  if (userRows.length === 0) {
    console.error("❌ No active users found in app.users — seed users first.");
    await pool.end();
    process.exit(1);
  }
  console.log(`👤 Loaded ${userRows.length} users`);

  // ── Infinite loop ──
  let totalEvents = 0;
  let totalActions = 0;
  let batchNum = 0;

  const limitLabel = Number.isFinite(MAX_EVENTS)
    ? `${MAX_EVENTS} events`
    : "∞ (unlimited)";
  console.log(
    `\n🚀 Starting seeder: ${BATCH_SIZE} events/batch, ${SLEEP_MS}ms pause, target: ${limitLabel}\n` +
      `   Press Ctrl+C to stop gracefully.\n`,
  );

  while (!stopping && totalEvents < MAX_EVENTS) {
    // If we're near the limit, shrink the batch so we don't overshoot
    const eventsThisBatch = Math.min(BATCH_SIZE, MAX_EVENTS - totalEvents);
    batchNum++;
    const client = await pool.connect();

    try {
      const start = Date.now();
      await client.query("BEGIN");

      const eventValues: string[] = [];
      const eventParams: unknown[] = [];
      const actionRows: unknown[][] = [];
      const files: RecordFile[] = [];

      let paramIdx = 1;

      for (let i = 0; i < eventsThisBatch; i++) {
        const eventId = UUID.parse(randomUUID());
        const trackingId = generateTrackingId();
        const txIdInit = `tmp-${randomUUID()}`;
        const txIdMain = randomUUID();
        const registrationNumber = generateRegistrationNumber();

        const baseDate = randomBaseDate();

        // The record keeps the version that is in effect on its date, as in
        // the events service.
        const version = pick(versionResolvers)(baseDate);

        // Insert event
        eventValues.push(
          `($${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++}, $${paramIdx++})`,
        );
        eventParams.push(
          eventId,
          version.eventConfig.id,
          txIdInit,
          trackingId,
          baseDate,
          baseDate,
          version.versionId,
        );

        // Pick a chain
        const user = pick(userRows);
        const template = pickChainTemplate();
        const specs = template.build({
          userId: user.id,
          registrationNumber,
        });

        // Generated at the DECLARE action, because some conditionals count
        // days from the date of that action.
        let declaration: ActionUpdate = {};

        let ts = baseDate;
        let lastRequestedRow: unknown[] | null = null;
        for (let si = 0; si < specs.length; si++) {
          const spec = specs[si];
          const prevSpec = si > 0 ? specs[si - 1] : null;

          // Is this the Accepted half of a Requested→Accepted pair?
          const isAcceptedHalf =
            prevSpec &&
            prevSpec.actionType === spec.actionType &&
            prevSpec.status === "Requested" &&
            spec.status === "Accepted";

          // Use a small seconds delay for the Accepted half of a Requested→Accepted pair,
          // otherwise advance by 1–48 hours between different actions.
          if (isAcceptedHalf) {
            ts = advanceDateBySeconds(ts);
          } else {
            ts = advanceDate(ts);
          }

          if (isAcceptedHalf && lastRequestedRow) {
            // Clone the Requested row — identical except for id, status,
            // created_at, and any status-dependent extras (e.g. registration_number).
            const row = [...lastRequestedRow];
            row[0] = randomUUID(); // id
            row[2] = spec.status; // status → "Accepted"
            row[8] = ts; // created_at
            // Apply status-dependent extras on top of the clone
            if (spec.extras?.assigned_to !== undefined)
              row[9] = spec.extras.assigned_to;
            if (spec.extras?.registration_number !== undefined)
              row[10] = spec.extras.registration_number;
            if (spec.extras?.request_id !== undefined)
              row[11] = spec.extras.request_id;
            if (spec.extras?.custom_action_type !== undefined)
              row[13] = spec.extras.custom_action_type;
            if (spec.extras?.content)
              row[14] = JSON.stringify(spec.extras.content);
            actionRows.push(row);
            lastRequestedRow = null;
          } else {
            const actionId = randomUUID();
            const txId = spec.txGroup === "init" ? txIdInit : txIdMain;
            const target = {
              eventId,
              version,
              declaredAt: ts,
              hierarchy,
              state: "declared",
            } as const;
            if (spec.hasDeclaration) {
              declaration = generateDeclaration(target);
            }
            const annotation = spec.hasAnnotation
              ? generateAnnotation(
                  target,
                  DeclarationActions.parse(spec.actionType),
                  declaration,
                )
              : null;
            const actionUser = pick(userRows);
            const locationId = pick(locationIds);

            // The Accepted action repeats these values, so only the Requested action adds the files.
            files.push(
              ...[
                ...(spec.hasDeclaration ? getFileValues(declaration) : []),
                ...getFileValues(annotation ?? {}),
              ].map((value) => ({ value, createdBy: actionUser.id })),
            );

            const row = [
              actionId,
              spec.actionType,
              spec.status,
              eventId,
              actionUser.id,
              actionUser.role,
              "user",
              locationId,
              ts,
              spec.extras?.assigned_to ?? null,
              spec.extras?.registration_number ?? null,
              spec.extras?.request_id ?? null,
              txId,
              spec.extras?.custom_action_type ?? null,
              spec.extras?.content ? JSON.stringify(spec.extras.content) : "{}",
              annotation ? JSON.stringify(annotation) : null,
              spec.hasDeclaration
                ? JSON.stringify(declaration)
                : JSON.stringify({}),
              null, // original_action_id
              null, // created_by_signature
            ];
            actionRows.push(row);

            // Remember Requested rows so the next Accepted can clone them
            lastRequestedRow = spec.status === "Requested" ? row : null;
          }
        }

        totalActions += specs.length;
      }

      // The records refer to their files, so the files are stored first.
      await storeFiles(files);

      // Bulk-insert events
      await client.query(
        `INSERT INTO app.events (id, event_type, transaction_id, tracking_id, created_at, updated_at, config_version_id)
         VALUES ${eventValues.join(", ")}`,
        eventParams,
      );

      /***
       * Limit is arbitrary. Technically it allows 2^16 parameters, so there is room for additional params.
       */
      const ACTION_ROWS_PER_INSERT = 1000;
      // Bulk-insert actions
      for (let i = 0; i < actionRows.length; i += ACTION_ROWS_PER_INSERT) {
        const rows = actionRows.slice(i, i + ACTION_ROWS_PER_INSERT);
        const values = rows.map(
          (row, r) =>
            `(${row.map((_, c) => `$${r * row.length + c + 1}`).join(",")})`,
        );

        await client.query(
          `INSERT INTO app.event_actions
            (id, action_type, status, event_id, created_by, created_by_role,
             created_by_user_type, created_at_location, created_at,
             assigned_to, registration_number, request_id, transaction_id,
             custom_action_type, content, annotation, declaration,
             original_action_id, created_by_signature)
           VALUES ${values.join(", ")}`,
          rows.flat(),
        );
      }

      await client.query("COMMIT");
      totalEvents += eventsThisBatch;
      const total = Date.now() - start;
      console.log(
        `✅ Batch ${batchNum}: +${eventsThisBatch} events, ${files.length} files | Total: ${totalEvents} events, ${totalActions} actions, took ${total}ms so ${Math.round(
          total / eventsThisBatch,
        )}ms per event`,
      );
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(`❌ Batch ${batchNum} failed, rolled back:`, err);
    } finally {
      client.release();
    }

    if (!stopping) {
      await sleep(SLEEP_MS);
    }
  }

  console.log(
    `\n🏁 Stopped. Inserted ${totalEvents} events and ${totalActions} actions total.\n`,
  );
  await pool.end();
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
