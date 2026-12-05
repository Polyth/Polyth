// Keeps the composer's draft in line with a review: one marked PNG per marked
// image and one `review.md`, as ordinary attachments that leave with the
// person's next Send. Marks stay editable until then; only what changed is
// rendered and uploaded again.
import type { WebPackageHost } from "@polyth/web-sdk";
import { buildReviewMarkdown, isEmptyDraft, markNumber, markedSources, marksOf, type ReviewDraft, type ReviewMark, type ReviewSource } from "../src/shared.ts";
import { emptyReviewState, getReview, targetKey, trackedIds, updateReview, type ReviewTarget, type TrackedImage } from "./draftStore.ts";
import { renderMarkedImage } from "./renderMarked.ts";

export type ReviewHost = { conversation: Partial<WebPackageHost["conversation"]> };

export type SyncResult = { ok: true } | { ok: false; reason: string };

export interface SyncDeps {
  render: (source: ReviewSource, marks: readonly ReviewMark[], numberOf: (mark: ReviewMark) => number) => Promise<File>;
  chatTitle?: () => string | undefined;
}

const DEFAULT_DEPS: SyncDeps = { render: renderMarkedImage };

/** True when the host can carry a review in a message draft. */
export const canSync = (host: ReviewHost): boolean =>
  typeof host.conversation.attachFile === "function" && typeof host.conversation.detachAttachment === "function";

/** FNV-1a, enough to tell "the same marks" from "changed marks". */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

/** What a marked copy shows: the shapes and their numbers, not the comments. */
export const marksHash = (draft: ReviewDraft, marks: readonly ReviewMark[]): string =>
  hashText(JSON.stringify(marks.map((mark) => [markNumber(draft, mark.id), mark.shape ?? null])));

/**
 * Everything the attachments of a review stand for: the words, the shapes and
 * the numbers. It is the same after a reload, so "nothing was marked since the
 * files were attached" can be told from "these files are an older version".
 */
export const reviewContentHash = (draft: ReviewDraft): string =>
  hashText([
    buildReviewMarkdown(draft),
    ...markedSources(draft).map((source) => `${source.id}:${marksHash(draft, marksOf(draft, source.id))}`),
  ].join("\n"));

interface Chain {
  tail: Promise<unknown>;
  /** A run that has not started yet; it will read the newest draft. */
  queued: Promise<SyncResult> | null;
  active: number;
}
const chains = new Map<string, Chain>();

export const isSyncing = (target: ReviewTarget): boolean => chains.has(targetKey(target));

/**
 * Bring the draft's attachments in line with the review. One run at a time
 * per chat; a request made during a run is served by exactly one more run
 * after it, so the last change always lands.
 */
export function syncReview(host: ReviewHost, target: ReviewTarget, deps: SyncDeps = DEFAULT_DEPS): Promise<SyncResult> {
  const key = targetKey(target);
  let chain = chains.get(key);
  if (!chain) {
    chain = { tail: Promise.resolve(), queued: null, active: 0 };
    chains.set(key, chain);
  }
  if (chain.queued) return chain.queued;
  const owner = chain;
  const run = owner.tail.then(() => {
    owner.queued = null;
    return syncOnce(host, target, deps);
  });
  owner.queued = run;
  owner.active += 1;
  owner.tail = run.then(() => undefined, () => undefined).then(() => {
    owner.active -= 1;
    if (owner.active === 0 && chains.get(key) === owner) chains.delete(key);
  });
  return run;
}

const reasonOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : String(error));

