import pLimit from "p-limit";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { canonicalAdminRepoPath, gitPoolPath, workspaceAdminRepoPath } from "./paths.ts";
import { withHostLimit } from "./host-limit.ts";
import { killProcessTree } from "./shell.ts";

export {
  deriveCanonicalParts,
  gitPoolPath,
  canonicalAdminRepoPath,
  workspaceAdminRepoPath,
} from "./paths.ts";
export type { CanonicalParts } from "./paths.ts";
import * as fs from "./fs.ts";
import type { MountRevision } from "./manifest.ts";

export type GitErrorCode =
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "REF_NOT_FOUND"
  | "NETWORK"
  | "TIMEOUT"
  | "FAILED";

export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly details: { args: string[]; stderr: string; ref?: string; source?: string };

  constructor(
    code: GitErrorCode,
    message: string,
    details: { args: string[]; stderr: string; ref?: string; source?: string },
  ) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.details = {
      args: details.args.map(redactCredentials),
      stderr: redactCredentials(details.stderr),
      ...(details.ref ? { ref: redactCredentials(details.ref) } : {}),
      ...(details.source ? { source: redactCredentials(details.source) } : {}),
    };
  }
}

function classifyGitError(stderr: string): GitErrorCode {
  if (GIT_STOPPED.test(stderr)) return "TIMEOUT";
  if (
    /authentication failed|authorization failed|permission denied|access denied|could not read (?:username|password)|requested URL returned error: (?:401|403)/i.test(
      stderr,
    )
  ) {
    return "AUTH_FAILED";
  }
  if (
    /repository .*?(?:not found|does not exist)|does not appear to be a git repository|not a git repository|cannot change to .*?:|no such file or directory/i.test(
      stderr,
    )
  ) {
    return "NOT_FOUND";
  }
  if (
    /pathspec .*?did not match|invalid reference|not a valid object name|unknown revision|couldn't find remote ref|invalid (?:ref|object name)/i.test(
      stderr,
    )
  ) {
    return "REF_NOT_FOUND";
  }
  if (
    /could not resolve|failed to connect|couldn't connect|connection (?:refused|reset|timed out)|timed? ?out|network (?:is unreachable|error)|unable to access|remote end hung up|early EOF/i.test(
      stderr,
    )
  ) {
    return "NETWORK";
  }
  return "FAILED";
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Deadlines sit inside the windows a caller such as the Tern plugin gives dev (60 s for a read,
 * 15 min for slow work), so a stuck git ends with dev's error naming it, not the caller's bare timeout.
 * A read gets the short one; a local change (checkout, worktree add on a large repository) and a
 * command that talks to a remote (it names `source`) get the long ones. A clone or fetch says how far
 * it is, so its deadline counts from the last sign of progress: a large repository takes what it needs.
 */
export const GIT_READ_DEADLINE_MS = 45_000;
export const GIT_LOCAL_DEADLINE_MS = 10 * 60_000;
export const GIT_REMOTE_DEADLINE_MS = 12 * 60_000;
export const GIT_IDLE_DEADLINE_MS = 5 * 60_000;
/** Another dev may be cloning the same repository; a dead one releases its lock at once. */
const CLONE_WAIT_MS = 60 * 60_000;
const GIT_READ_COMMANDS = new Set([
  "branch",
  "cat-file",
  "config",
  "describe",
  "diff",
  "for-each-ref",
  "log",
  "ls-files",
  "merge-base",
  "remote",
  "rev-list",
  "rev-parse",
  "show",
  "show-ref",
  "status",
  "symbolic-ref",
]);

/** Where git's subcommand is, past global options such as `-C <dir>` and `-c <key=value>`. */
function subcommandIndex(args: string[]): number {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-C" || arg === "-c") index++;
    else if (!arg.startsWith("-")) return index;
  }
  return -1;
}

function reportsProgress(args: string[], source?: string | URL): boolean {
  const subcommand = args[subcommandIndex(args)];
  return Boolean(source) && (subcommand === "clone" || subcommand === "fetch");
}

export function gitDeadlineMs(args: string[], source?: string | URL): number {
  if (reportsProgress(args, source)) return GIT_IDLE_DEADLINE_MS;
  if (source) return GIT_REMOTE_DEADLINE_MS;
  return GIT_READ_COMMANDS.has(args[subcommandIndex(args)] ?? "")
    ? GIT_READ_DEADLINE_MS
    : GIT_LOCAL_DEADLINE_MS;
}
const GIT_STOPPED = /^dev: git (?:did not finish within|made no progress for) /;

/** What git said, without the counters `--progress` adds. */
function withoutProgress(stderr: string): string {
  return stderr
    .replace(/[^\r\n]*\r(?!\n)/g, "")
    .split("\n")
    .filter((line) => !/^(?:remote: )?[A-Z][\w ]+: .*\bdone\.\s*$/.test(line))
    .join("\n");
}

