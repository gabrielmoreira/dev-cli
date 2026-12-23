import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ws from "../../src/ws.ts";

// The read commands the Tern plugin (dev-tern-plugin) parses. Under --json stdout carries one
// JSON document and nothing else, and the fields the plugin reads stay where it reads them.
let root: string;
let home: string;
const cliPath = join(process.cwd(), "src", "cli.ts");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dev-cli-contract-"));
  home = await mkdtemp(join(tmpdir(), "dev-cli-contract-home-"));
  await writeFile(
    join(home, ".dev.toml"),
    `[roots.work]\npath = ${JSON.stringify(root.replace(/\\/g, "/"))}\n`,
  );
  await writeFile(join(root, "dev.yaml"), "version: 1\n");
  await ws.init({ root, name: "alpha", description: "A" });
  // One real mount, so mount, mirror and status fields appear instead of empty lists.
  const seed = join(home, "seed");
  const remote = join(home, "core.git");
  const git = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const command of [
    ["git", "init", "-b", "main", seed],
    [
      "git",
      "-C",
      seed,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.org",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    ["git", "clone", "--bare", seed, remote],
  ])
    expect(await Bun.spawn(command, { env: git, stdout: "ignore", stderr: "ignore" }).exited).toBe(
      0,
    );
  expect((await dev(["ws", "add", remote, "--ws", "alpha", "--branch", "main"])).exitCode).toBe(0);
  expect((await dev(["mirror", "add", remote])).exitCode).toBe(0);
  expect((await dev(["label", "add", "team", "core", "--yes"])).exitCode).toBe(0);
  expect((await dev(["workset", "create", "pair", "core", "--yes"])).exitCode).toBe(0);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

async function dev(args: string[]) {
  const proc = Bun.spawn(["bun", "run", cliPath, ...args, "--root", root, "--json"], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      NO_COLOR: "1",
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) console.error(args.join(" "), stderr);
  return { stdout, exitCode };
}

function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length > 0 ? [shape(value[0])] : [];
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, shape(item)]),
    );
  return typeof value;
}

const commands: string[][] = [
  ["current"],
  ["ls"],
  ["label", "list"],
  ["mirror", "ls"],
  ["workset", "list"],
  ["sync", "inventory", "--offline"],
  ["ws", "status", "alpha", "--offline"],
  ["capabilities"],
  ["snapshot"],
  ["ws", "files", "alpha"],
  ["ws", "show", "alpha"],
  ["mirror", "files", "core"],
];

it.each(commands.map((args) => [args.join(" "), args] as const))(
  "dev %s --json prints one JSON document in the shape the plugin reads",
  async (_name, args) => {
    const result = await dev(args);

    expect(result.exitCode).toBe(0);
    expect(shape(JSON.parse(result.stdout))).toMatchSnapshot();
  },
);

it("names a mirror that does not exist", async () => {
  const proc = Bun.spawn(
    ["bun", "run", cliPath, "mirror", "files", "ghost", "--root", root, "--json"],
    {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);

  expect(exitCode).toBe(1);
  expect(JSON.parse(stderr).error).toMatchObject({
    code: "MIRROR_NOT_FOUND",
    candidates: ["core"],
  });
});
