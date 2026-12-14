// Handoff sources over the workspace: the working-tree diff, the changed files
// and files picked by path. Handoff owns them and reaches git and files only
// through their services, resolved when a bundle is collected, so the framework
// packages never name this removable one.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProjectService } from "@polyth/contracts";
import type { ContextCollectResult, ContextSourceProvider } from "./index.ts";
import { estimateTokens } from "./tokens.ts";

interface ChangedFile { path: string }

/** The part of `@polyth/git`'s GitService these sources read. */
export interface WorkspaceGit {
  diff(path: string): Promise<{ diff: string }>;
  status(path: string): Promise<{ staged: ChangedFile[]; unstaged: ChangedFile[]; untracked: ChangedFile[] }>;
}

/** The part of `@polyth/files`' FileService these sources read. */
export interface WorkspaceFiles {
  read(root: string, rel: string): Promise<{ content: string }>;
}

export interface WorkspaceSourceDeps {
  projects: ProjectService;
  /** Resolved per collection; a missing service reads as a missing source. */
  git(): WorkspaceGit | undefined;
  files(): WorkspaceFiles | undefined;
}

const FILE_LIMIT = 20;
const missing = (): ContextCollectResult => ({ sections: [], status: "missing" });

function omission(total: number, included: number): ContextCollectResult["omission"] {
  return total > included
    ? { total, included, omitted: total - included, reason: "configured safety limit" }
    : undefined;
}

export function createWorkspaceSources(deps: WorkspaceSourceDeps): ContextSourceProvider[] {
  const gitDiff: ContextSourceProvider = {
    id: "git-diff",
    label: "Git diff",
    description: "Working tree diff against HEAD",
    defaultOn: true,
    async collect(ctx) {
      const git = deps.git();
      const project = git ? await deps.projects.get(ctx.projectId) : undefined;
      if (!git || !project) return missing();
      const [{ diff }, status] = await Promise.all([git.diff(project.path), git.status(project.path)]);
      if (!diff.trim()) return missing();
      const pathsKey = [...status.staged, ...status.unstaged, ...status.untracked].map((f) => f.path).sort().join("\n");
      const fingerprint = createHash("sha256")
        .update(`${pathsKey}:${createHash("sha256").update(diff).digest("hex")}`)
        .digest("hex");
      return { sections: [{ title: "Git diff", body: diff, fingerprint, tokens: estimateTokens(diff) }], status: "ok" };
    },
  };

  const changedFiles: ContextSourceProvider = {
    id: "changed-files",
    label: "Changed files",
    description: "Contents of files with working tree changes",
    defaultOn: true,
    async collect(ctx) {
      const git = deps.git();
      const project = git ? await deps.projects.get(ctx.projectId) : undefined;
      if (!git || !project) return missing();
      const status = await git.status(project.path);
      const filter = Array.isArray(ctx.params?.paths) ? (ctx.params.paths as unknown[]).map(String) : null;
      const paths = [...status.staged, ...status.unstaged, ...status.untracked]
        .map((f) => f.path)
        .filter((p) => !filter?.length || filter.includes(p));
      if (paths.length === 0) return missing();
      const selected = paths.slice(0, FILE_LIMIT);
      const chunks: string[] = [];
      const fps: string[] = [];
      for (const rel of selected) {
        if (rel.includes("..")) continue;
        try {
          const content = await readFile(join(project.path, rel), "utf8");
          fps.push(`${rel}:${createHash("sha256").update(content).digest("hex")}`);
          chunks.push(`## ${rel}\n\n\`\`\`\n${content}\n\`\`\``);
        } catch {
          // skip unreadable
        }
      }
      const body = chunks.join("\n\n");
      const result: ContextCollectResult = {
        sections: [{
          title: "Files",
          body,
          fingerprint: createHash("sha256").update(fps.join("|")).digest("hex"),
          tokens: estimateTokens(body),
        }],
        status: "ok",
      };
      const omitted = omission(paths.length, selected.length);
      if (omitted) result.omission = omitted;
      return result;
    },
  };

  const selectedFiles: ContextSourceProvider = {
    id: "file",
    label: "Selected files",
    description: "Contents of project files selected by path",
    async collect(ctx) {
      const files = deps.files();
      const project = files ? await deps.projects.get(ctx.projectId) : undefined;
      if (!files || !project) return missing();
      const paths = Array.isArray(ctx.params?.paths) ? (ctx.params.paths as unknown[]).map(String).filter(Boolean) : [];
      if (paths.length === 0) return missing();
      const selected = paths.slice(0, FILE_LIMIT);
      const chunks: string[] = [];
      const fps: string[] = [];
      for (const rel of selected) {
        try {
          // The file service owns path validation (traversal, sealed roots,
          // a people room's file-shaped path).
          const { content } = await files.read(project.path, rel);
          fps.push(`${rel}:${createHash("sha256").update(content).digest("hex")}`);
          chunks.push(`## ${rel}\n\n\`\`\`\n${content}\n\`\`\``);
        } catch {
          // invalid path or missing file
        }
      }
      if (chunks.length === 0) return missing();
      const body = chunks.join("\n\n");
      const result: ContextCollectResult = {
        sections: [{ title: "Files", body, fingerprint: fps.join("|"), tokens: estimateTokens(body) }],
        status: "ok",
      };
      const omitted = omission(paths.length, selected.length);
      if (omitted) result.omission = omitted;
      return result;
    },
  };

  return [gitDiff, changedFiles, selectedFiles];
}
