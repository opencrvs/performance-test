/** k6 keeps one copy of a SharedArray for all VUs. Without CONFIGURATIONS_FILE, `setup()` loads the configurations. */

import { SharedArray } from "k6/data";
import type { TrimmedEventConfig } from "./commons/form";

const CONFIGURATIONS_FILE = __ENV.CONFIGURATIONS_FILE;

export const sharedConfigurations: TrimmedEventConfig[] | undefined =
  CONFIGURATIONS_FILE
    ? (new SharedArray("event configurations", () =>
        JSON.parse(open(CONFIGURATIONS_FILE))
      ) as unknown as TrimmedEventConfig[])
    : undefined;