export async function runGit(
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    source?: string | URL;
    timeoutMs?: number;
  } = {},
): Promise<GitExecResult> {
  const timeoutMs = options.timeoutMs ?? gitDeadlineMs(args, options.source);
  const progress = reportsProgress(args, options.source);
  const argv = progress ? args.toSpliced(subcommandIndex(args) + 1, 0, "--progress") : args;
  const execute = async (): Promise<GitExecResult> => {
    // Not detached: Ctrl+C must still reach git, or a cancelled fetch keeps running and holds its locks.
    const proc = Bun.spawn(["git", ...argv], {
      cwd: options.cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        // Messages must be untranslated: some call sites match git's own wording.
        // gettext picks LANGUAGE first, so both are needed to be certain.
        LANGUAGE: "",
        LC_ALL: "C",
        ...options.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    let killed: Promise<void> | undefined;
    const timer = setTimeout(() => {
      killed = killProcessTree(proc);
    }, timeoutMs);
    const readStderr = async (): Promise<string> => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of proc.stderr) {
        // A helper can write after git is gone; that must not start the timer again.
        if (!killed && proc.exitCode === null) timer.refresh();
        text += decoder.decode(chunk, { stream: true });
      }
      return withoutProgress(text + decoder.decode());
    };
    const output = Promise.all([
      new Response(proc.stdout).text(),
      progress ? readStderr() : new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    if (killed) {
      await killed;
      // A helper git started (git-remote-https) can keep the pipes open after git is gone.
      const [stdout] = await Promise.race([output, Bun.sleep(1000).then(() => ["", ""])]);
      const seconds = Math.round(timeoutMs / 1000);
      const stopped = progress ? "made no progress for" : "did not finish within";
      const stderr = `dev: git ${stopped} ${seconds} s: git ${args.map(redactCredentials).join(" ")}`;
      return { stdout: stdout.trim(), stderr, exitCode: exitCode || 1 };
    }
    const [stdout, stderr] = await output;
    return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
  };

  return options.source ? await withHostLimit(options.source, execute) : await execute();
}

/** For reads whose failure means "none": a timeout is not an answer, so it is thrown instead. */
async function readGit(
  args: string[],
  options: { env?: Record<string, string>; timeoutMs?: number } = {},
): Promise<GitExecResult> {
  const result = await runGit(args, options);
  if (result.exitCode !== 0 && classifyGitError(result.stderr) === "TIMEOUT") {
    throw new GitError("TIMEOUT", redactCredentials(result.stderr), {
      args,
      stderr: result.stderr,
    });
  }
  return result;
}

export interface RemoteBranches {
  defaultBranch?: string;
  branches: string[];
}

export async function listRemoteBranches(options: {
  source: string;
  extraHeader?: string;
}): Promise<RemoteBranches> {
  const args: string[] = [];
  if (options.extraHeader) args.push("-c", options.extraHeader);
  args.push("ls-remote", "--symref", options.source, "HEAD", "refs/heads/*");
  const result = await runGit(args, { source: options.source });
  if (result.exitCode !== 0) {
    throw new Error(
      redactCredentials(
        `Failed to list branches for ${options.source}: ${result.stderr || result.stdout}`,
      ),
    );
  }
  let defaultBranch: string | undefined;
  const branches = new Set<string>();
  for (const line of result.stdout.split("\n")) {
    const [first, second] = line.split(/\s+/);
    if (first === "ref:" && second?.startsWith("refs/heads/")) {
      defaultBranch = second.slice("refs/heads/".length);
    } else if (second?.startsWith("refs/heads/")) {
      branches.add(second.slice("refs/heads/".length));
    }
  }
  const sorted = [...branches].sort((left, right) => left.localeCompare(right));
  if (defaultBranch) {
    return {
      defaultBranch,
      branches: [defaultBranch, ...sorted.filter((branch) => branch !== defaultBranch)],
    };
  }
  return { branches: sorted };
}

export function stripCredentialsFromUrl(url: string): string {
  return url.trim().replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@/]+@/i, "$1");
}

/**
 * Removes URL userinfo, authorization headers and GitHub token-shaped strings from
 * free text before it reaches a user, a log or a hook. Unlike stripCredentialsFromUrl,
 * it also cleans credentials embedded in a sentence and leaves non-sensitive text alone.
 */
export function redactCredentials(text: string): string {
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^@\s/]+@/gi, "$1")
    .replace(/(\bauthorization["']?\s*:\s*["']?)[^\r\n"']*/gi, "$1[REDACTED]")
    .replace(/\b(?:gh[pousr]_|github_pat_)[a-zA-Z0-9_]+\b/g, "[REDACTED]");
}

export function normalizeSourceKey(url: string): string {
  let cleaned = url.trim();

  // Strip ssh git@
  if (cleaned.startsWith("git@")) {
    cleaned = cleaned.replace(/^git@([^:]+):/, "$1/");
  } else {
    // Strip scheme with user:password@ or token@ (https://, http://, ssh://, git://, etc.)
    cleaned = cleaned.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^@/]+@/i, "");
    // Strip scheme without credentials
    cleaned = cleaned.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i, "");
  }

  // Strip any remaining userinfo if protocol was omitted (e.g. user:pass@host/repo)
  cleaned = cleaned.replace(/^[^@/]+@/, "");

  // Strip port if present e.g. host:8080/path -> host/path
  cleaned = cleaned.replace(/^([^/:]+):\d+/, "$1");

  // Strip trailing .git
  cleaned = cleaned.replace(/\.git$/, "");

  // Strip trailing slashes
  cleaned = cleaned.replace(/\/+$/, "");

  // Replace separators and special chars with double underscore
  const sanitized = cleaned
    .split("/")
    .filter(Boolean)
    .join("__")
    .replace(/[^a-zA-Z0-9._-]/g, "_");

  return sanitized;
}

export function deriveDefaultMountPath(url: string): string {
  let cleaned = url
    .trim()
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const lastSlash = Math.max(
    cleaned.lastIndexOf("/"),
    cleaned.lastIndexOf("\\"),
    cleaned.lastIndexOf(":"),
  );
  if (lastSlash >= 0) {
    cleaned = cleaned.slice(lastSlash + 1);
  }
  return cleaned;
}

export interface EnsureMirrorOptions {
  root: string;
  source: string;
  extraHeader?: string;
  timeoutMs?: number;
}

export interface EnsureMirrorResult {
  sourceKey: string;
  mirrorPath: string;
  created: boolean;
}

async function requireGit(
  args: string[],
  message: string,
  options: { source?: string; timeoutMs?: number; env?: Record<string, string> } = {},
): Promise<string> {
  const res = await runGit(args, options);
  if (res.exitCode !== 0) {
    throw new GitError(classifyGitError(res.stderr), message, { args, stderr: res.stderr });
  }
  return res.stdout;
}

/**
 * Creates the repository `path` unless it exists. It is built beside its final place and moved there
 * when complete, so an interrupted run never leaves something that looks ready. Others asking for it
 * meanwhile, in this or another dev, wait; false means one of them, or an earlier run, made it.
 */
async function createRepoOnce(
  path: string,
  create: (partialPath: string) => Promise<void>,
): Promise<boolean> {
  if (fs.exists(path)) return false;
  await fs.ensureDir(dirname(path));
  return await fs.withFileLock(
    path,
    async () => {
      if (fs.exists(path)) return false;
      // The lock is ours, so whoever left this here is gone.
      const partialPath = `${path}.partial`;
      await fs.removeDir(partialPath);
      try {
        await create(partialPath);
        await fs.moveDir(partialPath, path);
      } catch (error) {
        await fs.removeDir(partialPath).catch(() => {});
        throw error;
      }
      return true;
    },
    { timeoutMs: CLONE_WAIT_MS },
  );
}

