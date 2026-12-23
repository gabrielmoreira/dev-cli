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

it("stops the helpers git started, not only git", async () => {
  // Git talks HTTP through a helper process; this server accepts it and never answers.
  let open = 0;
  let connected = false;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open() {
        open++;
        connected = true;
      },
      close() {
        open--;
      },
      data() {},
    },
  });
  try {
    const url = `http://127.0.0.1:${server.port}/repo.git`;
    const result = await runGit(["ls-remote", url], {
      timeoutMs: 3_000,
      env: { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" },
    });
    expect(result.stderr).toStartWith("dev: git did not finish within");
    expect(connected).toBe(true);
    for (let waited = 0; open > 0 && waited < 2_000; waited += 50) await Bun.sleep(50);
    expect(open).toBe(0);
  } finally {
    server.stop(true);
  }
}, 15_000);
