/**
 * Builds declarations that follow the form of an event configuration.
 *
 * NOTE: The module runs in Node and in k6. Import only types from the toolkit, because each k6 VU loads the bundle.
 */

import * as fake from "./data";
import type {
  ActionUpdate,
  DeclarationActionType,
  DocumentPath,
  FieldConfig,
  FieldReference,
  FieldUpdateValue,
  FileFieldValue,
  FileFieldWithOptionValue,
  UUID,
} from "@opencrvs/toolkit/events";
import {
  type FormContext,
  omitHiddenFields,
  omitHiddenPaginatedFields,
} from "./commons/conditionals";
import {
  type EventForm,
  flattenFieldReference,
  getActionReviewFields,
  getDeclaration,
  getDeclarationFields,
  getMixedPath,
  isFieldReference,
  isFileFieldValue,
  isFileFieldWithOptionValue,
  type TrimmedEventConfig,
  type TrimmedEventConfigVersion,
} from "./commons/form";

const COUNTRY_CODE = "FAR";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUUID(value: unknown): value is UUID {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

type ConfigurationVersion = {
  versionId: string;
  eventConfig: EventForm;
};

export type VersionResolver = (date: Date) => ConfigurationVersion;

const BIRTH_PATTERN = /birth/i;
const DEATH_PATTERN = /death/i;

/** The annual volumes in the README. If no event type matches, all event types get the same share. */
const README_VOLUMES: Array<[RegExp, number]> = [
  [BIRTH_PATTERN, 1_358_989],
  [DEATH_PATTERN, 701_884],
];

export function eventWeights(eventTypes: string[]): Record<string, number> {
  const weights = Object.fromEntries(
    eventTypes.map((id) => [
      id,
      README_VOLUMES.find(([pattern]) => pattern.test(id))?.[1] ?? 0,
    ])
  );

  return Object.values(weights).some((weight) => weight > 0)
    ? weights
    : Object.fromEntries(eventTypes.map((id) => [id, 1]));
}

/** Copy of `resolveEffectiveVersion(configuration, date, "UTC")`. k6 has no `Intl`. */
export function findVersionInEffect(
  configuration: TrimmedEventConfig,
  date: Date
): TrimmedEventConfigVersion | undefined {
  const day = date.toISOString().slice(0, 10);

  return configuration.versions
    .filter(({ effectiveFrom }) => effectiveFrom <= day)
    .reduce<TrimmedEventConfigVersion | undefined>(
      (latest, version) =>
        !latest || version.effectiveFrom >= latest.effectiveFrom
          ? version
          : latest,
      undefined
    );
}

export function createVersionResolver(
  configuration: TrimmedEventConfig
): VersionResolver {
  const versionsById = new Map<string, ConfigurationVersion>();

  return (date) => {
    const version = findVersionInEffect(configuration, date);
    if (!version) {
      throw new Error(
        `Event '${configuration.id}' has no version in effect on ${date.toISOString()}`
      );
    }

    const cached = versionsById.get(version.id);
    if (cached) {
      return cached;
    }

    const resolved = {
      versionId: version.id,
      eventConfig: {
        id: configuration.id,
        dateOfEvent: version.dateOfEvent,
        actions: version.actions,
      },
    };
    versionsById.set(version.id, resolved);

    return resolved;
  };
}

export type AreaRef = { id: UUID; parentId: UUID | null };

export type LocationRef = { id: UUID; locationType: string | null };

export type HierarchyPicker = {
  pickLocation: (locationTypes: string[]) => UUID;
  pickTopLevelArea: () => UUID;
  pickChildArea: (parentId: UUID) => UUID;
  pickLeafArea: () => UUID;
};

export function createHierarchyPicker(
  administrativeAreas: AreaRef[],
  locations: LocationRef[]
): HierarchyPicker {
  const childAreaIds = new Map<UUID | null, UUID[]>();
  for (const { id, parentId } of administrativeAreas) {
    const siblingIds = childAreaIds.get(parentId) ?? [];
    siblingIds.push(id);
    childAreaIds.set(parentId, siblingIds);
  }

  const leafAreaIds = administrativeAreas
    .map(({ id }) => id)
    .filter((id) => !childAreaIds.has(id));

  return {
    pickLocation: (locationTypes) => {
      const matches = locations.filter(
        ({ locationType }) =>
          locationTypes.length === 0 ||
          (locationType !== null && locationTypes.includes(locationType))
      );
      if (matches.length === 0) {
        throw new Error(
          `There is no location of type ${locationTypes.join(" or ")}`
        );
      }

      return fake.pick(matches).id;
    },
    pickTopLevelArea: () => fake.pick(childAreaIds.get(null) ?? []),
    pickChildArea: (parentId) => fake.pick(childAreaIds.get(parentId) ?? []),
    pickLeafArea: () => fake.pick(leafAreaIds),
  };
}

/** A file in `fixtures/`. */
type SampleFile = {
  filename: string;
  type: string;
};

const SAMPLE_DOCUMENTS: SampleFile[] = [
  { filename: "document.png", type: "image/png" },
  { filename: "document.pdf", type: "application/pdf" },
];

const SAMPLE_SIGNATURE: SampleFile = {
  filename: "signature.png",
  type: "image/png",
};

export const SAMPLE_FILES: SampleFile[] = [
  ...SAMPLE_DOCUMENTS,
  SAMPLE_SIGNATURE,
];

const OPTIONAL_FILE_PROBABILITY = 0.5;

function sampleFileValue(eventId: UUID, sample: SampleFile): FileFieldValue {
  const extension = sample.filename.split(".").pop();

  return {
    path: `events/${eventId}/${fake.uuid()}.${extension}` as DocumentPath,
    originalFilename: sample.filename,
    type: sample.type,
  };
}

function acceptedDocuments(acceptedFileTypes?: string[]): SampleFile[] {
  return acceptedFileTypes
    ? SAMPLE_DOCUMENTS.filter(({ type }) => acceptedFileTypes.includes(type))
    : SAMPLE_DOCUMENTS;
}

function getsFile(field: FieldConfig): boolean {
  return Boolean(field.required) || Math.random() < OPTIONAL_FILE_PROBABILITY;
}

export function getFileValues(values: ActionUpdate): FileFieldValue[] {
  return Object.values(values).flatMap((value) => {
    if (isFileFieldValue(value)) {
      return [value];
    }

    return isFileFieldWithOptionValue(value) ? value : [];
  });
}

/** A birth that is one year old or older is a late registration. */
const MAX_DAYS_FROM_EVENT_TO_DECLARATION = 364;
const MIN_AGE_AT_EVENT_YEARS = 18;
const MAX_AGE_AT_EVENT_YEARS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The country config checks each NID with MOSIP, and the test environment has no MOSIP. */
const SKIPPED_OPTIONS = ["NATIONAL_ID"];

/**
 * Deduplication matches records only when their ID types are the same and their ID numbers match, or when an ID is missing.
 * So all records get the same ID type, and a unique ID number. Then no record is a duplicate.
 */
const ID_TYPE = "PASSPORT";

type FieldValueContext = {
  eventId: UUID;
  eventDate: Date;
  eventDateFieldId?: string;
  hierarchy: HierarchyPicker;
  getValue: (reference: FieldReference) => unknown;
};

function generateFieldValue(
  field: FieldConfig,
  {
    eventId,
    eventDate,
    eventDateFieldId,
    hierarchy,
    getValue,
  }: FieldValueContext
): FieldUpdateValue | undefined {
  switch (field.type) {
    case "FILE": {
      const samples = acceptedDocuments(field.configuration?.acceptedFileTypes);
      return getsFile(field) && samples.length > 0
        ? sampleFileValue(eventId, fake.pick(samples))
        : undefined;
    }
    case "FILE_WITH_OPTIONS": {
      const samples = acceptedDocuments(field.configuration?.acceptedFileTypes);
      if (
        !getsFile(field) ||
        samples.length === 0 ||
        field.options.length === 0
      ) {
        return undefined;
      }

      const value: FileFieldWithOptionValue = [
        {
          ...sampleFileValue(eventId, fake.pick(samples)),
          option: fake.pick(field.options).value,
        },
      ];
      return value;
    }
    case "SIGNATURE":
      return getsFile(field)
        ? sampleFileValue(eventId, SAMPLE_SIGNATURE)
        : undefined;
    case "NAME":
      return {
        firstname: fake.firstName(),
        middlename: fake.chance(0.3) ? fake.firstName() : "",
        surname: fake.lastName(),
      };
    case "DATE": {
      if (field.id === eventDateFieldId) {
        return eventDate.toISOString().slice(0, 10);
      }

      // The other dates in a form are dates of birth.
      const latest = new Date(eventDate);
      latest.setFullYear(eventDate.getFullYear() - MIN_AGE_AT_EVENT_YEARS);
      const earliest = new Date(eventDate);
      earliest.setFullYear(eventDate.getFullYear() - MAX_AGE_AT_EVENT_YEARS);

      return fake.dateBetween(earliest, latest).toISOString().slice(0, 10);
    }
    case "AGE":
      return {
        age: fake.randInt(MIN_AGE_AT_EVENT_YEARS, MAX_AGE_AT_EVENT_YEARS),
        asOfDateRef: field.configuration?.asOfDate?.$$field,
      };
    case "TIME":
      return fake.randomTime();
    case "EMAIL":
      return fake.email();
    case "PHONE":
      return `0${fake.pick([7, 9])}${fake.digits(8)}`;
    case "ID":
      return fake.randomId();
    case "SELECT":
    case "RADIO_GROUP": {
      if (
        field.id.endsWith(".idType") &&
        field.options.some(({ value }) => value === ID_TYPE)
      ) {
        return ID_TYPE;
      }

      const options = field.options.filter(
        ({ value }) => !SKIPPED_OPTIONS.includes(value)
      );

      return options.length > 0 ? fake.pick(options).value : undefined;
    }
    case "CHECKBOX":
      return fake.chance(0.2);
    case "COUNTRY":
      return field.defaultValue ?? COUNTRY_CODE;
    case "TEXT":
      return fake.uniqueCode();
    case "TEXTAREA":
      return fake.sentence();
    case "NUMBER":
      return fake.randInt(1, 5);
    case "NUMBER_WITH_UNIT":
      return field.options.length > 0
        ? {
            numericValue: fake.randInt(1, 72),
            unit: fake.pick(field.options).value,
          }
        : undefined;
    case "LOCATION":
      return hierarchy.pickLocation(field.configuration?.locationTypes ?? []);
    case "FACILITY":
      return hierarchy.pickLocation(["HEALTH_FACILITY"]);
    case "OFFICE":
      return hierarchy.pickLocation(["CRVS_OFFICE"]);
    case "ADMINISTRATIVE_AREA": {
      const partOf = field.configuration?.partOf;
      if (!partOf) {
        return hierarchy.pickTopLevelArea();
      }

      const parentId = getValue(partOf);
      return isUUID(parentId) ? hierarchy.pickChildArea(parentId) : undefined;
    }
    case "ADDRESS":
      return {
        country:
          field.defaultValue && "country" in field.defaultValue
            ? field.defaultValue.country
            : COUNTRY_CODE,
        addressType: "DOMESTIC",
        administrativeArea: hierarchy.pickLeafArea(),
        streetLevelDetails: Object.fromEntries(
          (field.configuration?.streetAddressForm ?? []).map(({ id }) => [
            id,
            fake.street(),
          ])
        ),
      };
    default:
      return undefined;
  }
}

/** A field can read the value of an earlier field. */
function fillFields(
  fields: FieldConfig[],
  values: ActionUpdate,
  context: FieldValueContext
): void {
  for (const field of fields) {
    if (field.type === "FIELD_GROUP") {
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

function getReferencedValue(
  values: ActionUpdate,
  reference: FieldReference
): unknown {
  return getMixedPath(values, flattenFieldReference(reference).join("."));
}

/**
 * Whether the record has its DECLARE action when the conditionals are checked.
 * Some fields show only after the action, and some conditionals count days from it.
 */
type RecordState = "before-declare" | "declared";

export type DeclarationTarget = {
  eventId: UUID;
  version: ConfigurationVersion;
  declaredAt: Date;
  hierarchy: HierarchyPicker;
  state: RecordState;
};

function contextFor({ declaredAt, state }: DeclarationTarget): FormContext {
  const createdAt = declaredAt.toISOString();
  const types = state === "declared" ? ["CREATE", "DECLARE"] : ["CREATE"];

  return {
    actions: types.map((type) => ({ type, status: "Accepted", createdAt })),
    status: state === "declared" ? "DECLARED" : "CREATED",
  };
}

/** The events service rejects values of hidden fields, so the declaration has none. */
export function generateDeclaration(target: DeclarationTarget): ActionUpdate {
  const { eventConfig } = target.version;
  const values: ActionUpdate = {};

  fillFields(getDeclarationFields(eventConfig), values, {
    eventId: target.eventId,
    eventDate: new Date(
      target.declaredAt.getTime() -
        Math.random() * MAX_DAYS_FROM_EVENT_TO_DECLARATION * DAY_MS
    ),
    eventDateFieldId:
      eventConfig.dateOfEvent && isFieldReference(eventConfig.dateOfEvent)
        ? eventConfig.dateOfEvent.$$field
        : undefined,
    hierarchy: target.hierarchy,
    getValue: (reference) => getReferencedValue(values, reference),
  });

  return (
    omitHiddenPaginatedFields(
      getDeclaration(eventConfig),
      { declaration: values },
      contextFor(target)
    ).declaration ?? {}
  );
}

export function generateAnnotation(
  target: DeclarationTarget,
  actionType: DeclarationActionType,
  declaration: ActionUpdate
): ActionUpdate {
  const fields = getActionReviewFields(target.version.eventConfig, actionType);
  const annotation: ActionUpdate = {};

  fillFields(fields, annotation, {
    eventId: target.eventId,
    eventDate: target.declaredAt,
    hierarchy: target.hierarchy,
    getValue: (reference) =>
      getReferencedValue({ ...declaration, ...annotation }, reference),
  });

  return (
    omitHiddenFields(fields, { declaration, annotation }, contextFor(target))
      .annotation ?? {}
  );
}
