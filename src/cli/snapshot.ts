import { defineCommand } from "citty";
import { getGlobalConfigPath } from "../global.ts";
import { SNAPSHOT_SECTIONS, snapshot, type SnapshotSection } from "../snapshot.ts";
import { ui } from "../ui.ts";
import { getActiveConfig, getAmbient } from "./context.ts";
import { reportError } from "./errors.ts";

class SnapshotArgumentError extends Error {
  readonly code = "INVALID_ARGUMENT";
  constructor(
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
  }
}

function parseSections(value: string | undefined): SnapshotSection[] | undefined {
  if (value === undefined) return undefined;
  const sections = value
    .split(",")
    .map((section) => section.trim())
    .filter(Boolean);
  const unknown = sections.filter(
    (section) => !(SNAPSHOT_SECTIONS as readonly string[]).includes(section),
  );
  if (unknown.length > 0 || sections.length === 0) {
    throw new SnapshotArgumentError(
      `Unknown snapshot section '${unknown.join(", ") || value}'. Sections: ${SNAPSHOT_SECTIONS.join(", ")}.`,
      { usage: `dev snapshot --sections ${SNAPSHOT_SECTIONS.join(",")} --json` },
    );
  }
  return sections as SnapshotSection[];
}

export const snapshotCommand = defineCommand({
  meta: {
    name: "snapshot",
    description: "Read roots, workspaces, mirrors and status at once, for tools",
  },
  args: {
    sections: {
      type: "string",
      description: `Comma-separated sections to read: ${SNAPSHOT_SECTIONS.join(", ")} (default: all)`,
    },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    try {
      const sections = parseSections(args.sections);
      const config = getActiveConfig(args.root);
      const ambient = getAmbient();
      const result = await snapshot({
        root: config.root,
        rootSource: config.rootSource,
        workspacePrefix: config.workspacePrefix,
        canonicalPrefix: config.canonicalPrefix,
        globalConfigPath: getGlobalConfigPath(ambient.env.HOME || ambient.env.USERPROFILE),
        sections,
      });
      ui.result({
        data: result,
        json: args.json,
        text: () => {
          const lines = [`Root: ${result.root.path}`];
          if (result.roots) lines.push(`Roots: ${result.roots.length}`);
          if (result.workspaces) lines.push(`Workspaces: ${result.workspaces.length}`);
          if (result.mirrors) lines.push(`Mirrors: ${result.mirrors.length}`);
          if (result.status) {
            const attention = Object.values(result.status).filter((status) => !status.isClean);
            lines.push(`Workspaces needing attention: ${attention.length}`);
          }
          for (const error of result.errors) {
            lines.push(
              `✗ ${error.section}${error.workspace ? ` ${error.workspace}` : ""}: ${error.message}`,
            );
          }
          return lines.join("\n");
        },
      });
      return 0;
    } catch (error) {
      return reportError(error, args.json);
    }
  },
});
