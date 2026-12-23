/** Where the agent runs. What runs (only OMP for now) is `LaunchRequest.command`. */
export const LAUNCHER_IDS = ["terminal", "tern", "herdr"] as const;
export type LauncherId = (typeof LAUNCHER_IDS)[number];

export interface LaunchRequest {
  workspace: string;
  path: string;
  command: string[];
  /** HerdR only. */
  session?: string;
}

export interface LaunchResult {
  workspace: string;
  path: string;
  launcher: LauncherId;
  reused: boolean;
  /** Launcher-owned ids for display and support; callers must not depend on them. */
  target?: Record<string, string | number>;
}

export interface LaunchOutcome {
  result: LaunchResult;
  /** Hands this terminal to what was started; resolves with its exit code. */
  attach?(): Promise<number>;
}

export interface Launcher {
  id: LauncherId;
  start(request: LaunchRequest): Promise<LaunchOutcome>;
}

export class LauncherError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "LauncherError";
  }
}
