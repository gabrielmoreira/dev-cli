import { defineCommand } from "citty";
import * as mirror from "../mirror.ts";
import * as labels from "../labels.ts";
import { resolveExtraHeader } from "../credentials.ts";
import { formatNextStep, ui } from "../ui.ts";
import { canPrompt, getActiveConfig, getAmbient } from "./context.ts";
import { BatchError, batchFailure } from "../failures.ts";
import { normalizeSourceKey, stripCredentialsFromUrl } from "../git.ts";
import { mirrorSyncFailures } from "../sync.ts";
import { createPluginBase, emit } from "../plugins/index.ts";
import { resolveChoiceInput, resolveConfirmation, resolveTextInput } from "./input.ts";
import { resolveRepositoryInputs } from "./repository-input.ts";
import { resolveMirrorSourceInput } from "./mirror-input.ts";
import { hasExplicitSubcommand, runNestedCommand } from "./run.ts";
import { reportError, reportExitCode } from "./errors.ts";
import { listFiles } from "../workspaceFiles.ts";
function reportMirrorError(
  error: unknown,
  config: ReturnType<typeof getActiveConfig>,
  json?: boolean,
): number {
  if (
    error instanceof mirror.CanonicalMirrorError &&
    error.details &&
    (error.code === "SOURCE_NOT_FOUND" || error.code === "WORKTREE_NOT_FOUND")
  ) {
    if (!config.configPath) {
      error.message = "No dev root yet.";
      error.details.usage = "dev init";
    } else if (error.code === "SOURCE_NOT_FOUND" && error.details.mirrorCount === 0) {
      error.message = "This root has no mirrors yet.";
      error.details.usage = "dev mirror add <repository>";
    }
  } else if (error instanceof labels.LabelError && error.code === "LABEL_NOT_FOUND") {
    if (!config.configPath) error.message = "No dev root yet.";
    error.details.usage = !config.configPath
      ? "dev init"
      : Array.isArray(error.details.candidates) && error.details.candidates.length > 0
        ? "dev label list"
        : "dev label add <label> <repository-url>";
  }
  return reportError(error, json);
}

