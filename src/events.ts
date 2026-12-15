/**
 * Event mix:
 *   EVENT_WEIGHTS: e.g. "birth=56,death=29,marriage=15". An event type that is not in the list gets no records.
 *   Without EVENT_WEIGHTS, the event types with "birth", "death" or "marriage" in their id get the annual volumes
 *   in the README. If no id matches, all event types get the same share.
 */

import { firstName } from "./data";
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
  generateAnnotation,
  generateDeclaration,
  HierarchyPicker,
  LocationRef,
  VersionResolver,
} from "./declaration";
import { authenticate } from "./auth";
import {
  getEventConfigurations,
  listAdministrativeAreas,
  listLocations,
} from "./client";
import { config } from "./config";
import { sharedConfigurations } from "./configurations";
import { trimConfiguration } from "./trim";

/** k6 gives each VU its own copy of the setup data, so the setup keeps only a sample of the places. */
const LOCATIONS_PER_TYPE = 200;
const LEAF_AREAS = 300;

const README_VOLUMES: Array<[RegExp, number]> = [
  [/birth/i, 1_358_989],
  [/death/i, 701_884],
  [/marriage/i, 371_825],
];

type EventWeights = Record<string, number>;

export type EventSetup = {
  /** In the order of the shared configurations. */
  eventTypes: string[];
  /** Empty when the VUs read the shared configurations. */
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
    sample(group, LOCATIONS_PER_TYPE)
  );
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
    })
  );

  const unknown = Object.keys(weights).filter((id) => !eventTypes.includes(id));
  if (unknown.length > 0) {
    throw new Error(
      `EVENT_WEIGHTS has unknown event types: ${unknown.join(", ")}. The known event types are: ${eventTypes.join(", ")}`
    );
  }

  return weights;
}

function readmeWeights(eventTypes: string[]): EventWeights {
  const weights: EventWeights = Object.fromEntries(
    eventTypes.map((id) => [
      id,
      README_VOLUMES.find(([pattern]) => pattern.test(id))?.[1] ?? 0,
    ])
  );

  return Object.values(weights).some((weight) => weight > 0)
    ? weights
    : Object.fromEntries(eventTypes.map((id) => [id, 1]));
}

function logEventMix(weights: EventWeights): void {
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  const shares = Object.entries(weights).map(
    ([id, weight]) => `${id} ${Math.round((weight / total) * 100)}%`
  );

  console.log(`Event mix: ${shares.join(", ")}`);
}

/** Use it as the `setup()` of a test: `export const setup = loadEventSetup`. */
export function loadEventSetup(): EventSetup {
  const { token } = authenticate(
    config.gatewayUrl,
    config.username,
    config.password
  );
  const configurations = sharedConfigurations ?? getEventConfigurations(token);
  const locations = listLocations(token);
  const areas = listAdministrativeAreas(token);
  if (!configurations?.length || !locations?.length || !areas?.length) {
    throw new Error(
      "Could not load the event configurations, the locations or the administrative areas"
    );
  }

  // A SharedArray is not an array, but Array.from() reads it.
  const eventTypes = Array.from(configurations, ({ id }) => id);
  const weights = __ENV.EVENT_WEIGHTS
    ? parseWeights(__ENV.EVENT_WEIGHTS, eventTypes)
    : readmeWeights(eventTypes);
  logEventMix(weights);

  return {
    eventTypes,
    configurations: sharedConfigurations
      ? []
      : configurations
          .filter(({ id }) => (weights[id] ?? 0) > 0)
          .map(trimConfiguration),
    weights,
    areas: sampleAreas(areas),
    locations: sampleLocations(locations),
  };
}

type WeightedEvent = {
  eventType: string;
  weight: number;
  resolveVersion: VersionResolver;
};

type VUState = {
  events: WeightedEvent[];
  totalWeight: number;
  hierarchy: HierarchyPicker;
};

/** k6 keeps module-level state for each VU. */
let state: VUState | undefined;

/** A VU reads a shared configuration again for each record, so it keeps no copy of the configuration. */
function versionResolvers(setup: EventSetup): Array<[string, VersionResolver]> {
  const shared = sharedConfigurations;
  if (!shared) {
    return setup.configurations.map((configuration) => [
      configuration.id,
      createVersionResolver(configuration),
    ]);
  }

  return setup.eventTypes.map((eventType, index) => [
    eventType,
    (date) => createVersionResolver(shared[index])(date),
  ]);
}

function getState(setup: EventSetup): VUState {
  if (state) {
    return state;
  }

  const events = versionResolvers(setup)
    .map(([eventType, resolveVersion]) => ({
      eventType,
      weight: setup.weights[eventType] ?? 0,
      resolveVersion,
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

export function pickEventType(setup: EventSetup): string {
  return pickEvent(getState(setup)).eventType;
}

export type GeneratedRecord = {
  declaration: ActionUpdate;
  declareAnnotation: ActionUpdate;
  registerAnnotation: ActionUpdate;
};

export function generateRecord(
  setup: EventSetup,
  { id, type }: { id: UUID; type: string }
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
    state: "before-declare",
  };
  const declaration = generateDeclaration(target);

  return {
    declaration,
    declareAnnotation: generateAnnotation(target, "DECLARE", declaration),
    registerAnnotation: generateAnnotation(
      { ...target, state: "declared" },
      "REGISTER",
      declaration
    ),
  };
}

export type NameSearch = {
  eventType: string;
  fieldId: string;
  name: string;
};

/** Returns `undefined` when the form of the event has no name field. */
export function generateNameSearch(setup: EventSetup): NameSearch | undefined {
  const { eventType, resolveVersion } = pickEvent(getState(setup));
  const { eventConfig } = resolveVersion(new Date());
  const nameField = getDeclarationFields(eventConfig).find(
    ({ type }) => type === "NAME"
  );

  return nameField
    ? { eventType, fieldId: nameField.id, name: firstName() }
    : undefined;
}
