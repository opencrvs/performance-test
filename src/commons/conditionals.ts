/**
 * Checks whether a page or a field shows, and removes the values of hidden fields.
 *
 * NOTE: Each function is a copy of the toolkit function with the same name, without ajv, zod and lodash.
 * See `packages/commons/src/conditionals/` and `packages/commons/src/events/utils.ts` in opencrvs-core.
 *
 * The copies are smaller than the source:
 * - They use UTC for all dates. k6 has no `Intl`.
 * - The context has only what a generated record has: its actions, its status and no flags.
 */

import type {
  ActionUpdate,
  FieldConfig,
  FormConfig,
  PageConfig,
} from "@opencrvs/toolkit/events";
import { isEqual, type JSONSchema, matchesSchema } from "./schema";

export type FormValues = {
  declaration: ActionUpdate;
  annotation?: ActionUpdate;
};

/** The parts of a record that conditionals read. */
export type FormContext = {
  actions: Array<{ type: string; status: "Accepted"; createdAt: string }>;
  status: string;
};

type AgeValue = { age: number; asOfDateRef?: string };

function isAgeValue(value: unknown): value is AgeValue {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as AgeValue).age === "number"
  );
}

/** Copy of `ageToDate` in `utils.ts`: the date `age` years before `asOfDate`. */
function ageToDate(age: number, asOfDate: string): string {
  const date = new Date(`${asOfDate}T00:00:00Z`);
  date.setUTCFullYear(date.getUTCFullYear() - age);

  return date.toISOString().slice(0, 10);
}

/**
 * Copy of `buildFormConditionalParameters` in `validate-v2.ts`, and of the conversion of ages in `validate`.
 * A conditional reads an age as a date of birth.
 */
function buildParameters(form: FormValues, context: FormContext) {
  const now = new Date().toISOString().slice(0, 10);
  const values: ActionUpdate = { ...form.declaration, ...form.annotation };

  return {
    $form: Object.fromEntries(
      Object.entries(values).map(([key, value]) => {
        if (!isAgeValue(value)) {
          return [key, value];
        }

        const asOf = value.asOfDateRef ? values[value.asOfDateRef] : undefined;
        const asOfDate =
          typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOf)
            ? asOf
            : now;

        return [key, { age: value.age, dob: ageToDate(value.age, asOfDate) }];
      }),
    ),
    $flags: [],
    $status: context.status,
    $now: now,
    $online: true,
    $event: { actions: context.actions },
    $user: { sub: "", scope: [], userType: "user" },
    $leafAdminStructureLocationIds: [],
  };
}

/** Copy of `isConditionMet` in `validate.ts`. */
function isConditionMet(
  conditional: JSONSchema,
  form: FormValues,
  context: FormContext,
): boolean {
  return matchesSchema(conditional, buildParameters(form, context));
}

/** Copy of `isFieldVisible` in `validate.ts`. */
function isFieldVisible(
  field: FieldConfig,
  form: FormValues,
  context: FormContext,
): boolean {
  const showRules = (field.conditionals ?? []).filter(
    ({ type }) => type === "SHOW",
  );

  return showRules.every(({ conditional }) =>
    isConditionMet(conditional as JSONSchema, form, context),
  );
}

/** Copy of `isPageVisible` in `utils.ts`. */
function isPageVisible(
  page: PageConfig,
  form: FormValues,
  context: FormContext,
): boolean {
  return (
    !page.conditional ||
    isConditionMet(page.conditional as JSONSchema, form, context)
  );
}

function omitValues(
  form: FormValues,
  isOmitted: (value: unknown, fieldId: string) => boolean,
): FormValues {
  const omit = (values: ActionUpdate = {}) =>
    Object.fromEntries(
      Object.entries(values).filter(([id, value]) => !isOmitted(value, id)),
    );

  return form.annotation === undefined
    ? { declaration: omit(form.declaration) }
    : { declaration: omit(form.declaration), annotation: omit(form.annotation) };
}

/**
 * Copy of `omitHiddenFields` in `utils.ts`.
 * A removed value can hide other fields. So the function removes hidden values until the result does not change.
 */
export function omitHiddenFields(
  fields: FieldConfig[],
  form: FormValues,
  context: FormContext,
): FormValues {
  const removeHiddenValues = (visibleForm: FormValues): FormValues => {
    const result = omitValues(form, (_value, fieldId) => {
      const fieldsWithId = fields.filter(({ id }) => id === fieldId);

      // Fields can have the same id. The value is hidden only when all of these fields are hidden.
      return (
        fieldsWithId.length > 0 &&
        fieldsWithId.every(
          (field) => !isFieldVisible(field, visibleForm, context),
        )
      );
    });

    return isEqual(result, visibleForm) ? result : removeHiddenValues(result);
  };

  return removeHiddenValues(form);
}

/** Copy of `omitHiddenPaginatedFields` in `utils.ts`. */
export function omitHiddenPaginatedFields(
  formConfig: FormConfig,
  form: FormValues,
  context: FormContext,
): FormValues {
  const visiblePages = formConfig.pages.filter((page) =>
    isPageVisible(page, form, context),
  );
  const hiddenPages = formConfig.pages.filter(
    (page) => !visiblePages.includes(page),
  );

  const fieldsOnVisiblePages = visiblePages.flatMap(({ fields }) => fields);
  const fieldsOnHiddenPages = hiddenPages.flatMap(({ fields }) => fields);

  // A field id can be on more than one page. The value goes only when no visible page has the field.
  const formWithoutHiddenPages = omitValues(
    form,
    (_value, fieldId) =>
      fieldsOnHiddenPages.some(({ id }) => id === fieldId) &&
      !fieldsOnVisiblePages.some(({ id }) => id === fieldId),
  );

  // A value on a hidden page must not make a field visible.
  return omitHiddenFields(fieldsOnVisiblePages, formWithoutHiddenPages, context);
}