export async function ensureMirror(options: EnsureMirrorOptions): Promise<EnsureMirrorResult> {
  const sourceKey = normalizeSourceKey(options.source);
  const mirrorPath = gitPoolPath({ root: options.root, source: options.source });

  const created = await createRepoOnce(mirrorPath, async (path) => {
    const cloneArgs: string[] = [];
    if (options.extraHeader) {
      cloneArgs.push("-c", options.extraHeader);
    }
    // Other repositories borrow objects from this one, so git must never prune it.
    cloneArgs.push("clone", "--mirror", "-c", "gc.auto=0", "-c", "gc.pruneExpire=never");
    cloneArgs.push(options.source, path);
    await requireGit(cloneArgs, "Git mirror clone failed.", {
      source: options.source,
      timeoutMs: options.timeoutMs,
    });
  });

  return { sourceKey, mirrorPath, created };
}

export interface FetchMirrorOptions {
  mirrorPath: string;
  resolveExtraHeader?: (source: string) => Promise<string | undefined>;
}

// Two workspaces of one source sync side by side: the second joins the fetch
// already running instead of racing it for the pool's ref locks.
const mirrorFetchesInFlight = new Map<string, Promise<void>>();

export function fetchMirror(options: FetchMirrorOptions): Promise<void> {
  const running = mirrorFetchesInFlight.get(options.mirrorPath);
  if (running) return running;
  const fetch = fetchMirrorNow(options).finally(() =>
    mirrorFetchesInFlight.delete(options.mirrorPath),
  );
  mirrorFetchesInFlight.set(options.mirrorPath, fetch);
  return fetch;
}

async function fetchMirrorNow(options: FetchMirrorOptions): Promise<void> {
  const source = await originUrl(options.mirrorPath);
  const extraHeader = source ? await options.resolveExtraHeader?.(source) : undefined;
  const args = ["-C", options.mirrorPath];
  if (extraHeader) {
    args.push("-c", extraHeader);
  }
  args.push("fetch", "--prune", "origin");
  await requireGit(args, "Git mirror fetch failed.", { source });
}

/** Brings the refs of an admin repository up to date with the pool it borrows from. */
export async function fetchAdminRepo(adminRepoPath: string, mirrorPath: string): Promise<void> {
  const heads = "+refs/heads/*:refs/remotes/origin/*";
  const args = ["-C", adminRepoPath, "fetch", mirrorPath, heads, "+refs/tags/*:refs/tags/*"];
  const message = "Git admin fetch failed.";
  try {
    await requireGit(args, message);
  } catch (error) {
    if (!(error instanceof GitError) || error.code === "TIMEOUT") throw error;
    // A branch deleted upstream blocks a new one below its name (`a`, then `a/b`). Only remote
    // branches are pruned: a tag missing from the pool may be the user's own.
    await requireGit(["-C", adminRepoPath, "fetch", "--prune", mirrorPath, heads], message);
    await requireGit(args, message);
  }
}

/**
 * What the refs files of a pool look like now: git replaces a file to change a ref, so equal means no
 * ref moved. Undefined when the refs are not kept in files this reads.
 */
async function poolRefsState(poolPath: string): Promise<string | undefined> {
  if (fs.exists(join(poolPath, "reftable"))) return undefined;
  const files = await fs.describeFiles(join(poolPath, "refs"));
  const packed = await fs.describeFiles(join(poolPath, "packed-refs"));
  const state = [...packed, ...files.toSorted()].join("\n");
  return state ? createHash("sha256").update(state).digest("hex") : undefined;
}

/** `fetchAdminRepo`, skipped when the pool has not moved since the last one that worked. */
export async function fetchAdminRepoIfMoved(adminRepoPath: string, poolPath: string) {
  const statePath = join(adminRepoPath, "dev-pool-refs");
  // Read before the fetch: a ref that moves meanwhile makes the next sync fetch again.
  const state = await poolRefsState(poolPath);
  if (state && fs.exists(statePath) && (await fs.readText(statePath)) === state) return;
  await fetchAdminRepo(adminRepoPath, poolPath);
  if (state) await fs.writeText(statePath, state);
}

/**
 * Creates an admin repository: refs and worktree metadata over the objects of the central pool
 * (.dev/git), which `--reference` borrows. The CLI never gc-prunes pools, keeping them valid.
 */
async function createAdminRepo(options: {
  root: string;
  adminRepoPath: string;
  canonicalUrl: string;
  mirrorPath: string;
}): Promise<boolean> {
  return await createRepoOnce(options.adminRepoPath, async (path) => {
    const cloneArgs = [
      "clone",
      "--bare",
      "--reference",
      options.mirrorPath,
      "-c",
      "remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*",
      options.mirrorPath,
      path,
    ];
    await requireGit(cloneArgs, "Git admin clone failed.");
    await requireGit(
      ["-C", path, "remote", "set-url", "origin", options.canonicalUrl],
      "Git admin setup failed.",
    );
  });
}

export interface EnsureWorkspaceRepoOptions {
  root: string;
  workspaceName: string;
  sourceKey: string;
  canonicalUrl: string;
  mirrorPath: string;
}

export interface EnsureWorkspaceRepoResult {
  adminRepoPath: string;
  created: boolean;
}

export async function ensureWorkspaceRepo(
  options: EnsureWorkspaceRepoOptions,
): Promise<EnsureWorkspaceRepoResult> {
  const adminRepoPath = workspaceAdminRepoPath({
    root: options.root,
    workspaceName: options.workspaceName,
    sourceKey: options.sourceKey,
  });

  const created = await createAdminRepo({ ...options, adminRepoPath });
  return { adminRepoPath, created };
}

export interface AdoptWorktreeOptions {
  adminRepoPath: string;
  sourceKey: string;
  mountPath: string;
  mountRelativePath: string;
  /** Branch name, tag, or commit the mount should point at. */
  revision: string;
  trackBranch: boolean;
}

