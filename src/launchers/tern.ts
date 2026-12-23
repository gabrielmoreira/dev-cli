import * as shell from "../shell.ts";
import { canonicalizePath, isSamePath, normalizePath } from "./path.ts";
import { LauncherError, type LaunchOutcome, type LaunchResult, type Launcher } from "./types.ts";

export interface TernDeps {
  run(args: string[]): Promise<shell.ShellExecResult>;
  canonicalize(path: string): Promise<string>;
}

/** Tern answers from its daemon; a CLI call that takes longer is stuck. */
export const TERN_DEADLINE_MS = 15_000;

export function defaultTernDeps(env: Record<string, string | undefined>): TernDeps {
  const executable = env.TERN_EXE || "tern";
  return {
    run: (args) => shell.runCommand(executable, args, { timeoutMs: TERN_DEADLINE_MS }),
    canonicalize: canonicalizePath,
  };
}

interface TernBlock {
  id: number;
  cwd?: unknown;
  program?: unknown;
  command?: unknown;
  exited?: unknown;
}

async function runTern(args: string[], deps: TernDeps): Promise<unknown> {
  let result: shell.ShellExecResult;
  try {
    result = await deps.run(args);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new LauncherError("TERN_COMMAND_FAILED", `Could not run tern: ${reason}`);
  }
  if (result.timedOut) {
    throw new LauncherError(
      "TIMEOUT",
      `tern ${args[0]} did not answer within ${TERN_DEADLINE_MS / 1000} s.`,
      { tool: "tern", command: ["tern", ...args] },
    );
  }
  if (result.exitCode !== 0) {
    throw new LauncherError(
      "TERN_COMMAND_FAILED",
      `Tern command failed: ${result.stderr || result.stdout || "unknown error"}`,
      { command: ["tern", ...args], exitCode: result.exitCode },
    );
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw invalidResponse(`tern ${args[0]} returned invalid JSON.`);
  }
}

function invalidResponse(message: string): LauncherError {
  return new LauncherError("TERN_INVALID_RESPONSE", message);
}

function liveBlocks(listing: unknown): TernBlock[] {
  const sessions = (listing as { sessions?: unknown } | null)?.sessions;
  if (!Array.isArray(sessions)) throw invalidResponse("tern ls is missing sessions.");
  return sessions
    .flatMap((session) => session?.tabs ?? [])
    .flatMap((tab) => tab?.blocks ?? [])
    .filter((block) => typeof block?.id === "number" && block.exited == null);
}

/** A shell block reports what it was asked to run in `command`; a direct one in `program`. */
function runsProgram(block: TernBlock, program: string): boolean {
  return [block.command, block.program].some((value) => {
    if (typeof value !== "string") return false;
    const first = value.trim().split(/\s+/)[0] ?? "";
    const name = first.replace(/\\/g, "/").split("/").pop() ?? "";
    return name.toLowerCase().replace(/\.(exe|cmd)$/, "") === program;
  });
}

export function ternLauncher(deps: TernDeps): Launcher {
  return {
    id: "tern",
    async start(request): Promise<LaunchOutcome> {
      const target = normalizePath(await deps.canonicalize(request.path));
      const program = request.command[0]!;
      const result: LaunchResult = {
        workspace: request.workspace,
        path: request.path,
        launcher: "tern",
        reused: false,
      };

      for (const block of liveBlocks(await runTern(["ls", "--json"], deps))) {
        if (!runsProgram(block, program)) continue;
        const cwd = typeof block.cwd === "string" ? block.cwd : undefined;
        if (!(await isSamePath(cwd, target, deps.canonicalize))) continue;
        await runTern(["focus", String(block.id), "--json"], deps);
        return { result: { ...result, reused: true, target: { block: block.id } } };
      }

      const created = (await runTern(
        ["new", "tab", "--cwd", request.path, "--keep-open", "--json", "--", ...request.command],
        deps,
      )) as { tab?: unknown; block?: unknown } | null;
      if (typeof created?.tab !== "number" || typeof created.block !== "number") {
        throw invalidResponse("tern new tab did not report the tab it created.");
      }
      // The agent is running either way, so a window that will not switch is not a failure.
      await deps.run(["focus", String(created.block)]).catch(() => undefined);
      return {
        result: { ...result, target: { tab: created.tab, block: created.block } },
      };
    },
  };
}
