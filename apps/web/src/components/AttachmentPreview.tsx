// Full-screen media viewer for composer/timeline attachments, tool images and
// Markdown images. The file is the content: no filename chrome, one large
// close control, and a slider (arrows, swipe, keyboard, thumbnail strip) when
// there is more than one item.
//
// Touch follows the finger: a sideways drag moves the item and a release
// past the commit point carries it off the edge while the next one rides in
// from the other (swipeSurface.ts); a downward drag pulls the item away while
// the dim behind it lifts, and a release dismisses the viewer from there
// (sheetDrag.ts) or springs it back. An image also pinches, double-taps and
// drags to zoom (mediaZoom.ts); while it is zoomed the paging and the pull
// stand aside. The stage takes no native panning (`touch-action: none`), so
// the browser never scrolls or bounces the page under these drags.
import { Component, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { AttachmentRef } from "@polyth/contracts";
import type { MediaViewerContext, MediaViewerMode, MediaViewerModeProps, WebMediaItem } from "@polyth/web-sdk";
import A11yDialog from "./a11y/Dialog.tsx";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CollapseIcon,
  CopiedIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  Icon,
  IconButton,
  ShareIcon,
  WarningIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "./ui/index.ts";
import { buttonClassName } from "./ui/buttonClassName.ts";
import { tr } from "../i18n/index.ts";
import { attachSwipeSurface } from "../swipeSurface.ts";
import { askMode, mediaViewerModes, subscribeMediaViewerModes } from "../mediaViewerModes.ts";
import { useTimelineProjectId, useTimelineSessionId } from "../timelineSession.ts";
import { attachSheetDrag } from "../sheetDrag.ts";
import { leaveExitGhost } from "../exitGhost.ts";
import { MEDIA_ZOOM_MAX, attachMediaZoom, type MediaZoom } from "../mediaZoom.ts";
import type { InlineDirection } from "../mobileGestures.ts";
import { safeDownloadName, safeViewerName } from "../mediaViewerName.ts";
import { canShareImageFile, shareImageFile } from "../mediaViewerShare.ts";
import { canCopyImage, copyImage } from "../imageClipboard.ts";

const TEXT_EXTENSIONS = /\.(?:c|cc|cpp|css|csv|go|h|hpp|html?|java|js|jsx|json|log|md|mjs|py|rb|rs|scss|sh|sql|svg|toml|ts|tsx|txt|vue|xml|yaml|yml)$/i;
const VIDEO_EXTENSIONS = /\.(?:m4v|mov|mp4|ogv|webm)$/i;
const AUDIO_EXTENSIONS = /\.(?:aac|flac|m4a|mp3|oga|ogg|wav|weba)$/i;
const MAX_TEXT_PREVIEW = 512 * 1024;

type PreviewKind = "image" | "video" | "audio" | "pdf" | "text" | "link" | "unsupported";

function previewKind(attachment: AttachmentRef): PreviewKind {
  if (attachment.kind === "url") return "link";
  if (attachment.kind === "browser-context") {
    return attachment.url ? "image" : "unsupported";
  }
  if (attachment.kind === "image" || attachment.mime.startsWith("image/")) return "image";
  if (attachment.mime.startsWith("video/") || VIDEO_EXTENSIONS.test(attachment.name)) return "video";
  if (attachment.mime.startsWith("audio/") || AUDIO_EXTENSIONS.test(attachment.name)) return "audio";
  if (attachment.mime === "application/pdf") return "pdf";
  if (attachment.mime.startsWith("text/") || TEXT_EXTENSIONS.test(attachment.name)) return "text";
  return "unsupported";
}

/** Short type badge ("PDF", "TS") for items without a visual thumbnail. */
function typeBadge(attachment: AttachmentRef, kind: PreviewKind): string {
  if (kind === "link") return "URL";
  const ext = /\.([a-z0-9]{1,4})$/i.exec(attachment.name)?.[1];
  return (ext ?? kind.slice(0, 4)).toUpperCase();
}

function TextPreview({ attachment }: { attachment: AttachmentRef }) {
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; text: string }>({
    status: "loading",
    text: "",
  });

  useEffect(() => {
    const controller = new AbortController();
    if (!attachment.url) {
      setState({ status: "error", text: "" });
      return () => controller.abort();
    }
    setState({ status: "loading", text: "" });
    void fetch(attachment.url, { signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.text();
      })
      .then((text) => setState({
        status: "ready",
        text: text.length > MAX_TEXT_PREVIEW ? `${text.slice(0, MAX_TEXT_PREVIEW)}\n…` : text,
      }))
      .catch((error: unknown) => {
        if ((error as { name?: string }).name !== "AbortError") setState({ status: "error", text: "" });
      });
    return () => controller.abort();
  }, [attachment.url]);

  if (state.status === "loading") return <div className="attachment-preview-state">{tr("common.loading")}</div>;
  if (state.status === "error") return <div className="attachment-preview-state">{tr("common.error")}</div>;
  return <pre className="attachment-preview-text"><code>{state.text}</code></pre>;
}

