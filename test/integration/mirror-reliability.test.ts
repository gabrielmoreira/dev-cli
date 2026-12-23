import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as fs from "../../src/fs.ts";
import * as git from "../../src/git.ts";
import * as mirror from "../../src/mirror.ts";
import { canonicalAdminRepoPath, gitPoolPath } from "../../src/paths.ts";

async function run(cwd: string, ...args: string[]): Promise<string> {
  const result = await git.runGit(args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

describe("mirror add and sync under interruption, races and moved branches", () => {
  let base: string;
  let remote: string;
  let seed: string;

  const newRoot = (name: string) => join(base, name);

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "dev-cli-mirror-rel-"));
    remote = join(base, "remote.git");
    seed = join(base, "seed");
    await run(base, "init", "--bare", "-b", "main", remote);
    await run(base, "clone", remote, seed);
    await run(seed, "config", "user.name", "Mirror Tester");
    await run(seed, "config", "user.email", "tester@example.com");
    await fs.writeText(join(seed, "one.txt"), "one");
    await run(seed, "add", ".");
    await run(seed, "commit", "-m", "one");
    await run(seed, "push", "origin", "HEAD:main", "HEAD:topic");
    await run(seed, "tag", "v1");
    await run(seed, "push", "origin", "v1");
  });

  afterAll(() =>
    rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {}),
  );

  it("leaves nothing that looks like a mirror when a clone is stopped", async () => {
    const root = newRoot("stopped");
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    try {
      const source = `http://127.0.0.1:${server.port}/team/repo.git`;
      await expect(git.ensureMirror({ root, source, timeoutMs: 2_000 })).rejects.toMatchObject({
        code: "TIMEOUT",
      });
      expect(await readdir(dirname(gitPoolPath({ root, source })))).toEqual([]);
    } finally {
      server.stop(true);
    }
  }, 15_000);

  it("gives a finished mirror to separate dev processes adding it at once", async () => {
    const root = newRoot("processes");
    const script = `import { ensure } from ${JSON.stringify(join(import.meta.dir, "../../src/mirror.ts"))};
const result = await ensure(${JSON.stringify({ root, source: remote })});
console.log(JSON.stringify(result));`;
    const file = join(base, "add.ts");
    await fs.writeText(file, script);
    const added = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const proc = Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
        const [out, err] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        expect(err).toBe("");
        return JSON.parse(out) as mirror.MirrorEnsureResult;
      }),
    );
    expect(added.filter((item) => item.created).length).toBe(1);
    expect(new Set(added.map((item) => item.commitSha)).size).toBe(1);
  }, 20_000);

  it("gives a finished mirror to everyone adding the same repository at once", async () => {
    const root = newRoot("together");
    const added = await Promise.all(
      Array.from({ length: 3 }, () => mirror.ensure({ root, source: remote })),
    );
    expect(added.map((item) => item.branch)).toEqual(["main", "main", "main"]);
    expect(added.filter((item) => item.created).length).toBe(1);
    expect(new Set(added.map((item) => item.commitSha)).size).toBe(1);
    expect(await fs.readText(join(added[0].path, "one.txt"))).toBe("one");
  });

  it("starts over from what a dev killed while cloning left behind", async () => {
    const root = newRoot("leftovers");
    const pool = gitPoolPath({ root, source: remote });
    await fs.writeText(join(`${pool}.partial`, "HEAD"), "ref: x\n");
    const dead = Bun.spawn([process.execPath, "-e", ""]);
    await dead.exited;
    const owner = { pid: dead.pid, hostname: hostname() };
    await fs.writeText(join(`${pool}.lock`, "owner"), JSON.stringify(owner));

    await mirror.ensure({ root, source: remote });

    expect(await readdir(dirname(pool))).toEqual([basename(pool)]);
    const synced = await mirror.sync({ root, refresh: true });
    expect(synced.refreshFailures).toEqual([]);
  });

  it("creates pool and admin with the settings later commands rely on", async () => {
    const root = newRoot("settings");
    const { sourceKey } = await mirror.ensure({ root, source: remote });
    const pool = gitPoolPath({ root, source: remote });
    const admin = canonicalAdminRepoPath({ root, sourceKey });
    expect(await run(pool, "config", "--get", "gc.auto")).toBe("0");
    expect(await run(pool, "config", "--get", "gc.pruneExpire")).toBe("never");
    expect(await run(pool, "config", "--get-all", "remote.origin.fetch")).toBe("+refs/*:refs/*");
    expect(await run(admin, "config", "--get", "remote.origin.url")).toBe(remote);
    expect(await run(admin, "config", "--get-all", "remote.origin.fetch")).toBe(
      "+refs/heads/*:refs/remotes/origin/*",
    );
    expect((await run(admin, "for-each-ref", "--format=%(refname)")).split(/\r?\n/)).toEqual([
      "refs/heads/main",
      "refs/heads/topic",
      "refs/remotes/origin/main",
      "refs/remotes/origin/topic",
      "refs/tags/v1",
    ]);
    expect(await fs.readText(join(admin, "objects", "info", "alternates"))).toContain(
      basename(pool),
    );
  });

  it("keeps syncing after a branch is replaced by a folder of branches", async () => {
    const root = newRoot("renamed");
    const { path, sourceKey } = await mirror.ensure({ root, source: remote });
    const admin = canonicalAdminRepoPath({ root, sourceKey });
    // A tag only this admin has is the user's: pruning must not take it.
    await run(admin, "tag", "mine", "main");

    await run(seed, "push", "origin", ":topic");
    await run(seed, "push", "origin", "HEAD:topic/next");
    await fs.writeText(join(seed, "two.txt"), "two");
    await run(seed, "add", ".");
    await run(seed, "commit", "-m", "two");
    await run(seed, "push", "origin", "HEAD:main");

    const synced = await mirror.sync({ root, refresh: true });
    expect(synced.refreshFailures).toEqual([]);
    expect(synced.updated.map((item) => item.path)).toEqual([path]);
    expect(await fs.readText(join(path, "two.txt"))).toBe("two");
    expect(await run(admin, "for-each-ref", "--format=%(refname)", "refs/remotes")).toBe(
      "refs/remotes/origin/main\nrefs/remotes/origin/topic/next",
    );
    expect(await run(admin, "tag", "--list", "mine")).toBe("mine");
  });
});
