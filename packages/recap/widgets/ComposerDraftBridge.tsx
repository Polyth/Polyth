import { useEffect } from "react";
import type { ComposerDraftContext } from "@polyth/web-sdk";
import { publishComposerDraft } from "./composerDraft.ts";

/** Headless: keeps this package's view of the live composer draft current for
 *  package UI outside the composer (the callouts strip's "Draft a reply"). */
export default function ComposerDraftBridge({ draft }: { draft: ComposerDraftContext }) {
  // The host rebuilds the context every composer render; republish each time so
  // `read()` is never a stale snapshot.
  useEffect(() => {
    publishComposerDraft(draft);
    return () => publishComposerDraft(null);
  });
  return null;
}
