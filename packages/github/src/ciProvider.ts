// GitHub Actions as a git CI provider. The git package defines the contract
// (`ciContract.ts`) and publishes the `git.ci-providers` service; this file
// mirrors the shapes structurally, so GitHub works without the git registry
// and the git package never names GitHub. Every call acts for one person in
// one Space, decided exactly like that person's pull request watch and run
// wait (see waitProvider.ts), and every `gh` call names its repository with
// `--repo`, so the working directory never decides which repository it hits.
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Disposable } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { fetchActionsJobEvidence, runGh, withGithubAuth, type ExecFn } from "./index.ts";
import type { GithubAccessDecision } from "./prWatch.ts";

// ---- the git CI contract, mirrored (packages/git/src/ciContract.ts) ---------

export interface GitCiContextShape {
  spaceId: string;
  projectId: string;
  sessionId: string;
  actorUserId: string;
  watch?: { waitId: string; sha?: string };
}
export interface GitCiRepositoryShape { repo: string; label: string }
export type GitCiStatusShape = "queued" | "running" | "completed";
export interface GitCiRunShape {
  id: string; name: string; status: GitCiStatusShape; conclusion?: string;
  sha?: string; branch?: string; event?: string; url?: string; createdAt?: string;
}
export interface GitCiJobShape { id: string; name: string; status: GitCiStatusShape; conclusion?: string; url?: string }
export interface GitCiFailureShape { runId: string; job: string; url?: string; annotations: string[]; logTail?: string }
export interface GitCiWorkflowShape { id: string; name: string; path?: string; state?: string; dispatchable?: boolean }
export interface GitCiRunFilterShape { sha?: string; branch?: string; workflow?: string; limit: number }
export interface GitCiProviderShape {
  id: string;
  label: string;
  repository(ctx: GitCiContextShape, remoteUrl: string): Promise<GitCiRepositoryShape | null>;
  runs(ctx: GitCiContextShape, repo: string, filter: GitCiRunFilterShape): Promise<GitCiRunShape[]>;
  run(ctx: GitCiContextShape, repo: string, runId: string): Promise<GitCiRunShape & { jobs: GitCiJobShape[] }>;
  failures(ctx: GitCiContextShape, repo: string, runId: string, limit: number): Promise<GitCiFailureShape[]>;
  workflows(ctx: GitCiContextShape, repo: string): Promise<GitCiWorkflowShape[]>;
  dispatch(ctx: GitCiContextShape, repo: string, input: { workflow?: string; ref: string; inputs?: Record<string, string> }): Promise<{ run?: GitCiRunShape; note?: string }>;
  rerun(ctx: GitCiContextShape, repo: string, runId: string, input: { failedOnly: boolean }): Promise<{ runId: string }>;
  cancel(ctx: GitCiContextShape, repo: string, runId: string): Promise<void>;
}
/** The `git.ci-providers` service, as far as GitHub uses it. */
export interface GitCiProviderRegistryShape { register(provider: GitCiProviderShape): Disposable | { dispose(): void | Promise<void> } }

export interface GithubCiProviderDeps {
  host: ServerPackageHost;
  remoteHosts(path: string): Promise<string[]>;
  decide(space: import("@polyth/contracts").SpaceContext, hosts: string[]): GithubAccessDecision;
  /** The `gh` runner; tests stub it. */
  exec?: ExecFn;
  /** Wait between looks for a dispatched run; tests stub it. */
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

export interface GithubCiProvider extends GitCiProviderShape {
  /** True when a `git_ci` wait for this chat looked at this commit lately, so
   *  a pull request watch need not wake the chat with the same failure. */
  covers(sessionId: string, sha: string): boolean;
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW = /^(?:\d+|[A-Za-z0-9][A-Za-z0-9_. -]{0,99}\.ya?ml)$/;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA = /^[0-9a-fA-F]{7,40}$/;
const INPUT_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,99}$/;
const COVER_MS = 5 * 60_000;
const COVER_MAX = 500;
const RUN_FIELDS = "databaseId,name,workflowName,displayTitle,status,conclusion,headSha,headBranch,event,url,createdAt";
const FAILED_JOB = new Set(["failure", "timed_out", "startup_failure"]);
const LOG_TAIL_CHARS = 12_000;

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** `owner/name` from https, scp-like ssh or ssh:// remotes, with its host. */
export function parseRemote(remoteUrl: string): { host: string; repo: string } | null {
  const text = remoteUrl.trim();
  let host = "";
  let path = "";
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(text);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text);
      if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null;
      host = url.hostname.toLowerCase();
      path = decodeURIComponent(url.pathname);
    } catch { return null; }
  } else if (scp) {
    host = scp[1]!.toLowerCase();
    path = scp[2]!;
  } else return null;
  const repo = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  return REPO.test(repo) ? { host, repo } : null;
}