/**
 * Re-links an existing mount directory to an admin bare that lost (or never
 * had) its worktree metadata. Rebuilds the admin-side registration, points the
 * mount at the given revision, and regenerates the index. Uncommitted file
 * edits inside the mount are preserved; staged state is not.
 */
export async function adoptWorktree(options: AdoptWorktreeOptions): Promise<void> {
  const normalizedMountPath = options.mountRelativePath.replace(/\\/g, "/");
  const readableMountPath = normalizedMountPath.replace(/\//g, "-");
  const mountHash = createHash("sha256")
    .update(JSON.stringify([options.sourceKey, options.revision, normalizedMountPath]))
    .digest("hex")
    .slice(0, 8);
  const worktreeId = `${readableMountPath}-${mountHash}`;
  const metadataDir = join(options.adminRepoPath, "worktrees", worktreeId);
  await fs.ensureDir(metadataDir);

  const gitdirFile = join(options.mountPath, ".git");
  // Git marks this file hidden on Windows; replace it so the new content is
  // writable by plain file APIs.
  await fs.removeFile(gitdirFile);
  await fs.writeText(gitdirFile, `gitdir: ${metadataDir.replace(/\\/g, "/")}\n`);
  await fs.writeText(
    join(metadataDir, "gitdir"),
    `${join(options.mountPath, ".git").replace(/\\/g, "/")}\n`,
  );
  await fs.writeText(join(metadataDir, "commondir"), "../..\n");
  const head = options.trackBranch
    ? `ref: refs/heads/${options.revision}\n`
    : `${options.revision}\n`;
  await fs.writeText(join(metadataDir, "HEAD"), head);

  await runGit(["-C", options.adminRepoPath, "worktree", "repair", options.mountPath]);
  await runGit(["-C", options.mountPath, "read-tree", "HEAD"]);
}

/** How far back a checkout with local edits is looked for; each commit costs one git process. */
const NEAREST_COMMIT_SEARCH = 200;

/**
 * Moves a checkout just adopted at its branch tip to the commit its files came from, so an older
 * checkout is not mistaken for local edits. With edits in it no commit matches exactly, so it takes the
 * recent one with the fewest different files.
 */
export async function matchCheckoutToHistory(worktreePath: string): Promise<void> {
  const gitDir = await worktreeGitDir(worktreePath);
  if (!gitDir) return;
  const inWorktree = (...args: string[]) => ["-C", worktreePath, ...args];
  const history = (await readGit(inWorktree("log", "--format=%T %H", "HEAD"))).stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ") as [tree: string, commit: string]);
  const moveTo = (commit: string) =>
    requireGit(inWorktree("reset", "--quiet", "--mixed", commit), "Git reset failed.");
  const indexPath = join(gitDir, "index.match");
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    let files = "";
    // Without the files git does not track, then with them: an older commit may have had them.
    for (const scope of ["--update", "--all"]) {
      await fs.copyFile(join(gitDir, "index"), indexPath);
      await requireGit(inWorktree("add", scope), "Git could not read the files.", { env });
      files = await requireGit(inWorktree("write-tree"), "Git write-tree failed.", { env });
      const match = history.find(([tree]) => tree === files);
      if (match) return void (await moveTo(match[1]));
    }
    const limit = pLimit(8);
    const distances = await Promise.all(
      history.slice(0, NEAREST_COMMIT_SEARCH).map(([tree, commit]) =>
        limit(async () => {
          const args = inWorktree("diff-tree", "-r", "--name-only", files, tree);
          const changed = await requireGit(args, "Git could not compare the files.");
          return { commit, count: changed.split("\n").length };
        }),
      ),
    );
    // Sorting keeps the order of equals: the newest commit wins.
    const nearest = distances.toSorted((one, other) => one.count - other.count)[0];
    if (nearest) await moveTo(nearest.commit);
  } finally {
    await fs.removeFile(indexPath);
  }
}

/** Re-links a mount whose admin bare was moved to a new location. */
export async function repairWorktreeLink(adminRepoPath: string, mountPath: string): Promise<void> {
  await runGit(["-C", adminRepoPath, "worktree", "repair", mountPath]);
}

