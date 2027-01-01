import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path, { join as joinPath } from "node:path";
import type {
  AgentCapabilityContributionRegistry,
  Disposable,
  ProjectService,
  RemoteAccessPolicy,
  RemoteHost,
  RouteHandler,
  SessionEvent,
  SessionService,
  SpaceContext,
} from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import { hasInstanceOwnerAuthority, requireInstanceOwnerAuthority } from "@polyth/contracts/instance-authority";
import type { SessionOutputCache } from "@polyth/session/output-cache";
import { PROJECT_ROOT_FOLDER_ID, resolveWorkspaceContext, workspaceExecutionPath, workspaceRepository } from "@polyth/contracts/workspace";
import {
  packageDataDir,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { createFileService, MAX_RAW_BYTES, notFound, uploadStagingPath, type FileService } from "./index.ts";
import { settingsPage } from "./settingsPage.ts";
import { planArchive, writeArchive } from "./archive.ts";
import {
  createExternalReadStore,
  DEFAULT_EXTERNAL_READ_POLICY,
  type ExternalReadPolicy,
  type ExternalReadStore,
} from "./externalReads.ts";
import { createReadFileAgentTool, FILES_PACKAGE_ID } from "./readFileTool.ts";
import { createRemoteFileService } from "./remote.ts";
import { ensureInboxIgnored, INBOX_DIR, isInboxPath } from "./inboxIgnore.ts";
import { inlineAiRoutes } from "./inlineAiRoutes.ts";
import { artifactCandidates, findInboxFile, ownInboxName, SESSION_ARTIFACTS_PATH, sessionArtifactsRoute } from "./sessionArtifacts.ts";
import { SESSION_EDITS_PATH, sessionEditsRoute } from "./sessionEdits.ts";
import {
  createWorkspaceInstructionSource,
  type WorkspaceInstructionSourceService,
} from "./workspaceInstructions.ts";
import {
  dataFileFormat,
  mediaPathsInDataFile,
  MAX_SESSION_DATA_FILE_BYTES,
  preserveSessionMedia,
  referencedSessionMediaPaths,
  type PreserveSessionMediaResult,
} from "./sessionMedia.ts";

/** `_inbox/` is an explicit project-root staging area for freshly attached
 *  files: uploads land here before any session/worktree owns the message. */
export const INBOX_PREFIX = `${INBOX_DIR}/`;

/** An `_inbox/` written before every inbox write carried its `.gitignore`
 *  (`inboxIgnore.ts`) gets one now. Local projects whose folder already exists
 *  only: none is created, and an SSH host gets its file with its next upload. */
export async function ignoreExistingInboxes(
  projects: readonly { path: string; remote?: unknown }[],
  files: FileService,
): Promise<void> {
  for (const project of projects) {
    if (project.remote) continue;
    const isFolder = await files.stat(project.path, INBOX_DIR).then((st) => st.kind === "dir", () => false);
    if (isFolder) await ensureInboxIgnored(files, project.path);
  }
}

/** Pieces of one upload are stored one after another: a retry that overlaps
 *  the piece it repeats must not append twice. */
const uploadsInFlight = new Map<string, Promise<unknown>>();
const oneUploadAtATime = <T>(key: string, run: () => Promise<T>): Promise<T> => {
  const next = (uploadsInFlight.get(key) ?? Promise.resolve()).then(run, run);
  const settled = next.then(() => undefined, () => undefined);
  uploadsInFlight.set(key, settled);
  void settled.then(() => {
    if (uploadsInFlight.get(key) === settled) uploadsInFlight.delete(key);
  });
  return next;
};

/** Attachment preparation seam consumed by the session service.
 *  Published so the composition root never imports this package. */
export interface AttachmentSourceService {
  maxBytes: number;
  /** Stat a project file (ordinary attachment) against an execution root. */
  stat(root: string, rel: string, projectId?: string): Promise<{ kind: "file" | "dir"; size: number }>;
  /** Ensure a staged `_inbox/*` file exists at execRoot. Copies from
   *  projectRoot when execRoot differs (linked worktree, remote host).
   *  Returns the final stat. */
  materialize(input: {
    projectId: string;
    projectRoot: string;
    execRoot: string;
    rel: string;
    /** Where the copy goes under `execRoot` when it is not `rel`. The caller
     *  chooses a name nothing there holds. */
    toRel?: string;
  }): Promise<{ kind: "file"; size: number }>;
  /** Read an already-prepared attachment through the same guarded store, for
   *  harnesses whose file delivery is emulated as prompt text. */
  read(root: string, rel: string, projectId?: string): Promise<Uint8Array>;
  /** Store bytes a server package fetched (a tracker card's image, for
   *  example) as a fresh `_inbox/*` upload at the project root: the same
   *  place and name shape a composer upload gets, so the session's ordinary
   *  attachment preparation materializes it. Callers authorize the project in
   *  the requester's Space first. Refuses more than `maxBytes`. */
  stage?(input: { projectId: string; name: string; bytes: Uint8Array }): Promise<{ path: string; size: number }>;
}

/** A file name safe inside `_inbox/`, as the web composer's upload makes it. */
export const inboxFileName = (name: string): string =>
  name.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";

/** Session-lifetime chat media seam consumed by the isolation lifecycle. A
 *  chat image is a project-relative path resolved against the session's
 *  *current* execution root; when an isolated session is merged/discarded its
 *  worktree is deleted, so a referenced file that only lived there must be
 *  carried into the destination checkout or the image 404s. Published so the
 *  composition root never imports this package. */
export interface SessionMediaService {
  /** Copy the media paths the canonical history of `sessionIds` references
   *  from `sourceRoot` into `destinationRoot`, without overwriting existing
   *  files. A `from=` data file is read from `sourceRoot` so the images it
   *  renders are preserved too. `ignored` restricts the copy to Git-ignored
   *  paths in the destination. Best effort: a missing file is reported,
   *  never thrown. */
  preserve(input: {
    sessionIds: readonly string[];
    projectId: string;
    sourceRoot: string;
    destinationRoot: string;
    ignored?(paths: readonly string[]): Promise<readonly string[]>;
  }): Promise<PreserveSessionMediaResult>;
}

interface SshTransportService {
  host(connectionId: string): RemoteHost;
}

/** Remote projects read/write through the SSH transport; everything else
 *  stays on the local filesystem implementation. Shared by the route handler
 *  and the published attachment seam so both pick the same backing store. */
/** One `Range: bytes=…` request against a body of `size` bytes: a closed
 *  span, "unsatisfiable" (416), or null to serve the whole body (no header,
 *  another unit, or several ranges, which a 200 answers correctly). */
export function byteRange(header: string | undefined, size: number): { start: number; end: number } | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (match[1] === "" && match[2] === "")) return null;
  let start: number;
  let end: number;
  if (match[1] === "") {
    // Suffix form: the last N bytes.
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= size || start > end) return "unsatisfiable";
  return { start, end };
}

