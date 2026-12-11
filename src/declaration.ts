/**
 * Builds declarations that follow the form of an event configuration.
 *
 * The data generator and the k6 tests both use this module. The generator reads
 * the configurations and the places from the database. k6 reads them from the API.
 * So this module takes them as arguments and does no I/O.
 *
 * NOTE: The module runs in Node and in k6. Do not import anything that needs Node.
 * Import only types from the toolkit. Each k6 VU loads the bundle, and the toolkit is large. See `src/commons/`.
 */

import * as fake from "./commons/fake";
import type {
  ActionUpdate,
  DeclarationActionType,
  DocumentPath,
  EventConfig,
  FieldConfig,
  FieldReference,
  FieldUpdateValue,
  FileFieldValue,
  FileFieldWithOptionValue,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";
import {
  type FormContext,
  omitHiddenFields,
  omitHiddenPaginatedFields,
} from "./commons/conditionals";
import {
  flattenFieldReference,
  getActionReviewFields,
  getDeclaration,
  getDeclarationFields,
  getMixedPath,
  isFieldReference,
  isFileFieldValue,
  isFileFieldWithOptionValue,
  toEventConfig,
} from "./commons/form";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUUID(value: unknown): value is UUID {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** One version of an event configuration. */
export type ConfigurationVersion = {
  versionId: string;
  eventConfig: EventConfig;
};

/** Returns the version that is in effect on a date. */
export type VersionResolver = (date: Date) => ConfigurationVersion;

/**
 * Returns the latest version that takes effect on or before the UTC date of `date`.
 * NOTE: This is the rule of `resolveEffectiveVersion(configuration, date, "UTC")`.
 * The toolkit gets the date in a time zone with `Intl`, and k6 has no `Intl`.
 */
export function findVersionInEffect(
  configuration: VersionedEventConfig,
  date: Date,
): VersionedEventConfig["versions"][number] | undefined {
  const day = date.toISOString().slice(0, 10);

  return configuration.versions
    .filter(({ effectiveFrom }) => effectiveFrom <= day)
    .reduce<
      VersionedEventConfig["versions"][number] | undefined
    >((latest, version) => (!latest || version.effectiveFrom >= latest.effectiveFrom ? version : latest), undefined);
}

/**
 * Returns a resolver that uses the same rule as the events service when it creates a record.
 * A record with a date before a new version keeps the older form.
 */
export function createVersionResolver(
  configuration: VersionedEventConfig,
): VersionResolver {
  // The conversion of a version is slow, and a run asks for the same few versions.
  const versionsById = new Map<string, ConfigurationVersion>();

  return (date) => {
    const version = findVersionInEffect(configuration, date);
    if (!version) {
      throw new Error(
        `Event '${configuration.id}' has no version in effect on ${date.toISOString()}`,
      );
    }

    const cached = versionsById.get(version.id);
    if (cached) {
      return cached;
    }

    const resolved = {
      versionId: version.id,
      eventConfig: toEventConfig(configuration, version),
    };
    versionsById.set(version.id, resolved);

    return resolved;
  };
}

/** The parts of an administrative area that a declaration needs. */
export type AreaRef = { id: UUID; parentId: UUID | null };

/** The parts of a location that a declaration needs. */
export type LocationRef = { id: UUID; locationType: string | null };

/** Picks the places that a declaration refers to. */
export type HierarchyPicker = {
  /** Picks from all locations when `locationTypes` is empty. */
  pickLocation: (locationTypes: string[]) => UUID;
  pickTopLevelArea: () => UUID;
  pickChildArea: (parentId: UUID) => UUID;
  /** An address refers to an area at the lowest level of the hierarchy. */
  pickLeafArea: () => UUID;
};

/**
 * @param administrativeAreas whole branches of the hierarchy. Each area must come with its parent.
 */
export function createHierarchyPicker(
  administrativeAreas: AreaRef[],
  locations: LocationRef[],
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
          (locationType !== null && locationTypes.includes(locationType)),
      );
      if (matches.length === 0) {
        throw new Error(
          `There is no location of type ${locationTypes.join(" or ")}`,
        );
      }

      return fake.pick(matches).id;
    },
    pickTopLevelArea: () => fake.pick(childAreaIds.get(null) ?? []),
    pickChildArea: (parentId) => fake.pick(childAreaIds.get(parentId) ?? []),
    pickLeafArea: () => fake.pick(leafAreaIds),
  };
}

/**
 * A file in `fixtures/`. A generated file value has the filename as its `originalFilename`.
 * The caller stores the bytes of the file at the path of the value.
 */