export async function resolveDefaultBranch(adminRepoPath: string): Promise<string | undefined> {
  const symRef = await runGit(["-C", adminRepoPath, "symbolic-ref", "--short", "HEAD"]);
  if (symRef.exitCode === 0 && symRef.stdout.length > 0) {
    return symRef.stdout;
  }

  // Check if main or master exists
  const checkMain = await runGit(["-C", adminRepoPath, "rev-parse", "--verify", "refs/heads/main"]);
  if (checkMain.exitCode === 0) return "main";

  const checkMaster = await runGit([
    "-C",
    adminRepoPath,
    "rev-parse",
    "--verify",
    "refs/heads/master",
  ]);
  if (checkMaster.exitCode === 0) return "master";

  // List heads
  const listHeads = await runGit([
    "-C",
    adminRepoPath,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  if (listHeads.exitCode === 0 && listHeads.stdout.length > 0) {
    const first = listHeads.stdout.split("\n")[0].trim();
    if (first) return first;
  }

  return undefined;
}

export async function listLocalBranches(repoPath: string): Promise<string[]> {
  const args = ["-C", repoPath, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"];
  return (await requireGit(args, "Git could not list branches.")).split("\n").filter(Boolean);
}

/** Creates the branch from the pool when the admin repository does not have it. */
export async function ensureLocalBranch(
  adminRepoPath: string,
  mirrorPath: string,
  branch: string,
): Promise<void> {
  if ((await listLocalBranches(adminRepoPath)).includes(branch)) return;
  const ref = `refs/heads/${branch}`;
  const args = ["-C", adminRepoPath, "fetch", mirrorPath, `${ref}:${ref}`];
  await requireGit(args, "Git admin fetch failed.");
}

/** Whether the admin repository can check out the revision without fetching. */
export async function hasRevision(
  adminRepoPath: string,
  revision: MountRevision,
): Promise<boolean> {
  const candidates =
    revision.mode === "lock"
      ? [`${revision.commit}^{commit}`]
      : revision.mode === "tag"
        ? [`refs/tags/${revision.tag}`]
        : revision.upstream && revision.upstream !== revision.branch
          ? [`refs/remotes/origin/${revision.upstream}`]
          : [`refs/heads/${revision.branch}`, `refs/remotes/origin/${revision.branch}`];
  for (const ref of candidates) {
    const res = await runGit(["-C", adminRepoPath, "rev-parse", "--verify", "--quiet", ref]);
    if (res.exitCode === 0) return true;
  }
  return false;
}

export interface AddWorktreeOptions {
  adminRepoPath: string;
  mountPath: string;
  revision: MountRevision;
}

export async function addWorktree(options: AddWorktreeOptions): Promise<{ commitSha: string }> {
  if (fs.exists(options.mountPath)) {
    throw new Error(`Worktree mount path already exists: ${options.mountPath}`);
  }

  await fs.ensureDir(join(options.mountPath, ".."));
  await runGit(["-C", options.adminRepoPath, "worktree", "prune"]);

  let args = ["-C", options.adminRepoPath, "worktree", "add"];

  if (options.revision.mode === "track") {
    if (options.revision.upstream && options.revision.upstream !== options.revision.branch) {
      args.push(
        "-b",
        options.revision.branch,
        options.mountPath,
        `origin/${options.revision.upstream}`,
      );
    } else {
      args.push(options.mountPath, options.revision.branch);
    }
  } else if (options.revision.mode === "lock") {
    args.push("--detach", options.mountPath, options.revision.commit);
  } else if (options.revision.mode === "tag") {
    args.push("--detach", options.mountPath, options.revision.tag);
  }

  let res = await runGit(args);
  if (res.exitCode !== 0 && res.stderr.includes("already registered worktree")) {
    // Retry with --force
    const forceArgs = ["-C", options.adminRepoPath, "worktree", "add", "--force"];
    if (options.revision.mode === "track") {
      if (options.revision.upstream && options.revision.upstream !== options.revision.branch) {
        forceArgs.push(
          "-b",
          options.revision.branch,
          options.mountPath,
          `origin/${options.revision.upstream}`,
        );
      } else {
        forceArgs.push(options.mountPath, options.revision.branch);
      }
    } else if (options.revision.mode === "lock") {
      forceArgs.push("--detach", options.mountPath, options.revision.commit);
    } else if (options.revision.mode === "tag") {
      forceArgs.push("--detach", options.mountPath, options.revision.tag);
    }
    args = forceArgs;
    res = await runGit(args);
  }

  if (res.exitCode !== 0) {
    const code = classifyGitError(res.stderr);
    if (code === "REF_NOT_FOUND") {
      const revision = options.revision;
      const ref =
        revision.mode === "track"
          ? (revision.upstream ?? revision.branch)
          : revision.mode === "lock"
            ? revision.commit
            : revision.tag;
      const origin = await runGit([
        "-C",
        options.adminRepoPath,
        "config",
        "--get",
        "remote.origin.url",
      ]);
      const source = redactCredentials(origin.stdout.trim() || options.adminRepoPath);
      throw new GitError(code, `Ref '${redactCredentials(ref)}' not found in ${source}.`, {
        args,
        stderr: res.stderr,
        ref,
        source,
      });
    }
    throw new GitError(code, "Git worktree checkout failed.", {
      args,
      stderr: res.stderr,
    });
  }

  if (options.revision.mode === "track") {
    await runGit([
      "-C",
      options.adminRepoPath,
      "config",
      `branch.${options.revision.branch}.remote`,
      "origin",
    ]);
    await runGit([
      "-C",
      options.adminRepoPath,
      "config",
      `branch.${options.revision.branch}.merge`,
      `refs/heads/${options.revision.upstream ?? options.revision.branch}`,
    ]);
  }

  const revRes = await runGit(["-C", options.mountPath, "rev-parse", "HEAD"]);
  if (revRes.exitCode !== 0) {
    throw new Error(`Failed to get commit SHA for worktree: ${revRes.stderr}`);
  }

  return { commitSha: revRes.stdout };
}

export interface ObservedWorktree {
  path: string;
  exists: boolean;
  isGitWorktree: boolean;
  currentRevision: {
    branch?: string;
    commitSha?: string;
    tag?: string;
  };
  /** Also true when `statusError` left it unknown: nothing may treat that as clean. */
  isDirty: boolean;
  modifiedFiles: number;
  untrackedFiles: number;
  aheadCount: number;
  behindCount: number;
  /** Why git could not read this checkout's status, such as a broken index. */
  statusError?: { code: string; message: string };
}

export async function currentRevision(
  worktreePath: string,
): Promise<{ branch?: string; commitSha?: string; tag?: string }> {
  const branchRes = await readGit(["-C", worktreePath, "branch", "--show-current"]);
  const branch =
    branchRes.exitCode === 0 && branchRes.stdout.length > 0 ? branchRes.stdout : undefined;

  const shaRes = await readGit(["-C", worktreePath, "rev-parse", "HEAD"]);
  const commitSha = shaRes.exitCode === 0 && shaRes.stdout.length > 0 ? shaRes.stdout : undefined;

  return { branch, commitSha, tag: await exactTag(worktreePath) };
}

async function exactTag(worktreePath: string): Promise<string | undefined> {
  const result = await readGit(["-C", worktreePath, "describe", "--tags", "--exact-match"]);
  return result.exitCode === 0 && result.stdout.length > 0 ? result.stdout : undefined;
}

/**
 * Reads branch, commit, upstream counts and changes from one `git status`.
 * `aheadBehind` is absent when the branch has no upstream or its ref is gone.
 */
function parseStatus(output: string) {
  let branch: string | undefined;
  let commitSha: string | undefined;
  let aheadBehind: { ahead: number; behind: number } | undefined;
  let modifiedFiles = 0;
  let untrackedFiles = 0;

  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("# branch.oid ")) {
      const oid = line.slice("# branch.oid ".length);
      if (oid !== "(initial)") commitSha = oid;
    } else if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length);
      if (head !== "(detached)") branch = head;
    } else if (line.startsWith("# branch.ab ")) {
      const counts = /\+(\d+) -(\d+)$/.exec(line);
      if (counts) aheadBehind = { ahead: Number(counts[1]), behind: Number(counts[2]) };
    } else if (line.startsWith("? ")) {
      untrackedFiles++;
    } else if (line && !line.startsWith("#")) {
      modifiedFiles++;
    }
  }

  return { branch, commitSha, aheadBehind, modifiedFiles, untrackedFiles };
}

