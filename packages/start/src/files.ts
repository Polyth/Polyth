// Managed copies of Start's layer files in the agent's private folder.
// A file is (re)written only while it is exactly what Polyth wrote last time
// (the ledger keeps its hash), so the person's edits always win. Person-owned
// files are written once. Never follows a symlink and never leaves the folder.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import { START_DIR } from "./content.ts";

const MAX_FILE_BYTES = 64 * 1024;

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** What happened to each file, for tests and diagnostics. */
export type FileOutcome = "written" | "unchanged" | "kept-edit" | "skipped";

function isPlainDir(path: string): boolean | undefined {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Create each missing directory from `root` down to `dir`; refuse links. */
function ensureDirs(root: string, dir: string): boolean {
  const rel = relative(root, dir);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) return false;
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    const state = isPlainDir(current);
    if (state === false) return false;
    if (state === undefined) mkdirSync(current);
  }
  return true;
}

function readIfFile(path: string): string | undefined | null {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_FILE_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    return null;
  }
}

const SAFE_REL = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9_][a-z0-9._-]*\.md$/i;

/**
 * Write `managed` (path under START_DIR → text) and, once, `owned` into
 * `folder`. `ledger` maps each managed path to the hash last written and is
 * updated in place. Returns the outcome per path.
 */
export function syncStartFiles(
  folder: string,
  managed: Readonly<Record<string, string>>,
  owned: Readonly<Record<string, string>>,
  ledger: Record<string, string>,
): Record<string, FileOutcome> {
  const out: Record<string, FileOutcome> = {};
  if (isPlainDir(folder) !== true) return out;
  const base = join(folder, START_DIR);
  const write = (rel: string, text: string, kind: "managed" | "owned") => {
    if (!SAFE_REL.test(rel) || rel.split("/").includes("..")) { out[rel] = "skipped"; return; }
    const target = join(base, ...rel.split("/"));
    if (!ensureDirs(folder, dirname(target))) { out[rel] = "skipped"; return; }
    const current = readIfFile(target);
    if (current === null) { out[rel] = "skipped"; return; }
    if (kind === "owned") {
      if (current !== undefined) { out[rel] = "unchanged"; return; }
      atomicWriteSync(target, text);
      out[rel] = "written";
      return;
    }
    const next = sha256(text);
    if (current !== undefined) {
      const now = sha256(current);
      if (now === next) { ledger[rel] = next; out[rel] = "unchanged"; return; }
      // Not what we wrote last: the person changed it (or wrote it first).
      if (ledger[rel] !== now) { out[rel] = "kept-edit"; return; }
    }
    atomicWriteSync(target, text);
    ledger[rel] = next;
    out[rel] = "written";
  };
  for (const [rel, text] of Object.entries(managed)) write(rel, text, "managed");
  for (const [rel, text] of Object.entries(owned)) write(rel, text, "owned");
  return out;
}

/** A person-owned file's text, or undefined. */
export function readStartFile(folder: string, rel: string): string | undefined {
  if (!SAFE_REL.test(rel)) return undefined;
  const text = readIfFile(join(folder, START_DIR, ...rel.split("/")));
  return typeof text === "string" ? text : undefined;
}
