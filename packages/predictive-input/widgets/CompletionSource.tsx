import { useEffect, useRef, useState } from "react";
import type { ComposerDraftContext } from "@polyth/web-sdk";
import { api } from "@polyth/session/web-api";
import { buildCompletionIndex, type CompletionIndex } from "../src/completionIndex.ts";

/** A completion waits for this pause in typing, so it never flickers under
 *  fast keys. */
const PAUSE_MS = 150;
/** The most prompts the history route returns (PROMPT_HISTORY_MAX_LIMIT). */
const HISTORY_LIMIT = 200;

const fold = (text: string) => text.trim().toLowerCase();

/** Headless: learns from the person's own prompts and offers the rest of the
 *  phrase being typed through the host's inline completion. Draws nothing. */
export default function CompletionSource({ draft }: { draft: ComposerDraftContext }) {
  const [index, setIndex] = useState<CompletionIndex | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // ponytail: dismissals live for this mount only; persist them per person
  // if people ask why a dismissed phrase came back after a reload.
  const dismissed = useRef(new Set<string>());

  // The person's own prompts in this Space, as the server scopes them (never
  // another member's, never a chat this person cannot open). Read on mount,
  // when the project changes and after each send (the draft emptied), which
  // is when the history gained a prompt; the first key of a new draft is not
  // news.
  const sent = draft.text === "";
  const enabled = !!draft.offerCompletion;
  const loadedFor = useRef<string | null | undefined>(undefined);
  const request = useRef(0);
  useEffect(() => {
    if (!enabled || (!sent && loadedFor.current === draft.projectId)) return;
    loadedFor.current = draft.projectId;
    const mine = ++request.current;
    api.promptHistory({ scope: "space", limit: HISTORY_LIMIT })
      .then((history) => {
        if (mine === request.current) setIndex(buildCompletionIndex(history.entries.map((entry) => ({ text: entry.text, at: entry.time }))));
      })
      .catch(() => { /* no history, no completions */ });
  }, [draft.projectId, sent, enabled]);
  // A response that lands after unmount must not build a table nobody reads.
  useEffect(() => () => { request.current += 1; }, []);

  const { text, revision } = draft;
  useEffect(() => {
    if (!index || !draftRef.current.offerCompletion) return;
    const timer = setTimeout(() => {
      const now = draftRef.current.read();
      const offer = draftRef.current.offerCompletion;
      if (!offer || now.revision !== revision) return;
      const suffix = index.complete(now.text, (suggestion) => dismissed.current.has(fold(suggestion)));
      offer(suffix ? { revision, suffix, onDismiss: () => { dismissed.current.add(fold(suffix)); } } : null);
    }, PAUSE_MS);
    return () => clearTimeout(timer);
  }, [index, text, revision]);
  // Unmount is the package being switched off or the composer leaving.
  useEffect(() => () => { draftRef.current.offerCompletion?.(null); }, []);

  return null;
}