/** Where the admin repository keeps this worktree's HEAD and index; it may no longer exist. */
export async function worktreeGitDir(worktreePath: string): Promise<string | undefined> {
  const gitEntryPath = join(worktreePath, ".git");
  // A worktree has a .git file; a plain clone has a .git directory.
  if (!fs.exists(gitEntryPath) || (await fs.isDirectory(gitEntryPath))) return undefined;
  return (await fs.readText(gitEntryPath)).replace(/^gitdir:\s*/, "").trim();
}

export async function worktreeAdminRepoPath(worktreePath: string): Promise<string | undefined> {
  const gitDir = await worktreeGitDir(worktreePath);
  return gitDir ? dirname(dirname(gitDir)) : undefined;
}

/** Resolves the canonical origin URL of a checkout that is a worktree of a
 * bare admin repo: .git file -> admin gitdir -> remote.origin.url. */
export async function worktreeOriginUrl(worktreePath: string): Promise<string | undefined> {
  const adminRepoPath = await worktreeAdminRepoPath(worktreePath);
  return adminRepoPath ? await originUrl(adminRepoPath) : undefined;
}

export async function originUrl(repoPath: string): Promise<string | undefined> {
  const configPath = join(repoPath, "config");
  const fromFile = fs.exists(configPath) ? readOriginUrl(await fs.readText(configPath)) : undefined;
  if (fromFile !== undefined) return fromFile ?? undefined;
  const res = await runGit(["-C", repoPath, "config", "--get", "remote.origin.url"]);
  const url = res.stdout.trim();
  return url || undefined;
}

/**
 * `remote.origin.url` from a git config file without starting git: null when the file
 * has none, undefined when it uses syntax only git should interpret (includes, quoting,
 * escapes, continuations). Like `git config --get`, the last value wins.
 */
export function readOriginUrl(text: string): string | null | undefined {
  let inOrigin = false;
  let url: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const header = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"([^"\\]*)")?\s*\]$/.exec(line);
      if (!header) return undefined;
      const section = header[1]!.toLowerCase();
      if (section === "include" || section === "includeif" || section === "remote.origin") {
        return undefined;
      }
      inOrigin = section === "remote" && header[2] === "origin";
      continue;
    }
    if (!inOrigin) continue;
    const entry = /^([A-Za-z][A-Za-z0-9-]*)\s*(?:=\s*(.*))?$/.exec(line);
    if (!entry) return undefined;
    if (entry[1]!.toLowerCase() !== "url") continue;
    const value = (entry[2] ?? "").trim();
    if (/["\\#;]/.test(value)) return undefined;
    url = value;
  }
  return url;
}

/** `describeTag` costs one more git process, so only callers that compare or show the tag ask. */
export async function inspectWorktree(
  worktreePath: string,
  options: { describeTag?: boolean; timeoutMs?: number } = {},
): Promise<ObservedWorktree> {
  if (!fs.exists(worktreePath)) {
    return {
      path: worktreePath,
      exists: false,
      isGitWorktree: false,
      currentRevision: {},
      isDirty: false,
      modifiedFiles: 0,
      untrackedFiles: 0,
      aheadCount: 0,
      behindCount: 0,
    };
  }

  const gitEntryPath = join(worktreePath, ".git");
  if (!fs.exists(gitEntryPath)) {
    return {
      path: worktreePath,
      exists: true,
      isGitWorktree: false,
      currentRevision: {},
      isDirty: false,
      modifiedFiles: 0,
      untrackedFiles: 0,
      aheadCount: 0,
      behindCount: 0,
    };
  }

  const [statusResult, tag] = await Promise.all([
    // Without optional locks a background read never takes the index lock from the user's git.
    readGit(["-C", worktreePath, "status", "--porcelain=v2", "--branch", "--ahead-behind"], {
      env: { GIT_OPTIONAL_LOCKS: "0" },
      timeoutMs: options.timeoutMs,
    }),
    options.describeTag ? exactTag(worktreePath) : undefined,
  ]);
  const status = parseStatus(statusResult.exitCode === 0 ? statusResult.stdout : "");
  // A checkout whose status fails (a broken index) still has a branch and a commit to report.
  const { branch, commitSha } =
    statusResult.exitCode === 0 ? status : await currentRevision(worktreePath);
  const statusError =
    statusResult.exitCode === 0
      ? undefined
      : {
          code: classifyGitError(statusResult.stderr),
          message: redactCredentials(statusResult.stderr.trim()),
        };

  let aheadCount = status.aheadBehind?.ahead ?? 0;
  let behindCount = status.aheadBehind?.behind ?? 0;

  if (!status.aheadBehind && commitSha && branch) {
    const countRes = await readGit([
      "-C",
      worktreePath,
      "rev-list",
      "--left-right",
      "--count",
      `origin/${branch}...HEAD`,
    ]);

    if (countRes.exitCode === 0 && countRes.stdout.length > 0) {
      const parts = countRes.stdout.split(/\s+/);
      if (parts.length >= 2) {
        behindCount = Number.parseInt(parts[0], 10) || 0;
        aheadCount = Number.parseInt(parts[1], 10) || 0;
      }
    } else {
      // A local-only branch has no upstream or origin/<branch>. Count commits no remote has.
      const localOnly = await readGit([
        "-C",
        worktreePath,
        "rev-list",
        "--count",
        "HEAD",
        "--not",
        "--remotes",
      ]);
      if (localOnly.exitCode === 0) aheadCount = Number.parseInt(localOnly.stdout, 10) || 0;
    }
  } else if (!branch && commitSha) {
    // A detached HEAD has no upstream: its local commits are the ones no
    // branch, tag or remote reaches, and a checkout would leave them behind.
    const countRes = await readGit([
      "-C",
      worktreePath,
      "rev-list",
      "--count",
      "HEAD",
      "--not",
      "--branches",
      "--tags",
      "--remotes",
    ]);
    if (countRes.exitCode === 0) aheadCount = Number.parseInt(countRes.stdout, 10) || 0;
  }

  return {
    path: worktreePath,
    exists: true,
    isGitWorktree: true,
    currentRevision: { branch, commitSha, tag },
    isDirty: Boolean(statusError) || status.modifiedFiles > 0 || status.untrackedFiles > 0,
    modifiedFiles: status.modifiedFiles,
    untrackedFiles: status.untrackedFiles,
    aheadCount,
    behindCount,
    ...(statusError && { statusError }),
  };
}

