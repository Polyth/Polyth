/** Upkeep planning: what the daily free pass would change in a project's
 * memory. Pure and deterministic: no database, no file system, no model. The
 * caller supplies the records, the clock and a file-existence check, then
 * applies the plan through the store, which re-checks every revision.
 *
 * Only notes nobody stands behind may be retired: a note a person wrote,
 * approved or pinned is never merged, archived or rewritten (`personOwned`). */
import type { MemoryFreshness, MemoryRecordDto, MemoryUpkeepSettings } from "./contracts.ts";
import { personOwned, searchText, stemOf } from "./store.ts";

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface UpkeepRecord extends MemoryRecordDto {
  /** How often agents recalled, searched or read it since tracking started. */
  uses: number;
  lastUsedAt?: number;
}

type UpkeepChange =
  | { action: "merged"; id: string; revision: number; into: string }
  | { action: "archived" | "aged" | "expired"; id: string; revision: number }
  | { action: "flagged"; id: string; revision: number; missing: string[] }
  | { action: "unflagged"; id: string; revision: number; freshness: MemoryFreshness };

interface UpkeepPlan {
  changes: UpkeepChange[];
  /** Groups of look-alike notes the free pass could not decide; only notes
   * nobody stands behind, at most `MAX_GROUP` each, largest first. */
  groups: UpkeepRecord[][];
  examined: number;
}

interface UpkeepPlanInput {
  records: readonly UpkeepRecord[];
  settings: MemoryUpkeepSettings;
  now: number;
  /** Usage has been counted since then; a note is never unused before it. */
  trackingSince: number;
  /** Whether a project-relative path exists; `undefined` when the path is not
   * anchored in this project (its first folder is not there), so it says
   * nothing. Absent: file references are not checked. */
  pathExists?: (path: string) => boolean | undefined;
  /** Notes upkeep itself marked `needs-review`, with the freshness they had. */
  flaggedByUpkeep?: ReadonlyMap<string, MemoryFreshness>;
  /** Notes whose upkeep change a person undid: left as they are. */
  held?: ReadonlySet<string>;
  /** The layer being tidied: a project's (default) or one person's own notes. */
  layer?: "project" | "person" | "agent";
}

const AGENT_HISTORY = new Set(["kind:episode", "kind:thread", "kind:summary"]);
const MAX_GROUP = 5;
/** A recurring log (monitoring alerts) keeps this many newest entries,
 * whatever their age: an agent compares a new alert with the last ones. */
const LOG_KEEP = 3;
const MAX_REFS = 12;
/** A word in more notes than this tells duplicates apart from nothing. */
const COMMON_SHARE = 0.05;
const COMMON_FLOOR = 8;
/** Whatever the memory's size, a word in more notes than this is not used to
 * find pairs: it keeps one run's work near-linear. */
const COMMON_CAP = 64;
/** Pairs one run compares at most. Upkeep runs on the server's event loop;
 * pairs past this wait for the next run, which has fewer notes to look at. */
const MAX_PAIRS = 60_000;

// Words that turn a rule into its opposite: "always X" and "never X" share
// every other word and must never read as one note.
const POLARITY = new Set([
  "not", "no", "never", "dont", "doesnt", "isnt", "arent", "wont", "cant", "cannot", "shouldnt", "mustnt", "avoid", "without", "disable", "disabled", "forbidden", "stop",
  "always", "must", "only", "enable", "enabled",
  "не", "ні", "ніколи", "без", "заборонено", "нельзя", "никогда", "нет", "завжди", "лише", "тільки", "вимкнути", "вимкнено", "увімкнути", "увімкнено",
]);
const STOP = new Set("a an and are as at be been but by can could do does for from had has have how i if in into is it its me my of on or our should so than that the their them then there these they this those to was we were what when where which who will with would you your а але бо був була були в від він вона вони для до з за і із й їх на по про та то у це цей ця чи що як".split(" "));

interface Shape {
  record: UpkeepRecord;
  exact: string;
  /** Part of the body was not read (`SHAPE_CHARS`). */
  long: boolean;
  words: Set<string>;
  title: Set<string>;
  numbers: Set<string>;
  polarity: Set<string>;
}

const wordsOf = (text: string): string[] =>
  searchText(text).toLowerCase().match(/[\p{L}\p{N}]+(?:[._/:-][\p{L}\p{N}]+)*/gu) ?? [];

