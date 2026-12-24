import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAllCachedPullRequests } from "../../src/cache";
import { runCli } from "../../src/cli";

const GITHUB = ["  - id: gh", "    type: github", "    owner: example"];
const AZURE = [
  "  - id: ado",
  "    type: azure_devops",
  "    organization: example-org",
  "    project: Shop",
];

interface FakePullRequest {
  number: number;
  repo: string;
  author: string;
  reviewer?: string;
  state?: "OPEN" | "CLOSED" | "MERGED";
}

/** Answers the search qualifiers dev sends, for the signed-in user "me". */
function matches(item: FakePullRequest, search: string): boolean {
  const state = item.state ?? "OPEN";
  const words = search.split(" ");
  return words.every((word) => {
    if (word === "is:open") return state === "OPEN";
    if (word === "is:closed") return state !== "OPEN";
    if (word === "is:merged") return state === "MERGED";
    if (word === "is:unmerged") return state !== "MERGED";
    if (word === "author:@me") return item.author === "me";
    if (word === "review-requested:@me") return item.reviewer === "me";
    if (word === "user:example") return true;
    if (word.startsWith("repo:")) return word === `repo:example/${item.repo}`;
    return word === "is:pr" || word === "sort:created-desc";
  });
}

describe("dev pr with a GitHub provider", () => {
  let root: string;
  let pullRequests: FakePullRequest[];
  let githubStatus: number;
  let fetchSpy: { mockRestore(): void };
  let logSpy: { mockRestore(): void };
  let errorSpy: { mockRestore(): void };
  let output: string[];

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "dev-pr-github-"));
    githubStatus = 200;
    output = [];
    pullRequests = [
      { number: 1, repo: "api", author: "me" },
      { number: 2, repo: "api", author: "someone", reviewer: "me" },
      { number: 3, repo: "web", author: "someone" },
      { number: 4, repo: "web", author: "me", state: "MERGED" },
      { number: 5, repo: "web", author: "me", state: "CLOSED" },
    ];
    const capture = (message: unknown) => {
      output.push(String(message));
    };
    logSpy = spyOn(console, "log").mockImplementation(capture);
    errorSpy = spyOn(process.stderr, "write").mockImplementation((message) => {
      capture(message);
      return true;
    });
    const answer = async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://dev.azure.com/")) {
        if (url.includes("connectionData"))
          return Response.json({ authenticatedUser: { id: "u" } });
        const first = new URL(url).searchParams.get("$skip") === "0";
        const value = first
          ? [
              {
                pullRequestId: 900,
                status: "active",
                title: "Azure change",
                creationDate: "2026-01-01T00:00:00Z",
                url: "https://dev.azure.com/example-org/p/_apis/git/pullRequests/900",
                repository: { id: "r", name: "shop", project: { id: "p", name: "Shop" } },
              },
            ]
          : [];
        return Response.json({ value });
      }
      if (githubStatus !== 200) return new Response("{}", { status: githubStatus });
      const single = /\/repos\/example\/([^/]+)\/pulls\/(\d+)$/.exec(url);
      if (single) {
        return Response.json({
          number: Number(single[2]),
          title: "Live title",
          body: "Text",
          state: "closed",
          merged_at: "2026-02-03T00:00:00Z",
          html_url: `https://github.com/example/${single[1]}/pull/${single[2]}`,
          head: { ref: "fix", repo: null },
          base: { ref: "main" },
          user: { login: "me" },
          created_at: "2026-02-01T00:00:00Z",
        });
      }
      const { variables } = JSON.parse(String(init?.body)) as {
        variables: { search: string; after: string | null };
      };
      const found = pullRequests.filter((item) => matches(item, variables.search));
      // One result per page, so every listing also proves paging.
      const position = Number(variables.after ?? 0);
      return Response.json({
        data: {
          search: {
            issueCount: found.length,
            pageInfo: { hasNextPage: position + 1 < found.length, endCursor: String(position + 1) },
            nodes: found.slice(position, position + 1).map((item) => ({
              number: item.number,
              title: `Change ${item.number}`,
              body: "",
              state: item.state ?? "OPEN",
              isDraft: false,
              url: `https://github.com/example/${item.repo}/pull/${item.number}`,
              createdAt: `2026-02-0${item.number}T00:00:00Z`,
              updatedAt: "2026-02-09T00:00:00Z",
              mergedAt: item.state === "MERGED" ? "2026-02-08T00:00:00Z" : null,
              headRefName: "feature",
              baseRefName: "main",
              author: { login: item.author },
              repository: { name: item.repo, owner: { login: "example" } },
            })),
          },
        },
      });
    };
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation(answer as typeof fetch);
  });

  afterEach(async () => {
    fetchSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });

  async function dev(args: string[], providers: string[] = GITHUB) {
    await writeFile(join(root, "dev.yaml"), ["version: 1", "providers:", ...providers].join("\n"));
    output.length = 0;
    const exitCode = await runCli({
      argv: [...args, "--root", root, "--json"],
      cwd: root,
      env: { GITHUB_TOKEN: "example-token", AZURE_DEVOPS_PAT: "example-token" },
      isTTY: false,
    });
    return { exitCode, data: JSON.parse(output.at(-1)!) };
  }
  const ids = (items: Array<{ id: number }>) => items.map((item) => item.id);

  test("lists what I wrote or am asked to review, then reads the same list offline", async () => {
    const live = await dev(["pr", "list"]);
    expect(live.exitCode).toBe(0);
    expect(live.data.errors).toEqual([]);
    expect(ids(live.data.items)).toEqual([2, 1]);
    expect(live.data.items[1]).toMatchObject({
      status: "open",
      repository: "api",
      project: "example",
      tenant: "github.com/example",
      author: "me",
      sourceBranch: "feature",
      targetBranch: "main",
      updatedAt: "2026-02-09T00:00:00Z",
    });

    const roles = (items: Array<{ role?: string }>) => items.map((item) => item.role);
    expect(roles(live.data.items)).toEqual(["reviewer", "author"]);

    await dev(["pr", "list", "--all"]);
    const saved = (await dev(["pr", "list", "--offline"])).data;
    expect(ids(saved)).toEqual([2, 1]);
    expect(roles(saved)).toEqual(["reviewer", "author"]);
    expect(ids((await dev(["pr", "list", "--all", "--offline"])).data)).toEqual([3, 2, 1]);
  });

  test.each([
    ["open", [3, 2, 1]],
    ["completed", [4]],
    ["abandoned", [5]],
    ["closed", [5, 4]],
    ["all", [5, 4, 3, 2, 1]],
  ])("--all --status %s", async (status, expected) => {
    const { data } = await dev(["pr", "list", "--all", "--status", status]);
    expect(ids(data.items)).toEqual(expected);
  });

  test("one repository is listed whole and drops only its own closed pull requests", async () => {
    await dev(["pr", "list", "--all"]);
    pullRequests = pullRequests.filter((item) => item.number !== 1 && item.number !== 3);
    expect(ids((await dev(["pr", "list", "api"])).data.items)).toEqual([2]);
    expect(ids(await loadAllCachedPullRequests(root))).toEqual([3, 2]);
  });

  test("merges with Azure DevOps, newest first", async () => {
    const { data } = await dev(["pr", "list", "--all"], [...GITHUB, ...AZURE]);
    expect(ids(data.items)).toEqual([3, 2, 1, 900]);
    expect(data.errors).toEqual([]);
  });

  test("a GitHub failure is reported and Azure DevOps still answers", async () => {
    githubStatus = 401;
    const { data, exitCode } = await dev(["pr", "list", "--all"], [...GITHUB, ...AZURE]);
    expect(exitCode).toBe(0);
    expect(ids(data.items)).toEqual([900]);
    expect(data.errors).toEqual(["[gh] GitHub API error (401)."]);
  });

  test("a GitHub failure alone is not an empty success", async () => {
    githubStatus = 401;
    const { data, exitCode } = await dev(["pr", "list"]);
    expect(exitCode).toBe(1);
    expect(data.errors).toEqual(["[gh] GitHub API error (401)."]);
  });

  test("--project leaves GitHub out unless it names the owner", async () => {
    const shop = await dev(["pr", "list", "--all", "--project", "Shop"], [...GITHUB, ...AZURE]);
    expect(ids(shop.data.items)).toEqual([900]);
  });

  test("view reads a pull request by URL and by a listed number", async () => {
    await dev(["pr", "list"]);
    const byUrl = await dev(["pr", "view", "https://github.com/example/web/pull/4"]);
    expect(byUrl.data).toMatchObject({ id: 4, status: "completed", description: "Text" });
    const byId = await dev(["pr", "view", "1"]);
    expect(byId.data).toMatchObject({ id: 1, repository: "api", title: "Live title" });
    const saved = await dev(["pr", "view", "1", "--offline"]);
    expect(saved.data).toMatchObject({ id: 1, title: "Change 1", status: "open" });
  });

  test("checkout says when the source repository is gone", async () => {
    const { data, exitCode } = await dev([
      "pr",
      "checkout",
      "https://github.com/example/web/pull/4",
    ]);
    expect(exitCode).not.toBe(0);
    expect(JSON.stringify(data)).toContain("no longer exists on GitHub");
  });
});
