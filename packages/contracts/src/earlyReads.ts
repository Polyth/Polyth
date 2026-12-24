// Reads a page sends before the code that needs them has loaded.
//
// A launch knows what its first screen will ask for (the chat it reopens, the
// settings, the projects) long before the app's code has run. Asked for then,
// the answers are in hand when that code asks. Asked for later they queue, on a
// phone, behind some thirty other launch reads for the page's six connections.
//
// `fetchWithReadRetry` hands them out, so no caller changes, and an early read
// only ever saves time: one that failed, was refused, came for another question
// or was never asked for is dropped, and the caller's own request goes out as
// if there had been none.

export interface EarlyRead {
  /** Exactly the address the caller will ask for. */
  path: string;
  /** Answers every caller for a moment (`sharedMs`), for a read several parts
   *  of a launch repeat. Otherwise the first caller takes the answer: the next
   *  one is a refresh and must not get it. */
  shared?: boolean;
}

export interface EarlyReadOptions {
  fetch?: typeof fetch;
  /** How many may be on their way at once; the rest follow in order. */
  lanes?: number;
  /** A read not answered by then counts as failed. */
  timeoutMs?: number;
  /** An answer nobody asked for is forgotten this long after it was sent for. */
  keepMs?: number;
  /** How long after its answer a shared read still answers. */
  sharedMs?: number;
}

interface Answer { body: ArrayBuffer; init: ResponseInit }

interface Entry {
  shared: boolean;
  /** `null` until it is sent; resolves to `null` when there is no usable answer. */
  answer: Promise<Answer | null> | null;
}

const LANES = 3;
const TIMEOUT_MS = 15_000;
const KEEP_MS = 20_000;
const SHARED_MS = 3_000;

const entries = new Map<string, Entry>();

const forgetAfter = (ms: number, path: string, entry: Entry): void => {
  const timer = setTimeout(() => { if (entries.get(path) === entry) entries.delete(path); }, ms);
  // Outside a browser a pending reminder must not keep the process running.
  (timer as { unref?: () => void }).unref?.();
};

/** The whole answer, body included: a caller must never be left with one that
 *  stopped half way. */
async function read(path: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<Answer | null> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  try {
    const response = await fetchImpl(path, { signal: deadline.signal });
    if (response.status !== 200) return null;
    const { status, statusText, headers } = response;
    return { body: await response.arrayBuffer(), init: { status, statusText, headers } };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Send these now, in this order, `lanes` at a time. */
export function startEarlyReads(reads: readonly EarlyRead[], options: EarlyReadOptions = {}): void {
  const { fetch: fetchImpl = globalThis.fetch, lanes = LANES, timeoutMs = TIMEOUT_MS, keepMs = KEEP_MS, sharedMs = SHARED_MS } = options;
  const queue = reads.filter(({ path }) => !entries.has(path)).map(({ path, shared = false }) => {
    const entry: Entry = { shared, answer: null };
    entries.set(path, entry);
    return { path, entry };
  });
  const next = (): void => {
    const following = queue.shift();
    if (!following) return;
    const { path, entry } = following;
    // Its caller could not wait for a turn here and asked for itself.
    if (entries.get(path) !== entry) return next();
    entry.answer = read(path, fetchImpl, timeoutMs);
    void entry.answer.then((answer) => {
      if (!answer || entry.shared) forgetAfter(answer ? sharedMs : 0, path, entry);
      next();
    });
    forgetAfter(keepMs, path, entry);
  };
  for (let lane = 0; lane < lanes; lane++) next();
}

/** The early read of this address, if there is one on its way or answered.
 *  Resolves to `undefined` when it turned out to have no usable answer. */
export function takeEarlyRead(path: string): Promise<Response | undefined> | undefined {
  const entry = entries.get(path);
  if (!entry) return undefined;
  // Not sent yet: the caller's own request is the faster one.
  if (!entry.answer || !entry.shared) entries.delete(path);
  return entry.answer?.then((answer) => answer ? new Response(answer.body.slice(0), answer.init) : undefined);
}

/** `/api/projects?iconRefs=1` → `/api/projects`. */
const resourceOf = (path: string): string => path.split("?", 1)[0]!.split("/").slice(0, 3).join("/");

/** Forget them all, or only those of the resource a change was just sent to:
 *  what was read before a change does not answer a question asked after it. */
export function dropEarlyReads(changedPath?: string): void {
  if (changedPath === undefined) return entries.clear();
  const changed = resourceOf(changedPath);
  for (const path of entries.keys()) if (resourceOf(path) === changed) entries.delete(path);
}
