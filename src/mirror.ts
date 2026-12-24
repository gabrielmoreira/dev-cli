import { randomUUID } from "node:crypto";
import { cpus } from "node:os";
import pLimit from "p-limit";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import * as fs from "./fs.ts";
import * as git from "./git.ts";
export {
  deriveCanonicalParts,
  gitPoolPath,
  canonicalAdminRepoPath,
  workspaceAdminRepoPath,
} from "./paths.ts";
export type { CanonicalParts } from "./paths.ts";
import {
  assertInside,
  canonicalAdminRepoPath,
  deriveCanonicalParts,
  checkoutsDir,
  gitPoolPath,
  gitPoolDir,
  reposDir,
} from "./paths.ts";
import * as shell from "./shell.ts";
import type { GlobalHooksConfig } from "./config.ts";
import type { MountRevision } from "./manifest.ts";
import { describeFailure } from "./failures.ts";

export class CanonicalMirrorError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "CanonicalMirrorError";
  }
}

function assertMirrorBranch(path: string, requestedBranch: string, existingBranch?: string): void {
  if (existingBranch !== requestedBranch) {
    throw new CanonicalMirrorError(
      "MIRROR_PATH_COLLISION",
      `Mirror path for '${requestedBranch}' is tracking '${existingBranch ?? "detached HEAD"}'.`,
      { path, existingBranch, requestedBranch },
    );
  }
}

export interface PlanCanonicalCheckoutInput {
  root: string;
  canonicalPrefix?: string;
  source: string;
  branch?: string;
  /** Default branch of the source. A checkout at any other revision is a
   * sibling (`<repo>@<branch>`); the default branch always owns `<repo>`.
   * Omitted means the default branch is unknown. */
  defaultBranch?: string;
  alias?: string;
}

export interface CanonicalCheckoutPlan {
  source: string;
  canonicalUrl: string;
  sourceKey: string;
  branch: string;
  isSibling: boolean;
  alias?: string;
  relativePath: string;
  absolutePath: string;
  adminRepoPath: string;
}

export function planCanonicalCheckout(input: PlanCanonicalCheckoutInput): CanonicalCheckoutPlan {
  const parts = deriveCanonicalParts(input.source, input.canonicalPrefix);
  const sourceKey = git.normalizeSourceKey(input.source);
  const canonicalUrl = git.stripCredentialsFromUrl(input.source);
  const branch = input.branch || input.defaultBranch;
  if (!branch) {
    throw new CanonicalMirrorError(
      "DEFAULT_BRANCH_UNKNOWN",
      "The repository default branch is unknown; pass --branch explicitly.",
    );
  }
  const isSibling = branch !== input.defaultBranch;

  let folderName: string;
  if (input.alias) {
    folderName = input.alias.trim();
  } else if (isSibling) {
    folderName = `${parts.repo}@${branch.replace(/[/\\:]/g, "-")}`;
  } else {
    folderName = parts.repo;
  }

  const relativePath = join(parts.relativeBaseDir, folderName);
  const absolutePath = assertInside(
    input.root,
    isAbsolute(relativePath) ? relativePath : join(input.root, relativePath),
  );
  const adminRepoPath = canonicalAdminRepoPath({ root: input.root, sourceKey });

  return {
    source: input.source,
    canonicalUrl,
    sourceKey,
    branch,
    isSibling,
    alias: input.alias,
    relativePath,
    absolutePath,
    adminRepoPath,
  };
}

export type MirrorSyncActionType = "fast_forward" | "skip";

export interface MirrorSyncAction {
  action: MirrorSyncActionType;
  reason?: string;
  behindCount?: number;
}

export function planRepoSyncAction(observed: git.ObservedWorktree): MirrorSyncAction {
  if (observed.isDirty) {
    return { action: "skip", reason: "DIRTY_WORKTREE" };
  }

  if (observed.aheadCount > 0 && observed.behindCount > 0) {
    return { action: "skip", reason: "DIVERGED" };
  }

  if (observed.aheadCount > 0) {
    return { action: "skip", reason: "AHEAD_COMMITS" };
  }

  if (observed.behindCount === 0) {
    return { action: "skip", reason: "UP_TO_DATE" };
  }

  return { action: "fast_forward", behindCount: observed.behindCount };
}