export interface StashWorktreeResult {
  stashName: string;
  stashSha: string;
  changes: string[];
}

export async function stashWorktree(
  worktreePath: string,
  stashName: string,
): Promise<StashWorktreeResult> {
  const status = await runGit(["-C", worktreePath, "status", "--short"]);
  if (status.exitCode !== 0) {
    throw new Error(`Failed to inspect local worktree changes: ${status.stderr || status.stdout}`);
  }
  const changes = status.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (changes.length === 0) {
    throw new Error(`No local worktree changes found at ${worktreePath}`);
  }

  const previousStash = await runGit(["-C", worktreePath, "rev-parse", "--verify", "refs/stash"]);

  const stashed = await runGit([
    "-C",
    worktreePath,
    "stash",
    "push",
    "--include-untracked",
    "--message",
    stashName,
  ]);
  if (stashed.exitCode !== 0) {
    throw new Error(
      `Failed to preserve local worktree changes: ${stashed.stderr || stashed.stdout}`,
    );
  }

  const stashSha = await runGit(["-C", worktreePath, "rev-parse", "--verify", "refs/stash"]);
  if (
    stashSha.exitCode !== 0 ||
    !stashSha.stdout ||
    (previousStash.exitCode === 0 && previousStash.stdout === stashSha.stdout)
  ) {
    throw new Error(`Worktree changes were not stored in a new recoverable stash`);
  }

  return { stashName, stashSha: stashSha.stdout, changes };
}

export interface FastForwardOptions {
  worktreePath: string;
  targetRef: string;
}

export async function fastForward(options: FastForwardOptions): Promise<void> {
  const res = await runGit(["-C", options.worktreePath, "merge", "--ff-only", options.targetRef]);
  if (res.exitCode !== 0) {
    throw new Error(
      redactCredentials(
        `Failed to fast-forward worktree at ${options.worktreePath} to ${options.targetRef}: ${res.stderr || res.stdout}`,
      ),
    );
  }
}

/**
 * Whether a commit `upstream` lacks may have been made in this checkout. A mirror only moves to
 * commits it fetched, and its HEAD log says so; without a log that reaches HEAD, the answer is yes.
 */
export async function hasOwnCommits(worktreePath: string, upstream: string): Promise<boolean> {
  const [ahead, log] = await Promise.all([
    readGit(["-C", worktreePath, "rev-list", `${upstream}..HEAD`]),
    readGit(["-C", worktreePath, "log", "--walk-reflogs", "--format=%H %gs", "HEAD"]),
  ]);
  if (ahead.exitCode !== 0 || log.exitCode !== 0) return true;
  const only = new Set(ahead.stdout.split("\n"));
  const entries = log.stdout.split("\n").map((line) => {
    const [commit = "", ...message] = line.split(" ");
    return { commit, message: message.join(" ") };
  });
  const moved = /^$|^(?:reset|checkout): moving |^(?:merge|pull) .*: Fast-forward$/;
  return (
    !only.has(entries[0]!.commit) ||
    entries.some(({ commit, message }) => only.has(commit) && !moved.test(message))
  );
}

/** Puts a checkout on its rewritten upstream; the commits that replaces stay in the returned branch. */
export async function followRewrittenBranch(options: {
  worktreePath: string;
  branch: string;
  commitSha: string;
  targetRef: string;
}): Promise<string> {
  const { worktreePath, branch, commitSha, targetRef } = options;
  const backup = `backup/${branch}-${commitSha.slice(0, 8)}`;
  await requireGit(
    ["-C", worktreePath, "update-ref", `refs/heads/${backup}`, commitSha],
    "Git could not keep the replaced commits.",
  );
  await requireGit(["-C", worktreePath, "reset", "--keep", targetRef], "Git reset failed.");
  return backup;
}

export async function switchBranch(worktreePath: string, branch: string): Promise<void> {
  const args = ["-C", worktreePath, "checkout", branch];
  const res = await runGit(args);
  if (res.exitCode !== 0) {
    throw new GitError(classifyGitError(res.stderr), "Git branch checkout failed.", {
      args,
      stderr: res.stderr,
    });
  }
}

export async function checkoutRevision(worktreePath: string, target: string): Promise<void> {
  const args = ["-C", worktreePath, "checkout", target];
  const res = await runGit(args);
  if (res.exitCode !== 0) {
    throw new GitError(classifyGitError(res.stderr), "Git revision checkout failed.", {
      args,
      stderr: res.stderr,
    });
  }
}

export async function removeWorktree(
  adminRepoPath: string,
  worktreePath: string,
  options: { force?: boolean } = {},
): Promise<void> {
  const args = ["-C", adminRepoPath, "worktree", "remove"];
  if (options.force) {
    args.push("--force");
  }
  args.push(worktreePath);
  const res = await runGit(args);
  if (res.exitCode !== 0) {
    throw new Error(
      redactCredentials(
        `Failed to remove worktree at ${worktreePath}: ${res.stderr || res.stdout}`,
      ),
    );
  }
}

export const CANONICAL_COMMIT_GUARD = `#!/bin/sh
cat >&2 <<'EOF'
dev: commits are disabled in canonical mirrors.
Create a workspace, then edit and commit there:
  dev ws init <workspace>
  dev ws add <repository> --ws <workspace>
EOF
exit 1
`;

export async function installCanonicalCommitGuard(adminRepoPath: string): Promise<void> {
  const hooksPath = join(adminRepoPath, "hooks");
  const hookPath = join(hooksPath, "prepare-commit-msg");
  await fs.ensureDir(hooksPath);
  await fs.writeText(hookPath, CANONICAL_COMMIT_GUARD);
  await fs.makeExecutable(hookPath);
}

