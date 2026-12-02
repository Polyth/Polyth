// Attachment sanitation for /api/sessions/:id/message. Pure shape checks
// live here (testable without IO); existence checks stay in the session
// service where the project root is known.
import { resolve } from "node:path";
import { parseBrowserContext, type AttachmentRef, type BrowserContext, type Project } from "@polyth/contracts";

const MAX_ATTACHMENTS = 50;
export const MAX_TURN_ATTACHMENTS = MAX_ATTACHMENTS;
const NAME_MAX = 200;
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;
const URL_MAX = 2048;

const invalid = (message: string): Error =>
  Object.assign(new Error(message), { code: "invalid-input" });

/** Stable identity of an attachment for de-duplicating a prompt's own refs
 *  against carried/selected ones: same browser artifact, same link, or the
 *  same file range. Unknown/invalid entries get no key and survive unchanged
 *  so the shape check can still report them. */
export function attachmentDeliveryKey(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const id = typeof a.id === "string" && a.id ? a.id : undefined;
  if (!id) return undefined;
  if (a.kind === "browser-context") {
    const ctx = a.browserContext as { id?: unknown } | undefined;
    return `browser:${typeof ctx?.id === "string" ? ctx.id : id}`;
  }
  if (a.kind === "url") return typeof a.url === "string" ? `url:${a.url}` : `id:${id}`;
  if (typeof a.path === "string" && a.path) {
    const range = Array.isArray(a.range) ? `${a.range[0]}-${a.range[1]}` : "";
    return `file:${typeof a.repositoryId === "string" ? a.repositoryId : ""}:${a.path}:${range}`;
  }
  return `id:${id}`;
}

/** Append carried refs to a prompt's own raw list, dropping an exact repeat.
 *  A non-array primary is returned untouched so the shape check reports it. */
export function mergeAttachmentInputs(primary: unknown, carried: readonly AttachmentRef[]): unknown {
  if (carried.length === 0) return primary;
  if (primary === undefined || primary === null) return [...carried];
  if (!Array.isArray(primary)) return primary;
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const raw of [...primary, ...carried]) {
    const key = attachmentDeliveryKey(raw);
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(raw);
  }
  return out;
}

/** Same relative-path rule the files package enforces: no absolute paths,
 *  drive letters, `..` segments, or NUL bytes. */
function isSafeRelPath(rel: unknown): rel is string {
  if (typeof rel !== "string" || !rel || rel.length > 1024) return false;
  if (rel.includes("\0")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel)) return false;
  return !rel.split(/[/\\]/).some((seg) => seg === "..");
}

/** The folder of one chat in the people room, whose `_inbox` every chat there
 *  shares: `_inbox/<sessionId>`. Undefined for an id that is not one plain,
 *  visible path segment. */
export function chatInboxFolder(sessionId: string): string | undefined {
  return /^(?!\.)[^/\\\0]+$/.test(sessionId) ? `_inbox/${sessionId}` : undefined;
}

/** Whether `path` is one of that chat's own files: a visible file directly in
 *  its folder. */
export function isChatInboxPath(path: string, sessionId: string): boolean {
  const folder = chatInboxFolder(sessionId);
  return folder !== undefined && path.startsWith(`${folder}/`)
    && /^(?!\.)[^/\\\0]+$/.test(path.slice(folder.length + 1));
}

/** A chat with no project holds only its own files, in a room whose folder
 *  every chat there shares. The first ref that names anything else there, for
 *  a project that is that room; undefined for every other project. */
export function foreignRoomAttachment(
  project: Pick<Project, "people"> | undefined, refs: readonly AttachmentRef[], sessionId: string,
): AttachmentRef | undefined {
  if (!project?.people) return undefined;
  // A browser capture is named by an artifact id that no chat owns, so it
  // cannot be told from another chat's: the room takes none.
  return refs.find((ref) => ref.kind === "browser-context" || (ref.path !== undefined
    && (ref.repositoryId !== undefined || !isChatInboxPath(ref.path, sessionId))));
}

