/**
 * Trims an event configuration to the parts that the records use.
 *
 * NOTE: This module must not import `src/configurations.ts`. `tests/configurations.ts` uses it before CONFIGURATIONS_FILE exists.
 */

import type { VersionedEventConfig } from "@opencrvs/toolkit/events";
import { findVersionInEffect } from "./declaration";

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
export function trimConfiguration(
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
