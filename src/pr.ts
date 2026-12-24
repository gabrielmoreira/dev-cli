import type { AdoPullRequest, AzureDevOpsClient } from "./ado";
import type { GitHubClient, GitHubRawPullRequest } from "./github";
import * as cache from "./cache";
import type { PullRequestRecord } from "./cache";

export type { PullRequestRecord } from "./cache";

export interface SyncPullRequestsInput {
  root: string;
  tenant: string;
  repo: string;
  repositoryIdOrName?: string;
  client: Pick<AzureDevOpsClient, "listPullRequests" | "getPullRequest">;
  project?: string;
  status?: PullRequestStatusFilter;
  now?: () => string;
}

export interface PrSyncResult {
  tenant: string;
  repo: string;
  cachePath: string;
  total: number;
  updated: number;
  added: number;
  /** What the provider returned for this query (the cache may hold more). */
  prs: PullRequestRecord[];
  /** The provider had more than PULL_REQUEST_LIMIT pull requests for this query. */
  truncated: boolean;
}

export interface PrDeps {
  cache: {
    resolvePrCachePath: typeof cache.resolvePrCachePath;
    readPullRequests: typeof cache.readPullRequests;
    writePullRequests: typeof cache.writePullRequests;
    loadAllCachedPullRequests: typeof cache.loadAllCachedPullRequests;
  };
}

const defaultDeps: PrDeps = {
  cache,
};

/**
 * Maps Azure DevOps PR status string to canonical status union.
 */
export function mapAdoPrStatus(status: string): "open" | "completed" | "abandoned" {
  const s = status.toLowerCase();
  if (s === "completed") return "completed";
  if (s === "abandoned") return "abandoned";
  return "open";
}

/** Which pull requests a listing asks for; `closed` is completed and abandoned together. */
export const PULL_REQUEST_STATUS_FILTERS = [
  "open",
  "completed",
  "abandoned",
  "closed",
  "all",
] as const;
export type PullRequestStatusFilter = (typeof PULL_REQUEST_STATUS_FILTERS)[number];

export const DEFAULT_PR_LIST_STATUS: PullRequestStatusFilter = "open";
export const DEFAULT_PR_LIST_LIMIT = Infinity;

export function resolvePullRequestListOptions(input: {
  status?: PullRequestStatusFilter;
  limit?: number;
}): { status: PullRequestStatusFilter; limit: number } {
  return {
    status: input.status ?? DEFAULT_PR_LIST_STATUS,
    limit: input.limit ?? DEFAULT_PR_LIST_LIMIT,
  };
}

export function isPullRequestStatusFilter(value: string): value is PullRequestStatusFilter {
  return (PULL_REQUEST_STATUS_FILTERS as readonly string[]).includes(value);
}

export function matchesStatus(record: PullRequestRecord, filter: PullRequestStatusFilter): boolean {
  if (filter === "all") return true;
  if (filter === "closed") return record.status !== "open";
  return record.status === filter;
}

/**
 * Maps canonical status filter to Azure DevOps query status. The provider has no
 * "closed" query, so it reads every status and the caller filters.
 */
export function mapCanonicalToAdoStatus(
  status?: PullRequestStatusFilter,
): "active" | "completed" | "abandoned" | "all" {
  if (status === "open") return "active";
  if (status === "completed") return "completed";
  if (status === "abandoned") return "abandoned";
  return "all";
}

/**
 * Most pull requests one query reads, newest first. Listings ask for open pull
 * requests only, so this is a safety bound rather than a page size.
 */
export const PULL_REQUEST_LIMIT = 2000;

/**
 * The browser URL of a pull request. The REST `url` does not open in a browser;
 * a single-PR read carries the repository's web URL, and a listing carries the
 * project name, which replaces the project id in the REST URL's base.
 */
function pullRequestWebUrl(raw: AdoPullRequest): string {
  const repository = raw.repository;
  if (repository?.webUrl) return `${repository.webUrl}/pullrequest/${raw.pullRequestId}`;
  const base = raw.url.split("/_apis/")[0];
  const project = repository?.project;
  if (!repository?.name || !project || !base.endsWith(`/${project.id}`)) return raw.url;
  const organization = base.slice(0, -project.id.length - 1);
  return `${organization}/${encodeURIComponent(project.name)}/_git/${encodeURIComponent(repository.name)}/pullrequest/${raw.pullRequestId}`;
}

