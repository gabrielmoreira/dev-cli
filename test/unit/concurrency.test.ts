import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mirror from "../../src/mirror.ts";
import * as ws from "../../src/ws.ts";

let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dev-cli-concurrency-"));
  for (const owner of ["a", "b"]) {
    const path = join(root, "mirrors", "github.com", owner, "docs");
    await mkdir(path, { recursive: true });
    await writeFile(join(path, ".git"), "gitdir: elsewhere\n");
  }
  for (const name of ["one", "two", "three", "four"]) {
    const mounts = Array.from(
      { length: 6 },
      (_, index) =>
        `  - path: m${index}\n    source: https://example.org/${name}/r${index}.git\n    revision:\n      mode: track\n      branch: main\n`,
    ).join("");
    await mkdir(join(root, "ws", name), { recursive: true });
    await writeFile(
      join(root, "ws", name, "ws.md"),
      `---\nschemaVersion: 1\nname: ${name}\nmounts:\n${mounts}---\n`,
    );
  }
});

afterAll(() => rm(root, { recursive: true, force: true }));

it("shares one inspection limit between all workspaces", async () => {
  let running = 0;
  let peak = 0;
  let inspected = 0;
  const deps = {
    ...ws.defaultDeps,
    git: {
      ...ws.defaultDeps.git,
      inspectWorktree: async (path: string) => {
        inspected++;
        peak = Math.max(peak, ++running);
        await Bun.sleep(150);
        running--;
        return {
          path,
          exists: true,
          isGitWorktree: true,
          currentRevision: { branch: "main" },
          isDirty: false,
          modifiedFiles: 0,
          untrackedFiles: 0,
          aheadCount: 0,
          behindCount: 0,
        };
      },
    },
  };
  const result = await ws.statusAll({ root }, deps);
  expect(result.errors).toEqual([]);
  expect(inspected).toBe(24);
  expect(peak).toBe(mirror.INSPECT_CONCURRENCY);
});

it("starts nothing more after a task fails", async () => {
  const started: number[] = [];
  const run = mirror.mapWithConcurrency([0, 1, 2, 3, 4, 5], 2, async (item) => {
    started.push(item);
    await Bun.sleep(5);
    if (item === 0) throw new Error("offline");
  });
  await expect(run).rejects.toThrow("offline");
  await Bun.sleep(40);
  expect(started.length).toBeLessThan(5);
});

it("asks which mirror when a name matches several", async () => {
  await expect(mirror.findPath({ root, name: "docs" })).rejects.toMatchObject({
    code: "MIRROR_AMBIGUOUS",
    details: { candidates: ["github.com/a/docs", "github.com/b/docs"] },
  });
});

it("finds a mirror by the folders that tell it apart", async () => {
  const path = await mirror.findPath({ root, name: "b/docs" });
  expect(path.replaceAll("\\", "/")).toEndWith("/github.com/b/docs");
  await expect(mirror.findPath({ root, name: "ocs" })).rejects.toMatchObject({
    code: "MIRROR_NOT_FOUND",
  });
});
