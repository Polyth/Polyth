// Transcript-selection commands shared by the desktop floating toolbar and the
// touch selection dock, so both surfaces quote and bootstrap identically.
import { quoteForReply, selectionTitle } from "./selectionActions.ts";
import { requestComposerQuote } from "./composerInsert.ts";
import { startNewSession } from "./store.ts";

/** What a selection surface does with the selected text. The chat timeline
 *  has the host's own (quote into Chat's composer, a new session); another
 *  conversation that shows the surface, such as a package's page with its own
 *  composer, passes its own and gets the same toolbar and dock. */
export interface SelectionCommands {
  /** "Quote in reply": the raw selection, for the surface's own composer. */
  quote(text: string): void;
  /** The second action, something new started from the selection, named by
   *  the surface. Null leaves it out. */
  startNew: { label: string; title: string; run(text: string): void } | null;
}

/** Markdown-quote the selection into the composer draft and leave the field
 *  focused with the caret on the line under the quote. */
export function quoteSelectionInComposer(text: string): void {
  requestComposerQuote(quoteForReply(text));
}

/** Same bootstrap pattern as GithubView "+ session": the context lands as the
 *  new session's draft (saved before it opens) — nothing is sent. */
export function startSessionFromSelection(projectId: string, text: string): void {
  startNewSession(projectId, {
    title: selectionTitle(text),
    draft: quoteForReply(text),
  });
}