function makeFilesFor(deps: {
  projects: ProjectService;
  files: FileService;
  ssh?: SshTransportService;
  externalReads?: () => ExternalReadPolicy;
}): (projectId: string | null) => Promise<FileService> {
  return async (projectId) => {
    if (!deps.ssh || !projectId) return deps.files;
    const project = await deps.projects.get(projectId);
    if (project?.remote?.kind !== "ssh") return deps.files;
    return createRemoteFileService(deps.ssh.host(project.remote.connectionId), deps.externalReads);
  };
}

export const EXTERNAL_READS_PATH = "/api/files/external-reads";

/** GET: the policy, its revision, its defaults and whether the caller may
 *  change it. PUT: the instance owner replaces it (Space owners and admins
 *  may not: the folders are on the server's disk, shared by every Space);
 *  `expectedRevision`, when sent, must still be the stored one (409). */
export function externalReadsRoute(store: ExternalReadStore): RouteHandler {
  return async (request) => {
    if (request.path !== EXTERNAL_READS_PATH) return false;
    if (request.method === "GET") {
      request.json(200, { ...store.get(), revision: store.revision(), defaults: DEFAULT_EXTERNAL_READ_POLICY, editable: hasInstanceOwnerAuthority(request) });
      return true;
    }
    if (request.method === "PUT") {
      requireInstanceOwnerAuthority(request, "only the server owner can change which outside files are readable");
      const body = await request.body() as { folders?: unknown; extensions?: unknown; expectedRevision?: unknown };
      const expected = body.expectedRevision;
      if (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 0)) {
        throw Object.assign(new Error("expectedRevision must be a non-negative integer"), { code: "invalid-input" });
      }
      const next = store.set({ folders: body.folders, extensions: body.extensions }, expected as number | undefined);
      request.json(200, { ...next, revision: store.revision(), defaults: DEFAULT_EXTERNAL_READ_POLICY, editable: true });
      return true;
    }
    return false;
  };
}

/** Build the published attachment preparation seam. `filesFor` selects the
 *  local or remote FileService per project so `_inbox/*` materialization
 *  reads and writes through the same store the routes use. */
