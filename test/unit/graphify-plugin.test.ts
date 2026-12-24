import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { resolveConfig } from "../../src/config.ts";
import { parseWorkspace, serializeWorkspace } from "../../src/manifest.ts";
import type { PluginBase } from "../../src/plugins/index.ts";
import {
  askWorkspace,
  createGraphifyPlugin,
  mapDir,
  graphifySettings,
  syncWorkspace,
} from "../../src/plugins/graphify.ts";
import type { ShellExecResult } from "../../src/shell.ts";
import { planDuplication } from "../../src/ws.ts";

const ok = (stdout = ""): ShellExecResult => ({ stdout, stderr: "", exitCode: 0 });

describe("graphify settings", () => {
  const root = (
    graphify?: Record<string, unknown>,
  ): { plugins: Record<string, Record<string, unknown>> } => ({
    plugins: graphify ? { graphify } : {},
  });

  it("is off until something turns it on, and the workspace wins over the root", () => {
    expect(graphifySettings(root())).toEqual({ enabled: false, command: ["graphify"] });
    expect(graphifySettings(root({ enabled: true })).enabled).toBe(true);
    expect(graphifySettings(root({ enabled: true }), false).enabled).toBe(false);
    expect(graphifySettings(root({ enabled: false }), true).enabled).toBe(true);
  });

  it("splits a command with leading arguments", () => {
    expect(graphifySettings(root({ command: "mise exec -- graphify" })).command).toEqual([
      "mise",
      "exec",
      "--",
      "graphify",
    ]);
  });

  it("refuses a value that is not true or false", () => {
    expect(() => graphifySettings(root({ enabled: "yes" }))).toThrow(/enabled/);
  });

  it("survives a rewrite of ws.md and is copied to a duplicate", () => {
    const manifest = {
      version: 1,
      name: "task",
      created_at: "2026-01-01T00:00:00.000Z",
      graphify: false,
      mounts: [],
    };
    const reread = parseWorkspace(serializeWorkspace(manifest)).manifest;
    expect(reread.graphify).toBe(false);
    expect(planDuplication(reread, "copy").graphify).toBe(false);
  });
});

