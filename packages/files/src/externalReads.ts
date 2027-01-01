// Which files outside a project the read-only views (editor, raw media,
// stat) may open by absolute path. Installation-wide: folders are on the
// server's disk, not inside any one Space, so only the instance owner edits
// the list. Writes never leave the project, whatever this says.
import os from "node:os";
import path from "node:path";
import { mkdirSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { askForSetting, atomicWriteSync } from "@polyth/plugins";

export interface ExternalReadPolicy {
  /** Absolute folders; a file must sit inside one of them. */
  folders: string[];
  /** Lowercase extensions without the dot; a file must have one of them. */
  extensions: string[];
}

/** The temp folder (agents leave screenshots and renders there; chat links
 *  name the literal `/tmp` even when TMPDIR points elsewhere) and only the
 *  types the raw endpoint shows inline: media, PDF and plain text. */
export const DEFAULT_EXTERNAL_READ_POLICY: ExternalReadPolicy = {
  folders: [...new Set([os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])])],
  extensions: [
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico",
    "mp4", "m4v", "mov", "ogv", "webm",
    "aac", "flac", "m4a", "mp3", "oga", "ogg", "wav", "weba",
    "pdf", "txt", "md", "json", "csv", "log",
  ],
};

const MAX_FOLDERS = 32;
const MAX_EXTENSIONS = 64;
const EXTENSION_RE = /^[a-z0-9][a-z0-9_+-]{0,15}$/;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

/** Validate owner input. Bad entries are rejected, never silently dropped. */
export function normalizeExternalReadPolicy(input: unknown): ExternalReadPolicy {
  const value = (input ?? {}) as { folders?: unknown; extensions?: unknown };
  if (!Array.isArray(value.folders) || !Array.isArray(value.extensions)) {
    throw invalid("folders and extensions must be lists");
  }
  const folders = [...new Set(value.folders.map((folder) => {
    const text = typeof folder === "string" ? folder.trim() : "";
    if (!path.isAbsolute(text) || text.includes("\0")) throw invalid(`folder must be an absolute path: ${String(folder)}`);
    return path.resolve(text);
  }))];
  const extensions = [...new Set(value.extensions.map((extension) => {
    const text = typeof extension === "string" ? extension.trim().toLowerCase().replace(/^\./, "") : "";
    if (!EXTENSION_RE.test(text)) throw invalid(`not a file extension: ${String(extension)}`);
    return text;
  }))];
  if (folders.length > MAX_FOLDERS) throw invalid(`at most ${MAX_FOLDERS} folders`);
  if (extensions.length > MAX_EXTENSIONS) throw invalid(`at most ${MAX_EXTENSIONS} extensions`);
  return { folders, extensions };
}

const within = (folder: string, file: string): boolean => {
  const rel = path.relative(folder, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

const allowed = (policy: ExternalReadPolicy, folders: readonly string[], file: string): boolean =>
  policy.extensions.includes(path.extname(file).slice(1).toLowerCase())
  && folders.some((folder) => within(folder, file));

const forbidden = (shown: string, asks: readonly string[] = []): Error => Object.assign(
  new Error([`Reading ${shown} is not allowed: files outside the project open only from the folders and file types in Settings → File editor`, ...asks].join(". ")),
  { code: "forbidden" },
);

/** What the person could allow for the file to open. It names only the path that was asked for. */
const asksFor = (policy: ExternalReadPolicy, folders: readonly string[], file: string): string[] => {
  const extension = path.extname(file).slice(1).toLowerCase();
  return [
    ...(folders.some((folder) => within(folder, file)) ? [] : [askForSetting("files/folders", path.dirname(file), "add")]),
    ...(!extension || policy.extensions.includes(extension) ? [] : [askForSetting("files/extensions", extension, "add")]),
  ];
};

/** Lexical check, for hosts where the real path cannot be resolved (SSH). */
export function assertExternalReadPath(policy: ExternalReadPolicy, file: string, shown = file): void {
  if (!allowed(policy, policy.folders, file)) throw forbidden(shown, asksFor(policy, policy.folders, file));
}

/** Resolve an absolute path outside the project, or refuse it. The request is
 *  checked before the disk is touched (a refusal never reveals whether the
 *  file exists) and again after symlinks resolve, so a link inside an allowed
 *  folder cannot reach a file elsewhere or of another type. */
export async function resolveExternalRead(policy: ExternalReadPolicy, file: string, shown = file): Promise<string> {
  const realFolders = await Promise.all(policy.folders.map((folder) => realpath(folder).catch(() => folder)));
  const requested = path.resolve(file);
  const folders = [...policy.folders, ...realFolders];
  if (!allowed(policy, folders, requested)) throw forbidden(shown, asksFor(policy, folders, requested));
  let real: string;
  try {
    real = await realpath(requested);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw Object.assign(new Error(`File not found: ${shown}`), { code: "not-found" });
    }
    throw err;
  }
  if (!allowed(policy, realFolders, real)) throw forbidden(shown);
  return real;
}

export interface ExternalReadStore {
  get(): ExternalReadPolicy;
  /** Advances with every accepted save; 0 until the owner first saves. */
  revision(): number;
  /** Replace the policy. With `expectedRevision`, only while the stored
   *  revision still matches (else a `conflict` error and nothing written). */
  set(input: unknown, expectedRevision?: number): ExternalReadPolicy;
}

const conflict = (): Error => Object.assign(
  new Error("the readable outside files were changed elsewhere; refresh and retry"),
  { code: "conflict" },
);

/** One JSON file in the package's installation data folder. A missing or
 *  unreadable file means the defaults. A save reaches the disk before the
 *  readers see it, and check-and-write is one synchronous step, so two saves
 *  cannot both pass the same revision. */
export function createExternalReadStore(dir: string): ExternalReadStore {
  const file = path.join(dir, "external-reads.json");
  let cached: { policy: ExternalReadPolicy; revision: number } | null = null;
  const load = () => {
    if (cached) return cached;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { revision?: unknown };
      const revision = Number.isSafeInteger(raw.revision) && Number(raw.revision) > 0 ? Number(raw.revision) : 0;
      cached = { policy: normalizeExternalReadPolicy(raw), revision };
    } catch {
      cached = { policy: DEFAULT_EXTERNAL_READ_POLICY, revision: 0 };
    }
    return cached;
  };
  return {
    get: () => load().policy,
    revision: () => load().revision,
    set(input, expectedRevision) {
      const current = load();
      if (expectedRevision !== undefined && expectedRevision !== current.revision) throw conflict();
      const policy = normalizeExternalReadPolicy(input);
      const revision = current.revision + 1;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      atomicWriteSync(file, `${JSON.stringify({ ...policy, revision }, null, 2)}\n`, 0o600);
      cached = { policy, revision };
      return policy;
    },
  };
}