export function createAttachmentSourceService(
  filesFor: (projectId: string | null) => Promise<FileService>,
  /** The project's own root, where `_inbox/*` is staged; absent disables `stage`. */
  projectRoot?: (projectId: string) => Promise<string>,
): AttachmentSourceService {
  return {
    ...(projectRoot ? {
      stage: async ({ projectId, name, bytes }: { projectId: string; name: string; bytes: Uint8Array }) => {
        if (bytes.length > MAX_RAW_BYTES) {
          throw Object.assign(new Error("attachment is too large"), { code: "invalid-input" });
        }
        const fs = await filesFor(projectId);
        const rel = `${INBOX_PREFIX}${randomUUID()}-${inboxFileName(name)}`;
        await fs.writeBytes(await projectRoot(projectId), rel, bytes);
        return { path: rel, size: bytes.length };
      },
    } : {}),
    maxBytes: MAX_RAW_BYTES,
    stat: async (root, rel, projectId) => {
      const fs = await filesFor(projectId ?? null);
      const st = await fs.stat(root, rel);
      return { kind: st.kind, size: st.size };
    },
    materialize: async ({ projectId, projectRoot, execRoot, rel, toRel = rel }) => {
      const fs = await filesFor(projectId);
      if (toRel === rel && path.resolve(execRoot) === path.resolve(projectRoot)) {
        // Main workspace: the staged file already sits at the execution root.
        const st = await fs.stat(projectRoot, rel);
        if (st.kind !== "file") {
          throw Object.assign(new Error("staged attachment is not a file"), {
            code: "invalid-input",
          });
        }
        return { kind: "file", size: st.size };
      }
      // Linked worktree or remote host: copy the staged file into the
      // execution root so downstream worktree-relative resolution just works.
      // Disk to disk, any size: nothing passes through memory.
      const source = await fs.stat(projectRoot, rel);
      if (source.kind !== "file") {
        throw Object.assign(new Error("staged attachment is not a file"), { code: "invalid-input" });
      }
      await fs.copy(projectRoot, rel, execRoot, toRel);
      const st = await fs.stat(execRoot, toRel);
      return { kind: "file", size: st.size };
    },
    read: async (root, rel, projectId) => {
      const fs = await filesFor(projectId ?? null);
      // `readRaw` applies the same root confinement and MAX_RAW_BYTES cap as
      // every other attachment read.
      return (await fs.readRaw(root, rel)).data;
    },
  };
}

/** Build the session-media preservation seam. Reads one session's canonical
 *  events to learn which media it references, then copies the missing ones
 *  between two checkouts through the same local/remote FileService the routes
 *  use. The released worktree is always local (managed Git checkouts are not
 *  remote), but routing through `filesFor` keeps a remote project coherent. */
export function createSessionMediaService(
  filesFor: (projectId: string | null) => Promise<FileService>,
  readEvents: (sessionId: string) => Promise<SessionEvent[]>,
): SessionMediaService {
  return {
    preserve: async ({ sessionIds, projectId, sourceRoot, destinationRoot, ignored }) => {
      const empty: PreserveSessionMediaResult = { copied: [], skipped: [], missing: [], notIgnored: [] };
      if (path.resolve(sourceRoot) === path.resolve(destinationRoot)) return empty;
      const fs = await filesFor(projectId);
      const events: SessionEvent[] = [];
      for (const sessionId of sessionIds) events.push(...await readEvents(sessionId));
      // What the agent made for its reader, any type: the shelf lists it.
      const made = new Map<string, string[]>();
      for (const sessionId of sessionIds) {
        const own = artifactCandidates(events.filter((event) => event.sessionId === sessionId), [sourceRoot, destinationRoot])
          .filter((candidate) => candidate.from === "agent").map((candidate) => candidate.path);
        for (const rel of new Set(own)) made.set(rel, [...made.get(rel) ?? [], ownInboxName(sessionId, rel)]);
      }
      const paths = [...new Set([...referencedSessionMediaPaths(events), ...made.keys()])];
      if (paths.length === 0) return empty;
      // A `from=` data file is rendered as rows, so the images it names live
      // in the chat too. Read it from the released checkout (the only place an
      // ignored data file exists) and add the bounded top-level image fields.
      const seen = new Set(paths);
      for (const rel of [...paths]) {
        const format = dataFileFormat(rel);
        if (!format) continue;
        try {
          const raw = await fs.readRaw(sourceRoot, rel);
          if (raw.data.byteLength > MAX_SESSION_DATA_FILE_BYTES) continue;
          for (const inner of mediaPathsInDataFile(new TextDecoder().decode(raw.data), format)) {
            if (seen.has(inner)) continue;
            seen.add(inner);
            paths.push(inner);
          }
        } catch { /* absent data file: nothing to enumerate */ }
      }
      const exists = async (root: string, rel: string): Promise<boolean> => {
        try {
          return (await fs.stat(root, rel)).kind === "file";
        } catch {
          return false;
        }
      };
      return preserveSessionMedia({
        paths,
        sourceRoot,
        destinationRoot,
        exists,
        copy: (rel, as = rel) => fs.copy(sourceRoot, rel, destinationRoot, as),
        ownNames: (rel) => rel.startsWith(INBOX_PREFIX) ? made.get(rel) ?? [] : [],
        ...(ignored ? { ignored } : {}),
      });
    },
  };
}

/** One plain, visible path segment: never hidden, never a way elsewhere. */
const ONE_SEGMENT = /^(?!\.)[^/\\\0]+$/;

/** The name inside its folder of one of a people-room chat's own files, which
 *  the chat names `_inbox/<sessionId>/<name>`. */
const chatAttachmentName = (sessionId: string, rel: string): string | undefined => {
  const folder = `${INBOX_PREFIX}${sessionId}/`;
  const name = rel.startsWith(folder) ? rel.slice(folder.length) : "";
  return ONE_SEGMENT.test(name) ? name : undefined;
};

