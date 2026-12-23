import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

export function normalizePath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export async function canonicalizePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** `expected` must already be canonicalized and normalized. */
export async function isSamePath(
  candidate: string | undefined,
  expected: string,
  canonicalize: (path: string) => Promise<string> = canonicalizePath,
): Promise<boolean> {
  if (!candidate) return false;
  return normalizePath(await canonicalize(candidate)) === normalizePath(expected);
}
