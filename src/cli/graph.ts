import { defineCommand } from "citty";
import { findWorkspaceFlag, getActiveConfig, getAmbient } from "./context.ts";
import { reportError } from "./errors.ts";
import { resolveTextInput } from "./input.ts";
import { hasExplicitSubcommand, runNestedCommand } from "./run.ts";
import { resolveWorkspaceInput } from "./workspace-input.ts";
import { updateConfig } from "../config.ts";
import { updateWorkspace } from "../manifest.ts";
import {
  askWorkspace,
  GraphifyError,
  graphifySettings,
  syncWorkspace,
  type MapAnswer,
  type MapResult,
} from "../plugins/graphify.ts";
import { createPluginBase } from "../plugins/index.ts";
import { ui } from "../ui.ts";
import { deriveWorkspacePath, loadWorkspaceContext, WorkspaceError } from "../ws.ts";

const workspaceArgs = {
  ws: { type: "string", description: "Target workspace name (default: the current one)" },
  root: { type: "string", description: "Explicit dev root directory" },
  json: { type: "boolean", description: "Output in structured JSON format" },
} as const;

async function openWorkspace(args: { ws?: string; root?: string }, command: string, usage: string) {
  const config = getActiveConfig(args.root);
  const { value: workspace } = await resolveWorkspaceInput({
    value: args.ws || findWorkspaceFlag(getAmbient().argv),
    root: config.root,
    workspacePrefix: config.workspacePrefix,
    command,
    usage,
  });
  // Reports an unknown workspace the way every other command does.
  await loadWorkspaceContext(config.root, workspace, undefined, config.workspacePrefix, true);
  return {
    workspace,
    path: deriveWorkspacePath(config.root, workspace, config.workspacePrefix),
    base: createPluginBase(config.root, config),
    command: graphifySettings(config).command,
  };
}

function describeGap(result: MapResult | MapAnswer): string {
  if (result.status === "failed") return `✗ ${result.mount}: ${result.error}`;
  if (result.status === "no_code") return `○ ${result.mount}: no code to map`;
  if (result.status === "not_checked_out") return `○ ${result.mount}: not checked out`;
  if (result.status === "no_match") return `○ ${result.mount}: nothing matched`;
  return `✓ ${result.mount}: mapped`;
}

function noRepositories(workspace: string): void {
  ui.empty({
    message: `Workspace '${workspace}' has no repositories to map.`,
    next: [
      { command: `dev ws add <repository-url> --ws ${workspace}`, why: "add one to the task" },
    ],
  });
}

function failWhen(
  condition: boolean,
  workspace: string,
  repositories: Array<MapResult | MapAnswer>,
): void {
  if (!condition) return;
  const failed = repositories.filter((result) => result.status === "failed");
  throw new GraphifyError(
    "GRAPHIFY_FAILED",
    `Graphify failed in ${failed.length} of ${repositories.length} repositories of '${workspace}':\n${failed.map(describeGap).join("\n")}`,
    { workspace, repositories },
  );
}

export const graphSyncCommand = defineCommand({
  meta: {
    name: "sync",
    description: "Create or refresh the code map of each repository in a workspace",
  },
  args: workspaceArgs,
  async run({ args }) {
    try {
      const target = await openWorkspace(args, "graph sync", "dev graph sync [--ws <name>]");
      const repositories = await syncWorkspace(target.base, target.command, target.path);
      failWhen(
        repositories.some((map) => map.status === "failed"),
        target.workspace,
        repositories,
      );
      ui.result({
        data: { workspace: target.workspace, repositories },
        json: args.json,
        text: () =>
          repositories.length === 0
            ? noRepositories(target.workspace)
            : repositories.map(describeGap).join("\n"),
        next: repositories.some((map) => map.status === "ready")
          ? [{ command: 'dev graph query "<question>"', why: "ask where code is and who uses it" }]
          : undefined,
      });
      return 0;
    } catch (error) {
      return reportError(error, args.json);
    }
  },
});