/** Files the browser cannot render inline: a calm card with one clear action. */
function FileCard({ attachment, kind, name }: { attachment: AttachmentRef; kind: PreviewKind; name: string }) {
  const isLink = kind === "link";
  return (
    <div className="attachment-preview-card">
      <span className="attachment-preview-card-badge" aria-hidden="true">{typeBadge(attachment, kind)}</span>
      <span className="attachment-preview-card-name">{isLink ? attachment.url : name}</span>
      {kind === "audio" && attachment.url && (
        <audio className="attachment-preview-audio" src={attachment.url} controls preload="metadata" />
      )}
      {!attachment.url && <span className="attachment-preview-card-meta ui-meta">{tr("common.unavailable")}</span>}
      {attachment.url && kind !== "audio" && (
        <a
          className={buttonClassName({ className: "attachment-preview-card-action" })}
          href={attachment.url}
          target="_blank"
          rel="noreferrer"
          {...(isLink ? {} : { download: safeDownloadName(name, name) })}
        >
          {isLink ? <ExternalLinkIcon aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
          <span>{isLink ? name : tr("attachmentpills.download")}</span>
        </a>
      )}
    </div>
  );
}

/** An image with a package overlay over exactly its rendered box: the frame
 *  is sized from the image's natural size and the slide's content box (not
 *  object-fit letterboxing, which would offset every overlay coordinate), and
 *  the frame, not the image, is what zooms. */
function FramedImage({ attachment, overlay, name, onError }: { attachment: AttachmentRef; overlay: ReactNode; name: string; onError?: () => void }) {
  const frameRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);

  useEffect(() => {
    // A cached image can finish before React attaches onLoad; read it back.
    const image = imageRef.current;
    setNatural(image?.complete && image.naturalWidth > 0 ? { w: image.naturalWidth, h: image.naturalHeight } : null);
  }, [attachment.url]);

  useEffect(() => {
    const slide = frameRef.current?.parentElement;
    if (!slide) return;
    const measure = () => {
      const style = window.getComputedStyle(slide);
      const px = (value: string) => parseFloat(value) || 0;
      const w = slide.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
      const h = slide.clientHeight - px(style.paddingTop) - px(style.paddingBottom);
      setBox(w > 0 && h > 0 ? { w, h } : null);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(slide);
    return () => observer.disconnect();
  }, []);

  const scale = natural && box ? Math.min(box.w / natural.w, box.h / natural.h, 1) : 0;
  return (
    <div
      ref={frameRef}
      className="attachment-preview-media attachment-preview-frame"
      style={scale > 0 ? { width: `${Math.max(1, Math.round(natural!.w * scale))}px`, height: `${Math.max(1, Math.round(natural!.h * scale))}px` } : undefined}
      data-measured={scale > 0 ? "" : undefined}
    >
      <img
        ref={imageRef}
        className="attachment-preview-frame-image"
        src={attachment.url}
        alt={name}
        draggable={false}
        onError={onError}
        onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
      />
      {scale > 0 && overlay !== null && <div className="attachment-preview-overlay">{overlay}</div>}
    </div>
  );
}

function AttachmentContent({ attachment, kind, overlay, name, onError }: { attachment: AttachmentRef; kind: PreviewKind; overlay?: ReactNode; name: string; onError?: () => void }) {
  if (!attachment.url || kind === "audio" || kind === "link" || kind === "unsupported") {
    return <FileCard attachment={attachment} kind={kind} name={name} />;
  }
  if (kind === "image" && overlay !== undefined) return <FramedImage attachment={attachment} overlay={overlay} name={name} onError={onError} />;
  if (kind === "image") return <img className="attachment-preview-media" src={attachment.url} alt={name} draggable={false} onError={onError} />;
  if (kind === "video") return <video className="attachment-preview-media" src={attachment.url} controls preload="metadata" />;
  if (kind === "pdf") {
    return <div className="attachment-preview-doc"><iframe className="attachment-preview-pdf" src={attachment.url} title={name} /></div>;
  }
  return <div className="attachment-preview-doc"><TextPreview attachment={attachment} /></div>;
}

interface AttachmentPreviewProps {
  attachments: AttachmentRef[];
  start: number;
  onClose: () => void;
  /** Controlled position (a package viewer that keeps it); pair with onIndexChange. */
  index?: number;
  onIndexChange?: (index: number) => void;
  /** Drawn over the shown image inside the zoomed frame (a package's marks). */
  renderOverlay?: (attachment: AttachmentRef, index: number) => ReactNode;
  /** A package panel beside the stage (below it on phones). */
  aside?: ReactNode;
  asideLabel?: string;
  /** Package controls in a row under the stage. */
  actions?: ReactNode;
  /** Text shown under the item (a gallery tile's title); null for none. */
  caption?: (attachment: AttachmentRef, index: number) => ReactNode;
  /** Suspend zoom, paging and pull-to-dismiss (the person draws on the overlay). */
  gesturesDisabled?: boolean;
  className?: string;
}

const NO_MODES: readonly MediaViewerMode[] = [];
/** How long the copy button shows what became of the last copy. */
const COPY_RESULT_MS = 2_000;
/** Arrow keys pan a zoomed picture by this many pixels, toward the picture's own edge. */
const PAN_STEP = 80;
const PAN_KEYS: Record<string, readonly [number, number] | undefined> = {
  ArrowLeft: [1, 0],
  ArrowRight: [-1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};

/** A package mode that throws leaves the mode; the viewer stays. */
class ViewerModeBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: unknown) {
    console.error("[polyth] media viewer mode failed", error);
    this.props.onError();
  }
  render() { return this.state.failed ? null : this.props.children; }
}

