import type { ResourceRef } from "@polyth/web-sdk";
import ResourceLink from "../components/ResourceLink.tsx";
// Shared sanitized Markdown renderer. One code path for chat bubbles,
// multirun/fusion output and file preview: parse (pure AST) → sanitize URLs →
// render. Rich leaves (mermaid/math/json tree/galleries) mount lazily.
import { createContext, Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FragmentInstance, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { parseMarkdown, collectImages, holdBackStreamingTail, splitFrontmatter, type Block, type Inline, type TableAlign } from "./parse.ts";
import { sanitizeLinkHref, isVideoSource } from "./sanitize.ts";
import { workspaceImageSrc } from "./imageSource.ts";
import { collectMentionedImages, type MentionedImage } from "./mentionedImages.ts";
import { forgetMentionedImage, readsInPart, useImageSize, useLoadedImages, type LoadedImage } from "./imageProbe.ts";
import { findFileRefs, isLocalLinkHref, parseFileLinkHref, parseWholeFileRef, type FileReferenceContext, type FileReferenceLocation } from "./fileReference.ts";
import { workspaceFileRoots } from "../resources/resolveFile.ts";
import { openSession } from "../init.ts";
import { GUIDE_LINK_RE, getGuideLinkVersion, hasGuideLink, openGuideLink, subscribeGuideLinks } from "../guideSpotlight.ts";
import { formatAppUrl } from "../router.ts";
import { chatOfAddress } from "../sessionLink.ts";
import { chatRuns, useChatBeginning, useReferencedChat, type ChatRun, type ReferencedChat } from "../sessionRefs.ts";
import { activateProject, getState, useStore } from "../store.ts";
import { revealContainer, useSessionContainers } from "../sessionContainers.ts";
import { isSessionUuid, placeReferences, type PlaceReference } from "@polyth/contracts";
import { getUiSettings } from "../uiPrefs.ts";
import CopyButton from "../components/CopyButton.tsx";
import Mermaid from "./Mermaid.tsx";
import MathTex from "./MathTex.tsx";
import JsonTree, { tryParseJson } from "./JsonTree.tsx";
import ImageLightbox, { type MarkdownImage } from "./ImageLightbox.tsx";
import { getLocale, tr } from "../i18n/index.ts";
import {
  Button,
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  Icon,
  FolderIcon,
  LayersIcon,
  PointerIcon,
  useNearView,
} from "../components/ui/index.ts";
import { highlight, escapeCodeHtml } from "../highlight.ts";
import { codeBlockOverflow } from "./codeBlock.ts";
import { CodeBlockActions } from "./codeBlockActions.ts";
import { renderFence, useMarkdownFenceRenderer } from "./fenceRenderers.ts";
import { useConversationReply } from "./conversationReplies.ts";

interface DocContextValue {
  /** The document is a live prefix: an unclosed code fence is still growing. */
  streaming?: boolean;
  images: MarkdownImage[];
  openGallery(src: string): void;
  projectId: string | undefined;
  sessionId?: string | null;
  repositoryId?: string | null;
  resourceContext?: Pick<ResourceRef, "projectId" | "sessionId" | "repositoryId">;
  /** An agent's answer in the conversation (see MarkdownFenceContext.conversation). */
  conversation?: boolean;
  /** The answer's message id (the document's keyBase): fences read the user
   *  reply that followed it (MarkdownFenceContext.reply). */
  messageId?: string;
  /** Directory of the previewed file, for its relative links. */
  documentDir?: string;
  /** Workspace roots and files this turn touched, for file linkification. */
  fileContext?: FileReferenceContext;
}

const DocContext = createContext<DocContextValue>({ images: [], openGallery: () => {}, projectId: undefined });

// ---------------------------------------------------------------- inline

function FileRefLink({ text, path, repositoryId, startLine, endLine, column }: {
  text: string; path: string; repositoryId?: string; startLine?: number; endLine?: number; column?: number;
}) {
  const context = useContext(DocContext).resourceContext;
  if (!context) return <code>{text}</code>;
  return <ResourceLink fromChat resource={{ ...context, ...(repositoryId ? { repositoryId } : {}), scheme: "file", locator: path }}
    {...(startLine === undefined ? {} : { selection: { startLine, endLine: endLine ?? startLine, ...(column === undefined ? {} : { column }) } })}>{text}</ResourceLink>;
}

/** A markdown link to a local path (`[Index](/home/…/INDEX.md)`,
 *  `[x](docs/x.md#L3)`, `file:///…`) opens the file in Project files, the same
 *  way a prose file reference does. As a browser link it would ask the Polyth
 *  server for that path and land on "not found". Without a workspace, or for
 *  a path that cannot name a workspace file, the label stays plain text. */
function MarkdownFileLink({ href, children }: { href: string; children: ReactNode }) {
  const doc = useContext(DocContext);
  const context = doc.resourceContext;
  const projectId = context?.projectId;
  const sessionId = context?.sessionId ?? undefined;
  const project = useStore((s) => projectId === undefined ? undefined : s.projectRegistry.projects.find((row) => row.id === projectId));
  const session = useStore((s) => sessionId === undefined ? undefined : s.sessions.find((row) => row.id === sessionId));
  const target = useMemo(
    () => parseFileLinkHref(href, { roots: workspaceFileRoots(project, session), ...(doc.documentDir ? { baseDir: doc.documentDir } : {}) }),
    [href, project, session, doc.documentDir],
  );
  if (!context || !target) return <span title={href}>{children}</span>;
  const { path, repositoryId, startLine, endLine, column } = target;
  return <ResourceLink fromChat className="md-file-link" resource={{ ...context, ...(repositoryId ? { repositoryId } : {}), scheme: "file", locator: path }}
    {...(startLine === undefined ? {} : { selection: { startLine, endLine: endLine ?? startLine, ...(column === undefined ? {} : { column }) } })}>{children}</ResourceLink>;
}

/** One chat reference of running text (`chatRuns`) as its chip. */
export function ChatRunChip({ run, asCode = false }: { run: ChatRun & { chat: NonNullable<ChatRun["chat"]> }; asCode?: boolean }) {
  if (run.chat.kind === "mention") return <SessionChatChip sessionId={run.chat.id} />;
  if (run.chat.kind === "short") return <ShortChatIdText beginning={run.chat.id} text={run.text} asCode={asCode} />;
  return <ChatIdText sessionId={run.chat.id} text={run.text} asCode={asCode} explicit={run.chat.kind === "link"} />;
}

/** A run of plain text with the chats it names drawn as chips: a chat id, whole
 *  or shortened, that stands alone in prose, or a code span that is nothing but
 *  one. Whether such an id is a chat is the chip's question; anything else
 *  stays as written. */
function textWithChatIds(text: string, key: string, asCode: boolean): ReactNode[] {
  const plain = (value: string, k: string) => asCode ? <code key={k}>{value}</code> : <span key={k}>{value}</span>;
  const runs = chatRuns(text);
  if (runs.length === 1 && !runs[0]!.chat && !runs[0]!.place) return [plain(text, key)];
  if (asCode) {
    // A code span that is exactly one project or folder link is that chip.
    const place = runs.length === 1 ? runs[0]!.place : undefined;
    if (place) return [<PlaceChip key={key} place={place} />];
    // A code span is one thing: a chat only when it holds nothing but its id.
    const named = runs.filter((run) => run.chat);
    const only = named.length === 1 && named[0]!.chat!.kind !== "mention" && runs.every((run) => run.chat || !run.text.trim()) ? named[0]! : undefined;
    return [only ? <ChatRunChip key={key} run={{ text, chat: only.chat! }} asCode /> : plain(text, key)];
  }
  return runs.map((run, n) => run.chat
    ? <ChatRunChip key={`${key}-c${n}`} run={{ text: run.text, chat: run.chat }} />
    : run.place ? <PlaceChip key={`${key}-l${n}`} place={run.place} />
      : <span key={`${key}-p${n}`}>{run.text}</span>);
}

/** Plain words with the chats they name drawn as chips: a headline, a request
 *  or a table cell, which are no Markdown. `code`: the words are a code span. */
export function TextWithChats({ text, code = false }: { text: string; code?: boolean }) {
  return <>{textWithChatIds(text, "words", code)}</>;
}

/** Text (and code-span) runs get conservative file-reference linkification,
 *  and a chat named by its id becomes that chat's chip.
 *  `linkify` is false inside a markdown link: that text is already inside an
 *  anchor, and a `.file-ref` button there is invalid nested interactive
 *  content that fires two actions (the link and the editor jump) on one tap. */
function refNode(text: string, loc: FileReferenceLocation, key: string): ReactNode {
  return <FileRefLink
    key={key}
    text={text}
    path={loc.path}
    {...(loc.repositoryId ? { repositoryId: loc.repositoryId } : {})}
    {...(loc.startLine !== undefined ? { startLine: loc.startLine } : {})}
    {...(loc.endLine !== undefined ? { endLine: loc.endLine } : {})}
    {...(loc.column !== undefined ? { column: loc.column } : {})}
  />;
}

function textWithRefs(text: string, keyBase: string, asCode: boolean, linkify: boolean, fileContext?: FileReferenceContext): ReactNode[] {
  if (!linkify) return [asCode ? <code key={`${keyBase}-t0`}>{text}</code> : text];
  if (asCode) {
    const trimmed = text.trim();
    if (trimmed) {
      const whole = parseWholeFileRef(trimmed, fileContext ?? {});
      if (whole) {
        const start = text.indexOf(trimmed);
        const end = start + trimmed.length;
        const before = text.slice(0, start);
        const after = text.slice(end);
        return [
          ...(before ? [<code key={`${keyBase}-b`}>{before}</code>] : []),
          refNode(trimmed, whole, `${keyBase}-r0`),
          ...(after ? [<code key={`${keyBase}-a`}>{after}</code>] : []),
        ];
      }
    }
  }
  const segs = findFileRefs(text, fileContext ?? {});
  return segs.flatMap((s, i): ReactNode[] => {
    if (s.kind === "ref") {
      return [refNode(s.text, s.loc, `${keyBase}-r${i}`)];
    }
    return textWithChatIds(s.text, `${keyBase}-t${i}`, asCode);
  });
}

/** How far from the view a picture from the web starts to load, in screens: half
 *  a second of a hard flick, about what a browser gives a page of its own. */
const WEB_IMAGE_SCREENS = 3;

function InlineImage({ src, alt }: { src: string; alt: string }) {
  const ctx = useContext(DocContext);
  const resolved = workspaceImageSrc(src, {
    ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
    sessionId: ctx.sessionId ?? ctx.resourceContext?.sessionId,
    repositoryId: ctx.repositoryId ?? ctx.resourceContext?.repositoryId,
  });
  const video = isVideoSource(src);
  const inChat = ctx.conversation === true && !video;
  const element = useRef<HTMLImageElement>(null);
  const [size, loaded] = useImageSize(resolved, element, inChat);
  // Of unknown size until it loads, so it loads before the reader gets to it.
  const early = inChat && size === undefined && resolved !== null && !readsInPart(resolved);
  const near = useNearView(element, early, WEB_IMAGE_SCREENS);
  if (resolved === null) return (
    <span className="md-blocked">
      {tr("markdown.render.blockedImageSource")}: {alt || src}
    </span>
  );
  // A video file behind the image syntax renders as a player; the URL policy
  // (and so the blocked-source text above) is exactly the image policy.
  if (video) return <video className="md-video" controls preload="metadata" playsInline src={resolved} />;
  return (
    <button className="md-img-btn" title={alt || src} onClick={() => ctx.openGallery(resolved)}>
      <img ref={element} className="md-img" src={resolved} alt={alt} loading={early && near ? "eager" : "lazy"} onLoad={(event) => loaded(event.currentTarget)}
        {...(size ? { "data-sized": "", style: { "--md-img-width": `${size.width}px`, "--md-img-ratio": String(size.width / size.height) } as CSSProperties } : {})} />
    </button>
  );
}

/** The visible text of a link whose label is its own address (a bare URL),
 *  or null for a labelled link. */
function bareUrlText(n: Extract<Inline, { kind: "link" }>): string | null {
  const only = n.children.length === 1 ? n.children[0] : undefined;
  return only?.kind === "text" && only.text === n.href ? only.text : null;
}

const URL_LEAD_RE = /^(https?:\/\/(?:www\.)?)(.+)$/i;

/** A bare URL reads by its host: the scheme (and `www.`) stays in the text,
 *  so copying keeps the whole address, but steps back in ink. */
function renderBareUrl(text: string): ReactNode {
  const m = URL_LEAD_RE.exec(text);
  if (!m) return text;
  return <><span className="md-link-scheme">{m[1]}</span>{m[2]}</>;
}

/** A link that names nothing of the app's own: a file of the workspace, or an
 *  address the browser opens. */
function renderPlainLink(n: Extract<Inline, { kind: "link" }>, k: string, fileContext?: FileReferenceContext): ReactNode {
  const label = (): ReactNode[] => renderInline(n.children, k, false, fileContext);
  if (isLocalLinkHref(n.href)) {
    // An image inside would put its gallery button inside the file
    // button (nested controls): such a link keeps only its content.
    return n.children.some((child) => child.kind === "image")
      ? <span key={k}>{label()}</span>
      : <MarkdownFileLink key={k} href={n.href}>{label()}</MarkdownFileLink>;
  }
  const href = sanitizeLinkHref(n.href);
  if (href === null) return <span key={k}>{label()}</span>;
  const bare = bareUrlText(n);
  return (
    <a key={k} className={bare ? "md-link md-link-url" : "md-link"} href={href} target="_blank" rel="noopener noreferrer">
      {bare ? renderBareUrl(bare) : label()}
    </a>
  );
}

function renderInline(nodes: Inline[], keyBase: string, linkify = true, fileContext?: FileReferenceContext): ReactNode[] {
  const out: ReactNode[] = [];
  nodes.forEach((n, i) => {
    const k = `${keyBase}-${i}`;
    switch (n.kind) {
      case "text":
        out.push(...textWithRefs(n.text, k, false, linkify, fileContext));
        break;
      case "code":
        out.push(...textWithRefs(n.text, k, true, linkify, fileContext));
        break;
      case "strong":
        out.push(<strong key={k}>{renderInline(n.children, k, linkify, fileContext)}</strong>);
        break;
      case "em":
        out.push(<em key={k}>{renderInline(n.children, k, linkify, fileContext)}</em>);
        break;
      case "strike":
        out.push(<del key={k}>{renderInline(n.children, k, linkify, fileContext)}</del>);
        break;
      case "link": {
        const chatId = SESSION_LINK_RE.exec(n.href.trim())?.[1];
        if (chatId) {
          // A chat reference: the label in the text is never shown or trusted.
          out.push(<SessionChatChip key={k} sessionId={chatId} />);
          break;
        }
        const place = placeReferences(n.href.trim(), 1)[0];
        if (place && place.from === 0 && place.to === n.href.trim().length) {
          // A project or folder: its live name, never the label in the text.
          out.push(<PlaceChip key={k} place={place} />);
          break;
        }
        const addressed = chatOfAddress(n.href.trim());
        if (addressed && isSessionUuid(addressed)) {
          out.push(<ChatAddressLink key={k} sessionId={addressed.toLowerCase()} href={n.href.trim()}>{renderPlainLink(n, k, fileContext)}</ChatAddressLink>);
          break;
        }
        const guideId = GUIDE_LINK_RE.exec(n.href.trim())?.[1];
        if (guideId) {
          out.push(<GuideLinkChip key={k} id={guideId}>{renderInline(n.children, k, false, fileContext)}</GuideLinkChip>);
          break;
        }
        out.push(renderPlainLink(n, k, fileContext));
        break;
      }
      case "image":
        out.push(<InlineImage key={k} src={n.src} alt={n.alt} />);
        break;
      case "math":
        out.push(<MathTex key={k} tex={n.tex} />);
        break;
      case "break":
        out.push(<br key={k} />);
        break;
    }
  });
  return out;
}

// ---------------------------------------------------------------- blocks

function readViewportHeight(): number {
  if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
    const raw = getComputedStyle(document.documentElement).getPropertyValue("--visual-vh").trim();
    if (raw.endsWith("px")) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  if (typeof window === "undefined") return 0;
  const visual = window.visualViewport?.height;
  if (typeof visual === "number" && visual > 0) return visual;
  return window.innerHeight > 0 ? window.innerHeight : 0;
}

/** Streaming re-highlight cadence for a growing code fence (trailing). */
const STREAMING_HIGHLIGHT_MS = 300;

function HighlightedPre({ lang, text, live = false }: { lang: string; text: string; live?: boolean }) {
  // A fence still growing in a live message is not re-tokenized per delta
  // (quadratic). It shows the last highlighted snapshot plus the escaped new
  // tail in the same <pre><code>, and the snapshot advances at most every
  // STREAMING_HIGHLIGHT_MS; a closed fence or a finished message highlights
  // at once. Same box and text throughout, so nothing shifts when colour lands.
  const [snap, setSnap] = useState<string | null>(null);
  const latest = useRef(text);
  latest.current = text;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Trailing throttle: schedule only when none is pending, so deltas faster
  // than the interval cannot starve (or endlessly postpone) the snapshot.
  useEffect(() => {
    if (!live || text === snap || timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      setSnap(latest.current);
    }, STREAMING_HIGHLIGHT_MS);
  }, [live, text, snap]);
  useEffect(() => {
    if (live) return;
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, [live]);
  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const base = live && snap !== null && text.startsWith(snap) ? snap : "";
  const baseHtml = useMemo(() => (live && base ? highlight(base, lang) : ""), [live, base, lang]);
  const finalHtml = useMemo(() => (live ? "" : highlight(text, lang)), [live, lang, text]);
  const html = live ? baseHtml + escapeCodeHtml(text.slice(base.length)) : finalHtml;
  return (
    <pre>
      <code
        className={lang ? `lang-${lang}` : undefined}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </pre>
  );
}

function MdCodeFrame({
  lang,
  text,
  children,
  className,
  headerAction,
  live = false,
}: {
  lang?: string;
  text: string;
  children: ReactNode;
  className?: string;
  headerAction?: ReactNode;
  /** The block is still growing: package header actions wait for it. */
  live?: boolean;
}) {
  const docSessionId = useContext(DocContext).resourceContext?.sessionId;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [collapsible, setCollapsible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const collapsed = collapsible && !expanded;

  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (!body) return;

    const measure = () => {
      const viewportHeight = readViewportHeight();
      if (viewportHeight <= 0) {
        setCollapsible(false);
        return;
      }
      const next = codeBlockOverflow(body.scrollHeight, viewportHeight);
      setCollapsible(next.collapsible);
    };

    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(body);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
    };
  }, [text]);

  const displayLang = lang ? lang.trim().toLowerCase() : "";
  // A fence without a language has nothing to put in a header band. Keeping
  // one left an empty 29px row (plus the body's padding) above the first line,
  // so a bare ``` block read as pushed-down code. It floats the copy control
  // in the corner instead and starts the code at the frame's normal padding.
  const showHeader = Boolean(displayLang) || Boolean(headerAction);

  return (
    <div
      className={[
        "md-code-block",
        className,
        collapsible ? "is-collapsible" : "",
        collapsed ? "is-collapsed" : "",
        collapsible && expanded ? "is-expanded" : "",
      ].filter(Boolean).join(" ")}
    >
      {showHeader ? (
        <div className="md-code-block-header">
          <span className="md-code-block-lang ui-meta">{displayLang}</span>
          <div className="md-code-block-actions">
            {headerAction}
            {displayLang && !live && (
              <CodeBlockActions
                lang={displayLang}
                text={text}
                streaming={false}
                {...(docSessionId ? { sessionId: docSessionId } : {})}
              />
            )}
            <CopyButton text={text} />
          </div>
        </div>
      ) : (
        <div className="md-code-block-float">
          <CopyButton text={text} />
        </div>
      )}
      <div className="md-code-block-body" ref={bodyRef}>{children}</div>
      {collapsible && (
        <button
          type="button"
          className="md-code-block-toggle"
          aria-expanded={expanded}
          aria-label={expanded ? tr("markdown.render.collapseCode") : tr("markdown.render.expandCode")}
          onClick={() => setExpanded((value) => !value)}
        >
          <Icon icon={expanded ? ChevronUpIcon : ChevronDownIcon} size="sm" />
        </button>
      )}
    </div>
  );
}

