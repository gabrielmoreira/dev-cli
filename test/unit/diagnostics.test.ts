import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyHardwareProfile,
  recommendModels,
  buildDoctorReport,
  inspectEnvironment,
  type ToolDiagnostic,
} from "../../src/doctor";
import type { RuntimeConfig } from "../../src/config";
import {
  CredentialError,
  resolveAzureDevOpsCredential,
  resolveGitHubCredential,
} from "../../src/credentials";
import * as shell from "../../src/shell";

describe("Hardware & Diagnostics Pure Logic (Phase 18)", () => {
  describe("Hardware Profile Classification", () => {
    const GB = 1024 * 1024 * 1024;

    test("classifies memory < 16GB as 'light'", () => {
      expect(classifyHardwareProfile({ totalMemoryBytes: 8 * GB, cores: 4 })).toBe("light");
    });

    test("classifies memory 16GB - 31GB as 'medium'", () => {
      expect(classifyHardwareProfile({ totalMemoryBytes: 16 * GB, cores: 8 })).toBe("medium");
    });

    test("classifies memory 32GB - 63GB as 'heavy'", () => {
      expect(classifyHardwareProfile({ totalMemoryBytes: 32 * GB, cores: 16 })).toBe("heavy");
    });

    test("classifies memory >= 64GB as 'workstation'", () => {
      expect(classifyHardwareProfile({ totalMemoryBytes: 64 * GB, cores: 32 })).toBe("workstation");
      expect(classifyHardwareProfile({ totalMemoryBytes: 128 * GB, cores: 64 })).toBe(
        "workstation",
      );
    });
  });

  describe("Model Recommendations", () => {
    test("recommends compact models for 'light' profile", () => {
      const rec = recommendModels("light");
      expect(rec.recommendedModelTier).toBe("compact (1.5B - 3B)");
      expect(rec.suggestedModels.some((m) => m.includes("1.5B") || m.includes("3B"))).toBe(true);
      expect(rec.maxContextWindow).toBeLessThanOrEqual(8192);
    });

    test("recommends 7B-8B models for 'medium' profile", () => {
      const rec = recommendModels("medium");
      expect(rec.recommendedModelTier).toBe("balanced (7B - 8B)");
      expect(rec.suggestedModels.some((m) => m.includes("7B") || m.includes("8B"))).toBe(true);
    });

    test("recommends 14B-32B models for 'heavy' profile", () => {
      const rec = recommendModels("heavy");
      expect(rec.recommendedModelTier).toBe("advanced (14B - 32B)");
      expect(rec.suggestedModels.some((m) => m.includes("14B") || m.includes("32B"))).toBe(true);
    });

    test("recommends high-capacity models for 'workstation' profile", () => {
      const rec = recommendModels("workstation");
      expect(rec.recommendedModelTier).toBe("frontier (32B - 70B+)");
      expect(rec.suggestedModels.some((m) => m.includes("70B") || m.includes("32B"))).toBe(true);
      expect(rec.maxContextWindow).toBeGreaterThanOrEqual(32768);
    });
  });

  describe("Doctor Report Construction", () => {
    const validTools: ToolDiagnostic[] = [
      { name: "git", required: true, available: true, version: "2.45.0", path: "/usr/bin/git" },
      { name: "bun", required: true, available: true, version: "1.2.0", path: "/usr/bin/bun" },
      {
        name: "mise",
        required: false,
        available: true,
        version: "2024.5.0",
        path: "/usr/bin/mise",
      },
      { name: "gh", required: false, available: false, message: "Optional CLI tool not found" },
    ];

    test("constructs 'healthy' report when required tools are present", () => {
      const report = buildDoctorReport({
        root: { path: "C:/fake/dev", exists: true, hasDevDir: true },
        tools: validTools,
        providers: {
          azureDevOps: { configured: true, credentialSource: "config" },
          github: { configured: false },
        },
        providerList: [],
      });

      expect(report.status).toBe("healthy");
      expect(report.tools.length).toBe(4);
      expect(report.root.exists).toBe(true);
    });

    test("warns when a configured provider has no credential", () => {
      const report = buildDoctorReport({
        root: { path: "sample-root", exists: true, hasDevDir: true },
        tools: validTools,
        providers: {
          azureDevOps: { configured: false },
          github: { configured: false },
        },
        providerList: [
          { id: "sample-provider", type: "github", target: "example-org", configured: false },
        ],
      });
      expect(report.status).toBe("warning");
      expect(report.providerList[0]?.configured).toBe(false);
      expect(report.messages).toContain("Provider 'sample-provider' has no available credential.");

      const noProviders = buildDoctorReport({
        root: { path: "sample-root", exists: true, hasDevDir: true },
        tools: validTools,
        providers: {
          azureDevOps: { configured: false },
          github: { configured: false },
        },
        providerList: [],
      });
      expect(noProviders.status).toBe("healthy");
    });

    test("constructs 'error' report when required tool is missing", () => {
      const missingRequired: ToolDiagnostic[] = [
        {
          name: "git",
          required: true,
          available: false,
          message: "Git executable not found in PATH",
        },
        { name: "bun", required: true, available: true, version: "1.2.0" },
      ];

      const report = buildDoctorReport({
        root: { path: "C:/fake/dev", exists: true, hasDevDir: true },
        tools: missingRequired,
        providers: {
          azureDevOps: { configured: false },
          github: { configured: false },
        },
        providerList: [
          { id: "sample-provider", type: "github", target: "example-org", configured: false },
        ],
      });

      expect(report.status).toBe("error");
      expect(report.messages.some((m) => m.includes("Git executable not found"))).toBe(true);
    });

    test("constructs 'warning' report when dev root does not exist", () => {
      const report = buildDoctorReport({
        root: { path: "C:/non-existent/dev", exists: false, hasDevDir: false },
        tools: validTools,
        providers: {
          azureDevOps: { configured: false },
          github: { configured: false },
        },
        providerList: [],
      });

      expect(report.status).toBe("warning");
      expect(report.messages.some((m) => m.includes("does not exist"))).toBe(true);
    });

    test("uses the same Azure CLI credential resolution as live commands", async () => {
      const config = {
        root: "/dev",
        tokens: {},
        azureDevOps: {},
        github: { enabled: true },
        providers: [{ id: "ado-org", type: "azure_devops", organization: "org" }],
      } as RuntimeConfig;
      const deps = {
        fs: { exists: () => true },
        shell: {
          runCommand: async (command: string) => ({
            command,
            exitCode: 0,
            stdout: `${command} version`,
            stderr: "",
            durationMs: 1,
          }),
        },
        resolveAzureDevOpsCredential: async () => ({
          kind: "bearer" as const,
          token: "not-exposed",
          source: "azure_cli" as const,
        }),
        resolveGitHubCredential: async () => {
          throw new Error("not authenticated");
        },
      } as unknown as Parameters<typeof inspectEnvironment>[1];

      const report = await inspectEnvironment(config, deps);

      expect(report.providerList[0].configured).toBe(true);
      expect(report.providerList[0].credentialSource).toBe("azure_cli");
      expect(JSON.stringify(report)).not.toContain("not-exposed");
    });
  });

  test("keeps independent root, tool, and provider check results", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [{ id: "ado-org", type: "azure_devops", organization: "org" }],
    } as RuntimeConfig;
    const deps = {
      fs: { exists: () => true },
      shell: {
        runCommand: async (command: string) => {
          if (command === "git") {
            return { exitCode: 1, stdout: "", stderr: "missing", errorCode: "ENOENT" };
          }
          if (command === "mise") {
            return { exitCode: 1, stdout: "", stderr: "", timedOut: true };
          }
          if (command === "az") {
            return {
              exitCode: 1,
              stdout: "sensitive-token",
              stderr: "sensitive-token",
              timedOut: true,
            };
          }
          return { exitCode: 0, stdout: `${command} version`, stderr: "" };
        },
      },
      resolveAzureDevOpsCredential: async (
        _config: RuntimeConfig,
        credentialDeps: {
          shell: { runCommand: (command: string) => Promise<{ timedOut?: boolean }> };
        },
      ) => {
        const result = await credentialDeps.shell.runCommand("az");
        if (result.timedOut) throw new Error("credential lookup timed out");
        return { kind: "bearer" as const, token: "secret", source: "azure_cli" as const };
      },
      resolveGitHubCredential: async () => {
        throw new Error("not authenticated");
      },
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);
    expect(report.status).toBe("error");
    const checks = report.checks;
    expect(Array.isArray(checks)).toBe(true);

    expect(checks.find((check) => check.id === "root")?.status).toBe("ok");
    expect(checks.find((check) => check.id === "tool:bun")?.status).toBe("ok");
    expect(checks.find((check) => check.id === "tool:git")?.status).toBe("error");
    expect(checks.find((check) => check.id === "tool:mise")?.status).toBe("timeout");
    expect(checks.find((check) => check.id === "provider:ado-org")?.status).toBe("timeout");
    expect(checks.every((check) => check.durationMs >= 0)).toBe(true);
    expect(JSON.stringify(report)).not.toContain("sensitive-token");
  });

  test("warns when an optional version check times out", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [],
    } as unknown as RuntimeConfig;
    const deps = {
      fs: { exists: () => true },
      shell: {
        runCommand: async (command: string) =>
          command === "mise"
            ? { exitCode: 1, stdout: "", stderr: "", timedOut: true }
            : { exitCode: 0, stdout: `${command} version`, stderr: "" },
      },
      resolveAzureDevOpsCredential: async () => {
        throw new Error("unused");
      },
      resolveGitHubCredential: async () => {
        throw new Error("unused");
      },
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);

    expect(report.tools.every((tool) => !tool.required || tool.available)).toBe(true);
    expect(report.checks.find((check) => check.id === "tool:mise")?.status).toBe("timeout");
    expect(report.status).toBe("warning");
  });

  test("asks each provider CLI once per type and keeps every provider's own check", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [
        { id: "ado-a", type: "azure_devops", organization: "org-a" },
        { id: "ado-b", type: "azure_devops", organization: "org-b", project: "proj" },
        { id: "gh-a", type: "github", owner: "owner-a" },
        { id: "gh-b", type: "github", owner: "owner-b" },
      ],
    } as unknown as RuntimeConfig;
    const providerCalls: Array<{ command: string; timeoutMs?: number }> = [];
    const deps = {
      fs: { exists: () => true },
      shell: {
        runCommand: async (
          command: string,
          args: string[],
          options: { timeoutMs?: number } = {},
        ) => {
          if (args[0] === "--version") {
            return { exitCode: 0, stdout: `${command} version`, stderr: "" };
          }
          providerCalls.push({ command, timeoutMs: options.timeoutMs });
          return { exitCode: 0, stdout: `${command}-session-token`, stderr: "" };
        },
      },
      resolveAzureDevOpsCredential,
      resolveGitHubCredential,
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);

    expect(providerCalls.slice().sort((a, b) => a.command.localeCompare(b.command))).toEqual([
      { command: "az", timeoutMs: 8_000 },
      { command: "gh", timeoutMs: 8_000 },
    ]);
    expect(
      report.providerList.map(({ id, target, configured, credentialSource }) => ({
        id,
        target,
        configured,
        credentialSource,
      })),
    ).toEqual([
      { id: "ado-a", target: "org-a", configured: true, credentialSource: "azure_cli" },
      { id: "ado-b", target: "org-b/proj", configured: true, credentialSource: "azure_cli" },
      { id: "gh-a", target: "owner-a", configured: true, credentialSource: "github_cli" },
      { id: "gh-b", target: "owner-b", configured: true, credentialSource: "github_cli" },
    ]);
    expect(
      report.checks.filter((check) => check.id.startsWith("provider:")).map((check) => check.id),
    ).toEqual(["provider:ado-a", "provider:ado-b", "provider:gh-a", "provider:gh-b"]);
    expect(JSON.stringify(report)).not.toContain("session-token");
  });

  test("keeps the safe credential failure message and hides raw CLI output", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [
        { id: "ado-org", type: "azure_devops", organization: "org" },
        { id: "gh-owner", type: "github", owner: "owner" },
      ],
    } as unknown as RuntimeConfig;
    const deps = {
      fs: { exists: () => true },
      shell: {
        runCommand: async (command: string, args: string[]) =>
          args[0] === "--version"
            ? { exitCode: 0, stdout: `${command} version`, stderr: "" }
            : command === "az"
              ? { exitCode: 1, stdout: "", stderr: "raw-az-stderr token=az-secret" }
              : { exitCode: 1, stdout: "", stderr: "", errorCode: "ENOENT" },
      },
      resolveAzureDevOpsCredential,
      resolveGitHubCredential,
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);
    const ado = report.checks.find((check) => check.id === "provider:ado-org");
    const gh = report.checks.find((check) => check.id === "provider:gh-owner");

    expect(ado?.status).toBe("warning");
    expect(ado?.message).toContain("Provider 'ado-org' has no available credential.");
    expect(ado?.message).toContain("Azure CLI is not logged in.");
    expect(gh?.status).toBe("warning");
    expect(gh?.message).toContain("GitHub CLI is not installed.");
    expect(JSON.stringify(report)).not.toContain("raw-az-stderr");
    expect(JSON.stringify(report)).not.toContain("az-secret");
  });

  test("does not expose an unclassified resolver error message", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [{ id: "gh-owner", type: "github", owner: "owner" }],
    } as unknown as RuntimeConfig;
    const deps = {
      fs: { exists: () => true },
      shell: { runCommand: async () => ({ exitCode: 0, stdout: "ok", stderr: "" }) },
      resolveAzureDevOpsCredential: async () => {
        throw new CredentialError("CREDENTIAL_NOT_AVAILABLE", "unused");
      },
      resolveGitHubCredential: async () => {
        throw new Error("unclassified failure token=gh-secret");
      },
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);
    const check = report.checks.find((item) => item.id === "provider:gh-owner");

    expect(check?.message).toBe("Provider 'gh-owner' has no available credential.");
    expect(JSON.stringify(report)).not.toContain("gh-secret");
  });

  test("passes a deadline to every tool and credential command", async () => {
    const config = {
      root: "/dev",
      tokens: {},
      azureDevOps: {},
      github: {},
      providers: [
        { id: "ado-org", type: "azure_devops", organization: "org" },
        { id: "gh-owner", type: "github", owner: "owner" },
      ],
    } as unknown as RuntimeConfig;
    const deadlines: Array<number | undefined> = [];
    // A command given a deadline reports a timeout; one started without a deadline would pend forever
    // in real life, so the fake reports it as an ordinary success and the status assertions catch it.
    const deps = {
      fs: { exists: () => true },
      shell: {
        runCommand: async (
          _command: string,
          _args: string[],
          options: { timeoutMs?: number } = {},
        ) => {
          deadlines.push(options.timeoutMs);
          return options.timeoutMs === undefined
            ? { exitCode: 0, stdout: "started without a deadline", stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "", timedOut: true };
        },
      },
      resolveAzureDevOpsCredential,
      resolveGitHubCredential,
    } as unknown as Parameters<typeof inspectEnvironment>[1];

    const report = await inspectEnvironment(config, deps);

    expect(deadlines.slice().sort()).toEqual([3_000, 3_000, 3_000, 3_000, 3_000, 8_000, 8_000]);
    expect(report.checks.filter((check) => check.id.startsWith("tool:"))).toHaveLength(5);
    expect(
      report.checks
        .filter((check) => check.id !== "root")
        .every((check) => check.status === "timeout"),
    ).toBe(true);
  });

  test("does not report a credential from a timed-out command as configured", async () => {
    // The launcher exits 0 after printing a partial token while a child keeps the pipe open,
    // so the real shell returns exitCode 0 with timedOut and truncated stdout. This exercises the
    // real command deadline, which fake timers cannot reach, so it waits for the real 300 ms.
    const dir = await mkdtemp(join(tmpdir(), "dev-cli-doctor-partial-"));
    const script = join(dir, "gh-launcher.ts");
    try {
      await writeFile(
        script,
        `import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], {
  stdio: ["ignore", process.stdout, process.stderr],
  detached: true,
  windowsHide: true,
});
child.unref();
process.stdout.write("partial-token\\n");
setTimeout(() => process.exit(0), 50);
`,
      );
      const config = {
        root: "/dev",
        tokens: {},
        azureDevOps: {},
        github: {},
        providers: [{ id: "gh-owner", type: "github", owner: "owner" }],
      } as unknown as RuntimeConfig;
      const deadlines: Array<number | undefined> = [];
      const deps = {
        fs: { exists: () => true },
        shell: {
          runCommand: (command: string, args: string[], options: { timeoutMs?: number } = {}) => {
            if (args[0] === "--version") {
              return Promise.resolve({ exitCode: 0, stdout: `${command} version`, stderr: "" });
            }
            deadlines.push(options.timeoutMs);
            return shell.runCommand(process.execPath, [script], { timeoutMs: 300 });
          },
        },
        resolveAzureDevOpsCredential,
        resolveGitHubCredential,
      } as unknown as Parameters<typeof inspectEnvironment>[1];

      const report = await inspectEnvironment(config, deps);
      const provider = report.providerList[0];
      const check = report.checks.find((item) => item.id === "provider:gh-owner");

      expect(deadlines).toEqual([8_000]);
      expect(check?.status).toBe("timeout");
      expect(provider?.configured).toBe(false);
      expect(provider?.credentialSource).toBeUndefined();
      expect(report.providers.github.configured).toBe(false);
      expect(JSON.stringify(report)).not.toContain("partial-token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
