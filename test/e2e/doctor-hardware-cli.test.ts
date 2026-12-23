import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmod, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "../../src/fs.ts";

describe("dev doctor & hardware CLI E2E (Phase 18)", () => {
  let tempRoot: string;
  let toolsPath: string;
  const cliPath = join(process.cwd(), "src", "cli.ts");
  const fakeTool = `import { appendFileSync } from "node:fs";
const [name, ...args] = process.argv.slice(2);
appendFileSync(process.env.DOCTOR_TOOL_CALLS!, \`\${name} \${args.join(" ")}\\n\`);
console.log(\`\${name} version 1.0.0\`);
`;

  function doctorEnv(path = toolsPath) {
    return {
      ...process.env,
      PATH: path,
      Path: path,
      DOCTOR_TOOL_CALLS: join(tempRoot, "tool-calls.log"),
      AZURE_DEVOPS_PAT: "",
      AZURE_DEVOPS_EXT_PAT: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
    };
  }

  async function expectFakeToolsUsed() {
    const calls = await readFile(join(tempRoot, "tool-calls.log"), "utf8");
    expect(
      ["git", "bun", "mise", "gh", "az"].every((name) => calls.includes(`${name} --version`)),
    ).toBe(true);
  }

  async function clearFakeToolCalls() {
    await Bun.write(join(tempRoot, "tool-calls.log"), "");
  }

  beforeAll(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "dev-cli-e2e-doctor-root-"));
    await fs.ensureDir(join(tempRoot, ".dev"));
    toolsPath = join(tempRoot, "tools");
    await fs.ensureDir(toolsPath);
    if (process.platform === "win32") {
      await Bun.write(join(toolsPath, "fake-tool.ts"), fakeTool);
      await Promise.all(
        ["git", "bun", "mise", "gh", "az"].map((name) =>
          Bun.write(
            join(toolsPath, `${name}.cmd`),
            `@echo off\r\n"${process.execPath}" "%~dp0fake-tool.ts" ${name} %*\r\n`,
          ),
        ),
      );
    } else {
      await Promise.all(
        ["git", "bun", "mise", "gh", "az"].map(async (name) => {
          const path = join(toolsPath, name);
          await Bun.write(
            path,
            `#!/bin/sh\nprintf '%s %s\\n' '${name}' "$*" >> "$DOCTOR_TOOL_CALLS"\nprintf '%s version 1.0.0\\n' '${name}'\n`,
          );
          await chmod(path, 0o755);
        }),
      );
    }
  });

  afterAll(async () => {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
      () => {},
    );
  });

  it("dev doctor outputs human-readable diagnostic report", async () => {
    await clearFakeToolCalls();
    const proc = Bun.spawn([process.execPath, "run", cliPath, "doctor", "--root", tempRoot], {
      env: doctorEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    await expectFakeToolsUsed();

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Diagnostic Report");
    expect(stdout).toContain("Status:");
    expect(stdout).toContain("git:");
    expect(stdout).toContain("bun:");
  });

  it("dev doctor --json outputs structured diagnostic JSON", async () => {
    await clearFakeToolCalls();
    const proc = Bun.spawn(
      [process.execPath, "run", cliPath, "doctor", "--root", tempRoot, "--json"],
      {
        env: doctorEnv(),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    await expectFakeToolsUsed();

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.status).toBeDefined();
    expect(parsed.root.path).toBe(tempRoot);
    expect(parsed.root.exists).toBe(true);
    expect(parsed.root.hasDevDir).toBe(true);
    expect(Array.isArray(parsed.tools)).toBe(true);
    expect(parsed.tools.some((t: { name: string }) => t.name === "git")).toBe(true);
    expect(parsed.tools.some((t: { name: string }) => t.name === "bun")).toBe(true);
  });

  it("dev doctor exits 1 when a required tool is missing", async () => {
    const noTools = join(tempRoot, "no-tools");
    await fs.ensureDir(noTools);
    const proc = Bun.spawn([process.execPath, cliPath, "doctor", "--root", tempRoot, "--json"], {
      env: doctorEnv(noTools),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const report = JSON.parse(await new Response(proc.stdout).text());

    expect(report.status).toBe("error");
    expect(exitCode).toBe(1);
    expect(Array.isArray(report.checks)).toBe(true);
  });

  it("dev hardware outputs human-readable hardware profile and model recommendations", async () => {
    const proc = Bun.spawn([process.execPath, "run", cliPath, "hardware"], {
      env: doctorEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();

    expect(exitCode).toBe(0);
    expect(stdout).toContain("Hardware Profile");
    expect(stdout).toContain("Platform:");
    expect(stdout).toContain("Architecture:");
    expect(stdout).toContain("Memory:");
    expect(stdout).toContain("Profile:");
    expect(stdout).toContain("Recommended Tier:");
  });

  it("dev hardware --json outputs structured hardware report JSON", async () => {
    const proc = Bun.spawn([process.execPath, "run", cliPath, "hardware", "--json"], {
      env: doctorEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.platform).toBeDefined();
    expect(parsed.arch).toBeDefined();
    expect(parsed.cpu).toBeDefined();
    expect(parsed.memory).toBeDefined();
    expect(parsed.profile).toBeDefined();
    expect(parsed.recommendations).toBeDefined();
    expect(parsed.recommendations.recommendedModelTier).toBeDefined();
  });
});