/** A fence some package renders (`host.markdown.registerFence`); the host's
 *  plain code frame stays available to it as `source`. */
function CodeBlock({ lang, text, info = "", closed = true, blockKey = "" }: { lang: string; text: string; info?: string; closed?: boolean; blockKey?: string }) {
  const doc = useContext(DocContext);
  const fence = useMarkdownFenceRenderer(lang);
  const reply = useConversationReply(fence && doc.conversation ? doc.messageId : undefined);
  if (fence) {
    // A model may put the view line on the opener (` ```ui steps Plan `). The
    // renderer owns the whole block, so those extra info tokens become its
    // first line. A language without a renderer keeps the host's plain frame
    // and drops them (CommonMark ignores the rest of the info string).
    const body = info ? (text ? `${info}\n${text}` : info) : text;
    const source = <PlainCodeBlock lang={lang} text={body} closed={closed} />;
    return renderFence(fence, {
      lang: lang.trim().toLowerCase(),
      text: body,
      info,
      closed,
      source,
      context: {
        blockKey,
        ...(doc.projectId ? { projectId: doc.projectId } : {}),
        ...(doc.resourceContext ? { sessionId: doc.resourceContext.sessionId ?? null } : {}),
        ...(doc.conversation ? { conversation: true } : {}),
        ...(reply !== undefined ? { reply } : {}),
      },
    });
  }
  return <PlainCodeBlock lang={lang} text={text} closed={closed} />;
}

