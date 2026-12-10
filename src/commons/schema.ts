/**
 * Checks data against the JSON schema of a conditional.
 *
 * The toolkit uses ajv for this. This checker knows only the keywords that the conditional builders of the toolkit write.
 * See `packages/commons/src/conditionals/conditionals.ts` and `validate.ts` in opencrvs-core.
 * A keyword that the checker does not know throws an error. So a new keyword does not pass without notice.
 */

export type JSONSchema = { [keyword: string]: unknown };

/** The data that the checker reads `$data` references from, and the path of the current value in it. */
type Location = {
  root: Record<string, unknown>;
  path: string[];
};

type DataReference = { $data: string };

type ActionDateReference = {
  $action: {
    match: Array<{ type: string; customActionType?: string }>;
    occurrence: "first" | "last";
  };
};

/** The parts of an action that conditionals read. */
type ConditionalAction = {
  id?: string;
  type: string;
  status: string;
  createdAt: string;
  customActionType?: string;
  originalActionId?: string;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Keywords that do not check anything. */
const ANNOTATIONS = new Set([
  "$id",
  "$schema",
  "$comment",
  "title",
  "description",
  "errorMessage",
]);

export function isEqual(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true;
  }

  if (typeof a !== "object" || typeof b !== "object" || !a || !b) {
    return false;
  }

  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }

  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);

  return (
    aKeys.length === bKeys.length &&
    aKeys.every((key) =>
      isEqual(
        (a as Record<string, unknown>)[key],
        (b as Record<string, unknown>)[key],
      ),
    )
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDataReference(value: unknown): value is DataReference {
  return isObject(value) && typeof value.$data === "string";
}

function isActionDateReference(value: unknown): value is ActionDateReference {
  return isObject(value) && isObject(value.$action);
}

function hasType(data: unknown, type: string): boolean {
  switch (type) {
    case "string":
    case "boolean":
      return typeof data === type;
    case "number":
      return typeof data === "number" && Number.isFinite(data);
    case "integer":
      return Number.isInteger(data);
    case "object":
      return isObject(data);
    case "array":
      return Array.isArray(data);
    case "null":
      return data === null;
    default:
      throw new Error(`The conditional has an unknown type '${type}'`);
  }
}

/** Reads a JSON pointer, e.g. `$form/child.dob`, as segments. */
function readPointer(root: unknown, segments: string[]): unknown {
  return segments
    .filter((segment) => segment !== "")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
    .reduce<unknown>(
      (current, segment) => (isObject(current) ? current[segment] : undefined),
      root,
    );
}

/**
 * Resolves an absolute pointer (`/$now`) or a relative pointer (`1/mother.dob`).
 * A relative pointer goes up its number of levels from the current value.
 */
function resolveDataReference(reference: string, { root, path }: Location) {
  if (reference.startsWith("/")) {
    return readPointer(root, reference.split("/"));
  }

  const [levels, ...segments] = reference.split("/");

  return readPointer(root, [
    ...path.slice(0, path.length - Number(levels)),
    ...segments,
  ]);
}

/** A date in the format `YYYY-MM-DD` that exists in the calendar. */
function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }

  const [, year, month, day] = match.map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/**
 * Returns the accepted date of the first or the last matching action, as `YYYY-MM-DD`.
 * NOTE: A copy of `resolveActionDate` in `validate.ts`, in UTC.
 */
function resolveActionDate(
  event: { actions?: ConditionalAction[] } | undefined,
  { match, occurrence }: ActionDateReference["$action"],
): string | undefined {
  const actions = event?.actions ?? [];
  const dates = actions
    .filter(({ status }) => status === "Accepted")
    .filter((action) =>
      match.some(
        ({ type, customActionType }) =>
          action.type === type &&
          (!customActionType || action.customActionType === customActionType),
      ),
    )
    .map(
      (action) =>
        (action.originalActionId &&
          actions.find(({ id }) => id === action.originalActionId)
            ?.createdAt) ||
        action.createdAt,
    )
    .sort();

  const date = occurrence === "first" ? dates[0] : dates[dates.length - 1];

  return date?.slice(0, 10);
}

/** NOTE: A copy of the `daysFromDate` keyword in `validate.ts`. */
function isDaysFromDate(
  {
    days,
    clause,
    referenceDate,
  }: {
    days: number;
    clause: "before" | "after";
    referenceDate?: string | DataReference | ActionDateReference;
  },
  data: string,
  location: Location,
): boolean {
  const date = new Date(data);
  if (isNaN(date.getTime())) {
    return false;
  }

  const reference = isActionDateReference(referenceDate)
    ? resolveActionDate(
        location.root.$event as { actions?: ConditionalAction[] },
        referenceDate.$action,
      )
    : isDataReference(referenceDate)
      ? resolveDataReference(referenceDate.$data, location)
      : referenceDate;

  const baseDate = new Date(
    typeof reference === "string" && reference
      ? reference
      : String(location.root.$now),
  );
  if (isNaN(baseDate.getTime())) {
    return false;
  }

  const offsetDate = baseDate.getTime() + days * DAY_MS;

  return clause === "after"
    ? date.getTime() > offsetDate
    : date.getTime() < offsetDate;
}

