import { expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "../../src/shell.ts";

it("terminates a real child process when its command deadline expires", async () => {
  // A live child is required here to prove the deadline reaps the process.
  const result = await runCommand(
    process.execPath,
    ["-e", "setTimeout(() => console.log('child-survived'), 300)"],
    { timeoutMs: 50 },
  );

  expect(result.timedOut).toBe(true);
  expect(result.stdout).not.toContain("child-survived");
  expect(result.exitCode).not.toBe(0);
});

it("a command that finishes while it is being stopped still reads as failed", async () => {
  // Its output is already cut, so its own exit code 0 would pass off a partial answer as whole.
  const results = await Promise.all(
    [60, 90, 120, 150].map((ms) =>
      runCommand(process.execPath, ["-e", `setTimeout(() => console.log("done"), ${ms})`], {
        timeoutMs: 50,
      }),
    ),
  );

  for (const result of results) {
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  }
});

it("does not mark a successful Windows command shim as timed out", async () => {
  if (process.platform !== "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "dev-cli-command-shim-"));
  const shim = join(dir, "fake.cmd");
  try {
    await writeFile(shim, "@echo off\r\nexit /b 0\r\n");
    const result = await runCommand(shim, [], { timeoutMs: 1_000 });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).not.toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("bounds output collection when a timed wrapper's child retains its pipes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dev-cli-process-tree-"));
  const childScript = join(dir, "child.ts");
  const wrapperScript = join(dir, process.platform === "win32" ? "wrapper.cmd" : "wrapper.sh");
  const startedPath = join(dir, "child.pid");
  const latePath = join(dir, "child-finished");
  let childPid: number | undefined;

  try {
    await writeFile(
      childScript,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(startedPath)}, String(process.pid));
setTimeout(() => writeFileSync(${JSON.stringify(latePath)}, "finished"), 2_000);
`,
    );
    await writeFile(
      wrapperScript,
      process.platform === "win32"
        ? `@echo off\r\n"${process.execPath}" "${childScript}"\r\n`
        : `#!/bin/sh\n'${process.execPath.replaceAll("'", "'\\''")}' '${childScript.replaceAll("'", "'\\''")}' &\nwait\n`,
    );
    if (process.platform !== "win32") await chmod(wrapperScript, 0o755);

    const startedAt = performance.now();
    const result = await runCommand(wrapperScript, [], { timeoutMs: 600 });
    const elapsedMs = performance.now() - startedAt;
    childPid = Number(await readFile(startedPath, "utf8"));

    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(childPid).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(1_500);
  } finally {
    if (childPid === undefined) {
      childPid = Number(await readFile(startedPath, "utf8").catch(() => undefined));
    }
    if (Number.isInteger(childPid) && childPid > 0 && !(await Bun.file(latePath).exists())) {
      try {
        process.kill(childPid);
      } catch {}
    }
    await rm(dir, { recursive: true, force: true });
  }
});
