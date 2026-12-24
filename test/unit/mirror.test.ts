import { describe, expect, it } from "bun:test";
import {
  deriveCanonicalParts,
  planCanonicalCheckout,
  planRepoSyncAction,
  CanonicalMirrorError,
  sync,
  defaultDeps,
} from "../../src/mirror.ts";
import { GitError, type ObservedWorktree } from "../../src/git.ts";

describe("Canonical repository pure rules (Phase 8)", () => {
  describe("deriveCanonicalParts", () => {
    it("parses GitHub HTTPS URL into host, owner, repo and base path", () => {
      const parts = deriveCanonicalParts("https://github.com/company/auth-service.git");
      expect(parts.host).toBe("github.com");
      expect(parts.repo).toBe("auth-service");
      expect(parts.relativeBaseDir.replace(/\\/g, "/")).toBe("mirrors/github.com/company");
    });

    it("parses GitHub SSH URL into identical canonical structure", () => {
      const parts = deriveCanonicalParts("git@github.com:company/auth-service.git");
      expect(parts.host).toBe("github.com");
      expect(parts.repo).toBe("auth-service");
      expect(parts.relativeBaseDir.replace(/\\/g, "/")).toBe("mirrors/github.com/company");
    });

    it("parses Azure DevOps repository URL into canonical hierarchy", () => {
      const parts = deriveCanonicalParts(
        "https://dev.azure.com/my-org/my-proj/_git/core-service.git",
      );
      expect(parts.host).toBe("dev.azure.com");
      expect(parts.repo).toBe("core-service");
      expect(parts.relativeBaseDir.replace(/\\/g, "/")).toBe(
        "mirrors/dev.azure.com/my-org/my-proj",
      );
    });
  });

  describe("planCanonicalCheckout", () => {
    it("refuses to invent a default branch when none is known", () => {
      let error: (Error & { code?: string }) | undefined;
      try {
        planCanonicalCheckout({
          root: "/dev-root",
          source: "https://example.org/sample-api.git",
        });
      } catch (caught) {
        error = caught as Error & { code?: string };
      }
      expect(error?.code).toBe("DEFAULT_BRANCH_UNKNOWN");
    });

    it("treats an explicit branch as a sibling when the default is unknown", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        source: "https://example.org/sample-api.git",
        branch: "develop",
      });

      expect(plan.isSibling).toBe(true);
      expect(plan.relativePath.replace(/\\/g, "/")).toBe("mirrors/example.org/sample-api@develop");
    });

    it("plans default checkout under mirrors/<host>/<owner>/<repo>", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        source: "https://github.com/company/auth-service.git",
        branch: "main",
        defaultBranch: "main",
      });

      expect(plan.branch).toBe("main");
      expect(plan.isSibling).toBe(false);
      expect(plan.relativePath.replace(/\\/g, "/")).toBe("mirrors/github.com/company/auth-service");
      expect(plan.absolutePath.replace(/\\/g, "/")).toBe(
        "/dev-root/mirrors/github.com/company/auth-service",
      );
      expect(plan.adminRepoPath.replace(/\\/g, "/")).toBe(
        "/dev-root/.dev/repos/github.com__company__auth-service.git",
      );
    });

    it("plans checkouts under the configured canonical prefix", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        canonicalPrefix: "repos",
        source: "https://github.com/company/auth-service.git",
        branch: "main",
        defaultBranch: "main",
      });

      expect(plan.relativePath.replace(/\\/g, "/")).toBe("repos/github.com/company/auth-service");
      expect(plan.absolutePath.replace(/\\/g, "/")).toBe(
        "/dev-root/repos/github.com/company/auth-service",
      );
    });

    it("keeps the default branch on <repo>, even when it is named explicitly", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        source: "https://github.com/company/auth-service.git",
        branch: "develop",
        defaultBranch: "develop",
      });

      expect(plan.isSibling).toBe(false);
      expect(plan.relativePath.replace(/\\/g, "/")).toBe("mirrors/github.com/company/auth-service");
    });

    it("plans a non-default branch under mirrors/<host>/<owner>/<repo>@<branch>", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        source: "https://github.com/company/auth-service.git",
        branch: "feature/auth-v2",
        defaultBranch: "main",
      });

      expect(plan.branch).toBe("feature/auth-v2");
      expect(plan.isSibling).toBe(true);
      expect(plan.relativePath.replace(/\\/g, "/")).toBe(
        "mirrors/github.com/company/auth-service@feature-auth-v2",
      );
    });

    it("plans sibling with custom alias name", () => {
      const plan = planCanonicalCheckout({
        root: "/dev-root",
        source: "https://github.com/company/auth-service.git",
        branch: "feature/auth-v2",
        defaultBranch: "main",
        alias: "auth-next",
      });

      expect(plan.relativePath.replace(/\\/g, "/")).toBe("mirrors/github.com/company/auth-next");
    });
  });

  describe("planRepoSyncAction", () => {
    const baseObserved: ObservedWorktree = {
      path: "/dev-root/mirrors/github.com/company/auth-service",
      exists: true,
      isGitWorktree: true,
      currentRevision: { branch: "main" },
      isDirty: false,
      modifiedFiles: 0,
      untrackedFiles: 0,
      aheadCount: 0,
      behindCount: 0,
    };

    it("plans fast_forward when worktree is clean and behind upstream", () => {
      const observed: ObservedWorktree = { ...baseObserved, behindCount: 3 };
      const action = planRepoSyncAction(observed);
      expect(action.action).toBe("fast_forward");
      expect(action.behindCount).toBe(3);
    });

    it("skips up-to-date worktrees", () => {
      const observed: ObservedWorktree = { ...baseObserved, behindCount: 0 };
      const action = planRepoSyncAction(observed);
      expect(action.action).toBe("skip");
      expect(action.reason).toBe("UP_TO_DATE");
    });

    it("skips dirty worktrees to protect worktree integrity", () => {
      const observed: ObservedWorktree = { ...baseObserved, isDirty: true, modifiedFiles: 1 };
      const action = planRepoSyncAction(observed);
      expect(action.action).toBe("skip");
      expect(action.reason).toBe("DIRTY_WORKTREE");
    });

    it("skips ahead commits to avoid overwriting local changes", () => {
      const observed: ObservedWorktree = { ...baseObserved, aheadCount: 1 };
      const action = planRepoSyncAction(observed);
      expect(action.action).toBe("skip");
      expect(action.reason).toBe("AHEAD_COMMITS");
    });

    it("skips diverged history", () => {
      const observed: ObservedWorktree = { ...baseObserved, aheadCount: 2, behindCount: 1 };
      const action = planRepoSyncAction(observed);
      expect(action.action).toBe("skip");
      expect(action.reason).toBe("DIVERGED");
    });
  });

  describe("CanonicalMirrorError", () => {
    it("creates CanonicalMirrorError with stable code and message", () => {
      const err = new CanonicalMirrorError("SAMPLE_CODE", "Sample error message");
      expect(err.code).toBe("SAMPLE_CODE");
      expect(err.message).toBe("Sample error message");
      expect(err.name).toBe("CanonicalMirrorError");
    });
  });
});

