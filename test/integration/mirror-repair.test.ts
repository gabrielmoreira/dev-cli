import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatMirrorSync } from "../../src/cli/mirror.ts";
import * as fs from "../../src/fs.ts";
import * as git from "../../src/git.ts";
import * as mirror from "../../src/mirror.ts";
import { gitPoolPath } from "../../src/paths.ts";

let base: string;
let root: string;
let remote: string;
let seed: string;

async function run(cwd: string, ...args: string[]): Promise<string> {
  const result = await git.runGit(args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function commit(content: string): Promise<string> {
  await fs.writeText(join(seed, "app.txt"), content);
  await run(seed, "add", ".");
  await run(seed, "commit", "-m", content);
  return await run(seed, "rev-parse", "HEAD");
}

const push = (...args: string[]) => run(seed, "push", "--force", "origin", ...args);
const head = (path: string) => run(path, "rev-parse", "HEAD");
const sync = () => mirror.sync({ root, refresh: true });

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "dev-mirror-repair-"));
  root = join(base, "root");
  remote = join(base, "remote.git");
  seed = join(base, "seed");
  await run(base, "init", "--bare", "-b", "main", remote);
  await run(base, "clone", remote, seed);
  await run(seed, "config", "user.name", "Mirror Tester");
  await run(seed, "config", "user.email", "tester@example.com");
  await commit("one");
  await commit("two");
  await push("HEAD:main", "HEAD:topic");
}, 30_000);

afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}, 30_000);

describe("mirror sync after the remote rewrote its history", () => {
  it("follows the remote and keeps the replaced commits in a branch", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    const old = await head(path);
    await run(seed, "reset", "--hard", "HEAD~1");
    const rewritten = await commit("two, rewritten");
    await push("HEAD:main");

    const result = await sync();

    expect(await head(path)).toBe(rewritten);
    expect(await fs.readText(join(path, "app.txt"))).toBe("two, rewritten");
    const backup = `backup/main-${old.slice(0, 8)}`;
    expect(await run(path, "rev-parse", backup)).toBe(old);
    expect(result.skipped).toEqual([]);
    expect(result.updated).toEqual([
      expect.objectContaining({ path, rewritten: { commits: 1, backup } }),
    ]);
    expect(formatMirrorSync(result).join("\n")).toContain(backup);
    expect((await sync()).skipped).toEqual([expect.objectContaining({ reason: "UP_TO_DATE" })]);
  }, 60_000);

  it("follows a remote moved back to an older commit", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await push("HEAD~1:main");

    const result = await sync();

    expect(await head(path)).toBe(await run(seed, "rev-parse", "HEAD~1"));
    expect(result.updated[0]?.rewritten?.commits).toBe(1);
  }, 60_000);

  it("stashes local edits before following", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await fs.writeText(join(path, "app.txt"), "my edit");
    await run(seed, "reset", "--hard", "HEAD~1");
    const rewritten = await commit("two, rewritten");
    await push("HEAD:main");

    const result = await sync();

    expect(await head(path)).toBe(rewritten);
    expect(await run(path, "show", `${result.stashed[0]!.stashSha}:app.txt`)).toBe("my edit");
  }, 60_000);

  it("leaves a mirror alone when a commit was made in it", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await fs.writeText(join(path, "mine.txt"), "mine");
    await run(path, "add", ".");
    const author = ["-c", "user.name=Me", "-c", "user.email=me@example.com"];
    await run(path, ...author, "-c", `core.hooksPath=${base}`, "commit", "-m", "mine");
    const mine = await head(path);
    expect((await sync()).skipped).toEqual([expect.objectContaining({ reason: "AHEAD_COMMITS" })]);
    await commit("three");
    await push("HEAD:main");

    const result = await sync();

    expect(result.skipped).toEqual([expect.objectContaining({ reason: "DIVERGED" })]);
    expect(await head(path)).toBe(mine);
  }, 60_000);
});

