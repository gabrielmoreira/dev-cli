import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GIT_IDLE_DEADLINE_MS,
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
  ["a remote read", ["ls-remote", "origin"], "https://example.org/r.git", GIT_REMOTE_DEADLINE_MS],
  ["a remote fetch", ["fetch", "origin"], "https://example.org/r.git", GIT_IDLE_DEADLINE_MS],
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

describe("cloning from a slow remote", () => {
  const clone = async (serverScript: string, timeoutMs: number) => {
    const base = await mkdtemp(join(tmpdir(), "dev-deadline-"));
    try {
      const source = join(base, "remote.git");
      await runGit(["init", "--bare", source]);
      const args = ["clone", "--upload-pack", serverScript, source, join(base, "copy")];
      return await runGit(args, { source, timeoutMs });
    } finally {
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };

  it("lets it run past the deadline while it shows progress", async () => {
    const busy = "for i in 1 2 3 4 5 6 7 8; do echo working >&2; sleep 0.5; done; git-upload-pack";
    const result = await clone(busy, 2_500);
    expect(result).toMatchObject({ exitCode: 0 });
  }, 20_000);

  it("stops it once nothing has moved for the whole deadline", async () => {
    const result = await clone("echo working >&2; sleep 20; git-upload-pack", 1_500);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toStartWith("dev: git made no progress for 2 s: git clone");
  }, 15_000);

  it("reports a failure without the progress lines", async () => {
    const progress = "printf 'Counting: 10%%\\rCounting: 100%% (9/9), done.\\n' >&2";
    const result = await clone(`${progress}; echo 'fatal: no such thing' >&2; false`, 10_000);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("fatal: no such thing");
    expect(result.stderr).not.toContain("Counting");
  }, 20_000);
});
