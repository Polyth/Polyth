// Host rendering of an agent's ```page fence: a self-contained HTML page in a
// sandboxed iframe (scripts only; no same-origin, navigation, popups, forms or
// modals) under a strict policy built by src/page.ts. The page can resize
// itself and offer a reply with polyth.send(text); the host shows that reply
// as a pending row and only the user's click sends it.
import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import type {
  MarkdownFenceAction,
  MarkdownFenceActionInput,
  MarkdownFenceContext,
  MarkdownFenceElement,
  MarkdownFenceInspector,
  MarkdownFenceRendererProps,
  WebPackageHost,
} from "@polyth/web-sdk";
import { Button, CheckIcon, CodeIcon, Dialog, DownloadIcon, ExpandIcon, GaugeIcon, Icon, IconButton, Notice, PauseIcon, ShieldIcon } from "../../../apps/web/src/components/ui/index.ts";
import {
  PAGE_CHANNEL,
  PAGE_MAX_ELEMENTS,
  PAGE_MAX_FILE_BYTES,
  PAGE_MAX_INLINE_BYTES,
  PAGE_MIN_HEIGHT,
  type PageElement,
  type PageMessage,
  buildPageDocument,
  pageByteLength,
  pageFileName,
  parsePageFence,
  parsePageMessage,
} from "../src/page.ts";
import { MAX_RESETS, PageIframe, docsOf, readPageTheme, usePageThemePush } from "./pageFrame.tsx";
import { isTouchDevice, pageStart, usePageGuard } from "./pageGuard.ts";
import { chatBlockStrings, fill, type ChatBlockStrings } from "./strings.ts";
import { readProjectFile } from "./useBlockRecords.ts";

export { readPageTheme } from "./pageFrame.tsx";

const SEND_GAP_MS = 300;
const sentPages = new Map<string, string>();

interface PageBlockProps extends MarkdownFenceRendererProps {
  host: PageHostAlias;
}

const NO_ACTIONS: readonly MarkdownFenceAction[] = [];
/** How long a layer waits for the page to answer before it reads "nothing". */
const INSPECT_TIMEOUT_MS = 500;

const toFenceElement = (el: PageElement): MarkdownFenceElement => ({
  path: el.path,
  tag: el.tag,
  ...(el.role ? { role: el.role } : {}),
  ...(el.text ? { text: el.text } : {}),
  rect: { x: el.rect[0], y: el.rect[1], width: el.rect[2], height: el.rect[3] },
});

/** A layer's view into one frame. The frame has an opaque origin, so every
 *  question goes through the page's own bridge and comes back validated by
 *  `parsePageMessage`; a page that does not answer reads as "nothing there". */
function createPageInspector(frameOf: () => HTMLIFrameElement | null) {
  let sequence = 0;
  const waiting = new Map<number, (message: PageMessage) => void>();
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of [...listeners]) listener(); };
  const ask = <T,>(build: (id: number) => Record<string, unknown>, read: (message: PageMessage) => T | undefined, fallback: T): Promise<T> =>
    new Promise((resolve) => {
      const target = frameOf()?.contentWindow;
      if (!target) { resolve(fallback); return; }
      const id = ++sequence;
      const timer = setTimeout(() => { waiting.delete(id); resolve(fallback); }, INSPECT_TIMEOUT_MS);
      waiting.set(id, (message) => {
        clearTimeout(timer);
        waiting.delete(id);
        resolve(read(message) ?? fallback);
      });
      // The frame's origin is opaque, so "*" is the only origin that reaches it.
      target.postMessage({ channel: PAGE_CHANNEL, ...build(id) }, "*");
    });
  const inspector: MarkdownFenceInspector = {
    elementAt: (x, y) => (Number.isFinite(x) && Number.isFinite(y)
      ? ask<MarkdownFenceElement | null>((id) => ({ kind: "inspect", id, x, y }), (message) => (message.kind === "inspected" && message.el ? toFenceElement(message.el) : undefined), null)
      : Promise.resolve(null)),
    locate: (paths) => {
      const none: (MarkdownFenceElement | null)[] = paths.map(() => null);
      const asked = paths.slice(0, PAGE_MAX_ELEMENTS).map(String);
      if (asked.length === 0) return Promise.resolve(none);
      return ask<readonly (MarkdownFenceElement | null)[]>(
        (id) => ({ kind: "locate", id, paths: asked }),
        (message) => (message.kind === "located" ? paths.map((_, index) => { const el = message.els[index]; return el ? toFenceElement(el) : null; }) : undefined),
        none,
      );
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    inspector,
    notify,
    receive(message: PageMessage) {
      if (message.kind === "inspected" || message.kind === "located") waiting.get(message.id)?.(message);
      else if (message.kind === "layout" || message.kind === "height" || message.kind === "ready") notify();
    },
  };
}