/** The directory holding one people-room chat's own files, under the room's
 *  real folder (`ProjectRegistry.peopleRoomFolder`: no `Project` carries it).
 *  Undefined without that folder or for an id that names no folder. */
export function roomChatDirectory(roomFolder: string | undefined, sessionId: string): string | undefined {
  const folder = chatInboxFolder(sessionId);
  return roomFolder === undefined || folder === undefined ? undefined : resolve(roomFolder, folder);
}

/**
 * Validate and rebuild the attachment list from an untrusted request body.
 * Only known fields survive; the presentational URL for project-file kinds is
 * recomputed server-side so the durable log never stores a caller-supplied
 * URL for a file attachment. Throws typed `invalid-input` errors.
 */
export function sanitizeAttachments(
  input: unknown,
  opts: { projectId: string; sessionId?: string },
): AttachmentRef[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw invalid("attachments must be an array");
  if (input.length > MAX_ATTACHMENTS) throw invalid(`too many attachments (max ${MAX_ATTACHMENTS})`);
  const out: AttachmentRef[] = [];
  for (const raw of input) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw invalid("attachment must be an object");
    }
    const a = raw as Record<string, unknown>;
    const id = typeof a.id === "string" && a.id.trim() && a.id.length <= 100 ? a.id : undefined;
    if (!id) throw invalid("attachment id required");
    const name = typeof a.name === "string" ? a.name.trim() : "";
    if (!name || name.length > NAME_MAX) throw invalid(`attachment name required (≤${NAME_MAX} chars)`);
    const mime = typeof a.mime === "string" && MIME_RE.test(a.mime) && a.mime.length <= 100 ? a.mime : undefined;
    if (!mime) throw invalid(`attachment mime invalid: ${name}`);
    const size = Number(a.size);
    if (!Number.isSafeInteger(size) || size < 0) throw invalid(`attachment size invalid: ${name}`);
    // No size limit: content too big for a message reaches the agent by path.
    const kind = a.kind === undefined ? "file" : a.kind;
    if (kind !== "file" && kind !== "image" && kind !== "range" && kind !== "url" && kind !== "browser-context") {
      throw invalid(`attachment kind invalid: ${name}`);
    }

    if (kind === "url") {
      // Link-only attachment: the URL is text the model sees; nothing on the
      // server side ever fetches it (browser-package origin policy applies).
      const url = typeof a.url === "string" ? a.url : "";
      if (!url || url.length > URL_MAX) throw invalid(`attachment url required: ${name}`);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw invalid(`attachment url invalid: ${name}`);
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw invalid(`attachment url must be http(s): ${name}`);
      }
      out.push({ id, name, mime, size, kind: "url", url });
      continue;
    }

    if (kind === "browser-context") {
      const ctx = sanitizeBrowserContext(a.browserContext);
      out.push({
        id,
        name,
        mime,
        size: 0,
        kind: "browser-context",
        browserContext: ctx,
        url: ctx.crop
          ? `/api/browser/artifacts?id=${encodeURIComponent(ctx.crop.id)}`
          : ctx.screenshot
            ? `/api/browser/artifacts?id=${encodeURIComponent(ctx.screenshot.id)}`
            : undefined,
      });
      continue;
    }

    if (!isSafeRelPath(a.path)) throw invalid(`attachment path invalid: ${name}`);
    const path = a.path;
    if (a.repositoryId !== undefined && (typeof a.repositoryId !== "string" || !a.repositoryId || a.repositoryId.length > 200)) {
      throw invalid(`attachment repository invalid: ${name}`);
    }
    const repositoryId = a.repositoryId as string | undefined;
    let range: [number, number] | undefined;
    if (kind === "range") {
      const r = a.range;
      if (!Array.isArray(r) || r.length !== 2) throw invalid(`attachment range required: ${name}`);
      const start = Number(r[0]);
      const end = Number(r[1]);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > 10_000_000) {
        throw invalid(`attachment range invalid: ${name}`);
      }
      range = [start, end];
    }
    out.push({
      id, name, mime, size, kind, path,
      ...(repositoryId ? { repositoryId } : {}),
      // presentational only; recomputed so the log never stores foreign URLs
      url: `/api/files/raw?projectId=${encodeURIComponent(opts.projectId)}&path=${encodeURIComponent(path)}${opts.sessionId ? `&sessionId=${encodeURIComponent(opts.sessionId)}` : ""}${repositoryId ? `&repositoryId=${encodeURIComponent(repositoryId)}` : ""}`,
      ...(range ? { range } : {}),
    });
  }
  return out;
}

