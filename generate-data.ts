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
 *
 */

import { faker } from "@faker-js/faker";
import { Pool } from "pg";
import { randomUUID } from "crypto";
import { z } from "zod";
import { createClient } from "@opencrvs/toolkit/api";
import {
  ActionFormConditionalContext,
  ActionType,
  ActionUpdate,
  AddressType,
  DeclarationActions,
  DeclarationActionType,
  EventConfig,
  FieldConfig,
  FieldReference,
  FieldType,
  FieldUpdateValue,
  flattenFieldReference,
  generateEmptyTestConditionalContext,
  generateEventDocument,
  getActionReviewFields,
  getDeclaration,
  getDeclarationFields,
  getMixedPath,
  isFieldReference,
  LocationTypeV1,
  omitHiddenFields,
  omitHiddenPaginatedFields,
  resolveEffectiveVersion,
  SetAdministrativeAreaPayload,
  SetLocationPayload,
  toEventConfig,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";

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

// The job runs in the namespace of OpenCRVS, so the short service names
// resolve.
const GATEWAY_URL = "http://gateway:7070";
const EVENTS_URL = "http://events:5555";

/** A seeded user. Each user can read the event configurations. */
const USERNAME = "r.flnrtzbz";
const PASSWORD = "test";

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

type ConfigurationVersion = {
  versionId: string;
  eventConfig: EventConfig;
  conditionalContext: ActionFormConditionalContext;
};

/**
 * Returns a function that gives the version that is in effect on a date. The
 * events service uses the same rule when it creates a record. Thus a record
 * with a date before a new version keeps the older form.
 */
function createVersionResolver(configuration: VersionedEventConfig) {
  // A run asks for the same few versions for each record, and the conversion
  // of a version is slow.
  const versionsById = new Map<string, ConfigurationVersion>();

  return (date: Date): ConfigurationVersion => {
    const version = resolveEffectiveVersion(configuration, date, "UTC");
    if (!version) {
      throw new Error(
        `Event '${configuration.id}' has no version in effect on ${date.toISOString()}`,
      );
    }

    const cached = versionsById.get(version.id);
    if (cached) {
      return cached;
    }

    const eventConfig = toEventConfig(configuration, version);
    const resolved = {
      versionId: version.id,
      eventConfig,
      // Some conditionals count days from the DECLARE action, so the record
      // in the context has one. See withDeclarationDate().
      conditionalContext: {
        ...generateEmptyTestConditionalContext(eventConfig),
        eventDocument: generateEventDocument({
          configuration: eventConfig,
          actions: [
            { type: ActionType.CREATE, declarationOverrides: {} },
            { type: ActionType.DECLARE, declarationOverrides: {} },
          ],
        }),
      },
    };
    versionsById.set(version.id, resolved);

    return resolved;
  };
}

// ─── Declaration generator ───────────────────────────────────────────────────

type HierarchyPicker = ReturnType<typeof createHierarchyPicker>;

function createHierarchyPicker(
  administrativeAreas: SetAdministrativeAreaPayload[],
  locations: SetLocationPayload[],
) {
  const childAreaIds = new Map<UUID | null, UUID[]>();
  for (const { id, parentId } of administrativeAreas) {
    childAreaIds.set(parentId, [...(childAreaIds.get(parentId) ?? []), id]);
  }

  const leafAreaIds = administrativeAreas
    .map(({ id }) => id)
    .filter((id) => !childAreaIds.has(id));

  return {
    /** Picks from all locations when the field gives no location types. */
    pickLocation: (locationTypes: string[]) => {
      const matches = locations.filter(
        ({ locationType }) =>
          locationTypes.length === 0 ||
          (locationType !== null && locationTypes.includes(locationType)),
      );

      if (matches.length === 0) {
        throw new Error(
          `app.locations has no location of type ${locationTypes.join(" or ")}`,
        );
      }

      return pick(matches).id;
    },
    pickTopLevelArea: () => pick(childAreaIds.get(null) ?? []),
    pickChildArea: (parentId: UUID) => pick(childAreaIds.get(parentId) ?? []),
    /** An address points to an area at the lowest level of the hierarchy. */
    pickLeafArea: () => pick(leafAreaIds),
  };
}

/**
 * The date of the event is less than one year before the declaration. A birth
 * that is one year old or older is a late registration, which shows other
 * fields.
 */
const MAX_DAYS_FROM_EVENT_TO_DECLARATION = 364;
const MIN_AGE_AT_EVENT_YEARS = 18;
const MAX_AGE_AT_EVENT_YEARS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

type FieldValueContext = {
  /** The date that the field `eventDateFieldId` gets. */
  eventDate: Date;
  /** The field that holds the date of the event, for example child.dob. */
  eventDateFieldId?: string;
  hierarchy: HierarchyPicker;
  /** Gives the value of a field that comes earlier in the form. */
  getValue: (reference: FieldReference) => unknown;
};

/**
 * Returns `undefined` for a field that gets no value. These are fields that
 * only show content, fields that an integration fills in, and files. The
 * generator does not upload documents.
 */
function generateFieldValue(
  field: FieldConfig,
  { eventDate, eventDateFieldId, hierarchy, getValue }: FieldValueContext,
): FieldUpdateValue | undefined {
  switch (field.type) {
    case FieldType.NAME:
      return {
        firstname: faker.person.firstName(),
        middlename:
          faker.helpers.maybe(() => faker.person.middleName(), {
            probability: 0.3,
          }) ?? "",
        surname: faker.person.lastName(),
      };
    case FieldType.DATE: {
      if (field.id === eventDateFieldId) {
        return eventDate.toISOString().slice(0, 10);
      }

      // The other dates in a form are dates of birth. A parent, an informant
      // or a deceased person is born before the event.
      const latest = new Date(eventDate);
      latest.setFullYear(eventDate.getFullYear() - MIN_AGE_AT_EVENT_YEARS);
      const earliest = new Date(eventDate);
      earliest.setFullYear(eventDate.getFullYear() - MAX_AGE_AT_EVENT_YEARS);

      return faker.date
        .between({ from: earliest, to: latest })
        .toISOString()
        .slice(0, 10);
    }
    case FieldType.AGE:
      return {
        age: faker.number.int({ min: 18, max: 70 }),
        asOfDateRef: field.configuration?.asOfDate?.$$field,
      };
    case FieldType.TIME:
      return faker.date.anytime().toISOString().slice(11, 16);
    case FieldType.EMAIL:
      return faker.internet.email().toLowerCase();
    case FieldType.PHONE:
      // A phone number has 10 digits and starts with 07 or 09.
      return `0${pick([7, 9])}${faker.string.numeric(8)}`;
    case FieldType.ID:
      return faker.string.numeric({ length: 10, allowLeadingZeros: false });
    case FieldType.SELECT:
    case FieldType.RADIO_GROUP:
      return field.options.length > 0 ? pick(field.options).value : undefined;
    case FieldType.CHECKBOX:
      return faker.datatype.boolean({ probability: 0.2 });
    case FieldType.COUNTRY:
      return field.defaultValue ?? faker.location.countryCode("alpha-3");
    case FieldType.TEXT:
      return faker.word.noun();
    case FieldType.TEXTAREA:
      return faker.lorem.sentence();
    case FieldType.NUMBER:
      return faker.number.int({ min: 1, max: 5 });
    case FieldType.NUMBER_WITH_UNIT:
      return field.options.length > 0
        ? {
            numericValue: faker.number.int({ min: 1, max: 72 }),
            unit: pick(field.options).value,
          }
        : undefined;
    case FieldType.LOCATION:
      return hierarchy.pickLocation(field.configuration?.locationTypes ?? []);
    case FieldType.FACILITY:
      return hierarchy.pickLocation([LocationTypeV1.enum.HEALTH_FACILITY]);
    case FieldType.OFFICE:
      return hierarchy.pickLocation([LocationTypeV1.enum.CRVS_OFFICE]);
    case FieldType.ADMINISTRATIVE_AREA: {
      const partOf = field.configuration?.partOf;
      if (!partOf) {
        return hierarchy.pickTopLevelArea();
      }

      const parentId = UUID.safeParse(getValue(partOf));
      return parentId.success
        ? hierarchy.pickChildArea(parentId.data)
        : undefined;
    }
    case FieldType.ADDRESS:
      // A domestic address keeps the record in the administrative hierarchy
      // of the database. The default value of an address field gives the
      // home country.
      return {
        country:
          field.defaultValue && "country" in field.defaultValue
            ? field.defaultValue.country
            : faker.location.countryCode("alpha-3"),
        addressType: AddressType.DOMESTIC,
        administrativeArea: hierarchy.pickLeafArea(),
        streetLevelDetails: Object.fromEntries(
          (field.configuration?.streetAddressForm ?? []).map(({ id }) => [
            id,
            faker.location.street(),
          ]),
        ),
      };
    default:
      return undefined;
  }
}

/**
 * Fills the fields in the order of the form, because a field can read the
 * value of an earlier field.
 */
function fillFields(
  fields: FieldConfig[],
  values: ActionUpdate,
  context: FieldValueContext,
) {
  for (const field of fields) {
    if (field.type === FieldType.FIELD_GROUP) {
      const group: ActionUpdate = {};
      values[field.id] = group;
      fillFields(field.fields, group, context);
      continue;
    }

    const value = generateFieldValue(field, context);
    if (value !== undefined) {
      values[field.id] = value;
    }
  }
}

/** Gives the CREATE and DECLARE actions of the context the declaration date. */
function withDeclarationDate(
  context: ActionFormConditionalContext,
  declaredAt: Date,
): ActionFormConditionalContext {
  const createdAt = declaredAt.toISOString();

  return {
    ...context,
    eventDocument: {
      ...context.eventDocument,
      actions: context.eventDocument.actions.map((action) => ({
        ...action,
        createdAt,
      })),
    },
  };
}

function getReferencedValue(values: ActionUpdate, reference: FieldReference) {
  return getMixedPath(values, flattenFieldReference(reference).join("."));
}

/** Generates the review page values of an action, for example REGISTER. */
function generateAnnotation(
  { eventConfig, conditionalContext }: ConfigurationVersion,
  actionType: DeclarationActionType,
  declaration: ActionUpdate,
  declaredAt: Date,
  hierarchy: HierarchyPicker,
): ActionUpdate {
  const fields = getActionReviewFields(eventConfig, actionType);
  const annotation: ActionUpdate = {};

  fillFields(fields, annotation, {
    eventDate: declaredAt,
    hierarchy,
    getValue: (reference) =>
      getReferencedValue({ ...declaration, ...annotation }, reference),
  });

  return (
    omitHiddenFields(
      fields,
      { declaration, annotation },
      withDeclarationDate(conditionalContext, declaredAt),
    ).annotation ?? {}
  );
}

function generateDeclaration(
  { eventConfig, conditionalContext }: ConfigurationVersion,
  declaredAt: Date,
  hierarchy: HierarchyPicker,
): ActionUpdate {
  const values: ActionUpdate = {};

  fillFields(getDeclarationFields(eventConfig), values, {
    eventDate: new Date(
      declaredAt.getTime() -
        Math.random() * MAX_DAYS_FROM_EVENT_TO_DECLARATION * DAY_MS,
    ),
    // A config can also date the event by an action, for example DECLARE.
    eventDateFieldId:
      eventConfig.dateOfEvent && isFieldReference(eventConfig.dateOfEvent)
        ? eventConfig.dateOfEvent.$$field
        : undefined,
    hierarchy,
    getValue: (reference) => getReferencedValue(values, reference),
  });

  // The events service removes the values of hidden fields, so a stored
  // declaration has no such values.
  return (
    omitHiddenPaginatedFields(
      getDeclaration(eventConfig),
      { declaration: values },
      withDeclarationDate(conditionalContext, declaredAt),
    ).declaration ?? {}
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

      let paramIdx = 1;

      for (let i = 0; i < eventsThisBatch; i++) {
        const eventId = randomUUID();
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
            if (spec.hasDeclaration) {
              declaration = generateDeclaration(version, ts, hierarchy);
            }
            const actionUser = pick(userRows);
            const locationId = pick(locationIds);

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
              spec.hasAnnotation
                ? JSON.stringify(
                    generateAnnotation(
                      version,
                      DeclarationActions.parse(spec.actionType),
                      declaration,
                      ts,
                      hierarchy,
                    ),
                  )
                : null,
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
        `✅ Batch ${batchNum}: +${eventsThisBatch} events | Total: ${totalEvents} events, ${totalActions} actions, took ${total}ms so ${Math.round(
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
