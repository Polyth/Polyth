// The callouts strip lives in the timeline, whose slot context carries no
// composer draft; the composer's own suggestion slot is the one host seam that
// hands a package the live draft (`ComposerDraftContext.read`/`replace`).
// A headless contribution there publishes it for the strip, so the draft reply
// lands in the composer without reaching into host internals and is never sent.
import type { ComposerDraftContext, WebPackageHost } from "@polyth/web-sdk";

let mounted: ComposerDraftContext | null = null;

/** Called by the mounted bridge; `null` when that composer unmounts. */
export function publishComposerDraft(draft: ComposerDraftContext | null): void {
  mounted = draft;
}

/** Put a drafted message into the composer: an empty draft is replaced, an
 *  existing one keeps the person's words and gets the draft after a blank line.
 *  False when the composer moved to another chat, so a late answer is dropped. */
export function placeComposerDraft(host: WebPackageHost, sessionId: string, text: string): boolean {
  const draft = mounted;
  if (!draft) {
    // Older host: no draft seam, only the insert bus (which joins a quote-shaped
    // text after a blank line itself).
    host.conversation.insert(text);
    return true;
  }
  const now = draft.read();
  if (now.sessionId !== sessionId) return false;
  const existing = now.text.trimEnd();
  // Caret at the start: a long numbered draft opens at item 1, not scrolled to
  // its last line (a phone's field shows only a few lines).
  draft.replace(existing ? `${existing}\n\n${text}` : text, { caret: "start" });
  return true;
}

/** Test seam: forget the mounted composer between cases. */
export function resetComposerDraftForTests(): void {
  mounted = null;
}
