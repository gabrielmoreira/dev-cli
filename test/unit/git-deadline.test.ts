import { expect, it } from "bun:test";
import { runGit } from "../../src/git.ts";

it("stops a git command at its deadline and says which one", async () => {
  const started = performance.now();

  const result = await runGit(["-c", "alias.stall=!sleep 20", "stall"], { timeoutMs: 300 });

  expect(performance.now() - started).toBeLessThan(5_000);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toStartWith("dev: git did not finish within");
  expect(result.stderr).toContain("git -c alias.stall=!sleep 20 stall");
});
