import { cpus, freemem, platform, arch, totalmem } from "node:os";
import { devDir } from "./paths.ts";
import * as fs from "./fs.ts";
import * as shell from "./shell.ts";
import type { RuntimeConfig } from "./config.ts";
import {
  CredentialError,
  resolveAzureDevOpsCredential,
  resolveGitHubCredential,
  type AzureDevOpsCredential,
  type GitHubCredential,
} from "./credentials.ts";
import type { ShellExecResult } from "./shell.ts";

export type HardwareProfile = "light" | "medium" | "heavy" | "workstation";

export interface ModelRecommendations {
  recommendedModelTier: string;
  suggestedModels: string[];
  maxContextWindow: number;
  notes: string[];
}

export interface ToolDiagnostic {
  name: string;
  required: boolean;
  available: boolean;
  version?: string;
  path?: string;
  message?: string;
}

export interface ProviderDiagnostic {
  id: string;
  type: "azure_devops" | "github";
  target: string; // org/owner
  configured: boolean;
  credentialSource?: string;
}

export interface DoctorCheck {
  id: string;
  label: string;
  status: "ok" | "warning" | "error" | "timeout";
  durationMs: number;
  message?: string;
}

export interface DoctorReport {
  status: "healthy" | "warning" | "error";
  root: {
    path: string;
    exists: boolean;
    hasDevDir: boolean;
  };
  tools: ToolDiagnostic[];
  /** @deprecated use providerList */
  providers: {
    azureDevOps: { configured: boolean; credentialSource?: string };
    github: { configured: boolean; credentialSource?: string };
  };
  providerList: ProviderDiagnostic[];
  checks: DoctorCheck[];
  messages: string[];
}

export interface HardwareReport {
  platform: string;
  arch: string;
  cpu: {
    model: string;
    cores: number;
    speedMHz: number;
  };
  memory: {
    totalBytes: number;
    totalGB: number;
    freeBytes: number;
    freeGB: number;
  };
  profile: HardwareProfile;
  recommendations: ModelRecommendations;
}

export function classifyHardwareProfile(options: {
  totalMemoryBytes: number;
  cores?: number;
}): HardwareProfile {
  const GB = 1024 * 1024 * 1024;
  const mem = options.totalMemoryBytes;

  if (mem < 16 * GB) {
    return "light";
  }
  if (mem < 32 * GB) {
    return "medium";
  }
  if (mem < 64 * GB) {
    return "heavy";
  }
  return "workstation";
}

export function recommendModels(profile: HardwareProfile): ModelRecommendations {
  switch (profile) {
    case "light":
      return {
        recommendedModelTier: "compact (1.5B - 3B)",
        suggestedModels: ["Qwen 2.5 Coder 1.5B", "Qwen 2.5 Coder 3B", "Llama 3.2 3B"],
        maxContextWindow: 8192,
        notes: ["Lightweight profile: optimal for fast local code completions and linting."],
      };
    case "medium":
      return {
        recommendedModelTier: "balanced (7B - 8B)",
        suggestedModels: ["Qwen 2.5 Coder 7B", "Llama 3.1 8B", "DeepSeek Coder 6.7B"],
        maxContextWindow: 16384,
        notes: [
          "Balanced profile: ideal for daily development assistance, refactoring, and review.",
        ],
      };
    case "heavy":
      return {
        recommendedModelTier: "advanced (14B - 32B)",
        suggestedModels: ["Qwen 2.5 Coder 14B", "Qwen 2.5 Coder 32B", "Codestral 22B"],
        maxContextWindow: 32768,
        notes: [
          "High-performance profile: suitable for complex multi-file reasoning and architecture.",
        ],
      };
    case "workstation":
      return {
        recommendedModelTier: "frontier (32B - 70B+)",
        suggestedModels: ["Qwen 2.5 Coder 32B", "Llama 3.3 70B", "DeepSeek V3 (quantized)"],
        maxContextWindow: 65536,
        notes: [
          "Workstation-class profile: capable of running local frontier-class coding models.",
        ],
      };
  }
}

