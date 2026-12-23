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
    let termination: Promise<void> | undefined;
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
          try {
            if (process.platform === "win32") proc.kill();
            else process.kill(-proc.pid, "SIGKILL");
          } catch {
            try {
              proc.kill();
            } catch {}
          }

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
              cancelReader(stdoutReader),
              cancelReader(stderrReader),
            ]).then(() => undefined);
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
          ...(deadlineFired ? { timedOut: true } : {}),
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
        ...(deadlineFired ? { timedOut: true } : {}),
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