/**
 * Normalizes an Azure DevOps PR into a canonical PullRequestRecord.
 */
export function normalizeAdoPullRequest(
  raw: AdoPullRequest,
  tenant: string,
  repoName: string,
  syncedAt: string = new Date().toISOString(),
  project?: string,
): PullRequestRecord {
  const sourceBranch = raw.sourceRefName ? raw.sourceRefName.replace(/^refs\/heads\//, "") : "";
  const targetBranch = raw.targetRefName ? raw.targetRefName.replace(/^refs\/heads\//, "") : "";
  const author = raw.createdBy?.displayName || raw.createdBy?.uniqueName || "unknown";

  return {
    id: raw.pullRequestId,
    title: raw.title,
    description: raw.description || "",
    status: mapAdoPrStatus(raw.status),
    sourceBranch,
    targetBranch,
    author,
    url: pullRequestWebUrl(raw),
    createdAt: raw.creationDate,
    updatedAt: raw.creationDate,
    isDraft: Boolean(raw.isDraft),
    repository: repoName,
    project: raw.repository?.project?.name ?? project,
    tenant,
    syncedAt,
  };
}

/**
 * Merges existing and incoming PR records.
 * Updates matching tenant, project, repository, and ID; appends new; sorts descending by ID.
 */
export function mergePullRequestRecords(
  existing: PullRequestRecord[],
  incoming: PullRequestRecord[],
): PullRequestRecord[] {
  const map = new Map<string, PullRequestRecord>();

  for (const item of existing) {
    map.set(`${item.tenant}/${item.project ?? ""}/${item.repository}/${item.id}`, item);
  }

  for (const item of incoming) {
    const key = `${item.tenant}/${item.project ?? ""}/${item.repository}/${item.id}`;
    map.set(key, {
      ...map.get(key),
      ...item,
    });
  }

  const merged = Array.from(map.values());
  merged.sort((a, b) => b.id - a.id);
  return merged;
}

/**
 * Synchronizes pull requests for a repository from an Azure DevOps client to the local cache.
 */
export async function syncPullRequests(
  input: SyncPullRequestsInput,
  deps: PrDeps = defaultDeps,
): Promise<PrSyncResult> {
  const now = input.now ? input.now() : new Date().toISOString();
  const adoStatus = mapCanonicalToAdoStatus(input.status);

  const rawPrs = await input.client.listPullRequests(input.repositoryIdOrName ?? input.repo, {
    project: input.project,
    status: adoStatus,
    limit: PULL_REQUEST_LIMIT,
  });

  const incoming = rawPrs.map((raw) =>
    normalizeAdoPullRequest(raw, input.tenant, input.repo, now, input.project),
  );
  const cacheProject = input.project ?? incoming[0]?.project ?? "unknown";
  const existing = await deps.cache.readPullRequests({
    root: input.root,
    tenant: input.tenant,
    repo: input.repo,
    project: cacheProject,
  });

  const existingIds = new Set(
    existing.map(
      (record) => `${record.tenant}/${record.project ?? ""}/${record.repository}/${record.id}`,
    ),
  );
  let added = 0;
  let updated = 0;

  for (const item of incoming) {
    if (existingIds.has(`${item.tenant}/${item.project ?? ""}/${item.repository}/${item.id}`)) {
      updated++;
    } else {
      added++;
    }
  }

  // A pull request cached as open that an open-only query no longer returns was
  // completed or abandoned since; it stays out of every open listing. Only this
  // project's repository cache is updated.
  const complete = rawPrs.length < PULL_REQUEST_LIMIT;
  const inQuery = (record: PullRequestRecord) =>
    record.tenant === input.tenant &&
    record.repository === input.repo &&
    (record.project ?? cacheProject).toLowerCase() === cacheProject.toLowerCase();
  const kept =
    adoStatus === "active" && complete
      ? existing.filter(
          (record) =>
            record.status !== "open" ||
            !inQuery(record) ||
            incoming.some(
              (item) =>
                item.tenant === record.tenant &&
                item.project === record.project &&
                item.repository === record.repository &&
                item.id === record.id,
            ),
        )
      : existing;
  const merged = mergePullRequestRecords(kept, incoming);
  const cachePath = await deps.cache.writePullRequests({
    root: input.root,
    tenant: input.tenant,
    repo: input.repo,
    project: cacheProject,
    records: merged,
  });

  return {
    tenant: input.tenant,
    repo: input.repo,
    cachePath,
    total: merged.length,
    updated,
    added,
    prs: filterByStatus(incoming, input.status),
    truncated: !complete,
  };
}

export async function refreshProjectPullRequests(
  input: {
    root: string;
    tenant: string;
    /** Projects to query; none queries the whole organization in one request. */
    projects: string[];
    mine: boolean;
    status?: PullRequestStatusFilter;
    client: Pick<AzureDevOpsClient, "getCurrentUser" | "listProjectPullRequests">;
    now?: () => string;
  },
  deps: PrDeps = defaultDeps,
): Promise<{
  records: PullRequestRecord[];
  /** Projects where a query hit the provider limit, so older pull requests are missing. */
  truncatedProjects: string[];
}> {
  const projects = [...new Set(input.projects.filter(Boolean))];
  const scopes: Array<string | undefined> = projects.length > 0 ? projects : [undefined];
  // "Mine" is what I wrote or what waits for my review: two provider queries.
  const userId = input.mine ? (await input.client.getCurrentUser()).id : undefined;
  const syncedAt = input.now ? input.now() : new Date().toISOString();
  const status = mapCanonicalToAdoStatus(input.status);
  const limit = PULL_REQUEST_LIMIT;
  const filters: Array<{ reviewerId?: string; creatorId?: string }> = userId
    ? [{ creatorId: userId }, { reviewerId: userId }]
    : [{}];
  const batches = await Promise.all(
    scopes.flatMap((project) =>
      filters.map((filter) =>
        input.client.listProjectPullRequests(project, { ...filter, status, limit }),
      ),
    ),
  );
  const seen = new Set<string>();
  const written = new Set<PullRequestRecord>();
  const records = batches.flatMap((batch, batchIndex) => {
    const project = scopes[Math.floor(batchIndex / filters.length)];
    return batch.flatMap((raw) => {
      const repository = raw.repository?.name;
      if (!repository) return [];
      const record = normalizeAdoPullRequest(raw, input.tenant, repository, syncedAt, project);
      const key = `${record.tenant}/${record.project ?? ""}/${record.repository}/${record.id}`;
      if (seen.has(key)) return [];
      seen.add(key);
      if (batchIndex % filters.length === 0) written.add(record);
      return [record];
    });
  });
  const truncatedProjects = [
    ...new Set(
      batches.flatMap((batch, index) =>
        batch.length >= limit ? [scopes[Math.floor(index / filters.length)] ?? "all projects"] : [],
      ),
    ),
  ];

  // Only an open-only query for everyone's pull requests proves that a missing one was
  // closed, and only where the provider limit did not cut the answer.
  const complete = new Set(
    scopes
      .filter((scope) => !truncatedProjects.includes(scope ?? "all projects"))
      .map((scope) => scope?.toLowerCase()),
  );
  await savePullRequests(
    {
      root: input.root,
      tenant: input.tenant,
      records,
      covered:
        status === "active" && !input.mine
          ? (record) => complete.has(undefined) || complete.has(record.project?.toLowerCase())
          : undefined,
    },
    deps,
  );

  records.sort((a, b) => b.id - a.id);
  const wanted = filterByStatus(records, input.status);
  return { records: input.mine ? withRole(wanted, written) : wanted, truncatedProjects };
}

function withRole(
  records: PullRequestRecord[],
  written: Set<PullRequestRecord>,
): PullRequestRecord[] {
  return records.map((record) => ({
    ...record,
    role: written.has(record) ? "author" : "reviewer",
  }));
}

/**
 * Merges a provider answer into the cache files of its repositories. `covered` names the
 * records the answer speaks for: one saved as open and absent from it was closed since,
 * so it is dropped, also when its repository has no pull request left.
 */
async function savePullRequests(
  input: {
    root: string;
    tenant: string;
    records: PullRequestRecord[];
    covered?: (record: PullRequestRecord) => boolean;
  },
  deps: PrDeps,
): Promise<void> {
  interface RepositoryRecords {
    project: string;
    repository: string;
    saved: PullRequestRecord[];
    incoming: PullRequestRecord[];
    stale: boolean;
  }
  const repositories = new Map<string, RepositoryRecords>();
  const repositoryOf = (record: PullRequestRecord): RepositoryRecords => {
    const project = record.project ?? "unknown";
    const key = `${project}/${record.repository}`;
    let entry = repositories.get(key);
    if (!entry) {
      entry = { project, repository: record.repository, saved: [], incoming: [], stale: false };
      repositories.set(key, entry);
    }
    return entry;
  };
  for (const record of input.records) repositoryOf(record).incoming.push(record);
  const cached = input.covered
    ? await deps.cache.loadAllCachedPullRequests(input.root, input.tenant)
    : (
        await Promise.all(
          [...repositories.values()].map(({ project, repository }) =>
            deps.cache.readPullRequests({
              root: input.root,
              tenant: input.tenant,
              repo: repository,
              project,
            }),
          ),
        )
      ).flat();
  for (const record of cached) {
    const entry = repositoryOf(record);
    if (record.status === "open" && input.covered?.(record)) entry.stale = true;
    else entry.saved.push(record);
  }
  for (const { project, repository, saved, incoming, stale } of repositories.values()) {
    if (incoming.length === 0 && !stale) continue;
    await deps.cache.writePullRequests({
      root: input.root,
      tenant: input.tenant,
      repo: repository,
      project,
      records: mergePullRequestRecords(saved, incoming),
    });
  }
}

/** GitHub search returns at most this many results for one query. */
export const GITHUB_PULL_REQUEST_LIMIT = 1000;

/** GitHub search qualifiers for a canonical status; completed means merged. */
function mapCanonicalToGitHubSearch(status: PullRequestStatusFilter | undefined): string {
  if (status === "open") return "is:open";
  if (status === "completed") return "is:merged";
  if (status === "abandoned") return "is:closed is:unmerged";
  if (status === "closed") return "is:closed";
  return "";
}

export function normalizeGitHubPullRequest(
  raw: GitHubRawPullRequest,
  repository: { tenant: string; owner: string; name: string },
  syncedAt: string = new Date().toISOString(),
): PullRequestRecord {
  const createdAt = raw.created_at ?? "";
  return {
    id: raw.number,
    title: raw.title,
    description: raw.body || "",
    status: raw.state === "open" ? "open" : raw.merged_at ? "completed" : "abandoned",
    sourceBranch: raw.head?.ref ?? "",
    targetBranch: raw.base?.ref ?? "",
    author: raw.user?.login ?? "unknown",
    url:
      raw.html_url ??
      `https://github.com/${repository.owner}/${repository.name}/pull/${raw.number}`,
    createdAt,
    updatedAt: raw.updated_at ?? createdAt,
    isDraft: Boolean(raw.draft),
    repository: repository.name,
    // Like the repository inventory: on GitHub the owner takes the project's place.
    project: repository.owner,
    tenant: repository.tenant,
    syncedAt,
  };
}

/** Reads the pull requests of one GitHub owner, or of one of its repositories, and saves them. */
export async function refreshGitHubPullRequests(
  input: {
    root: string;
    tenant: string;
    owner: string;
    /** One repository; omitted reads every repository of the owner. */
    repository?: string;
    mine: boolean;
    status?: PullRequestStatusFilter;
    client: Pick<GitHubClient, "searchPullRequests">;
    now?: () => string;
  },
  deps: PrDeps = defaultDeps,
): Promise<{ records: PullRequestRecord[]; truncated: boolean }> {
  const scope = input.repository
    ? `repo:${input.owner}/${input.repository}`
    : `user:${input.owner}`;
  const base = ["is:pr", scope, mapCanonicalToGitHubSearch(input.status), "sort:created-desc"]
    .filter(Boolean)
    .join(" ");
  // "Mine" is what I wrote or what waits for my review: two provider queries.
  const queries = input.mine ? [`${base} author:@me`, `${base} review-requested:@me`] : [base];
  const syncedAt = input.now ? input.now() : new Date().toISOString();
  const answers = await Promise.all(queries.map((query) => input.client.searchPullRequests(query)));
  const truncated = answers.some((answer) => answer.total > GITHUB_PULL_REQUEST_LIMIT);
  const byUrl = new Map<string, PullRequestRecord>();
  const written = new Set<PullRequestRecord>();
  for (const [index, { items }] of answers.entries()) {
    for (const { repository, pullRequest } of items) {
      const record = normalizeGitHubPullRequest(
        pullRequest,
        { tenant: input.tenant, owner: repository.owner, name: repository.name },
        syncedAt,
      );
      const key = `${record.repository}/${record.id}`;
      if (byUrl.has(key)) continue;
      byUrl.set(key, record);
      if (index === 0) written.add(record);
    }
  }
  const records = [...byUrl.values()];
  const wanted = input.repository?.toLowerCase();
  const complete = input.status === "open" && !input.mine && !truncated;
  await savePullRequests(
    {
      root: input.root,
      tenant: input.tenant,
      records,
      covered: complete
        ? (record) => !wanted || record.repository.toLowerCase() === wanted
        : undefined,
    },
    deps,
  );
  return { records: input.mine ? withRole(records, written) : records, truncated };
}

/** Newest first across providers, whose ids do not compare with each other. */
export function compareNewestFirst(left: PullRequestRecord, right: PullRequestRecord): number {
  return right.createdAt.localeCompare(left.createdAt) || right.id - left.id;
}

/**
 * Lists pull requests either from local cache or with an optional live refresh.
 */
export async function listPullRequests(
  input: {
    root: string;
    tenant?: string;
    repo?: string;
    status?: PullRequestStatusFilter;
    offline?: boolean;
    refresh?: boolean;
    client?: Pick<AzureDevOpsClient, "listPullRequests" | "getPullRequest">;
    project?: string;
  },
  deps: PrDeps = defaultDeps,
): Promise<PullRequestRecord[]> {
  if (input.refresh && !input.offline && input.client && input.tenant && input.repo) {
    await syncPullRequests(
      {
        root: input.root,
        tenant: input.tenant,
        repo: input.repo,
        client: input.client,
        project: input.project,
        status: input.status,
      },
      deps,
    );
  }

  let records: PullRequestRecord[];
  if (input.tenant && input.repo) {
    records = await deps.cache.readPullRequests({
      root: input.root,
      tenant: input.tenant,
      repo: input.repo,
      project: input.project,
    });
  } else {
    records = await deps.cache.loadAllCachedPullRequests(input.root);
  }

  return filterByStatus(records, input.status);
}

function filterByStatus(
  records: PullRequestRecord[],
  status: PullRequestStatusFilter | undefined,
): PullRequestRecord[] {
  return status ? records.filter((record) => matchesStatus(record, status)) : records;
}

/**
 * Gets a specific pull request by ID.
 */
export async function getPullRequest(
  input: {
    root: string;
    id: number;
    tenant?: string;
    repo?: string;
    offline?: boolean;
    client?: Pick<AzureDevOpsClient, "listPullRequests" | "getPullRequest">;
    project?: string;
  },
  deps: PrDeps = defaultDeps,
): Promise<PullRequestRecord | undefined> {
  if (!input.offline && input.client && input.tenant && input.repo) {
    try {
      const raw = await input.client.getPullRequest(input.repo, input.id, {
        project: input.project,
      });
      return normalizeAdoPullRequest(raw, input.tenant, input.repo, undefined, input.project);
    } catch {
      // Fallback to cache if remote fails
    }
  }

  const all =
    input.tenant && input.repo
      ? await deps.cache.readPullRequests({
          root: input.root,
          tenant: input.tenant,
          repo: input.repo,
          project: input.project,
        })
      : await deps.cache.loadAllCachedPullRequests(input.root);

  return all.find((p) => p.id === input.id);
}
