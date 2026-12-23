import { redactCredentials } from "./git";

/** Returned failures keep semantic codes without exposing diagnostic objects. */
export function describeFailure(error: unknown): { code: string; message: string } {
  return {
    code:
      error instanceof Error && "code" in error && typeof error.code === "string"
        ? error.code
        : "FAILED",
    message: redactCredentials(error instanceof Error ? error.message : String(error)),
  };
}

export interface BatchFailure {
  path: string;
  code: string;
  message: string;
  error: unknown;
}

export function batchFailure(path: string, error: unknown): BatchFailure {
  return { path, ...describeFailure(error), error };
}

/**
 * What a batch throws once every item was attempted. One failure keeps its own code and details,
 * so its way out still applies; `extra` carries what the other items did.
 */
export class BatchError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(total: number, failures: BatchFailure[], extra: Record<string, unknown>) {
    const named = failures.map((item) => `${item.path}: ${item.message.split(/\r?\n/)[0]}`);
    super(
      failures.length === 1
        ? `${failures[0]!.path}: ${failures[0]!.message}`
        : `${failures.length} of ${total} mounts failed. ${named.join("; ")}`,
    );
    this.name = "BatchError";
    const only = failures.length === 1 ? failures[0] : undefined;
    this.code = only?.code ?? "BATCH_FAILED";
    const details = (only?.error as { details?: unknown } | null | undefined)?.details;
    this.details = {
      ...(details && typeof details === "object" ? details : {}),
      ...extra,
      failures: failures.map(({ path, code, message }) => ({ path, code, message })),
    };
  }
}
