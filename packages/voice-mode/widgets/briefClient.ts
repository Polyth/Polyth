// The browser side of the spoken "status" command: ask the server for the
// pinned conversation's brief and hand back the sentences it wrote. The
// browser never composes status sentences itself; every failure is one
// outcome the controller answers with a short line. Nothing here throws.

export interface BriefRequest {
  sessionId: string;
  /** BCP-47 language the brief is spoken in. */
  lang: string;
}

export type BriefOutcome =
  | { kind: "brief"; sentences: string[] }
  /** A missing or foreign conversation (404). */
  | { kind: "missing" }
  /** The server's rate limit (429). */
  | { kind: "limited" }
  | { kind: "failed" };

const CLIENT_TIMEOUT_MS = 10_000;
/** A spoken status is short; more than this is not read aloud. */
const MAX_SENTENCES = 8;

export async function requestBrief(request: BriefRequest, signal: AbortSignal): Promise<BriefOutcome> {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, CLIENT_TIMEOUT_MS);
  try {
    const response = await fetch("/api/voice-mode/brief", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
      signal: abort.signal,
    });
    if (response.status === 404) return { kind: "missing" };
    if (response.status === 429) return { kind: "limited" };
    if (!response.ok) return { kind: "failed" };
    const body = await response.json().catch(() => ({})) as { brief?: unknown; sentences?: unknown };
    return briefOutcome(body);
  } catch {
    return { kind: "failed" };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

/** The server's sentences as given; its one-piece brief when it sent no list. */
export function briefOutcome(body: { brief?: unknown; sentences?: unknown }): BriefOutcome {
  const sentences = Array.isArray(body.sentences)
    ? body.sentences.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)
    : [];
  if (sentences.length) return { kind: "brief", sentences: sentences.slice(0, MAX_SENTENCES) };
  const brief = typeof body.brief === "string" ? body.brief.trim() : "";
  return brief ? { kind: "brief", sentences: [brief] } : { kind: "failed" };
}