export const graphQueryCommand = defineCommand({
  meta: {
    name: "query",
    description:
      "Ask the code maps of a workspace, refreshed first; graphify options go after -- (dev graph query <question> -- --depth 2)",
  },
  args: {
    question: { type: "positional", description: "Question or symbol name", required: false },
    mount: { type: "string", description: "Ask only this repository" },
    ...workspaceArgs,
  },
  async run({ args, rawArgs }) {
    try {
      const boundary = rawArgs.indexOf("--");
      const extras = boundary === -1 ? [] : rawArgs.slice(boundary + 1);
      // citty lists the words after `--` as positionals too, at the end.
      const words = args._.slice(0, args._.length - extras.length);
      const question = await resolveTextInput({
        value: words.join(" ") || undefined,
        message: "What do you want to know about the code?",
        hint: "Name a function, class or file for the best answer.",
        required: {
          command: "graph query",
          field: "question",
          usage: 'dev graph query "<question>" [--ws <name>]',
          description: "Question or symbol name",
        },
      });
      const target = await openWorkspace(
        args,
        "graph query",
        'dev graph query "<question>" [--ws <name>]',
      );
      const repositories = await askWorkspace(
        target.base,
        target.command,
        target.path,
        question.value,
        { mount: args.mount, extras },
      );
      const failed = repositories.filter((result) => result.status === "failed");
      failWhen(
        failed.length > 0 && !repositories.some((result) => "answer" in result),
        target.workspace,
        repositories,
      );
      ui.result({
        data: { workspace: target.workspace, question: question.value, repositories },
        json: args.json,
        text: () =>
          repositories.length === 0
            ? noRepositories(target.workspace)
            : repositories
                .filter((result) => result.status !== "failed")
                .map((result) =>
                  "answer" in result
                    ? `== ${result.mount} ==\n${result.answer}`
                    : describeGap(result),
                )
                .join("\n\n"),
      });
      if (!args.json) for (const result of failed) ui.warn(describeGap(result));
      return 0;
    } catch (error) {
      return reportError(error, args.json);
    }
  },
});

interface SwitchTarget {
  scope: "workspace" | "root";
  workspace?: string;
  path: string;
}

/** Like npm: the current workspace by default, the whole root with `-g`. */
async function saveChoice(
  enabled: boolean,
  args: { global?: boolean; ws?: string; root?: string },
): Promise<SwitchTarget> {
  const config = getActiveConfig(args.root);
  const named = args.ws || findWorkspaceFlag(getAmbient().argv);
  if (args.global) {
    if (named) {
      throw new WorkspaceError(
        "CONFLICTING_OPTIONS",
        "-g covers the whole root and --ws covers one workspace; pass only one of them.",
      );
    }
    if (!config.configPath?.endsWith(".yaml")) {
      throw new WorkspaceError("ROOT_NOT_FOUND", "There is no dev.yaml to save this in.", {
        usage: "dev init",
      });
    }
    await updateConfig(config.configPath, (doc) => {
      doc.setIn(["plugins", "graphify", "enabled"], enabled);
    });
    return { scope: "root", path: config.configPath };
  }

  const command = `graph ${enabled ? "enable" : "disable"}`;
  const { value: workspace } = await resolveWorkspaceInput({
    value: named,
    root: config.root,
    workspacePrefix: config.workspacePrefix,
    command,
    usage: `dev ${command} [--ws <name> | -g]`,
  });
  const { manifestPath } = await loadWorkspaceContext(
    config.root,
    workspace,
    undefined,
    config.workspacePrefix,
    true,
  );
  await updateWorkspace(manifestPath, ({ manifest }) => {
    manifest.graphify = enabled;
  });
  return { scope: "workspace", workspace, path: manifestPath };
}

function switchCommand(enabled: boolean) {
  return defineCommand({
    meta: {
      name: enabled ? "enable" : "disable",
      description: enabled
        ? "Map code automatically in this workspace, or in the whole root with -g"
        : "Stop mapping automatically in this workspace, or in the whole root with -g; existing maps stay",
    },
    args: {
      global: {
        type: "boolean",
        alias: "g",
        description: "The whole root: every workspace that does not choose for itself",
      },
      ...workspaceArgs,
    },
    async run({ args }) {
      try {
        const target = await saveChoice(enabled, args);
        const covers = target.workspace
          ? `workspace '${target.workspace}'`
          : "every workspace in this root that does not choose for itself";
        ui.result({
          data: { enabled, ...target },
          json: args.json,
          text: `✓ Automatic code maps are ${enabled ? "on" : "off"} for ${covers}.`,
          next: enabled
            ? [
                {
                  command: `dev graph sync --ws ${target.workspace ?? "<name>"}`,
                  why: target.workspace ? "map it now" : "map a workspace you already have",
                },
              ]
            : undefined,
        });
        return 0;
      } catch (error) {
        return reportError(error, args.json);
      }
    },
  });
}

export const graphCommand = defineCommand({
  meta: {
    name: "graph",
    description: "Map the code of a workspace with Graphify and ask about it",
  },
  args: graphSyncCommand.args,
  subCommands: {
    sync: graphSyncCommand,
    query: graphQueryCommand,
    enable: switchCommand(true),
    disable: switchCommand(false),
  },
  async run({ rawArgs }) {
    if (await hasExplicitSubcommand(graphCommand, rawArgs)) return;
    return await runNestedCommand(graphSyncCommand, rawArgs);
  },
});
