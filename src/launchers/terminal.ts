import { LauncherError, type Launcher } from "./types.ts";

export interface TerminalDeps {
  which(command: string): string | null;
  /** Runs in the foreground with this terminal inherited. */
  run(command: string[], cwd: string): Promise<number>;
}

export const defaultTerminalDeps: TerminalDeps = {
  which: (command) => Bun.which(command),
  run: async (command, cwd) => {
    // Ctrl+C reaches both processes; the agent decides what it means.
    const ignore = () => {};
    process.on("SIGINT", ignore);
    try {
      const child = Bun.spawn(command, {
        cwd,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      return await child.exited;
    } finally {
      process.off("SIGINT", ignore);
    }
  },
};

export function terminalLauncher(
  options: { interactive: boolean },
  deps: TerminalDeps = defaultTerminalDeps,
): Launcher {
  return {
    id: "terminal",
    async start(request) {
      if (!options.interactive) {
        throw new LauncherError(
          "LAUNCHER_NOT_INTERACTIVE",
          "The terminal launcher runs the agent here, so it needs a terminal and no --json.",
        );
      }
      const [program = "", ...args] = request.command;
      const resolved = deps.which(program);
      if (!resolved) {
        throw new LauncherError("AGENT_NOT_FOUND", `'${program}' was not found on PATH.`);
      }
      return {
        result: {
          workspace: request.workspace,
          path: request.path,
          launcher: "terminal",
          reused: false,
        },
        attach: () => deps.run([resolved, ...args], request.path),
      };
    },
  };
}