export async function repairLegacyCanonicalPermissions(worktreePath: string): Promise<boolean> {
  // An older version stripped write from files and directories; an earlier repair
  // restored files only, leaving directories where git cannot replace a file.
  const gitEntryMode = await fs.mode(join(worktreePath, ".git"));
  const rootMode = await fs.mode(worktreePath);
  if (gitEntryMode === undefined || rootMode === undefined) return false;
  if ((gitEntryMode & 0o200) !== 0 && (rootMode & 0o200) !== 0) return false;

  await fs.makeOwnerWritable(worktreePath);
  const tracked = await runGit(["-C", worktreePath, "ls-files", "--stage", "-z"]);
  if (tracked.exitCode !== 0) {
    throw new Error(`Failed to restore canonical file modes: ${tracked.stderr || tracked.stdout}`);
  }

  for (const entry of tracked.stdout.split("\0")) {
    const match = /^(100755) [0-9a-f]+ \d\t(.+)$/s.exec(entry);
    if (match?.[2]) {
      await fs.makeFileExecutable(join(worktreePath, match[2]));
    }
  }
  return true;
}

export async function installCanonicalCommitGuardForWorktree(worktreePath: string): Promise<void> {
  const adminRepoPath = await worktreeAdminRepoPath(worktreePath);
  if (!adminRepoPath) {
    throw new Error(`Canonical admin repository not found for ${worktreePath}`);
  }
  await repairLegacyCanonicalPermissions(worktreePath);
  await installCanonicalCommitGuard(adminRepoPath);
}

export interface EnsureCanonicalRepoOptions {
  root: string;
  sourceKey: string;
  canonicalUrl: string;
  mirrorPath: string;
}

export interface EnsureCanonicalRepoResult {
  adminRepoPath: string;
  created: boolean;
}

export async function ensureCanonicalRepo(
  options: EnsureCanonicalRepoOptions,
): Promise<EnsureCanonicalRepoResult> {
  const adminRepoPath = canonicalAdminRepoPath({
    root: options.root,
    sourceKey: options.sourceKey,
  });
  const created = await createAdminRepo({ ...options, adminRepoPath });
  await installCanonicalCommitGuard(adminRepoPath);
  return { adminRepoPath, created };
}

export interface AddCanonicalWorktreeOptions {
  adminRepoPath: string;
  checkoutPath: string;
  branch: string;
}

export async function addCanonicalWorktree(
  options: AddCanonicalWorktreeOptions,
): Promise<{ commitSha: string }> {
  return await addWorktree({
    adminRepoPath: options.adminRepoPath,
    mountPath: options.checkoutPath,
    revision: { mode: "track", branch: options.branch },
  });
}

export async function inspectRepositories(worktreePaths: string[]): Promise<ObservedWorktree[]> {
  const results: ObservedWorktree[] = [];
  for (const path of worktreePaths) {
    results.push(await inspectWorktree(path));
  }
  return results;
}

export interface StashFastForwardOptions {
  worktreePath: string;
  targetRef: string;
  stashName: string;
}

export interface StashFastForwardResult {
  /** The verified backup is kept, even after a clean apply. */
  stash?: { stashName: string; stashSha: string; recovery: string };
  restored: boolean;
  /** Both the fast-forward and the attempt to restore the backup failed. */
  fastForwardFailed?: boolean;
}

/** Fast-forwards a worktree and restores local changes by verified stash SHA.
 * The named stash is never dropped: it remains the user's backup. */
export async function stashFastForward(
  options: StashFastForwardOptions,
): Promise<StashFastForwardResult> {
  const observed = await inspectWorktree(options.worktreePath);
  if (!observed.isDirty) {
    await fastForward({ worktreePath: options.worktreePath, targetRef: options.targetRef });
    return { restored: true };
  }

  const created = await stashWorktree(options.worktreePath, options.stashName);
  const stash = {
    stashName: created.stashName,
    stashSha: created.stashSha,
    recovery: `git stash apply ${created.stashSha}`,
  };
  try {
    await fastForward({ worktreePath: options.worktreePath, targetRef: options.targetRef });
  } catch (error) {
    const back = await runGit(["-C", options.worktreePath, "stash", "apply", stash.stashSha]);
    if (back.exitCode !== 0) {
      return { stash, restored: false, fastForwardFailed: true };
    }
    throw error;
  }

  const apply = await runGit(["-C", options.worktreePath, "stash", "apply", stash.stashSha]);
  return { stash, restored: apply.exitCode === 0 };
}

export interface RebaseOntoOptions {
  worktreePath: string;
  targetRef: string;
}

export interface RebaseOntoResult {
  ok: boolean;
  /** Rebase output listing the conflicting files when ok is false. */
  conflicts?: string;
  abortFailed?: boolean;
  abortError?: string;
}

/** Rebases the worktree onto the target ref, attempting rollback only if rebase started.
 * Reports abort failures separately when rollback cannot be confirmed. */
export async function rebaseOnto(options: RebaseOntoOptions): Promise<RebaseOntoResult> {
  const args = ["-C", options.worktreePath, "rebase", options.targetRef];
  const res = await runGit(args);
  if (res.exitCode === 0) {
    return { ok: true };
  }
  const gitDir = await runGit(["-C", options.worktreePath, "rev-parse", "--absolute-git-dir"]);
  const inProgress =
    gitDir.exitCode === 0 &&
    (fs.exists(join(gitDir.stdout, "rebase-merge")) ||
      fs.exists(join(gitDir.stdout, "rebase-apply")));
  if (!inProgress) {
    throw new GitError(classifyGitError(res.stderr), "Git rebase failed.", {
      args,
      stderr: res.stderr,
    });
  }
  const abort = await runGit(["-C", options.worktreePath, "rebase", "--abort"]);
  if (abort.exitCode !== 0) {
    return {
      ok: false,
      conflicts: `${res.stdout}\n${res.stderr}`.trim(),
      abortFailed: true,
      abortError: `${abort.stdout}\n${abort.stderr}`.trim(),
    };
  }
  return { ok: false, conflicts: `${res.stdout}\n${res.stderr}`.trim() };
}
