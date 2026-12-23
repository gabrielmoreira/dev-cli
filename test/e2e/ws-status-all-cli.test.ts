import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ws from "../../src/ws.ts";

let root: string;
const cliPath = join(process.cwd(), "src", "cli.ts");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dev-cli-status-all-"));
  await ws.init({ root, name: "alpha", description: "A" });
  await ws.init({ root, name: "beta", description: "B" });
  await mkdir(join(root, "ws", "broken"), { recursive: true });
  await writeFile(join(root, "ws", "broken", "ws.md"), "---\nmounts: [\n---\n");
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function dev(...args: string[]) {
  const proc = Bun.spawn(["bun", "run", cliPath, ...args, "--root", root, "--json"], {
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

it("reads every workspace at once and reports a broken one beside the others", async () => {
  const result = await dev("ws", "status", "--all", "--offline");

  expect(result.exitCode).toBe(0);
  const data = JSON.parse(result.stdout);
  expect(Object.keys(data.status)).toEqual(["alpha", "beta"]);
  const alone = JSON.parse((await dev("ws", "status", "beta", "--offline")).stdout);
  expect(data.status.beta).toEqual(alone);
  expect(data.errors).toEqual([
    expect.objectContaining({ workspace: "broken", code: expect.any(String) }),
  ]);
});

it("refuses a workspace name together with --all", async () => {
  const result = await dev("ws", "status", "alpha", "--all");

  expect(result.exitCode).toBe(2);
  expect(JSON.parse(result.stderr || result.stdout).error.code).toBe("CONFLICTING_OPTIONS");
});