/** Another package's layer that throws is dropped; the page stays. */
class PageLayerBoundary extends Component<{ id: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(cause: unknown) { console.error("[polyth] page layer failed", this.props.id, cause); }
  render() { return this.state.failed ? null : this.props.children; }
}

/** The frame with the layers other packages put over it (`MarkdownFenceAction.Layer`).
 *  A layer stays mounted while its mode is off, so what it drew stays visible. */
function PageStage({ children, layers, activeId, input, onExit }: {
  children: ReactNode;
  layers: readonly MarkdownFenceAction[];
  activeId: string | null;
  input: MarkdownFenceActionInput;
  onExit(): void;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const control = useMemo(() => createPageInspector(() => stageRef.current?.querySelector("iframe") ?? null), []);
  useEffect(() => {
    const frame = stageRef.current?.querySelector("iframe") ?? null;
    const onMessage = (event: MessageEvent) => {
      if (!frame || frame.contentWindow === null || event.source !== frame.contentWindow) return;
      const message = parsePageMessage(event.data);
      if (message) control.receive(message);
    };
    window.addEventListener("message", onMessage);
    const observer = frame && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => control.notify()) : null;
    if (frame) observer?.observe(frame);
    return () => {
      window.removeEventListener("message", onMessage);
      observer?.disconnect();
    };
  }, [control]);
  return (
    <div ref={stageRef} className="chat-block-page-stage">
      {children}
      {layers.map((action) => {
        const Layer = action.Layer!;
        const active = action.id === activeId;
        return (
          <div key={action.id} className="chat-block-page-layer" data-action={action.id} data-active={active ? "" : undefined}>
            <PageLayerBoundary id={action.id}>
              <Layer input={input} active={active} exit={onExit} inspector={control.inspector} />
            </PageLayerBoundary>
          </div>
        );
      })}
    </div>
  );
}

/** What the block says about the page itself: over a page that runs light, or
 *  in place of one that waits for a tap (`gate`). */
function PageNote({ icon, heading, children, action, gate }: {
  icon: ComponentProps<typeof Icon>["icon"];
  heading?: string | undefined;
  children: ReactNode;
  action: ReactNode;
  gate?: boolean;
}) {
  return (
    <div className="chat-block-page-note" data-gate={gate ? "" : undefined}>
      <span className="chat-block-page-note-icon" aria-hidden="true"><Icon icon={icon} size="md" /></span>
      <div className="chat-block-page-note-copy">
        {heading && <strong>{heading}</strong>}
        <p>{children}</p>
      </div>
      {action}
    </div>
  );
}

const neverChanges = () => () => {};

/** Buttons other packages add to a page (`host.markdown.registerFenceAction`),
 *  for example saving it as an app. None on a host without the seam. */
function usePageActions(host: PageHostAlias): readonly MarkdownFenceAction[] {
  const markdown = host.markdown;
  return useSyncExternalStore(
    markdown?.subscribeFenceActions ?? neverChanges,
    () => markdown?.fenceActions?.("page") ?? NO_ACTIONS,
    () => NO_ACTIONS,
  );
}

type FileState =
  | { status: "idle" | "loading" }
  | { status: "ready"; html: string }
  | { status: "error"; error: "no-project" | "not-found" | "too-large" | "unavailable" };

function useProjectHtml(path: string | undefined, projectId: string | undefined, sessionId: string | null | undefined, enabled: boolean): FileState {
  const [state, setState] = useState<FileState>({ status: "idle" });
  useEffect(() => {
    if (!path || !enabled) { setState({ status: "idle" }); return; }
    if (!projectId) { setState({ status: "error", error: "no-project" }); return; }
    let live = true;
    setState({ status: "loading" });
    void readProjectFile(path, projectId, sessionId).then((read) => {
      if (!live) return;
      if ("error" in read) { setState({ status: "error", error: read.error }); return; }
      const html = read.file.content ?? "";
      const big = read.file.tooLarge || read.file.truncated || pageByteLength(html) > PAGE_MAX_FILE_BYTES;
      setState(big ? { status: "error", error: "too-large" } : { status: "ready", html });
    });
    return () => { live = false; };
  }, [path, projectId, sessionId, enabled]);
  return state;
}