const compiledFunctions = new Map<string, Function>();

/** NOTE: A copy of the `customClientValidator` keyword in `validate.ts`. */
function runClientFunction(
  code: string,
  data: unknown,
  root: Record<string, unknown>,
): unknown {
  let fn = compiledFunctions.get(code);
  if (!fn) {
    fn = new Function(`return (${code})`)() as Function;
    compiledFunctions.set(code, fn);
  }

  return fn(data, root);
}

/**
 * Checks one keyword. A keyword that is for another type of data passes, as in JSON schema.
 * A `$data` reference that resolves to `undefined` passes, as in ajv.
 */
function checkKeyword(
  keyword: string,
  value: unknown,
  schema: JSONSchema,
  data: unknown,
  location: Location,
): boolean {
  if (ANNOTATIONS.has(keyword) || keyword === "then" || keyword === "else") {
    return true;
  }

  const expected = isDataReference(value)
    ? resolveDataReference(value.$data, location)
    : value;
  if (isDataReference(value) && expected === undefined) {
    return true;
  }

  switch (keyword) {
    case "type":
      return (Array.isArray(expected) ? expected : [expected]).some((type) =>
        hasType(data, type as string),
      );
    case "const":
      return isEqual(data, expected);
    case "enum":
      return (expected as unknown[]).some((option) => isEqual(data, option));
    case "required":
      return (
        !isObject(data) ||
        (expected as string[]).every((key) => data[key] !== undefined)
      );
    case "properties":
      return (
        !isObject(data) ||
        Object.entries(expected as Record<string, JSONSchema>).every(
          ([key, propertySchema]) =>
            data[key] === undefined ||
            checkSchema(propertySchema, data[key], {
              ...location,
              path: [...location.path, key],
            }),
        )
      );
    case "items":
      return (
        !Array.isArray(data) ||
        data.every((item, index) =>
          checkSchema(expected as JSONSchema, item, {
            ...location,
            path: [...location.path, String(index)],
          }),
        )
      );
    case "contains":
      return (
        !Array.isArray(data) ||
        data.some((item, index) =>
          checkSchema(expected as JSONSchema, item, {
            ...location,
            path: [...location.path, String(index)],
          }),
        )
      );
    case "not":
      return !checkSchema(expected as JSONSchema, data, location);
    case "allOf":
      return (expected as JSONSchema[]).every((part) =>
        checkSchema(part, data, location),
      );
    case "anyOf":
      return (expected as JSONSchema[]).some((part) =>
        checkSchema(part, data, location),
      );
    case "oneOf":
      return (
        (expected as JSONSchema[]).filter((part) =>
          checkSchema(part, data, location),
        ).length === 1
      );
    case "if": {
      const branch = checkSchema(expected as JSONSchema, data, location)
        ? schema.then
        : schema.else;
      return (
        branch === undefined || checkSchema(branch as JSONSchema, data, location)
      );
    }
    case "pattern":
      return (
        typeof data !== "string" || new RegExp(expected as string, "u").test(data)
      );
    case "minLength":
      return typeof data !== "string" || data.length >= (expected as number);
    case "maxLength":
      return typeof data !== "string" || data.length <= (expected as number);
    case "minimum":
      return typeof data !== "number" || data >= (expected as number);
    case "maximum":
      return typeof data !== "number" || data <= (expected as number);
    case "exclusiveMinimum":
      return typeof data !== "number" || data > (expected as number);
    case "exclusiveMaximum":
      return typeof data !== "number" || data < (expected as number);
    case "format":
      if (expected !== "date") {
        throw new Error(`The conditional has an unknown format '${expected}'`);
      }
      return typeof data !== "string" || isDate(data);
    // The conditionals compare only dates. A `YYYY-MM-DD` string sorts as its date.
    case "formatMinimum":
      return (
        typeof data !== "string" ||
        (isDate(String(expected)) && data >= String(expected))
      );
    case "formatMaximum":
      return (
        typeof data !== "string" ||
        (isDate(String(expected)) && data <= String(expected))
      );
    case "daysFromDate":
      return (
        typeof data !== "string" ||
        isDaysFromDate(
          value as Parameters<typeof isDaysFromDate>[0],
          data,
          location,
        )
      );
    case "isLeafLevelLocation":
      return (
        typeof data !== "string" ||
        (
          (location.root.$leafAdminStructureLocationIds ?? []) as Array<{
            id: string;
          }>
        ).some(({ id }) => id === data)
      );
    case "customClientValidator":
      return Boolean(
        runClientFunction(
          (expected as { code: string }).code,
          data,
          location.root,
        ),
      );
    default:
      throw new Error(`The conditional has an unknown keyword '${keyword}'`);
  }
}

function checkSchema(
  schema: JSONSchema | boolean,
  data: unknown,
  location: Location,
): boolean {
  if (typeof schema === "boolean") {
    return schema;
  }

  return Object.entries(schema).every(([keyword, value]) =>
    checkKeyword(keyword, value, schema, data, location),
  );
}

/** Returns `true` when the data matches the schema. */
export function matchesSchema(
  schema: JSONSchema,
  data: Record<string, unknown>,
): boolean {
  return checkSchema(schema, data, { root: data, path: [] });
}
