/**
 * Writes the event configurations to CONFIGURATIONS_FILE, before a test. The test reads them with a SharedArray. See `src/configurations.ts`.
 *
 * k6 can write only the files that `handleSummary()` returns, so `setup()` loads the configurations and `handleSummary()` writes them.
 *
 * Run before a test:
 *   k6 run -e CONFIGURATIONS_FILE=/tmp/configurations.json dist/configurations.js
 */

import type { Options } from "k6/options";
import { authenticate } from "../src/auth";
import { getEventConfigurations } from "../src/client";
import { config } from "../src/config";
import { trimConfiguration } from "../src/trim";

export const options: Options = { iterations: 1 };

export function setup() {
  const { token } = authenticate(
    config.gatewayUrl,
    config.username,
    config.password,
  );
  const configurations = getEventConfigurations(token);
  if (!configurations?.length) {
    throw new Error("Could not load the event configurations");
  }

  return configurations.map(trimConfiguration);
}

export default function () {}

export function handleSummary(data: { setup_data: unknown }) {
  return { [__ENV.CONFIGURATIONS_FILE]: JSON.stringify(data.setup_data) };
}
