import { join } from "node:path";
import type { RuntimeConfig } from "../config.ts";
import * as git from "../git.ts";
import * as mirror from "../mirror.ts";
import { devDir, deriveCanonicalParts } from "../paths.ts";
import { parseDeclaredSources, resolveLabelAssignments, resolveLabeledSources } from "../labels.ts";
import type { Plugin, PluginFactory, PluginBase } from "./events.ts";

export interface QmdPluginConfig {
  /** Invocation: PATH shim, absolute path, or "mise exec -q -- qmd" split on
   * whitespace. Default "qmd". */
  command: string;
  /** scoped (default): <root>/.dev/plugins/qmd | global: qmd's own registry
   * | any other value: absolute config dir. */
  config_dir: string;
}

export function parseQmdConfig(raw: Record<string, unknown> | undefined): QmdPluginConfig {
  const rawqmd = (raw?.qmd ?? {}) as Record<string, unknown>;
  const command =
    typeof rawqmd.command === "string" && rawqmd.command.trim() ? rawqmd.command.trim() : "qmd";
  const configDir =
    typeof rawqmd.config_dir === "string" && rawqmd.config_dir.trim()
      ? rawqmd.config_dir.trim()
      : "scoped";
  return { command, config_dir: configDir };
}

/** The env every qmd invocation must run under: QMD_CONFIG_DIR scoped to the
 * dev root by default, keeping each root's registry isolated and rebuildable. */
export function qmdEnv(base: PluginBase, config: QmdPluginConfig): Record<string, string> {
  const dir =
    config.config_dir === "scoped"
      ? join(devDir({ root: base.root }), "plugins", "qmd")
      : config.config_dir === "global"
        ? ""
        : config.config_dir;
  return dir ? { QMD_CONFIG_DIR: dir } : {};
}

function splitCommand(config: QmdPluginConfig): { bin: string; prefix: string[] } {
  const parts = config.command.split(/\s+/).filter(Boolean);
  return { bin: parts[parts.length - 1]!, prefix: parts.slice(0, -1) };
}

async function qmd(
  base: PluginBase,
  config: QmdPluginConfig,
  args: string[],
  options: { stdio?: "pipe" | "inherit" } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { bin, prefix } = splitCommand(config);
  return base.shell.runCommand(bin, [...prefix, ...args], {
    env: qmdEnv(base, config),
    stdio: options.stdio,
  });
}

function collectionName(label: string, checkoutPath: string): string {
  const repoFolder = deriveCanonicalParts(checkoutPath).repo;
  return `${label}--${repoFolder}`;
}

export const DEFAULT_QMD_LABEL_PREFIX = "index:";

export function qmdSyncLabels(config: RuntimeConfig, explicitLabel?: string): string[] {
  if (explicitLabel) return [explicitLabel];
  const labels = new Set<string>();
  const { sources } = parseDeclaredSources(config.sources);
  for (const source of sources) {
    for (const label of Object.keys(source.labels)) labels.add(label);
  }
  return [...labels].filter((label) => label.startsWith(DEFAULT_QMD_LABEL_PREFIX)).sort();
}

/** Reconciles index labels only against existing mirror checkouts. Mirror
 * creation belongs to the label command's explicit sync decision; embedding
 * stays opt-in via dev qmd sync. */
async function reconcileIndexLabel(
  base: PluginBase,
  config: QmdPluginConfig,
  label: string,
): Promise<void> {
  if (!label.startsWith(DEFAULT_QMD_LABEL_PREFIX) || qmdSyncLabels(base.config).length === 0)
    return;
  const { matches } = resolveLabelAssignments(base.config, label);
  const checkouts = await mirror.list({
    root: base.root,
    canonicalPrefix: base.config.canonicalPrefix,
  });
  const desired = new Map<string, string>();
  for (const { source } of matches) {
    const expectedName =
      source.path?.split(/[\\/]/).filter(Boolean).pop() ??
      deriveCanonicalParts(source.url, base.config.canonicalPrefix).repo;
    const checkout = checkouts.find(
      (item) =>
        item.sourceUrl !== undefined &&
        git.normalizeSourceKey(item.sourceUrl) === git.normalizeSourceKey(source.url) &&
        (source.branch === undefined ? item.name === expectedName : item.branch === source.branch),
    );
    if (checkout) desired.set(collectionName(label, checkout.path), checkout.path);
  }
  const failed = await reconcileCollections(base, config, label, desired, { embed: false });
  if (failed) throw new Error(`qmd ${failed.step} failed: ${failed.stderr}`);
}

export function createQmdPlugin(base: PluginBase): Plugin {
  const config = parseQmdConfig(base.config.plugins);

  return {
    name: "qmd",

    async run(args) {
      const sub = String(args.subcommand ?? "");

      if (sub === "x") {
        // qmd writes to the terminal itself: exact bytes, streamed, MCP stdio included.
        const passthrough = (args.passthrough as string[]) ?? [];
        return (await qmd(base, config, passthrough, { stdio: "inherit" })).exitCode;
      }

      base.ui.error(`Unknown qmd subcommand '${sub}'. Use 'x'.`);
      return 1;
    },

    hooks: {
      // Freshness: checkouts may have been fast-forwarded by mirror sync.
      // qmd update is delta and cheap; never embed here (heavy, opt-in).
      // A root without index:* labels does not use qmd: stay silent there.
      "mirror:sync:after": async (b, data) => {
        if (data.updated.length === 0) return;
        if (qmdSyncLabels(b.config).length === 0) return;
        await qmd(b, config, ["update"]);
      },
      "label:add:after": (b, data) => reconcileIndexLabel(b, config, data.label),
      "label:rm:after": (b, data) => reconcileIndexLabel(b, config, data.label),
    },
  };
}

