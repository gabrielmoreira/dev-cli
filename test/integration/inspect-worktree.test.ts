import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "../../src/fs.ts";
import * as git from "../../src/git.ts";

async function run(cwd: string, ...args: string[]): Promise<string> {
  const result = await git.runGit(args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

async function commit(cwd: string, file: string): Promise<void> {
  await fs.writeText(join(cwd, file), file);
  await run(cwd, "add", ".");
  await run(cwd, "commit", "-m", file);
}

describe("inspectWorktree rules", () => {
  let base: string;
  let remote: string;

  async function clone(name: string): Promise<string> {
    const path = join(base, name);
    await run(base, "clone", remote, path);
    await run(path, "config", "user.name", "Inspect Tester");
    await run(path, "config", "user.email", "tester@example.com");
    return path;
  }

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "dev-cli-inspect-"));
    remote = join(base, "remote.git");
    await run(base, "init", "--bare", "-b", "main", remote);
    const seed = await clone("seed");
    await commit(seed, "one.txt");
    await commit(seed, "two.txt");
    await run(seed, "push", "origin", "HEAD:main");
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => {},
    );
  });

  it("reports a status that timed out instead of a clean checkout", async () => {
    const path = await clone("slow");
    await fs.writeText(join(path, "changed.txt"), "changed");
    await expect(git.inspectWorktree(path, { timeoutMs: 1 })).rejects.toMatchObject({
      code: "TIMEOUT",
    });
  });

  it("reports branch, commit and both directions against the upstream", async () => {
    const path = await clone("upstream");
    await run(path, "reset", "--hard", "HEAD~1");
    await commit(path, "local.txt");
    // A repository may turn the ahead/behind header off; the counts must not depend on it.
    await run(path, "config", "status.aheadBehind", "false");

    const observed = await git.inspectWorktree(path);

    expect(observed.currentRevision.branch).toBe("main");
    expect(observed.currentRevision.commitSha).toBe(await run(path, "rev-parse", "HEAD"));
    expect(observed.aheadCount).toBe(1);
    expect(observed.behindCount).toBe(1);
    expect(observed.isDirty).toBe(false);
  });

  it("counts modified and untracked files, including spaces and non-ASCII names", async () => {
    const path = await clone("dirty");
    await fs.writeText(join(path, "one.txt"), "changed");
    await run(path, "mv", "two.txt", "dois arquivos.txt");
    await fs.writeText(join(path, "novo ficheiro ção.txt"), "new");
    await fs.writeText(join(path, "outro arquivo.txt"), "new");

    const observed = await git.inspectWorktree(path);

    expect(observed.modifiedFiles).toBe(2);
    expect(observed.untrackedFiles).toBe(2);
    expect(observed.isDirty).toBe(true);
  });

  it("compares with origin/<branch> when there is no upstream", async () => {
    const path = await clone("no-upstream");
    await run(path, "branch", "--unset-upstream");
    await commit(path, "local.txt");

    const observed = await git.inspectWorktree(path);

    expect(observed.aheadCount).toBe(1);
    expect(observed.behindCount).toBe(0);
  });

  it("counts commits no remote has for a local-only branch", async () => {
    const path = await clone("local-only");
    await run(path, "checkout", "-b", "feature/local");
    await commit(path, "local.txt");

    const observed = await git.inspectWorktree(path);

    expect(observed.currentRevision.branch).toBe("feature/local");
    expect(observed.aheadCount).toBe(1);
  });

  it("falls back when the configured upstream ref is gone", async () => {
    const path = await clone("gone");
    await run(path, "checkout", "-b", "feature/gone");
    await run(path, "push", "-u", "origin", "feature/gone");
    await run(path, "push", "origin", "--delete", "feature/gone");
    await commit(path, "local.txt");

    const observed = await git.inspectWorktree(path);

    expect(observed.aheadCount).toBe(1);
    expect(observed.behindCount).toBe(0);
  });

  it("counts commits nothing else reaches on a detached HEAD", async () => {
    const path = await clone("detached");
    await run(path, "checkout", "--detach");
    await commit(path, "local.txt");

    const observed = await git.inspectWorktree(path);

    expect(observed.currentRevision.branch).toBeUndefined();
    expect(observed.currentRevision.commitSha).toBe(await run(path, "rev-parse", "HEAD"));
    expect(observed.aheadCount).toBe(1);
  });

  it("reads an empty repository", async () => {
    const path = join(base, "empty");
    await run(base, "init", "-b", "main", path);

    const observed = await git.inspectWorktree(path);

    expect(observed.currentRevision.branch).toBe("main");
    expect(observed.currentRevision.commitSha).toBeUndefined();
    expect(observed.aheadCount).toBe(0);
    expect(observed.isDirty).toBe(false);
  });

  it("names the tag only for callers that ask", async () => {
    const path = await clone("tagged");
    await run(path, "tag", "v1.0.0");

    expect((await git.inspectWorktree(path)).currentRevision.tag).toBeUndefined();
    expect((await git.inspectWorktree(path, { describeTag: true })).currentRevision.tag).toBe(
      "v1.0.0",
    );
  });
});