function clip(value: string | undefined, max: number): string | undefined {
  const next = value?.trim().slice(0, max);
  return next || undefined;
}

function clipElement(el: NonNullable<BrowserContext["element"]>): NonNullable<BrowserContext["element"]> {
  const attributes = el.attributes
    ? Object.fromEntries(
      Object.entries(el.attributes).slice(0, 12).map(([k, v]) => [k.slice(0, 80), v.slice(0, 200)]),
    )
    : undefined;
  return {
    ...(el.selector ? { selector: el.selector.slice(0, 300) } : {}),
    ...(el.tag ? { tag: el.tag.slice(0, 40) } : {}),
    ...(el.role ? { role: el.role.slice(0, 80) } : {}),
    ...(el.name ? { name: el.name.slice(0, 300) } : {}),
    ...(el.text ? { text: el.text.slice(0, 500) } : {}),
    ...(attributes && Object.keys(attributes).length ? { attributes } : {}),
    ...(el.bounds ? { bounds: el.bounds } : {}),
    ...(el.documentBounds ? { documentBounds: el.documentBounds } : {}),
  };
}

/** Strict request policy over the shared fail-soft `parseBrowserContext` shape.
 *  `projectId` is capture provenance and is not rewritten to the destination. */
function sanitizeBrowserContext(raw: unknown): BrowserContext {
  const parsed = parseBrowserContext(raw);
  if (!parsed) throw invalid("browser context invalid");
  if (parsed.id.length > 100) throw invalid("browser context id required");
  if (parsed.browserSessionId.length > 100) throw invalid("browser session id required");
  if (parsed.url.length > URL_MAX) throw invalid("browser context url required");
  const artifact = (value: BrowserContext["screenshot"]) => {
    if (!value) return undefined;
    if (value.id.length > 120 || !MIME_RE.test(value.mime)) throw invalid("browser artifact invalid");
    return { id: value.id, mime: value.mime, size: value.size };
  };
  const intersecting = parsed.intersecting?.slice(0, 12).map(clipElement);
  const screenshot = artifact(parsed.screenshot);
  const crop = artifact(parsed.crop);
  const note = clip(parsed.note, 2_000);
  const quote = clip(parsed.quote, 4_000);
  return {
    id: parsed.id,
    type: parsed.type,
    browserSessionId: parsed.browserSessionId,
    projectId: parsed.projectId,
    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
    frameRevision: parsed.frameRevision,
    url: parsed.url,
    title: parsed.title.slice(0, 500),
    viewport: parsed.viewport,
    capturedAt: parsed.capturedAt,
    ...(note ? { note } : {}),
    ...(quote ? { quote } : {}),
    ...(parsed.textSummary ? { textSummary: parsed.textSummary.slice(0, 6_000) } : {}),
    ...(parsed.accessibilitySummary ? { accessibilitySummary: parsed.accessibilitySummary.slice(0, 2_000) } : {}),
    ...(parsed.contentHash ? { contentHash: parsed.contentHash.slice(0, 64) } : {}),
    ...(parsed.region ? { region: parsed.region } : {}),
    ...(parsed.point ? { point: parsed.point } : {}),
    ...(parsed.element ? { element: clipElement(parsed.element) } : {}),
    ...(intersecting && intersecting.length ? { intersecting } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(crop ? { crop } : {}),
  };
}
