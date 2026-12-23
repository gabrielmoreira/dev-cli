import { describeRoots, loadGlobalConfig, type GlobalRootSummary } from "./global.ts";
import * as mirror from "./mirror.ts";
import { VERSION } from "./version.ts";
import * as ws from "./ws.ts";

export const SNAPSHOT_SCHEMA_VERSION = 1;
export const SNAPSHOT_SECTIONS = ["roots", "workspaces", "mirrors", "status"] as const;
export type SnapshotSection = (typeof SNAPSHOT_SECTIONS)[number];

export interface SnapshotError {
  section: SnapshotSection;
  /** Set when one workspace's status failed and the others were read. */
  workspace?: string;
  code: string;
  message: string;
}

export interface Snapshot {
  schemaVersion: number;
  devVersion: string;
  root: { path: string; source: string };
  roots?: GlobalRootSummary[];
  workspaces?: ws.WorkspaceListItem[];
  mirrors?: mirror.MirrorListItem[];
  status?: Record<string, ws.WorkspaceStatusResult>;
  errors: SnapshotError[];
}

export interface SnapshotInput {
  root: string;
  rootSource: string;
  workspacePrefix?: string;
  canonicalPrefix?: string;
  globalConfigPath: string;
  sections?: readonly SnapshotSection[];
}

/**
 * What a client such as the Tern plugin redraws from, in one read. Sections run in parallel,
 * reuse the shapes of `dev roots`, `ws ls`, `mirror ls` and `ws status --all`, and never use
 * the network. A failed section is reported in `errors` and does not remove the others.
 */
export async function snapshot(input: SnapshotInput): Promise<Snapshot> {
  const wanted = new Set(input.sections ?? SNAPSHOT_SECTIONS);
  const result: Snapshot = {
    schemaVersion: SNAPSHOT_SCHEMA_VERSION,
    devVersion: VERSION,
    root: { path: input.root, source: input.rootSource },
    errors: [],
  };
  const source = {
    root: input.root,
    workspacePrefix: input.workspacePrefix,
    canonicalPrefix: input.canonicalPrefix,
  };
  const readers: { [S in SnapshotSection]: () => Promise<void> } = {
    roots: async () => {
      result.roots = describeRoots(await loadGlobalConfig(input.globalConfigPath), input.root);
    },
    workspaces: async () => {
      result.workspaces = await ws.list(source);
    },
    mirrors: async () => {
      result.mirrors = await mirror.list(source);
    },
    status: async () => {
      const all = await ws.statusAll({ ...source, offline: true });
      result.status = all.status;
      result.errors.push(...all.errors.map((error) => ({ section: "status" as const, ...error })));
    },
  };
  await Promise.all(
    SNAPSHOT_SECTIONS.filter((section) => wanted.has(section)).map(async (section) => {
      try {
        await readers[section]();
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        result.errors.push({
          section,
          code: typeof code === "string" ? code : "ERROR",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }),
  );
  return result;
}
