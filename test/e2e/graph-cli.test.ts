import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as git from "../../src/git.ts";

/** Stands in for graphify: logs each call and leaves graph.json in GRAPHIFY_OUT. */
const FAKE_GRAPHIFY = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(process.env.GRAPH_CALLS, JSON.stringify(args) + "\\n");
if (process.env.GRAPH_FAIL) { console.error("boom"); process.exit(1); }
if (args[0] === "query") {
  if (args[1] === "nothing") process.exit(4);
  console.log("NODE found");
} else {
  mkdirSync(process.env.GRAPHIFY_OUT, { recursive: true });
  writeFileSync(join(process.env.GRAPHIFY_OUT, "graph.json"), "{}");
}
`;

describe("dev graph and automatic code maps", () => {
  const cliPath = join(process.cwd(), "src", "cli.ts");
  let temp: string;
  let remote: string;
  let root: string;
  let home: string;
  let graphifySetting: string;
  let callsFile: string;
  let env: Record<string, string>;

  async function dev(args: string[], extraEnv: Record<string, string> = {}, cwd = root) {
    const proc = Bun.spawn(["bun", "run", cliPath, ...args], {
      cwd,
      env: { ...env, ...extraEnv },
      stdin: "ignore",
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

  async function calls(): Promise<string[][]> {
    if (!existsSync(callsFile)) return [];
    return (await readFile(callsFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
  }

  const workspace = (name: string, ...rest: string[]) => join(root, "ws", name, ...rest);

  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), "dev-cli-graph-"));
    remote = join(temp, "api.git");
    await git.runGit(["init", "--bare", "-b", "main", remote], { cwd: temp });
    const seed = join(temp, "seed");
    await mkdir(seed);
    await git.runGit(["init", "-b", "main"], { cwd: seed });
    await git.runGit(["config", "user.name", "Test Agent"], { cwd: seed });
    await git.runGit(["config", "user.email", "agent@example.com"], { cwd: seed });
    await writeFile(join(seed, "a.ts"), "export const a = 1;\n");
    await git.runGit(["add", "."], { cwd: seed });
    await git.runGit(["commit", "-m", "seed"], { cwd: seed });
    await git.runGit(["push", remote, "main"], { cwd: seed });
    await writeFile(join(temp, "graphify.ts"), FAKE_GRAPHIFY);
  });

  afterAll(async () => {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => {},
    );
  });

  beforeEach(async () => {
    const area = await mkdtemp(join(temp, "case-"));
    root = join(area, "root");
    home = join(area, "home");
    callsFile = join(area, "calls.jsonl");
    await mkdir(root);
    await mkdir(home);
    const command = `bun ${join(temp, "graphify.ts").replaceAll("\\", "/")}`;
    graphifySetting = `plugins:\n  graphify:\n    command: ${JSON.stringify(command)} # mine\n`;
    await writeFile(join(root, "dev.yaml"), `version: 1\n${graphifySetting}`);
    env = {
      ...(process.env as Record<string, string>),
      HOME: home,
      USERPROFILE: home,
      GRAPH_CALLS: callsFile,
    };
  });

  it("does nothing until it is enabled, then maps, asks and cleans up", async () => {
    expect((await dev(["ws", "init", "before"])).exitCode).toBe(0);
    expect((await dev(["ws", "add", remote, "--ws", "before"])).exitCode).toBe(0);
    expect(await calls()).toEqual([]);
    expect(await readFile(workspace("before", "ws.md"), "utf8")).not.toContain("dev graph");

    const enabled = await dev(["graph", "enable", "-g", "--json"]);
    expect(JSON.parse(enabled.stdout)).toMatchObject({ enabled: true });

    const init = await dev(["ws", "init", remote, "--name", "task", "--json"]);
    expect(init.exitCode, init.stderr).toBe(0);
    expect(JSON.parse(init.stdout)).toMatchObject({ name: "task", created: true });
    expect(await calls()).toEqual([["extract", workspace("task", "api"), "--code-only"]]);
    expect(await readFile(workspace("task", "ws.md"), "utf8")).toContain("dev graph query");

    const map = workspace("task", ".local", "graphify", "api", "graph.json");
    expect(existsSync(map)).toBe(true);
    const asked = await dev(
      ["graph", "query", "who", "calls", "a", "--json", "--", "--budget", "500"],
      {},
      workspace("task", "api"),
    );
    expect(JSON.parse(asked.stdout)).toEqual({
      workspace: "task",
      question: "who calls a",
      repositories: [{ mount: "api", status: "answered", answer: "NODE found" }],
    });
    expect((await calls()).slice(1)).toEqual([
      ["update", workspace("task", "api")],
      [
        "query",
        "who calls a",
        "--depth",
        "1",
        "--budget",
        "8000",
        "--budget",
        "500",
        "--graph",
        map,
      ],
    ]);
    const none = await dev(["graph", "query", "nothing", "--ws", "task"]);
    expect(none).toMatchObject({ exitCode: 0, stdout: "○ api: nothing matched\n" });

    expect((await dev(["ws", "remove", "api", "--ws", "task", "--yes"])).exitCode).toBe(0);
    expect(existsSync(map)).toBe(false);

    expect((await dev(["graph", "disable", "--global"])).exitCode).toBe(0);
    const before = (await calls()).length;
    expect((await dev(["ws", "init", remote, "--name", "after"])).exitCode).toBe(0);
    expect(await calls()).toHaveLength(before);
  }, 120_000);

  it("switches the current workspace by default and the root with -g", async () => {
    const rootFile = join(root, "dev.yaml");
    const rootBefore = await readFile(rootFile, "utf8");
    for (const name of ["one", "two"]) expect((await dev(["ws", "init", name])).exitCode).toBe(0);

    const here = await dev(["graph", "enable", "--json"], {}, workspace("one"));
    expect(JSON.parse(here.stdout)).toEqual({
      enabled: true,
      scope: "workspace",
      workspace: "one",
      path: workspace("one", "ws.md"),
    });
    expect(await readFile(workspace("one", "ws.md"), "utf8")).toContain("graphify: true");
    expect(await readFile(workspace("two", "ws.md"), "utf8")).not.toContain("graphify:");
    expect(await readFile(rootFile, "utf8")).toBe(rootBefore);

    await dev(["graph", "disable", "--ws", "two"]);
    expect(await readFile(workspace("two", "ws.md"), "utf8")).toContain("graphify: false");

    const everywhere = await dev(["graph", "enable", "-g", "--json"], {}, workspace("two"));
    expect(JSON.parse(everywhere.stdout)).toEqual({ enabled: true, scope: "root", path: rootFile });
    expect(await readFile(rootFile, "utf8")).toBe(`${rootBefore}    enabled: true\n`);
    expect(await readFile(workspace("two", "ws.md"), "utf8")).toContain("graphify: false");
    expect(existsSync(join(home, ".dev.toml"))).toBe(false);

    const both = await dev(["graph", "enable", "-g", "--ws", "one", "--json"]);
    expect(both.exitCode).toBe(2);
    expect(both.stdout + both.stderr).toContain("CONFLICTING_OPTIONS");
  }, 60_000);

  it("outside a workspace asks for one or for -g, and changes nothing", async () => {
    const before = await readFile(join(root, "dev.yaml"), "utf8");
    const result = await dev(["graph", "enable"]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("-g");
    expect(await readFile(join(root, "dev.yaml"), "utf8")).toBe(before);
  }, 30_000);

  it("does not create a dev.yaml for -g when there is no root", async () => {
    await rm(join(root, "dev.yaml"));
    const result = await dev(["graph", "enable", "-g", "--root", root]);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("dev init");
    expect(existsSync(join(root, "dev.yaml"))).toBe(false);
  }, 30_000);

  it("lets a workset and --no-graphify differ from the root", async () => {
    await writeFile(
      join(root, "dev.yaml"),
      `version: 1\n${graphifySetting}    enabled: true\nworksets:\n  quiet:\n    graphify: false\n    members:\n      - source: ${JSON.stringify(remote.replaceAll("\\", "/"))}\n`,
    );
    const init = await dev(["ws", "init", "--workset", "quiet"]);
    expect(init.exitCode, init.stderr).toBe(0);
    expect((await dev(["ws", "init", remote, "--name", "mine", "--no-graphify"])).exitCode).toBe(0);
    for (const name of ["quiet", "mine"])
      expect(await readFile(workspace(name, "ws.md"), "utf8")).toContain("graphify: false");
    expect(await calls()).toEqual([]);
  }, 60_000);

  it("creates the workspace even when graphify fails or is missing", async () => {
    await dev(["graph", "enable", "-g"]);
    const failed = await dev(["ws", "init", remote, "--name", "one"], { GRAPH_FAIL: "1" });
    expect(failed.exitCode).toBe(0);
    expect(failed.stderr).toContain("No code map for 'api': boom");
    expect(existsSync(workspace("one", "api", "a.ts"))).toBe(true);

    await writeFile(
      join(root, "dev.yaml"),
      "version: 1\nplugins:\n  graphify:\n    enabled: true\n    command: graphify-is-not-here\n",
    );
    const missing = await dev(["ws", "init", remote, "--name", "two"]);
    expect(missing.exitCode).toBe(0);
    expect(missing.stderr).toContain("mise use -g pipx:graphifyy");

    const sync = await dev(["graph", "sync", "--ws", "two", "--json"]);
    expect(sync.exitCode).toBe(4);
    expect(sync.stdout + sync.stderr).toContain("GRAPHIFY_NOT_FOUND");
  }, 60_000);
});