export interface QmdSyncResult {
  exitCode: 0;
  labels: Array<{ label: string; collections: number }>;
  warnings: string[];
}

/** A qmd step failed; the details keep what qmd said and returned. */
export class QmdError extends Error {
  readonly code = "QMD_FAILED";
  constructor(
    readonly details: { args: string[]; exitCode: number; step: string; stderr: string },
  ) {
    super(`qmd ${details.step} failed: ${details.stderr.trim()}`);
    this.name = "QmdError";
  }
}

/** Reconciles one collection per labeled repository. No labels is an empty
 * state, not a failure; a label error or a failed qmd step is thrown. */
export async function syncCollections(
  base: PluginBase,
  config: QmdPluginConfig,
  opts: { label?: string; noEmbed: boolean },
): Promise<QmdSyncResult> {
  const result: QmdSyncResult = { exitCode: 0, labels: [], warnings: [] };
  const labels = qmdSyncLabels(base.config, opts.label);
  let firstFailure: QmdFailure | null = null;
  for (const [index, label] of labels.entries()) {
    const resolved = await resolveLabeledSources(base.config, label);
    result.warnings.push(...resolved.warnings);

    const desired = new Map<string, string>();
    for (const source of resolved.sources) {
      desired.set(collectionName(label, source.checkoutPath), source.checkoutPath);
    }

    const update = index === labels.length - 1;
    const embed = update && !opts.noEmbed;
    const failed = await reconcileCollections(base, config, label, desired, { update, embed });
    if (failed) firstFailure ??= failed;
    result.labels.push({ label, collections: desired.size });
  }
  if (firstFailure) throw new QmdError(firstFailure);
  return result;
}

interface QmdFailure {
  code: "QMD_FAILED";
  args: string[];
  exitCode: number;
  step: string;
  stderr: string;
}

/** Reconciles owned collections (`<label>--*`) toward `desired`: removes
 * stale and adds missing entries. The caller may defer the shared update and
 * embed passes while reconciling several label groups. One collection that
 * fails does not stop the others or the reindex; the first failure is returned. */
export async function reconcileCollections(
  base: PluginBase,
  config: QmdPluginConfig,
  label: string,
  desired: Map<string, string>,
  opts: { update?: boolean; embed: boolean } = { update: true, embed: true },
): Promise<QmdFailure | null> {
  const listArgs = ["collection", "list"];
  const list = await qmd(base, config, listArgs);
  if (list.exitCode !== 0) {
    return {
      code: "QMD_FAILED",
      args: listArgs,
      exitCode: list.exitCode,
      step: "collection list",
      stderr: list.stderr || list.stdout,
    };
  }
  const ownedNames = new Set(
    list.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith(`${label}--`))
      .map((line) => line.split(/\s+/)[0]!),
  );

  let failure: QmdFailure | null = null;
  for (const name of ownedNames) {
    if (desired.has(name)) continue;
    const args = ["collection", "remove", name];
    const removed = await qmd(base, config, args);
    if (removed.exitCode !== 0) {
      failure ??= {
        code: "QMD_FAILED",
        args,
        exitCode: removed.exitCode,
        step: "collection remove",
        stderr: removed.stderr || removed.stdout,
      };
    }
  }

  for (const [name, path] of desired) {
    if (ownedNames.has(name)) continue;
    const args = ["collection", "add", path, "--name", name];
    const added = await qmd(base, config, args);
    if (added.exitCode === 0) continue;

    const verify = await qmd(base, config, listArgs);
    if (verify.exitCode !== 0) {
      return {
        code: "QMD_FAILED",
        args: listArgs,
        exitCode: verify.exitCode,
        step: "collection list",
        stderr: verify.stderr || verify.stdout,
      };
    }
    const present = verify.stdout.split("\n").some((line) => line.trim().split(/\s+/)[0] === name);
    if (!present) {
      failure ??= {
        code: "QMD_FAILED",
        args,
        exitCode: added.exitCode,
        step: "collection add",
        stderr: added.stderr || added.stdout,
      };
    }
  }

  if (opts.update === false) return failure;

  const updateArgs = ["update"];
  const update = await qmd(base, config, updateArgs);
  if (update.exitCode !== 0) {
    return {
      code: "QMD_FAILED",
      args: updateArgs,
      exitCode: update.exitCode,
      step: "update",
      stderr: update.stderr || update.stdout,
    };
  }

  if (opts.embed) {
    const args = ["embed"];
    const embed = await qmd(base, config, args);
    if (embed.exitCode !== 0) {
      return {
        code: "QMD_FAILED",
        args,
        exitCode: embed.exitCode,
        step: "embed",
        stderr: embed.stderr || embed.stdout,
      };
    }
  }
  return failure;
}

export const qmdFactory: PluginFactory = createQmdPlugin;
