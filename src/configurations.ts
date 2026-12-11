/**
 * The event configurations that `tests/configurations.ts` writes to CONFIGURATIONS_FILE before a test.
 *
 * k6 keeps one copy of a SharedArray for all VUs. Each read of an item returns a new copy, so a VU reads
 * a configuration when it needs it and does not keep it. Without CONFIGURATIONS_FILE, `setup()` loads the configurations.
 */

import { SharedArray } from "k6/data";
import type { VersionedEventConfig } from "@opencrvs/toolkit/events";

const CONFIGURATIONS_FILE = __ENV.CONFIGURATIONS_FILE;

export const sharedConfigurations: VersionedEventConfig[] | undefined =
  CONFIGURATIONS_FILE
    ? (new SharedArray("event configurations", () =>
        JSON.parse(open(CONFIGURATIONS_FILE)),
      ) as unknown as VersionedEventConfig[])
    : undefined;
