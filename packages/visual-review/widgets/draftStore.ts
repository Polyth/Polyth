// One unsent review per chat: the marks, and which composer attachments were
// made from them. Kept in memory with identical snapshots between changes
// (a `useSyncExternalStore` source) and mirrored to localStorage, so a reload
// in the middle of a review loses nothing.
import { emptyReviewDraft, parseReviewDraft, type ReviewDraft } from "../src/shared.ts";

/** The chat a review belongs to; `sessionId: null` is the unsent new chat. */
export interface ReviewTarget {
  projectId: string;
  sessionId: string | null;
}

/** A composer attachment rendered from one marked image. */
export interface TrackedImage {
  id: string;
  /** Of the marks it shows; a different hash means it is stale. */
  hash: string;
  /** Project-relative path of the stored copy. */
  path?: string;
}

export interface ReviewAttached {
  /** The `review.md` attachment and the hash of its text. */
  md?: string;
  mdHash?: string;
  /** Of the whole review the attachments were made from (words, shapes and
   *  numbers); absent when some of them could not be made. */
  draftHash?: string;
  /** By source id. */
  images: Readonly<Record<string, TrackedImage>>;
}

export interface ReviewState {
  draft: ReviewDraft;
  attached: ReviewAttached;
}

const PREFIX = "polyth.review.v1:";
const INDEX_KEY = "polyth.review.v1.index";
const MAX_TARGETS = 20;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_STORED_CHARS = 400_000;

const EMPTY: ReviewState = Object.freeze({ draft: emptyReviewDraft(), attached: Object.freeze({ images: Object.freeze({}) }) });

export const emptyReviewState = (): ReviewState => EMPTY;

export const targetKey = (target: ReviewTarget): string => target.sessionId ?? `new:${target.projectId}`;

export const trackedIds = (attached: ReviewAttached): string[] => [
  ...(attached.md ? [attached.md] : []),
  ...Object.values(attached.images).map((image) => image.id),
];

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
let storageOverride: StorageLike | null | undefined;

/** Tests swap the storage; `null` turns persistence off. */
export function setReviewStorage(storage: StorageLike | null | undefined): void {
  storageOverride = storage;
  entries.clear();
}

function storage(): StorageLike | null {
  if (storageOverride !== undefined) return storageOverride;
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

interface Entry {
  state: ReviewState;
  listeners: Set<() => void>;
}
const entries = new Map<string, Entry>();

function parseAttached(raw: unknown): ReviewAttached {
  const images: Record<string, TrackedImage> = {};
  if (!raw || typeof raw !== "object") return { images };
  const value = raw as { md?: unknown; mdHash?: unknown; draftHash?: unknown; images?: unknown };
  const short = (input: unknown, max: number): string | undefined => (typeof input === "string" && input !== "" && input.length <= max ? input : undefined);
  if (value.images && typeof value.images === "object") {
    for (const [sourceId, item] of Object.entries(value.images as Record<string, unknown>).slice(0, 60)) {
      if (!item || typeof item !== "object" || sourceId.length > 2000) continue;
      const image = item as Record<string, unknown>;
      const id = short(image.id, 200);
      const hash = short(image.hash, 64);
      if (!id || !hash) continue;
      const path = short(image.path, 1000);
      images[sourceId] = path ? { id, hash, path } : { id, hash };
    }
  }
  const attached: ReviewAttached = { images };
  const md = short(value.md, 200);
  const mdHash = short(value.mdHash, 64);
  if (md) attached.md = md;
  if (md && mdHash) attached.mdHash = mdHash;
  const draftHash = short(value.draftHash, 64);
  if (draftHash && trackedIds(attached).length > 0) attached.draftHash = draftHash;
  return attached;
}

function load(key: string): ReviewState {
  const store = storage();
  if (!store) return EMPTY;
  try {
    const text = store.getItem(PREFIX + key);
    if (!text || text.length > MAX_STORED_CHARS) return EMPTY;
    const raw = JSON.parse(text) as { at?: unknown; draft?: unknown; attached?: unknown };
    if (typeof raw.at !== "number" || Date.now() - raw.at > MAX_AGE_MS) return EMPTY;
    const draft = parseReviewDraft(raw.draft);
    if (!draft) return EMPTY;
    const attached = parseAttached(raw.attached);
    return draft.marks.length === 0 && trackedIds(attached).length === 0 ? EMPTY : { draft, attached };
  } catch {
    return EMPTY;
  }
}

function persist(key: string, state: ReviewState): void {
  const store = storage();
  if (!store) return;
  try {
    const known: string[] = (() => {
      try {
        const parsed = JSON.parse(store.getItem(INDEX_KEY) ?? "[]") as unknown;
        return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
      } catch {
        return [];
      }
    })().filter((item) => item !== key);
    if (state.draft.marks.length === 0 && trackedIds(state.attached).length === 0) {
      store.removeItem(PREFIX + key);
    } else {
      store.setItem(PREFIX + key, JSON.stringify({ at: Date.now(), draft: state.draft, attached: state.attached }));
      known.push(key);
    }
    for (const stale of known.splice(0, Math.max(0, known.length - MAX_TARGETS))) store.removeItem(PREFIX + stale);
    store.setItem(INDEX_KEY, JSON.stringify(known));
  } catch {
    // A full or blocked storage costs only the reload safety net.
  }
}

function entry(target: ReviewTarget): Entry {
  const key = targetKey(target);
  let found = entries.get(key);
  if (!found) {
    found = { state: load(key), listeners: new Set() };
    entries.set(key, found);
  }
  return found;
}

/** The review of a chat. The same object until it changes. */
export function getReview(target: ReviewTarget): ReviewState {
  return entry(target).state;
}

/** Change a review. Returning the state it was given changes nothing. */
export function updateReview(target: ReviewTarget, change: (state: ReviewState) => ReviewState): ReviewState {
  const found = entry(target);
  const next = change(found.state);
  if (next === found.state) return next;
  found.state = next;
  persist(targetKey(target), next);
  for (const listener of [...found.listeners]) listener();
  return next;
}

export const updateDraft = (target: ReviewTarget, change: (draft: ReviewDraft) => ReviewDraft): ReviewState =>
  updateReview(target, (state) => {
    const draft = change(state.draft);
    return draft === state.draft ? state : { ...state, draft };
  });

export function subscribeReview(target: ReviewTarget, listener: () => void): () => void {
  const found = entry(target);
  found.listeners.add(listener);
  return () => { found.listeners.delete(listener); };
}

let counter = 0;
/** An id for a new mark, unique in this browser. */
export const newMarkId = (): string => `m${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
