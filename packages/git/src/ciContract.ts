// The CI contract of the git package: how a code host (GitHub Actions, GitLab
// CI) tells the git package about a repository's pipeline runs, so agents can
// list, start and re-run them and Polyth can wake a chat when the runs of a
// pushed commit finish. The git package owns the agent-facing tools and the
// wake; a host package registers a provider on the `git.ci-providers` service
// and only mirrors these shapes structurally, so neither package imports the
// other and either can be removed.
//
// Every call acts for one person: `GitCiContext.actorUserId` in
// `GitCiContext.spaceId`. A provider decides with that person's own linked
// account (or the Space account the Space lets agents use), exactly as a
// person's own request would, and never with another member's.

/** Who a CI call acts for and on behalf of which chat. */
export interface GitCiContext {
  spaceId: string;
  projectId: string;
  sessionId: string;
  actorUserId: string;
  /** Set when a `git_ci` wait polls, so a provider can tell a watch from a
   *  one-off read (GitHub uses it to keep a pull request watch from waking
   *  the same chat twice for the same failure). */
  watch?: { waitId: string; sha?: string };
}

/** The repository behind one remote, as the provider names it. */
export interface GitCiRepository {
  /** Provider-specific, stable and JSON-safe: `owner/name` on GitHub, the
   *  project path on GitLab. Stored in waits and passed back verbatim. */
  repo: string;
  /** Shown to the agent, e.g. `GitHub Actions in owner/name`. */
  label: string;
}

/** `queued`: created, not started. `running`: at least one job started. */
export type GitCiStatus = "queued" | "running" | "completed";

/** One pipeline run (a GitHub Actions workflow run, a GitLab pipeline). */
export interface GitCiRun {
  id: string;
  /** Workflow name on GitHub; `pipeline` (or its name) on GitLab. */
  name: string;
  status: GitCiStatus;
  /** Set once completed: success, failure, cancelled, skipped, neutral,
   *  timed_out, action_required, manual (provider words normalised to these
   *  where one fits; anything else passes through). */
  conclusion?: string;
  sha?: string;
  branch?: string;
  /** What started it: push, pull_request, workflow_dispatch, schedule… */
  event?: string;
  url?: string;
  /** ISO 8601. */
  createdAt?: string;
}

export interface GitCiJob {
  id: string;
  name: string;
  status: GitCiStatus;
  conclusion?: string;
  url?: string;
}

/** The evidence for one failed job: what the agent needs to fix it. */
export interface GitCiFailure {
  runId: string;
  job: string;
  url?: string;
  /** `path:line message`, at most 20. */
  annotations: string[];
  /** The end of the failed log, ANSI and secrets-looking lines left to the
   *  provider's own log API; the git package bounds and fences it. */
  logTail?: string;
}

export interface GitCiWorkflow {
  /** What `dispatch` takes: the workflow file name on GitHub. */
  id: string;
  name: string;
  path?: string;
  /** active, disabled… */
  state?: string;
  /** Whether it can be started by hand (GitHub `workflow_dispatch`). */
  dispatchable?: boolean;
}

export interface GitCiRunFilter {
  sha?: string;
  branch?: string;
  /** A workflow id from `workflows`. */
  workflow?: string;
  /** 1–50. */
  limit: number;
}

/** A code host's pipelines. Every method throws an Error with `code`:
 *  `git-account-required` (the person's account cannot reach it),
 *  `not-found`, `invalid-input`, `unsupported` or `conflict`. */
export interface GitCiProvider {
  /** `github`, `gitlab`. */
  id: string;
  /** `GitHub Actions`, `GitLab CI`. */
  label: string;
  /**
   * The repository behind a remote URL (`https://…`, `git@host:owner/name.git`,
   * `ssh://…`), or null when this provider does not serve that host. Throws
   * `git-account-required` when it does but the person's account cannot reach
   * the repository.
   */
  repository(ctx: GitCiContext, remoteUrl: string): Promise<GitCiRepository | null>;
  /** Newest first. */
  runs(ctx: GitCiContext, repo: string, filter: GitCiRunFilter): Promise<GitCiRun[]>;
  run(ctx: GitCiContext, repo: string, runId: string): Promise<GitCiRun & { jobs: GitCiJob[] }>;
  /** Evidence for the failed jobs of one run, at most `limit`. */
  failures(ctx: GitCiContext, repo: string, runId: string, limit: number): Promise<GitCiFailure[]>;
  workflows(ctx: GitCiContext, repo: string): Promise<GitCiWorkflow[]>;
  /**
   * Start a run by hand on `ref` (a branch or tag). GitHub: a
   * `workflow_dispatch` of `workflow` (required). GitLab: a new pipeline on
   * the ref (`workflow` ignored), `inputs` as variables. Returns the new run
   * when the host reports it at once.
   */
  dispatch(ctx: GitCiContext, repo: string, input: { workflow?: string; ref: string; inputs?: Record<string, string> }): Promise<{ run?: GitCiRun; note?: string }>;
  /** Re-run a completed run, only its failed jobs when `failedOnly`. Returns
   *  the run to watch (GitHub keeps the id; GitLab may report the same one). */
  rerun(ctx: GitCiContext, repo: string, runId: string, input: { failedOnly: boolean }): Promise<{ runId: string }>;
  cancel(ctx: GitCiContext, repo: string, runId: string): Promise<void>;
}

/** The `git.ci-providers` service. Published when the git package loads, so a
 *  host package finds it in its own enable hook whatever the order. */
export interface GitCiProviderRegistry {
  register(provider: GitCiProvider): { dispose(): void | Promise<void> };
}

export const GIT_CI_PROVIDERS_SERVICE_ID = "git.ci-providers";