/** The name an upload for a room chat is stored under, whether the sender named
 *  the chat's folder or only the file in `_inbox/`. */
const chatUploadName = (sessionId: string, rel: string): string | undefined => {
  const own = chatAttachmentName(sessionId, rel);
  if (own) return own;
  const name = rel.startsWith(INBOX_PREFIX) ? rel.slice(INBOX_PREFIX.length) : "";
  return ONE_SEGMENT.test(name) ? name : undefined;
};

/** The host's `people-room.files` service: the folder of ONE chat of the Space's
 *  people room that the caller can open, `undefined` for everything else. The
 *  room's `Project.path` is no folder, so this is all this package has of it. */
export interface PeopleRoomFiles {
  chatFolder(space: SpaceContext, sessionId: string): Promise<string | undefined>;
}

const unknownProject = (): Error => Object.assign(new Error("unknown project"), { code: "not-found" });

export function workspaceRoutes(deps: {
  projects: ProjectService;
  files: FileService;
  sessions: SessionService;
  ssh?: SshTransportService;
  externalReads?: () => ExternalReadPolicy;
  /** Resolved per request; without it the people room has no attachments. */
  peopleRoomFiles?: () => PeopleRoomFiles | undefined;
}): RouteHandler {
  const filesFor = makeFilesFor(deps);

  const projectRootOf = async (projectId: string | null): Promise<string> => {
    if (!projectId) {
      throw Object.assign(new Error("projectId required"), { code: "invalid-path" });
    }
    const project = await deps.projects.get(projectId);
    if (!project) throw Object.assign(new Error("unknown project"), { code: "not-found" });
    return project.path;
  };

  const rootOf = async (
    projectId: string | null,
    sessionId?: string | null,
    repositoryId?: string | null,
  ): Promise<string> => {
    if (!projectId) {
      throw Object.assign(new Error("projectId required"), { code: "invalid-path" });
    }
    const project = await deps.projects.get(projectId);
    if (!project) throw Object.assign(new Error("unknown project"), { code: "not-found" });
    if (!sessionId && !repositoryId) return project.path;
    const session = sessionId ? await deps.sessions.snapshot(sessionId) : null;
    if (session && session.projectId !== projectId) {
      throw Object.assign(new Error("session does not belong to this project"), {
        code: "invalid-input",
      });
    }
    if (!repositoryId) {
      return session ? workspaceExecutionPath(project, session) : project.path;
    }
    // The Project's own folder, after the session was proven to belong to it.
    if (repositoryId === PROJECT_ROOT_FOLDER_ID) return project.path;
    const context = resolveWorkspaceContext(project, session);
    const repository = workspaceRepository(context, repositoryId);
    if (repository.state === "missing") {
      throw Object.assign(new Error("repository checkout is missing"), { code: "not-found" });
    }
    return repository.path;
  };

  /** Legacy `_inbox/*` staging is project-root-scoped: omitted and canonical
   *  primary selectors share one stable home; secondary repositories use their
   *  validated checkout. Path-jail checks are unchanged (FileService
   *  enforces). */
  const rootFor = async (
    projectId: string | null,
    sessionId: string | null | undefined,
    relPath: string,
    repositoryId?: string | null,
  ): Promise<string> => {
    if (!relPath.startsWith(INBOX_PREFIX)) return rootOf(projectId, sessionId, repositoryId);
    // `_inbox/*` has one resource identity (`repositoryId ?? "primary"`) in
    // the editor/pane stores. Keep an explicit canonical primary selection on
    // the same project-root staging area as the omitted selector; otherwise a
    // session worktree would make the same attachment locator resolve to two
    // different files. Secondary repositories retain their own roots.
    const selectedRoot = await rootOf(projectId, sessionId, repositoryId);
    if (!repositoryId) return projectRootOf(projectId);
    const project = await deps.projects.get(projectId ?? "");
    if (!project) throw Object.assign(new Error("unknown project"), { code: "not-found" });
    const projectContext = resolveWorkspaceContext(project, null);
    const primaryId = project.primaryRepositoryId
      ?? projectContext.repositories.find((repository) => repository.path === project.path)?.repositoryId
      ?? (projectContext.repositories.length === 1 ? projectContext.repositories[0]!.repositoryId : undefined);
    return repositoryId === primaryId ? project.path : selectedRoot;
  };

  /** The people room's one use of files: a chat there shows and adds its own
   *  attachments. Every use names a chat the caller can open, and works only
   *  inside that chat's folder. `undefined` for every other project. */
  const peopleRoomChat = async (
    space: () => SpaceContext,
    projectId: string,
    sessionId: string,
    repositoryId: string,
  ): Promise<{ root: string; sessionId: string } | undefined> => {
    const project = projectId ? await deps.projects.get(projectId) : undefined;
    if (!project?.people) return undefined;
    const root = sessionId && !repositoryId
      ? await deps.peopleRoomFiles?.()?.chatFolder(space(), sessionId)
      : undefined;
    // A chat the caller can't open answers like a missing project.
    if (!root) throw unknownProject();
    return { root, sessionId };
  };
  /** An upload into the people room only ever adds a file. */
  const refuseReplacing = async (fs: FileService, root: string, rel: string): Promise<void> => {
    const found = await fs.stat(root, rel).then(() => true, (cause: unknown) => {
      if ((cause as { code?: unknown } | null)?.code === "not-found") return false;
      throw cause;
    });
    if (found) throw Object.assign(new Error("this attachment already exists"), { code: "conflict" });
  };

  return async (request) => {
    const { path, method, url, body, json, req, res } = request;
    if (!path.startsWith("/api/files")) return false;
    const query = (key: string) => url.searchParams.get(key);
    // A private chat's attachments live here too: they open by name from their
    // chat and are never listed for whoever else can open the project.
    if ((path === "/api/files/tree" || path === "/api/files/list" || path === "/api/files/archive") && isInboxPath(query("path") ?? "")) {
      json(404, { error: "not-found", message: "path not found" });
      return true;
    }
    const rootOfQuery = () => rootOf(query("projectId"), query("sessionId"), query("repositoryId"));
    const rootOfBody = (input: Record<string, unknown>) =>
      rootOf(
        String(input.projectId ?? ""),
        input.sessionId ? String(input.sessionId) : undefined,
        input.repositoryId ? String(input.repositoryId) : undefined,
      );
    const rootForQuery = () =>
      rootFor(query("projectId"), query("sessionId"), query("path") ?? "", query("repositoryId"));
    const roomChatOfBody = (input: Record<string, unknown>) => peopleRoomChat(
      () => request.space, String(input.projectId ?? ""), String(input.sessionId ?? ""), String(input.repositoryId ?? ""),
    );
    /** Where `raw` and `stat` read, and the path inside that root. In the
     *  people room only the named chat's own files exist: `missing` is the
     *  answer for any other path, exactly the one a file that is not there
     *  gets. */
    const readTargetOfQuery = async (): Promise<{ root: string; rel: string } | { missing: Error }> => {
      const rel = query("path") ?? "";
      const chat = await peopleRoomChat(
        () => request.space, query("projectId") ?? "", query("sessionId") ?? "", query("repositoryId") ?? "",
      );
      if (!chat) {
        const root = await rootForQuery();
        // What a chat's own agent left in `_inbox` is read from its chat only.
        const sessionId = query("sessionId");
        if (rel.startsWith(INBOX_PREFIX) && sessionId && !query("repositoryId")) {
          const file = await findInboxFile(await filesFor(query("projectId")), await rootOfQuery(), root, sessionId, rel);
          if (file) return { root: file.root, rel: file.path };
        }
        return { root, rel };
      }
      const name = chatAttachmentName(chat.sessionId, rel);
      // A chat with no upload yet has no folder at all.
      const stored = name !== undefined
        && await lstat(joinPath(chat.root, name)).then(() => true, () => false);
      return stored ? { root: chat.root, rel: name } : { missing: notFound(rel) };
    };
    /** The chat's folder and the file's name in it for an upload into the
     *  people room; its first upload makes the folder. */
    const roomUpload = async (
      chat: { root: string; sessionId: string }, input: Record<string, unknown>,
    ): Promise<{ name: string; path: string }> => {
      const name = chatUploadName(chat.sessionId, String(input.path ?? ""));
      if (!name) throw unknownProject();
      await mkdir(chat.root, { recursive: true });
      return { name, path: `${INBOX_PREFIX}${chat.sessionId}/${name}` };
    };
    const rootForBody = (input: Record<string, unknown>) =>
      rootFor(
        String(input.projectId ?? ""),
        input.sessionId ? String(input.sessionId) : undefined,
        String(input.path ?? ""),
        input.repositoryId ? String(input.repositoryId) : undefined,
      );
    if (path === "/api/files/stat" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      const target = await readTargetOfQuery();
      try {
        if ("missing" in target) throw target.missing;
        // The answer names the path as asked, wherever it was read.
        json(200, { ...await fs.stat(target.root, target.rel), path: query("path") ?? "" });
      } catch (cause) {
        // Polling clients can ask for absence as data instead of producing an
        // expected 404 in the browser console. Keep the default stat contract
        // unchanged for every other caller.
        if (
          query("optional") === "true"
          && cause !== null
          && typeof cause === "object"
          && "code" in cause
          && cause.code === "not-found"
        ) {
          json(200, null);
          return true;
        }
        throw cause;
      }
      return true;
    }
    if (path === "/api/files/raw" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      const target = await readTargetOfQuery();
      if ("missing" in target) throw target.missing;
      const raw = await fs.readRaw(target.root, target.rel);
      // `download=1` is an explicit save request (Files' Download action):
      // the browser must not render the bytes in place, whatever the type.
      const inline = query("download") !== "1" && (raw.mime.startsWith("image/")
        || raw.mime.startsWith("audio/")
        || raw.mime.startsWith("video/")
        || raw.mime === "application/pdf"
        || raw.mime.startsWith("text/")
        || raw.mime === "application/json"
        || raw.mime === "application/javascript"
        || raw.mime === "application/xml"
        || raw.mime === "application/octet-stream");
      const data = Buffer.from(raw.data);
      const etag = raw.revision ? `"${raw.revision}"` : undefined;
      const headers = {
        "content-type": raw.mime,
        "accept-ranges": "bytes",
        "x-content-type-options": "nosniff",
        "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(query("path")?.split(/[\\/]/).pop() ?? "file")}`,
        "cache-control": "no-cache",
        ...(etag ? { etag } : {}),
      };
      // Opening a chat again asks for all its photos again. One round trip
      // answers that instead of megabytes through a phone's relay path.
      if (etag && req.headers["if-none-match"] === etag && !req.headers.range) {
        res.writeHead(304, headers);
        res.end();
        return true;
      }
      // Media players (Safari always) fetch byte ranges to seek and refuse a
      // video served without them. The file is already in memory (bounded by
      // MAX_RAW_BYTES), so a single range is a slice of it.
      const range = byteRange(req.headers.range, data.length);
      if (range === "unsatisfiable") {
        res.writeHead(416, { ...headers, "content-range": `bytes */${data.length}` });
        res.end();
        return true;
      }
      if (range) {
        res.writeHead(206, {
          ...headers,
          "content-length": String(range.end - range.start + 1),
          "content-range": `bytes ${range.start}-${range.end}/${data.length}`,
        });
        res.end(data.subarray(range.start, range.end + 1));
        return true;
      }
      res.writeHead(200, { ...headers, "content-length": String(data.length) });
      res.end(data);
      return true;
    }
    if (path === "/api/files/tree" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      json(200, await fs.tree(await rootOfQuery(), {
        ...(query("path") ? { path: query("path")! } : {}),
        hidden: query("hidden") === "true",
      }));
      return true;
    }
    if (path === "/api/files/list" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      json(200, await fs.list(await rootOfQuery(), {
        ...(query("path") ? { path: query("path")! } : {}),
        hidden: query("hidden") === "true",
        ...(query("limit") ? { limit: Number(query("limit")) } : {}),
      }));
      return true;
    }
    if (path === "/api/files/archive" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      const root = await rootOfQuery();
      const plan = await planArchive(fs, root, query("path") ?? "", {
        hidden: query("hidden") === "true",
        skipIgnored: query("ignored") === "skip",
      });
      // `check=1` is the preflight: the browser learns size and refusals as
      // data before it navigates to a download it cannot show errors for.
      if (query("check") === "1") {
        json(200, { name: plan.name, files: plan.files.length, bytes: plan.bytes, refusal: plan.refusal });
        return true;
      }
      if (plan.refusal) {
        json(plan.refusal.reason === "empty" ? 404 : 413, { error: `archive refused: ${plan.refusal.reason}`, refusal: plan.refusal });
        return true;
      }
      res.writeHead(200, {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`${plan.name}.zip`)}`,
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      });
      try {
        await writeArchive(fs, root, plan, (chunk) => new Promise<void>((resolve, reject) => {
          if (res.destroyed) { reject(new Error("download aborted")); return; }
          if (res.write(chunk)) resolve();
          else res.once("drain", resolve);
        }));
        res.end();
      } catch {
        // Headers are gone: a cut connection is the only honest signal left,
        // so the browser reports a failed download instead of a corrupt zip.
        res.destroy();
      }
      return true;
    }
    if (path === "/api/files/read" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      json(200, await fs.read(await rootOfQuery(), query("path") ?? "", {
        editable: query("editable") === "true",
      }));
      return true;
    }
    if (path === "/api/files/write" && method === "POST") {
      const input = await body();
      const fs = await filesFor(String(input.projectId ?? ""));
      const result = await fs.write(
        await rootOfBody(input),
        String(input.path ?? ""),
        String(input.content ?? ""),
        {
          ...(typeof input.baseRevision === "string"
            ? { baseRevision: input.baseRevision }
            : {}),
        },
      );
      json(200, { ok: true, revision: result.revision });
      return true;
    }
    if (path === "/api/files/upload" && method === "POST") {
      const input = await body();
      const fs = await filesFor(String(input.projectId ?? ""));
      const chat = await roomChatOfBody(input);
      const data = Buffer.from(String(input.base64 ?? ""), "base64");
      if (!chat) {
        await fs.writeBytes(await rootForBody(input), String(input.path ?? ""), data);
        json(200, { ok: true });
        return true;
      }
      const target = await roomUpload(chat, input);
      await oneUploadAtATime(`${chat.root}\0${target.name}`, async () => {
        await refuseReplacing(fs, chat.root, target.name);
        await fs.writeBytes(chat.root, target.name, data);
      });
      json(200, { ok: true, path: target.path });
      return true;
    }
    if (path === "/api/files/upload-part" && method === "POST") {
      // A file of any size, in pieces: each request stays a bounded JSON body
      // (a paired phone's body is parsed before any route runs).
      const input = await body();
      const offset = Number(input.offset);
      const total = Number(input.total);
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || offset > total) {
        throw Object.assign(new Error("upload offset and total must be whole byte counts"), { code: "invalid-input" });
      }
      const data = Buffer.from(String(input.base64 ?? ""), "base64");
      if (offset + data.length > total || (data.length === 0 && offset !== total)) {
        throw Object.assign(new Error("upload piece does not fit the declared size"), { code: "invalid-input" });
      }
      const fs = await filesFor(String(input.projectId ?? ""));
      const chat = await roomChatOfBody(input);
      const target = chat ? await roomUpload(chat, input) : undefined;
      const rel = target?.name ?? String(input.path ?? "");
      const root = chat?.root ?? await rootForBody(input);
      const stored = await oneUploadAtATime(`${root}\0${rel}`, async () => {
        // In the room a first piece, or one whose staged copy would move over a
        // file, is refused. A repeat of the piece that completed the file has
        // no staged copy left and writes nothing.
        if (chat && (offset === 0 || await fs.stat(root, uploadStagingPath(rel)).then(() => true, () => false))) {
          await refuseReplacing(fs, root, rel);
        }
        return fs.writeBytesPart(root, rel, { offset, total, data });
      });
      json(200, { ok: true, ...stored, ...(target ? { path: target.path } : {}) });
      return true;
    }
    if (path === "/api/files/upload-local" && method === "POST") {
      // The desktop app on the server's own computer attaches a file by its
      // path: nothing is sent. Only the server owner, only straight from this
      // computer (not through Link or a proxy), and only into `_inbox/`.
      const ingress = request.ingress;
      if (ingress.kind !== "public-http" || !ingress.loopback || ingress.proxied || !hasInstanceOwnerAuthority(request)) {
        throw Object.assign(new Error("only the server owner on this computer can attach a file by its path"), { code: "forbidden" });
      }
      const input = await body();
      const rel = String(input.path ?? "");
      if (!rel.startsWith(INBOX_PREFIX)) {
        throw Object.assign(new Error("a file is attached by path only into _inbox/"), { code: "invalid-input" });
      }
      const size = Number(input.size);
      const mtimeMs = input.lastModified === undefined ? undefined : Number(input.lastModified);
      if (!Number.isSafeInteger(size) || size < 0 || (mtimeMs !== undefined && !Number.isFinite(mtimeMs))) {
        throw Object.assign(new Error("size and lastModified must be numbers"), { code: "invalid-input" });
      }
      const fs = await filesFor(String(input.projectId ?? ""));
      if (!fs.placeLocalFile) {
        throw Object.assign(new Error("this project's files are on another computer"), { code: "unsupported" });
      }
      const placed = await fs.placeLocalFile(await rootForBody(input), rel, String(input.source ?? ""), {
        size,
        ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      });
      json(200, { ok: true, size: placed.size });
      return true;
    }
    if (path === "/api/files/mkdir" && method === "POST") {
      const input = await body();
      const fs = await filesFor(String(input.projectId ?? ""));
      await fs.mkdir(await rootOfBody(input), String(input.path ?? ""));
      json(200, { ok: true });
      return true;
    }
    if (path === "/api/files/delete" && method === "POST") {
      const input = await body();
      const fs = await filesFor(String(input.projectId ?? ""));
      // `_inbox/*` cleanup must target the same project-root home the upload used.
      await fs.remove(await rootForBody(input), String(input.path ?? ""));
      json(200, { ok: true });
      return true;
    }
    if (path === "/api/files/rename" && method === "POST") {
      const input = await body();
      const fs = await filesFor(String(input.projectId ?? ""));
      await fs.rename(
        await rootOfBody(input),
        String(input.from ?? ""),
        String(input.to ?? ""),
      );
      json(200, { ok: true });
      return true;
    }
    if (path === "/api/files/search" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      json(200, await fs.searchScored(
        await rootOfQuery(),
        query("q") ?? "",
        {
          limit: Number(query("limit") ?? 50),
          includeDirs: query("includeDirs") === "true",
        },
      ));
      return true;
    }
    if (path === "/api/files/search-content" && method === "GET") {
      const fs = await filesFor(query("projectId"));
      const parseGlobs = (key: string): string[] | undefined => {
        const raw = query(key);
        if (!raw) return undefined;
        return raw.split(",").map((value) => value.trim()).filter(Boolean).slice(0, 16);
      };
      json(200, await fs.searchContent(
        await rootOfQuery(),
        query("q") ?? "",
        {
          limit: Number(query("limit") ?? 50),
          include: parseGlobs("include"),
          exclude: parseGlobs("exclude"),
        },
      ));
      return true;
    }
    return false;
  };
}

export const FILES_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: ["files"],
  http: [
    { methods: ["GET"], path: "/api/files/stat", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/raw", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/tree", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/list", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/archive", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/read", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/search", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    { methods: ["GET"], path: "/api/files/search-content", capability: REMOTE_CAPABILITY.filesRead, mutation: false },
    // Edit-tool calls are session history, so reading them needs session read.
    { methods: ["GET"], path: SESSION_EDITS_PATH, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    { methods: ["GET"], path: SESSION_ARTIFACTS_PATH, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    { methods: ["POST"], path: "/api/files/write", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
    { methods: ["POST"], path: "/api/files/upload", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
    // No rule for /api/files/upload-local: a paired device never names a
    // path on the server's disk.
    { methods: ["POST"], path: "/api/files/upload-part", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
    { methods: ["POST"], path: "/api/files/mkdir", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
    { methods: ["POST"], path: "/api/files/delete", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
    { methods: ["POST"], path: "/api/files/rename", capability: REMOTE_CAPABILITY.filesWrite, mutation: true },
  ],
};

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const externalReads = createExternalReadStore(packageDataDir(host));
  const files = createFileService({ externalReads: externalReads.get, ...(host.storageDir ? { sealedRoots: () => [host.storageDir] } : {}) });
  host.services.provide(serverServiceKey<FileService>("files"), files);
  /** SSH transport binds late; resolve it per call so `materialize` reads and
   *  writes a remote project through the same remote FileService the routes use. */
  const attachmentFilesFor = (projectId: string | null): Promise<FileService> => {
    const ssh = host.services.get(serverServiceKey<SshTransportService>("ssh")) ?? undefined;
    return makeFilesFor({ projects: host.projects, files, externalReads: externalReads.get, ...(ssh ? { ssh } : {}) })(projectId);
  };
  host.services.provide(
    serverServiceKey<AttachmentSourceService>("files.attachments"),
    createAttachmentSourceService(attachmentFilesFor, async (projectId) => {
      const project = await host.projects.get(projectId);
      if (!project) throw Object.assign(new Error("unknown project"), { code: "not-found" });
      return project.path;
    }),
  );
  host.services.provide(
    serverServiceKey<SessionMediaService>("files.session-media"),
    createSessionMediaService(attachmentFilesFor, (sessionId) => host.sessions.events(sessionId)),
  );
  host.services.provide(
    serverServiceKey<WorkspaceInstructionSourceService>("files.workspace-instructions"),
    createWorkspaceInstructionSource({
      projects: host.projects,
      localFiles: files,
      remoteHost: (connectionId) =>
        host.services.get(serverServiceKey<SshTransportService>("ssh"))?.host(connectionId),
    }),
  );
  let routes: RouteHandler | null = null;
  let registrations: Disposable[] | undefined;
  return {
    remoteAccess: FILES_REMOTE_ACCESS,
    settings: settingsPage,
    routes: async (request) => routes ? routes(request) : false,
    onEnable() {
      if (registrations) return;
      void host.projects.list()
        .then((projects) => ignoreExistingInboxes(projects, files))
        .catch((error: unknown) => console.warn("[polyth] existing _inbox folders were not checked", error));
      const fileRoutes = workspaceRoutes({
        projects: host.projects,
        sessions: host.sessions,
        files,
        externalReads: externalReads.get,
        peopleRoomFiles: () => host.services.get(serverServiceKey<PeopleRoomFiles>("people-room.files")) ?? undefined,
        ...(host.services.get(serverServiceKey<SshTransportService>("ssh"))
          ? { ssh: host.services.get(serverServiceKey<SshTransportService>("ssh"))! }
          : {}),
      });
      const aiRoutes = inlineAiRoutes(host, {
        projects: host.projects,
        sessions: host.sessions,
      });
      const editRoutes = sessionEditsRoute({ forSpace: (space) => host.forSpace(space), store: host.store });
      const artifactRoutes = sessionArtifactsRoute({
        forSpace: (space) => host.forSpace(space), store: host.store, filesFor: attachmentFilesFor,
      });
      const policyRoutes = externalReadsRoute(externalReads);
      routes ??= async (request) => {
        if (await policyRoutes(request)) return true;
        if (await aiRoutes(request)) return true;
        if (await editRoutes(request)) return true;
        if (await artifactRoutes(request)) return true;
        return fileRoutes(request);
      };
      // `read_file` is how the model pages through an oversized tool result.
      // The capability registry is resolved here, in the enable hook, never at
      // registration time; the output cache behind it is read per call.
      const capabilities = host.services.get(
        serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
      );
      if (!capabilities) return;
      registrations = [capabilities.register(FILES_PACKAGE_ID, createReadFileAgentTool({
        outputCache: () => host.services.get(serverServiceKey<SessionOutputCache>("session.output-cache")),
      }))];
    },
    async onDisable() {
      for (const registration of registrations?.toReversed() ?? []) await registration.dispose();
      registrations = undefined;
    },
  };
}
