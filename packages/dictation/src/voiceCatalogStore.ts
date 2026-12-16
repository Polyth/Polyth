// Server only. The voice catalog this installation uses: the list shipped in
// `catalog/voice-catalog.json`, or a newer copy of the same file fetched from
// Polyth's package site and kept in the package's data directory. A fetched
// document goes through `parseVoiceCatalog` like the shipped one, replaces it
// only with a higher revision, and a failed or refused fetch changes nothing.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  VOICE_CATALOG_SCHEMA,
  parseVoiceCatalog,
  type VoiceCatalog,
  type VoiceCatalogLimits,
} from "./voiceCatalog.ts";
// Imported, not read from a path beside this file: the desktop app bundles the
// server into one main.js, where `../catalog/` does not exist, and a path read
// there left every Windows/macOS/Linux desktop with an empty list.
import shippedCatalog from "../catalog/voice-catalog.json" with { type: "json" };

/** Where a newer list is published: the package site (packages.polyth.app)
 *  serves the repository's `catalog/voice-catalog.json` at a path named for
 *  the schema, so a later schema can be published beside this one and older
 *  installations keep reading theirs. */
export const VOICE_CATALOG_URL = `https://packages.polyth.app/voice/v${VOICE_CATALOG_SCHEMA}/catalog.json`;

const MAX_BYTES = 512 * 1024;
const FETCH_TIMEOUT_MS = 10_000;

interface VoiceCatalogState {
  catalog: VoiceCatalog;
  source: "bundled" | "updated";
  /** When a newer list was last looked for (ms), or null if never. */
  checkedAt: number | null;
}

export interface VoiceCatalogStore {
  current(): VoiceCatalogState;
  /** Looks for a newer list now. Rejects with a coded error; the list in use stays. */
  refresh(): Promise<{ changed: boolean; state: VoiceCatalogState }>;
}

interface VoiceCatalogStoreOptions {
  /** The package's data directory. */
  dir: string;
  limits: VoiceCatalogLimits;
  fetchFn?: typeof fetch;
  url?: string;
  /** Stands in for the shipped list (tests). */
  bundled?: unknown;
  now?: () => number;
}

const EMPTY: VoiceCatalog = { schema: VOICE_CATALOG_SCHEMA, revision: 0, updated: "1970-01-01", offers: [] };

const coded = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

/** Reads at most `MAX_BYTES` of a response; a longer body is refused, not truncated. */
async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BYTES) {
      await reader.cancel().catch(() => {});
      throw coded("invalid-input", "The voice list is larger than expected.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function createVoiceCatalogStore(options: VoiceCatalogStoreOptions): VoiceCatalogStore {
  const fetchFn = options.fetchFn ?? fetch;
  const now = options.now ?? Date.now;
  const updatedFile = join(options.dir, "voice-catalog.json");
  const metaFile = join(options.dir, "voice-catalog.meta.json");

  const parse = (document: () => unknown): VoiceCatalog | null => {
    try {
      return parseVoiceCatalog(document(), options.limits).catalog;
    } catch {
      return null;
    }
  };

  // The shipped list is checked by the package's tests; one that fails the
  // limits still lets the server start, with nothing to recommend.
  const bundled = parse(() => options.bundled ?? shippedCatalog) ?? EMPTY;
  const stored = parse(() => readJson(updatedFile));
  let catalog = stored && stored.revision > bundled.revision ? stored : bundled;
  let source: VoiceCatalogState["source"] = catalog === bundled ? "bundled" : "updated";
  let checkedAt: number | null = null;
  try {
    const meta = readJson(metaFile) as { checkedAt?: unknown };
    if (typeof meta.checkedAt === "number" && Number.isFinite(meta.checkedAt)) checkedAt = meta.checkedAt;
  } catch {
    // Never looked yet.
  }

  const write = (file: string, value: unknown): void => {
    mkdirSync(options.dir, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(temporary, file);
  };

  const current = (): VoiceCatalogState => ({ catalog, source, checkedAt });
  let inFlight: ReturnType<VoiceCatalogStore["refresh"]> | null = null;

  const refresh = async (): ReturnType<VoiceCatalogStore["refresh"]> => {
    let response: Response;
    try {
      response = await fetchFn(options.url ?? VOICE_CATALOG_URL, {
        redirect: "error",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
    } catch (error) {
      throw Object.assign(coded("network_error", "The voice list could not be reached."), { cause: error });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw coded("network_error", `The voice list answered ${response.status}.`);
    }
    let parsed: VoiceCatalog;
    try {
      parsed = parseVoiceCatalog(JSON.parse(await boundedText(response)), options.limits).catalog;
    } catch (error) {
      if ((error as { code?: string }).code) throw error;
      throw Object.assign(coded("invalid-input", "The voice list could not be read."), { cause: error });
    }
    checkedAt = now();
    write(metaFile, { checkedAt });
    // Only forward: an older or equal document (a cache, a rollback, a replay)
    // never replaces what is in use.
    if (parsed.revision <= catalog.revision) return { changed: false, state: current() };
    write(updatedFile, parsed);
    catalog = parsed;
    source = "updated";
    return { changed: true, state: current() };
  };

  return {
    current,
    refresh() {
      inFlight ??= refresh().finally(() => {
        inFlight = null;
      });
      return inFlight;
    },
  };
}
