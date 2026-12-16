// GitLab CI as a provider of the git package's CI contract
// (`packages/git/src/ciContract.ts`). The git package publishes the
// `git.ci-providers` service; this file only mirrors the contract shapes
// structurally, so GitLab works without the git package's CI tools and the git
// package never names GitLab. Every call acts for `ctx.actorUserId` in
// `ctx.spaceId`; `access` (wired in serverEntry) turns that into the person's
// own client or refuses with `git-account-required`.
import type { GitlabApiClient } from "./client.ts";
import { parseGitRemoteUrl } from "./remote.ts";

export interface GitCiContextShape {
  spaceId: string; projectId: string; sessionId: string; actorUserId: string;
  watch?: { waitId: string; sha?: string };
}
type Status = "queued" | "running" | "completed";
interface RunShape { id: string; name: string; status: Status; conclusion?: string; sha?: string; branch?: string; event?: string; url?: string; createdAt?: string }
interface JobShape { id: string; name: string; status: Status; conclusion?: string; url?: string }
interface FailureShape { runId: string; job: string; url?: string; annotations: string[]; logTail?: string }
interface WorkflowShape { id: string; name: string; path?: string; state?: string; dispatchable?: boolean }
export interface GitCiProviderShape {
  id: string;
  label: string;
  repository(ctx: GitCiContextShape, remoteUrl: string): Promise<{ repo: string; label: string } | null>;
  runs(ctx: GitCiContextShape, repo: string, filter: { sha?: string; branch?: string; workflow?: string; limit: number }): Promise<RunShape[]>;
  run(ctx: GitCiContextShape, repo: string, runId: string): Promise<RunShape & { jobs: JobShape[] }>;
  failures(ctx: GitCiContextShape, repo: string, runId: string, limit: number): Promise<FailureShape[]>;
  workflows(ctx: GitCiContextShape, repo: string): Promise<WorkflowShape[]>;
  dispatch(ctx: GitCiContextShape, repo: string, input: { workflow?: string; ref: string; inputs?: Record<string, string> }): Promise<{ run?: RunShape; note?: string }>;
  rerun(ctx: GitCiContextShape, repo: string, runId: string, input: { failedOnly: boolean }): Promise<{ runId: string }>;
  cancel(ctx: GitCiContextShape, repo: string, runId: string): Promise<void>;
}
/** The `git.ci-providers` service, as far as GitLab uses it. */
export interface GitCiProviderRegistryShape { register(provider: GitCiProviderShape): { dispose(): void | Promise<void> } }

export interface GitlabCiDeps {
  /**
   * The person's client for the GitLab instance behind a remote URL or a
   * repository path of the chat's project. Null when the URL's host is not an
   * instance this person/Space has configured; throws `git-account-required`
   * when it is but the person has no usable account, and `not-found` for a
   * project outside the Space. The token never leaves the client.
   */
  access(ctx: GitCiContextShape, target: { url: string } | { repo: string }): Promise<{ client: GitlabApiClient } | null>;
}

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
const enc = (path: string) => encodeURIComponent(path);
const TAIL_BYTES = 64 * 1024;
const TAIL_LINES = 150;

const QUEUED = new Set(["created", "waiting_for_resource", "preparing", "pending", "scheduled"]);
const CONCLUSION: Record<string, string> = { success: "success", failed: "failure", canceled: "cancelled", skipped: "skipped", manual: "manual" };
/** GitLab pipeline/job status → the contract's status and conclusion. */
export function mapGitlabStatus(status: unknown): { status: Status; conclusion?: string } {
  const word = String(status ?? "");
  if (QUEUED.has(word)) return { status: "queued" };
  if (word === "running") return { status: "running" };
  return { status: "completed", conclusion: CONCLUSION[word] ?? word };
}

interface PipelineRow { id?: unknown; sha?: unknown; ref?: unknown; status?: unknown; source?: unknown; web_url?: unknown; created_at?: unknown; name?: unknown }
interface JobRow { id?: unknown; name?: unknown; stage?: unknown; status?: unknown; web_url?: unknown; allow_failure?: unknown }
const str = (value: unknown) => typeof value === "string" && value ? value : undefined;

