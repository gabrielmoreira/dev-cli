import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as ws from "../../src/ws.ts";

let root: string;
let home: string;
let alpha: string;
const cliPath = join(process.cwd(), "src", "cli.ts");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "dev-cli-files-"));
  home = await mkdtemp(join(tmpdir(), "dev-cli-files-home-"));
  await ws.init({ root, name: "alpha", description: "Browse me" });
  alpha = join(root, "ws", "alpha");
  await writeFile(
    join(alpha, "ws.md"),
    "---\nversion: 1\nname: alpha\ndescription: Browse me\nmounts: []\n---\n\n# Alpha\n\nNotes.\n",
  );
  await mkdir(join(alpha, "src", "deep"), { recursive: true });
  await mkdir(join(alpha, "Beta"));
  await writeFile(join(alpha, "a.txt"), "a");
  await writeFile(join(alpha, "Zed.md"), "z");
  for (let index = 0; index < 5; index++) await writeFile(join(alpha, "src", `f${index}.ts`), "");
  // Links are junctions so the test needs no extra rights on Windows.
  const outside = join(home, "secret");
  await mkdir(outside);
  await symlink(outside, join(alpha, "escape"), "junction");
  const gone = join(home, "gone");
  await mkdir(gone);
  await symlink(gone, join(alpha, "dangling"), "junction");
  await rm(gone, { recursive: true });
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

async function dev(...args: string[]) {
  const proc = Bun.spawn(["bun", "run", cliPath, ...args, "--root", root, "--json"], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { data: stdout ? JSON.parse(stdout) : undefined, stderr, exitCode };
}

describe("dev ws files", () => {
  it("lists folders first, then names ignoring case, and marks links", async () => {
    const { data, exitCode } = await dev("ws", "files", "alpha");

    expect(exitCode).toBe(0);
    expect(data).toMatchObject({ workspace: "alpha", relativePath: "", total: 8, offset: 0 });
    expect(data.entries.map((entry: { name: string }) => entry.name)).toEqual([
      ".local",
      "Beta",
      "src",
      // A link sorts with the files, by its own name, whatever it points to.
      "a.txt",
      "dangling",
      "escape",
      "ws.md",
      "Zed.md",
    ]);
    const byName = Object.fromEntries(
      data.entries.map((entry: { name: string }) => [entry.name, entry]),
    );
    expect(byName.escape).toMatchObject({
      directory: true,
      link: true,
      path: join(alpha, "escape"),
    });
    expect(byName.escape.broken).toBeUndefined();
    expect(byName.dangling).toMatchObject({ directory: false, link: true, broken: true });
    expect(typeof byName["a.txt"].modifiedAt).toBe("number");
  });

  it("pages a folder and clamps an offset past the end to the last page", async () => {
    const first = await dev("ws", "files", "alpha", "src", "--limit", "2");
    expect(first.data).toMatchObject({ relativePath: "src", total: 6, offset: 0, limit: 2 });
    expect(first.data.entries.map((entry: { name: string }) => entry.name)).toEqual([
      "deep",
      "f0.ts",
    ]);

    const past = await dev(
      "ws",
      "files",
      "alpha",
      join(alpha, "src"),
      "--offset",
      "50",
      "--limit",
      "4",
    );
    expect(past.data).toMatchObject({ offset: 4, total: 6 });
    expect(past.data.entries.map((entry: { name: string }) => entry.name)).toEqual([
      "f3.ts",
      "f4.ts",
    ]);
  });

  it.each([
    ["a parent path", ".."],
    ["a sibling by its absolute path", "../../ws"],
    ["a link that points outside", "escape"],
  ])("refuses %s", async (_name, path) => {
    const { data, exitCode, stderr } = await dev("ws", "files", "alpha", path);

    expect(exitCode).toBe(2);
    expect(data).toBeUndefined();
    expect(JSON.parse(stderr).error.code).toBe("PATH_OUTSIDE_WORKSPACE");
  });

  it.each([
    ["a file", "a.txt", "NOT_A_DIRECTORY"],
    ["a path that does not exist", "nope", "FILE_NOT_FOUND"],
    ["a link whose target is gone", "dangling", "FILE_NOT_FOUND"],
  ])("names %s", async (_name, path, code) => {
    const { exitCode, stderr } = await dev("ws", "files", "alpha", path);

    expect(exitCode).toBe(2);
    expect(JSON.parse(stderr).error.code).toBe(code);
  });
});

describe("dev ws show", () => {
  it("prints the notes without the frontmatter", async () => {
    const { data, exitCode } = await dev("ws", "show", "alpha");

    expect(exitCode).toBe(0);
    expect(data).toMatchObject({
      workspace: "alpha",
      path: alpha,
      body: "# Alpha\n\nNotes.",
      description: "Browse me",
    });
    expect(typeof data.modifiedAt).toBe("number");
  });

  it("reports a workspace that does not exist", async () => {
    const { exitCode, stderr } = await dev("ws", "show", "ghost");

    expect(exitCode).toBe(1);
    expect(JSON.parse(stderr).error.code).toBe("WORKSPACE_NOT_FOUND");
  });
});