describe("mirror sync after an admin repository was lost", () => {
  const loseAdmin = async (path: string) =>
    await rm((await git.worktreeAdminRepoPath(path))!, { recursive: true, force: true });

  it("rebuilds it and updates every checkout, with nothing to stash", async () => {
    const main = await mirror.ensure({ root, source: remote });
    const topic = await mirror.track({ root, source: remote, branch: "topic" });
    const tip = await commit("three");
    await push("HEAD:main");
    await loseAdmin(main.path);

    const result = await sync();

    expect(result.refreshFailures).toEqual([]);
    expect(result.stashed).toEqual([]);
    expect(result.updated).toEqual([
      expect.objectContaining({ path: main.path, branch: "main", behindCount: 1, relinked: true }),
    ]);
    expect(result.skipped).toEqual([
      expect.objectContaining({
        path: topic.path,
        branch: "topic",
        reason: "UP_TO_DATE",
        relinked: true,
      }),
    ]);
    expect(await head(main.path)).toBe(tip);
    expect(await run(topic.path, "branch", "--show-current")).toBe("topic");
    expect(formatMirrorSync(result).join("\n")).toContain("Git data rebuilt");
  }, 60_000);

  it("keeps local edits as a stash", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await fs.writeText(join(path, "app.txt"), "my edit");
    await fs.writeText(join(path, "notes.txt"), "my notes");
    await loseAdmin(path);

    const result = await sync();

    const [stash] = result.stashed;
    expect(await run(path, "show", `${stash!.stashSha}:app.txt`)).toBe("my edit");
    expect(await run(path, "show", `${stash!.stashSha}^3:notes.txt`)).toBe("my notes");
    expect(await fs.readText(join(path, "app.txt"))).toBe("two");
  }, 60_000);

  it("stashes only the local edits when the checkout is older than the local copy", async () => {
    await fs.writeText(join(seed, "other.txt"), "old");
    await commit("three");
    await push("HEAD:main");
    const { path } = await mirror.ensure({ root, source: remote });
    await fs.writeText(join(seed, "other.txt"), "new");
    await run(seed, "add", ".");
    await run(seed, "commit", "-m", "four");
    await push("HEAD:main");
    await git.fetchMirror({ mirrorPath: gitPoolPath({ root, source: remote }) });
    await fs.writeText(join(path, "app.txt"), "my edit");
    await loseAdmin(path);

    const result = await sync();

    const { stashSha } = result.stashed[0]!;
    expect(await run(path, "diff", "--name-only", `${stashSha}^`, stashSha)).toBe("app.txt");
    expect(await fs.readText(join(path, "other.txt"))).toBe("new");
  }, 60_000);

  it("relinks a checkout whose admin was already recreated for another branch", async () => {
    const main = await mirror.ensure({ root, source: remote });
    await loseAdmin(main.path);
    await mirror.track({ root, source: remote, branch: "topic" });

    const result = await sync();

    expect(result.skipped.map((item) => item.reason)).toEqual(["UP_TO_DATE", "UP_TO_DATE"]);
    expect(await run(main.path, "branch", "--show-current")).toBe("main");
  }, 60_000);

  it("touches nothing when the objects are gone too, or the folder names no branch", async () => {
    const { path } = await mirror.ensure({ root, source: remote, alias: "renamed" });
    await loseAdmin(path);
    const pointer = await fs.readText(join(path, ".git"));

    expect((await sync()).skipped).toEqual([
      expect.objectContaining({ path, code: "MIRROR_ADMIN_MISSING" }),
    ]);
    await rm(gitPoolPath({ root, source: remote }), { recursive: true, force: true });
    expect((await sync()).skipped).toEqual([
      expect.objectContaining({ path, code: "MIRROR_ADMIN_MISSING" }),
    ]);

    expect(await fs.readText(join(path, ".git"))).toBe(pointer);
    expect(await fs.readText(join(path, "app.txt"))).toBe("two");
  }, 60_000);
});

describe("mirror sync with nothing new", () => {
  /** The git subcommands a sync starts, fetches told apart by what they fetch into. */
  async function gitCallsOf(action: () => Promise<unknown>): Promise<string[]> {
    const spawn = spyOn(Bun, "spawn");
    try {
      await action();
      return spawn.mock.calls.map(([command]) => {
        const args = (command as unknown as string[]).filter((arg) => arg !== "--progress");
        const intoAdmin = args[2]?.includes("repos") ? "admin " : "";
        return intoAdmin + args[3];
      });
    } finally {
      spawn.mockRestore();
    }
  }

  it("asks the remote and reads the checkout, and nothing else", async () => {
    // Git escapes backslashes in its config, and dev leaves reading those to git.
    await mirror.ensure({ root, source: remote.replaceAll("\\", "/") });
    await sync();
    expect((await gitCallsOf(sync)).toSorted()).toEqual(["fetch", "status"]);
  }, 60_000);

  it("still updates when another command already fetched the news", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await sync();
    const tip = await commit("three");
    await push("HEAD:main");
    await git.fetchMirror({ mirrorPath: gitPoolPath({ root, source: remote }) });

    await sync();

    expect(await head(path)).toBe(tip);
  }, 60_000);

  it("tries again after a sync that could not bring the news to the mirror", async () => {
    const { path } = await mirror.ensure({ root, source: remote });
    await sync();
    const tip = await commit("three");
    await push("HEAD:main");
    const admin = (await git.worktreeAdminRepoPath(path))!;
    const blocker = join(admin, "refs", "remotes", "origin", "main.lock");
    await fs.writeText(blocker, "");
    expect((await sync()).refreshFailures).toHaveLength(1);
    await fs.removeFile(blocker);

    await sync();

    expect(await head(path)).toBe(tip);
  }, 60_000);
});
