// What a chat made for its reader, told apart from the code it changed. Read
// from the chat's own history only: `_inbox` also holds attachments of other
// people's private chats, so the folder itself is never listed and a tool's
// output (`ls _inbox`) is never a source of names.
import type {
  JsonObject,
  ProjectService,
  RouteRequest,
  SessionEvent,
  SessionPersistence,
  SessionProjection,
  SessionService,
  SpaceContext,
} from "@polyth/contracts";
import { extractChangedFiles, isFileMutatingTool, usableToolPath } from "@polyth/contracts/tool-edits";
import { workspaceExecutionPath } from "@polyth/contracts/workspace";
import { assertRelative, type FileService } from "./index.ts";

export const SESSION_ARTIFACTS_PATH = "/api/files/session-artifacts";

const EVENT_TYPES = ["user/message", "assistant/message", "tool/call", "tool/started", "tool/result"] as const;

const INBOX = "_inbox/";
/** Pictures, sound, documents, diagrams and archives: made to be opened. */
const MADE_TO_OPEN = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|tiff?|heic|mp4|mov|webm|m4v|ogv|mp3|wav|ogg|m4a|flac|pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|drawio|excalidraw|mmd|puml|vsdx|zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;
/** Texts a project may keep as source: an artifact only where Git doesn't. */
const TEXT = /\.(?:md|markdown|html?|csv|tsv|txt)$/i;
const READ_ONLY_TOOL = /read|view|grep|glob|search|list|fetch/i;
const MAX_TEXT = 256 * 1024;

export interface ArtifactCandidate {
  path: string;
  /** The turn's last answer, or the person's own message. */
  seq: number;
  from: "agent" | "person";
  /** Counts only when Git ignores the file or the project has no Git. */
  needsIgnored: boolean;
}