/** Case-, space- and punctuation-blind form of a text, for exact comparison. */
const foldAll = (text: string): string => searchText(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** FNV-1a: a cheap 32-bit fingerprint, enough to tell two texts apart here. */
const fnv = (text: string): string => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) { hash ^= text.charCodeAt(index); hash = Math.imul(hash, 0x01000193); }
  return (hash >>> 0).toString(36);
};
/** Characters of a body that decide likeness: enough to tell two notes apart,
 * and it keeps reading a large memory cheap. */
const SHAPE_CHARS = 2_000;
const shapeOf = (record: UpkeepRecord): Shape => {
  const words = new Set<string>(); const title = new Set<string>(); const numbers = new Set<string>(); const polarity = new Set<string>();
  const take = (text: string, into?: Set<string>) => {
    for (const word of wordsOf(text)) {
      if (POLARITY.has(word)) { polarity.add(word); continue; }
      if (/^\p{N}/u.test(word)) { numbers.add(word); continue; }
      if (STOP.has(word) || [...word].length < 2) continue;
      const stem = stemOf(word) ?? word;
      words.add(stem); into?.add(stem);
    }
  };
  const body = record.body.slice(0, SHAPE_CHARS);
  take(record.title, title);
  take(body);
  for (const tag of record.tags) take(tag);
  // A hash of the whole folded body tells apart two long notes that only
  // share their first part.
  const exact = `${wordsOf(`${record.title}\n${body}`).join(" ")}#${record.body.length > SHAPE_CHARS ? fnv(foldAll(record.body)) : ""}`;
  return { record, exact, long: record.body.length > SHAPE_CHARS, words, title, numbers, polarity };
};

const overlap = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
  let shared = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of small) if (large.has(item)) shared++;
  return shared;
};
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => a.size === b.size && overlap(a, b) === a.size;

type Likeness = "duplicate" | "look-alike" | "distinct";

/** How two notes relate. `duplicate` is certain enough to retire one without
 * a model: same words, same numbers, same polarity. `look-alike` is a likely
 * restatement or update a model may judge. */
export function likeness(a: UpkeepRecord, b: UpkeepRecord): Likeness {
  return compare(shapeOf(a), shapeOf(b));
}

const compare = (a: Shape, b: Shape): Likeness => {
  if (a.exact && a.exact === b.exact) return "duplicate";
  // One intersection per set: this runs for every candidate pair.
  const shared = overlap(a.words, b.words);
  const union = a.words.size + b.words.size - shared;
  const words = union ? shared / union : 1;
  const sharedTitle = overlap(a.title, b.title);
  const titleUnion = a.title.size + b.title.size - sharedTitle;
  const titles = titleUnion ? sharedTitle / titleUnion : 1;
  const smaller = Math.min(a.words.size, b.words.size);
  const contained = smaller ? shared / smaller : 0;
  const compatible = sameSet(a.numbers, b.numbers) && sameSet(a.polarity, b.polarity);
  // Certain only about what was read: an unread tail may hold the one fact
  // that differs, so such a pair is for a judge, not for the free pass.
  const fullyRead = !a.long && !b.long;
  if (compatible && fullyRead && (words >= 0.85 || (contained >= 0.95 && smaller >= 8 && titles >= 0.5))) return "duplicate";
  if (words >= 0.5 || (titles >= 0.8 && words >= 0.3)) return "look-alike";
  return "distinct";
};

/** Pairs worth comparing: notes that share at least two telling words (one,
 * for very short notes). Keeps a large memory far from n². */
function candidatePairs(shapes: readonly Shape[]): Array<[number, number]> {
  const postings = new Map<string, number[]>();
  shapes.forEach((shape, index) => { for (const word of shape.words) { const list = postings.get(word); if (list) list.push(index); else postings.set(word, [index]); } });
  const common = Math.min(COMMON_CAP, Math.max(COMMON_FLOOR, Math.ceil(shapes.length * COMMON_SHARE)));
  const pairs: Array<[number, number]> = [];
  const exact = new Map<string, number>();
  shapes.forEach((shape, index) => {
    const first = shape.exact ? exact.get(shape.exact) : undefined;
    if (first !== undefined) pairs.push([first, index]); else if (shape.exact) exact.set(shape.exact, index);
    const shared = new Map<number, number>();
    for (const word of shape.words) {
      const list = postings.get(word)!;
      if (list.length > common) continue;
      for (const other of list) if (other > index) shared.set(other, (shared.get(other) ?? 0) + 1);
    }
    for (const [other, count] of shared) {
      if (count >= 2 || (count >= 1 && Math.min(shape.words.size, shapes[other]!.words.size) <= 3)) pairs.push([index, other]);
    }
  });
  return pairs.length > MAX_PAIRS ? pairs.slice(0, MAX_PAIRS) : pairs;
}

