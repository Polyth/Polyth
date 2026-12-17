// A person's recently opened addresses, for the Browser start page.
//
// One file per person per Space (`<space>/packages/browser/history/<person>.json`):
// what one member opened never reaches another member or another Space. Only
// addresses the person opened themselves are recorded (the address bar, a
// start-page row); pages an agent drives and links followed inside a page are
// not, so the list stays a short jump list rather than a full browsing log.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpaceStorage } from "@polyth/contracts";

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  /** Epoch milliseconds of the latest visit. */
  visitedAt: number;
  visits: number;
}

export const BROWSER_HISTORY_LIMIT = 100;
const MAX_URL_CHARS = 2_000;
const MAX_TITLE_CHARS = 200;

type HistoryStorage = Pick<SpaceStorage, "packageDir">;

const historyDir = (storage: HistoryStorage): string => join(storage.packageDir("browser"), "history");

const historyPath = (storage: HistoryStorage, userId: string): string =>
  join(historyDir(storage), `${createHash("sha256").update(userId).digest("hex").slice(0, 32)}.json`);

/** The address as history keeps it: http(s) only, no credentials, no fragment.
 *  null for anything that must not be remembered. */
export function historyUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = "";
  const url = parsed.toString();
  return url.length > MAX_URL_CHARS ? null : url;
}

const cleanTitle = (raw: unknown): string =>
  typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE_CHARS) : "";

function parseEntries(raw: string): BrowserHistoryEntry[] {
  const parsed = JSON.parse(raw) as { entries?: unknown };
  if (!Array.isArray(parsed.entries)) return [];
  const entries: BrowserHistoryEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed.entries as Array<Partial<BrowserHistoryEntry> | null>) {
    const url = typeof item?.url === "string" ? historyUrl(item.url) : null;
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const visitedAt = Number(item?.visitedAt);
    const visits = Number(item?.visits);
    entries.push({
      url,
      title: cleanTitle(item?.title),
      visitedAt: Number.isFinite(visitedAt) && visitedAt > 0 ? visitedAt : 0,
      visits: Number.isSafeInteger(visits) && visits > 0 ? visits : 1,
    });
    if (entries.length >= BROWSER_HISTORY_LIMIT) break;
  }
  return entries;
}

/** Newest first. A missing or corrupt file is an empty history. */
export async function readBrowserHistory(storage: HistoryStorage, userId: string): Promise<BrowserHistoryEntry[]> {
  try {
    return parseEntries(await readFile(historyPath(storage, userId), "utf8"));
  } catch {
    return [];
  }
}

// Changes to one file run one after another, so two navigations that finish
// together cannot drop each other's entry.
const writes = new Map<string, Promise<unknown>>();

function change(
  storage: HistoryStorage,
  userId: string,
  next: (entries: BrowserHistoryEntry[]) => BrowserHistoryEntry[] | null,
): Promise<BrowserHistoryEntry[]> {
  const file = historyPath(storage, userId);
  const run = (writes.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const current = await readBrowserHistory(storage, userId);
    const entries = next(current);
    if (!entries) return current;
    if (!entries.length) {
      await rm(file, { force: true });
      return entries;
    }
    await mkdir(historyDir(storage), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify({ entries })}\n`, { mode: 0o600 });
    await rename(temp, file);
    return entries;
  });
  const settled = run.finally(() => {
    if (writes.get(file) === settled) writes.delete(file);
  });
  writes.set(file, settled);
  settled.catch(() => {});
  return run;
}

/** Remember that this person opened `url`. An address that is already known
 *  moves to the top; an unrecordable one changes nothing. */
export function recordBrowserVisit(
  storage: HistoryStorage,
  userId: string,
  visit: { url: string; title?: string },
  now: number = Date.now(),
): Promise<BrowserHistoryEntry[]> {
  const url = historyUrl(visit.url);
  return change(storage, userId, (entries) => {
    if (!url) return null;
    const known = entries.find((entry) => entry.url === url);
    const title = cleanTitle(visit.title) || known?.title || "";
    return [
      { url, title, visitedAt: now, visits: (known?.visits ?? 0) + 1 },
      ...entries.filter((entry) => entry.url !== url),
    ].slice(0, BROWSER_HISTORY_LIMIT);
  });
}

/** Forget one address, or everything when no address is given. */
export function forgetBrowserHistory(
  storage: HistoryStorage,
  userId: string,
  url?: string,
): Promise<BrowserHistoryEntry[]> {
  return change(storage, userId, (entries) => {
    if (url === undefined) return [];
    const remaining = entries.filter((entry) => entry.url !== url);
    return remaining.length === entries.length ? null : remaining;
  });
}
