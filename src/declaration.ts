/**
 * Builds declarations that follow the form of an event configuration.
 *
 * The data generator and the k6 tests both use this module. The generator reads
 * the configurations and the places from the database. k6 reads them from the API.
 * So this module takes them as arguments and does no I/O.
 *
 * NOTE: The module runs in Node and in k6. Do not import anything that needs Node.
 */

import { faker } from "@faker-js/faker/locale/en";
import {
  ActionFormConditionalContext,
  ActionType,
  ActionUpdate,
  AddressType,
  DeclarationActionType,
  DocumentPath,
  EventConfig,
  FieldConfig,
  FieldReference,
  FieldType,
  FieldUpdateValue,
  FileFieldValue,
  FileFieldWithOptionValue,
  flattenFieldReference,
  generateEmptyTestConditionalContext,
  generateEventDocument,
  getActionReviewFields,
  getDeclaration,
  getDeclarationFields,
  getMixedPath,
  isFieldReference,
  isFileFieldValue,
  isFileFieldWithOptionValue,
  LocationTypeV1,
  omitHiddenFields,
  omitHiddenPaginatedFields,
  toEventConfig,
  UUID,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";

function pick<T>(items: T[]): T {
  return items[Math.floor(Math.random() * items.length)];
}

/** One version of an event configuration, with a conditional context for its forms. */
export type ConfigurationVersion = {
  versionId: string;
  eventConfig: EventConfig;
  /** The record in it has a CREATE and a DECLARE action. See `contextFor`. */
  conditionalContext: ActionFormConditionalContext;
};

/** Returns the version that is in effect on a date. */
export type VersionResolver = (date: Date) => ConfigurationVersion;

/**
 * Returns the latest version that takes effect on or before the UTC date of `date`.
 * NOTE: This is the rule of `resolveEffectiveVersion(configuration, date, "UTC")`.
 * The toolkit gets the date in a time zone with `Intl`, and k6 has no `Intl`.
 */
function findVersionInEffect(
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

    const eventConfig = toEventConfig(configuration, version);
    const resolved = {
      versionId: version.id,
      eventConfig,
      conditionalContext: {
        ...generateEmptyTestConditionalContext(eventConfig),
        eventDocument: generateEventDocument({
          configuration: eventConfig,
          actions: [ActionType.CREATE, ActionType.DECLARE].map((type) => ({
            type,
          })),
        }),
      },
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
    childAreaIds.set(parentId, [...(childAreaIds.get(parentId) ?? []), id]);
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

      return pick(matches).id;
    },
    pickTopLevelArea: () => pick(childAreaIds.get(null) ?? []),
    pickChildArea: (parentId) => pick(childAreaIds.get(parentId) ?? []),
    pickLeafArea: () => pick(leafAreaIds),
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
    path: DocumentPath.parse(
      `events/${eventId}/${faker.string.uuid()}.${extension}`,
    ),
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
    case FieldType.FILE: {
      const samples = acceptedDocuments(field.configuration?.acceptedFileTypes);
      return getsFile(field) && samples.length > 0
        ? sampleFileValue(eventId, pick(samples))
        : undefined;
    }
    case FieldType.FILE_WITH_OPTIONS: {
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
          ...sampleFileValue(eventId, pick(samples)),
          option: pick(field.options).value,
        },
      ];
      return value;
    }
    case FieldType.SIGNATURE:
      return getsFile(field)
        ? sampleFileValue(eventId, SAMPLE_SIGNATURE)
        : undefined;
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
      // A domestic address keeps the record in the administrative hierarchy.
      // The default value of an address field gives the home country.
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
 * Fills the fields in the order of the form. A field can read the value of an earlier field.
 */
function fillFields(
  fields: FieldConfig[],
  values: ActionUpdate,
  context: FieldValueContext,
): void {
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

/** Returns the conditional context of the record, with its actions on the declaration date. */
function contextFor({
  version,
  declaredAt,
  state,
}: DeclarationTarget): ActionFormConditionalContext {
  const { conditionalContext } = version;
  const createdAt = declaredAt.toISOString();

  return {
    ...conditionalContext,
    eventDocument: {
      ...conditionalContext.eventDocument,
      actions: conditionalContext.eventDocument.actions
        .filter(
          ({ type }) => state === "declared" || type !== ActionType.DECLARE,
        )
        .map((action) => ({ ...action, createdAt })),
    },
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
