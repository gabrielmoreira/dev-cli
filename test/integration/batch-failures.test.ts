import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import type { BatchError } from "../../src/failures";
import * as fs from "../../src/fs";
import { runGit, worktreeAdminRepoPath } from "../../src/git";
import * as mirror from "../../src/mirror";
import { gitPoolPath } from "../../src/paths";
import * as ws from "../../src/ws";

let base: string;
let root: string;

const remote = (name: string) => join(base, "remotes", `${name}.git`);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runGit(args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

async function push(name: string, content: string): Promise<string> {
  const seed = join(base, "seeds", name);
  await writeFile(join(seed, "app.txt"), content);
  await git(seed, "add", ".");
  await git(seed, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", content);
  await git(seed, "push", "-q", remote(name), "HEAD:main");
  return await git(seed, "rev-parse", "HEAD");
}

async function createRemote(name: string): Promise<void> {
  const seed = join(base, "seeds", name);
  await mkdir(seed, { recursive: true });
  await git(base, "init", "-q", "--bare", "-b", "main", remote(name));
  await git(seed, "init", "-q", "-b", "main");
  await push(name, "one");
}

async function cli(...argv: string[]): Promise<{ exit: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = spyOn(console, "log").mockImplementation((...line) => void out.push(line.join(" ")));
  const error = spyOn(console, "error").mockImplementation(
    (...line) => void err.push(line.join(" ")),
  );
  const warn = spyOn(console, "warn").mockImplementation(
    (...line) => void err.push(line.join(" ")),
  );
  // The JSON error envelope bypasses console.
  const write = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const exit = await runCli({
      argv: [...argv, "--root", root],
      cwd: root,
      env: process.env,
      isTTY: false,
    });
    return { exit, out: out.join("\n"), err: err.join("\n") };
  } finally {
    log.mockRestore();
    error.mockRestore();
    warn.mockRestore();
    write.mockRestore();
    process.exitCode = 0;
  }
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "dev-batch-"));
  root = join(base, "root");
  await mkdir(root);
  await writeFile(join(root, "dev.yaml"), "version: 1\n");
  for (const name of ["a", "b", "c"]) await createRemote(name);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
});

describe("ws update with a failing mount", () => {
  const mountAt = (name: string) => join(root, "ws", "task", name);

  beforeEach(async () => {
    await ws.init({ root, name: "task" });
    for (const name of ["a", "b", "c"])
      await ws.add({ root, workspaceName: "task", source: remote(name), path: name });
  });

  test("an unreachable repository does not hold back the others", async () => {
    const [a, c] = [await push("a", "two"), await push("c", "two")];
    const before = await git(mountAt("b"), "rev-parse", "HEAD");
    await fs.removeDir(remote("b"));

    const { exit, err } = await cli("ws", "update", "task", "--json");

    expect(await git(mountAt("a"), "rev-parse", "HEAD")).toBe(a);
    expect(await git(mountAt("c"), "rev-parse", "HEAD")).toBe(c);
    expect(await git(mountAt("b"), "rev-parse", "HEAD")).toBe(before);
    expect(exit).not.toBe(0);
    const { error } = JSON.parse(err);
    expect(error.message).toStartWith("b: ");
    expect(error.mounts).toEqual([
      expect.objectContaining({ path: "a", action: "fast_forward", newCommit: a }),
      expect.objectContaining({ path: "b", action: "failed" }),
      expect.objectContaining({ path: "c", action: "fast_forward", newCommit: c }),
    ]);
    expect(error.failures).toEqual([{ path: "b", code: error.code, message: expect.any(String) }]);
  });

  test("a stash conflict keeps its recovery and the later mounts still update", async () => {
    await push("a", "remote");
    const c = await push("c", "two");
    await writeFile(join(mountAt("a"), "app.txt"), "local");

    const { err } = await cli("ws", "update", "task", "--autostash", "--json");

    expect(await git(mountAt("c"), "rev-parse", "HEAD")).toBe(c);
    const { error } = JSON.parse(err);
    expect(error.code).toBe("STASH_RESTORE_FAILED");
    expect(error.recovery).toMatch(/^git stash apply [a-f0-9]{40}$/);
    expect(error.nextStep).toBe(error.recovery);
  });

  test("several failures are all named, and the text shows what did update", async () => {
    const c = await push("c", "two");
    await fs.removeDir(remote("a"));
    await fs.removeDir(remote("b"));

    const { exit, out, err } = await cli("ws", "update", "task");

    expect(exit).toBe(1);
    expect(await git(mountAt("c"), "rev-parse", "HEAD")).toBe(c);
    expect(out).toContain("✓ c: fast-forwarded");
    expect(out).toMatch(/✗ a: .+/);
    expect(out).toMatch(/✗ b: .+/);
    expect(err).toContain("2 of 3 failed");
  });

  test("a deleted mount whose repository is gone does not hold back the others", async () => {
    await runGit(["worktree", "remove", "--force", mountAt("a")], { cwd: mountAt("a") });
    await fs.removeDir(mountAt("a"));
    await fs.removeDir(remote("a"));
    const b = await push("b", "two");

    const { exit } = await cli("ws", "update", "task", "--json");

    expect(exit).not.toBe(0);
    expect(await git(mountAt("b"), "rev-parse", "HEAD")).toBe(b);
  });
});

