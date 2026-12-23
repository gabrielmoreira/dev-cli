import { expect, it } from "bun:test";
import {
  GIT_LOCAL_DEADLINE_MS,
  GIT_READ_DEADLINE_MS,
  GIT_REMOTE_DEADLINE_MS,
  gitDeadlineMs,
  runGit,
} from "../../src/git.ts";

it("stops a git command at its deadline and says which one", async () => {
  const started = performance.now();

  const result = await runGit(["-c", "alias.stall=!sleep 20", "stall"], { timeoutMs: 300 });

  expect(performance.now() - started).toBeLessThan(5_000);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toStartWith("dev: git did not finish within");
  expect(result.stderr).toContain("git -c alias.stall=!sleep 20 stall");
});

it.each([
  ["a read", ["status", "--porcelain=v2"], undefined, GIT_READ_DEADLINE_MS],
  [
    "a read past global options",
    ["-C", "/repo", "-c", "core.quotepath=off", "rev-parse", "HEAD"],
    undefined,
    GIT_READ_DEADLINE_MS,
  ],
  ["a local change", ["worktree", "add", "/w", "main"], undefined, GIT_LOCAL_DEADLINE_MS],
  ["a remote call", ["fetch", "origin"], "https://example.org/r.git", GIT_REMOTE_DEADLINE_MS],
] as const)("gives %s its deadline", (_name, args, source, expected) => {
  expect(gitDeadlineMs([...args], source)).toBe(expected);
});