const statusOf = (status: unknown): GitCiStatusShape => {
  const value = String(status ?? "").toLowerCase();
  if (value === "completed") return "completed";
  if (value === "in_progress") return "running";
  return "queued";
};
const conclusionOf = (conclusion: unknown): string | undefined => {
  const value = String(conclusion ?? "").toLowerCase();
  if (!value) return undefined;
  if (value === "startup_failure") return "failure";
  if (value === "stale") return "cancelled";
  return value;
};

interface RawRun {
  databaseId?: number; name?: string; workflowName?: string; displayTitle?: string; status?: string; conclusion?: string;
  headSha?: string; headBranch?: string; event?: string; url?: string; createdAt?: string;
  jobs?: Array<{ databaseId?: number; name?: string; status?: string; conclusion?: string; url?: string }>;
}

const toRun = (raw: RawRun): GitCiRunShape => {
  const conclusion = conclusionOf(raw.conclusion);
  return {
    id: String(raw.databaseId ?? ""),
    name: raw.workflowName || raw.name || raw.displayTitle || "",
    status: statusOf(raw.status),
    ...(conclusion ? { conclusion } : {}),
    ...(raw.headSha ? { sha: raw.headSha } : {}),
    ...(raw.headBranch ? { branch: raw.headBranch } : {}),
    ...(raw.event ? { event: raw.event } : {}),
    ...(raw.url ? { url: raw.url } : {}),
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
  };
};