function PlainCodeBlock({ lang, text, closed = true }: { lang: string; text: string; closed?: boolean }) {
  const live = Boolean(useContext(DocContext).streaming) && !closed;
  const prefs = getUiSettings();
  const [asTree, setAsTree] = useState(prefs.jsonTreeDefault !== "raw");
  if (lang === "mermaid") return <Mermaid code={text} />;
  const parsed = lang === "json" ? tryParseJson(text) : undefined;
  if (parsed !== undefined) {
    return (
      <MdCodeFrame
        lang={lang}
        text={text}
        className="json-block"
        live={live}
        headerAction={
          <Button
            size="sm"
            variant="ghost"
            className="json-toggle-btn"
            aria-pressed={asTree}
            onClick={() => setAsTree((v) => !v)}
          >
            {asTree ? tr("markdown.render.raw") : tr("markdown.render.tree")}
          </Button>
        }
      >
        {asTree
          ? <JsonTree value={parsed} defaultDepth={prefs.jsonTreeDepth ?? 2} />
          : <HighlightedPre lang="json" text={text} live={live} />}
      </MdCodeFrame>
    );
  }
  return (
    <MdCodeFrame lang={lang} text={text} live={live}>
      <HighlightedPre lang={lang} text={text} live={live} />
    </MdCodeFrame>
  );
}