function toRun(row: PipelineRow): RunShape {
  const { status, conclusion } = mapGitlabStatus(row.status);
  const sha = str(row.sha), branch = str(row.ref), event = str(row.source), url = str(row.web_url), createdAt = str(row.created_at);
  return {
    id: String(row.id), name: str(row.name) ?? "pipeline", status,
    ...(conclusion ? { conclusion } : {}),
    ...(sha ? { sha } : {}), ...(branch ? { branch } : {}), ...(event ? { event } : {}), ...(url ? { url } : {}), ...(createdAt ? { createdAt } : {}),
  };
}
function toJob(row: JobRow): JobShape {
  const { status, conclusion } = mapGitlabStatus(row.status);
  const stage = str(row.stage), name = str(row.name) ?? "job", url = str(row.web_url);
  return { id: String(row.id), name: stage ? `${stage}: ${name}` : name, status, ...(conclusion ? { conclusion } : {}), ...(url ? { url } : {}) };
}

/** A job trace as the agent should read it: no escapes, no section markers, only the end. */
export function cleanTrace(raw: string): string {
  const text = raw
    .replace(/section_(?:start|end):\d+:[^\r\n\x1b]*/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    .replace(/[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
  return text.split("\n").filter((line, index, all) => line.trim() || index < all.length - 1).slice(-TAIL_LINES).join("\n").trim();
}

const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

/** Map a client failure to the contract's codes; GitLab's own words are bounded data and never carry a credential. */
function contractError(error: unknown): Error {
  const e = error as { code?: string; status?: number; detail?: string };
  const code = e?.code ?? "";
  if (code === "not-found") return Object.assign(new Error("GitLab project or pipeline not found."), { code: "not-found" });
  if (["invalid-token", "forbidden", "auth-required", "auth-account-mismatch", "not-installed", "permission-denied"].includes(code)) {
    return Object.assign(new Error("Your GitLab account cannot reach this project. Connect it in Profile → Accounts."), { code: "git-account-required" });
  }
  if (code === "git-account-required" || code === "invalid-input" || code === "unsupported" || code === "conflict") {
    return error as Error;
  }
  if (code === "gitlab-http-error" && e.status === 400) {
    return Object.assign(new Error(e.detail ? `GitLab rejected the request: ${e.detail.slice(0, 300)}` : "GitLab rejected the request."), { code: "invalid-input" });
  }
  if (code === "rate-limited") return Object.assign(new Error("GitLab rate limit reached."), { code: "unavailable" });
  return Object.assign(new Error("GitLab is unavailable."), { code: code === "unavailable" ? "unavailable" : "gitlab-unavailable" });
}

export function createGitlabCiProvider(deps: GitlabCiDeps): GitCiProviderShape {
  const session = async (ctx: GitCiContextShape, repo: string) => {
    const access = await deps.access(ctx, { repo });
    if (!access) return fail("not-found", "This project's repository is not on a GitLab instance you can use.");
    return access.client;
  };
  const guard = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work(); } catch (error) { throw contractError(error); }
  };
  const pipeline = (client: GitlabApiClient, repo: string, runId: string) => {
    if (!/^\d{1,18}$/.test(runId)) return fail("invalid-input", "A GitLab pipeline id is a number.");
    return client.request<PipelineRow>(`projects/${enc(repo)}/pipelines/${runId}`);
  };
  const jobsOf = (client: GitlabApiClient, repo: string, runId: string) =>
    client.request<JobRow[]>(`projects/${enc(repo)}/pipelines/${runId}/jobs?per_page=100`).then(rows => Array.isArray(rows) ? rows : []);

  return {
    id: "gitlab",
    label: "GitLab CI",
    async repository(ctx, remoteUrl) {
      const parsed = parseGitRemoteUrl(remoteUrl);
      if (!parsed) return null;
      const path = parsed.fullPath.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
      if (!path.includes("/")) return null;
      const access = await guard(() => deps.access(ctx, { url: remoteUrl }));
      if (!access) return null;
      await guard(() => access.client.request(`projects/${enc(path)}`));
      return { repo: path, label: `GitLab CI in ${path}` };
    },
    runs: (ctx, repo, filter) => guard(async () => {
      const client = await session(ctx, repo);
      const query = new URLSearchParams();
      if (filter.sha) query.set("sha", filter.sha);
      if (filter.branch) query.set("ref", filter.branch);
      query.set("per_page", String(Math.min(50, Math.max(1, Math.trunc(filter.limit) || 1))));
      query.set("order_by", "id");
      query.set("sort", "desc");
      const rows = await client.request<PipelineRow[]>(`projects/${enc(repo)}/pipelines?${query}`);
      return (Array.isArray(rows) ? rows : []).map(toRun);
    }),
    run: (ctx, repo, runId) => guard(async () => {
      const client = await session(ctx, repo);
      const [row, jobs] = await Promise.all([pipeline(client, repo, runId), jobsOf(client, repo, runId)]);
      return { ...toRun(row), jobs: jobs.map(toJob) };
    }),
    failures: (ctx, repo, runId, limit) => guard(async () => {
      const client = await session(ctx, repo);
      const jobs = (await jobsOf(client, repo, runId)).filter(job => job.status === "failed");
      // Jobs that stop the pipeline come before the ones allowed to fail.
      jobs.sort((a, b) => Number(a.allow_failure === true) - Number(b.allow_failure === true));
      const found: FailureShape[] = [];
      for (const job of jobs.slice(0, Math.max(0, limit))) {
        let logTail: string | undefined;
        try {
          const trace = await client.request<string>(`projects/${enc(repo)}/jobs/${job.id}/trace`, { text: { tailBytes: TAIL_BYTES } });
          logTail = typeof trace === "string" ? cleanTrace(trace) || undefined : undefined;
        } catch { /* a job without a readable trace still reports its name */ }
        const url = str(job.web_url);
        found.push({ runId, job: toJob(job).name, ...(url ? { url } : {}), annotations: [], ...(logTail ? { logTail } : {}) });
      }
      return found;
    }),
    workflows: async (ctx, repo) => {
      await guard(() => session(ctx, repo));
      return [{ id: ".gitlab-ci.yml", name: "pipeline", path: ".gitlab-ci.yml", dispatchable: true }];
    },
    dispatch: (ctx, repo, input) => guard(async () => {
      if (!REF.test(input.ref) || input.ref.includes("..") || input.ref.endsWith("/") || input.ref.endsWith(".lock")) {
        return fail("invalid-input", "ref must be a branch or tag name.");
      }
      const variables = Object.entries(input.inputs ?? {}).map(([key, value]) => {
        if (!VARIABLE.test(key)) return fail("invalid-input", `Invalid variable name "${key.slice(0, 40)}".`);
        if (typeof value !== "string" || value.length > 1000) return fail("invalid-input", `The value of ${key} must be text of at most 1000 characters.`);
        return { key, value };
      });
      const client = await session(ctx, repo);
      const row = await client.request<PipelineRow>(`projects/${enc(repo)}/pipeline`, { method: "POST", body: { ref: input.ref, ...(variables.length ? { variables } : {}) } });
      return { run: toRun(row) };
    }),
    rerun: (ctx, repo, runId, input) => guard(async () => {
      const client = await session(ctx, repo);
      if (input.failedOnly) {
        const row = await client.request<PipelineRow>(`projects/${enc(repo)}/pipelines/${/^\d{1,18}$/.test(runId) ? runId : fail("invalid-input", "A GitLab pipeline id is a number.")}/retry`, { method: "POST" });
        return { runId: String(row?.id ?? runId) };
      }
      const old = await pipeline(client, repo, runId);
      const ref = str(old.ref) ?? fail("invalid-input", "The pipeline has no ref to run again.");
      // The pipelines API takes a ref only; the new pipeline runs that ref's head.
      const row = await client.request<PipelineRow>(`projects/${enc(repo)}/pipeline`, { method: "POST", body: { ref } });
      return { runId: String(row.id) };
    }),
    cancel: (ctx, repo, runId) => guard(async () => {
      const client = await session(ctx, repo);
      if (!/^\d{1,18}$/.test(runId)) return fail("invalid-input", "A GitLab pipeline id is a number.");
      await client.request(`projects/${enc(repo)}/pipelines/${runId}/cancel`, { method: "POST" });
    }),
  };
}