/** `value` as a path inside the project, or null. */
function projectPath(value: string, roots: readonly string[]): string | null {
  let path = usableToolPath(value.replace(/(?::\d+){1,2}$|#.*$/, "").replace(/[.,:!?]+$/, ""));
  if (!path) return null;
  if (path.startsWith("/") || /^[a-z]:\//i.test(path)) {
    const root = roots.find((candidate) => path!.startsWith(`${candidate.replace(/\/+$/, "")}/`));
    if (!root) return null;
    path = path.slice(root.replace(/\/+$/, "").length + 1);
  }
  if (/[*?|<>{}$]|\/$/.test(path)) return null;
  try { assertRelative(path); } catch { return null; }
  return path.split("/").includes("..") ? null : path;
}

/** Every path a text may name: quoted or code spans and link targets (which
 *  may hold spaces), then plain words. */
function pathsInText(text: string, roots: readonly string[]): string[] {
  const words: string[] = [];
  const rest = text.slice(0, MAX_TEXT)
    .replace(/\]\(<?([^)>\n]{1,512}?)>?(?:\s+"[^"]*")?\)/g, (_link, target: string) => {
      try { words.push(decodeURI(target)); } catch { words.push(target); }
      return " ";
    })
    .replace(/(["'`])([^"'`\n]{1,512})\1/g, (span, _quote, inner: string) => {
      words.push(inner);
      // One quoted name, not a quoted command: its own words are no names.
      return projectPath(inner, roots)?.startsWith(INBOX) ? " " : span;
    });
  words.push(...rest.split(/[\s"'`()<>|[\]=,;&]+/));
  return words.flatMap((word) => projectPath(word, roots) ?? []);
}

const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

function stringsIn(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") for (const child of Object.values(value)) stringsIn(child, out);
  return out;
}

export interface ArtifactFold {
  push(event: SessionEvent): void;
  /** The files the history so far offers, oldest first. Whether they still
   *  exist, and what Git ignores, is the caller's to check. */
  candidates(): ArtifactCandidate[];
}

/** Reads a chat's history once, event by event, so a long chat is not read
 *  again for every new answer. */
export function createArtifactFold(roots: readonly string[]): ArtifactFold {
  const byLength = [...roots].sort((left, right) => right.length - left.length);
  const settled: ArtifactCandidate[] = [];
  const theirs = new Set<string>();
  const tools = new Map<string, string>();
  let made = new Set<string>();
  let named = new Set<string>();
  let changed = new Map<string, string>();
  let answerSeq = 0;
  let lastSeq = 0;
  const turn = (): ArtifactCandidate[] => {
    // An answer often names a file it wrote without its folder.
    const paths = new Set([...made, ...[...named].map((path) => changed.get(path) ?? path)]);
    return [...paths].map((path) => ({
      path, seq: answerSeq || lastSeq, from: "agent", needsIgnored: !path.startsWith(INBOX) && TEXT.test(path),
    }));
  };
  const ownInbox = (path: string): boolean => path.startsWith(INBOX) && !theirs.has(path);
  return {
    candidates: () => [...settled, ...turn()],
    push(event) {
      const data = (event.data ?? {}) as JsonObject;
      if (event.type === "user/message") {
        // A message sent while the agent works leaves the files to its answer.
        if (answerSeq) {
          settled.push(...turn());
          made = new Set();
          named = new Set();
          changed = new Map();
          tools.clear();
          answerSeq = 0;
        }
        for (const attachment of Array.isArray(data.attachments) ? data.attachments : []) {
          const raw = (attachment as { path?: unknown } | null)?.path;
          const path = typeof raw === "string" ? projectPath(raw, byLength) : null;
          if (!path) continue;
          theirs.add(path);
          settled.push({ path, seq: event.seq, from: "person", needsIgnored: false });
        }
        return;
      }
      lastSeq = event.seq;
      if (event.type === "assistant/message") {
        if (typeof data.text !== "string" || !data.text.trim()) return;
        answerSeq = event.seq;
        for (const path of pathsInText(data.text, byLength)) {
          if (!theirs.has(path) && (path.startsWith(INBOX) || MADE_TO_OPEN.test(path) || TEXT.test(path))) named.add(path);
        }
        return;
      }
      const callId = typeof data.callId === "string" ? data.callId : "";
      const tool = typeof data.tool === "string" ? data.tool : tools.get(callId) ?? "";
      if (callId && tool) tools.set(callId, tool);
      const input = isObject(data.input) ? data.input : {};
      for (const raw of extractChangedFiles(tool, input, isObject(data.metadata) ? data.metadata : undefined)) {
        const path = projectPath(raw, byLength);
        if (!path) continue;
        changed.set(path.slice(path.lastIndexOf("/") + 1), path);
        if (path.startsWith(INBOX)) { made.add(path); theirs.delete(path); }
      }
      // A written file's text and a search are no proof of a file.
      if (isFileMutatingTool(tool) || READ_ONLY_TOOL.test(tool)) return;
      for (const text of stringsIn(input)) {
        if (text.includes(INBOX)) for (const path of pathsInText(text, byLength)) if (ownInbox(path)) made.add(path);
      }
    },
  };
}

export function artifactCandidates(events: readonly SessionEvent[], roots: readonly string[]): ArtifactCandidate[] {
  const fold = createArtifactFold(roots);
  for (const event of events) fold.push(event);
  return fold.candidates();
}

export interface SessionArtifact {
  path: string;
  seq: number;
  from: "agent" | "person";
  size: number;
  ignored: boolean;
}

export interface SessionArtifactsDeps {
  /** Package hosts hold unscoped services; only these know who may open a chat. */
  forSpace(space: SpaceContext): { projects: Pick<ProjectService, "get">; sessions: Pick<SessionService, "snapshot"> };
  store: Pick<SessionPersistence, "latestSeq" | "events" | "eventsOfTypes">;
  filesFor(projectId: string): Promise<FileService>;
}

const PAGE = 500;
/** Newest files checked on disk per request. */
const MAX_FILES = 500;
/** Checks at once: each is a process on a project's remote host. */
const CHECKS = 8;
const MAX_CHATS = 32;
const SESSION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** `GET ?projectId&sessionId`: the files one chat made and was given. */
export function sessionArtifactsRoute(deps: SessionArtifactsDeps): (request: RouteRequest) => Promise<boolean> {
  /** What each chat's history said so far, so an answer costs its own events. */
  const chats = new Map<string, { seq: number; fold: ArtifactFold; reading: Promise<unknown> }>();

  const candidatesOf = async (sessionId: string, roots: string[]): Promise<ArtifactCandidate[]> => {
    const latest = await deps.store.latestSeq(sessionId);
    const key = JSON.stringify([sessionId, roots]);
    let chat = chats.get(key);
    // A history shorter than what was read is another history.
    if (!chat || chat.seq > latest) chat = { seq: 0, fold: createArtifactFold(roots), reading: Promise.resolve() };
    chats.delete(key);
    chats.set(key, chat);
    if (chats.size > MAX_CHATS) chats.delete(chats.keys().next().value!);
    const current = chat;
    // Two readers of one chat take turns, or an event would count twice.
    const read = current.reading.then(async () => {
      while (current.seq < latest) {
        const page = deps.store.eventsOfTypes
          ? await deps.store.eventsOfTypes(sessionId, EVENT_TYPES, current.seq, latest, PAGE)
          : await deps.store.events(sessionId, current.seq, { direction: "forward", throughSeq: latest, limit: PAGE });
        for (const event of page) if ((EVENT_TYPES as readonly string[]).includes(event.type)) current.fold.push(event);
        current.seq = page.length < PAGE ? latest : page.at(-1)!.seq;
      }
    });
    current.reading = read.catch(() => undefined);
    await read;
    return current.fold.candidates();
  };

  return async (request) => {
    if (request.path !== SESSION_ARTIFACTS_PATH || request.method !== "GET") return false;
    const projectId = request.url.searchParams.get("projectId")?.trim() ?? "";
    const sessionId = request.url.searchParams.get("sessionId")?.trim() ?? "";
    if (!projectId || !SESSION_ID.test(sessionId)) throw fail("invalid-input", "projectId and sessionId required");
    const scoped = deps.forSpace(request.space);
    const project = await scoped.projects.get(projectId);
    if (!project) throw fail("not-found", "project not found");
    let session: SessionProjection | undefined;
    try { session = await scoped.sessions.snapshot(sessionId); } catch { /* answered like a missing one */ }
    if (session?.projectId !== projectId) throw fail("not-found", "session not found in project");
    // People's own chats have no agent, and their shared folder is not a project.
    if (project.people) { request.json(200, { artifacts: [] }); return true; }

    const checkout = workspaceExecutionPath(project, session);
    const candidates = await candidatesOf(sessionId, [...new Set([checkout, project.path])]);
    const files = await deps.filesFor(projectId);
    const paths = [...new Set(candidates.map((candidate) => candidate.path).reverse())].slice(0, MAX_FILES);
    const found = new Map<string, { size: number }>();
    for (let at = 0; at < paths.length; at += CHECKS) {
      await Promise.all(paths.slice(at, at + CHECKS).map(async (path) => {
        // Uploads sit at the project root; an isolated agent's own files do not.
        for (const root of new Set(path.startsWith(INBOX) ? [project.path, checkout] : [checkout])) {
          const stat = await files.stat(root, path).catch(() => null);
          if (stat?.kind === "file") { found.set(path, { size: stat.size }); return; }
        }
      }));
    }
    const ignored = await files.ignored?.(checkout, [...found.keys()]).catch(() => undefined);
    const artifacts = candidates.flatMap(({ needsIgnored, ...candidate }): SessionArtifact[] => {
      const file = found.get(candidate.path);
      const hidden = ignored?.has(candidate.path) === true;
      // `null` is a project without Git; an unknown answer keeps a text out.
      if (!file || (needsIgnored && !hidden && ignored !== null)) return [];
      return [{ ...candidate, size: file.size, ignored: hidden }];
    });
    request.json(200, { artifacts });
    return true;
  };
}
