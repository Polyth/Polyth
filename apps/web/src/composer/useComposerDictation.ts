// The microphone of a composer other than the chat's own. Dictation speaks to
// the page through one event; a composer that carries the mic (slot
// `composer.voice`) takes only what its own mic heard, before the chat's
// composer beside it can.
import { useEffect, useRef, type RefObject } from "react";
import { COMPOSER_DICTATION, type ComposerDictationUpdate } from "../composerInsert.ts";
import { applyTranscriptSpan, beginTranscriptSpan, type TranscriptSpan } from "./transcriptSpan.ts";

export function useComposerDictation(root: RefObject<Element | null>, field: { read(): string; write(text: string): void }): void {
  const latest = useRef(field);
  latest.current = field;
  const span = useRef<TranscriptSpan | null>(null);
  useEffect(() => {
    const hear = (event: Event): void => {
      const update = (event as CustomEvent).detail as Partial<ComposerDictationUpdate> | undefined;
      if (!update?.origin || !root.current?.contains(update.origin)) return;
      if (typeof update.runId !== "string" || typeof update.text !== "string") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const { read, write } = latest.current;
      const run = span.current?.runId === update.runId ? span.current : beginTranscriptSpan(update.runId, read());
      span.current = update.final ? null : run;
      // An empty update says nothing; only a discard takes the words back.
      if (!update.text && !update.discard) return;
      write(applyTranscriptSpan(run, read(), update.discard ? "" : update.text));
    };
    // Capture: ahead of every other composer on the page.
    window.addEventListener(COMPOSER_DICTATION, hear, true);
    return () => window.removeEventListener(COMPOSER_DICTATION, hear, true);
  }, [root]);
}
