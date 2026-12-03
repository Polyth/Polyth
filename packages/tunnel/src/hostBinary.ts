import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

export type HostBinarySource = "env" | "packaged" | "dev-release" | "dev-debug";
export type HostBinaryMissingReason = "unsupported-platform" | "missing";

export type HostBinaryResolution =
  | { ok: true; path: string; source: HostBinarySource }
  | { ok: false; reason: HostBinaryMissingReason };

export interface HostBinaryLookup {
  platform?: string;
  env?: Record<string, string | undefined>;
  resourcesDir?: string;
  repoRoot?: string;
  exists?: (path: string) => boolean;
  /** When a file was last written, in ms; 0 when unknown. */
  modifiedAt?: (path: string) => number;
}

const defaultRepoRoot = join(import.meta.dirname, "../../..");

export function hostExecutableName(platform: string): string {
  return platform === "win32" ? "polyth-link-host.exe" : "polyth-link-host";
}

const modifiedAt = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

function resourcesPathFromProcess(): string | undefined {
  const value = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return typeof value === "string" && value ? value : undefined;
}

/** Resolve the Polyth Link host executable (`.exe` on Windows, where the
 *  host's local IPC uses named pipes). Packaged desktop builds look under
 *  `<resources>/polyth-link/`. */
export function resolveHostBinary(opts: HostBinaryLookup = {}): HostBinaryResolution {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const name = hostExecutableName(platform);

  const override = env.POLYTH_LINK_HOST?.trim();
  if (override && exists(override)) {
    return { ok: true, path: override, source: "env" };
  }

  const resourcesDir = opts.resourcesDir
    ?? env.POLYTH_RESOURCES_DIR
    ?? resourcesPathFromProcess();
  if (resourcesDir) {
    const packaged = join(resourcesDir, "polyth-link", name);
    if (exists(packaged)) return { ok: true, path: packaged, source: "packaged" };
  }

  // A checkout keeps whichever build ran last: `npm run build:link` makes a
  // debug build, so an old release build must not shadow it (the client's
  // lookup in joinedClient.ts picks the same way). On a tie release stays.
  const root = opts.repoRoot ?? defaultRepoRoot;
  const written = opts.modifiedAt ?? modifiedAt;
  const release = join(root, "target", "release", name);
  const debug = join(root, "target", "debug", name);
  const hasRelease = exists(release);
  const hasDebug = exists(debug);
  if (hasDebug && (!hasRelease || written(debug) > written(release))) return { ok: true, path: debug, source: "dev-debug" };
  if (hasRelease) return { ok: true, path: release, source: "dev-release" };
  return { ok: false, reason: "missing" };
}
