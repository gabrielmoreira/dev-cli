import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ws from "../../src/ws.ts";

let root: string;
let home: string;
const cliPath = join(process.cwd(), "src", "cli.ts");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dev-cli-snapshot-"));
  home = await mkdtemp(join(tmpdir(), "dev-cli-snapshot-home-"));
  await writeFile(
    join(home, ".dev.toml"),
    `[roots.work]\npath = ${JSON.stringify(root.replace(/\\/g, "/"))}\n`,
  );
  await ws.init({ root, name: "alpha", description: "A" });
  await mkdir(join(root, "ws", "broken"), { recursive: true });
  await writeFile(join(root, "ws", "broken", "ws.md"), "---\nmounts: [\n---\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

async function dev(...args: string[]) {
  const proc = Bun.spawn(["bun", "run", cliPath, ...args, "--root", root, "--json"], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

it("answers every section with the shapes of the commands it replaces", async () => {
  const result = await dev("snapshot");

  expect(result.exitCode).toBe(0);
  const data = JSON.parse(result.stdout);
  expect(data).toMatchObject({ schemaVersion: 1, root: { path: root, source: "flag" } });
  expect(data.roots).toEqual([
    { alias: "work", path: root.replace(/\\/g, "/"), isDefault: false, isActive: true },
  ]);
  expect(data.workspaces).toEqual(JSON.parse((await dev("ws", "ls")).stdout));
  expect(data.mirrors).toEqual([]);
  expect(data.status).toEqual(
    JSON.parse((await dev("ws", "status", "--all", "--offline")).stdout).status,
  );
  // A broken workspace is reported once, beside the readable one.
  expect(data.errors).toEqual([
    expect.objectContaining({ section: "status", workspace: "broken" }),
  ]);
});

it("reads only the sections asked for", async () => {
  const data = JSON.parse((await dev("snapshot", "--sections", "roots,workspaces")).stdout);

  expect(Object.keys(data).sort()).toEqual(
    ["devVersion", "errors", "root", "roots", "schemaVersion", "workspaces"].sort(),
  );
});

it("rejects an unknown section", async () => {
  const result = await dev("snapshot", "--sections", "roots,bogus");

  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stderr || result.stdout).error.code).toBe("INVALID_ARGUMENT");
});

it("keeps the other sections when one fails", async () => {
  const registry = join(home, ".dev.toml");
  const original = await Bun.file(registry).text();
  await writeFile(registry, "[roots.work\n");
  try {
    const result = await dev("snapshot");

    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.stdout);
    expect(data.roots).toBeUndefined();
    expect(data.workspaces.map((item: { name: string }) => item.name)).toContain("alpha");
    expect(data.errors).toContainEqual(
      expect.objectContaining({ section: "roots", code: "INVALID_GLOBAL_TOML" }),
    );
  } finally {
    await writeFile(registry, original);
  }
});

it("lists the features a tool can rely on, with no root needed", async () => {
  const proc = Bun.spawn(["bun", "run", cliPath, "capabilities", "--json"], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: "pipe",
  });

  expect(await proc.exited).toBe(0);
  const data = JSON.parse(await new Response(proc.stdout).text());
  expect(data).toMatchObject({ schemaVersion: 1, snapshot: { schemaVersion: 1 } });
  expect(data.features).toEqual(expect.arrayContaining(["snapshot", "ws-touch", "launchers"]));
  expect(data.launchers).toEqual(["terminal", "tern", "herdr"]);
});