const unionFind = (size: number) => {
  const parent = Array.from({ length: size }, (_, index) => index);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]!]!; x = parent[x]!; } return x; };
  return { find, join: (a: number, b: number) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb); } };
};

const groupsOf = (size: number, pairs: ReadonlyArray<[number, number]>): number[][] => {
  const sets = unionFind(size);
  const paired = new Set<number>();
  for (const [a, b] of pairs) { sets.join(a, b); paired.add(a); paired.add(b); }
  const groups = new Map<number, number[]>();
  for (const index of paired) {
    const root = sets.find(index);
    const group = groups.get(root);
    if (group) group.push(index); else groups.set(root, [index]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
};

/** The note a group keeps: one a person stands behind, then an active one,
 * then the most used, the fuller, the newer. */
export const keeperOrder = (a: UpkeepRecord, b: UpkeepRecord): number =>
  Number(personOwned(b)) - Number(personOwned(a))
  || Number(b.lifecycle === "active") - Number(a.lifecycle === "active")
  || b.uses - a.uses
  || b.body.length - a.body.length
  || b.updatedAt - a.updatedAt
  || (a.id < b.id ? -1 : 1);

// "2026-11-02 19:29Z …", "2026-09-05: FIX:…", "2026-07-03(PM): …", "2026-11-26 13:00 bug triage: …"
const DATED = /^\s*(\d{4}-\d{2}-\d{2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?Z?|\s*\([^)]{1,12}\))?\s*[:—–-]?\s*/u;
/** A work log is a note whose title starts with a date. Its series is the
 * first two words after the date ("load alert", "bug triage"); its date is
 * the earlier of that title date and when it was saved. */
export function workLog(record: Pick<MemoryRecordDto, "title" | "createdAt">): { series: string; at: number } | undefined {
  const match = DATED.exec(record.title);
  if (!match) return undefined;
  const titled = Date.parse(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(titled)) return undefined;
  const words = searchText(record.title.slice(match[0].length)).toLowerCase().match(/\p{L}+/gu) ?? [];
  return { series: words.slice(0, 2).join(" ") || "-", at: Math.min(titled, record.createdAt) };
}

const PATH = /(?<![\w/.:@~-])((?:[\w@-][\w@.-]*\/)+[\w@-][\w@.-]*\.[A-Za-z0-9]{1,10})(?![\w/])/g;
/** Project-relative file paths a note names: in its body and title and in
 * what it applies to. URLs, absolute and home paths and `..` are left out. */
export function fileReferences(record: Pick<MemoryRecordDto, "title" | "body" | "applicability">): string[] {
  const found = new Set<string>();
  const add = (path: string) => {
    let end = path.length;
    while (end > 0 && ".,;:".includes(path[end - 1]!)) end--;
    const clean = path.slice(0, end).replace(/^\.\//, "");
    if (!clean || clean.includes("..") || clean.startsWith("/") || /[*?[\]{}]/.test(clean) || clean.length > 300) return;
    found.add(clean);
  };
  for (const path of record.applicability.paths ?? []) add(path);
  for (const text of [record.title, record.body]) for (const match of text.matchAll(PATH)) add(match[1]!);
  return [...found].slice(0, MAX_REFS);
}

export function planUpkeep(input: UpkeepPlanInput): UpkeepPlan {
  const { settings, now } = input;
  const layer = input.layer ?? "project";
  const records = input.records.filter((record) => (record.layer ?? "project") === layer && (record.lifecycle === "active" || record.lifecycle === "candidate") && !input.held?.has(record.id)
    // An agent's summaries and threads are its history, not notes to tidy.
    && !(layer === "agent" && record.tags.some((tag) => AGENT_HISTORY.has(tag))));
  // Upkeep leaves these as they are. In an agent's layer a lock or a pin is enough.
  const kept = (record: UpkeepRecord) => personOwned(record) || (layer === "agent" && (record.userLocked || record.pinned));
  const changes: UpkeepChange[] = [];
  const touched = new Set<string>();
  const shapes = records.map(shapeOf);
  const pairs = candidatePairs(shapes);
  const duplicates: Array<[number, number]> = [];
  const lookAlikes: Array<[number, number]> = [];
  for (const [a, b] of pairs) {
    const kind = compare(shapes[a]!, shapes[b]!);
    if (kind === "duplicate") duplicates.push([a, b]);
    else if (kind === "look-alike") lookAlikes.push([a, b]);
  }

  if (settings.mergeDuplicates) {
    for (const group of groupsOf(shapes.length, duplicates)) {
      const members = group.map((index) => records[index]!).sort(keeperOrder);
      const keeper = members[0]!;
      for (const member of members.slice(1)) {
        if (kept(member)) continue;
        changes.push({ action: "merged", id: member.id, revision: member.revision, into: keeper.id });
        touched.add(member.id);
      }
    }
  }

  if (settings.archiveLogsDays > 0) {
    const series = new Map<string, Array<{ record: UpkeepRecord; at: number }>>();
    for (const record of records) {
      if (touched.has(record.id) || record.lifecycle !== "active" || personOwned(record)) continue;
      const log = workLog(record);
      if (!log) continue;
      const members = series.get(log.series) ?? [];
      members.push({ record, at: log.at });
      series.set(log.series, members);
    }
    for (const members of series.values()) {
      members.sort((a, b) => b.at - a.at || b.record.createdAt - a.record.createdAt);
      // A one-off log has nothing to be compared with; a series keeps its newest.
      const keep = members.length > 1 ? LOG_KEEP : 0;
      members.forEach(({ record, at }, index) => {
        if (index < keep || now - at < settings.archiveLogsDays * DAY_MS) return;
        changes.push({ action: "aged", id: record.id, revision: record.revision });
        touched.add(record.id);
      });
    }
  }

  for (const record of records) {
    if (touched.has(record.id) || kept(record)) continue;
    if (record.lifecycle === "candidate" && settings.expireCandidatesDays > 0 && now - record.createdAt >= settings.expireCandidatesDays * DAY_MS) {
      changes.push({ action: "expired", id: record.id, revision: record.revision });
      touched.add(record.id);
      continue;
    }
    if (record.lifecycle !== "active" || settings.archiveUnusedDays <= 0) continue;
    const lastSeen = Math.max(record.updatedAt, record.lastUsedAt ?? 0, input.trackingSince);
    if (now - lastSeen >= settings.archiveUnusedDays * DAY_MS) {
      changes.push({ action: "archived", id: record.id, revision: record.revision });
      touched.add(record.id);
    }
  }

  if (settings.checkFileReferences && input.pathExists) {
    for (const record of records) {
      if (touched.has(record.id)) continue;
      const known = fileReferences(record).map((path) => [path, input.pathExists!(path)] as const).filter(([, exists]) => exists !== undefined);
      if (!known.length) continue;
      const missing = known.filter(([, exists]) => !exists).map(([path]) => path);
      if (missing.length && record.freshness !== "needs-review") {
        changes.push({ action: "flagged", id: record.id, revision: record.revision, missing });
        touched.add(record.id);
      } else if (!missing.length && record.freshness === "needs-review") {
        const before = input.flaggedByUpkeep?.get(record.id);
        if (before) { changes.push({ action: "unflagged", id: record.id, revision: record.revision, freshness: before }); touched.add(record.id); }
      }
    }
  }

  // What a model may judge: look-alikes still active this run, all of them
  // notes nobody stands behind. Bigger groups first: one call settles more.
  const groups = groupsOf(shapes.length, lookAlikes)
    .map((group) => group.map((index) => records[index]!).filter((record) => record.lifecycle === "active" && !touched.has(record.id)))
    .filter((group) => group.length > 1 && group.every((record) => !personOwned(record)))
    .map((group) => group.sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_GROUP))
    .sort((a, b) => b.length - a.length);
  return { changes, groups, examined: records.length };
}
