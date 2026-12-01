// Visual review web entry: a "Comment" mode in the host image viewer and on
// ```page blocks, and a "Comment" action on the page a browser surface shows
// (a frozen snapshot, reviewed in the same viewer). Marks and comments become
// ordinary attachments of the
// message draft (one marked copy per image and a review.md), so a review
// leaves with the person's own Send. Everything reaches the shell through
// generic seams; without them the package adds nothing.
import "./styles.css";
import { defineWebPackage } from "@polyth/web-sdk";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { CommentGlyph } from "./glyphs.tsx";
import { createImageMode } from "./ImageMode.tsx";
import { createPageAction } from "./PageAction.tsx";
import { createPageLayer } from "./PageLayer.tsx";
import { canSync, stopWatches } from "./sync.ts";
import { forgetWebPages } from "./webPages.ts";

export const COMMENT_MODE_ID = "visual-review.comment";

export default defineWebPackage((host) => () => {
  // A review travels as draft attachments; a host that cannot hold them has
  // nowhere to put one.
  if (!canSync(host)) return () => {};
  const label = () => tr("visualreview.mode.comment");
  const off = [
    host.media?.registerViewerMode?.({ id: COMMENT_MODE_ID, label, icon: CommentGlyph, order: 10, shortcut: "c", ...createImageMode(host) }),
    host.markdown?.registerFenceAction?.({ id: COMMENT_MODE_ID, languages: ["page"], label, icon: CommentGlyph, order: 5, Layer: createPageLayer(host) }),
    // A browser surface shows this beside its own page actions; without one
    // the registration is simply never drawn.
    host.slots.register({ slot: "browser.page.actions", id: COMMENT_MODE_ID, order: 10, render: createPageAction(host) }),
  ];
  return () => {
    for (const dispose of off.toReversed()) dispose?.();
    stopWatches();
    forgetWebPages();
  };
});
