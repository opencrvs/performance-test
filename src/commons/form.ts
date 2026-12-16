/** Copies of functions in `packages/commons/src/events/` of opencrvs-core, without zod and lodash. */

import type {
  DeclarationActionType,
  EventConfig,
  FieldConfig,
  FieldReference,
  FileFieldValue,
  FileFieldWithOptionValue,
  VersionedEventConfig,
} from "@opencrvs/toolkit/events";

type EventConfigVersion = VersionedEventConfig["versions"][number];

/** The parts of an event configuration that the records use. */
export type TrimmedEventConfig = Pick<VersionedEventConfig, "id"> & {
  versions: TrimmedEventConfigVersion[];
};

export type TrimmedEventConfigVersion = Pick<
  EventConfigVersion,
  "id" | "effectiveFrom" | "dateOfEvent" | "actions"
>;

/** One version of an event, with the ID of the event. */
export type EventForm = Pick<EventConfig, "id" | "dateOfEvent" | "actions">;

/** Copy of `getDeclaration` in `utils.ts`. */
export function getDeclaration(configuration: EventForm) {
  const declareAction = configuration.actions.find(
    (action) => action.type === "DECLARE"
  );
  if (!declareAction || !("declaration" in declareAction)) {
    throw new Error(
      `Event '${configuration.id}' has no DECLARE action to read the declaration from`
    );
  }

  return declareAction.declaration;
}

/** Copy of `getDeclarationFields` in `utils.ts`. */
export function getDeclarationFields(
  configuration: EventForm
): FieldConfig[] {
  return getDeclaration(configuration).pages.flatMap(({ fields }) => fields);
}

/** Copy of `getActionReviewFields` in `utils.ts`. */
export function getActionReviewFields(
  configuration: EventForm,
  actionType: DeclarationActionType
): FieldConfig[] {
  const action = configuration.actions.find(({ type }) => type === actionType);

  return action && "review" in action ? action.review.fields : [];
}

/** Copy of `isFieldReference` in `conditionals.ts`. */
export function isFieldReference(value: unknown): value is FieldReference {
  return typeof value === "object" && value !== null && "$$field" in value;
}

/** Copy of `flattenFieldReference` in `utils.ts`. */
export function flattenFieldReference(reference: FieldReference): string[] {
  return [reference.$$field, ...reference.$$subfield];
}

/** Copy of `getMixedPath` in `utils.ts`. */
export function getMixedPath(value: unknown, path: string): unknown {
  const resolve = (current: unknown, segments: string[]): unknown => {
    if (current === null || current === undefined || segments.length === 0) {
      return current;
    }

    for (let i = segments.length; i > 0; i--) {
      const key = segments.slice(0, i).join(".");
      if (typeof current === "object" && key in current) {
        return resolve(
          (current as Record<string, unknown>)[key],
          segments.slice(i)
        );
      }
    }

    return undefined;
  };

  return resolve(value, path.split(".")) ?? undefined;
}

function isFile(value: unknown): value is FileFieldValue {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const { path, originalFilename, type } = value as Record<string, unknown>;

  return (
    typeof path === "string" &&
    typeof originalFilename === "string" &&
    typeof type === "string"
  );
}

/** Copy of `isFileFieldValue` in `CompositeFieldValue.ts`. */
export function isFileFieldValue(value: unknown): value is FileFieldValue {
  return isFile(value);
}

/** Copy of `isFileFieldWithOptionValue` in `CompositeFieldValue.ts`. */
export function isFileFieldWithOptionValue(
  value: unknown
): value is FileFieldWithOptionValue {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        isFile(item) &&
        typeof (item as { option?: unknown }).option === "string"
    )
  );
}
