import { execFileBuffered } from "@polyth/kernel/buffered-exec";
import { scrubInheritedEnv } from "@polyth/kernel/inherited-env";
import type { ContinuityWorkspace } from "@polyth/session";
import { GIT_BINARY_ENV, resolveExecutable } from "@polyth/kernel/executable";
// Through the command helper: this runs on the first send of a runtime epoch
// (after a rollback or a restart), where a child forked from the server itself
// would stall every chat (see `@polyth/kernel/buffered-exec`).
const exec = async (bin: string, args: string[], options: { cwd: string; maxBuffer: number }): Promise<string> =>
  (await execFileBuffered(bin, args, { ...options, timeout: 1500, windowsHide: true, env: scrubInheritedEnv() })).stdout.toString("utf8");
const gitBinary = (): string => resolveExecutable("git", { overrideEnv: GIT_BINARY_ENV });

/** Current facts only. No diff bodies or source content enter continuity. */
export async function continuityWorkspace(cwd: string, remote = false): Promise<ContinuityWorkspace> {
  if (remote) return { cwd };
  try {
    const bin = gitBinary();
    const [head, status] = await Promise.all([
      exec(bin, ["rev-parse", "HEAD"], { cwd, maxBuffer: 8192 }),
      exec(bin, ["status", "--porcelain=v1", "--branch"], { cwd, maxBuffer: 64 * 1024 }),
    ]);
    const [branch, ...files] = status.trimEnd().split("\n");
    return { cwd, head: head.trim(), branch: branch?.slice(3).split("...")[0], dirty: files.length > 0, files: files.slice(0, 30).map((line) => line.slice(3, 203)) };
  } catch { return { cwd }; }
}
