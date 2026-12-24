import { defineCommand } from "citty";
import * as pr from "../pr.ts";
import * as cache from "../cache.ts";
import { createAzureDevOps, parseAzureDevOpsRepositoryUrl } from "../ado.ts";
import { createGitHubClient, type GitHubRawPullRequest } from "../github.ts";
import {
  resolveAzureDevOpsCredential,
  resolveExtraHeader,
  resolveGitHubCredential,
} from "../credentials.ts";
import * as labels from "../labels.ts";
import { normalizeSourceKey } from "../git.ts";
import { CancelledError, ui } from "../ui.ts";
import * as shell from "../shell.ts";
import { reportError, reportExitCode } from "./errors.ts";
import { announceMounts, hasCodeMap, warnHealFailures } from "./ws.ts";
import * as ws from "../ws.ts";
import * as fs from "../fs.ts";
import {
  derivePullRequestWorkspaceName,
  parseGitHubPullRequestUrl,
  parsePullRequestUrl,
  type GitHubPullRequestReference,
  type PullRequestUrlReference,
} from "../pr-workspace.ts";
import { canPrompt, findWorkspaceFlag, getActiveConfig, getAmbient } from "./context.ts";
import type { ProviderConfig, RuntimeConfig } from "../config.ts";
import { parsePositiveInteger, resolveChoiceInput, resolveDualInput } from "./input.ts";
import { resolveRepositoryInput } from "./repository-input.ts";
import { hasExplicitSubcommand, runNestedCommand } from "./run.ts";
import { resolveWorkspaceQueryContext } from "./workspace-input.ts";

type AzureDevOpsProvider = Extract<ProviderConfig, { type: "azure_devops" }>;

function adoTenant(org: string): string {
  return org.includes("/") ? org : `dev.azure.com/${org}`;
}

function providerTenant(provider: ProviderConfig): string {
  return provider.type === "github"
    ? `github.com/${provider.owner}`
    : adoTenant(provider.organization);
}

function parseGitHubRepositoryUrl(url: string): { owner: string; repository: string } | undefined {
  const match = /^github\.com\/([^/]+)\/([^/]+)$/i.exec(normalizeSourceKey(url));
  return match ? { owner: match[1]!, repository: match[2]! } : undefined;
}

function limitMessage(scope: string, limit: number): string {
  return `${scope}: the provider returned its limit of ${limit} pull requests; older ones are not shown.`;
}

/** The GitHub pull request a reference means, or undefined when it is an Azure DevOps one. */
function resolveGitHubPullRequest(input: {
  parsedUrl?: PullRequestUrlReference;
  selected?: cache.PullRequestRecord;
  id?: number;
  repo?: string;
  provider?: string;
  config: RuntimeConfig;
  cached: cache.PullRequestRecord[];
}): GitHubPullRequestReference | undefined {
  if (input.parsedUrl) return input.parsedUrl.provider === "github" ? input.parsedUrl : undefined;
  if (input.selected) return parseGitHubPullRequestUrl(input.selected.url);
  if (input.id === undefined) return undefined;
  const providers = input.config.providers.filter(
    (provider) => !input.provider || provider.id === input.provider,
  );
  const tenants = new Set(providers.map(providerTenant));
  const matches = input.cached.filter(
    (record) =>
      record.id === input.id &&
      (!input.repo || record.repository === input.repo) &&
      (!input.provider || tenants.has(record.tenant)),
  );
  if (matches.length === 1) return parseGitHubPullRequestUrl(matches[0]!.url);
  const only = providers.length === 1 ? providers[0]! : undefined;
  return only?.type === "github" && input.repo
    ? { owner: only.owner, repository: input.repo, pullRequestId: input.id }
    : undefined;
}

async function fetchGitHubPullRequest(
  config: RuntimeConfig,
  reference: GitHubPullRequestReference,
): Promise<{ record: cache.PullRequestRecord; raw: GitHubRawPullRequest }> {
  // A public pull request is readable without a login.
  const token = await resolveGitHubCredential(config).then(
    (credential) => credential.token,
    () => undefined,
  );
  const raw = await createGitHubClient({ token }).getPullRequest(
    reference.owner,
    reference.repository,
    reference.pullRequestId,
  );
  const provider = config.providers.find(
    (candidate) =>
      candidate.type === "github" &&
      candidate.owner.toLowerCase() === reference.owner.toLowerCase(),
  );
  const record = pr.normalizeGitHubPullRequest(raw, {
    tenant: provider ? providerTenant(provider) : `github.com/${reference.owner}`,
    owner: reference.owner,
    name: reference.repository,
  });
  return { record, raw };
}

const DEFAULT_PR_SELECTION = "mine-open";