describe("mirror sync nested failure codes", () => {
  it("preserves refresh and exception skip codes alongside successful and business skip results", async () => {
    const paths = ["stash-failed", "forward-failed", "healthy", "current"];
    const deps = {
      fs: {
        ...defaultDeps.fs,
        findGitWorktrees: async () => paths,
        findFiles: async () => ["pool.git/HEAD"],
        listDirs: async () => [],
      },
      git: {
        ...defaultDeps.git,
        fetchMirror: async () => {
          throw new GitError("NOT_FOUND", "Remote repository is missing", { args: [], stderr: "" });
        },
        installCanonicalCommitGuardForWorktree: async () => {},
        inspectWorktree: async (path: string): Promise<ObservedWorktree> => ({
          path,
          exists: true,
          isGitWorktree: true,
          currentRevision: { branch: "main" },
          isDirty: path === "stash-failed",
          modifiedFiles: path === "stash-failed" ? 1 : 0,
          untrackedFiles: 0,
          aheadCount: 0,
          behindCount: path === "current" ? 0 : 1,
        }),
        stashWorktree: async () => {
          throw new GitError("AUTH_FAILED", "Cannot write the stash", { args: [], stderr: "" });
        },
        fastForward: async ({ worktreePath }: { worktreePath: string }) => {
          if (worktreePath === "forward-failed") {
            throw new GitError("REF_NOT_FOUND", "Branch is missing", { args: [], stderr: "" });
          }
        },
        worktreeOriginUrl: async () => "https://example.org/healthy",
      },
    };

    const result = await sync({ root: "/fixture-root", refresh: true }, deps);

    expect(result.refreshFailures).toEqual([
      { path: "pool.git", code: "NOT_FOUND", reason: "Remote repository is missing" },
    ]);
    expect(result.updated).toEqual([
      {
        path: "healthy",
        branch: "main",
        status: "updated",
        sourceUrl: "https://example.org/healthy",
        behindCount: 1,
      },
    ]);
    expect(result.skipped).toEqual([
      {
        path: "stash-failed",
        branch: "main",
        status: "skipped",
        code: "AUTH_FAILED",
        reason: "STASH_FAILED: Cannot write the stash",
      },
      {
        path: "forward-failed",
        branch: "main",
        status: "skipped",
        code: "REF_NOT_FOUND",
        reason: "FAST_FORWARD_FAILED: Branch is missing",
      },
      { path: "current", branch: "main", status: "skipped", reason: "UP_TO_DATE" },
    ]);
  });
});