describe("ws add with a failing repository", () => {
  test("mounts the others and names the one that failed", async () => {
    await ws.init({ root, name: "task" });

    const inputs = ["a", "missing", "c"].map((path) => ({
      root,
      workspaceName: "task",
      path,
      source: remote(path),
    }));
    const error = await ws.addAll(inputs).then(
      () => undefined,
      (reason: BatchError) => reason,
    );

    expect(fs.exists(join(root, "ws", "task", "a", "app.txt"))).toBe(true);
    expect(fs.exists(join(root, "ws", "task", "c", "app.txt"))).toBe(true);
    expect(error?.message).toStartWith("missing: ");
    expect(error?.details.mounts).toEqual([
      expect.objectContaining({ mountName: "a" }),
      expect.objectContaining({ mountName: "c" }),
    ]);
  });
});

describe("adding several repositories in one command", () => {
  const mounted = (name: string) => fs.exists(join(root, "ws", "task", name, "app.txt"));

  test("ws add mounts every repository given", async () => {
    await ws.init({ root, name: "task" });

    const { exit, out } = await cli(
      "ws",
      "add",
      remote("a"),
      remote("b"),
      remote("c"),
      "--ws",
      "task",
      "--json",
    );

    expect(exit).toBe(0);
    expect(["a", "b", "c"].map(mounted)).toEqual([true, true, true]);
    expect(JSON.parse(out).map((mount: { mountName: string }) => mount.mountName)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  test("ws add names an unknown repository and still mounts the others", async () => {
    await ws.init({ root, name: "task" });

    const { exit, err } = await cli(
      "ws",
      "add",
      remote("a"),
      "no-such-name",
      remote("c"),
      "--ws",
      "task",
      "--json",
    );

    expect(exit).toBe(2);
    expect([mounted("a"), mounted("c")]).toEqual([true, true]);
    const { error } = JSON.parse(err);
    expect(error.code).toBe("SOURCE_NOT_FOUND");
    expect(error.failures).toEqual([
      { path: "no-such-name", code: "SOURCE_NOT_FOUND", message: expect.any(String) },
    ]);
  });

  test("ws add takes the same repository twice as one", async () => {
    await ws.init({ root, name: "task" });
    const { exit, out } = await cli(
      "ws",
      "add",
      remote("a"),
      remote("a"),
      "--ws",
      "task",
      "--json",
    );
    expect(exit).toBe(0);
    expect(JSON.parse(out).mountName).toBe("a");
  });

  test("ws add of several still restores the lost objects of a mount already there", async () => {
    await ws.init({ root, name: "task" });
    await ws.add({ root, workspaceName: "task", source: remote("a"), path: "a" });
    const pool = gitPoolPath({ root, source: remote("a") });
    const mount = join(root, "ws", "task", "a");
    await fs.removeDir((await worktreeAdminRepoPath(mount))!);
    await fs.removeDir(pool);

    const { exit } = await cli("ws", "add", remote("b"), remote("c"), "--ws", "task", "--json");

    expect(exit).toBe(0);
    expect(fs.exists(pool)).toBe(true);
    expect(await git(mount, "status", "--porcelain")).toBe("");
  });

  test("ws add keeps the first of two repositories that want the same folder", async () => {
    await ws.init({ root, name: "task" });
    const twin = join(base, "other", "a.git");
    await git(base, "clone", "-q", "--bare", remote("a"), twin);

    const { exit, err } = await cli("ws", "add", remote("a"), twin, "--ws", "task", "--json");

    expect(exit).not.toBe(0);
    expect(JSON.parse(err).error.mounts).toEqual([expect.objectContaining({ mountName: "a" })]);
    expect(await git(join(root, "ws", "task", "a"), "remote", "get-url", "origin")).toBe(
      remote("a"),
    );
  });

  test("ws add refuses a flag meant for one repository before adding any", async () => {
    await ws.init({ root, name: "task" });
    const { exit, err } = await cli(
      "ws",
      "add",
      remote("a"),
      remote("b"),
      "--path",
      "x",
      "--ws",
      "task",
      "--json",
    );
    expect(exit).toBe(2);
    expect(JSON.parse(err).error.code).toBe("CONFLICTING_OPTIONS");
    expect([mounted("a"), mounted("x")]).toEqual([false, false]);
  });

  test("mirror add mirrors the others when one cannot be cloned", async () => {
    const { exit, err } = await cli(
      "mirror",
      "add",
      remote("a"),
      remote("missing"),
      remote("c"),
      "--json",
    );

    expect(exit).not.toBe(0);
    const { error } = JSON.parse(err);
    expect(error.failures).toHaveLength(1);
    expect(error.failures[0].path).toContain("missing");
    const added = error.mirrors.map((item: { path: string }) => item.path);
    expect(added).toHaveLength(2);
    expect(added.every((path: string) => fs.exists(join(path, "app.txt")))).toBe(true);
    const listed = JSON.parse((await cli("mirror", "ls", "--json")).out);
    expect(listed.map((item: { name: string }) => item.name)).toEqual(["a", "c"]);
  });
});

describe("reading state when one repository is broken", () => {
  test("mirror ls shows the others and what is wrong with that one", async () => {
    const paths: Record<string, string> = {};
    for (const name of ["a", "b"])
      paths[name] = (await mirror.ensure({ root, source: remote(name) })).path;
    const gitdir = (await fs.readText(join(paths.b!, ".git"))).replace("gitdir:", "").trim();
    await fs.writeText(join(gitdir, "index"), "not an index");

    const { exit, out } = await cli("mirror", "ls", "--json");

    expect(exit).toBe(0);
    const [a, b] = JSON.parse(out);
    expect(a).toMatchObject({ name: "a", branch: "main", isClean: true });
    expect(a.error).toBeUndefined();
    expect(b).toMatchObject({ name: "b", isClean: false, error: { code: expect.any(String) } });
    expect((await cli("mirror", "ls")).out).toMatch(/b[^\n]*unreadable/);
  });

  test("a checkout git cannot read is never removed as clean", async () => {
    await git(join(base, "seeds", "a"), "push", "-q", remote("a"), "HEAD:dev");
    const { path } = await mirror.track({ root, source: remote("a"), branch: "dev" });
    const gitdir = (await fs.readText(join(path, ".git"))).replace("gitdir:", "").trim();
    await fs.writeText(join(gitdir, "index"), "not an index");
    await writeFile(join(path, "app.txt"), "local");

    const removed = mirror.untrack({ root, source: remote("a"), branch: "dev" });

    expect(
      await removed.then(
        () => undefined,
        (error) => error.code,
      ),
    ).toBe("DIRTY_WORKTREE");
    expect(await fs.readText(join(path, "app.txt"))).toBe("local");
  });

  test("ws status --refresh compares every mount and names the remote it could not fetch", async () => {
    await ws.init({ root, name: "task" });
    for (const name of ["a", "b"])
      await ws.add({ root, workspaceName: "task", source: remote(name), path: name });
    await push("a", "two");
    await fs.removeDir(remote("b"));

    const { exit, out } = await cli("ws", "status", "task", "--refresh", "--json");

    expect(exit).toBe(0);
    const status = JSON.parse(out);
    expect(status.mounts.map((mount: { path: string }) => mount.path)).toEqual(["a", "b"]);
    expect(status.mounts[0].observed.behindCount).toBe(1);
    expect(status.refreshFailures).toEqual([
      { source: remote("b"), code: "NOT_FOUND", message: expect.any(String) },
    ]);
    const text = await cli("ws", "status", "task", "--refresh");
    expect(text.out + text.err).toMatch(/could not fetch .*b\.git/);
    const all = await cli("ws", "status", "--all", "--refresh");
    expect(all.out + all.err).toMatch(/task: could not fetch .*b\.git/);
  });
});

describe("mirror sync with a failing mirror", () => {
  test("updates the others, prints the whole result and exits 1", async () => {
    for (const name of ["a", "b"]) await mirror.ensure({ root, source: remote(name) });
    await push("a", "two");
    await fs.removeDir(remote("b"));

    const { exit, out } = await cli("mirror", "sync", "--json");

    const result = JSON.parse(out);
    expect(result.updated).toHaveLength(1);
    expect(result.refreshFailures).toHaveLength(1);
    expect(exit).toBe(1);
  });

  test("a mirror already up to date is not a failure", async () => {
    await mirror.ensure({ root, source: remote("a") });
    expect((await cli("mirror", "sync", "--json")).exit).toBe(0);
  });
});
