import { afterAll, beforeAll, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import * as ws from "../../src/ws.ts";

// Answers like the public tern CLI; TERN_SCENARIO picks reuse, create or failure.
const fakeTern = `import { appendFileSync } from "node:fs";
const args = Bun.argv.slice(2);
appendFileSync(process.env.TERN_CALLS, JSON.stringify(args) + "\\n");
const scenario = process.env.TERN_SCENARIO;
if (scenario === "failure") {
  console.error("tern: no session daemon");
  process.exit(1);
}
if (args[0] === "ls") {
  const omp = { id: 41, cwd: process.env.TERN_WORKSPACE_PATH, program: "pwsh.exe", command: "omp", exited: null };
  const blocks = scenario === "reuse" ? [omp] : [];
  console.log(JSON.stringify({ sessions: [{ tabs: [{ blocks }] }], detached: [] }));
} else if (args[0] === "new") {
  console.log(JSON.stringify({ session: 1, tab: 7, block: 8 }));
} else if (args[0] === "focus") {
  console.log(JSON.stringify({ block: Number(args[1]) }));
} else {
  process.exit(2);
}
`;

let tempRoot: string;
let ternExe: string;
let binDir: string;
let callsPath: string;
let workspacePath: string;
const cliPath = join(process.cwd(), "src", "cli.ts");

beforeAll(async () => {
  // The workspace path has a space; the fake stays outside it, because cmd.exe
  // cannot run a quoted .cmd path with a quoted argument (real tern is an .exe).
  tempRoot = await mkdtemp(join(tmpdir(), "dev cli tern "));
  binDir = await mkdtemp(join(tmpdir(), "dev-cli-tern-bin-"));
  callsPath = join(binDir, "tern-calls.jsonl");
  await Bun.write(join(binDir, "tern-fake.ts"), fakeTern);
  if (process.platform === "win32") {
    ternExe = join(binDir, "tern.cmd");
    await Bun.write(ternExe, `@echo off\r\n"${process.execPath}" "%~dp0tern-fake.ts" %*\r\n`);
  } else {
    ternExe = join(binDir, "tern");
    await Bun.write(
      ternExe,
      `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/tern-fake.ts" "$@"\n`,
    );
    await chmod(ternExe, 0o755);
  }
  workspacePath = (await ws.init({ root: tempRoot, name: "pay-fix", description: "Fix pay" })).path;
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
  await rm(binDir, { recursive: true, force: true });
});

async function start(scenario: string, launcher = "tern") {
  await writeFile(callsPath, "");
  // PATH holds only the system directories: no herdr, no omp, no real tern.
  const systemPath =
    process.platform === "win32"
      ? join(process.env.SystemRoot ?? "C:/Windows", "System32")
      : "/usr/bin:/bin";
  const proc = Bun.spawn(
    [
      process.execPath,
      "run",
      cliPath,
      "ws",
      "start",
      "pay-fix",
      "--root",
      tempRoot,
      "--in",
      launcher,
      "--json",
    ],
    {
      env: {
        ...process.env,
        PATH: systemPath,
        Path: undefined,
        HERDR_ENV: undefined,
        TERN_PANE: undefined,
        TERN_EXE: ternExe,
        TERN_CALLS: callsPath,
        TERN_SCENARIO: scenario,
        TERN_WORKSPACE_PATH: workspacePath,
      },
      cwd: dirname(cliPath),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const calls = (await readFile(callsPath, "utf8"))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line)[0]);
  return { exitCode, stdout, stderr, calls };
}

it("focuses the tab already running OMP in the workspace", async () => {
  const result = await start("reuse");

  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    launcher: "tern",
    reused: true,
    target: { block: 41 },
  });
  expect(result.calls).toEqual(["ls", "focus"]);
});

it("opens a tab running OMP when none exists", async () => {
  const result = await start("create");

  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    path: workspacePath,
    reused: false,
    target: { tab: 7, block: 8 },
  });
  expect(result.calls).toEqual(["ls", "new", "focus"]);
});

it("reports a failing tern without trying anything else", async () => {
  const result = await start("failure");

  expect(result.exitCode).toBe(4);
  expect(JSON.parse(result.stderr || result.stdout).error.code).toBe("TERN_COMMAND_FAILED");
  expect(result.calls).toEqual(["ls"]);
});

it("refuses the terminal launcher under --json without reaching any tool", async () => {
  const result = await start("create", "terminal");

  expect(result.exitCode).toBe(2);
  expect(result.calls).toEqual([]);
});
