export interface ShellExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  errorCode?: string;
  timedOut?: boolean;
}

export interface RunCommandOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdio?: "pipe" | "inherit";
  timeoutMs?: number;
}

/** The reader operations this module uses; structural, so Bun's typed stream satisfies it. */
type ByteReader = {
  read(): Promise<{ done: boolean; value?: Uint8Array }>;
  cancel(): Promise<void>;
  releaseLock(): void;
};

/** A process can end by itself with 0 while it is being stopped; its output is cut, so it still failed. */
function timedOutResult(exitCode: number): Pick<ShellExecResult, "exitCode" | "timedOut"> {
  return { exitCode: exitCode || 124, timedOut: true };
}

/** Every process started by `pid`, directly or not. Empty when `ps` is missing. */
async function descendantsOf(pid: number): Promise<number[]> {
  try {
    const ps = Bun.spawn(["ps", "-A", "-o", "pid=,ppid="], { stdout: "pipe", stderr: "ignore" });
    const rows = (await new Response(ps.stdout).text())
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number));
    const found = [pid];
    for (const parent of found)
      for (const [child, ppid] of rows) if (child && ppid === parent) found.push(child);
    return found.slice(1);
  } catch {
    return [];
  }
}

/**
 * Stops a process and what it started. Stopping `git` alone leaves its helpers running: on Windows
 * `git` and `az` are launchers, and elsewhere `git-remote-https` keeps the connection open.
 */
export async function killProcessTree(proc: { pid: number; kill(): void }): Promise<void> {
  if (process.platform === "win32") {
    try {
      await Bun.spawn(["taskkill", "/T", "/F", "/PID", String(proc.pid)], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    } catch {
      // Without taskkill, stopping the launcher below is the best left.
    }
    proc.kill();
    return;
  }
  // Listed first: once the parent is gone, its children no longer point to it.
  const children = await descendantsOf(proc.pid);
  proc.kill();
  for (const child of children) {
    try {
      process.kill(child, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

async function readText(reader: ByteReader): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function runCommand(
  command: string,
  args: string[] = [],
  options: RunCommandOptions = {},
): Promise<ShellExecResult> {
  try {
    let deadlineFired = false;
    let operationComplete = false;
    let termination: Promise<unknown> | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const inheritStdio = options.stdio === "inherit";
    const proc = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: {
        ...process.env,
        ...options.env,
      },
      stdin: inheritStdio ? "inherit" : undefined,
      stdout: inheritStdio ? "inherit" : "pipe",
      stderr: inheritStdio ? "inherit" : "pipe",
      detached: options.timeoutMs !== undefined && process.platform !== "win32",
    });
    const stdoutReader = inheritStdio ? undefined : proc.stdout!.getReader();
    const stderrReader = inheritStdio ? undefined : proc.stderr!.getReader();

    if (options.timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        if (!operationComplete) {
          deadlineFired = true;
          let killed: Promise<void> | undefined;
          if (process.platform === "win32") killed = killProcessTree(proc);
          else {
            try {
              process.kill(-proc.pid, "SIGKILL");
            } catch {
              proc.kill();
            }
          }
          termination = killed;

          if (stdoutReader && stderrReader) {
            const cancelReader = (reader: ByteReader) => {
              try {
                return reader.cancel().then(
                  () => undefined,
                  () => undefined,
                );
              } catch {
                return Promise.resolve();
              }
            };
            termination = Promise.all([
              killed,
              cancelReader(stdoutReader),
              cancelReader(stderrReader),
            ]);
          }
        }
      }, options.timeoutMs);
    }

    try {
      if (inheritStdio) {
        const exitCode = await proc.exited;
        operationComplete = true;
        return {
          stdout: "",
          stderr: "",
          exitCode,
          ...(deadlineFired ? timedOutResult(exitCode) : {}),
        };
      }

      const [stdout, stderr, exitCode] = await Promise.all([
        readText(stdoutReader!),
        readText(stderrReader!),
        proc.exited,
      ]);
      operationComplete = true;

      return {
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode,
        ...(deadlineFired ? timedOutResult(exitCode) : {}),
      };
    } finally {
      clearTimeout(timeout);
      await termination;
    }
  } catch (error) {
    const errorCode =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    return {
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
      exitCode: 1,
      ...(errorCode ? { errorCode } : {}),
    };
  }
}

/** Opens a URL in the default browser; rundll32 avoids cmd's quoting of `&` on Windows. */
export async function openUrl(url: string): Promise<ShellExecResult> {
  if (process.platform === "win32") {
    return await runCommand("rundll32", ["url.dll,FileProtocolHandler", url]);
  }
  return await runCommand(process.platform === "darwin" ? "open" : "xdg-open", [url]);
}

export interface RunHookEnv {
  DEV_ROOT?: string;
  DEV_WORKSPACE?: string;
  DEV_MOUNT_PATH?: string;
  DEV_SOURCE?: string;
  DEV_REVISION?: string;
  [key: string]: string | undefined;
}

export interface RunHookOptions {
  cwd?: string;
  env?: RunHookEnv;
}

export async function runHook(
  command: string,
  options: RunHookOptions = {},
): Promise<ShellExecResult> {
  const isWin = process.platform === "win32";
  const shellArgs = isWin ? ["cmd.exe", "/c", command] : ["sh", "-c", command];

  return runCommand(shellArgs[0], shellArgs.slice(1), {
    cwd: options.cwd,
    env: options.env,
  });
}