export interface MirrorDeps {
  fs: typeof fs;
  git: typeof git;
  shell?: typeof shell;
}

export const defaultDeps: MirrorDeps = {
  fs,
  git,
  shell,
};

export interface MirrorAddInput {
  root: string;
  canonicalPrefix?: string;
  source: string;
  branch?: string;
  pin?: string;
  alias?: string;
  extraHeader?: string;
}

export interface MirrorAddResult {
  sourceKey: string;
  canonicalUrl: string;
  branch: string;
  path: string;
}

export interface MirrorEnsureResult extends MirrorAddResult {
  commitSha?: string;
  created: boolean;
}

function pinToRevision(pin: string): MountRevision {
  return /^[0-9a-f]{7,40}$/i.test(pin) ? { mode: "lock", commit: pin } : { mode: "tag", tag: pin };
}

/** Materializes a canonical checkout for a source at a branch tip or pinned
 * revision. Idempotent: an existing checkout at the planned path is returned
 * with `created: false` unless a sibling is tracking a different branch
 * (freshness stays the job of mirror sync). */
export async function ensure(
  input: MirrorAddInput,
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorEnsureResult> {
  const { mirrorPath, sourceKey } = await deps.git.ensureMirror({
    root: input.root,
    source: input.source,
    extraHeader: input.extraHeader,
  });

  const canonicalUrl = deps.git.stripCredentialsFromUrl(input.source);
  const { adminRepoPath } = await deps.git.ensureCanonicalRepo({
    root: input.root,
    sourceKey,
    canonicalUrl,
    mirrorPath,
  });

  const pinned = input.pin && input.pin.trim().length > 0 ? input.pin.trim() : undefined;
  const defaultBranch = await deps.git.resolveDefaultBranch(adminRepoPath);
  const branch = pinned || input.branch || defaultBranch;
  if (!branch) {
    throw new CanonicalMirrorError(
      "DEFAULT_BRANCH_UNKNOWN",
      "The repository default branch is unknown; pass --branch explicitly.",
    );
  }

  const plan = planCanonicalCheckout({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
    source: input.source,
    branch,
    defaultBranch,
    alias: input.alias,
  });

  const existing = async () => {
    const observed = await deps.git.inspectWorktree(plan.absolutePath);
    if (!pinned && plan.isSibling) {
      assertMirrorBranch(plan.absolutePath, branch, observed.currentRevision.branch);
    }
    return {
      sourceKey,
      canonicalUrl,
      branch,
      path: plan.absolutePath,
      commitSha: observed.currentRevision.commitSha,
      created: false,
    };
  };
  const revision: MountRevision = pinned ? pinToRevision(pinned) : { mode: "track", branch };
  return await createCheckout(plan, existing, deps, async () => {
    const { commitSha } = await deps.git.addWorktree({
      adminRepoPath,
      mountPath: plan.absolutePath,
      revision,
    });
    return {
      sourceKey,
      canonicalUrl,
      branch,
      path: plan.absolutePath,
      commitSha,
      created: true,
    };
  });
}

/** Creates the planned checkout, or describes the one there, also when another dev is making it. */
async function createCheckout<T>(
  plan: CanonicalCheckoutPlan,
  existing: () => Promise<T>,
  deps: MirrorDeps,
  create: () => Promise<T>,
): Promise<T> {
  if (deps.fs.exists(plan.absolutePath) && !deps.fs.exists(`${plan.adminRepoPath}.lock`)) {
    return await existing();
  }
  return await deps.fs.withFileLock(
    plan.adminRepoPath,
    async () => (deps.fs.exists(plan.absolutePath) ? await existing() : await create()),
    { timeoutMs: git.GIT_LOCAL_DEADLINE_MS },
  );
}

export interface MirrorTrackInput {
  root: string;
  canonicalPrefix?: string;
  source: string;
  branch: string;
  alias?: string;
  extraHeader?: string;
}

export interface MirrorTrackResult {
  sourceKey: string;
  branch: string;
  path: string;
  /** False when the branch was already tracked at this path: the request already held. */
  created: boolean;
}

export async function track(
  input: MirrorTrackInput,
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorTrackResult> {
  const { mirrorPath, sourceKey } = await deps.git.ensureMirror({
    root: input.root,
    source: input.source,
    extraHeader: input.extraHeader,
  });

  const canonicalUrl = deps.git.stripCredentialsFromUrl(input.source);
  const { adminRepoPath } = await deps.git.ensureCanonicalRepo({
    root: input.root,
    sourceKey,
    canonicalUrl,
    mirrorPath,
  });

  const defaultBranch = await deps.git.resolveDefaultBranch(adminRepoPath);
  if (!input.alias && input.branch === defaultBranch) {
    // The default branch is the canonical checkout itself: the request is the
    // canonical mirror, so satisfy it the same way `mirror add` does.
    const canonical = await ensure(
      {
        root: input.root,
        canonicalPrefix: input.canonicalPrefix,
        source: input.source,
        extraHeader: input.extraHeader,
      },
      deps,
    );
    return {
      sourceKey,
      branch: canonical.branch,
      path: canonical.path,
      created: canonical.created,
    };
  }

  const plan = planCanonicalCheckout({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
    source: input.source,
    branch: input.branch,
    defaultBranch,
    alias: input.alias,
  });

  const found = { sourceKey, branch: input.branch, path: plan.absolutePath };
  const existing = async () => {
    const observed = await deps.git.inspectWorktree(plan.absolutePath);
    assertMirrorBranch(plan.absolutePath, input.branch, observed.currentRevision.branch);
    return { ...found, created: false };
  };
  return await createCheckout(plan, existing, deps, async () => {
    await deps.git.addCanonicalWorktree({
      adminRepoPath,
      checkoutPath: plan.absolutePath,
      branch: input.branch,
    });
    return { ...found, created: true };
  });
}

export interface MirrorUntrackInput {
  root: string;
  canonicalPrefix?: string;
  source: string;
  branch: string;
  alias?: string;
  force?: boolean;
}

export interface MirrorUntrackResult {
  path: string;
  removed: boolean;
}

export async function untrack(
  input: MirrorUntrackInput,
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorUntrackResult> {
  const sourceKey = deps.git.normalizeSourceKey(input.source);
  const defaultBranch = await deps.git.resolveDefaultBranch(
    canonicalAdminRepoPath({ root: input.root, sourceKey }),
  );
  if (!input.alias && input.branch === defaultBranch) {
    throw new CanonicalMirrorError(
      "DEFAULT_BRANCH",
      `'${input.branch}' is the default branch: its checkout is the mirror itself, not a tracked sibling.`,
    );
  }

  const plan = planCanonicalCheckout({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
    source: input.source,
    branch: input.branch,
    defaultBranch,
    alias: input.alias,
  });

  if (!deps.fs.exists(plan.absolutePath)) {
    throw new CanonicalMirrorError(
      "WORKTREE_NOT_FOUND",
      `The reference copy does not exist at ${plan.absolutePath}.`,
      {
        kind: "mirror",
        value: input.alias ?? input.branch,
        candidates: [],
        usage: "dev mirror ls",
      },
    );
  }

  const observed = await deps.git.inspectWorktree(plan.absolutePath);
  assertMirrorBranch(plan.absolutePath, input.branch, observed.currentRevision.branch);
  if (observed.isDirty && !input.force) {
    throw new CanonicalMirrorError(
      "DIRTY_WORKTREE",
      `Worktree at ${plan.absolutePath} has modified or untracked files. Use --force to untrack anyway.`,
    );
  }

  await deps.git.removeWorktree(plan.adminRepoPath, plan.absolutePath, {
    force: input.force,
  });
  await deps.fs.removeDir(plan.absolutePath);

  return {
    path: plan.absolutePath,
    removed: true,
  };
}

export interface MirrorListItem {
  name: string;
  branch: string;
  commitSha?: string;
  path: string;
  sourceUrl?: string;
  /** Also false when `error` left it unknown. */
  isClean: boolean;
  ahead: number;
  behind: number;
  /** Why the state of this mirror could not be read. */
  error?: { code: string; message: string };
}

/** A mirror without its git state: what `mirror ls --no-state` shows. */
export interface MirrorEntry {
  name: string;
  path: string;
  sourceUrl?: string;
}

/**
 * The folder of mirror `name`, found on disk without running git. Mirrors of two owners may share
 * a name, so the folders above it may be given too: `owner/name`.
 */
export async function findPath(
  input: { root: string; canonicalPrefix?: string; name: string },
  deps: MirrorDeps = defaultDeps,
): Promise<string> {
  const base = checkoutsDir({ root: input.root, canonicalPrefix: input.canonicalPrefix });
  const paths = await findRepoWorktrees(base, deps);
  const places = paths.map((path) => relative(base, path).replaceAll("\\", "/"));
  const matches = places.flatMap((place, index) =>
    `/${place}`.endsWith(`/${input.name}`) ? [index] : [],
  );
  if (matches.length > 1) {
    const candidates = matches.map((index) => places[index]!).sort();
    throw new CanonicalMirrorError(
      "MIRROR_AMBIGUOUS",
      `Several mirrors are named '${input.name}': ${candidates.join(", ")}. Use one of these.`,
      { kind: "mirror", value: input.name, candidates },
    );
  }
  const found = matches.length === 1 ? paths[matches[0]!] : undefined;
  if (!found)
    throw new CanonicalMirrorError("MIRROR_NOT_FOUND", `Mirror '${input.name}' does not exist.`, {
      kind: "mirror",
      value: input.name,
      candidates: paths.map((path) => basename(path)),
    });
  return found;
}

/** Name, path and URL of every mirror, read from files only, so a list can be drawn at once. */
export async function listEntries(
  input: { root: string; canonicalPrefix?: string },
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorEntry[]> {
  const checkoutsPath = checkoutsDir({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
  });
  const worktreePaths = await findRepoWorktrees(checkoutsPath, deps);
  const items = await Promise.all(
    worktreePaths.map(async (wtPath) => ({
      name: basename(wtPath),
      path: wtPath,
      sourceUrl: await deps.git.worktreeOriginUrl(wtPath),
    })),
  );
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export async function findRepoWorktrees(
  dir: string,
  deps: MirrorDeps = defaultDeps,
): Promise<string[]> {
  if (typeof deps.fs.findGitWorktrees === "function") {
    return await deps.fs.findGitWorktrees(dir);
  }
  const worktrees: string[] = [];
  if (!deps.fs.exists(dir)) return worktrees;
  return worktrees;
}

export async function list(
  input: { root: string; canonicalPrefix?: string },
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorListItem[]> {
  const checkoutsPath = checkoutsDir({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
  });
  const worktreePaths = await findRepoWorktrees(checkoutsPath, deps);
  const items = await mapWithConcurrency(worktreePaths, INSPECT_CONCURRENCY, async (wtPath) => {
    const sourceUrl = await deps.git.worktreeOriginUrl(wtPath);
    let observed: git.ObservedWorktree;
    try {
      observed = await deps.git.inspectWorktree(wtPath);
    } catch (error) {
      return {
        name: basename(wtPath),
        branch: "unknown",
        path: wtPath,
        sourceUrl,
        isClean: false,
        ahead: 0,
        behind: 0,
        error: describeFailure(error),
      };
    }
    return {
      name: basename(wtPath),
      branch: observed.currentRevision.branch || "unknown",
      commitSha: observed.currentRevision.commitSha,
      path: wtPath,
      sourceUrl,
      isClean: !observed.isDirty,
      ahead: observed.aheadCount,
      behind: observed.behindCount,
      ...(observed.statusError && { error: observed.statusError }),
    };
  });

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export interface MirrorSyncItemResult {
  path: string;
  branch: string;
  sourceUrl?: string;
  status: "updated" | "skipped";
  reason?: string;
  /** Present only when an exception, rather than a business rule, skipped this checkout. */
  code?: string;
  behindCount?: number;
  /** The remote replaced commits this mirror had: how many, and the local branch that keeps them. */
  rewritten?: { commits: number; backup: string };
  /** The checkout had lost its git data, and it was rebuilt from the object pool. */
  relinked?: true;
}

export interface MirrorStashResult extends git.StashWorktreeResult {
  path: string;
  branch: string;
}

export interface MirrorSyncResult {
  updated: MirrorSyncItemResult[];
  skipped: MirrorSyncItemResult[];
  stashed: MirrorStashResult[];
  /** Repositories whose fetch failed: their checkouts were compared with stale refs. */
  refreshFailures: Array<{ path: string; code: string; reason: string }>;
  hookWarning?: string;
  /** Where the time went: stage durations + the slowest items. */
  trace: SyncTrace;
}

export interface SyncStageTiming {
  name: string;
  ms: number;
}

export interface SyncItemTiming {
  path: string;
  branch: string;
  ms: number;
  status: "updated" | "skipped";
}

export interface SyncTrace {
  totalMs: number;
  stages: SyncStageTiming[];
  slowestItems: SyncItemTiming[];
}

/** The line of a git error that names the problem, without the clone chatter. */
/** Git writes paths with forward slashes, and Windows ignores their case. */
function comparablePath(path: string): string {
  const plain = resolve(path).replaceAll("\\", "/");
  return process.platform === "win32" ? plain.toLowerCase() : plain;
}

function firstLine(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.find((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? message;
}

/** Checkouts read at once when listing state; more of them stopped helping in measurements. */
export const INSPECT_CONCURRENCY = 8;

/** Runs fn over items with bounded concurrency while preserving input order. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = pLimit(Math.max(1, Math.min(Math.floor(concurrency), items.length || 1)));
  try {
    return await Promise.all(items.map((item, index) => limit(() => fn(item, index))));
  } finally {
    // After a failure nobody waits for the rest, so it is not started.
    limit.clearQueue();
  }
}

async function findPools(root: string, deps: MirrorDeps): Promise<string[]> {
  return (await deps.fs.findFiles(gitPoolDir({ root }), (name) => name === "HEAD"))
    .map((head) => dirname(head))
    .filter((path) => path.endsWith(".git"));
}

/**
 * Gives a checkout that lost its admin repository a new one, from the object pool of its source.
 * False, with nothing touched, when the pool is gone or the folder does not name exactly one branch.
 */
async function relinkCheckout(
  input: { root: string; canonicalPrefix?: string; checkoutPath: string; sourceKey: string },
  deps: MirrorDeps,
): Promise<boolean> {
  const { root, canonicalPrefix, checkoutPath, sourceKey } = input;
  for (const mirrorPath of await findPools(root, deps)) {
    const source = await deps.git.originUrl(mirrorPath);
    if (!source || deps.git.normalizeSourceKey(source) !== sourceKey) continue;
    const defaultBranch = await deps.git.resolveDefaultBranch(mirrorPath);
    const branches = (await deps.git.listLocalBranches(mirrorPath)).filter((branch) => {
      const plan = planCanonicalCheckout({ root, canonicalPrefix, source, branch, defaultBranch });
      return comparablePath(plan.absolutePath) === comparablePath(checkoutPath);
    });
    if (branches.length !== 1) return false;
    const branch = branches[0]!;
    const { adminRepoPath } = await deps.git.ensureCanonicalRepo({
      root,
      sourceKey,
      canonicalUrl: deps.git.stripCredentialsFromUrl(source),
      mirrorPath,
    });
    await deps.git.ensureLocalBranch(adminRepoPath, mirrorPath, branch);
    await deps.git.adoptWorktree({
      adminRepoPath,
      sourceKey,
      mountPath: checkoutPath,
      mountRelativePath: relative(root, checkoutPath),
      revision: branch,
      trackBranch: true,
    });
    await deps.git.matchCheckoutToHistory(checkoutPath);
    return true;
  }
  return false;
}

export async function sync(
  input: {
    root: string;
    canonicalPrefix?: string;
    source?: string;
    refresh?: boolean;
    offline?: boolean;
    resolveExtraHeader?: (source: string) => Promise<string | undefined>;
    globalHooks?: GlobalHooksConfig;
  },
  deps: MirrorDeps = defaultDeps,
): Promise<MirrorSyncResult> {
  const checkoutsPath = checkoutsDir({
    root: input.root,
    canonicalPrefix: input.canonicalPrefix,
  });
  let worktreePaths = await findRepoWorktrees(checkoutsPath, deps);
  // A checkout whose admin repository vanished lost its HEAD and index with it. The object pool and
  // the folder name can bring them back; when they cannot, report it instead of guessing.
  // Partition first: the source filter below asks the admin for its origin URL.
  const targetSourceKey = input.source ? deps.git.normalizeSourceKey(input.source) : undefined;
  const unlinked: MirrorSyncItemResult[] = [];
  const linkedPaths: string[] = [];
  const relinked = new Set<string>();
  for (const wtPath of worktreePaths) {
    const gitDir = await deps.git.worktreeGitDir(wtPath);
    if (!gitDir || deps.fs.exists(gitDir)) {
      linkedPaths.push(wtPath);
      continue;
    }
    // The admin is named after its source key, so a targeted sync still finds it.
    const sourceKey = basename(dirname(dirname(gitDir)), ".git");
    if (targetSourceKey && sourceKey !== targetSourceKey) continue;
    let problem = "";
    try {
      if (await relinkCheckout({ ...input, checkoutPath: wtPath, sourceKey }, deps)) {
        relinked.add(wtPath);
        linkedPaths.push(wtPath);
        continue;
      }
    } catch (error) {
      problem = ` Rebuilding it failed: ${firstLine(describeFailure(error).message)}.`;
    }
    unlinked.push({
      path: wtPath,
      branch: "unknown",
      status: "skipped",
      code: "MIRROR_ADMIN_MISSING",
      reason: `MIRROR_ADMIN_MISSING: ${gitDir} no longer exists, so this checkout has no branch.${problem} Its files are untouched: copy anything you need from it, move the folder aside, then run 'dev mirror add <repository> --branch <branch>'.`,
    });
  }
  worktreePaths = linkedPaths;

  if (targetSourceKey) {
    const identified = await Promise.all(
      worktreePaths.map(async (path) => ({ path, source: await deps.git.worktreeOriginUrl(path) })),
    );
    worktreePaths = identified
      .filter((item) => item.source && deps.git.normalizeSourceKey(item.source) === targetSourceKey)
      .map((item) => item.path);
    if (worktreePaths.length === 0 && unlinked.length === 0) {
      throw new CanonicalMirrorError(
        "SOURCE_NOT_FOUND",
        `No mirror matches source '${deps.git.stripCredentialsFromUrl(input.source!)}'.`,
        {
          source: deps.git.stripCredentialsFromUrl(input.source!),
          kind: "mirror",
          value: deps.git.stripCredentialsFromUrl(input.source!),
          candidates: identified.flatMap((item) =>
            item.source ? [deps.git.stripCredentialsFromUrl(item.source)] : [],
          ),
          mirrorCount: identified.length,
          usage: "dev mirror ls",
        },
      );
    }
  }

  const stageMs = new Map<string, number>();
  const totalStart = Date.now();
  let stageStart = totalStart;
  // A fetch that failed leaves its mirror looking up to date: the result says so.
  const refreshFailures: MirrorSyncResult["refreshFailures"] = [];
  // If refresh is requested, refresh mirrors from remote
  if (input.refresh && !input.offline) {
    const poolPaths = targetSourceKey
      ? [gitPoolPath({ root: input.root, source: input.source! })].filter((path) =>
          deps.fs.exists(path),
        )
      : await findPools(input.root, deps);
    // Each fetch waits for its host's slot (host-limit.ts), so all can start at once.
    const poolFetches = new Map(
      poolPaths.map((mirrorPath) => [comparablePath(mirrorPath), refreshPool(mirrorPath)]),
    );
    async function refreshPool(mirrorPath: string): Promise<void> {
      try {
        await deps.git.fetchMirror({
          mirrorPath,
          resolveExtraHeader: input.resolveExtraHeader,
        });
      } catch (error) {
        const failure = describeFailure(error);
        refreshFailures.push({
          path: mirrorPath,
          code: failure.code,
          reason: firstLine(failure.message),
        });
      }
    }
    // Propagate pool refs into the canonical admin repos so their
    // origin/<branch> targets are fresh for fast-forward. Fetch from the
    // pool path (recorded in the admin's alternates by --reference), never
    // from origin: the admin's origin is the real remote and fetching it
    // would trigger credential prompts. Each admin waits only for its own pool.
    const instancesDir = reposDir({ root: input.root });
    const adminRepoPaths = targetSourceKey
      ? [canonicalAdminRepoPath({ root: input.root, sourceKey: targetSourceKey })].filter((path) =>
          deps.fs.exists(path),
        )
      : (await deps.fs.listDirs(instancesDir))
          .filter((name) => name.endsWith(".git"))
          .map((name) => join(instancesDir, name));
    // Local fetches from the pool: bounded by CPU, not by a host.
    const localLimit = pLimit(cpus().length);
    const propagate = async (adminRepoPath: string): Promise<void> => {
      // An admin without alternates does not borrow from the pool: nothing to propagate.
      const alternatesPath = join(adminRepoPath, "objects", "info", "alternates");
      if (!deps.fs.exists(alternatesPath)) return;
      try {
        const alternates = await deps.fs.readText(alternatesPath);
        const poolObjects = alternates.split(/\r?\n/)[0]?.trim();
        if (!poolObjects) return;
        const poolPath = dirname(poolObjects);
        if (!deps.fs.exists(poolPath)) return;
        // A pool not found among the fetches (another spelling of its path) waits for them all.
        await (poolFetches.get(comparablePath(poolPath)) ?? Promise.all(poolFetches.values()));
        await localLimit(() => deps.git.fetchAdminRepoIfMoved(adminRepoPath, poolPath));
      } catch (error) {
        const failure = describeFailure(error);
        refreshFailures.push({
          path: adminRepoPath,
          code: failure.code,
          reason: firstLine(failure.message),
        });
      }
    };
    await Promise.all([...poolFetches.values(), ...adminRepoPaths.map(propagate)]);
    stageMs.set("refresh", Date.now() - stageStart);
  }

  stageStart = Date.now();
  const stashed: MirrorStashResult[] = [];
  const failures = new Map<string, { branch: string; code: string; reason: string }>();
  // Guards and stashes write to an admin two checkouts may share: one at a time.
  // Inspecting is read-only, so it runs in parallel.
  for (const wtPath of worktreePaths) await deps.git.installCanonicalCommitGuardForWorktree(wtPath);
  const inspected = new Map<string, git.ObservedWorktree>();
  const inspect = async (wtPath: string): Promise<void> => {
    try {
      const observed = await deps.git.inspectWorktree(wtPath);
      if (observed.statusError) {
        failures.set(wtPath, {
          branch: observed.currentRevision.branch || "unknown",
          code: observed.statusError.code,
          reason: `INSPECT_FAILED: ${observed.statusError.message}`,
        });
      } else inspected.set(wtPath, observed);
    } catch (error) {
      const failure = describeFailure(error);
      const reason = `INSPECT_FAILED: ${failure.message}`;
      failures.set(wtPath, { branch: "unknown", code: failure.code, reason });
    }
  };
  await mapWithConcurrency(worktreePaths, cpus().length, inspect);
  for (const wtPath of worktreePaths) {
    const observed = inspected.get(wtPath);
    if (!observed?.isDirty) continue;

    const branch = observed.currentRevision.branch || "unknown";
    const stashName = `dev mirror sync ${new Date().toISOString()} ${basename(wtPath)} ${randomUUID()}`;
    try {
      const result = await deps.git.stashWorktree(wtPath, stashName);
      stashed.push({ path: wtPath, branch, ...result });
      await inspect(wtPath);
    } catch (error) {
      const failure = describeFailure(error);
      failures.set(wtPath, {
        branch,
        code: failure.code,
        reason: `STASH_FAILED: ${failure.message}`,
      });
    }
  }
  stageMs.set("stash", Date.now() - stageStart);

  // Per-checkout work runs in parallel, bounded by CPU cores. Each checkout
  // is an independent worktree of its own admin, so there is no shared write state.
  const concurrency = Math.max(1, cpus().length);
  stageStart = Date.now();

  const itemResults = await mapWithConcurrency(worktreePaths, concurrency, async (wtPath) => {
    const itemStart = Date.now();
    const known = failures.get(wtPath);
    if (known) {
      return {
        item: {
          path: wtPath,
          branch: known.branch,
          status: "skipped" as const,
          reason: known.reason,
          code: known.code,
        },
        ms: Date.now() - itemStart,
      };
    }
    const observed = inspected.get(wtPath)!;
    const branch = observed.currentRevision.branch || "unknown";
    const plan = planRepoSyncAction(observed);

    try {
      const targetRef = `origin/${branch}`;
      if (
        (plan.reason === "DIVERGED" || plan.reason === "AHEAD_COMMITS") &&
        observed.currentRevision.commitSha &&
        observed.currentRevision.branch &&
        !(await deps.git.hasOwnCommits(wtPath, targetRef))
      ) {
        const backup = await deps.git.followRewrittenBranch({
          worktreePath: wtPath,
          branch,
          commitSha: observed.currentRevision.commitSha,
          targetRef,
        });
        return {
          item: {
            path: wtPath,
            branch,
            sourceUrl: await deps.git.worktreeOriginUrl(wtPath),
            status: "updated" as const,
            behindCount: observed.behindCount,
            rewritten: { commits: observed.aheadCount, backup },
          },
          ms: Date.now() - itemStart,
        };
      }
    } catch (error) {
      const failure = describeFailure(error);
      return {
        item: {
          path: wtPath,
          branch,
          status: "skipped" as const,
          code: failure.code,
          reason: `REWRITTEN_REMOTE_FAILED: ${failure.message}`,
        },
        ms: Date.now() - itemStart,
      };
    }

    if (plan.action === "skip") {
      return {
        item: {
          path: wtPath,
          branch,
          status: "skipped" as const,
          reason: plan.reason,
        },
        ms: Date.now() - itemStart,
      };
    }

    try {
      await deps.git.fastForward({
        worktreePath: wtPath,
        targetRef: `origin/${branch}`,
      });
      return {
        item: {
          path: wtPath,
          branch,
          sourceUrl: await deps.git.worktreeOriginUrl(wtPath),
          status: "updated" as const,
          behindCount: plan.behindCount,
        },
        ms: Date.now() - itemStart,
      };
    } catch (error) {
      const failure = describeFailure(error);
      return {
        item: {
          path: wtPath,
          branch,
          status: "skipped" as const,
          code: failure.code,
          reason: `FAST_FORWARD_FAILED: ${failure.message}`,
        },
        ms: Date.now() - itemStart,
      };
    }
  });
  for (const { item } of itemResults as Array<{ item: MirrorSyncItemResult }>)
    if (relinked.has(item.path)) item.relinked = true;
  stageMs.set("checkouts", Date.now() - stageStart);
  stageStart = Date.now();

  const updated: MirrorSyncItemResult[] = itemResults
    .filter((r) => r.item.status === "updated")
    .map((r) => r.item);
  const skipped: MirrorSyncItemResult[] = [
    ...unlinked,
    ...itemResults.filter((r) => r.item.status === "skipped").map((r) => r.item),
  ];

  let hookWarning: string | undefined;
  if (updated.length > 0 && input.globalHooks?.post_sync) {
    const shellDep = deps.shell || shell;
    const res = await shellDep.runHook(input.globalHooks.post_sync, {
      cwd: checkoutsPath,
      env: { DEV_ROOT: input.root },
    });
    if (res.exitCode !== 0) {
      const output = (res.stderr || res.stdout).trim();
      hookWarning = `post_sync hook failed with exit code ${res.exitCode}${output ? `: ${output}` : ""}`;
    }
  }
  stageMs.set("hooks", Date.now() - stageStart);

  const stages = [...stageMs.entries()].map(([name, ms]) => ({ name, ms }));
  const slowestItems = itemResults
    .map((r) => ({
      path: r.item.path,
      branch: r.item.branch,
      ms: r.ms,
      status: r.item.status,
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 10);

  return {
    updated,
    stashed,
    skipped,
    refreshFailures,
    hookWarning,
    trace: { totalMs: Date.now() - totalStart, stages, slowestItems },
  };
}