export default function PageBlock({ text, info, closed, context, host }: PageBlockProps): ReactNode {
  const t = chatBlockStrings(host.ui.locale.get());
  const fence = useMemo(() => parsePageFence(text, info), [text, info]);
  const file = useProjectHtml(fence.from, context.projectId, context.sessionId, closed);
  const title = fence.title || t.page;
  const frameProps = { section: "chat-block chat-block--page", label: title };

  if (!closed) {
    return (
      <section className={frameProps.section} aria-busy="true" aria-label={t.pageDrawing}>
        <header className="chat-block-head"><span className="chat-block-title">{title}</span></header>
        <div className="chat-block-pending chat-block-page-drawing" role="status">{t.pageDrawing}</div>
      </section>
    );
  }
  let html: string | null = null;
  let notice: string | null = null;
  if (fence.badFrom !== undefined) notice = fill(t.pageBadPath, { path: fence.badFrom });
  else if (fence.from) {
    if (file.status === "ready") html = file.html;
    else if (file.status === "error") {
      notice = file.error === "too-large" ? t.pageTooLarge
        : file.error === "no-project" ? fill(t.fileNoProject, { path: fence.from })
        : file.error === "not-found" ? fill(t.fileNotFound, { path: fence.from })
        : fill(t.fileUnavailable, { path: fence.from });
    }
  } else if (pageByteLength(fence.body) > PAGE_MAX_INLINE_BYTES) notice = t.pageTooLarge;
  else html = fence.body;

  if (notice) {
    return (
      <section className={frameProps.section} aria-label={title}>
        <header className="chat-block-head"><span className="chat-block-title">{title}</span></header>
        <Notice tone="warning">{notice}</Notice>
      </section>
    );
  }
  if (html === null) {
    return (
      <section className={frameProps.section} aria-busy="true" aria-label={title}>
        <header className="chat-block-head"><span className="chat-block-title">{title}</span></header>
        <div className="chat-block-pending chat-block-page-drawing" role="status">{t.pageDrawing}</div>
      </section>
    );
  }
  return <PageFrame html={html} title={title} t={t} host={host} blockKey={context.blockKey} sessionId={context.sessionId} conversation={context.conversation === true} context={context} from={fence.from} />;
}