const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/** A paragraph that is exactly one bare http(s) autolink (the parser's
 *  `link` node whose text equals its href) to a video file. */
function bareVideoAutolink(inline: Inline[]): string | null {
  if (inline.length !== 1) return null;
  const node = inline[0]!;
  if (node.kind !== "link" || node.children.length !== 1) return null;
  const child = node.children[0]!;
  if (child.kind !== "text" || child.text !== node.href) return null;
  if (!/^https?:\/\//i.test(node.href) || !isVideoSource(node.href)) return null;
  return node.href;
}

/** A bare video URL paragraph: the player plus its small caption link. */
const SESSION_LINK_RE = /^polyth:\/\/session\/([A-Za-z0-9_-]{1,80})$/;

/** The first word of a title, when it is short enough to keep on one line with
 *  the glyph before it. */
const TITLE_LEAD = /^\S{1,24}(?!\S)/;

const chatTitle = (chat: ReferencedChat): string => chat.title || tr("composer.chats.untitled");

/** What makes an anchor lead to a chat: its address, for the browser's own ways
 *  to open a link, and a plain click that opens the chat here, in whichever
 *  project it lives, with Back to where it was pressed. The tooltip says what a
 *  click does and whether the chat is busy. */
function chatAnchor(chat: ReferencedChat) {
  const open = tr("notify.people.open", { chat: chatTitle(chat) });
  const state = chat.status === "working" ? tr("sessionStatus.working") : chat.status === "waiting" ? tr("sessionStatus.waitingForYou") : "";
  return {
    href: formatAppUrl(chat.projectId, chat.id),
    title: state ? `${open} \u00b7 ${state}` : open,
    onClick: (event: ReactMouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void openSession(chat.id, { back: true }).catch(() => undefined);
    },
  };
}

/** The pill of a chat the reader can open, with its live title. A link, not a
 *  button: a long title wraps with the sentence instead of breaking it. The
 *  glyph tells it from a person's name (same pill family). */
function ChatPill({ chat }: { chat: ReferencedChat }) {
  const title = chatTitle(chat);
  const lead = TITLE_LEAD.exec(title)?.[0] ?? "";
  return (
    <a className="chat-mention" dir="auto" {...chatAnchor(chat)}>
      <span className="chat-mention-lead"><Icon icon={ChatIcon} size="sm" className="chat-mention-icon" />{lead}</span>
      {title.slice(lead.length)}
    </a>
  );
}

/** Any words or picture as the link to a chat; `otherwise` for a reader who
 *  cannot open it. */
export function ChatLink({ sessionId, className, label, children, otherwise = null }: {
  sessionId: string; className?: string; label?: string; children?: ReactNode; otherwise?: ReactNode;
}) {
  const chat = useReferencedChat(sessionId, true);
  return chat ? <a className={className} aria-label={label} {...chatAnchor(chat)}>{children}</a> : otherwise;
}

/** `[Show me](polyth://guide/<id>)`: a pill that opens the visual guide a
 *  package registered under that id (arrows and captions over the live
 *  interface). An id nobody registered keeps only its label. */
function GuideLinkChip({ id, children }: { id: string; children: ReactNode }) {
  useSyncExternalStore(subscribeGuideLinks, getGuideLinkVersion);
  if (!hasGuideLink(id)) return <span>{children}</span>;
  return (
    <button
      type="button"
      className="chat-mention guide-link"
      title={tr("guide.link.open")}
      onClick={() => { openGuideLink(id); }}
    >
      <Icon icon={PointerIcon} size="sm" className="chat-mention-icon" />
      {children}
    </button>
  );
}

/** `[@Title](polyth://session/<id>)` as a chip. The reader's own chat list is
 *  already filtered to the chats they may open, so a chat found there shows its
 *  live title and opens; a chat of another project is read once as the reader
 *  (`useReferencedChat`). Any other reader sees a plain "a chat", no title and
 *  no link, whatever label the text carries. */
export function SessionChatChip({ sessionId }: { sessionId: string }) {
  const chat = useReferencedChat(sessionId, true);
  if (!chat) return <span className="chat-mention chat-mention-plain">{tr("timeline.chatMention.unavailable")}</span>;
  return <ChatPill chat={chat} />;
}

/** A project or chat folder a message names (`polyth://project/<id>`,
 *  `polyth://folder/<projectId>/<folderId>`): its live name, and a click that
 *  opens the project, or opens it with the folder in view. Only what the
 *  reader's own lists hold is shown: a project or folder they do not have is
 *  a plain "a project" / "a folder", whatever label the text carries. */
export function PlaceChip({ place }: { place: PlaceReference }) {
  const project = useStore((state) => state.projectRegistry.projects.find((row) => row.id === place.projectId));
  const containers = useSessionContainers();
  const folderName = place.kind === "folder" && project
    ? containers?.containersOf(place.projectId).find((row) => row.key === place.folderId)?.label
    : undefined;
  const name = place.kind === "project" ? (project ? project.name || project.path : undefined) : folderName;
  if (!name) {
    return <span className="chat-mention chat-mention-plain">{tr(place.kind === "project" ? "timeline.projectMention.unavailable" : "timeline.folderMention.unavailable")}</span>;
  }
  return (
    <button
      type="button"
      className="chat-mention"
      data-place={place.kind}
      title={tr(place.kind === "project" ? "timeline.projectMention.open" : "timeline.folderMention.open", { name })}
      onClick={() => {
        if (getState().activeProjectId !== place.projectId) activateProject(place.projectId);
        if (place.kind === "folder") revealContainer(place.projectId, place.folderId);
      }}
    >
      <Icon icon={place.kind === "project" ? LayersIcon : FolderIcon} size="sm" className="chat-mention-icon" />
      {name}
    </button>
  );
}

/** A chat a text names without a mention, as its chip; the text stays exactly
 *  as written when there is no such chat for this reader, or when it is the
 *  chat being read. */
function ChatOrText({ chat, text, asCode }: { chat: ReferencedChat | null | undefined; text: string; asCode: boolean }) {
  const reading = useReadingChat();
  if (!chat || chat.id === reading) return asCode ? <code>{text}</code> : <span>{text}</span>;
  return <ChatPill chat={chat} />;
}

/** The chat this document belongs to: a link to it would lead nowhere. */
function useReadingChat(): string | null | undefined {
  const doc = useContext(DocContext);
  return doc.resourceContext ? doc.resourceContext.sessionId : doc.sessionId;
}

/** A chat id (or a bare `polyth://session/<id>` link) written out in running
 *  text: its chat's chip, or the text, for a UUID may be anything. A bare id is
 *  answered from the reader's own list alone; the explicit link may read the
 *  chat once. */
export function ChatIdText({ sessionId, text, asCode = false, explicit = false }: {
  sessionId: string; text: string; asCode?: boolean; explicit?: boolean;
}) {
  return <ChatOrText chat={useReferencedChat(sessionId, explicit)} text={text} asCode={asCode} />;
}

/** The beginning of a chat id, the way agents shorten one (`79fe0324`): the
 *  chip of the one chat in the reader's list it can mean, else the text. */
function ShortChatIdText({ beginning, text, asCode }: { beginning: string; text: string; asCode: boolean }) {
  return <ChatOrText chat={useChatBeginning(beginning)} text={text} asCode={asCode} />;
}

/** A chat by its address ("Copy link"): its chip, else the link as written. An
 *  address of this very page's server may read the chat once; the id in any
 *  other is looked up in the reader's list alone. */
function ChatAddressLink({ sessionId, href, children }: { sessionId: string; href: string; children: ReactNode }) {
  const own = href.startsWith("/") || (typeof location !== "undefined" && href.startsWith(`${location.origin}/`));
  const chat = useReferencedChat(sessionId, own);
  const reading = useReadingChat();
  return chat && chat.id !== reading ? <ChatPill chat={chat} /> : children;
}

function VideoAutolink({ href }: { href: string }) {
  const ctx = useContext(DocContext);
  const resolved = workspaceImageSrc(href, {
    ...(ctx.projectId !== undefined ? { projectId: ctx.projectId } : {}),
    sessionId: ctx.sessionId ?? ctx.resourceContext?.sessionId,
    repositoryId: ctx.repositoryId ?? ctx.resourceContext?.repositoryId,
  });
  const safeHref = sanitizeLinkHref(href);
  if (resolved === null || safeHref === null) return <p className="md-para">{href}</p>;
  return (
    <p className="md-para md-video-autolink">
      <video className="md-video" controls preload="metadata" playsInline src={resolved} />
      <a className="md-video-caption ui-meta" href={safeHref} target="_blank" rel="noopener noreferrer">{href}</a>
    </p>
  );
}

/** A GFM column alignment as a logical text alignment, so a mirrored
 *  (right-to-left) table keeps the author's intent. */
const ALIGN_STYLE = { left: "start", center: "center", right: "end" } as const;
function cellAlign(align: TableAlign | undefined): { style?: { textAlign: "start" | "center" | "end" } } {
  return align ? { style: { textAlign: ALIGN_STYLE[align] } } : {};
}

export function renderBlocks(blocks: Block[], keyBase: string, fileContext?: FileReferenceContext): ReactNode[] {
  return blocks.map((b, i) => renderBlock(b, `${keyBase}-b${i}`, fileContext));
}

/** One document's top-level blocks as last rendered. `identity` is what an
 *  element depends on besides its block: the key base and the locale of the
 *  labels it carries. */
interface RenderedBlocks { identity: string; sources: string[]; nodes: ReactNode[] }

/** `renderBlocks(blocks, keyBase)` that hands back the previous element of
 *  every block whose content is unchanged. A streaming answer re-parses on
 *  each flush but only its last block grows; React skips a subtree whose
 *  element is the same object, so the finished blocks above cost nothing. */
export function renderBlocksReusing(previous: RenderedBlocks | null, blocks: Block[], keyBase: string, fileContext?: FileReferenceContext): RenderedBlocks {
  const contextKey = fileContext ? JSON.stringify(fileContext) : "";
  const identity = `${getLocale()}\n${keyBase}\n${contextKey}`;
  const reuse = previous?.identity === identity ? previous : null;
  const sources = blocks.map((block) => JSON.stringify(block));
  const nodes = blocks.map((block, i) => reuse && reuse.sources[i] === sources[i]
    ? reuse.nodes[i]
    : renderBlock(block, `${keyBase}-b${i}`, fileContext));
  return { identity, sources, nodes };
}

function renderBlock(b: Block, k: string, fileContext?: FileReferenceContext): ReactNode {
    switch (b.kind) {
      case "heading": {
        const H = HEADING_TAGS[Math.min(Math.max(b.level, 1), 6) - 1]!;
        return <H key={k}>{renderInline(b.inline, k, true, fileContext)}</H>;
      }
      case "para": {
        const video = bareVideoAutolink(b.inline);
        if (video) return <VideoAutolink key={k} href={video} />;
        return <p key={k} className="md-para">{renderInline(b.inline, k, true, fileContext)}</p>;
      }
      case "code":
        return <CodeBlock key={k} lang={b.lang} text={b.text} info={b.info ?? ""} closed={b.closed} blockKey={k} />;
      case "list": {
        const L = b.ordered ? "ol" : "ul";
        // Only a list made entirely of tasks drops its markers; in a mixed
        // list the plain items keep their bullet and a task's box hangs in
        // the marker gutter, so every item starts on one text edge.
        const allTasks = b.items.length > 0 && b.items.every((item) => item.checked !== undefined);
        return (
          <L key={k} className={allTasks ? "md-task-list" : undefined} {...(b.start !== undefined ? { start: b.start } : {})}>
            {b.items.map((item, j) => {
              const ik = `${k}-i${j}`;
              const content = (
                <>
                  {item.inline.length > 0 && <span className="md-li-text">{renderInline(item.inline, ik, true, fileContext)}</span>}
                  {item.blocks && renderBlocks(item.blocks, ik, fileContext)}
                </>
              );
              if (item.checked === undefined) return <li key={j}>{content}</li>;
              return (
                <li key={j} className="md-task-item">
                  <input type="checkbox" className="sr-only" checked={item.checked} disabled aria-label={item.checked ? tr("markdown.completedTask") : tr("markdown.incompleteTask")} />
                  <span className="md-task-box" data-checked={item.checked ? "true" : "false"} aria-hidden="true">
                    {item.checked && <Icon icon={CheckIcon} size="sm" />}
                  </span>
                  <div className="md-task-body">{content}</div>
                </li>
              );
            })}
          </L>
        );
      }
      case "quote":
        return <blockquote key={k} className="md-quote">{renderBlocks(b.blocks, k, fileContext)}</blockquote>;
      case "table":
        // The table owns its own horizontal overflow: a narrow message column
        // (phone, split pane, enlarged text) scrolls the grid instead of
        // squeezing a cell until "Модель" breaks into one letter per line.
        return (
          <div key={k} className="md-table-scroll" role="region" tabIndex={0} aria-label={tr("markdown.table")}>
            <table className="md-table">
              <thead>
                <tr>{b.header.map((c, j) => <th key={j} {...cellAlign(b.align?.[j])}><span className="md-cell">{renderInline(c, `${k}-h${j}`, true, fileContext)}</span></th>)}</tr>
              </thead>
              <tbody>
                {b.rows.map((r, ri) => (
                  <tr key={ri}>{r.map((c, ci) => <td key={ci} {...cellAlign(b.align?.[ci])}><span className="md-cell">{renderInline(c, `${k}-r${ri}c${ci}`, true, fileContext)}</span></td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "hr":
        return <hr key={k} className="md-hr" />;
      case "mathBlock":
        return <MathTex key={k} tex={b.tex} block />;
    }
}

// ---------------------------------------------------------------- document

export function MarkdownDoc({ text, keyBase = "md", streaming = false, frontmatter = false, conversation = false, resourceContext, documentPath, knownFiles }: {
  text: string;
  keyBase?: string;
  /** The text is a live prefix: withhold a trailing block whose type is still
   *  undecided (see holdBackStreamingTail) instead of flashing it as prose. */
  streaming?: boolean;
  /** Document mode: render leading YAML-ish frontmatter as a properties table
   *  instead of an <hr> and raw keys. Off by default so chat is unchanged. */
  frontmatter?: boolean;
  /** An agent's answer in the conversation: package fences may run there
   *  without a click. Off for every other surface. */
  conversation?: boolean;
  resourceContext?: DocContextValue["resourceContext"];
  /** Workspace-relative path of the file this document previews: its
   *  relative links resolve from that file's directory, not the root. */
  documentPath?: string;
  /** Repository-relative files the current turn/session touched, so a bare
   *  basename in the answer resolves to its exact file. */
  knownFiles?: readonly string[];
}) {
  const documentDir = documentPath?.includes("/") ? documentPath.slice(0, documentPath.lastIndexOf("/")) : undefined;
  const activeProjectId = useStore((s) => s.activeProjectId);
  const activeSessionId = useStore((s) => s.activeSessionId);
  const projectId = resourceContext?.projectId ?? activeProjectId ?? undefined;
  const sessionId = resourceContext ? resourceContext.sessionId ?? null : activeSessionId;
  const repositoryId = resourceContext?.repositoryId;
  const project = useStore((s) => projectId === undefined ? undefined : s.projectRegistry.projects.find((row) => row.id === projectId));
  const session = useStore((s) => sessionId === undefined || sessionId === null ? undefined : s.sessions.find((row) => row.id === sessionId));
  const roots = useMemo(() => workspaceFileRoots(project, session), [project, session]);
  const normalizedKnownFiles = useMemo(() => {
    if (!knownFiles || knownFiles.length === 0) return undefined;
    const out: string[] = [];
    for (const file of knownFiles) {
      const loc = parseFileLinkHref(file, { roots });
      const path = loc?.path ?? file;
      if (path && !out.includes(path)) out.push(path);
    }
    return out.length > 0 ? out : undefined;
  }, [knownFiles, roots]);
  const fileContext = useMemo<FileReferenceContext>(() => ({
    roots,
    ...(documentDir ? { baseDir: documentDir } : {}),
    ...(normalizedKnownFiles ? { knownFiles: normalizedKnownFiles } : {}),
  }), [roots, documentDir, normalizedKnownFiles]);
  const fm = useMemo(() => (frontmatter ? splitFrontmatter(text) : null), [text, frontmatter]);
  const parseSource = fm ? fm.body : text;
  const blocks = useMemo(() => parseMarkdown(streaming ? holdBackStreamingTail(parseSource) : parseSource), [parseSource, streaming]);
  const renderedRef = useRef<RenderedBlocks | null>(null);
  const rendered = useMemo(() => {
    renderedRef.current = renderBlocksReusing(renderedRef.current, blocks, keyBase, fileContext);
    return renderedRef.current;
  }, [blocks, keyBase, fileContext]);
  const imagesRef = useRef<MarkdownImage[]>([]);
  const inlineImages = useMemo(() => {
    const next = collectImages(blocks)
      .map((im) => {
        const src = workspaceImageSrc(im.src, {
          ...(projectId !== undefined ? { projectId } : {}),
          sessionId,
          repositoryId,
        });
        return src === null ? null : { src, alt: im.alt };
      })
      .filter((x): x is MarkdownImage => x !== null);
    // The same images keep the same list, so the document context (and every
    // block reading it) does not change on each streamed flush.
    const held = imagesRef.current;
    if (held.length === next.length && held.every((im, i) => im.src === next[i]!.src && im.alt === next[i]!.alt)) return held;
    imagesRef.current = next;
    return next;
  }, [blocks, projectId, sessionId, repositoryId]);
  const [galleryAt, setGalleryAt] = useState<number | null>(null);
  // Image files a finished answer names but does not show join it as a strip
  // (and the gallery) once they prove to exist.
  const mentionedCandidates = useMemo<readonly MentionedImage[]>(() => {
    if (!conversation || streaming || projectId === undefined) return NO_MENTIONED_IMAGES;
    const found = collectMentionedImages(blocks, (path) => workspaceImageSrc(path, { projectId, sessionId, repositoryId }), inlineImages.map((im) => im.src));
    return found.length === 0 ? NO_MENTIONED_IMAGES : found;
  }, [blocks, conversation, streaming, projectId, sessionId, repositoryId, inlineImages]);
  // Where the answer's text stands: the files it names are read in that order.
  const body = useRef<FragmentInstance>(null);
  const mentioned = useLoadedImages(mentionedCandidates, body);
  const images = useMemo<MarkdownImage[]>(
    () => mentioned.length === 0 ? inlineImages : [...inlineImages, ...mentioned.map((im) => ({ src: im.src, alt: im.name, caption: im.path }))],
    [inlineImages, mentioned],
  );

  const ctx = useMemo<DocContextValue>(() => ({
    ...(streaming ? { streaming: true } : {}),
    images,
    projectId,
    sessionId,
    repositoryId,
    ...(projectId ? { resourceContext: { projectId, sessionId, ...(repositoryId ? { repositoryId } : {}) } } : {}),
    ...(conversation ? { conversation: true, messageId: keyBase } : {}),
    ...(documentDir ? { documentDir } : {}),
    fileContext,
    openGallery: (src: string) => {
      const at = images.findIndex((im) => im.src === src);
      setGalleryAt(at >= 0 ? at : 0);
    },
  }), [images, projectId, sessionId, repositoryId, conversation, keyBase, streaming, documentDir, fileContext]);

  return (
    <DocContext.Provider value={ctx}>
      {fm && fm.properties.length > 0 && (
        <table className="md-frontmatter">
          <caption className="sr-only">{tr("markdown.render.properties")}</caption>
          <tbody>
            {fm.properties.map((p, i) => (
              <tr key={i}>
                <th scope="row">{p.key}</th>
                <td>{p.value}</td>
              </tr>
            ))}
            {fm.dropped > 0 && (
              <tr className="md-frontmatter-more">
                <th scope="row" colSpan={2}>{tr("markdown.render.moreProperties", { count: fm.dropped })}</th>
              </tr>
            )}
          </tbody>
        </table>
      )}
      <Fragment ref={body}>{rendered.nodes}</Fragment>
      {mentioned.length > 0 && <MentionedImages images={mentioned} onOpen={ctx.openGallery} />}
      {galleryAt !== null && images.length > 0 && (
        <ImageLightbox images={images} start={galleryAt} onClose={() => setGalleryAt(null)} />
      )}
    </DocContext.Provider>
  );
}

const NO_MENTIONED_IMAGES: readonly MentionedImage[] = [];
/** Tiles past this fold into the last one's "+N"; the viewer holds them all. */
const MENTIONED_TILE_LIMIT = 8;

/** The strip under an answer: image files it named without showing them. Each
 *  tile keeps the picture's own proportions (known from the probe), so nothing
 *  is cropped and nothing moves when the pixels arrive. */
function MentionedImages({ images, onOpen }: { images: readonly LoadedImage[]; onOpen(src: string): void }) {
  const tiles = images.slice(0, MENTIONED_TILE_LIMIT);
  const folded = images.length - tiles.length;
  return (
    <div className="md-mentioned" data-count={tiles.length === 1 ? "one" : "many"}>
      {tiles.map((im, i) => (
        <button key={im.src} type="button" className="md-mentioned-tile" title={im.path}
          style={{ "--md-mentioned-ratio": String(im.ratio) } as CSSProperties} onClick={() => onOpen(im.src)}>
          <span className="md-mentioned-frame">
            <img src={im.src} alt={im.name} loading="lazy" decoding="async" onError={() => forgetMentionedImage(im.src)} />
            {folded > 0 && i === tiles.length - 1 && <span className="md-mentioned-more" aria-hidden="true">+{folded}</span>}
          </span>
          <span className="md-mentioned-name ui-meta" aria-hidden="true">{im.name}</span>
        </button>
      ))}
    </div>
  );
}

/** Compatibility face for existing call sites: same signature as Markdown-lite. */
export function renderMarkdown(text: string, keyBase = "md", opts: { streaming?: boolean; conversation?: boolean; resourceContext?: DocContextValue["resourceContext"]; knownFiles?: readonly string[] } = {}): ReactNode[] {
  return [<MarkdownDoc key={keyBase} text={text} keyBase={keyBase} {...(opts.resourceContext ? { resourceContext: opts.resourceContext } : {})} {...(opts.streaming ? { streaming: true } : {})} {...(opts.conversation ? { conversation: true } : {})} {...(opts.knownFiles ? { knownFiles: opts.knownFiles } : {})} />];
}

/** Escape hatch used by non-hook contexts. */
export function activeProjectId(): string | undefined {
  return getState().activeProjectId ?? undefined;
}