export const prListCommand = defineCommand({
  meta: {
    name: "list",
    description: "List open pull requests across all configured providers",
  },
  args: {
    repository: {
      type: "positional",
      description: "Repository URL, path, or a name dev knows",
      required: false,
    },
    repo: {
      type: "string",
      description:
        "Target repository; when the positional is also given, both must name the same repository",
    },
    interactive: {
      type: "boolean",
      alias: "i",
      description: "Pick one repository from those dev knows",
    },
    label: { type: "string", description: "Limit to repositories carrying a dev-cli label" },
    mine: {
      type: "boolean",
      description: "Show pull requests I wrote or am asked to review (default)",
    },
    all: { type: "boolean", description: "Show all pull requests instead of only mine" },
    status: {
      type: "string",
      description: `Status to list: open, completed, abandoned, closed (completed and abandoned), or all (default: ${pr.DEFAULT_PR_LIST_STATUS})`,
    },
    provider: { type: "string", description: "Limit to a specific provider id" },
    offline: {
      type: "boolean",
      description: "Read the last synchronized pull requests from the local cache, without network",
    },
    project: { type: "string", description: "Filter by Azure DevOps project" },
    ws: { type: "string", description: "Use repositories from a workspace" },
    limit: {
      type: "string",
      description: `Positive integer maximum results (default: ${pr.DEFAULT_PR_LIST_LIMIT === Infinity ? "all" : pr.DEFAULT_PR_LIST_LIMIT})`,
    },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const requestedLimit =
      args.limit === undefined
        ? undefined
        : parsePositiveInteger(args.limit, "--limit", "dev pr list --limit <count>");
    const config = getActiveConfig(args.root);
    const requestedRepository = resolveDualInput(args.repository, args.repo, {
      command: "pr list",
      usage: "dev pr list [repository] [--repo <name>]",
      positionalName: "repository",
      flagName: "--repo",
    });
    const requestedLabel = args.label;
    const workspaceContext = await resolveWorkspaceQueryContext({
      value: args.ws || findWorkspaceFlag(getAmbient().argv),
      root: config.root,
      workspacePrefix: config.workspacePrefix,
    });
    const requestedStatus = args.status;
    if (requestedStatus !== undefined && !pr.isPullRequestStatusFilter(requestedStatus)) {
      return reportError(
        `Unknown --status '${requestedStatus}'. Use one of: ${pr.PULL_REQUEST_STATUS_FILTERS.join(", ")}.`,
        args.json,
      );
    }
    const { status: statusFilter, limit } = pr.resolvePullRequestListOptions({
      status: requestedStatus,
      limit: requestedLimit,
    });
    // --project names an Azure DevOps project; on GitHub only the owner itself matches it.
    const providers = config.providers.filter(
      (provider) =>
        (!args.provider || provider.id === args.provider) &&
        (provider.type !== "github" ||
          !args.project ||
          provider.owner.toLowerCase() === args.project.toLowerCase()),
    );
    const adoProviders = providers.filter((provider) => provider.type === "azure_devops");
    // Where a repository name dev does not know is looked up, when only one place fits.
    const directProvider: ProviderConfig | undefined =
      providers.length === 1
        ? providers[0]
        : adoProviders.length === 1
          ? adoProviders[0]
          : undefined;
    const inventory = await cache.loadAllCachedInventories(config.root);

    const isDefaultMineQuery =
      !workspaceContext &&
      !requestedRepository &&
      !args.interactive &&
      !requestedLabel &&
      !args.project &&
      !args.provider &&
      !args.all &&
      statusFilter === "open";
    if (args.mine && args.all) {
      return reportError(
        Object.assign(new Error("--mine and --all cannot be used together."), {
          details: { usage: "dev pr list --mine    # or: dev pr list --all" },
        }),
        args.json,
      );
    }
    if (requestedLabel && (requestedRepository || args.interactive)) {
      return reportError(
        Object.assign(new Error("--label cannot be combined with a repository or --interactive."), {
          details: {
            usage:
              "Choose a label with dev pr list --label <label>, or a repository with dev pr list <repository>.",
          },
        }),
        args.json,
      );
    }
    if (workspaceContext && (requestedLabel || args.interactive)) {
      return reportError(
        Object.assign(new Error("--ws cannot be combined with --label or --interactive."), {
          details: {
            usage:
              "Choose a workspace with dev pr list --ws <name>, or a label with dev pr list --label <label>.",
          },
        }),
        args.json,
      );
    }

    let targetUrls: string[] = workspaceContext?.sources ?? [];
    let directRepository: string | undefined;
    if (workspaceContext && requestedRepository) {
      targetUrls = targetUrls.filter(
        (source) =>
          (
            parseAzureDevOpsRepositoryUrl(source) ?? parseGitHubRepositoryUrl(source)
          )?.repository.toLowerCase() === requestedRepository.toLowerCase(),
      );
      if (targetUrls.length === 0) {
        return reportError(
          Object.assign(
            new Error(
              `Repository '${requestedRepository}' is not mounted in workspace '${workspaceContext.name}'.`,
            ),
            {
              details: {
                kind: "repository",
                value: requestedRepository,
                candidates: workspaceContext.sources.map((source) => normalizeSourceKey(source)),
                usage: `dev ws status --ws ${JSON.stringify(workspaceContext.name)}`,
              },
            },
          ),
          args.json,
        );
      }
    } else if (!workspaceContext && requestedLabel) {
      const { sources } = labels.parseDeclaredSources(config.sources);
      targetUrls = [
        ...new Set(
          sources
            .filter((source) => Object.hasOwn(source.labels, requestedLabel))
            .map((source) => source.url),
        ),
      ];
      if (targetUrls.length === 0) {
        return reportError(
          Object.assign(new Error(`No repository carries label '${requestedLabel}'.`), {
            details: {
              kind: "label",
              value: requestedLabel,
              candidates: labels.listLabels(config).map((item) => item.label),
              usage: !config.configPath
                ? "dev init"
                : labels.listLabels(config).length > 0
                  ? "dev label list"
                  : "dev label add <label> <repository-url>",
            },
          }),
          args.json,
        );
      }
    } else if (!workspaceContext && requestedRepository && !args.interactive) {
      const exactMatches = inventory.filter(
        (record) => record.name.toLowerCase() === requestedRepository.toLowerCase(),
      );
      if (exactMatches.length === 1) {
        targetUrls = [exactMatches[0].url];
      } else if (exactMatches.length === 0 && directProvider) {
        directRepository = requestedRepository;
      } else {
        targetUrls = [
          (
            await resolveRepositoryInput({
              value: requestedRepository,
              root: config.root,
              message: "Select repository",
              required: {
                command: "pr list",
                field: "repository",
                usage: "dev pr [-i | --repo <name> | --label <label>]",
                description: "Repository",
              },
            })
          ).value,
        ];
      }
    } else if (!workspaceContext && args.interactive) {
      targetUrls = [
        (
          await resolveRepositoryInput({
            root: config.root,
            message: "Select repository",
            required: {
              command: "pr list",
              field: "repository",
              usage: "dev pr [-i | --repo <name> | --label <label>]",
              description: "Repository",
            },
          })
        ).value,
      ];
    }

    const targets: Array<{
      provider: ProviderConfig;
      tenant: string;
      project?: string;
      repository: string;
      repositoryIdOrName: string;
    }> = targetUrls.flatMap((source) => {
      const record = inventory.find(
        (candidate) => normalizeSourceKey(candidate.url) === normalizeSourceKey(source),
      );
      const github = parseGitHubRepositoryUrl(record?.url ?? source);
      if (github) {
        const provider = providers.find(
          (candidate) =>
            candidate.type === "github" &&
            candidate.owner.toLowerCase() === github.owner.toLowerCase(),
        );
        if (!provider) return [];
        return [
          {
            provider,
            tenant: providerTenant(provider),
            project: github.owner,
            repository: record?.name ?? github.repository,
            repositoryIdOrName: github.repository,
          },
        ];
      }
      const parsed = parseAzureDevOpsRepositoryUrl(record?.url ?? source);
      if (!parsed) return [];
      const provider = providers.find(
        (candidate): candidate is AzureDevOpsProvider =>
          candidate.type === "azure_devops" &&
          candidate.organization.toLowerCase() === parsed.organization.toLowerCase(),
      );
      if (!provider) return [];
      return [
        {
          provider,
          tenant: adoTenant(provider.organization),
          project: record?.project ?? parsed.project,
          repository: record?.name ?? parsed.repository,
          repositoryIdOrName: record?.id ?? parsed.repository,
        },
      ];
    });
    if (directRepository && directProvider) {
      targets.push({
        provider: directProvider,
        tenant: providerTenant(directProvider),
        project:
          directProvider.type === "github"
            ? directProvider.owner
            : (args.project ?? directProvider.project),
        repository: directRepository,
        repositoryIdOrName: directRepository,
      });
    }
    if (targetUrls.length > 0 && targets.length === 0) {
      return reportError(
        "The selected workset contains no repositories from connected providers.",
        args.json,
      );
    }
    // Live by default: a cached list silently hides pull requests opened since.
    if (providers.length === 0 || args.offline) {
      const targetRepositories = new Set(targets.map((target) => target.repository));
      const allowedTenants = new Set(providers.map(providerTenant));
      const saved = await cache.loadAllCachedPullRequests(config.root);
      // A provider without a saved selection falls back to its own pull requests only, so
      // one that never answered does not widen the others.
      const all =
        isDefaultMineQuery && providers.length > 0
          ? (
              await Promise.all(
                providers.map(async (provider) => {
                  const tenant = providerTenant(provider);
                  return (
                    (await cache.readPullRequestSelection({
                      root: config.root,
                      tenant,
                      name: DEFAULT_PR_SELECTION,
                    })) ?? saved.filter((record) => record.tenant === tenant)
                  );
                }),
              )
            ).flat()
          : saved;
      const filtered = all.filter(
        (item) =>
          pr.matchesStatus(item, statusFilter) &&
          (!args.project || item.project?.toLowerCase() === args.project.toLowerCase()) &&
          (targetRepositories.size === 0 || targetRepositories.has(item.repository)) &&
          ((!args.provider && providers.length === 0) || allowedTenants.has(item.tenant)),
      );
      filtered.sort(pr.compareNewestFirst);
      const shown = filtered.slice(0, limit);
      ui.result({
        data: shown,
        json: args.json,
        text: () => {
          if (shown.length === 0)
            return ui.empty({
              message: !config.configPath
                ? "No dev root yet, so there are no pull requests to show."
                : config.providers.length === 0
                  ? "No provider connected, so there are no pull requests to show."
                  : providers.length === 0
                    ? "No connected provider matches this selection."
                    : all.length === 0
                      ? "No pull requests saved locally; --offline reads only saved data."
                      : "No saved pull requests match your filters.",
              next: !config.configPath
                ? [{ command: "dev init", why: "choose where to keep your work" }]
                : config.providers.length === 0
                  ? [{ command: "dev provider add", why: "connect GitHub or Azure DevOps" }]
                  : providers.length === 0
                    ? [
                        {
                          command: "dev provider list",
                          why: "see the connected providers and their ids",
                        },
                      ]
                    : [
                        {
                          command: "dev pr --all",
                          why: "read pull requests from the provider without these filters",
                        },
                      ],
            });
          let out = `Pull Requests (${shown.length}${filtered.length > limit ? ` of ${filtered.length}` : ""}):\n`;
          for (const item of shown) out += `  ${formatPullRequestLine(item)}\n`;
          return out.trimEnd();
        },
      });
      return canPrompt() && shown.length > 0 ? await actOnPullRequest(shown, args.root) : 0;
    }

    const allPrs: cache.PullRequestRecord[] = [];
    const errors: string[] = [];
    const tokens = new Map<ProviderConfig["type"], Promise<string>>();
    const credentialFor = (type: ProviderConfig["type"]): Promise<string> => {
      let token = tokens.get(type);
      if (!token) {
        token = (
          type === "github" ? resolveGitHubCredential(config) : resolveAzureDevOpsCredential(config)
        ).then((credential) => credential.token);
        tokens.set(type, token);
      }
      return token;
    };
    const types = new Set(
      (targets.length > 0 ? targets.map((target) => target.provider) : providers).map(
        (provider) => provider.type,
      ),
    );
    // With one kind of provider a missing login fails the command; with both, the other
    // kind still answers and the failure is listed with its provider.
    if (types.size === 1) await credentialFor([...types][0]!);

    if (targets.length > 0) {
      const results = await Promise.all(
        targets.map(async (target) => {
          try {
            const { provider, tenant, repository } = target;
            if (provider.type === "github") {
              const { records, truncated } = await pr.refreshGitHubPullRequests({
                root: config.root,
                tenant,
                owner: provider.owner,
                repository: target.repositoryIdOrName,
                mine: false,
                status: statusFilter,
                client: createGitHubClient({ token: await credentialFor("github") }),
              });
              return {
                repository,
                records,
                truncatedAt: truncated ? pr.GITHUB_PULL_REQUEST_LIMIT : undefined,
              };
            }
            const { prs, truncated } = await pr.syncPullRequests({
              root: config.root,
              tenant,
              repo: repository,
              repositoryIdOrName: target.repositoryIdOrName,
              project: target.project,
              status: statusFilter,
              client: createAzureDevOps({
                organization: provider.organization,
                token: await credentialFor("azure_devops"),
              }),
            });
            return {
              repository,
              records: prs,
              truncatedAt: truncated ? pr.PULL_REQUEST_LIMIT : undefined,
            };
          } catch (error) {
            errors.push(
              `[${target.provider.id}/${target.repository}] ${error instanceof Error ? error.message : String(error)}`,
            );
            return undefined;
          }
        }),
      );
      for (const result of results) {
        if (!result) continue;
        allPrs.push(...result.records);
        if (result.truncatedAt) errors.push(limitMessage(result.repository, result.truncatedAt));
      }
    } else {
      const results = await Promise.all(
        providers.map(async (provider) => {
          try {
            const tenant = providerTenant(provider);
            if (provider.type === "github") {
              const { records, truncated } = await pr.refreshGitHubPullRequests({
                root: config.root,
                tenant,
                owner: provider.owner,
                mine: !args.all,
                status: statusFilter,
                client: createGitHubClient({ token: await credentialFor("github") }),
              });
              if (truncated) {
                errors.push(limitMessage(`[${provider.id}]`, pr.GITHUB_PULL_REQUEST_LIMIT));
              }
              if (isDefaultMineQuery) {
                await cache.writePullRequestSelection({
                  root: config.root,
                  tenant,
                  name: DEFAULT_PR_SELECTION,
                  records,
                });
              }
              return records;
            }
            const providerInventory = inventory.filter((record) => {
              const parsed = parseAzureDevOpsRepositoryUrl(record.url);
              return (
                parsed?.organization.toLowerCase() === provider.organization.toLowerCase() &&
                (!args.project || parsed.project === args.project)
              );
            });
            const configuredProject = args.project ?? provider.project;
            // Without a project, one organization-wide query per filter, not one per project.
            const projects = configuredProject ? [configuredProject] : [];
            // An organization with no cached repository is one this user cannot read yet.
            if (!configuredProject && providerInventory.length === 0) {
              if (args.provider) {
                throw new Error(
                  "No cached repositories for this provider. Run 'dev sync inventory' first.",
                );
              }
              if (isDefaultMineQuery) {
                await cache.writePullRequestSelection({
                  root: config.root,
                  tenant,
                  name: DEFAULT_PR_SELECTION,
                  records: [],
                });
              }
              return [];
            }
            const client = createAzureDevOps({
              organization: provider.organization,
              token: await credentialFor("azure_devops"),
            });
            const { records, truncatedProjects } = await pr.refreshProjectPullRequests({
              root: config.root,
              tenant,
              projects,
              mine: !args.all,
              status: statusFilter,
              client,
            });
            for (const project of truncatedProjects) {
              errors.push(limitMessage(`[${provider.id}] ${project}`, pr.PULL_REQUEST_LIMIT));
            }
            if (isDefaultMineQuery) {
              await cache.writePullRequestSelection({
                root: config.root,
                tenant,
                name: DEFAULT_PR_SELECTION,
                records,
              });
            }
            return records;
          } catch (error) {
            errors.push(
              `[${provider.id}] ${error instanceof Error ? error.message : String(error)}`,
            );
            return [];
          }
        }),
      );
      for (const result of results) allPrs.push(...result);
    }

    const seen = new Set<string>();
    const deduped = allPrs.filter((item) => {
      const key = `${item.tenant}/${item.project ?? ""}/${item.repository}/${item.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    deduped.sort(pr.compareNewestFirst);
    const shown = deduped.slice(0, limit);

    ui.result({
      data: { items: shown, errors },
      json: args.json,
      text: () => {
        let out = "";
        for (const error of errors) out += `  ⚠ ${error}\n`;
        if (shown.length === 0) {
          if (out) ui.log(out.trimEnd());
          return ui.empty({
            message:
              errors.length > 0
                ? "Pull requests could not be read; see the provider errors above."
                : "No pull requests match your selection.",
            next: [
              {
                command: errors.length > 0 ? "dev doctor" : "dev pr --all --status all",
                why:
                  errors.length > 0
                    ? "check tools and provider access"
                    : "see pull requests without the task and status filters",
              },
            ],
          });
        } else {
          out += `Pull Requests (${shown.length}${deduped.length > limit ? ` of ${deduped.length}` : ""}):\n`;
          for (const item of shown) out += `  ${formatPullRequestLine(item)}\n`;
        }
        return out.trimEnd();
      },
    });
    if (errors.length > 0 && shown.length === 0) return reportExitCode(1);
    return canPrompt() && shown.length > 0 ? await actOnPullRequest(shown, args.root) : 0;
  },
});

/**
 * In a terminal the listing is also a picker: search a pull request, then act on it.
 * Esc leaves without doing anything, so a look at the list costs one keypress.
 */
async function actOnPullRequest(items: cache.PullRequestRecord[], root?: string): Promise<number> {
  try {
    const index = await ui.select({
      message: "Act on a pull request (Esc to exit)",
      hint: "Choose a pull request to review, work on or inspect.",
      options: items.map((item, index) => ({
        label: `#${item.id} ${draftTag(item)}${item.repository}: ${item.title} — ${item.author}`,
        value: String(index),
      })),
    });
    const item = items[Number(index)]!;
    const action = await ui.select({
      message: `#${item.id} ${item.title}`,
      hint: "A workspace checks out code; browser and details only inspect it.",
      options: [
        { label: "Check out in a new workspace", value: "checkout" },
        { label: "Check out for review (isolated local branch)", value: "review" },
        { label: "Open in browser", value: "browser" },
        { label: "Show details", value: "view" },
      ],
    });
    if (action === "browser") {
      const opened = await shell.openUrl(item.url);
      if (opened.exitCode !== 0) {
        return reportError(`Could not open a browser (${opened.stderr}). Open ${item.url}`);
      }
      ui.success(`✓ Opened ${item.url}`);
      return 0;
    }
    // A web URL names the whole repository; the REST fallback does not parse.
    const reference = parsePullRequestUrl(item.url)
      ? [item.url]
      : [String(item.id), "--repo", item.repository];
    const rest = [...(action === "review" ? ["--review"] : []), ...(root ? ["--root", root] : [])];
    const result =
      action === "view"
        ? await runNestedCommand(prViewCommand, [...reference, ...rest])
        : await runNestedCommand(prCheckoutCommand, [...reference, ...rest]);
    return Number(result ?? 0);
  } catch (error) {
    if (error instanceof CancelledError) return 0;
    throw error;
  }
}

