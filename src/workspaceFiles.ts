import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseWorkspace } from "./manifest.ts";

export class WorkspaceFilesError extends Error {
  constructor(
    readonly code: "PATH_OUTSIDE_WORKSPACE" | "NOT_A_DIRECTORY" | "FILE_NOT_FOUND",
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
    this.name = "WorkspaceFilesError";
  }
}

export interface FileEntry {
  name: string;
  /** The path as seen from the workspace folder, not the link target. */
  path: string;
  /** True also for a link whose target is a directory. */
  directory: boolean;
  /** Unix seconds; of the link itself when its target is gone. */
  modifiedAt?: number;
  link?: true;
  /** A link whose target is gone. */
  broken?: true;
}

export interface FilePage {
  path: string;
  /** Relative to the workspace folder, with `/`; empty for the folder itself. */
  relativePath: string;
  entries: FileEntry[];
  total: number;
  offset: number;
  limit: number;
}

export const DEFAULT_PAGE = 100;
export const MAX_PAGE = 500;

function outside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Resolves `input` (relative to the workspace, or absolute) to a path inside it. Refuses one that
 * leaves the workspace by its spelling or through a link anywhere along it.
 */
async function insideWorkspace(workspacePath: string, input: string | undefined) {
  const base = resolve(workspacePath);
  const target = input ? resolve(base, input) : base;
  const refuse = () =>
    new WorkspaceFilesError("PATH_OUTSIDE_WORKSPACE", `'${input}' is outside the workspace.`, {
      workspacePath: base,
      path: input,
    });
  if (outside(base, target)) throw refuse();
  let real: string;
  try {
    real = await realpath(target);
  } catch {
    throw new WorkspaceFilesError("FILE_NOT_FOUND", `'${input}' does not exist in the workspace.`, {
      workspacePath: base,
      path: input,
    });
  }
  if (outside(await realpath(base), real)) throw refuse();
  return { base, target };
}

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

/**
 * One page of a folder in the workspace: folders first, then by name ignoring case. Only the page's
 * entries are stat'ed, and nothing below the folder is read.
 */
export async function listFiles(
  workspacePath: string,
  input?: string,
  page: { offset?: number; limit?: number } = {},
): Promise<FilePage> {
  const { base, target } = await insideWorkspace(workspacePath, input);
  if (!(await stat(target)).isDirectory())
    throw new WorkspaceFilesError("NOT_A_DIRECTORY", `'${input}' is not a folder.`, {
      workspacePath: base,
      path: input,
    });

  const all = await readdir(target, { withFileTypes: true });
  all.sort((left, right) => {
    const leftDir = left.isDirectory();
    if (leftDir !== right.isDirectory()) return leftDir ? -1 : 1;
    return (
      compare(left.name.toLowerCase(), right.name.toLowerCase()) || compare(left.name, right.name)
    );
  });
  const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(page.limit ?? DEFAULT_PAGE)));
  const total = all.length;
  let offset = Math.max(0, Math.floor(page.offset ?? 0));
  // Past the end: the last page, so a list that shrank still shows something.
  if (offset >= total) offset = total > 0 ? Math.floor((total - 1) / limit) * limit : 0;

  const entries = await Promise.all(
    all.slice(offset, offset + limit).map(async (dirent): Promise<FileEntry> => {
      const path = join(target, dirent.name);
      const link = dirent.isSymbolicLink();
      const followed = await stat(path).catch(() => undefined);
      const own = followed ?? (await lstat(path).catch(() => undefined));
      return {
        name: dirent.name,
        path,
        directory: dirent.isDirectory() || (link && followed?.isDirectory() === true),
        ...(own ? { modifiedAt: Math.floor(own.mtimeMs / 1000) } : {}),
        ...(link ? { link: true as const } : {}),
        ...(link && !followed ? { broken: true as const } : {}),
      };
    }),
  );

  return {
    path: target,
    relativePath: relative(base, target).split(sep).join("/"),
    entries,
    total,
    offset,
    limit,
  };
}

export interface WorkspaceNotes {
  /** ws.md without its frontmatter: the part a person reads. */
  body: string;
  description?: string;
  modifiedAt: number;
}

/** The workspace's ws.md; the body is returned even when the frontmatter does not parse. */
export async function readNotes(workspacePath: string): Promise<WorkspaceNotes> {
  const file = join(workspacePath, "ws.md");
  const [text, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
  const content = text.replace(/^\uFEFF/, "");
  let body: string;
  let description: string | undefined;
  try {
    const parsed = parseWorkspace(content, file);
    body = parsed.body;
    description = parsed.manifest.description;
  } catch {
    const match = content.replace(/\r\n/g, "\n").match(/^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/);
    body = match ? content.replace(/\r\n/g, "\n").slice(match[0].length) : content;
  }
  return {
    body: body.replace(/^\n+/, ""),
    ...(description ? { description } : {}),
    modifiedAt: Math.floor(info.mtimeMs / 1000),
  };
}