export type SampleFile = {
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

/** An optional file field gets a file in this share of the records. */
const OPTIONAL_FILE_PROBABILITY = 0.5;

/** Returns a value that refers to a new file of the record. The file has the content of the sample. */
function sampleFileValue(eventId: UUID, sample: SampleFile): FileFieldValue {
  const extension = sample.filename.split(".").pop();

  return {
    // The same path as the documents service gives to an upload with the transaction id as the file id.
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

/** Returns the file values in the values of an action. */
export function getFileValues(values: ActionUpdate): FileFieldValue[] {
  return Object.values(values).flatMap((value) => {
    if (isFileFieldValue(value)) {
      return [value];
    }

    return isFileFieldWithOptionValue(value) ? value : [];
  });
}

/**
 * The event happens less than one year before the declaration.
 * A birth that is one year old or older is a late registration, and its form shows other fields.
 */
const MAX_DAYS_FROM_EVENT_TO_DECLARATION = 364;
const MIN_AGE_AT_EVENT_YEARS = 18;
const MAX_AGE_AT_EVENT_YEARS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The options that a record does not get.
 * The country config checks each NID with MOSIP, and the test environment has no MOSIP.
 */
const SKIPPED_OPTIONS = ["NATIONAL_ID"];

type FieldValueContext = {
  /** The record that the files belong to. */
  eventId: UUID;
  /** The date that the field `eventDateFieldId` gets. */
  eventDate: Date;
  /** The field that holds the date of the event, e.g. child.dob. */
  eventDateFieldId?: string;
  hierarchy: HierarchyPicker;
  /** Returns the value of a field that comes earlier in the form. */
  getValue: (reference: FieldReference) => unknown;
};

/**
 * Returns a random value for the field, or `undefined` when the field gets no value.
 * Fields that only show content and fields that an integration fills in get no value.
 */
function generateFieldValue(
  field: FieldConfig,
  {
    eventId,
    eventDate,
    eventDateFieldId,
    hierarchy,
    getValue,
  }: FieldValueContext,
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
        middlename: fake.chance(0.3) ? fake.middleName() : "",
        surname: fake.lastName(),
      };
    case "DATE": {
      if (field.id === eventDateFieldId) {
        return eventDate.toISOString().slice(0, 10);
      }

      // The other dates in a form are dates of birth. A parent, an informant
      // or a deceased person is born before the event.
      const latest = new Date(eventDate);
      latest.setFullYear(eventDate.getFullYear() - MIN_AGE_AT_EVENT_YEARS);
      const earliest = new Date(eventDate);
      earliest.setFullYear(eventDate.getFullYear() - MAX_AGE_AT_EVENT_YEARS);

      return fake.dateBetween(earliest, latest).toISOString().slice(0, 10);
    }
    case "AGE":
      return {
        age: fake.int(18, 70),
        asOfDateRef: field.configuration?.asOfDate?.$$field,
      };
    case "TIME":
      return fake.time();
    case "EMAIL":
      return fake.email();
    case "PHONE":
      // A phone number has 10 digits and starts with 07 or 09.
      return `0${fake.pick([7, 9])}${fake.digits(8)}`;
    case "ID":
      // An ID does not start with 0.
      return `${fake.int(1, 9)}${fake.digits(9)}`;
    case "SELECT":
    case "RADIO_GROUP": {
      const options = field.options.filter(
        ({ value }) => !SKIPPED_OPTIONS.includes(value),
      );

      return options.length > 0 ? fake.pick(options).value : undefined;
    }
    case "CHECKBOX":
      return fake.chance(0.2);
    case "COUNTRY":
      return field.defaultValue ?? fake.countryCode();
    case "TEXT":
      return fake.noun();
    case "TEXTAREA":
      return fake.sentence();
    case "NUMBER":
      return fake.int(1, 5);
    case "NUMBER_WITH_UNIT":
      return field.options.length > 0
        ? {
            numericValue: fake.int(1, 72),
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
      // A domestic address keeps the record in the administrative hierarchy.
      // The default value of an address field gives the home country.
      return {
        country:
          field.defaultValue && "country" in field.defaultValue
            ? field.defaultValue.country
            : fake.countryCode(),
        addressType: "DOMESTIC",
        administrativeArea: hierarchy.pickLeafArea(),
        streetLevelDetails: Object.fromEntries(
          (field.configuration?.streetAddressForm ?? []).map(({ id }) => [
            id,
            fake.street(),
          ]),
        ),
      };
    default:
      return undefined;
  }
}

/**
 * Fills the fields in the order of the form. A field can read the value of an earlier field.
 */
function fillFields(
  fields: FieldConfig[],
  values: ActionUpdate,
  context: FieldValueContext,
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
  reference: FieldReference,
): unknown {
  return getMixedPath(values, flattenFieldReference(reference).join("."));
}

/**
 * Whether the record has its DECLARE action when the events service validates the values.
 *
 * `before-declare`: k6 sends the declaration in the DECLARE request. The record does not have the action yet.
 * Some fields show only after the action, e.g. a registration note. The declaration must not have them.
 *
 * `declared`: the data generator writes records that have the action on the declaration date.
 * Conditionals such as late registration count days from the action. Without the action, they count from today.
 */
export type RecordState = "before-declare" | "declared";

/** The record that the generated values are for. */
export type DeclarationTarget = {
  eventId: UUID;
  version: ConfigurationVersion;
  declaredAt: Date;
  hierarchy: HierarchyPicker;
  state: RecordState;
};

/** Returns the record that the conditionals read, with its actions on the declaration date. */
function contextFor({ declaredAt, state }: DeclarationTarget): FormContext {
  const createdAt = declaredAt.toISOString();
  const types = state === "declared" ? ["CREATE", "DECLARE"] : ["CREATE"];

  return {
    actions: types.map((type) => ({ type, status: "Accepted", createdAt })),
    status: state === "declared" ? "DECLARED" : "CREATED",
  };
}

/**
 * Returns a declaration for the form of the version.
 * The events service rejects values of hidden fields, so the declaration has none.
 */
export function generateDeclaration(target: DeclarationTarget): ActionUpdate {
  const { eventConfig } = target.version;
  const values: ActionUpdate = {};

  fillFields(getDeclarationFields(eventConfig), values, {
    eventId: target.eventId,
    eventDate: new Date(
      target.declaredAt.getTime() -
        Math.random() * MAX_DAYS_FROM_EVENT_TO_DECLARATION * DAY_MS,
    ),
    // A configuration can also date the event by an action, e.g. DECLARE.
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
      contextFor(target),
    ).declaration ?? {}
  );
}

/** Returns the values of the review page of an action, e.g. REGISTER. */
export function generateAnnotation(
  target: DeclarationTarget,
  actionType: DeclarationActionType,
  declaration: ActionUpdate,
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
