import { describe, expect, it } from "bun:test";
import { parseGlobalToml, serializeGlobalToml } from "../../src/global.ts";
import { selectLauncher } from "../../src/launchers/select.ts";
import { ternLauncher, type TernDeps } from "../../src/launchers/tern.ts";
import { terminalLauncher } from "../../src/launchers/terminal.ts";
import type { LaunchRequest } from "../../src/launchers/types.ts";

const request: LaunchRequest = {
  workspace: "payment fix",
  path: "/dev root/ws/payment fix",
  command: ["omp"],
};

describe("selectLauncher", () => {
  const markers = { HERDR_ENV: "1", TERN_PANE: "7" };

  it.each([
    ["--in", { flag: "terminal", env: { DEV_LAUNCHER: "tern" }, interactive: false }, "terminal"],
    ["DEV_LAUNCHER", { env: { DEV_LAUNCHER: "tern", ...markers }, configured: "herdr" }, "tern"],
    ["the setting", { env: markers, configured: "terminal" }, "terminal"],
    ["both markers", { env: markers }, "herdr"],
    ["a Tern pane", { env: { TERN_PANE: "7" } }, "tern"],
    ["a terminal", { env: {} }, "terminal"],
  ] as const)("follows %s", (_name, input, expected) => {
    expect(selectLauncher({ interactive: true, ...input })).toBe(expected);
  });

  it("asks for a choice when nothing decides", () => {
    expect(() => selectLauncher({ env: {}, interactive: false })).toThrow(
      expect.objectContaining({ code: "LAUNCHER_REQUIRED" }),
    );
  });

  it("names the setting when its launcher is unknown, without breaking the registry", () => {
    const { launcher } = parseGlobalToml('launcher = "wezterm"\n');
    expect(() => selectLauncher({ configured: launcher, env: {}, interactive: true })).toThrow(
      expect.objectContaining({
        code: "LAUNCHER_INVALID",
        message: expect.stringContaining("~/.dev.toml"),
      }),
    );
    expect(selectLauncher({ flag: "tern", configured: launcher, env: {}, interactive: true })).toBe(
      "tern",
    );
  });

  it("rejects an unknown name instead of falling through", () => {
    expect(() => selectLauncher({ env: { DEV_LAUNCHER: "tmux" }, interactive: true })).toThrow(
      expect.objectContaining({ code: "LAUNCHER_INVALID" }),
    );
  });
});

it("keeps the launcher when the root registry is rewritten", () => {
  const config = parseGlobalToml('launcher = "tern"\n[roots.work]\npath = "/w"\n');
  expect(parseGlobalToml(serializeGlobalToml(config))).toEqual(config);
  expect(parseGlobalToml(serializeGlobalToml({ launcher: "herdr", roots: {} })).launcher).toBe(
    "herdr",
  );
});

describe("tern launcher", () => {
  function fakeTern(blocks: object[], created = { session: 1, tab: 8, block: 9 }) {
    const calls: string[][] = [];
    const deps: TernDeps = {
      canonicalize: async (path) => path,
      run: async (args) => {
        calls.push(args);
        const body =
          args[0] === "ls"
            ? { sessions: [{ tabs: [{ blocks }] }] }
            : args[0] === "new"
              ? created
              : {};
        return { exitCode: 0, stdout: JSON.stringify(body), stderr: "" };
      },
    };
    return { calls, deps };
  }

  it("focuses the block that was started with omp in the workspace", async () => {
    const { calls, deps } = fakeTern([
      { id: 1, cwd: request.path, program: "pwsh.exe", command: null, exited: null },
      { id: 2, cwd: "/elsewhere", program: "pwsh.exe", command: "omp", exited: null },
      { id: 3, cwd: request.path, program: "pwsh.exe", command: "omp", exited: 0 },
      { id: 4, cwd: request.path, program: "pwsh.exe", command: "omp --continue", exited: null },
    ]);

    const { result } = await ternLauncher(deps).start(request);

    expect(result).toMatchObject({ launcher: "tern", reused: true, target: { block: 4 } });
    expect(calls.map((call) => call[0])).toEqual(["ls", "focus"]);
  });

  it("opens a tab in the workspace when none runs omp", async () => {
    const { calls, deps } = fakeTern([]);

    const { result } = await ternLauncher(deps).start(request);

    expect(result).toMatchObject({ reused: false, target: { tab: 8, block: 9 } });
    expect(calls[1]).toEqual([
      "new",
      "tab",
      "--cwd",
      request.path,
      "--keep-open",
      "--json",
      "--",
      "omp",
    ]);
  });

  it("reports a failing tern and does not open a tab", async () => {
    const calls: string[][] = [];
    const launcher = ternLauncher({
      canonicalize: async (path) => path,
      run: async (args) => {
        calls.push(args);
        return { exitCode: 1, stdout: "", stderr: "no daemon" };
      },
    });

    await expect(launcher.start(request)).rejects.toMatchObject({ code: "TERN_COMMAND_FAILED" });
    expect(calls).toHaveLength(1);
  });
});

describe("terminal launcher", () => {
  it("runs the agent in the workspace and returns its exit code", async () => {
    const runs: unknown[] = [];
    const { result, attach } = await terminalLauncher(
      { interactive: true },
      {
        which: () => "/bin/omp",
        run: async (command, cwd) => {
          runs.push({ command, cwd });
          return 3;
        },
      },
    ).start(request);

    expect(result.reused).toBe(false);
    expect(await attach!()).toBe(3);
    expect(runs).toEqual([{ command: ["/bin/omp"], cwd: request.path }]);
  });

  it("refuses to run without a terminal", async () => {
    await expect(terminalLauncher({ interactive: false }).start(request)).rejects.toMatchObject({
      code: "LAUNCHER_NOT_INTERACTIVE",
    });
  });
});

it("names tern when it stops answering", async () => {
  const launcher = ternLauncher({
    canonicalize: async (path) => path,
    run: async () => ({ exitCode: 1, stdout: "", stderr: "", timedOut: true }),
  });

  await expect(launcher.start(request)).rejects.toMatchObject({
    code: "TIMEOUT",
    details: { tool: "tern" },
  });
});
