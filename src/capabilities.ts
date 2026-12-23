import { LAUNCHER_IDS } from "./launchers/types.ts";
import { SNAPSHOT_SCHEMA_VERSION } from "./snapshot.ts";
import { VERSION } from "./version.ts";

/** Version of the capabilities document itself. */
export const CAPABILITIES_SCHEMA_VERSION = 1;

/**
 * What this dev offers to tools that drive it, so they choose a path by feature instead of
 * comparing version strings. A name is only ever added; its meaning does not change.
 */
export const FEATURES = [
  "launchers",
  "mirror-files",
  "mirror-ls-no-state",
  "retryable-errors",
  "snapshot",
  "ws-files",
  "ws-show",
  "ws-start-print",
  "ws-status-all",
  "ws-touch",
] as const;

export function capabilities() {
  return {
    schemaVersion: CAPABILITIES_SCHEMA_VERSION,
    devVersion: VERSION,
    features: [...FEATURES],
    launchers: [...LAUNCHER_IDS],
    snapshot: { schemaVersion: SNAPSHOT_SCHEMA_VERSION },
  };
}