export function buildDoctorReport(input: {
  root: { path: string; exists: boolean; hasDevDir: boolean };
  tools: ToolDiagnostic[];
  providers: {
    azureDevOps: { configured: boolean; credentialSource?: string };
    github: { configured: boolean; credentialSource?: string };
  };
  providerList: ProviderDiagnostic[];
  checks?: DoctorCheck[];
}): DoctorReport {
  const messages: string[] = [];
  let hasRequiredToolMissing = false;

  for (const tool of input.tools) {
    if (tool.required && !tool.available) {
      hasRequiredToolMissing = true;
      messages.push(tool.message || `Required tool '${tool.name}' is not installed or not in PATH`);
    } else if (!tool.available) {
      messages.push(
        `Optional tool '${tool.name}' is not available: ${tool.message || "not installed"}`,
      );
    }
  }

  if (!input.root.exists) {
    messages.push(`Development root directory '${input.root.path}' does not exist on disk.`);
  } else if (!input.root.hasDevDir) {
    messages.push(`Development root directory exists but '.dev/' metadata directory is missing.`);
  }

  for (const provider of input.providerList) {
    if (!provider.configured) {
      messages.push(`Provider '${provider.id}' has no available credential.`);
    }
  }

  let status: "healthy" | "warning" | "error" = "healthy";
  if (hasRequiredToolMissing) {
    status = "error";
  } else if (
    !input.root.exists ||
    !input.root.hasDevDir ||
    input.providerList.some((provider) => !provider.configured) ||
    input.checks?.some((check) => check.status === "timeout")
  ) {
    status = "warning";
  }

  return {
    status,
    root: input.root,
    tools: input.tools,
    providers: input.providers,
    providerList: input.providerList,
    checks: input.checks ?? [],
    messages,
  };
}

export function inspectHardware(): HardwareReport {
  const cpuList = cpus();
  const firstCpu = cpuList[0] || { model: "Unknown CPU", speed: 0 };
  const total = totalmem();
  const free = freemem();
  const GB = 1024 * 1024 * 1024;

  const profile = classifyHardwareProfile({
    totalMemoryBytes: total,
    cores: cpuList.length,
  });

  const recommendations = recommendModels(profile);

  return {
    platform: platform(),
    arch: arch(),
    cpu: {
      model: firstCpu.model,
      cores: cpuList.length,
      speedMHz: firstCpu.speed,
    },
    memory: {
      totalBytes: total,
      totalGB: Math.round((total / GB) * 10) / 10,
      freeBytes: free,
      freeGB: Math.round((free / GB) * 10) / 10,
    },
    profile,
    recommendations,
  };
}

export interface DoctorDeps {
  fs: Pick<typeof fs, "exists">;
  shell: Pick<typeof shell, "runCommand">;
  resolveAzureDevOpsCredential: typeof resolveAzureDevOpsCredential;
  resolveGitHubCredential: typeof resolveGitHubCredential;
}

const TOOL_CHECK_TIMEOUT_MS = 3_000;
const PROVIDER_CHECK_TIMEOUT_MS = 8_000;

interface CredentialLookup {
  credential?: AzureDevOpsCredential | GitHubCredential;
  timedOut: boolean;
  /** Safe, user-facing reason from a `CredentialError`; never raw CLI output. */
  failure?: string;
}

const doctorDeps: DoctorDeps = {
  fs,
  shell,
  resolveAzureDevOpsCredential,
  resolveGitHubCredential,
};