describe("mirror sync work", () => {
  const observedAt = (path: string, changes: Partial<ObservedWorktree> = {}): ObservedWorktree => ({
    path,
    exists: true,
    isGitWorktree: true,
    currentRevision: { branch: "main" },
    isDirty: false,
    modifiedFiles: 0,
    untrackedFiles: 0,
    aheadCount: 0,
    behindCount: 0,
    ...changes,
  });

  it("inspects a checkout again only after stashing its edits", async () => {
    const inspected: string[] = [];
    const deps = {
      fs: { ...defaultDeps.fs, findGitWorktrees: async () => ["clean", "behind", "edited"] },
      git: {
        ...defaultDeps.git,
        worktreeAdminRepoPath: async () => undefined,
        installCanonicalCommitGuardForWorktree: async () => {},
        inspectWorktree: async (path: string) => {
          inspected.push(path);
          const dirty = path === "edited" && inspected.filter((item) => item === path).length === 1;
          return observedAt(path, { isDirty: dirty, behindCount: path === "clean" ? 0 : 1 });
        },
        stashWorktree: async () => ({ stashName: "s", stashSha: "1", changes: [] }),
        fastForward: async () => {},
        worktreeOriginUrl: async () => undefined,
      },
    };

    const result = await sync({ root: "/fixture-root", offline: true }, deps);

    expect(result.updated.map((item) => item.path)).toEqual(["behind", "edited"]);
    expect(result.stashed.map((item) => item.path)).toEqual(["edited"]);
    expect(inspected.sort()).toEqual(["behind", "clean", "edited", "edited"]);
  });

  it("reports a checkout it could not read and syncs the others", async () => {
    const deps = {
      fs: { ...defaultDeps.fs, findGitWorktrees: async () => ["stuck", "behind"] },
      git: {
        ...defaultDeps.git,
        worktreeAdminRepoPath: async () => undefined,
        installCanonicalCommitGuardForWorktree: async () => {},
        inspectWorktree: async (path: string) => {
          if (path === "stuck") throw new GitError("TIMEOUT", "Too slow", { args: [], stderr: "" });
          return observedAt(path, { behindCount: 1 });
        },
        fastForward: async () => {},
        worktreeOriginUrl: async () => undefined,
      },
    };

    const result = await sync({ root: "/fixture-root", offline: true }, deps);

    expect(result.updated.map((item) => item.path)).toEqual(["behind"]);
    expect(result.skipped).toEqual([
      {
        path: "stuck",
        branch: "unknown",
        status: "skipped",
        code: "TIMEOUT",
        reason: "INSPECT_FAILED: Too slow",
      },
    ]);
  });

  it("updates a fetched repository without waiting for a slow one", async () => {
    const events: string[] = [];
    const slow = Promise.withResolvers<void>();
    const deps = {
      fs: {
        ...defaultDeps.fs,
        exists: () => true,
        findGitWorktrees: async () => [],
        findFiles: async () => ["/pool/slow.git/HEAD", "/pool/fast.git/HEAD"],
        listDirs: async () => ["slow.git", "fast.git"],
        readText: async (path: string) =>
          path.includes("slow.git") ? "/pool/slow.git/objects\n" : "/pool/fast.git/objects\n",
      },
      git: {
        ...defaultDeps.git,
        fetchMirror: async ({ mirrorPath }: { mirrorPath: string }) => {
          if (mirrorPath.includes("slow")) await slow.promise;
          events.push(`fetched ${mirrorPath.includes("slow") ? "slow" : "fast"}`);
        },
        fetchAdminRepoIfMoved: async (adminRepoPath: string) => {
          const name = adminRepoPath.includes("slow") ? "slow" : "fast";
          events.push(`admin ${name}`);
          if (name === "fast") slow.resolve();
        },
      },
    };

    const run = sync({ root: "/fixture-root", refresh: true }, deps);
    const outcome = await Promise.race([
      run.then(() => "done"),
      Bun.sleep(1_000).then(() => "stuck"),
    ]);
    slow.resolve();
    await run;

    expect(outcome).toBe("done");
    expect(events).toEqual(["fetched fast", "admin fast", "fetched slow", "admin slow"]);
  });
});