export function createGithubCiProvider(deps: GithubCiProviderDeps): GithubCiProvider {
  const { host } = deps;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const watched = new Map<string, number>();

  const remember = (ctx: GitCiContextShape): void => {
    const sha = ctx.watch?.sha;
    if (!sha) return;
    const key = `${ctx.sessionId}:${sha.toLowerCase()}`;
    watched.delete(key);
    watched.set(key, now());
    for (const [old, at] of watched) {
      if (watched.size <= COVER_MAX && now() - at <= COVER_MS) break;
      watched.delete(old);
    }
  };

  /** The person's account for this project: the same decision their pull request watch makes. */
  const access = async (ctx: GitCiContextShape) => {
    const project = await host.projects.get(ctx.projectId);
    if (!project || (project.spaceId && project.spaceId !== ctx.spaceId)) throw fail("git-account-required", "The project is no longer available.");
    const space = host.personSpaceContext?.(ctx.actorUserId, ctx.spaceId);
    if (!space) throw fail("git-account-required", "You are no longer a member of this Space.");
    const decision = deps.decide(space, await deps.remoteHosts(project.path).catch(() => []));
    if (decision.kind === "refused") throw fail("git-account-required", decision.reason || "Your GitHub account is not available here.");
    return { cwd: existsSync(project.path) ? project.path : tmpdir(), auth: decision.kind === "personal" ? decision.auth : null };
  };

  const mapError = (error: unknown): Error => {
    if ((error as { code?: unknown })?.code && typeof (error as { code?: unknown }).code === "string" && !/^E[A-Z]+$/.test((error as { code: string }).code)) return error as Error;
    const text = `${(error as Error)?.message ?? ""}\n${String((error as { stderr?: unknown })?.stderr ?? "")}`;
    const line = text.split("\n").map((part) => part.trim()).find(Boolean)?.slice(0, 300) ?? "gh failed";
    if (/HTTP 404|could not find|not found/i.test(text)) return fail("not-found", line);
    if (/HTTP 40[13]|gh auth login|authentication|bad credentials|not logged in|GH_TOKEN|Resource not accessible|SAML/i.test(text)) return fail("git-account-required", `Your GitHub account cannot reach this repository: ${line}`);
    return new Error(line);
  };

  /** One `gh` call as the person; always inside their account context. */
  const call = async <T>(ctx: GitCiContextShape, work: (gh: (args: string[]) => Promise<string>, cwd: string, exec: ExecFn) => Promise<T>): Promise<T> => {
    const got = await access(ctx);
    remember(ctx);
    const exec: ExecFn = (bin, args, opts) => bin === "gh" ? runGh(args, opts.cwd ?? got.cwd, deps.exec) : Promise.reject(new Error(`unsupported command ${bin}`));
    const gh = async (args: string[]) => (await runGh(args, got.cwd, deps.exec)).stdout;
    try {
      return await withGithubAuth(got.auth, () => work(gh, got.cwd, exec));
    } catch (error) {
      throw mapError(error);
    }
  };

  const repoOf = (repo: string): string => {
    if (!REPO.test(repo)) throw fail("invalid-input", "repo must look like owner/name.");
    return repo;
  };
  const runIdOf = (runId: string): string => {
    if (!/^[1-9]\d{0,17}$/.test(String(runId))) throw fail("invalid-input", "run id must be a positive integer.");
    return String(runId);
  };
  const workflowOf = (workflow: string): string => {
    if (!WORKFLOW.test(workflow)) throw fail("invalid-input", "workflow must be a workflow file name (ci.yml) or a numeric id.");
    return workflow;
  };
  const refOf = (ref: string, what: string): string => {
    if (!REF.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) throw fail("invalid-input", `${what} is not a plain branch or tag name.`);
    return ref;
  };

  const viewRun = async (gh: (args: string[]) => Promise<string>, repo: string, id: string): Promise<RawRun> =>
    JSON.parse(await gh(["run", "view", id, "--repo", repo, "--json", `${RUN_FIELDS},jobs`])) as RawRun;

  return {
    id: "github",
    label: "GitHub Actions",

    covers(sessionId, sha) {
      const at = watched.get(`${sessionId}:${sha.toLowerCase()}`);
      return at !== undefined && now() - at <= COVER_MS;
    },

    async repository(ctx, remoteUrl) {
      const parsed = parseRemote(remoteUrl);
      // Only github.com: Enterprise hosts need their own account and host
      // routing, which this provider does not claim yet.
      if (!parsed || (parsed.host !== "github.com" && parsed.host !== "www.github.com")) return null;
      const repo = repoOf(parsed.repo);
      await call(ctx, async (gh) => gh(["api", `repos/${repo}`, "--jq", ".full_name"])).catch((error: Error & { code?: string }) => {
        throw fail("git-account-required", `Your GitHub account cannot reach ${repo}: ${error.message}`);
      });
      return { repo, label: `GitHub Actions in ${repo}` };
    },

    async runs(ctx, repo, filter) {
      const r = repoOf(repo);
      const limit = Math.max(1, Math.min(50, Math.trunc(filter.limit) || 20));
      const args = ["run", "list", "--repo", r];
      if (filter.sha !== undefined) { if (!SHA.test(filter.sha)) throw fail("invalid-input", "sha must be 7-40 hex characters."); args.push("--commit", filter.sha); }
      if (filter.branch !== undefined) args.push("--branch", refOf(filter.branch, "branch"));
      if (filter.workflow !== undefined) args.push("--workflow", workflowOf(filter.workflow));
      args.push("--limit", String(limit), "--json", RUN_FIELDS);
      return call(ctx, async (gh) => (JSON.parse(await gh(args)) as RawRun[]).map(toRun));
    },

    async run(ctx, repo, runId) {
      const r = repoOf(repo);
      const id = runIdOf(runId);
      return call(ctx, async (gh) => {
        const raw = await viewRun(gh, r, id);
        const jobs: GitCiJobShape[] = (raw.jobs ?? []).map((job) => {
          const conclusion = conclusionOf(job.conclusion);
          return {
            id: String(job.databaseId ?? ""), name: job.name ?? "", status: statusOf(job.status),
            ...(conclusion ? { conclusion } : {}), ...(job.url ? { url: job.url } : {}),
          };
        });
        return { ...toRun(raw), jobs };
      });
    },

    async failures(ctx, repo, runId, limit) {
      const r = repoOf(repo);
      const id = runIdOf(runId);
      return call(ctx, async (gh, cwd, exec) => {
        const raw = await viewRun(gh, r, id);
        const failed = (raw.jobs ?? []).filter((job) => FAILED_JOB.has(String(job.conclusion ?? "").toLowerCase()) && job.databaseId)
          .slice(0, Math.max(1, Math.min(20, Math.trunc(limit) || 3)));
        const out: GitCiFailureShape[] = [];
        for (const job of failed) {
          // Annotations and log are data: the git package fences them.
          const evidence = await fetchActionsJobEvidence(exec, cwd, String(job.databaseId), r);
          out.push({
            runId: id, job: job.name ?? "", ...(job.url ? { url: job.url } : {}),
            annotations: evidence.annotations.slice(0, 20)
              .map((note) => `${note.path ? `${note.path}${note.line ? `:${note.line}` : ""} ` : ""}${note.message}`.trim()),
            ...(evidence.log ? { logTail: evidence.log.length > LOG_TAIL_CHARS ? evidence.log.slice(-LOG_TAIL_CHARS) : evidence.log } : {}),
          });
        }
        return out;
      });
    },

    async workflows(ctx, repo) {
      const r = repoOf(repo);
      return call(ctx, async (gh) => {
        const body = JSON.parse(await gh(["api", `repos/${r}/actions/workflows?per_page=100`])) as {
          workflows?: Array<{ id?: number; name?: string; path?: string; state?: string }>;
        };
        return (body.workflows ?? []).map((workflow): GitCiWorkflowShape => {
          const file = (workflow.path ?? "").split("/").pop() || String(workflow.id ?? "");
          return { id: file, name: workflow.name ?? file, ...(workflow.path ? { path: workflow.path } : {}), ...(workflow.state ? { state: workflow.state } : {}) };
        });
      });
    },

    async dispatch(ctx, repo, input) {
      const r = repoOf(repo);
      if (!input.workflow) throw fail("invalid-input", "GitHub Actions needs a workflow (a file name such as ci.yml) to start.");
      const workflow = workflowOf(input.workflow);
      const ref = refOf(input.ref, "ref");
      const fields: string[] = [];
      for (const [key, value] of Object.entries(input.inputs ?? {})) {
        if (!INPUT_KEY.test(key)) throw fail("invalid-input", `Input name "${key.slice(0, 40)}" is not valid.`);
        if (typeof value !== "string" || value.length > 1000) throw fail("invalid-input", `Input "${key}" must be a string of at most 1000 characters.`);
        fields.push("-f", `${key}=${value}`);
      }
      const startedAt = now();
      return call(ctx, async (gh) => {
        try {
          await gh(["workflow", "run", workflow, "--repo", r, "--ref", ref, ...fields]);
        } catch (error) {
          const text = `${(error as Error).message}\n${String((error as { stderr?: unknown }).stderr ?? "")}`;
          if (/HTTP 422|workflow_dispatch/i.test(text)) throw fail("unsupported", `${workflow} cannot be started by hand: it has no workflow_dispatch trigger, or the input names do not match it.`);
          throw error;
        }
        for (let attempt = 0; attempt < 4; attempt++) {
          await sleep(attempt === 0 ? 1500 : 2500);
          const listed = JSON.parse(await gh(["run", "list", "--repo", r, "--workflow", workflow, "--branch", ref, "--event", "workflow_dispatch", "--limit", "3", "--json", RUN_FIELDS]).catch(() => "[]")) as RawRun[];
          const fresh = listed.find((raw) => raw.createdAt && Date.parse(raw.createdAt) >= startedAt - 5000);
          if (fresh) return { run: toRun(fresh) };
        }
        return { note: "started; the run did not appear yet" };
      });
    },

    async rerun(ctx, repo, runId, input) {
      const r = repoOf(repo);
      const id = runIdOf(runId);
      return call(ctx, async (gh) => {
        await gh(["run", "rerun", id, "--repo", r, ...(input.failedOnly ? ["--failed"] : [])]);
        return { runId: id };
      });
    },

    async cancel(ctx, repo, runId) {
      const r = repoOf(repo);
      const id = runIdOf(runId);
      await call(ctx, async (gh) => { await gh(["run", "cancel", id, "--repo", r]); });
    },
  };
}