export const mirrorAddCommand = defineCommand({
  meta: {
    name: "add",
    description: "Copy one or more repositories as mirrors for reading, search and agents",
  },
  args: {
    repository: {
      type: "positional",
      description: "Repository URLs, paths, or names dev knows; give as many as you need",
      required: false,
    },
    branch: { type: "string", description: "Default branch to track" },
    name: { type: "string", description: "Custom alias name" },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    const { value: sources, failures } = await resolveRepositoryInputs({
      values: args._,
      root: config.root,
      message: "Select repositories",
      required: {
        command: "mirror add",
        field: "repository",
        usage: "dev mirror add <repository>...",
        description: "Repository",
      },
    });
    const total = sources.length + failures.length;
    const describe = (item: mirror.MirrorEnsureResult) =>
      item.created
        ? `✓ Mirrored ${item.canonicalUrl} @ ${item.branch} at ${item.path}`
        : `○ ${item.canonicalUrl} @ ${item.branch} is already mirrored at ${item.path}`;

    try {
      if (total > 1 && (args.branch || args.name)) {
        throw new mirror.CanonicalMirrorError(
          "CONFLICTING_OPTIONS",
          "--branch and --name require a single repository.",
        );
      }
      const attempts = await Promise.allSettled(
        sources.map(async (source) =>
          mirror.ensure({
            root: config.root,
            canonicalPrefix: config.canonicalPrefix,
            source,
            branch: args.branch,
            alias: args.name,
            extraHeader: await resolveExtraHeader(config, source),
          }),
        ),
      );
      const mirrors: mirror.MirrorEnsureResult[] = [];
      // dev.yaml is written one repository at a time.
      for (const [index, attempt] of attempts.entries()) {
        try {
          if (attempt.status === "rejected") throw attempt.reason;
          const { canonicalUrl: url, branch } = attempt.value;
          await labels.declareSource(config, { url, branch });
          mirrors.push(attempt.value);
        } catch (error) {
          if (total === 1) throw error;
          failures.push(batchFailure(stripCredentialsFromUrl(sources[index]!), error));
        }
      }
      if (failures.length > 0) {
        throw new BatchError(total, failures, {
          mirrors,
          ...(failures.length > 1 && { usage: "dev mirror ls" }),
        });
      }

      ui.result({
        data: mirrors.length === 1 ? mirrors[0] : mirrors,
        json: args.json,
        text: mirrors.map(describe).join("\n"),
        next: [
          { command: "dev mirror ls", why: "see your reference copies for reading and search" },
        ],
      });
      return 0;
    } catch (error) {
      if (error instanceof BatchError && !args.json)
        for (const item of error.details.mirrors as mirror.MirrorEnsureResult[])
          ui.log(describe(item));
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorListCommand = defineCommand({
  meta: {
    name: "list",
    description: "List all mirrors in /mirrors (optionally filtered by label)",
  },
  args: {
    label: {
      type: "string",
      description: "Only show checkouts of repositories carrying this label",
    },
    "no-state": {
      type: "boolean",
      description: "Only name, path and URL, without running git",
    },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    try {
      const source = { root: config.root, canonicalPrefix: config.canonicalPrefix };
      const items: Array<mirror.MirrorEntry & Partial<mirror.MirrorListItem>> =
        args.state === false ? await mirror.listEntries(source) : await mirror.list(source);
      let shown = items;
      const labelFilter = args.label;
      if (labelFilter) {
        const { sources: declared } = labels.parseDeclaredSources(config.sources);
        const labeledKeys = new Set(
          declared.filter((s) => labelFilter in s.labels).map((s) => normalizeSourceKey(s.url)),
        );
        shown = items.filter(
          (item) => item.sourceUrl && labeledKeys.has(normalizeSourceKey(item.sourceUrl)),
        );
      }

      ui.result({
        data: shown,
        json: args.json,
        text: () => {
          if (shown.length === 0) {
            return ui.empty({
              message: !config.configPath
                ? "No dev root yet, so there are no mirrors to show."
                : labelFilter
                  ? `No mirrors match label '${labelFilter}'.`
                  : "No mirrors created in this root yet.",
              next: !config.configPath
                ? [{ command: "dev init", why: "choose where to keep your work" }]
                : labelFilter
                  ? [{ command: "dev mirror ls", why: "see all reference copies" }]
                  : [
                      {
                        command: "dev mirror add <repository-url>",
                        why: "keep a reference copy for reading and search",
                      },
                    ],
            });
          }
          let out = `Mirrors in ${config.root}:\n`;
          for (const item of shown) {
            if (item.branch === undefined) {
              out += `  ${item.name}${item.sourceUrl ? ` ${item.sourceUrl}` : ""}\n`;
              out += `    path: ${item.path}\n`;
              continue;
            }
            if (item.error) {
              out += `  ${item.name} [unreadable: ${decisiveLine(item.error.message)}]\n`;
              out += `    path: ${item.path}\n`;
              continue;
            }
            const statusStr = item.isClean ? "clean" : "dirty";
            const syncStr = (item.behind ?? 0) > 0 ? `behind ${item.behind}` : "up-to-date";
            out += `  ${item.name} (${item.branch}) [${statusStr}, ${syncStr}]\n`;
            out += `    path: ${item.path}\n`;
          }
          return out.trimEnd();
        },
      });
      return 0;
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

/** Why a mirror was left alone, in words. */
function describeMirrorSkip(reason: string | undefined): string {
  if (reason === "DIVERGED") return "local and remote history diverged";
  if (reason === "AHEAD_COMMITS") return "local commits the remote does not have";
  if (reason === "DIRTY_WORKTREE") return "uncommitted changes";
  if (reason?.startsWith("INSPECT_FAILED: "))
    return `could not read its state: ${decisiveLine(reason.slice(16))}`;
  if (reason?.startsWith("STASH_FAILED: "))
    return `could not stash local edits: ${decisiveLine(reason.slice(14))}`;
  if (reason?.startsWith("REWRITTEN_REMOTE_FAILED: "))
    return `could not follow the rewritten remote: ${decisiveLine(reason.slice(25))}`;
  if (reason?.startsWith("FAST_FORWARD_FAILED: "))
    return `fast-forward failed: ${decisiveLine(reason.slice(21))}`;
  return reason ?? "unknown reason";
}

/** Git's stderr in one line: the last fatal or error line, else the first; --json keeps it all. */
export function decisiveLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.findLast((line) => /^(fatal|error):/.test(line)) ?? lines[0] ?? text;
}

/**
 * A mirror sync in lines: counts first, then only what needs a look. A mirror
 * already at its remote is up to date, not skipped.
 */
export function formatMirrorSync(
  result: mirror.MirrorSyncResult,
  options: { changes?: boolean } = {},
): string[] {
  const upToDate = result.skipped.filter((item) => item.reason === "UP_TO_DATE");
  const skipped = result.skipped.filter((item) => item.reason !== "UP_TO_DATE");
  const total = result.updated.length + result.skipped.length;
  const problems = skipped.length + result.refreshFailures.length;
  const counts = [
    result.updated.length > 0 ? `${result.updated.length} updated` : "",
    upToDate.length > 0 ? `${upToDate.length} up to date` : "",
    skipped.length > 0 ? `${skipped.length} skipped` : "",
  ].filter(Boolean);
  const lines = [
    total === 0
      ? `○ No mirrors created yet.\n${formatNextStep({ command: "dev mirror add <repository-url>", why: "keep a reference copy for reading and search" })}`
      : `${problems > 0 ? "⚠" : result.updated.length > 0 ? "✓" : "○"} ${counts.join(", ")}`,
  ];
  for (const item of [...result.updated, ...result.skipped]) {
    if (item.relinked)
      lines.push(`  ✓ ${item.path} (${item.branch}): Git data rebuilt from the local copy`);
  }
  for (const item of result.updated) {
    lines.push(
      item.rewritten
        ? `  ✓ ${item.path} (${item.branch}): the remote rewrote its history; now follows it. Replaced commits (${item.rewritten.commits}) kept in branch ${item.rewritten.backup}`
        : `  ✓ ${item.path} (${item.branch}): fast-forwarded ${item.behindCount ?? 0} commits`,
    );
  }
  for (const item of skipped) {
    lines.push(`  ⚠ ${item.path} (${item.branch}): ${describeMirrorSkip(item.reason)}`);
  }
  for (const failure of result.refreshFailures) {
    lines.push(`  ⚠ could not fetch ${failure.path}: ${failure.reason}`);
  }
  for (const stash of result.stashed) {
    lines.push(
      `  ⚠ local edits in ${stash.path} (${stash.branch}) were stashed as ${stash.stashName}`,
    );
    if (options.changes) for (const change of stash.changes) lines.push(`      ${change}`);
    lines.push(`    ↳ git -C "${stash.path}" stash apply ${stash.stashSha}`);
  }
  if (result.hookWarning) lines.push(`  ⚠ ${result.hookWarning}`);
  return lines;
}

/** Mirrors created because a label asks for them; nothing when none were missing. */
export function formatLabelMirrors(result: labels.LabelMirrorsResult | undefined): string[] {
  if (!result) return [];
  return [
    ...result.created.map(
      (item) => `✓ mirrored ${item.url} @ ${item.branch} for ${item.labels.join(", ")}`,
    ),
    ...result.failures.map((item) => `⚠ could not mirror ${item.url}: ${item.reason}`),
  ];
}

export const mirrorSyncCommand = defineCommand({
  meta: {
    name: "sync",
    description: "Preserve local edits, then synchronize one or all mirrors",
  },
  args: {
    repository: {
      type: "positional",
      description: "Repository URL, path, or a name dev knows",
      required: false,
    },
    refresh: {
      type: "boolean",
      description: "Fetch remotes before comparing (default, unless --offline)",
    },
    offline: { type: "boolean", description: "Read strictly from local mirror without network" },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    const fetching = !args.offline && args.refresh !== false;
    try {
      // Labels that keep repositories mirrored get their missing mirrors first.
      const labelMirrors =
        fetching && !args.repository
          ? await labels.ensureLabelMirrors(config, {
              resolveExtraHeader: (source) => resolveExtraHeader(config, source),
            })
          : undefined;
      if (fetching && !args.json) ui.info("↻ Fetching mirror remotes...");
      const synced = await mirror.sync({
        root: config.root,
        canonicalPrefix: config.canonicalPrefix,
        source: args.repository,
        refresh: fetching,
        offline: args.offline,
        resolveExtraHeader: (source) => resolveExtraHeader(config, source),
        globalHooks: config.hooks,
      });

      const result = { ...synced, labelMirrors };
      ui.result({
        data: result,
        json: args.json,
        text: () => {
          if (!config.configPath)
            return ui.empty({
              message: "No dev root yet, so there are no mirrors to update.",
              next: [{ command: "dev init", why: "choose where to keep your work" }],
            });
          const lines = [
            ...formatLabelMirrors(labelMirrors),
            ...formatMirrorSync(result, { changes: true }),
          ];
          if (!fetching)
            lines.push("Remotes not fetched (--offline); compared with the last fetch.");
          const stages = result.trace.stages
            .map((stage) => `${stage.name} ${(stage.ms / 1000).toFixed(1)}s`)
            .join(", ");
          lines.push("", `Done in ${(result.trace.totalMs / 1000).toFixed(1)}s (${stages}).`);
          return lines.join("\n");
        },
      });
      await emit(createPluginBase(config.root, config), "mirror:sync:after", {
        root: config.root,
        updated: result.updated
          .filter((u) => u.sourceUrl)
          .map((u) => ({ sourceKey: normalizeSourceKey(u.sourceUrl!), revision: u.branch })),
      });
      return reportExitCode(mirrorSyncFailures(result).length > 0 ? 1 : 0);
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorTrackCommand = defineCommand({
  meta: {
    name: "track",
    description: "Set up a sibling worktree tracking an additional branch",
  },
  args: {
    repository: {
      type: "positional",
      description: "Repository URL, path, or a name dev knows",
      required: false,
    },
    branchName: {
      type: "positional",
      description: "Branch to check out and track",
      required: false,
    },
    branch: { type: "string", description: "Branch to track" },
    name: { type: "string", description: "Custom alias name" },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    const source = await resolveMirrorSourceInput({
      value: args.repository,
      root: config.root,
      canonicalPrefix: config.canonicalPrefix,
      command: "mirror track",
      usage: "dev mirror track <repository> [branchName] [--branch <branch>]",
    });
    const branch = await resolveTextInput({
      value: args.branchName || args.branch,
      message: "Branch to track",
      hint: "Keep a reference copy of this branch for reading and search.",
      required: {
        command: "mirror track",
        field: "branch",
        usage: "dev mirror track <repository> [branchName] [--branch <branch>]",
        description: "Branch to track",
      },
    });

    try {
      const extraHeader = await resolveExtraHeader(config, source.value);
      const result = await mirror.track({
        root: config.root,
        canonicalPrefix: config.canonicalPrefix,
        source: source.value,
        branch: branch.value,
        alias: args.name,
        extraHeader,
      });

      ui.result({
        data: result,
        json: args.json,
        text: result.created
          ? `✓ Tracking ${result.branch} at ${result.path}`
          : `○ ${result.branch} is already tracked at ${result.path}`,
        next: [{ command: "dev mirror ls", why: "see your reference copies" }],
      });
      return 0;
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorUntrackCommand = defineCommand({
  meta: {
    name: "untrack",
    description: "Remove a sibling worktree for a secondary branch",
  },
  args: {
    repository: {
      type: "positional",
      description: "Repository URL, path, or a name dev knows",
      required: false,
    },
    branchName: { type: "positional", description: "Branch worktree to remove", required: false },
    branch: { type: "string", description: "Branch to untrack" },
    name: { type: "string", description: "Custom alias name" },
    yes: { type: "boolean", description: "Skip confirmation; refuse modified or untracked files" },
    force: {
      type: "boolean",
      description: "Confirm removal even with modified or untracked files",
    },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    const source = await resolveMirrorSourceInput({
      value: args.repository,
      root: config.root,
      canonicalPrefix: config.canonicalPrefix,
      command: "mirror untrack",
      usage: "dev mirror untrack <repository> [branchName] [--branch <branch>]",
    });
    const branch = await resolveTextInput({
      value: args.branchName || args.branch,
      message: "Branch to untrack",
      hint: "Stop updating this reference branch; other mirrors stay.",
      required: {
        command: "mirror untrack",
        field: "branch",
        usage: "dev mirror untrack <repository> [branchName] [--branch <branch>]",
        description: "Branch to untrack",
      },
    });
    const confirmed = await resolveConfirmation({
      confirmed: args.yes || args.force,
      message: `Untrack branch '${branch.value}'?`,
      hint: "Yes removes this reference copy; No keeps it.",
      required: {
        command: "mirror untrack",
        field: "confirmation",
        usage: "dev mirror untrack <repository> [branchName] [--branch <branch>] --yes",
        description: "Explicit confirmation (--yes)",
      },
    });
    if (!confirmed) {
      ui.info("Cancelled.");
      return 0;
    }

    try {
      const result = await mirror.untrack({
        root: config.root,
        canonicalPrefix: config.canonicalPrefix,
        source: source.value,
        branch: branch.value,
        alias: args.name,
        force: args.force,
      });

      ui.result({
        data: result,
        json: args.json,
        text: `✓ Stopped tracking the mirror at ${result.path}`,
        next: [{ command: "dev mirror ls", why: "see the remaining reference copies" }],
      });
      return 0;
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorPickCommand = defineCommand({
  meta: {
    name: "pick",
    description: "Interactive picker for mirrors and branches",
  },
  args: {
    filter: { type: "positional", description: "Optional name filter", required: false },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    const ambient = getAmbient();
    try {
      let items = await mirror.list({ root: config.root, canonicalPrefix: config.canonicalPrefix });
      const filter = args.filter?.toLowerCase();
      if (filter) {
        items = items.filter(
          (item) =>
            item.name.toLowerCase().includes(filter) || item.path.toLowerCase().includes(filter),
        );
      }

      if (canPrompt(ambient)) {
        const selected = await resolveChoiceInput({
          choices: async () =>
            items.map((item) => ({
              label: `${item.name} (${item.branch})`,
              value: item.path,
            })),
          message: "Select mirror",
          hint: "Print this reference copy path for reading, search and agents.",
          required: {
            command: "mirror pick",
            field: "mirror",
            usage: "dev mirror pick [filter]",
            description: "Mirror",
          },
        });
        ui.log(selected.value);
        return 0;
      }

      ui.result({
        data: items,
        json: args.json,
        text: () => {
          if (items.length === 0)
            return ui.empty({
              message: !config.configPath
                ? "No dev root yet, so there are no mirrors to show."
                : filter
                  ? `No mirrors match '${filter}'.`
                  : "No mirrors created in this root yet.",
              next: !config.configPath
                ? [{ command: "dev init", why: "choose where to keep your work" }]
                : filter
                  ? [{ command: "dev mirror ls", why: "see all reference copies" }]
                  : [
                      {
                        command: "dev mirror add <repository-url>",
                        why: "keep a reference copy for reading and search",
                      },
                    ],
            });
          let out = `Mirrors in ${config.root}:\n`;
          for (const item of items) {
            out += `  - ${item.name} (${item.branch}) -> ${item.path}\n`;
          }
          return out.trimEnd();
        },
      });
      return 0;
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorFilesCommand = defineCommand({
  meta: {
    name: "files",
    description: "List one folder of a mirror, a page at a time, for tools that browse it",
  },
  args: {
    mirror: {
      type: "positional",
      description: "Mirror name, as dev mirror ls shows it; owner/name when two share it",
      required: true,
    },
    path: {
      type: "positional",
      description:
        "Folder inside the mirror, relative to it or absolute; the mirror folder by default",
      required: false,
    },
    offset: { type: "string", description: "First entry to list (0-based)", default: "0" },
    limit: { type: "string", description: "Entries per page, 1 to 500", default: "100" },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const config = getActiveConfig(args.root);
    try {
      const path = await mirror.findPath({
        root: config.root,
        canonicalPrefix: config.canonicalPrefix,
        name: args.mirror,
      });
      const page = await listFiles(path, "mirror", args.path, {
        offset: Number(args.offset) || 0,
        limit: Number(args.limit) || undefined,
      });
      ui.result({
        data: { mirror: args.mirror, ...page },
        json: args.json,
        text: () =>
          [
            ...page.entries.map((entry) => `${entry.name}${entry.directory ? "/" : ""}`),
            ...(page.offset + page.entries.length < page.total
              ? [
                  `… ${page.total - page.offset - page.entries.length} more; --offset ${page.offset + page.limit}`,
                ]
              : []),
          ].join("\n"),
      });
      return 0;
    } catch (error) {
      return reportMirrorError(error, config, args.json);
    }
  },
});

export const mirrorCommand = defineCommand({
  meta: {
    name: "mirror",
    description: "Keep reference copies of repositories for reading and search",
  },
  args: mirrorListCommand.args,
  subCommands: {
    add: mirrorAddCommand,
    list: mirrorListCommand,
    ls: mirrorListCommand,
    sync: mirrorSyncCommand,
    track: mirrorTrackCommand,
    untrack: mirrorUntrackCommand,
    pick: mirrorPickCommand,
    files: mirrorFilesCommand,
  },
  async run({ rawArgs }) {
    if (await hasExplicitSubcommand(mirrorCommand, rawArgs)) return;
    return await runNestedCommand(mirrorListCommand, rawArgs);
  },
});
