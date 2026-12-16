/** NOTE: Do not import `src/configurations.ts`. `tests/configurations.ts` uses this module before CONFIGURATIONS_FILE exists. */

import type {
  TrimmedEventConfig,
  TrimmedEventConfigVersion,
} from "./commons/form";
import { findVersionInEffect } from "./declaration";

const FILLED_ACTIONS: string[] = ["DECLARE", "REGISTER"];

function isText(value: unknown): boolean {
  return (
    typeof value === "object" && value !== null && "defaultMessage" in value
  );
}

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
      ])
  );
}

function currentVersion(
  configuration: TrimmedEventConfig
): TrimmedEventConfigVersion[] {
  const current = findVersionInEffect(configuration, new Date());

  return current ? [current] : [];
}

/** Keeps only the parts of a configuration that the records use, so that each VU uses less memory. */
export function trimConfiguration(
  configuration: TrimmedEventConfig
): TrimmedEventConfig {
  return withoutUnusedParts({
    id: configuration.id,
    versions: currentVersion(configuration).map(
      ({ id, effectiveFrom, dateOfEvent, actions }) => ({
        id,
        effectiveFrom,
        dateOfEvent,
        actions: actions.filter(({ type }) => FILLED_ACTIONS.includes(type)),
      })
    ),
  }) as TrimmedEventConfig;
}
