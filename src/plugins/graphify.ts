import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import pLimit from "p-limit";
import { z } from "zod";
import type { RuntimeConfig } from "../config.ts";
import { ensureDir, removeDir, withFileLock } from "../fs.ts";
import { readWorkspace } from "../manifest.ts";
import type { ShellExecResult } from "../shell.ts";
import { assertSafeManifestMountPaths, findMountOrThrow } from "../ws.ts";
import type { Plugin, PluginBase, PluginFactory } from "./events.ts";

/** A new workspace waits for its maps, so the automatic run gives up earlier. */
const AUTOMATIC_TIMEOUT_MS = 2 * 60_000;
const REQUESTED_TIMEOUT_MS = 10 * 60_000;
/** Graphify prints links only when every name fits its budget, so its own 2000 tokens
 * can hide all callers. Direct neighbours alone keep the complete answer short. */
const QUERY_DEFAULTS = ["--depth", "1", "--budget", "8000"];
const PARALLEL_REPOSITORIES = 4;

export const INSTALL_COMMAND = "mise use -g pipx:graphifyy";

const SettingsSchema = z.object({
  enabled: z.boolean().optional(),
  command: z.string().trim().min(1).optional(),
});

export interface GraphifySettings {
  /** Whether dev maps a workspace by itself; `dev graph` works either way. */
  enabled: boolean;
  /** Program and leading arguments, such as `mise exec -- graphify`. */
  command: string[];
}

export class GraphifyError extends Error {
  constructor(
    readonly code: "GRAPHIFY_NOT_FOUND" | "GRAPHIFY_FAILED" | "INVALID_CONFIG",
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "GraphifyError";
  }
}

/** The workspace's own choice in ws.md wins over the root's; without either, off. */
export function graphifySettings(
  config: Pick<RuntimeConfig, "plugins">,
  workspace?: boolean,
): GraphifySettings {
  const parsed = SettingsSchema.safeParse(config.plugins.graphify ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join(", ");
    throw new GraphifyError(
      "INVALID_CONFIG",
      `Invalid plugins.graphify settings in dev.yaml: ${issues}`,
      { path: "dev.yaml" },
    );
  }
  return {
    enabled: workspace ?? parsed.data.enabled ?? false,
    command: (parsed.data.command ?? "graphify").split(/\s+/),
  };
}

function mapsDir(workspacePath: string): string {
  return join(workspacePath, ".local", "graphify");
}

/** Encoded so the map of `a/b` never sits inside the map of `a`. */
export function mapDir(workspacePath: string, mount: string): string {
  return join(mapsDir(workspacePath), encodeURIComponent(mount));
}

function graphFile(dir: string): string {
  return join(dir, "graph.json");
}

async function graphify(
  base: PluginBase,
  [bin, ...prefix]: string[],
  args: string[],
  dir: string,
  timeoutMs: number,
): Promise<ShellExecResult> {
  const result = await base.shell.runCommand(bin!, [...prefix, ...args], {
    // Without a backend graphify only parses locally: no code leaves this machine.
    env: { GRAPHIFY_OUT: dir, GRAPHIFY_BACKEND: "none" },
    timeoutMs,
  });
  if (result.errorCode === "ENOENT") {
    throw new GraphifyError("GRAPHIFY_NOT_FOUND", `Graphify ('${bin}') is not installed.`, {
      command: bin,
    });
  }
  return result;
}

function failureText(result: ShellExecResult, timeoutMs: number): string {
  if (result.timedOut) return `no answer after ${timeoutMs / 1000} seconds`;
  return (result.stderr || result.stdout).trim() || `exit ${result.exitCode}`;
}

export type MapResult =
  | { mount: string; status: "ready" | "no_code" | "not_checked_out" }
  | { mount: string; status: "failed"; error: string };

/** Creates or refreshes one map; the caller holds the lock on `dir`. */
async function refreshMap(
  base: PluginBase,
  command: string[],
  mount: string,
  checkout: string,
  dir: string,
  timeoutMs: number,
): Promise<MapResult> {
  const args = existsSync(graphFile(dir))
    ? ["update", checkout]
    : ["extract", checkout, "--code-only"];
  const result = await graphify(base, command, args, dir, timeoutMs);
  if (result.exitCode === 0) return { mount, status: "ready" };
  if (!result.timedOut && result.stderr.includes("graph is empty")) {
    return { mount, status: "no_code" };
  }
  return { mount, status: "failed", error: failureText(result, timeoutMs) };
}

async function readMounts(workspacePath: string): Promise<string[]> {
  const { manifest } = await readWorkspace(join(workspacePath, "ws.md"));
  assertSafeManifestMountPaths(manifest);
  return manifest.mounts.map((mount) => mount.path);
}