function PageFrame({ html, title, t, host, blockKey, sessionId, conversation, context, from }: {
  html: string;
  title: string;
  t: ChatBlockStrings;
  host: PageHostAlias;
  blockKey: string;
  sessionId: string | null | undefined;
  context: MarkdownFenceContext;
  /** The project file the page was loaded from, when the fence named one. */
  from: string | undefined;
  /** An agent's answer in this chat. Anywhere else (a file, an issue, a
   *  prompt) the page is someone else's code and waits for a click. */
  conversation: boolean;
}) {
  const [start] = useState(() => pageStart(html));
  const [light, setLight] = useState(start !== "full");
  const [armed, setArmed] = useState(conversation && start !== "stopped");
  const [asSource, setAsSource] = useState(false);
  const [dialogFull, setDialogFull] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [height, setHeight] = useState(160);
  const [pending, setPending] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(() => sentPages.get(blockKey) ?? null);
  const [sending, setSending] = useState(false);
  const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
  const [generation, setGeneration] = useState(0);
  const [wasReset, setWasReset] = useState(false);
  const [running, setRunning] = useState<string | null>(null);
  const [layerId, setLayerId] = useState<string | null>(null);
  const actions = usePageActions(host);
  const layers = useMemo(() => actions.filter((action) => action.Layer), [actions]);
  const leaveLayer = useCallback(() => setLayerId(null), []);
  const sectionRef = useRef<HTMLElement | null>(null);
  const frames = useRef(new Set<HTMLIFrameElement>());
  const lastAccepted = useRef(0);
  const fullButton = useRef<HTMLElement | null>(null);

  // The theme is read once for the document; later changes are posted into the
  // running page so it never reloads.
  const srcDoc = useMemo(() => buildPageDocument(html, readPageTheme(), { saveMemory: isTouchDevice(), light }), [html, light]);
  usePageGuard(html, armed && generation < MAX_RESETS && (dialogFull || (near && !asSource)), light);

  // The Fullscreen API keeps the same iframe running, so the page keeps its
  // state; the Dialog fallback (no API, e.g. iPhone Safari) mounts a second
  // iframe. Support is read once per render pass.
  const supportsFullscreen = typeof document !== "undefined" && document.fullscreenEnabled === true;

  const exitFullscreen = useCallback(() => {
    if (typeof document === "undefined" || !document.fullscreenElement) return;
    void Promise.resolve(document.exitFullscreen()).catch(() => {});
  }, []);

  // Sync from the real fullscreen state so Escape (and any other native exit)
  // clears the toggle. Exiting on unmount leaves no orphan fullscreen element.
  useEffect(() => {
    if (!supportsFullscreen || typeof document === "undefined") return;
    const section = sectionRef.current;
    const onChange = () => setExpanded(document.fullscreenElement !== null && document.fullscreenElement === section);
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (document.fullscreenElement === section && typeof document.exitFullscreen === "function") void Promise.resolve(document.exitFullscreen()).catch(() => {});
    };
  }, [supportsFullscreen]);

  useEffect(() => {
    if (near) return;
    const node = sectionRef.current;
    if (!node || typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { setNear(true); observer.disconnect(); }
    }, { rootMargin: "400px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [near]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const source = event.source;
      let from: HTMLIFrameElement | null = null;
      for (const frame of frames.current) if (frame.contentWindow !== null && frame.contentWindow === source) from = frame;
      if (!from) return;
      const message = parsePageMessage(event.data);
      if (!message) return;
      if (message.kind === "ready") { docsOf(from).readies += 1; return; }
      if (message.kind === "height") {
        if (from.dataset.pageFull !== "true") setHeight(message.value);
        return;
      }
      // A page in a chat keeps nothing: polyth.storage lasts one load here.
      if (message.kind !== "send") return;
      const now = Date.now();
      if (now - lastAccepted.current < SEND_GAP_MS) return;
      lastAccepted.current = now;
      setPending(message.text);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  usePageThemePush(frames);

  // A sandboxed page may still navigate its own frame (a link, a meta refresh,
  // `location.href`). Every document built here announces itself through the
  // bridge before it finishes loading, so a load with no announcement is a
  // foreign document and the frame is put back on its own. This is a UX
  // guard; the policy and the sandbox are the security boundary.
  const navigated = useCallback(() => {
    setGeneration((value) => value + 1);
    setWasReset(true);
  }, []);

  const register = useCallback((node: HTMLIFrameElement | null, previous: { current: HTMLIFrameElement | null }) => {
    if (previous.current) frames.current.delete(previous.current);
    previous.current = node;
    if (node) frames.current.add(node);
  }, []);

  const deliver = async (message: string) => {
    if (!sessionId) { host.conversation.insert(message); setPending(null); return; }
    setSending(true);
    let ok = false;
    try { ok = await host.conversation.send(sessionId, message); } catch { ok = false; } finally { setSending(false); }
    if (!ok) { host.conversation.insert(message); setPending(null); return; }
    sentPages.delete(blockKey);
    sentPages.set(blockKey, message);
    setSent(message);
    setPending(null);
  };

  // An action is another package's code handling this page: it runs from the
  // click only, one at a time, and its failure is its own to report.
  const actionInput = useMemo<MarkdownFenceActionInput>(
    () => ({ lang: "page", title, content: html, ...(from ? { from } : {}), context }),
    [title, html, from, context],
  );
  // A layer action is a mode: one on at a time, and it needs the page itself
  // on screen, so turning it on starts the page and leaves the source view.
  const toggleLayer = (action: MarkdownFenceAction) => {
    if (layerId === action.id) { setLayerId(null); return; }
    setArmed(true);
    setAsSource(false);
    setLayerId(action.id);
  };
  const runAction = async (action: MarkdownFenceAction) => {
    if (running !== null || !action.run) return;
    setRunning(action.id);
    try {
      await action.run(actionInput);
    } catch (cause) {
      console.error("[polyth] page action failed", action.id, cause);
    } finally {
      setRunning(null);
    }
  };

  const download = () => {
    const doc = /^\s*<!doctype/i.test(html) ? html : `<!doctype html><meta charset=utf-8>${html}`;
    const url = URL.createObjectURL(new Blob([doc], { type: "text/html;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = pageFileName(title);
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const toggleFullscreen = (event: { currentTarget: HTMLElement }) => {
    fullButton.current = event.currentTarget;
    const section = sectionRef.current;
    if (expanded) {
      if (dialogFull) setDialogFull(false);
      exitFullscreen();
      return;
    }
    setArmed(true);
    // Native full screen keeps this iframe; the Dialog is the no-API fallback.
    if (supportsFullscreen && section && typeof section.requestFullscreen === "function") {
      void Promise.resolve(section.requestFullscreen()).catch(() => { setDialogFull(true); });
      return;
    }
    setDialogFull(true);
  };

  const activeLayerId = layers.some((action) => action.id === layerId) ? layerId : null;
  const pendingRow = pending !== null && (
    <div className="chat-block-page-pending" role="status">
      <span className="chat-block-page-pending-text" title={t.pageSendHint}>{fill(t.pageSendPrompt, { text: pending })}</span>
      <Button size="sm" variant="quiet" onClick={() => setPending(null)}>{t.pageDismiss}</Button>
      <Button size="sm" variant="primary" disabled={sending} busy={sending} onClick={() => { void deliver(pending); }}>{t.send}</Button>
    </div>
  );

  return (
    <section ref={sectionRef} className="chat-block chat-block--page" aria-label={title}>
      <header className="chat-block-head">
        <span className="chat-block-title">{title}</span>
        <div className="chat-block-tools">
          {actions.map((action) => (action.Layer ? (
            // A mode, so it carries its name: the label is what tells a
            // person the page can be worked on, not only looked at.
            <Button
              key={action.id}
              size="sm"
              variant="ghost"
              className="chat-block-page-mode"
              iconStart={action.icon as unknown as ComponentProps<typeof Button>["iconStart"]}
              aria-pressed={activeLayerId === action.id}
              aria-label={action.label()}
              title={action.label()}
              onClick={() => toggleLayer(action)}
            >
              {action.label()}
            </Button>
          ) : (
            <IconButton
              key={action.id}
              icon={action.icon as unknown as ComponentProps<typeof IconButton>["icon"]}
              label={action.label()}
              size="sm"
              busy={running === action.id}
              disabled={running !== null}
              onClick={() => { void runAction(action); }}
            />
          )))}
          <IconButton icon={ExpandIcon} label={expanded || dialogFull ? t.pageClose : t.pageFullScreen} size="sm" pressed={expanded} onClick={toggleFullscreen} />
          <IconButton icon={DownloadIcon} label={t.pageDownload} size="sm" onClick={download} />
          <IconButton icon={CodeIcon} label={asSource ? t.pageRender : t.pageSource} size="sm" pressed={asSource} onClick={() => { setAsSource(!asSource); setLayerId(null); }} />
        </div>
      </header>
      {light && armed && !asSource && !expanded && (
        <PageNote
          icon={GaugeIcon}
          heading={t.pageLightTitle}
          action={<Button size="sm" variant="ghost" className="chat-block-page-note-link" onClick={() => setLight(false)}>{t.pageFull}</Button>}
        >
          {t.pageLight}
        </PageNote>
      )}
      {asSource ? (
        <pre className="chat-block-page-source"><code>{html}</code></pre>
      ) : !armed ? (
        <PageNote
          gate
          icon={start === "stopped" ? PauseIcon : ShieldIcon}
          heading={start === "stopped" ? t.pageEndedAppTitle : undefined}
          action={<Button size="sm" variant="primary" onClick={() => setArmed(true)}>{t.pageRun}</Button>}
        >
          {start === "stopped" ? t.pageEndedApp : t.pageExternal}
        </PageNote>
      ) : near && generation < MAX_RESETS ? (
        <PageStage key={`${generation}-${light}`} layers={layers} activeId={activeLayerId} input={actionInput} onExit={leaveLayer}>
          <PageIframe srcDoc={srcDoc} title={title} register={register} onNavigated={navigated} full={expanded} style={{ blockSize: expanded ? "100%" : `${Math.max(PAGE_MIN_HEIGHT, height)}px` }} />
        </PageStage>
      ) : (
        <div className="chat-block-pending chat-block-page-drawing" style={{ blockSize: `${height}px` }} />
      )}
      {wasReset && <Notice tone="warning">{t.pageReset}</Notice>}
      {pendingRow}
      {sent && !pending && (
        <p className="chat-block-sub chat-block-page-sent">
          <CheckIcon strokeWidth={2.5} aria-hidden="true" /> {fill(t.pageSentNote, { text: sent })}
        </p>
      )}
      {dialogFull && armed && generation < MAX_RESETS && (
        <Dialog
          title={title}
          size="full"
          className="chat-block-page-dialog"
          onClose={() => setDialogFull(false)}
          resolveRestoreFocus={() => fullButton.current}
          footer={pendingRow || undefined}
        >
          <PageStage key={`${generation}-${light}`} layers={layers} activeId={activeLayerId} input={actionInput} onExit={leaveLayer}>
            <PageIframe srcDoc={srcDoc} title={title} register={register} onNavigated={navigated} full style={{ blockSize: "100%" }} />
          </PageStage>
        </Dialog>
      )}
    </section>
  );
}

type PageHostAlias = Pick<WebPackageHost, "conversation" | "ui"> & Partial<Pick<WebPackageHost, "markdown">>;