async function syncOnce(host: ReviewHost, target: ReviewTarget, deps: SyncDeps): Promise<SyncResult> {
  const { attachFile, detachAttachment, draftAttachments } = host.conversation;
  if (!attachFile || !detachAttachment) return { ok: false, reason: "This version of Polyth cannot attach a review." };
  const detach = (id: string | undefined) => {
    if (!id) return;
    try {
      detachAttachment(target, id);
    } catch (error) {
      console.error("[review] detach failed", error);
    }
  };
  const state = getReview(target);
  const { draft } = state;
  const images: Record<string, TrackedImage> = { ...state.attached.images };
  let md = state.attached.md;
  let mdHash = state.attached.mdHash;
  let failure: string | undefined;

  if (isEmptyDraft(draft)) {
    for (const id of trackedIds(state.attached)) detach(id);
    updateReview(target, (current) => (trackedIds(current.attached).length === 0 ? current : { ...current, attached: emptyReviewState().attached }));
    return { ok: true };
  }

  // Without the list the host cannot say what the person removed; then a
  // tracked attachment is taken to be there.
  const present = draftAttachments ? new Set(draftAttachments(target).map((attachment) => attachment.id)) : null;
  const stillThere = (id: string) => present === null || present.has(id);
  // Every file of the review has left the draft and nothing was marked since:
  // it was sent (or taken out) whole while this run waited its turn. Making
  // the files again would put a sent review into the next message.
  const tracked = trackedIds(state.attached);
  if (present && tracked.length > 0 && !tracked.some((id) => present.has(id)) && state.attached.draftHash === reviewContentHash(draft)) {
    updateReview(target, () => emptyReviewState());
    return { ok: true };
  }
  const sources = markedSources(draft);
  const hashes = new Map<string, string>();
  // Two screens of one page share a name; their marked copies must not.
  const seen = new Map<string, number>();
  const ordinal = new Map<string, number>();
  for (const source of sources) {
    if (source.kind !== "image") continue;
    const nth = (seen.get(source.name) ?? 0) + 1;
    seen.set(source.name, nth);
    ordinal.set(source.id, nth);
  }

  for (const source of sources) {
    if (source.kind !== "image") continue;
    const marks = marksOf(draft, source.id);
    const hash = marksHash(draft, marks);
    hashes.set(source.id, hash);
    const tracked = images[source.id];
    if (tracked && tracked.hash === hash && stillThere(tracked.id)) continue;
    try {
      const file = await deps.render(source, marks, (mark) => markNumber(draft, mark.id));
      const nth = ordinal.get(source.id) ?? 1;
      const name = nth > 1 ? file.name.replace(/(\.[a-z0-9]{1,5})?$/i, (extension) => `-${nth}${extension}`) : file.name;
      const result = await attachFile(target, name === file.name ? file : new File([file], name, { type: file.type }), { name });
      if (!result.ok) {
        failure ??= result.reason;
        continue;
      }
      detach(tracked?.id);
      images[source.id] = result.attachment.path
        ? { id: result.attachment.id, hash, path: result.attachment.path }
        : { id: result.attachment.id, hash };
    } catch (error) {
      failure ??= reasonOf(error);
    }
  }
  for (const [sourceId, tracked] of Object.entries(images)) {
    if (sources.some((source) => source.id === sourceId && source.kind === "image")) continue;
    detach(tracked.id);
    delete images[sourceId];
  }

  // The file names every marked copy that shows these marks; an image whose
  // copy could not be made (or is still the previous one, with other numbers)
  // is described by its coordinates alone.
  const markedPaths: Record<string, string> = {};
  for (const [sourceId, tracked] of Object.entries(images)) {
    if (tracked.path && tracked.hash === hashes.get(sourceId)) markedPaths[sourceId] = tracked.path;
  }
  const chatTitle = deps.chatTitle?.();
  const text = buildReviewMarkdown(draft, { markedPaths, ...(chatTitle ? { chatTitle } : {}) });
  const nextHash = hashText(text);
  if (!md || mdHash !== nextHash || !stillThere(md)) {
    try {
      const result = await attachFile(target, new File([text], "review.md", { type: "text/markdown" }), { name: "review.md" });
      if (result.ok) {
        detach(md);
        md = result.attachment.id;
        mdHash = nextHash;
      } else {
        failure ??= result.reason;
      }
    } catch (error) {
      failure ??= reasonOf(error);
    }
  }

  // Only the bookkeeping is written back: the person may have kept marking
  // while this ran, and that draft is theirs.
  // The files stand for the draft this run read once all of them were made;
  // until then they still stand for the draft of the last complete run.
  const draftHash = failure ? state.attached.draftHash : reviewContentHash(draft);
  updateReview(target, (current) => ({
    ...current,
    attached: { ...(md ? { md, ...(mdHash ? { mdHash } : {}) } : {}), ...(draftHash ? { draftHash } : {}), images },
  }));
  return failure ? { ok: false, reason: failure } : { ok: true };
}

/**
 * Watch a chat's draft: once a review's attachments have all left it (the
 * message was sent, or the person removed them), the review is over and its
 * marks are cleared. Marks made after the files were attached were in none of
 * them: those stay, as a review that is not attached yet. A review that was
 * never attached is kept. The first check runs at once, which settles a
 * review that was sent before a reload.
 */
export function watchReview(host: ReviewHost, target: ReviewTarget): () => void {
  const { subscribeDraftAttachments, draftAttachments } = host.conversation;
  if (!subscribeDraftAttachments || !draftAttachments) return () => {};
  let live = true;
  const check = () => {
    if (!live) return;
    if (isSyncing(target)) {
      // The run in flight may be replacing attachments; look again after it.
      void chains.get(targetKey(target))?.tail.then(check);
      return;
    }
    const ids = trackedIds(getReview(target).attached);
    if (ids.length === 0) return;
    const present = new Set(draftAttachments(target).map((attachment) => attachment.id));
    if (ids.some((id) => present.has(id))) return;
    updateReview(target, (current) => (
      current.attached.draftHash === reviewContentHash(current.draft)
        ? emptyReviewState()
        : { ...current, attached: emptyReviewState().attached }
    ));
  };
  const off = subscribeDraftAttachments(target, check);
  check();
  return () => {
    live = false;
    off();
  };
}

const watches = new Map<string, () => void>();

/** Start watching a chat's draft once; every marking surface calls this
 *  when it mounts, so a review is never shown without its watch. */
export function ensureWatch(host: ReviewHost, target: ReviewTarget): void {
  const key = targetKey(target);
  if (!watches.has(key)) watches.set(key, watchReview(host, target));
}

export function stopWatches(): void {
  for (const off of watches.values()) off();
  watches.clear();
}