/** A draft is marked first, so it is never mistaken for a pull request ready to review. */
function draftTag(item: cache.PullRequestRecord): string {
  return item.isDraft ? "[DRAFT] " : "";
}

function formatPullRequestLine(item: cache.PullRequestRecord): string {
  return `#${item.id} ${draftTag(item)}[${item.status}] ${item.repository}: ${item.sourceBranch} -> ${item.targetBranch}: ${item.title} (${item.author})`;
}

function checkoutSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export const prCheckoutCommand = defineCommand({
  meta: {
    name: "checkout",
    description: "Create a workspace from a pull request",
  },
  args: {
    reference: { type: "positional", description: "Pull request URL or ID", required: false },
    review: { type: "boolean", description: "Create an isolated local review branch" },
    name: { type: "string", description: "Workspace name" },
    repo: { type: "string", description: "Repository name for an ambiguous ID" },
    provider: { type: "string", description: "Provider id for an ambiguous ID" },
    project: { type: "string", description: "Project name for an ambiguous ID" },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const parsedUrl = args.reference ? parsePullRequestUrl(args.reference) : undefined;
    const urlReference = parsedUrl?.provider === "azure_devops" ? parsedUrl : undefined;
    const explicitId =
      args.reference !== undefined && !parsedUrl
        ? parsePositiveInteger(
            args.reference,
            "reference",
            "dev pr checkout <reference> [--review]",
          )
        : undefined;
    const config = getActiveConfig(args.root);
    const cached = await cache.loadAllCachedPullRequests(config.root);
    const inventory = await cache.loadAllCachedInventories(config.root);
    let selected: cache.PullRequestRecord | undefined;

    if (urlReference) {
      selected = cached.find(
        (item) =>
          item.id === urlReference.pullRequestId &&
          item.repository === urlReference.repository &&
          item.tenant.toLowerCase() === adoTenant(urlReference.organization).toLowerCase(),
      );
    } else if (!args.reference) {
      // The picker offers open pull requests; a closed one is checked out by its id or URL.
      const open = cached.filter((item) => item.status === "open");
      const choice = await resolveChoiceInput({
        choices: async () =>
          open.map((item, index) => ({
            label: `#${item.id} ${draftTag(item)}${item.repository}: ${item.title} — ${item.author}`,
            value: String(index),
          })),
        message: "Select pull request",
        hint: "Choose which pull request this command acts on.",
        required: {
          command: "pr checkout",
          field: "reference",
          usage: "dev pr checkout [reference] [--review]",
          description: "Pull request URL or ID",
        },
      });
      selected = open[Number(choice.value)];
    } else if (explicitId !== undefined) {
      const matches = cached.filter(
        (item) => item.id === explicitId && (!args.repo || item.repository === args.repo),
      );
      if (matches.length === 1) selected = matches[0];
      else if (matches.length > 1) {
        const choice = await resolveChoiceInput({
          choices: async () =>
            matches.map((item, index) => ({
              label: `#${item.id} ${draftTag(item)}${item.repository}: ${item.title}`,
              value: String(index),
            })),
          message: "Select pull request",
          hint: "Choose which pull request this command acts on.",
          required: {
            command: "pr checkout",
            field: "reference",
            usage: "dev pr checkout <reference> [--repo <name>]",
            description: "Unambiguous pull request",
          },
        });
        selected = matches[Number(choice.value)];
      }
    }

    const githubReference = resolveGitHubPullRequest({
      parsedUrl,
      selected,
      id: explicitId,
      repo: args.repo,
      provider: args.provider,
      config,
      cached,
    });
    let source: string | undefined;
    if (githubReference) {
      // The branch lives in the head repository, which is the fork for an outside contribution.
      const { record, raw } = await fetchGitHubPullRequest(config, githubReference);
      selected = record;
      source = raw.head?.repo?.clone_url ?? raw.head?.repo?.html_url;
      if (!source || !record.sourceBranch) {
        return reportError(
          `The source repository of pull request #${record.id} no longer exists on GitHub.`,
          args.json,
        );
      }
    } else {
      const reference =
        urlReference ??
        (selected
          ? inventory
              .map((record) => ({ record, parsed: parseAzureDevOpsRepositoryUrl(record.url) }))
              .find(
                ({ record, parsed }) =>
                  record.name === selected?.repository &&
                  parsed &&
                  adoTenant(parsed.organization).toLowerCase() === selected?.tenant.toLowerCase(),
              )?.parsed
          : undefined);
      const provider = config.providers.find(
        (candidate): candidate is AzureDevOpsProvider =>
          candidate.type === "azure_devops" &&
          (!args.provider || candidate.id === args.provider) &&
          (!reference ||
            candidate.organization.toLowerCase() === reference.organization.toLowerCase()),
      );
      const pullRequestId = urlReference?.pullRequestId ?? selected?.id ?? explicitId;
      const project = args.project ?? reference?.project ?? provider?.project;
      const repository = args.repo ?? reference?.repository ?? selected?.repository;
      const organization =
        provider?.organization ?? (args.provider ? undefined : reference?.organization);

      if (
        !selected &&
        organization &&
        project &&
        repository &&
        pullRequestId !== undefined &&
        Number.isSafeInteger(pullRequestId)
      ) {
        const credential = await resolveAzureDevOpsCredential(config);
        const client = createAzureDevOps({ organization, token: credential.token });
        const raw = await client.getPullRequest(repository, pullRequestId, { project });
        selected = pr.normalizeAdoPullRequest(
          raw,
          adoTenant(organization),
          repository,
          undefined,
          project,
        );
      }
      if (!selected || !Number.isSafeInteger(pullRequestId)) {
        return reportError(
          `Pull request '${args.reference ?? ""}' could not be resolved.${repository ? "" : " Pass its URL, or --repo <name>."}`,
          args.json,
        );
      }

      const sourceRecord = inventory.find((record) => {
        if (record.name !== selected?.repository) return false;
        const parsed = parseAzureDevOpsRepositoryUrl(record.url);
        if (!parsed || !reference) return true;
        return (
          parsed.organization.toLowerCase() === reference.organization.toLowerCase() &&
          parsed.project.toLowerCase() === reference.project.toLowerCase()
        );
      });
      source =
        sourceRecord?.url ??
        (reference
          ? `https://dev.azure.com/${reference.organization}/${reference.project}/_git/${reference.repository}`
          : undefined);
      if (!source) {
        return reportError(
          `Repository '${selected.repository}' is not in the local inventory. Run 'dev sync inventory' first.`,
          args.json,
        );
      }
    }

    const mode = args.review ? "review" : "checkout";
    const slug = checkoutSlug(selected.title) || `pr-${selected.id}`;
    const workspaceName =
      args.name ||
      derivePullRequestWorkspaceName(
        selected.id,
        selected.repository,
        selected.sourceBranch,
        mode === "review" ? "review" : "pr",
      );
    const branch = mode === "review" ? `review/${selected.id}-${slug}` : selected.sourceBranch;

    // A workspace whose mount never landed would otherwise block every retry, so an
    // existing one is reused and a workspace this run created is removed when the
    // mount fails.
    const workspace = await ws.init({
      root: config.root,
      workspacePrefix: config.workspacePrefix,
      name: workspaceName,
      description: `${mode === "review" ? "Review" : "Checkout"} PR #${selected.id}: ${selected.title}`,
      reuseExisting: true,
      codeMap: hasCodeMap(config),
    });

    let mounted: ws.WorkspaceAddResult;
    try {
      mounted = await ws.add({
        root: config.root,
        workspacePrefix: config.workspacePrefix,
        workspaceName,
        source,
        branch,
        upstreamBranch: mode === "review" ? selected.sourceBranch : undefined,
        extraHeader: await resolveExtraHeader(config, source),
        trustedScopes: config.trustedScopes,
        globalHooks: config.hooks,
      });
    } catch (error) {
      if (workspace.created) await fs.removeDir(workspace.path);
      throw error;
    }
    warnHealFailures([mounted]);

    ui.result({
      data: {
        mode,
        workspace,
        mount: mounted,
        pullRequest: selected,
      },
      json: args.json,
      text: () =>
        `${workspace.created || mounted.outcome !== "already_mounted" ? "✓" : "○"} ${workspace.created ? "Created" : "Reused"} workspace '${workspaceName}' for PR #${selected.id}:\n  Path:   ${workspace.path}\n  Repo:   ${mounted.mountName}\n  Branch: ${branch}`,
    });
    if (workspace.created || mounted.outcome !== "already_mounted")
      await announceMounts(config, workspaceName);
    return 0;
  },
});