// Duck-typed (no `instanceof`): the target may come from another realm (an iframe, a test DOM).
const isTypingTarget = (target: EventTarget | null): boolean => {
  const element = target as Partial<HTMLElement> | null;
  return typeof element?.tagName === "string" && (element.isContentEditable === true || /^(?:INPUT|TEXTAREA|SELECT)$/.test(element.tagName));
};

export default function AttachmentPreview({
  attachments,
  start,
  onClose,
  index: controlledIndex,
  onIndexChange,
  renderOverlay,
  aside,
  asideLabel,
  actions,
  caption,
  gesturesDisabled = false,
  className,
}: AttachmentPreviewProps) {
  const clampIndex = (value: number) => Math.min(Math.max(value, 0), Math.max(attachments.length - 1, 0));
  const [index, setIndex] = useState(clampIndex(controlledIndex ?? start));
  const [direction, setDirection] = useState<"prev" | "next" | null>(null);
  /** The last page change came from a swipe: the next item rides in from the far edge. */
  const [swiped, setSwiped] = useState(false);
  const strip = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const slideRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<MediaZoom | null>(null);
  const [scale, setScale] = useState(1);
  const [announcement, setAnnouncement] = useState("");
  const [sharing, setSharing] = useState(false);
  const [copied, setCopied] = useState<"ok" | "failed" | null>(null);
  useEffect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => setCopied(null), COPY_RESULT_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => { setCopied(null); }, [index]);
  const count = attachments.length;

  // Package modes (`host.media.registerViewerMode`): offered for an image of
  // a host surface; a package viewer that draws its own overlay has none.
  const registeredModes = useSyncExternalStore(subscribeMediaViewerModes, mediaViewerModes, mediaViewerModes);
  const viewerProjectId = useTimelineProjectId();
  const viewerSessionId = useTimelineSessionId();
  const viewerContext = useMemo<MediaViewerContext>(
    () => ({ projectId: viewerProjectId, sessionId: viewerSessionId }),
    [viewerProjectId, viewerSessionId],
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const [modeId, setModeId] = useState<string | null>(null);
  const shown = attachments[index];
  const shownImage = shown && !renderOverlay && shown.url && previewKind(shown) === "image" ? shown : null;
  const shownItem = useMemo<WebMediaItem | null>(
    () => (shownImage ? { id: shownImage.id, name: shownImage.name, url: shownImage.url!, mime: shownImage.mime } : null),
    [shownImage?.id, shownImage?.name, shownImage?.url, shownImage?.mime],
  );
  const modes = useMemo(
    () => (shownItem ? registeredModes.filter((candidate) => askMode(() => candidate.isAvailable?.(shownItem, viewerContext) ?? true, false)) : NO_MODES),
    [registeredModes, shownItem, viewerContext],
  );
  const mode = modes.find((candidate) => candidate.id === modeId) ?? null;
  const modeOn = mode !== null;
  const toggleMode = (id: string) => setModeId((current) => (current === id ? null : id));
  // An item a package has unfinished work on opens with that mode on. It is
  // asked once per item, so turning the mode off there stays off.
  useEffect(() => {
    if (!shownItem) return;
    const starter = modes.find((candidate) => askMode(() => candidate.startsOn?.(shownItem, viewerContext) ?? false, false));
    if (starter) setModeId((current) => current ?? starter.id);
  }, [shownItem?.id, modes]);
  // Escape leaves the mode before it closes the viewer. The dialog listens on
  // its panel, above this element; a field inside the mode that wants Escape
  // for itself stops the event from a native listener of its own.
  useEffect(() => {
    const content = contentRef.current;
    if (!content || !modeOn) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.stopPropagation();
      setModeId(null);
    };
    content.addEventListener("keydown", onKeyDown);
    return () => content.removeEventListener("keydown", onKeyDown);
  }, [modeOn]);

  // Centre the current thumbnail by scrolling the strip alone. scrollIntoView
  // would also scroll every ancestor, and right after a swipe the incoming
  // slide still sits a full width off the edge, so the clipped dialog had
  // overflow to scroll into: the whole viewer slid sideways and stayed there
  // (a thumbnail the strip could not centre by itself, one near the end or
  // in a strip too short to scroll, pushed the rest onto the dialog).
  useEffect(() => {
    const row = strip.current;
    const thumb = row?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!row || !thumb) return;
    const rowBox = row.getBoundingClientRect();
    const thumbBox = thumb.getBoundingClientRect();
    const offset = thumbBox.left + thumbBox.width / 2 - (rowBox.left + row.clientLeft + row.clientWidth / 2);
    if (Math.abs(offset) >= 1) row.scrollBy?.({ left: offset });
  }, [index]);

  const go = (target: number, dir: "prev" | "next", bySwipe = false) => {
    const next = ((target % count) + count) % count;
    setDirection(dir);
    setSwiped(bySwipe);
    setIndex(next);
    onIndexChange?.(next);
  };
  const goRef = useRef(go);
  goRef.current = go;
  const indexRef = useRef(index);
  indexRef.current = index;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const gesturesOff = gesturesDisabled || modeOn;
  const gesturesOffRef = useRef(gesturesOff);
  gesturesOffRef.current = gesturesOff;
  const hasNavigation = count > 1;

  // A controlled position that moves from outside (the package's own list)
  // follows here without an inbound swipe.
  useEffect(() => {
    if (controlledIndex === undefined) return;
    const next = clampIndex(controlledIndex);
    if (next === indexRef.current) return;
    setDirection(next < indexRef.current ? "prev" : "next");
    setSwiped(false);
    setIndex(next);
  }, [controlledIndex]);

  useEffect(() => {
    const zoom = attachMediaZoom({
      surface: () => stageRef.current,
      media: () => (gesturesOffRef.current
        ? null
        : slideRef.current?.querySelector<HTMLElement>("img.attachment-preview-media, .attachment-preview-frame[data-measured]") ?? null),
      onScale: setScale,
    });
    zoomRef.current = zoom;
    return () => {
      zoom.detach();
      zoomRef.current = null;
    };
  }, []);

  // Every item opens at rest.
  useEffect(() => {
    zoomRef.current?.reset();
    setScale(1);
  }, [index]);

  // One polite live region: "picture n of m" on a page change (a single item
  // has nothing to announce), and a failed load or share.
  useEffect(() => {
    setAnnouncement(count > 1 ? tr("attachmentpills.pictureOfValue", { n: index + 1, m: count }) : "");
  }, [index, count]);

  // Pull down to dismiss, following the finger; the dim behind lifts with it.
  useEffect(() => attachSheetDrag({
    sheet: () => slideRef.current,
    origin: () => "bottom",
    enabled: () => Boolean(slideRef.current && !gesturesOffRef.current && !slideRef.current.hasAttribute("data-swiping") && !zoomRef.current?.engaged()),
    onProgress: (progress) => {
      const dialog = stageRef.current?.closest<HTMLElement>(".attachment-preview-dialog");
      if (!dialog) return;
      dialog.style.setProperty("--preview-drag", progress.toFixed(4));
      dialog.toggleAttribute("data-media-dragging", progress > 0);
    },
    onDismiss: () => closeRef.current(),
  }), []);

  // Sideways drags page through the items, the current one following the
  // finger. A release past the commit point leaves it on its way off the edge
  // (an exit ghost) while the next one arrives from the other edge in the same
  // time; anything else springs it back.
  useEffect(() => {
    if (!hasNavigation) return;
    const pager = (swipe: InlineDirection) => attachSwipeSurface({
      surface: () => stageRef.current,
      direction: swipe,
      zone: () => "surface",
      enabled: () => Boolean(slideRef.current && !gesturesOffRef.current && !slideRef.current.hasAttribute("data-dragging") && !zoomRef.current?.engaged()),
      motion: "--motion-stack",
      begin: ({ rtl }) => {
        const slide = slideRef.current;
        const stage = stageRef.current;
        if (!slide || !stage) return null;
        // Physical direction the item travels with the finger.
        const sign = (swipe === "toward-end" ? 1 : -1) * (rtl ? -1 : 1);
        slide.setAttribute("data-swiping", "true");
        slide.style.willChange = "transform";
        const clear = () => {
          slide.removeAttribute("data-swiping");
          slide.style.removeProperty("transform");
          slide.style.removeProperty("will-change");
        };
        return {
          paint(travel) {
            slide.style.transform = `translate3d(${sign * travel}px, 0, 0)`;
          },
          cancel: clear,
          commit({ travel, settleMs }) {
            stage.style.setProperty("--page-settle", `${settleMs}ms`);
            leaveExitGhost(slide, {
              kind: "page",
              vars: { "--page-from": `${sign * travel}px`, "--page-to": `${sign * 100}%`, "--page-settle": `${settleMs}ms` },
            });
            clear();
            // Toward the inline start brings the next item, toward the end the previous one.
            if (swipe === "toward-start") goRef.current(indexRef.current + 1, "next", true);
            else goRef.current(indexRef.current - 1, "prev", true);
          },
        };
      },
    });
    const detachNext = pager("toward-start");
    const detachPrevious = pager("toward-end");
    return () => {
      detachNext();
      detachPrevious();
    };
  }, [hasNavigation]);

  const attachment = attachments[index];
  if (!attachment) return null;
  const kind = previewKind(attachment);
  const nameOf = (item: AttachmentRef, at: number) => safeViewerName(item.name, tr("attachmentpills.imageFallbackValue", { n: at + 1 }));
  const name = nameOf(attachment, index);
  const fileName = safeDownloadName(attachment.name, tr("attachmentpills.imageFallbackValue", { n: index + 1 }));
  const canSave = kind === "image" && Boolean(attachment.url);
  const canShare = canSave && canShareImageFile(attachment.mime, fileName);
  const share = () => {
    if (!attachment.url || sharing) return;
    setSharing(true);
    void shareImageFile(attachment.url, fileName, attachment.mime)
      .catch(() => setAnnouncement(tr("attachmentpills.shareFailedValue", { name })))
      .finally(() => setSharing(false));
  };
  const copyLabel = tr(copied === "ok" ? "attachmentpills.imageCopied" : copied === "failed" ? "attachmentpills.copyImageFailed" : "attachmentpills.copyImage");
  const copy = () => {
    const at = index;
    void copyImage(attachment.url!).then((ok) => {
      // The person may have paged on while a large picture was read.
      if (indexRef.current !== at) return;
      setCopied(ok ? "ok" : "failed");
      setAnnouncement(tr(ok ? "attachmentpills.imageCopied" : "attachmentpills.copyImageFailed"));
    });
  };
  const modeProps: MediaViewerModeProps | null = mode && shownItem
    ? { item: shownItem, context: viewerContext, exit: () => setModeId(null), closeViewer: onClose }
    : null;
  const leaveMode = () => setModeId(null);
  // An image that offers modes is always framed, so turning one on neither
  // remounts the picture nor loses its zoom.
  const overlay = mode && modeProps
    ? <ViewerModeBoundary key={`${mode.id}:${attachment.id}`} onError={leaveMode}><mode.Overlay {...modeProps} /></ViewerModeBoundary>
    : renderOverlay && kind === "image" ? renderOverlay(attachment, index)
      : modes.length > 0 ? null : undefined;
  const ModeActions = mode?.Actions;
  const modeActions = mode && modeProps && ModeActions
    ? <ViewerModeBoundary key={`${mode.id}:${attachment.id}`} onError={leaveMode}><ModeActions {...modeProps} /></ViewerModeBoundary>
    : null;
  const captionContent = caption?.(attachment, index);
  const previous = () => go(index - 1, "prev");
  const next = () => go(index + 1, "next");

  return (
    <A11yDialog
      title={name}
      size="full"
      className={`attachment-preview-dialog attachment-preview-dialog--${kind}${className ? ` ${className}` : ""}`}
      backdropClassName="attachment-preview-backdrop"
      onClose={onClose}
      initialFocus=".attachment-preview-stage"
    >
      <div
        ref={contentRef}
        className="attachment-preview-content"
        data-aside={aside ? "" : undefined}
        data-gestures-off={gesturesOff ? "" : undefined}
        data-mode={mode?.id}
        onKeyDown={(event) => {
          if (isTypingTarget(event.target)) return;
          if (!event.metaKey && !event.ctrlKey && !event.altKey && event.key.length === 1) {
            const byKey = modes.find((candidate) => candidate.shortcut === event.key.toLowerCase());
            if (byKey) { event.preventDefault(); toggleMode(byKey.id); return; }
          }
          const zoom = zoomRef.current;
          if (kind === "image" && !modeOn && !event.metaKey && !event.ctrlKey && !event.altKey && zoom) {
            if (event.key === "+" || event.key === "=") { event.preventDefault(); zoom.zoomIn(); return; }
            if (event.key === "-" || event.key === "_") { event.preventDefault(); zoom.zoomOut(); return; }
            if (event.key === "0") { event.preventDefault(); zoom.resetView(); return; }
            // A zoomed picture is panned with the arrows; paging waits until it is back at rest.
            const pan = PAN_KEYS[event.key];
            if (pan && zoom.engaged()) {
              event.preventDefault();
              zoom.panBy(pan[0] * PAN_STEP, pan[1] * PAN_STEP);
              return;
            }
          }
          if (!hasNavigation) return;
          if (event.key === "ArrowLeft") { event.preventDefault(); previous(); }
          if (event.key === "ArrowRight") { event.preventDefault(); next(); }
        }}
      >
        <div
          ref={stageRef}
          className="attachment-preview-stage"
          tabIndex={-1}
          onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
        >
          <div
            key={index}
            ref={slideRef}
            className="attachment-preview-slide"
            data-direction={direction ?? undefined}
            data-swiped={swiped ? "" : undefined}
            onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
          >
            <AttachmentContent
              attachment={attachment}
              kind={kind}
              overlay={overlay}
              name={name}
              onError={() => setAnnouncement(tr("attachmentpills.loadFailedValue", { name }))}
            />
          </div>
        </div>

        {captionContent != null && captionContent !== "" && (
          <p key={`caption-${index}`} className="attachment-preview-caption">{captionContent}</p>
        )}
        {aside && <aside className="attachment-preview-aside" aria-label={asideLabel}>{aside}</aside>}
        {(actions || modeActions) && <div className="attachment-preview-actions">{modeActions}{actions}</div>}

        <p className="sr-only" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>

        <div className="attachment-preview-bar">
          {hasNavigation && <span className="attachment-preview-count">{index + 1} / {count}</span>}
          {modes.length > 0 && (
            <div className="attachment-preview-modes">
              {modes.map((candidate) => {
                const ModeIcon = candidate.icon;
                const label = askMode(() => candidate.label(), candidate.id);
                return (
                  <button
                    key={candidate.id}
                    type="button"
                    className="attachment-preview-mode"
                    aria-pressed={candidate.id === mode?.id}
                    aria-label={label}
                    aria-keyshortcuts={candidate.shortcut}
                    title={candidate.shortcut ? `${label} (${candidate.shortcut.toUpperCase()})` : label}
                    onClick={() => toggleMode(candidate.id)}
                  >
                    <ModeIcon size={16} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                );
              })}
            </div>
          )}
          {kind === "image" && attachment.url && (
            <div className="attachment-preview-zoom">
              <IconButton
                icon={ZoomOutIcon}
                label={tr("attachmentpills.zoomOut")}
                size="sm"
                disabled={modeOn || scale <= 1.001}
                onClick={() => zoomRef.current?.zoomOut()}
              />
              <span className="attachment-preview-zoom-level" aria-hidden="true">{Math.round(scale * 100)}%</span>
              <IconButton
                icon={ZoomInIcon}
                label={tr("attachmentpills.zoomIn")}
                size="sm"
                disabled={modeOn || scale >= MEDIA_ZOOM_MAX - 0.001}
                onClick={() => zoomRef.current?.zoomIn()}
              />
              <IconButton
                icon={CollapseIcon}
                label={tr("attachmentpills.zoomReset")}
                size="sm"
                disabled={modeOn || scale <= 1.001}
                onClick={() => zoomRef.current?.resetView()}
              />
            </div>
          )}
          {canSave && (
            <div className="attachment-preview-zoom attachment-preview-tools">
              {canCopyImage() && (
                <IconButton
                  icon={copied === "ok" ? CopiedIcon : copied === "failed" ? WarningIcon : CopyIcon}
                  label={copyLabel}
                  size="sm"
                  data-action="copy"
                  onClick={copy}
                />
              )}
              <a
                className="ui-icon-btn ui-icon-btn--ghost ui-icon-btn--sm"
                href={attachment.url}
                download={fileName}
                aria-label={tr("attachmentpills.saveImage")}
                title={tr("attachmentpills.saveImage")}
              >
                <Icon icon={DownloadIcon} size="sm" />
              </a>
              {canShare && (
                <IconButton
                  icon={ShareIcon}
                  label={tr("attachmentpills.shareImage")}
                  size="sm"
                  busy={sharing}
                  onClick={share}
                />
              )}
            </div>
          )}
          <IconButton icon={CloseIcon} label={tr("common.close")} size="lg" className="attachment-preview-close" onClick={onClose} />
        </div>

        {hasNavigation && (
          <>
            <IconButton
              icon={ChevronLeftIcon}
              label={tr("attachmentpills.previousAttachment")}
              size="lg"
              className="attachment-preview-nav attachment-preview-nav--prev"
              onClick={previous}
            />
            <IconButton
              icon={ChevronRightIcon}
              label={tr("attachmentpills.nextAttachment")}
              size="lg"
              className="attachment-preview-nav attachment-preview-nav--next"
              onClick={next}
            />
            <div ref={strip} className="attachment-preview-strip">
              {attachments.map((item, i) => {
                const itemKind = previewKind(item);
                return (
                  <button
                    key={item.id || i}
                    type="button"
                    className="attachment-preview-thumb ui-meta"
                    aria-current={i === index ? "true" : undefined}
                    aria-label={tr("attachmentpills.previewAttachmentValue", { name: nameOf(item, i) })}
                    onClick={() => { if (i !== index) go(i, i < index ? "prev" : "next"); }}
                  >
                    {itemKind === "image" && item.url
                      ? <img src={item.url} alt="" loading="lazy" />
                      : <span aria-hidden="true">{typeBadge(item, itemKind)}</span>}
                  </button>
                );
              })}
            </div>
          </>
        )}
      </div>
    </A11yDialog>
  );
}