describe("graphify maps", () => {
  let root: string;
  let workspacePath: string;
  let calls: Array<{
    bin: string;
    args: string[];
    env: Record<string, string>;
    timeoutMs?: number;
  }>;
  let warnings: string[];
  let answer: (args: string[], out: string) => ShellExecResult;
  let base: PluginBase;

  /** Behaves like graphify 0.9: extract and update leave graph.json in GRAPHIFY_OUT. */
  const working = (args: string[], out: string): ShellExecResult => {
    if (args[0] === "query") return ok(`NODE\r\nfrom ${basename(dirname(args.at(-1)!))}`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "graph.json"), "{}");
    return ok();
  };

  function writeManifest(paths: string[], extra = "") {
    const mounts = paths
      .map(
        (path) =>
          `  - path: ${path}\n    source: https://example.com/${path}\n    revision: {mode: track, branch: main}\n`,
      )
      .join("");
    writeFileSync(
      join(workspacePath, "ws.md"),
      `---\nversion: 1\nname: task\n${extra}mounts:${mounts ? `\n${mounts}` : " []\n"}---\n\nbody\n`,
    );
  }

  function configure(devYaml: string) {
    writeFileSync(join(root, "dev.yaml"), devYaml);
    base = { ...base, config: resolveConfig({ rootFlag: root, cwd: root, env: {} }) };
  }

  const hook = () =>
    createGraphifyPlugin(base).hooks!["workspace:mounts:after"]!(base, {
      root,
      workspace: "task",
      path: workspacePath,
    });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dev-cli-graphify-"));
    workspacePath = join(root, "ws", "task");
    for (const mount of ["api", "web"]) mkdirSync(join(workspacePath, mount), { recursive: true });
    calls = [];
    warnings = [];
    answer = working;
    base = {
      root,
      ui: { info: () => {}, warn: (line: string) => warnings.push(line) },
      shell: {
        runCommand: async (
          bin: string,
          args: string[],
          options: { env: Record<string, string>; timeoutMs?: number },
        ) => {
          calls.push({ bin, args, env: options.env, timeoutMs: options.timeoutMs });
          return answer(args, options.env.GRAPHIFY_OUT ?? "");
        },
      },
    } as unknown as PluginBase;
    configure("version: 1\n");
    writeManifest(["api", "web"]);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("does nothing when a workspace changes and the plugin is off", async () => {
    await hook();
    expect(calls).toEqual([]);
    expect(existsSync(join(workspacePath, ".local", "graphify"))).toBe(false);
  });

  it("maps every repository into .local when the root turns it on", async () => {
    configure("version: 1\nplugins:\n  graphify:\n    enabled: true\n");
    await hook();
    expect(calls.map((call) => call.args)).toContainEqual([
      "extract",
      join(workspacePath, "api"),
      "--code-only",
    ]);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.env.GRAPHIFY_BACKEND).toBe("none");
      expect(call.env.GRAPHIFY_OUT).toStartWith(join(workspacePath, ".local", "graphify"));
      expect(call.timeoutMs).toBeGreaterThan(0);
    }
  });

  it("obeys a workspace that opted out", async () => {
    configure("version: 1\nplugins:\n  graphify:\n    enabled: true\n");
    writeManifest(["api"], "graphify: false\n");
    await hook();
    expect(calls).toEqual([]);
  });

  it("warns instead of failing when graphify is not installed", async () => {
    configure("version: 1\nplugins:\n  graphify:\n    enabled: true\n");
    answer = () => ({ stdout: "", stderr: "not found", exitCode: 1, errorCode: "ENOENT" });
    await hook();
    expect(warnings.join("\n")).toContain("graphify");
    expect(warnings).toHaveLength(1);
  });

  it("updates an existing map and drops the map of a removed repository", async () => {
    await syncWorkspace(base, ["graphify"], workspacePath);
    calls = [];
    writeManifest(["api"]);
    await syncWorkspace(base, ["graphify"], workspacePath);
    expect(calls.map((call) => call.args)).toEqual([["update", join(workspacePath, "api")]]);
    expect(existsSync(mapDir(workspacePath, "api"))).toBe(true);
    expect(existsSync(mapDir(workspacePath, "web"))).toBe(false);
  });

  it("keeps files it did not make when it clears old maps", async () => {
    const notes = join(workspacePath, ".local", "graphify", "my-notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, "a.md"), "mine");
    await syncWorkspace(base, ["graphify"], workspacePath);
    expect(existsSync(join(notes, "a.md"))).toBe(true);
  });

  it("reports a repository without code as such, not as a failure", async () => {
    answer = (args, out) =>
      args[1] === join(workspacePath, "web")
        ? { stdout: "", stderr: "[graphify extract] graph is empty — no nodes", exitCode: 1 }
        : working(args, out);
    expect(await syncWorkspace(base, ["graphify"], workspacePath)).toEqual([
      { mount: "api", status: "ready" },
      { mount: "web", status: "no_code" },
    ]);
  });

  it("keeps going when one repository fails or is not checked out", async () => {
    writeManifest(["api", "web", "gone"]);
    answer = (args, out) =>
      args[1] === join(workspacePath, "api")
        ? { stdout: "", stderr: "boom", exitCode: 1 }
        : working(args, out);
    expect(await syncWorkspace(base, ["graphify"], workspacePath)).toEqual([
      { mount: "api", status: "failed", error: "boom" },
      { mount: "web", status: "ready" },
      { mount: "gone", status: "not_checked_out" },
    ]);
  });

  it("answers per repository, after refreshing each map", async () => {
    answer = (args, out) =>
      args[0] === "query" && args.at(-1)!.includes("web")
        ? { stdout: "No matching nodes found.", stderr: "", exitCode: 4 }
        : working(args, out);
    const answers = await askWorkspace(base, ["graphify"], workspacePath, "who calls x", {
      extras: ["--budget", "500"],
    });
    expect(answers).toEqual([
      { mount: "api", status: "answered", answer: "NODE\nfrom api" },
      { mount: "web", status: "no_match" },
    ]);
    const api = calls.filter((call) => JSON.stringify(call).includes("api"));
    expect(api.map((call) => call.args[0])).toEqual(["extract", "query"]);
    expect(api[1]!.args).toEqual([
      "query",
      "who calls x",
      "--depth",
      "1",
      "--budget",
      "8000",
      "--budget",
      "500",
      "--graph",
      join(mapDir(workspacePath, "api"), "graph.json"),
    ]);
  });

  it("lists the candidates when several symbols share the name", async () => {
    answer = (args, out) =>
      args[0] === "query"
        ? { stdout: "Ambiguous: 'run' matches 2 nodes", stderr: "", exitCode: 3 }
        : working(args, out);
    expect(await askWorkspace(base, ["graphify"], workspacePath, "run", { mount: "api" })).toEqual([
      { mount: "api", status: "ambiguous", answer: "Ambiguous: 'run' matches 2 nodes" },
    ]);
  });

  it("asks only the repository named, and refuses one that is not there", async () => {
    await askWorkspace(base, ["graphify"], workspacePath, "x", { mount: "web" });
    expect(calls.every((call) => !JSON.stringify(call).includes("api"))).toBe(true);
    await expect(
      askWorkspace(base, ["graphify"], workspacePath, "x", { mount: "nope" }),
    ).rejects.toMatchObject({ code: "MOUNT_NOT_FOUND" });
  });

  it("gives nested mount paths separate folders", () => {
    expect(dirname(mapDir(workspacePath, "a/b"))).toBe(dirname(mapDir(workspacePath, "a")));
  });
});