export const prViewCommand = defineCommand({
  meta: {
    name: "view",
    description: "View details for a specific pull request",
  },
  args: {
    reference: { type: "positional", description: "Pull request URL or ID", required: false },
    repo: { type: "string", description: "Target repository name" },
    provider: { type: "string", description: "Limit to a specific provider id" },
    project: { type: "string", description: "Filter by Azure DevOps project" },
    offline: {
      type: "boolean",
      description: "Read strictly from local cache with zero network access",
    },
    root: { type: "string", description: "Explicit dev root directory" },
    json: { type: "boolean", description: "Output in structured JSON format" },
  },
  async run({ args }) {
    const parsedUrl = args.reference ? parsePullRequestUrl(args.reference) : undefined;
    const urlReference = parsedUrl?.provider === "azure_devops" ? parsedUrl : undefined;
    let idStr = parsedUrl ? String(parsedUrl.pullRequestId) : args.reference;
    const explicitId =
      idStr === undefined
        ? undefined
        : parsePositiveInteger(idStr, "reference", "dev pr view <reference> [--repo <name>]");
    const config = getActiveConfig(args.root);
    let selected: cache.PullRequestRecord | undefined;
    if (!idStr) {
      // The picker offers open pull requests; a closed one is viewed by its id or URL.
      const candidates = (await cache.loadAllCachedPullRequests(config.root)).filter(
        (item) => item.status === "open" && (!args.repo || item.repository === args.repo),
      );
      const choice = await resolveChoiceInput({
        choices: async () =>
          candidates.map((item, index) => ({
            label: `#${item.id} ${draftTag(item)}${item.repository}: ${item.title}`,
            value: String(index),
          })),
        message: "Select pull request",
        hint: "Choose which pull request this command acts on.",
        required: {
          command: "pr view",
          field: "reference",
          usage: "dev pr view <reference> [--repo <name>]",
          description: "Pull request ID",
        },
      });
      selected = candidates[Number(choice.value)];
      idStr = selected ? String(selected.id) : undefined;
    }
    if (!idStr)
      throw Object.assign(new Error("Selected pull request is unavailable."), {
        details: { usage: "dev pr list" },
      });
    const id =
      explicitId ??
      parsePositiveInteger(idStr, "reference", "dev pr view <reference> [--repo <name>]");

    const cached = await cache.loadAllCachedPullRequests(config.root);
    const githubReference = resolveGitHubPullRequest({
      parsedUrl,
      selected,
      id,
      repo: args.repo,
      provider: args.provider,
      config,
      cached,
    });
    // A URL names its organization, project, and repository, so a closed pull request
    // that no listing shows is still read live.
    const providers = config.providers.filter(
      (p): p is AzureDevOpsProvider =>
        p.type === "azure_devops" &&
        (!args.provider || p.id === args.provider) &&
        (!urlReference || p.organization.toLowerCase() === urlReference.organization.toLowerCase()),
    );
    const adoProvider = providers[0];
    const organization = adoProvider?.organization ?? urlReference?.organization;
    const repository =
      args.repo || githubReference?.repository || urlReference?.repository || selected?.repository;

    let item: cache.PullRequestRecord | undefined;
    if (githubReference) {
      const saved = cached.find(
        (record) =>
          record.id === githubReference.pullRequestId &&
          record.repository.toLowerCase() === githubReference.repository.toLowerCase() &&
          record.tenant.toLowerCase() === `github.com/${githubReference.owner}`.toLowerCase(),
      );
      if (args.offline) item = saved;
      else {
        try {
          item = (await fetchGitHubPullRequest(config, githubReference)).record;
        } catch (error) {
          if (!saved) throw error;
          item = saved;
        }
      }
    } else {
      let client;
      if (!args.offline && organization) {
        try {
          const cred = await resolveAzureDevOpsCredential(config);
          client = createAzureDevOps({ organization, token: cred.token });
        } catch {
          // offline fallback
        }
      }
      item = await pr.getPullRequest({
        root: config.root,
        id,
        tenant: selected?.tenant || (organization ? adoTenant(organization) : undefined),
        repo: repository,
        offline: args.offline || !client,
        client,
        project: args.project || urlReference?.project || adoProvider?.project,
      });
    }

    if (!item) {
      const hint = repository ? "" : " Pass its URL, or --repo <name>.";
      return reportError(
        Object.assign(new Error(`Pull request #${id} not found.${hint}`), {
          details: { usage: !config.configPath ? "dev init" : "dev pr list" },
        }),
        args.json,
      );
    }

    ui.result({
      data: item,
      json: args.json,
      text: () => {
        let out = `Pull Request #${item.id}: ${draftTag(item)}${item.title}\n`;
        out += `  Status:      ${item.status}${item.isDraft ? " (draft)" : ""}\n`;
        out += `  Repository:  ${item.repository}\n`;
        out += `  Author:      ${item.author}\n`;
        out += `  Branches:    ${item.sourceBranch} -> ${item.targetBranch}\n`;
        out += `  Created:     ${item.createdAt}\n`;
        if (item.url) out += `  URL:         ${item.url}\n`;
        if (item.description) out += `\nDescription:\n  ${item.description}\n`;
        return out.trimEnd();
      },
    });
    return 0;
  },
});

export const prCommand = defineCommand({
  meta: {
    name: "pr",
    description: "Inspect and cache pull requests",
  },
  args: prListCommand.args,
  subCommands: {
    list: prListCommand,
    ls: prListCommand,
    checkout: prCheckoutCommand,
    view: prViewCommand,
  },
  async run({ rawArgs }) {
    if (await hasExplicitSubcommand(prCommand, rawArgs)) return;
    return await runNestedCommand(prListCommand, rawArgs);
  },
});