export async function inspectEnvironment(
  config: RuntimeConfig,
  deps: DoctorDeps = doctorDeps,
): Promise<DoctorReport> {
  const rootStartedAt = performance.now();
  const rootExists = deps.fs.exists(config.root);
  const devDirExists = deps.fs.exists(devDir({ root: config.root }));
  const rootCheck: DoctorCheck = {
    id: "root",
    label: "Development root",
    status: rootExists && devDirExists ? "ok" : "warning",
    durationMs: Math.round(performance.now() - rootStartedAt),
    ...(!rootExists
      ? { message: `Root directory '${config.root}' does not exist.` }
      : !devDirExists
        ? { message: "Root metadata directory '.dev/' is missing." }
        : {}),
  };

  const checkTool = async (
    name: string,
    required: boolean,
    versionArgs: string[] = ["--version"],
  ): Promise<{ diagnostic: ToolDiagnostic; check: DoctorCheck }> => {
    const startedAt = performance.now();
    let result: ShellExecResult;
    try {
      result = await deps.shell.runCommand(name, versionArgs, {
        timeoutMs: TOOL_CHECK_TIMEOUT_MS,
      });
    } catch (error) {
      result = {
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        exitCode: 1,
      };
    }

    const durationMs = Math.round(performance.now() - startedAt);
    const timedOut = result.timedOut === true;
    const available = result.exitCode === 0 && !timedOut;
    const message = timedOut
      ? `Timed out after ${TOOL_CHECK_TIMEOUT_MS} ms. Check that '${name}' responds to --version.`
      : available
        ? undefined
        : result.stderr || `${name} executable not found in PATH`;
    return {
      diagnostic: {
        name,
        required,
        available,
        ...(available ? { version: result.stdout.split("\n")[0]?.trim() } : {}),
        ...(!available && message ? { message } : {}),
      },
      check: {
        id: `tool:${name}`,
        label: `${name} version`,
        status: timedOut ? "timeout" : available ? "ok" : required ? "error" : "warning",
        durationMs,
        ...(message ? { message } : {}),
      },
    };
  };

  const toolResults = await Promise.all([
    checkTool("git", true),
    checkTool("bun", true),
    checkTool("mise", false),
    checkTool("gh", false),
    checkTool("az", false),
  ]);
  const tools = toolResults.map((result) => result.diagnostic);
  const toolChecks = toolResults.map((result) => result.check);

  // Credential resolution reads only the config, never the provider, so providers of one type
  // share a single bounded lookup and each still reports its own id, target, and check.
  const lookups = new Map<ProviderDiagnostic["type"], Promise<CredentialLookup>>();
  const lookupCredential = (type: ProviderDiagnostic["type"]): Promise<CredentialLookup> => {
    const existing = lookups.get(type);
    if (existing) return existing;
    const lookup = (async (): Promise<CredentialLookup> => {
      let timedOut = false;
      const runCommand: typeof shell.runCommand = async (command, args, options = {}) => {
        const result = await deps.shell.runCommand(command, args, {
          ...options,
          timeoutMs: PROVIDER_CHECK_TIMEOUT_MS,
        });
        timedOut ||= result.timedOut === true;
        return result;
      };
      const credentialShell: typeof shell = { ...shell, runCommand };
      try {
        const credential =
          type === "azure_devops"
            ? await deps.resolveAzureDevOpsCredential(config, { shell: credentialShell })
            : await deps.resolveGitHubCredential(config, { shell: credentialShell });
        // Output from a command that hit its deadline can be a partial token.
        return timedOut ? { timedOut } : { credential, timedOut };
      } catch (error) {
        // Only a CredentialError carries a message written to be shown; anything else may echo CLI output.
        return {
          timedOut,
          ...(error instanceof CredentialError ? { failure: error.message } : {}),
        };
      }
    })();
    lookups.set(type, lookup);
    return lookup;
  };

  const providerResults = await Promise.all(
    config.providers.map(async (provider) => {
      const startedAt = performance.now();
      const lookup = await lookupCredential(provider.type);
      const credential = lookup.credential;

      const durationMs = Math.round(performance.now() - startedAt);
      const diagnostic: ProviderDiagnostic =
        provider.type === "azure_devops"
          ? {
              id: provider.id,
              type: "azure_devops",
              target: provider.project
                ? `${provider.organization}/${provider.project}`
                : provider.organization,
              configured: Boolean(credential),
              ...(credential ? { credentialSource: credential.source } : {}),
            }
          : {
              id: provider.id,
              type: "github",
              target: provider.owner,
              configured: Boolean(credential),
              ...(credential ? { credentialSource: credential.source } : {}),
            };
      const message = lookup.timedOut
        ? `Credential check timed out after ${PROVIDER_CHECK_TIMEOUT_MS} ms. Configure a token or verify the provider CLI responds.`
        : diagnostic.configured
          ? undefined
          : [`Provider '${provider.id}' has no available credential.`, lookup.failure]
              .filter(Boolean)
              .join(" ");
      return {
        diagnostic,
        check: {
          id: `provider:${provider.id}`,
          label: `${provider.id} credentials`,
          status: lookup.timedOut ? "timeout" : diagnostic.configured ? "ok" : "warning",
          durationMs,
          ...(message ? { message } : {}),
        } satisfies DoctorCheck,
      };
    }),
  );

  const providerList = providerResults.map((result) => result.diagnostic);
  const providerChecks = providerResults.map((result) => result.check);
  const adoProvider = providerList.find((provider) => provider.type === "azure_devops");
  const ghProvider = providerList.find((provider) => provider.type === "github");
  const providers = {
    azureDevOps: {
      configured: adoProvider?.configured ?? Boolean(config.azureDevOps.organization),
      ...(adoProvider?.credentialSource ? { credentialSource: adoProvider.credentialSource } : {}),
    },
    github: {
      configured: ghProvider?.configured ?? Boolean(config.github.owner),
      ...(ghProvider?.credentialSource ? { credentialSource: ghProvider.credentialSource } : {}),
    },
  };

  return buildDoctorReport({
    root: { path: config.root, exists: rootExists, hasDevDir: devDirExists },
    tools,
    providers,
    providerList,
    checks: [rootCheck, ...toolChecks, ...providerChecks],
  });
}
