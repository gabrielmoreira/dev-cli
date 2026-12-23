import { LAUNCHER_IDS, LauncherError, type LauncherId } from "./types.ts";

export interface LauncherSelection {
  /** `--in` */
  flag?: string;
  env: Record<string, string | undefined>;
  /** `launcher` in `~/.dev.toml` */
  configured?: string;
  interactive: boolean;
}

function parseLauncher(value: string, source: string): LauncherId {
  if ((LAUNCHER_IDS as readonly string[]).includes(value)) return value as LauncherId;
  throw new LauncherError(
    "LAUNCHER_INVALID",
    `Unknown launcher '${value}' from ${source}. Use ${LAUNCHER_IDS.join(", ")}.`,
  );
}

/** First match wins. HerdR precedes Tern because it may run inside a Tern pane. */
export function selectLauncher(input: LauncherSelection): LauncherId {
  if (input.flag !== undefined) return parseLauncher(input.flag, "--in");
  if (input.env.DEV_LAUNCHER) return parseLauncher(input.env.DEV_LAUNCHER, "DEV_LAUNCHER");
  if (input.configured) return parseLauncher(input.configured, "launcher in ~/.dev.toml");
  if (input.env.HERDR_ENV === "1") return "herdr";
  if (input.env.TERN_PANE) return "tern";
  if (input.interactive) return "terminal";
  throw new LauncherError(
    "LAUNCHER_REQUIRED",
    'No launcher for this non-interactive run. Pass --in tern|herdr, or set DEV_LAUNCHER or `launcher = "tern"` in ~/.dev.toml.',
  );
}
