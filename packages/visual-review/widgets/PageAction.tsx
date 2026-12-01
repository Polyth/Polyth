// "Comment" in a browser surface's toolbar (slot `browser.page.actions`): it
// freezes what the tab shows and opens the picture in the host viewer with
// the comment mode on. Earlier marked snapshots of the same tab come along as
// the viewer's other items, so a review that spans several screens of a page
// stays editable in one place.
import { useMemo, useState, type ComponentProps } from "react";
import type { WebMediaItem, WebPackageHost, WebPageActionsContext, WebPageHandle } from "@polyth/web-sdk";
import { Button, IconButton } from "../../../apps/web/src/components/ui/index.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { marksOf } from "../src/shared.ts";
import { getReview, type ReviewTarget } from "./draftStore.ts";
import { CommentGlyph } from "./glyphs.tsx";
import { useReview } from "./modeState.ts";
import { ensureWatch } from "./sync.ts";
import { rememberWebPage } from "./webPages.ts";

type HostIcon = ComponentProps<typeof IconButton>["icon"];

/** Snapshots the viewer should open with the comment mode already on. */
const startOn = new Set<string>();
export const startsCommenting = (url: string): boolean => startOn.has(url);

const isPage = (value: unknown): value is WebPageHandle =>
  Boolean(value) && typeof value === "object" && typeof (value as WebPageHandle).id === "string" && typeof (value as WebPageHandle).snapshot === "function";

const reasonOf = (error: unknown): string => (error instanceof Error && error.message ? error.message : String(error));

/** The marked snapshots of one tab that the review already holds. */
export function earlierSnapshots(target: ReviewTarget, tabId: string): WebMediaItem[] {
  const { draft } = getReview(target);
  return draft.sources
    .filter((source) => source.kind === "image" && source.web?.tabId === tabId && source.url && marksOf(draft, source.id).length > 0)
    .map((source) => ({ id: source.id, name: source.name, url: source.url!, mime: "image/jpeg" }));
}

export function createPageAction(host: WebPackageHost) {
  function PageAction({ projectId, sessionId, page, compact }: WebPageActionsContext) {
    const target = useMemo<ReviewTarget>(() => ({ projectId, sessionId }), [projectId, sessionId]);
    const review = useReview(target);
    const [busy, setBusy] = useState(false);
    const [open, setOpen] = useState<{ items: WebMediaItem[]; start: number } | null>(null);
    const Viewer = host.ui.components?.MediaViewer;
    if (!Viewer) return null;

    const begin = async () => {
      if (busy) return;
      setBusy(true);
      try {
        const snapshot = await page.snapshot();
        const item = rememberWebPage(snapshot);
        if (!item) {
          host.errors.show?.(tr("visualreview.error.protected"));
          return;
        }
        ensureWatch(host, target);
        const earlier = earlierSnapshots(target, page.id).filter((known) => known.id !== item.id);
        startOn.clear();
        startOn.add(item.url);
        setOpen({ items: [...earlier, item], start: earlier.length });
      } catch (error) {
        host.errors.show?.(tr("visualreview.error.snapshot", { reason: reasonOf(error) }));
      } finally {
        setBusy(false);
      }
    };
    const close = () => {
      startOn.clear();
      setOpen(null);
    };

    // Marks this chat's review already holds on this tab: the button says so.
    const noted = review.draft.sources
      .filter((source) => source.web?.tabId === page.id)
      .reduce((sum, source) => sum + marksOf(review.draft, source.id).length, 0);
    const label = tr("visualreview.mode.comment");
    const title = tr("visualreview.page.comment");
    return (
      <>
        {compact ? (
          <span className="vr-page-action">
            <IconButton icon={CommentGlyph as unknown as HostIcon} size="sm" variant="ghost" label={noted > 0 ? `${title} · ${noted}` : title} title={title} busy={busy} onClick={() => { void begin(); }} />
            {noted > 0 && <i className="vr-page-action-count" aria-hidden="true">{noted}</i>}
          </span>
        ) : (
          <Button size="sm" variant="ghost" iconStart={CommentGlyph as unknown as ComponentProps<typeof Button>["iconStart"]} title={title} busy={busy} onClick={() => { void begin(); }}>
            {noted > 0 ? `${label} · ${noted}` : label}
          </Button>
        )}
        {open && <Viewer items={open.items} start={open.start} onClose={close} />}
      </>
    );
  }

  return (props: Record<string, unknown>) => {
    const { projectId, sessionId, page, compact } = props;
    if (typeof projectId !== "string" || projectId === "" || !isPage(page)) return null;
    return <PageAction projectId={projectId} sessionId={typeof sessionId === "string" && sessionId ? sessionId : null} page={page} compact={compact === true} />;
  };
}
