import { firstName, pickWeighted } from "./data";
import type { ActionUpdate, UUID } from "@opencrvs/toolkit/events";
import { getDeclarationFields, type TrimmedEventConfig } from "./commons/form";
import {
  AreaRef,
  createHierarchyPicker,
  createVersionResolver,
  DeclarationTarget,
  eventWeights,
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

export type EventSetup = {
  /** In the order of the shared configurations. */
  eventTypes: string[];
  /** Empty when the VUs read the shared configurations. */
  configurations: TrimmedEventConfig[];
  areas: AreaRef[];
  locations: LocationRef[];
  /** The ID of the first name field of the form of each event type. An event type with no name field has no entry. */
  nameFieldIds: Record<string, string>;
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

/** Finds the ID of the first name field in the version of the event that is in effect now. */
function findNameFieldId(
  configuration: TrimmedEventConfig
): string | undefined {
  const { eventConfig } = createVersionResolver(configuration)(new Date());

  return getDeclarationFields(eventConfig).find(({ type }) => type === "NAME")
    ?.id;
}

/** Use it as the `setup()` of a test: `export const setup = loadEventSetup`. */
export function loadEventSetup(): EventSetup {
  const { token } = authenticate(
    config.gatewayUrl,
    config.username,
    config.password
  );
  const configurations: TrimmedEventConfig[] | null =
    sharedConfigurations ?? getEventConfigurations(token);
  const locations = listLocations(token);
  const areas = listAdministrativeAreas(token);
  if (!configurations?.length || !locations?.length || !areas?.length) {
    throw new Error(
      "Could not load the event configurations, the locations or the administrative areas"
    );
  }

  // A SharedArray is not an array, but Array.from() reads it.
  const eventTypes = Array.from(configurations, ({ id }) => id);
  const weights = eventWeights(eventTypes);

  const nameFieldIds: Record<string, string> = {};
  for (const configuration of Array.from(configurations)) {
    if ((weights[configuration.id] ?? 0) === 0) {
      continue;
    }
    const fieldId = findNameFieldId(configuration);
    if (fieldId) {
      nameFieldIds[configuration.id] = fieldId;
    }
  }

  return {
    eventTypes,
    configurations: sharedConfigurations
      ? []
      : configurations
          .filter(({ id }) => (weights[id] ?? 0) > 0)
          .map(trimConfiguration),
    areas: sampleAreas(areas),
    locations: sampleLocations(locations),
    nameFieldIds,
  };
}

type WeightedEvent = {
  eventType: string;
  weight: number;
  resolveVersion: VersionResolver;
};

type VUState = {
  events: WeightedEvent[];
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

  const weights = eventWeights(setup.eventTypes);

  state = {
    events: versionResolvers(setup)
      .map(([eventType, resolveVersion]) => ({
        eventType,
        weight: weights[eventType] ?? 0,
        resolveVersion,
      }))
      .filter(({ weight }) => weight > 0),
    hierarchy: createHierarchyPicker(setup.areas, setup.locations),
  };

  return state;
}

export function pickEventType(setup: EventSetup): string {
  return pickWeighted(getState(setup).events).eventType;
}

type GeneratedRecord = {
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

type NameSearch = {
  eventType: string;
  fieldId: string;
  name: string;
};

/** Returns `undefined` when the form of the event has no name field. */
export function generateNameSearch(setup: EventSetup): NameSearch | undefined {
  const { eventType } = pickWeighted(getState(setup).events);
  const fieldId = setup.nameFieldIds[eventType];

  return fieldId ? { eventType, fieldId, name: firstName() } : undefined;
}
