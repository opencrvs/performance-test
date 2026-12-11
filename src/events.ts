/**
 * Picks an event type for each k6 iteration and builds its declaration.
 *
 * `setup()` loads the event configurations and the places once from the API. See `loadEventSetup`.
 * k6 gives each VU its own copy of the setup data, so the setup keeps only a sample of the places.
 * Each VU builds declarations with the same code as the data generator. See `src/declaration.ts`.
 *
 * Event mix:
 *   EVENT_WEIGHTS: e.g. "birth=56,death=29,marriage=15". An event type that is not in the list gets no records.
 *   Without EVENT_WEIGHTS, an event type with "birth", "death" or "marriage" in its id gets its share of the
 *   annual volumes in the README. The other event types get no records. If no id matches, all event types get the same share.
 */

import { firstName } from "./commons/fake";
import type {
  ActionUpdate,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";
import { getDeclarationFields } from "./commons/form";
import {
  AreaRef,
  createHierarchyPicker,
  createVersionResolver,
  DeclarationTarget,
  findVersionInEffect,
  generateAnnotation,
  generateDeclaration,
  HierarchyPicker,
  LocationRef,
  VersionResolver,
} from "./declaration";
import { authenticate } from "./auth";
import {
  FieldTerm,
  getEventConfigurations,
  listAdministrativeAreas,
  listLocations,
} from "./client";
import { config } from "./config";

/** The number of locations of each location type that the sample keeps. */
const LOCATIONS_PER_TYPE = 200;
/** The number of areas at the lowest level that the sample keeps. */
const LEAF_AREAS = 300;

/** The annual volumes in the README. */
const README_VOLUMES: Array<[RegExp, number]> = [
  [/birth/i, 1_358_989],
  [/death/i, 701_884],
  [/marriage/i, 371_825],
];

/** The weight of each event type. An event type with weight 0 gets no records. */
type EventWeights = Record<string, number>;

/** The data that `setup()` returns. k6 gives a copy to each VU. */
export type EventSetup = {
  configurations: VersionedEventConfig[];
  weights: EventWeights;
  areas: AreaRef[];
  locations: LocationRef[];
};

function sample<T>(items: T[], size: number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }

  return copy.slice(0, size);
}

function sampleLocations(locations: LocationRef[]): LocationRef[] {
  const byType = new Map<string | null, LocationRef[]>();
  for (const location of locations) {
    const group = byType.get(location.locationType) ?? [];
    group.push(location);
    byType.set(location.locationType, group);
  }

  return [...byType.values()].flatMap((group) =>
    sample(group, LOCATIONS_PER_TYPE),
  );
}

/** The actions whose forms a record fills. See `generateRecord`. */
const FILLED_ACTIONS: string[] = ["DECLARE", "REGISTER"];

/** A text of the configuration, e.g. a label. The records do not use the texts. */
function isText(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && "defaultMessage" in value
  );
}

/**
 * Returns a copy of the value without the parts that the records do not use:
 * the texts, the validation of the fields and all of a street address field except its id.
 */
function withoutUnusedParts(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutUnusedParts);
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, entry]) => key !== "validation" && !isText(entry))
      .map(([key, entry]) => [
        key,
        key === "streetAddressForm"
          ? (entry as Array<{ id: string }>).map(({ id }) => ({ id }))
          : withoutUnusedParts(entry),
      ]),
  );
}

/**
 * Returns the version in effect now. The records use the current date.
 * NOTE: A version that takes effect during the test is not included, so the records keep the older form.
 */
function currentVersion(
  configuration: VersionedEventConfig,
): VersionedEventConfig["versions"] {
  const current = findVersionInEffect(configuration, new Date());

  return current ? [current] : [];
}

/**
 * Keeps only the parts of a configuration that the records use: the version in effect now, the date of the event and the filled actions.
 * k6 gives each VU its own copy of the setup data, so a smaller configuration uses less memory in each VU.
 */
function trimConfiguration(
  configuration: VersionedEventConfig,
): VersionedEventConfig {
  return withoutUnusedParts({
    id: configuration.id,
    versions: currentVersion(configuration).map(
      ({ id, effectiveFrom, dateOfEvent, actions }) => ({
        id,
        effectiveFrom,
        dateOfEvent,
        actions: actions.filter(({ type }) => FILLED_ACTIONS.includes(type)),
      }),
    ),
  }) as VersionedEventConfig;
}

/** Returns some areas at the lowest level and all areas above them. */
function sampleAreas(areas: AreaRef[]): AreaRef[] {
  const byId = new Map(areas.map((area) => [area.id, area]));
  const parentIds = new Set(areas.map(({ parentId }) => parentId));
  const leaves = areas.filter(({ id }) => !parentIds.has(id));

  const kept = new Map<UUID, AreaRef>();
  for (const leaf of sample(leaves, LEAF_AREAS)) {
    let area: AreaRef | undefined = leaf;
    while (area && !kept.has(area.id)) {
      kept.set(area.id, area);
      area = area.parentId ? byId.get(area.parentId) : undefined;
    }
  }

  return [...kept.values()];
}

function parseWeights(value: string, eventTypes: string[]): EventWeights {
  const weights: EventWeights = Object.fromEntries(
    value.split(",").map((entry) => {
      const [id, weight] = entry.split("=");
      return [id.trim(), Number(weight)];
    }),
  );

  const unknown = Object.keys(weights).filter((id) => !eventTypes.includes(id));
  if (unknown.length > 0) {
    throw new Error(
      `EVENT_WEIGHTS has unknown event types: ${unknown.join(", ")}. The known event types are: ${eventTypes.join(", ")}`,
    );
  }

  return weights;
}