/** Runs `work` once per checked-out mount, holding the lock on that mount's map. */
async function forEachMap<T>(
  workspacePath: string,
  mounts: string[],
  timeoutMs: number,
  work: (mount: string, checkout: string, dir: string) => Promise<T>,
): Promise<Array<T | MapResult>> {
  const limit = pLimit(PARALLEL_REPOSITORIES);
  if (mounts.length > 0) await ensureDir(mapsDir(workspacePath));
  return await Promise.all(
    mounts.map((mount) =>
      limit(async (): Promise<T | MapResult> => {
        const checkout = join(workspacePath, mount);
        if (!existsSync(checkout)) return { mount, status: "not_checked_out" };
        const dir = mapDir(workspacePath, mount);
        return await withFileLock(dir, () => work(mount, checkout, dir), { timeoutMs });
      }),
    ),
  );
}

async function removeOldMaps(workspacePath: string, mounts: string[]): Promise<void> {
  const parent = mapsDir(workspacePath);
  if (!existsSync(parent)) return;
  const wanted = new Set(mounts.map((mount) => encodeURIComponent(mount)));
  for (const name of await readdir(parent)) {
    // Only folders holding a map are dev's to delete.
    if (wanted.has(name) || !existsSync(graphFile(join(parent, name)))) continue;
    await removeDir(join(parent, name));
  }
}

/** Brings the maps in line with the repositories `ws.md` declares. One that fails
 * does not stop the others. */
export async function syncWorkspace(
  base: PluginBase,
  command: string[],
  workspacePath: string,
  timeoutMs = REQUESTED_TIMEOUT_MS,
): Promise<MapResult[]> {
  const mounts = await readMounts(workspacePath);
  await removeOldMaps(workspacePath, mounts);
  return await forEachMap(workspacePath, mounts, timeoutMs, (mount, checkout, dir) =>
    refreshMap(base, command, mount, checkout, dir, timeoutMs),
  );
}

export type MapAnswer =
  | Exclude<MapResult, { status: "ready" }>
  | { mount: string; status: "ready" | "no_match" }
  | { mount: string; status: "answered" | "ambiguous"; answer: string };

/** Refreshes each map and asks it. Maps stay separate because a merged graph adds
 * no link between repositories and loses which one a file belongs to. */
export async function askWorkspace(
  base: PluginBase,
  command: string[],
  workspacePath: string,
  question: string,
  options: { mount?: string; extras?: string[] } = {},
): Promise<MapAnswer[]> {
  let mounts = await readMounts(workspacePath);
  if (options.mount !== undefined) {
    const { manifest } = await readWorkspace(join(workspacePath, "ws.md"));
    mounts = [findMountOrThrow(manifest, options.mount).mount.path];
  }
  return await forEachMap<MapAnswer>(
    workspacePath,
    mounts,
    REQUESTED_TIMEOUT_MS,
    async (mount, checkout, dir) => {
      const map = await refreshMap(base, command, mount, checkout, dir, REQUESTED_TIMEOUT_MS);
      if (map.status !== "ready") return map;
      const result = await graphify(
        base,
        command,
        // Graphify keeps the last value of a repeated option: the caller's wins.
        [
          "query",
          question,
          ...QUERY_DEFAULTS,
          ...(options.extras ?? []),
          "--graph",
          graphFile(dir),
        ],
        dir,
        REQUESTED_TIMEOUT_MS,
      );
      // 3: several symbols share the name; the answer lists them.
      if (result.exitCode === 0 || result.exitCode === 3)
        return {
          mount,
          status: result.exitCode === 0 ? "answered" : "ambiguous",
          answer: result.stdout.replaceAll("\r\n", "\n"),
        };
      if (result.exitCode === 4) return { mount, status: "no_match" };
      return { mount, status: "failed", error: failureText(result, REQUESTED_TIMEOUT_MS) };
    },
  );
}

export function createGraphifyPlugin(base: PluginBase): Plugin {
  return {
    name: "graphify",

    async run() {
      base.ui.error("Use 'dev graph sync' or 'dev graph query'.");
      return 1;
    },

    hooks: {
      "workspace:mounts:after": async (b, { workspace, path }) => {
        const { manifest } = await readWorkspace(join(path, "ws.md"));
        const settings = graphifySettings(b.config, manifest.graphify);
        if (!settings.enabled) return;
        if (manifest.mounts.length > 0) b.ui.info("Mapping the code of this workspace…");
        try {
          const maps = await syncWorkspace(b, settings.command, path, AUTOMATIC_TIMEOUT_MS);
          for (const map of maps) {
            if (map.status === "failed") {
              b.ui.warn(
                `⚠ No code map for '${map.mount}': ${map.error}\n  Retry with: dev graph sync --ws ${workspace}`,
              );
            }
          }
        } catch (error) {
          if (!(error instanceof GraphifyError) || error.code !== "GRAPHIFY_NOT_FOUND") throw error;
          b.ui.warn(
            `⚠ ${error.message} The workspace is fine, but has no code map.\n  Install graphify with: ${INSTALL_COMMAND}`,
          );
        }
      },
    },
  };
}

export const graphifyFactory: PluginFactory = createGraphifyPlugin;