function readmeWeights(eventTypes: string[]): EventWeights {
  const weights: EventWeights = Object.fromEntries(
    eventTypes.map((id) => [
      id,
      README_VOLUMES.find(([pattern]) => pattern.test(id))?.[1] ?? 0,
    ]),
  );

  return Object.values(weights).some((weight) => weight > 0)
    ? weights
    : equalWeights(eventTypes);
}

function logEventMix(weights: EventWeights): void {
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  const shares = Object.entries(weights).map(
    ([id, weight]) => `${id} ${Math.round((weight / total) * 100)}%`,
  );

  console.log(`Event mix: ${shares.join(", ")}`);
}

/** Gives each event type the same share of the records. */
function equalWeights(eventTypes: string[]): EventWeights {
  return Object.fromEntries(eventTypes.map((id) => [id, 1]));
}

/**
 * Use it as the `setup()` of a test: `export const setup = loadEventSetup`.
 * Its result is the `setup` argument of the functions below.
 *
 * @param mix the weights without EVENT_WEIGHTS. `readme` follows the volumes in the README. `equal` gives all event types records.
 */
export function loadEventSetup(mix: "readme" | "equal" = "readme"): EventSetup {
  const { token } = authenticate(
    config.gatewayUrl,
    config.username,
    config.password,
  );
  const configurations = getEventConfigurations(token);
  const locations = listLocations(token);
  const areas = listAdministrativeAreas(token);
  if (!configurations?.length || !locations?.length || !areas?.length) {
    throw new Error(
      "Could not load the event configurations, the locations or the administrative areas",
    );
  }

  const eventTypes = configurations.map(({ id }) => id);
  const weights = __ENV.EVENT_WEIGHTS
    ? parseWeights(__ENV.EVENT_WEIGHTS, eventTypes)
    : mix === "equal"
      ? equalWeights(eventTypes)
      : readmeWeights(eventTypes);
  logEventMix(weights);

  return {
    // An event type with weight 0 gets no records, so the VUs do not need its configuration.
    configurations: configurations
      .filter(({ id }) => (weights[id] ?? 0) > 0)
      .map(trimConfiguration),
    weights,
    areas: sampleAreas(areas),
    locations: sampleLocations(locations),
  };
}

/** An event type that gets records, with its share of the records. */
type WeightedEvent = {
  eventType: string;
  weight: number;
  resolveVersion: VersionResolver;
};

/** The builders of one VU. k6 keeps module-level state for each VU. */
type VUState = {
  events: WeightedEvent[];
  totalWeight: number;
  hierarchy: HierarchyPicker;
};

let state: VUState | undefined;

function getState(setup: EventSetup): VUState {
  if (state) {
    return state;
  }

  const events = setup.configurations
    .map((configuration) => ({
      eventType: configuration.id,
      weight: setup.weights[configuration.id] ?? 0,
      resolveVersion: createVersionResolver(configuration),
    }))
    .filter(({ weight }) => weight > 0);

  state = {
    events,
    totalWeight: events.reduce((sum, { weight }) => sum + weight, 0),
    hierarchy: createHierarchyPicker(setup.areas, setup.locations),
  };

  return state;
}

function pickEvent({ events, totalWeight }: VUState): WeightedEvent {
  let remaining = Math.random() * totalWeight;
  for (const event of events) {
    remaining -= event.weight;
    if (remaining <= 0) {
      return event;
    }
  }

  return events[events.length - 1];
}

/** Returns a random event type. The weights of the events give the mix. */
export function pickEventType(setup: EventSetup): string {
  return pickEvent(getState(setup)).eventType;
}

/** The values that k6 sends for one record. */
export type GeneratedRecord = {
  declaration: ActionUpdate;
  declareAnnotation: ActionUpdate;
  registerAnnotation: ActionUpdate;
};

/** Returns the values for a record that is declared now. Their file values refer to new files of the record. */
export function generateRecord(
  setup: EventSetup,
  { id, type }: { id: UUID; type: string },
): GeneratedRecord {
  const vu = getState(setup);
  const event = vu.events.find(({ eventType }) => eventType === type);
  if (!event) {
    throw new Error(`There is no configuration for the event ${type}`);
  }

  const declaredAt = new Date();
  const target: DeclarationTarget = {
    eventId: id,
    version: event.resolveVersion(declaredAt),
    declaredAt,
    hierarchy: vu.hierarchy,
    // k6 sends the declaration in the DECLARE request.
    state: "before-declare",
  };
  const declaration = generateDeclaration(target);

  return {
    declaration,
    declareAnnotation: generateAnnotation(target, "DECLARE", declaration),
    registerAnnotation: generateAnnotation(
      { ...target, state: "declared" },
      "REGISTER",
      declaration,
    ),
  };
}

/** A search for a first name in a name field of an event type. */
export type NameSearch = {
  eventType: string;
  name: FieldTerm;
};

/**
 * Returns a search in the first name field of a random event type.
 * Returns `undefined` when the form of the event has no name field.
 */
export function generateNameSearch(setup: EventSetup): NameSearch | undefined {
  const { eventType, resolveVersion } = pickEvent(getState(setup));
  const { eventConfig } = resolveVersion(new Date());
  const nameField = getDeclarationFields(eventConfig).find(
    ({ type }) => type === "NAME",
  );

  return nameField
    ? {
        eventType,
        name: { fieldId: nameField.id, term: firstName() },
      }
    : undefined;
}
