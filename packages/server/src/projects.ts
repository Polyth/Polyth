// JSON-file backed project registry. M1-simple; swap for sqlite projection later.
// Writes are atomic (tmp + rename). A corrupt on-disk file is never overwritten
// with defaults on load — boot with an empty in-memory registry and leave the
// file untouched until a deliberate user write succeeds.
import { execFile } from "node:child_process";
import { scrubInheritedEnv } from "@polyth/kernel/inherited-env";
import { readFileSync, mkdirSync, existsSync, renameSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { atomicWriteSync } from "@polyth/plugins/atomic-write";
import { GIT_BINARY_ENV, resolveExecutable } from "@polyth/kernel/executable";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { PROJECT_PRESENTATION_SETTING_KEYS } from "@polyth/contracts";
import { parseProjectComposition } from "@polyth/contracts/project-composition";
import { createProjectTemplateRegistry, type ProjectTemplateRegistry } from "./projectTemplates.ts";
import type { ProjectRepository } from "@polyth/contracts/workspace";
import type {
  JsonValue,
  Project,
  ProjectPatch,
  ProjectComposition,
  ProjectPresentationSettingsDto,
  ProjectRemote,
  ProjectService,
  SpaceContext,
} from "@polyth/contracts";

interface PackageWorkspaceMarker {
  kind: "package-workspace";
  packageId: string;
}

type StoredProject = Project & {
  internal?: PackageWorkspaceMarker;
  /** Principal whose personal project this is (`Project.personal`). */
  personalOwner?: string;
  /** Principal whose private room this is (`Project.parentProjectId`). */
  roomOwner?: string;
  /** Principal this owner-only project belongs to when it is neither a
   *  personal project nor a room (a private project template's). Server-only. */
  privateOwner?: string;
  /** Retry key of the request that created this project in the Polyth folder. */
  managedOperation?: string;
  /** The Space's people room (`Project.people`); one per Space. */
  peopleRoom?: true;
  presentation?: StoredProjectPresentationSettings;
  repositoryIdentities?: Record<string, string[]>;
};

interface StoredProjectPresentationSettings {
  revision: number;
  updatedAt: number;
  settings: Record<string, JsonValue>;
}

interface ProjectProvisionInput {
  id: string;
  spaceId: string;
  path: string;
  name?: string;
  createDirectory?: boolean;
  remote?: ProjectRemote;
  /** Provision `ownerId`'s personal project (local, directory created). */
  personalOwner?: string;
  /** Provision `owner`'s private room in `parentId` (local, directory created). */
  room?: { owner: string; parentId: string };
  /** Provision an owner-only project of `ownerId` that is neither personal nor a room. */
  privateOwner?: string;
  composition?: ProjectComposition;
  /** A project in the Polyth folder; see `managedOperationKey`. */
  managedOperation?: string;
  /** Provision the Space's people room (local, directory created). */
  people?: true;
}

/** Project registry with tenancy. `ProjectService` methods on this object are
 *  the UNSCOPED, server-internal view: the runtime pool and session service
 *  resolve a project by id after tenancy was already checked upstream.
 *
 *  Everything that serves a request must go through `forSpace(ctx)`, which
 *  returns a ProjectService that cannot see or touch another Space's rows. */
export interface ProjectRegistry extends ProjectService {
  /** Project templates packages contributed on the server (`host.projectTemplates`). */
  projectTemplates: ProjectTemplateRegistry;
  forSpace(ctx: Pick<SpaceContext, "spaceId">): ProjectService;
  /** `forSpace(ctx).update` for a caller kept to one folder: the root Git
   *  resolves a repository patch's path to is shown to `accept`, which throws
   *  to refuse it, before anything is stored. */
  updateChecked(ctx: Pick<SpaceContext, "spaceId">, id: string, patch: ProjectPatch, accept: (repositoryRoot: string) => void): Promise<Project>;
  /** Canonical provisioning seam. The control plane reserves `id` before this
   * domain write; request-facing code must never accept the id from a client. */
  provision(input: ProjectProvisionInput): Promise<Project>;
  /** Owning Space of a project id, or undefined for unknown / pre-tenancy. */
  spaceOfProject(id: string): string | undefined;
  /** A person's personal project in one Space, if it was provisioned. */
  personalProject(spaceId: string, ownerId: string): Project | undefined;
  /** Any project by id, whoever owns it: server work only. */
  projectById(id: string): Project | undefined;
  /** A person's private room in one project, if it was provisioned. */
  privateRoom(spaceId: string, parentId: string, ownerId: string): Project | undefined;
  /** The project a room belongs to; undefined for anything else. */
  parentOfRoom(id: string): string | undefined;
  /** A Space's people room, if it was provisioned. */
  peopleProject(spaceId: string): Project | undefined;
  /** Whether this id is some Space's people room. Cheap: read per chat. */
  isPeopleRoom(id: string): boolean;
  /** The real folder of a Space's people room: the ONLY way to it, since
   *  every `Project` of the room carries a file as its `path`
   *  (`PEOPLE_ROOM_NO_WORKSPACE`). For the core code that keeps a room chat's
   *  own files; never hand the result to a package or a request. */
  peopleRoomFolder(spaceId: string): string | undefined;
  /** Every room and personal project one person owns, in any Space. Used when
   *  their account goes. */
  privateProjectsOwnedBy(ownerId: string): Project[];
  /** The projects made from one template, each with the person a private one
   *  belongs to. Answers only the package that holds the template (anyone else
   *  gets nothing), and is never returned to a request. */
  projectsOfTemplate(templateId: string, ownerPackageId: string): Array<{ id: string; spaceId: string; ownerUserId?: string }>;
  /** Whether a local path lies in the server's own data. Only server-made
   *  folders live there: registered by hand it would open every person's chats
   *  and notes through the file views. */
  holdsServerData(path: string): boolean;
  /** Whether a local path lies in personal-project storage, which only
   *  `provision({ personalOwner })` may register. Existence never matters. */
  reservedForPersonal(path: string): boolean;
  /** The project an earlier request with this retry key created in one Space. */
  managedProject(spaceId: string, managedOperation: string): Project | undefined;
  /** Whether any project in any Space is registered at this local path. */
  localPathRegistered(path: string): boolean;
  /** Boot migration: stamp ownerless projects with the default Space. */
  adoptIntoSpace(spaceId: string): number;
  /** Boot migration for renamed packages (`polyth.formerIds`): a project's
   *  include/exclude choice saved under a former id moves to the current id,
   *  unless the project already has a choice for it. Returns the projects
   *  changed. Package workspaces keep their recorded package id. */
  renamePackageChoices(renames: ReadonlyArray<{ id: string; formerIds: readonly string[] }>): number;
  /**
   * Server/package-system seam. Package workspaces are persisted runtime
   * anchors: `get()` can resolve them for sessions/runtimes, while `list()`
   * deliberately never exposes them as user projects.
   */
  ensurePackageWorkspace(input: {
    spaceId: string;
    packageId: string;
    path: string;
  }): Promise<Project>;
}

const MAX_PROJECT_ICON_BYTES = 512 * 1024;
/** Tells the personal project apart once real projects sit beside it. */
const PERSONAL_PROJECT_ICON = "/assets/project-icons/user.svg";
const IMAGE_ICON = /^data:(image\/(?:png|svg\+xml|x-icon|vnd\.microsoft\.icon))(?:;charset=utf-8)?;base64,([A-Za-z0-9+/]+={0,2})$/i;
const PROJECT_ICON_PATH = /^\/assets\/project-icons\/[a-z0-9]+(?:-[a-z0-9]+)*\.svg$/;
const HARNESS_ID = /^[a-z][a-z0-9-]*$/;
const PACKAGE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CANONICAL_PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
const MAX_PROJECT_PRESENTATION_BYTES = 256 * 1024;
const PROJECT_PRESENTATION_KEYS = new Set<string>(PROJECT_PRESENTATION_SETTING_KEYS);
const MAX_PROJECT_REPOSITORIES = 32;
const MAX_PROJECT_GREETING = 160;
const MAX_REPOSITORY_ALIAS_LENGTH = 80;

function invalidRepository(message: string, code: string = "invalid-input"): Error {
  return Object.assign(new Error(message), { code });
}

function repositoryAlias(value: unknown, fallback: string): string {
  if (value === undefined) return fallback.slice(0, MAX_REPOSITORY_ALIAS_LENGTH);
  if (typeof value !== "string") throw invalidRepository("repository alias must be text");
  const alias = value.trim();
  if (!alias || alias.length > MAX_REPOSITORY_ALIAS_LENGTH) {
    throw invalidRepository(`repository alias required (≤${MAX_REPOSITORY_ALIAS_LENGTH} chars)`);
  }
  return alias;
}

function existingRepositoryRows(project: Project): ProjectRepository[] {
  if (project.repositories === undefined) {
    return [{ id: "primary", alias: project.name, path: project.path }];
  }
  if (!Array.isArray(project.repositories) || project.repositories.length === 0) {
    throw invalidRepository("project repositories must be a non-empty list");
  }
  const ids = new Set<string>();
  const paths = new Set<string>();
  return project.repositories.map((repository, index) => {
    if (!repository || typeof repository !== "object"
      || typeof repository.id !== "string" || !repository.id
      || typeof repository.alias !== "string" || !repository.alias
      || typeof repository.path !== "string" || !repository.path) {
      throw invalidRepository(`project repository ${index} is invalid`);
    }
    if (ids.has(repository.id)) throw invalidRepository(`duplicate project repository id: ${repository.id}`);
    if (paths.has(repository.path)) throw invalidRepository(`duplicate project repository path: ${repository.path}`);
    ids.add(repository.id);
    paths.add(repository.path);
    return { id: repository.id, alias: repository.alias, path: repository.path };
  });
}

function canonicalExistingPath(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

/** macOS and Windows volumes ignore letter case by default, and `realpathSync`
 *  keeps the caller's spelling (a missing path is not resolved at all), so a
 *  guard comparing path text folds case there: `<data>/Spaces/x/PERSONAL/…`
 *  names the same folder as `<data>/spaces/x/personal/…`. Folding on a
 *  case-sensitive volume of those systems only refuses more, never less. */
const CASE_INSENSITIVE_PATHS = process.platform === "darwin" || process.platform === "win32";

/** The path of `candidate` inside `root` ("" for the root itself), or
 *  undefined when it lies outside. With `caseInsensitive` the returned
 *  relative path is lower-cased. */
function pathWithinRoot(root: string, candidate: string, caseInsensitive = CASE_INSENSITIVE_PATHS): string | undefined {
  const rel = caseInsensitive
    ? relative(root.toLowerCase(), candidate.toLowerCase())
    : relative(root, candidate);
  return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel;
}

function primaryRepositoryId(project: Project, rows: readonly ProjectRepository[]): string {
  if (project.primaryRepositoryId !== undefined) {
    if (!rows.some((repository) => repository.id === project.primaryRepositoryId)) {
      throw invalidRepository("primary repository is not part of the project");
    }
    return project.primaryRepositoryId;
  }
  const matchingRoot = rows.filter((repository) => canonicalExistingPath(repository.path) === canonicalExistingPath(project.path));
  if (matchingRoot.length === 1) return matchingRoot[0]!.id;
  if (rows.length === 1) return rows[0]!.id;
  throw invalidRepository("project has no unambiguous primary repository");
}

function canonicalDirectory(path: unknown): string {
  if (typeof path !== "string" || !path.trim()) throw invalidRepository("repository path must be a non-empty path");
  let canonical: string;
  try { canonical = realpathSync(path); } catch { throw invalidRepository(`repository path does not exist: ${path}`, "invalid-path"); }
  try {
    if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
  } catch {
    throw invalidRepository(`repository path must be a local directory: ${path}`, "invalid-path");
  }
  return canonical;
}

function gitRepositoryRoot(path: string): Promise<string> {
  return new Promise((resolveRoot, reject) => {
    execFile(resolveExecutable("git", { overrideEnv: GIT_BINARY_ENV }), ["-C", path, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      env: { ...scrubInheritedEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    }, (error, stdout) => {
      if (error || !String(stdout).trim()) {
        reject(invalidRepository("repository path must be a local Git repository"));
        return;
      }
      try {
        resolveRoot(realpathSync(String(stdout).trim()));
      } catch {
        reject(invalidRepository("Git repository root could not be resolved", "invalid-path"));
      }
    });
  });
}

/** Only opaque fingerprints are persisted. Remote URLs (including embedded
 * credentials) never enter a projected Project, error, or diagnostic. */
async function repositoryIdentity(root: string): Promise<string[]> {
  const run = (args: string[]) => new Promise<string>((done) => {
    execFile(resolveExecutable("git", { overrideEnv: GIT_BINARY_ENV }), ["-C", root, ...args], { encoding: "utf8", timeout: 10_000, maxBuffer: 128 * 1024, windowsHide: true,
      env: { ...scrubInheritedEnv(), GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } },
    (error, stdout) => done(error ? "" : String(stdout)));
  });
  const [roots, remotes] = await Promise.all([
    run(["rev-list", "--max-parents=0", "--all"]), run(["config", "--get-regexp", "^remote\\..*\\.url$"]),
  ]);
  const values = roots.split(/\s+/).filter((value) => /^[a-f0-9]{40,64}$/.test(value)).map((value) => `commit:${value}`);
  for (const line of remotes.split("\n")) {
    const raw = line.replace(/^\S+\s+/, "").trim();
    if (!raw) continue;
    let safe: string;
    try {
      const url = new URL(raw); url.username = ""; url.password = ""; url.search = ""; url.hash = "";
      safe = url.toString();
    } catch { safe = raw.replace(/^[^@/]+@/, ""); }
    values.push(`remote:${safe}`);
  }
  return [...new Set(values)].slice(0, 64).map((value) => createHash("sha256").update(value).digest("hex"));
}

const emptyPresentationSettings = (): ProjectPresentationSettingsDto => ({
  revision: 0,
  updatedAt: 0,
  settings: {},
});

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

function presentationDto(value: unknown): ProjectPresentationSettingsDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) return emptyPresentationSettings();
  const stored = value as Partial<StoredProjectPresentationSettings>;
  const revision = stored.revision;
  const updatedAt = stored.updatedAt;
  if (typeof revision !== "number" || !Number.isFinite(revision)
    || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)
    || !stored.settings || typeof stored.settings !== "object" || Array.isArray(stored.settings)) {
    return emptyPresentationSettings();
  }
  const settings: Partial<Record<typeof PROJECT_PRESENTATION_SETTING_KEYS[number], JsonValue>> = {};
  for (const [key, item] of Object.entries(stored.settings)) {
    if (PROJECT_PRESENTATION_KEYS.has(key) && isJsonValue(item)) {
      settings[key as typeof PROJECT_PRESENTATION_SETTING_KEYS[number]] = item;
    }
  }
  return {
    revision: Math.max(0, Math.trunc(revision)),
    updatedAt: Math.max(0, updatedAt),
    settings,
  };
}

function normalizeIncomingPresentationSettings(value: unknown): Record<string, JsonValue> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("presentation settings must be an object"), { code: "invalid-input" });
  }
  const settings: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!PROJECT_PRESENTATION_KEYS.has(key)) {
      throw Object.assign(new Error(`unknown presentation setting: ${key}`), { code: "invalid-input" });
    }
    if (!isJsonValue(item)) {
      throw Object.assign(new Error(`presentation setting ${key} is not JSON`), { code: "invalid-input" });
    }
    settings[key] = item;
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(settings);
  } catch {
    throw Object.assign(new Error("presentation settings must be JSON"), { code: "invalid-input" });
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_PROJECT_PRESENTATION_BYTES) {
    throw Object.assign(new Error("presentation settings exceed 256 KiB"), { code: "invalid-input" });
  }
  return settings;
}

/** What `text.replace(/<opener>[\s\S]*?<closer>/gi, "")` does for a literal
 *  closer, in one pass. The regex scans the rest of the text again from every
 *  opener that has no closer, which is quadratic on a run of them; here the
 *  first opener without one ends the search, since no later one can have it. */
function withoutSpans(text: string, opener: RegExp, closer: string): string {
  let out = "";
  let at = 0;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const end = text.indexOf(closer, opener.lastIndex);
    if (end < 0) break;
    out += text.slice(at, match.index);
    at = end + closer.length;
    opener.lastIndex = at;
  }
  return at === 0 ? text : out + text.slice(at);
}

/** `<script …>…</script>` and `<foreignObject …>…</foreignObject>` with their
 *  content, as `/<(script|foreignObject)\b[^>]*>[\s\S]*?<\/\1\s*>/gi` removes
 *  them, in one pass: an element whose closing tag is missing is remembered,
 *  not searched for again from every later opener. */
function withoutPairedElements(text: string): string {
  const opener = /<(script|foreignObject)\b/gi;
  const closers: Record<string, RegExp> = { script: /<\/script\s*>/gi, foreignobject: /<\/foreignObject\s*>/gi };
  const unclosed = new Set<string>();
  let out = "";
  let at = 0;
  let tagEnd = -1;
  for (let match = opener.exec(text); match; match = opener.exec(text)) {
    const name = match[1]!.toLowerCase();
    if (unclosed.has(name)) {
      if (unclosed.size === 2) break;
      continue;
    }
    if (tagEnd < opener.lastIndex) tagEnd = text.indexOf(">", opener.lastIndex);
    if (tagEnd < 0) break;
    const closer = closers[name]!;
    closer.lastIndex = tagEnd + 1;
    if (!closer.exec(text)) {
      unclosed.add(name);
      continue;
    }
    out += text.slice(at, match.index);
    at = closer.lastIndex;
    opener.lastIndex = at;
  }
  return at === 0 ? text : out + text.slice(at);
}

export function sanitizeProjectIconSvg(svg: string): string {
  let clean = svg.replace(/^\uFEFF/, "");
  // Repeat until nothing changes: removing one piece can join its neighbours
  // into a new `<script` or `on\u2026=` ("<scr<script></script>ipt>"). A quoted value
  // that never closes is removed to the end, as a browser would read it.
  for (let previous = ""; previous !== clean;) {
    previous = clean;
    clean = withoutSpans(clean, /<\?xml/gi, "?>");
    clean = withoutSpans(clean, /<!doctype/gi, ">");
    clean = withoutPairedElements(clean);
    clean = clean.replace(/<\/?(?:script|foreignObject)\b[^>]*>?/gi, "");
    clean = clean.replace(/\sxmlns:xlink\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
    clean = clean.replace(/\s(?:xlink:)?href\s*=\s*(?:"(?!#)[^"]*"?|'(?!#)[^']*'?|[^\s"'>#][^\s>]*)/gi, "");
    clean = clean.replace(/\son\w+\s*=\s*(?:"[^"]*"?|'[^']*'?|[^\s"'>]+)/gi, "");
  }
  return clean.trim();
}

export function ensureProjectIconSvgXmlns(svg: string): string {
  if (/\sxmlns\s*=\s*(["'])http:\/\/www\.w3\.org\/2000\/svg\1/i.test(svg)) return svg;
  return svg.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
}

function decodeIncomingSvgDataUrl(icon: string): string | null {
  const base64 = icon.match(/^data:image\/svg\+xml(?:;charset=utf-8)?;base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (base64) {
    const bytes = Buffer.from(base64[1]!, "base64");
    return bytes.length ? bytes.toString("utf8") : null;
  }
  const encoded = icon.match(/^data:image\/svg\+xml(?:;charset=utf-8)?,(.+)$/i);
  if (encoded) {
    try { return decodeURIComponent(encoded[1]!); } catch { return null; }
  }
  return null;
}

export function normalizeIncomingProjectIcon(icon: string): string {
  const svg = decodeIncomingSvgDataUrl(icon);
  if (!svg) return icon;
  if (/<\/?(?:script|foreignObject)\b/i.test(svg) || /\son\w+\s*=/i.test(svg) || /javascript:/i.test(svg)) return icon;
  const clean = ensureProjectIconSvgXmlns(sanitizeProjectIconSvg(svg));
  if (!/<svg[\s>]/i.test(clean)) return icon;
  return `data:image/svg+xml;base64,${Buffer.from(clean).toString("base64")}`;
}

export function validProjectIcon(icon: string): boolean {
  if (PROJECT_ICON_PATH.test(icon)) return true;
  if (!icon.startsWith("data:")) return icon.length <= 16;
  const match = icon.match(IMAGE_ICON);
  if (!match) return false;
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length === 0 || bytes.length > MAX_PROJECT_ICON_BYTES) return false;
  const mime = match[1]!.toLowerCase();
  if (mime === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === "image/x-icon" || mime === "image/vnd.microsoft.icon") {
    return bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0;
  }
  const svg = bytes.toString("utf8");
  const svgWithoutNamespaces = svg.replace(/\sxmlns(?::[\w-]+)?\s*=\s*["']https?:\/\/www\.w3\.org\/[^"']*["']/gi, "");
  return /<svg[\s>]/i.test(svg)
    && !/<\/?(?:script|foreignObject)\b/i.test(svg)
    && !/\son\w+\s*=/i.test(svg)
    && !/(?:javascript:|https?:|\bdata:)/i.test(svgWithoutNamespaces);
}

const packageWorkspaceId = (spaceId: string, packageId: string): string =>
  `__polyth_pkg_${createHash("sha256").update(`${spaceId}\0${packageId}`).digest("hex").slice(0, 32)}`;

const isPackageWorkspace = (project: StoredProject): project is StoredProject & { internal: PackageWorkspaceMarker } =>
  project.internal?.kind === "package-workspace" && typeof project.internal.packageId === "string";

/** What every reader gets as the people room's `path`: an empty regular file
 *  in a directory of its own beside the room's folder, never the folder, so not
 *  even its parent leads to people's files. The room is no workspace, and a
 *  project whose path is a file is one nothing can list, write under, open a
 *  shell in or run a harness from: each attempt fails as it does for a project
 *  whose folder is gone, without its package having to know about the room.
 *  The one way to the real folder is `ProjectRegistry.peopleRoomFolder`. */
export const PEOPLE_ROOM_NO_WORKSPACE = join(".people-room", "no-workspace");
const peopleRoomPath = (folder: string): string => join(dirname(folder), PEOPLE_ROOM_NO_WORKSPACE);
/** `wx` keeps a retry from touching a file that is already there. */
const ensureNoWorkspaceFile = (folder: string): void => {
  const file = peopleRoomPath(folder);
  mkdirSync(dirname(file), { recursive: true });
  // Read-only, so that no package that ignores the room can write into it.
  try { writeFileSync(file, "", { flag: "wx", mode: 0o400 }); }
  catch (cause) {
    if ((cause as { code?: unknown } | null)?.code !== "EEXIST") throw cause;
  }
};

const publicProject = (project: StoredProject): Project => {
  const {
    internal: _internal,
    presentation: _presentation,
    repositoryIdentities: _repositoryIdentities,
    personalOwner: _personalOwner,
    roomOwner: _roomOwner,
    privateOwner: _privateOwner,
    managedOperation: _managedOperation,
    peopleRoom,
    ...visible
  } = project;
  return structuredClone(peopleRoom
    ? { ...visible, path: peopleRoomPath(visible.path), people: true as const }
    : visible);
};

export function createProjectService(
  dataDir: string,
  opts: {
    onRemoved?: (project: Project) => void | Promise<void>;
    /** Defaults to the host platform; tests pin it to cover macOS/Windows. */
    caseInsensitivePaths?: boolean;
  } = {},
): ProjectRegistry {
  const file = `${dataDir}/projects.json`;
  const caseInsensitive = opts.caseInsensitivePaths ?? CASE_INSENSITIVE_PATHS;
  const spacesRoots = [...new Set([resolve(dataDir, "spaces"), canonicalExistingPath(resolve(dataDir, "spaces"))])];
  /** `<data>/spaces/<space>/personal/…` holds personal projects only. The
   *  path is derived from a person's id, so letting anyone register it as an
   *  ordinary project would let a member squat on or probe another's folder.
   *  Refused before any existence check, so the answer never depends on it. */
  const insidePersonalStorage = (abs: string): boolean =>
    [abs, canonicalExistingPath(abs)].some((candidate) => spacesRoots.some((root) => {
      const rel = pathWithinRoot(root, candidate, caseInsensitive);
      return rel !== undefined && rel !== "" && rel.split(sep)[1] === "personal";
    }));
  const dataRoots = [...new Set([resolve(dataDir), canonicalExistingPath(resolve(dataDir))])];
  const projectTemplates = createProjectTemplateRegistry();
  let items: StoredProject[] = [];
  /** A room looks like its project: same name, appearance and composition. */
  const presented = (project: StoredProject): Project => {
    const visible = publicProject(project);
    const parent = project.parentProjectId ? items.find((row) => row.id === project.parentProjectId) : undefined;
    if (!parent) return visible;
    const { color, icon, greeting, composition, defaults } = structuredClone(parent);
    const { color: _color, icon: _icon, greeting: _greeting, composition: _composition, defaults: _defaults, ...own } = visible;
    return {
      ...own,
      name: parent.name,
      ...(color !== undefined ? { color } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(greeting !== undefined ? { greeting } : {}),
      ...(composition !== undefined ? { composition } : {}),
      ...(defaults !== undefined ? { defaults } : {}),
    };
  };
  const isRoom = (project: StoredProject): boolean => project.parentProjectId !== undefined;
  const managedByPolyth = (): Error =>
    Object.assign(new Error("the people room belongs to the Space and cannot be changed"), { code: "conflict" });
  // An unreadable registry means the in-memory list is empty because we could
  // not read it, not because there are no projects. The first write would
  // otherwise replace the user's entire project registry with `[]`.
  let unreadable = false;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as StoredProject[];
    if (!Array.isArray(parsed)) throw new Error("project registry must be an array");
    items = parsed;
  } catch (err) {
    // Missing file = first run. Anything else (corrupt JSON, unreadable) keeps
    // empty in-memory state and does NOT rewrite the file with defaults.
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" && existsSync(file)) {
      unreadable = true;
      console.warn("[polyth] projects.json is unreadable; starting with an empty registry (file left untouched)");
    }
  }
  // A room whose file went missing would let `mkdir -p` make a folder of it.
  for (const project of items) {
    if (!project?.peopleRoom || !existsSync(project.path)) continue;
    try { ensureNoWorkspaceFile(project.path); }
    catch (cause) { console.warn("[polyth] the people room's marker file could not be restored", cause); }
  }

  // The text this process last wrote. An identical persist (a no-op PATCH or a
  // repeated client push) skips the rewrite; the first persist after boot
  // always writes.
  let lastWritten: string | undefined;
  const persist = (next: StoredProject[] = items) => {
    mkdirSync(dirname(file), { recursive: true });
    if (unreadable) {
      // Keep whatever we could not parse: it is the only copy of the user's
      // project registry, and a human can still recover paths from it. Move it
      // aside once, then write normally from here on.
      const quarantine = `${file}.unreadable-${Date.now()}`;
      try {
        renameSync(file, quarantine);
        console.warn(`[polyth] preserved the unreadable project registry at ${quarantine}`);
      } catch (error) {
        throw Object.assign(
          new Error("the project registry is unreadable and could not be preserved; refusing to overwrite it"),
          { code: "conflict", cause: error },
        );
      }
      unreadable = false;
    }
    const serialized = JSON.stringify(next);
    if (serialized !== lastWritten) {
      atomicWriteSync(file, serialized);
      lastWritten = serialized;
    }
    items = next;
  };
  // `spaceId` is threaded through the private helpers rather than read from a
  // caller-supplied field: a scoped view binds it, the unscoped view leaves it
  // undefined, and no request path can choose it.
  const add = async (
    path: string,
    name?: string,
    spaceId?: string,
    composition?: ProjectComposition,
    id: string = randomUUID(),
    personalOwner?: string,
    room?: { owner: string; parentId: string },
    managedOperation?: string,
    people?: true,
    privateOwner?: string,
  ): Promise<Project> => {
    const parsedComposition = composition === undefined ? undefined : parseProjectComposition(composition);
    // Templates are managed-only: a folder someone picked is never a templated project.
    if (parsedComposition?.template && !managedOperation) {
      throw Object.assign(new Error("a project template needs a Polyth-made folder"), { code: "invalid-input" });
    }
    const abs = resolve(path);
    if (!personalOwner && !room && !privateOwner && insidePersonalStorage(abs)) {
      throw Object.assign(new Error("this folder is reserved for a personal project"), { code: "invalid-path" });
    }
    if (!existsSync(abs)) throw Object.assign(new Error(`path does not exist: ${abs}`), { code: "invalid-path" });
    // Two resends can both pass the caller's lookup while it awaits; the first
    // to reach this synchronous write wins and the other gets its project.
    const retried = managedOperation
      ? items.find((p) => p.managedOperation === managedOperation && p.spaceId === spaceId)
      : undefined;
    if (retried) return publicProject(retried);
    // Two first conversations can race here too: the Space keeps one room.
    const room0 = people ? items.find((p) => p.peopleRoom && p.spaceId === spaceId) : undefined;
    if (room0) return publicProject(room0);
    const existing = items.find((p) => !isPackageWorkspace(p) && p.path === abs && p.spaceId === spaceId);
    if (existing) return publicProject(existing);
    if (!CANONICAL_PROJECT_ID.test(id) || items.some((project) => project.id === id)) {
      throw Object.assign(new Error("project id already exists or is invalid"), { code: "conflict" });
    }
    const project: StoredProject = {
      id,
      path: abs,
      name: name || basename(abs),
      ...(parsedComposition ? { composition: parsedComposition } : {}),
      createdAt: Date.now(),
      ...(spaceId ? { spaceId } : {}),
      ...(personalOwner ? { personal: true as const, personalOwner, icon: PERSONAL_PROJECT_ICON } : {}),
      ...(room ? { roomOwner: room.owner, parentProjectId: room.parentId } : {}),
      ...(privateOwner ? { privateOwner } : {}),
      ...(managedOperation ? { managedOperation } : {}),
      ...(people ? { peopleRoom: true as const } : {}),
    };
    persist([...items, project]);
    return presented(project);
  };

  const addRemote = async (
    path: string,
    remote: ProjectRemote,
    name?: string,
    spaceId?: string,
    id: string = randomUUID(),
  ): Promise<Project> => {
    if (!path.startsWith("/")) {
      throw Object.assign(new Error("remote path must be absolute"), { code: "invalid-input" });
    }
    const existing = items.find((p) =>
      !isPackageWorkspace(p)
      && p.path === path && p.remote?.connectionId === remote.connectionId && p.spaceId === spaceId);
    if (existing) return publicProject(existing);
    if (!CANONICAL_PROJECT_ID.test(id) || items.some((project) => project.id === id)) {
      throw Object.assign(new Error("project id already exists or is invalid"), { code: "conflict" });
    }
    const project: StoredProject = {
      id,
      path,
      name: name || basename(path) || path,
      createdAt: Date.now(),
      ...(spaceId ? { spaceId } : {}),
      remote: { kind: remote.kind, connectionId: remote.connectionId },
    };
    persist([...items, project]);
    return publicProject(project);
  };

  // One code path serves both views. `spaceId === undefined` is the unscoped
  // server-internal view; a bound spaceId is the request-facing view, and a
  // row belonging to another Space is indistinguishable from a row that does
  // not exist (`not-found`, never `forbidden`) so ids cannot be probed.
  const view = (spaceId?: string): ProjectService => {
    const visible = (p: StoredProject): boolean => spaceId === undefined || p.spaceId === spaceId;
    const find = (id: string): StoredProject | undefined => {
      const project = items.find((p) => p.id === id);
      return project && visible(project) ? project : undefined;
    };
    const requireUserProject = (id: string): StoredProject => {
      const project = find(id);
      if (!project || isPackageWorkspace(project)) {
        throw Object.assign(new Error("project not found"), { code: "not-found" });
      }
      return project;
    };

    return {
      // Package workspaces and private rooms resolve by id for sessions and
      // runtimes but are never a project on anyone's list.
      list: async () => items
        .filter((project) => visible(project) && !isPackageWorkspace(project) && !isRoom(project) && !project.peopleRoom)
        .map(publicProject),
      get: async (id) => {
        const project = find(id);
        return project ? presented(project) : undefined;
      },
      privateRooms: async (parentProjectId) => items
        .filter((project) => visible(project) && project.parentProjectId === parentProjectId)
        .map(presented),
      async add(path: string, name?: string, composition?: ProjectComposition) {
        return add(path, name, spaceId, composition);
      },
      async create(path: string, name?: string, composition?: ProjectComposition) {
        if (composition !== undefined) parseProjectComposition(composition);
        const abs = resolve(path);
        mkdirSync(abs, { recursive: true });
        return add(abs, name, spaceId, composition);
      },
      async remove(id) {
        // A delete that names another tenant's project must not silently
        // succeed either — it removes nothing and says not-found. Internal
        // package workspaces cannot be removed through ProjectService.
        const stored = requireUserProject(id);
        if (stored.peopleRoom) throw managedByPolyth();
        const project = publicProject(stored);
        // A person's room outlives the project: it holds their private chats,
        // and deleting a shared project is not a decision about those. It
        // becomes an ordinary private project of theirs.
        persist(items.filter((p) => p.id !== id).map((row) => {
          if (row.parentProjectId !== id) return row;
          const { parentProjectId: _parent, ...kept } = row;
          return { ...kept, name: stored.name, detachedFromProjectId: id };
        }));
        // Project deletion is canonical even if best-effort auxiliary cleanup
        // fails. Stores also resolve only existing project IDs, so a failed hook
        // can leave at most unreachable garbage, never a cross-tenant reference.
        try {
          await opts.onRemoved?.(project);
        } catch (cause) {
          console.warn(`[polyth] project cleanup skipped for ${project.id}`, cause);
        }
      },
      // Remote-bound project: `path` lives on the machine behind `remote`, so
      // the local existence check does not apply. Callers (the SSH routes)
      // validate the path on the remote host before registering.
      addRemote: (path, remote, name) => addRemote(path, remote, name, spaceId),

      async update(id, patch: ProjectPatch, acceptRepositoryRoot?: (repositoryRoot: string) => void): Promise<Project> {
        const existing = requireUserProject(id);
        if (isRoom(existing)) {
          throw Object.assign(new Error("a private room follows its project; change the project instead"), { code: "conflict" });
        }
        if (existing.peopleRoom) throw managedByPolyth();
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
          throw Object.assign(new Error("project patch must be an object"), { code: "invalid-input" });
        }
        let project = structuredClone(existing);
        if (patch.repository !== undefined) {
          if (!patch.repository || typeof patch.repository !== "object" || Array.isArray(patch.repository)) {
            throw invalidRepository("repository patch must be an object");
          }
          if (project.remote) {
            throw invalidRepository("repository inventory is unsupported for remote projects", "unsupported");
          }
          const repositoryPatch = patch.repository;
          const rows = existingRepositoryRows(project);
          if (repositoryPatch.action === "add") {
            const requestedPath = canonicalDirectory(repositoryPatch.path);
            const root = await gitRepositoryRoot(requestedPath);
            acceptRepositoryRoot?.(root);
            if (insidePersonalStorage(root)) throw invalidRepository("this folder is reserved for a personal project");
            const identity = await repositoryIdentity(root);
            // Git validation is the only awaited part of this mutation. A
            // project can be edited or deleted while it runs, so re-authorize
            // and clone the latest row immediately before synchronous work.
            const latest = requireUserProject(id);
            project = structuredClone(latest);
            const latestRows = existingRepositoryRows(project);
            const knownRoots = new Set([
              canonicalExistingPath(project.path),
              ...latestRows.map((repository) => canonicalExistingPath(repository.path)),
            ]);
            const alias = repositoryAlias(repositoryPatch.alias, basename(root) || root);
            // Repeating an add against the same canonical root is safe and
            // idempotent, including a symlink alias or a path inside the repo.
            if (!knownRoots.has(root)) {
              if (latestRows.length >= MAX_PROJECT_REPOSITORIES) {
                throw invalidRepository(`a project may contain at most ${MAX_PROJECT_REPOSITORIES} repositories`);
              }
              const rows = latestRows;
              const repositoryId = randomUUID();
              rows.push({ id: repositoryId, alias, path: root });
              project.repositoryIdentities = { ...project.repositoryIdentities, [repositoryId]: identity };
              project.repositories = rows;
              if (latest.repositories === undefined) project.primaryRepositoryId = "primary";
            }
          } else if (repositoryPatch.action === "rename") {
            if (typeof repositoryPatch.repositoryId !== "string" || !repositoryPatch.repositoryId) {
              throw invalidRepository("repository id must be a non-empty value");
            }
            const target = rows.find((repository) => repository.id === repositoryPatch.repositoryId);
            if (!target) throw invalidRepository("repository not found", "not-found");
            target.alias = repositoryAlias(repositoryPatch.alias, target.alias);
            project.repositories = rows;
          } else if (repositoryPatch.action === "make-primary") {
            if (!rows.some((row) => row.id === repositoryPatch.repositoryId)) throw invalidRepository("repository not found", "not-found");
            project.repositories = rows;
            // Existing sessions retain their saved execution anchor. The
            // legacy Project.path stays stable for old scalar consumers.
            project.legacyRepositoryId ??= primaryRepositoryId(project, rows);
            project.primaryRepositoryId = repositoryPatch.repositoryId;
          } else if (repositoryPatch.action === "relocate") {
            const target = rows.find((row) => row.id === repositoryPatch.repositoryId);
            if (!target) throw invalidRepository("repository not found", "not-found");
            const root = await gitRepositoryRoot(canonicalDirectory(repositoryPatch.path));
            acceptRepositoryRoot?.(root);
            const [oldIdentity, nextIdentity] = await Promise.all([
              project.repositoryIdentities?.[target.id]?.length ? Promise.resolve(project.repositoryIdentities[target.id]!) : repositoryIdentity(target.path),
              repositoryIdentity(root),
            ]);
            if (target.path !== root && !oldIdentity.some((value) => nextIdentity.includes(value))) {
              throw invalidRepository("Repository identity could not be verified. Choose the same repository or add it separately.");
            }
            const latest = requireUserProject(id);
            const latestRows = existingRepositoryRows(latest);
            const current = latestRows.find((row) => row.id === target.id);
            if (!current || current.path !== target.path) throw invalidRepository("repository changed while locating it; try again", "conflict");
            if (latestRows.some((row) => row.id !== target.id && canonicalExistingPath(row.path) === root)) throw invalidRepository("repository path is already registered");
            project = structuredClone(latest);
            current.path = root;
            project.repositories = latestRows;
            project.repositoryIdentities = { ...project.repositoryIdentities, [target.id]: nextIdentity };
          } else if (repositoryPatch.action === "remove") {
            if (typeof repositoryPatch.repositoryId !== "string" || !repositoryPatch.repositoryId) {
              throw invalidRepository("repository id must be a non-empty value");
            }
            const target = rows.find((repository) => repository.id === repositoryPatch.repositoryId);
            if (!target) throw invalidRepository("repository not found", "not-found");
            const primaryId = primaryRepositoryId(project, rows);
            if (target.id === primaryId) {
              throw invalidRepository("the primary repository cannot be removed");
            }
            project.repositories = rows.filter((repository) => repository.id !== target.id);
            if (project.repositoryIdentities) delete project.repositoryIdentities[target.id];
          } else {
            throw invalidRepository("unknown repository action");
          }
        }
        if (patch.composition !== undefined) {
          // The template is fixed at creation: whatever the patch says, the
          // stored one is carried over.
          const template = project.composition?.template;
          if (patch.composition === null) {
            if (template) project.composition = { version: 1, directions: [], packageOverrides: {}, template };
            else delete project.composition;
          } else {
            const { template: _ignored, ...parsed } = parseProjectComposition(patch.composition);
            project.composition = template ? { ...parsed, template } : parsed;
          }
        }
        if (patch.name !== undefined) {
          if (typeof patch.name !== "string") throw Object.assign(new Error("name must be text"), { code: "invalid-input" });
          const name = patch.name.trim();
          if (!name || name.length > 120) throw Object.assign(new Error("name required (≤120 chars)"), { code: "invalid-input" });
          project.name = name;
        }
        if (patch.color !== undefined) {
          if (typeof patch.color !== "string") throw Object.assign(new Error("color must be text"), { code: "invalid-input" });
          if (patch.color !== "" && !/^#[0-9a-fA-F]{3,8}$/.test(patch.color)) {
            throw Object.assign(new Error("color must be a hex value"), { code: "invalid-input" });
          }
          if (patch.color === "") delete project.color;
          else project.color = patch.color;
        }
        if (patch.icon !== undefined) {
          if (typeof patch.icon !== "string") throw Object.assign(new Error("icon must be text"), { code: "invalid-input" });
          const icon = normalizeIncomingProjectIcon(patch.icon);
          if (!validProjectIcon(icon)) {
            throw Object.assign(new Error("icon must be a short glyph or a safe SVG, ICO, or PNG under 512 KiB"), { code: "invalid-input" });
          }
          if (icon === "") delete project.icon;
          else project.icon = icon;
        }
        if (patch.greeting !== undefined) {
          if (patch.greeting === null) delete project.greeting;
          else {
            if (typeof patch.greeting !== "string") throw Object.assign(new Error("greeting must be text or null"), { code: "invalid-input" });
            const greeting = patch.greeting.replace(/\s+/g, " ").trim();
            if (greeting.length > MAX_PROJECT_GREETING) {
              throw Object.assign(new Error(`greeting must be at most ${MAX_PROJECT_GREETING} chars`), { code: "invalid-input" });
            }
            project.greeting = greeting;
          }
        }
        if (patch.defaults !== undefined) {
          if (!patch.defaults || typeof patch.defaults !== "object" || Array.isArray(patch.defaults)) {
            throw Object.assign(new Error("defaults must be an object"), { code: "invalid-input" });
          }
          if (
            patch.defaults.rememberModelSelection !== undefined
            && typeof patch.defaults.rememberModelSelection !== "boolean"
          ) {
            throw Object.assign(new Error("rememberModelSelection must be boolean"), { code: "invalid-input" });
          }
          if (
            patch.defaults.isolation !== undefined
            && patch.defaults.isolation !== "off" && patch.defaults.isolation !== "workspace"
          ) {
            throw Object.assign(new Error("defaults.isolation must be off or workspace"), { code: "invalid-input" });
          }
          if (patch.defaults.isolateByDefault !== undefined && typeof patch.defaults.isolateByDefault !== "boolean") {
            throw Object.assign(new Error("defaults.isolateByDefault must be boolean"), { code: "invalid-input" });
          }
          const harness = patch.defaults.harness;
          if (harness !== undefined && harness !== null && (
            !harness || typeof harness !== "object"
            || (harness.mode !== "auto" && (harness.mode !== "pinned" || typeof harness.harnessId !== "string" || !HARNESS_ID.test(harness.harnessId)))
          )) {
            throw Object.assign(new Error("defaults.harness must be inherit, Auto, or a registered harness selection"), { code: "invalid-input" });
          }
          if (patch.defaults.agentProfileId !== undefined && patch.defaults.agentProfileId !== null && typeof patch.defaults.agentProfileId !== "string") {
            throw Object.assign(new Error("defaults.agentProfileId must be a profile id or null"), { code: "invalid-input" });
          }
          // Harness-qualified model refs are a client-side catalog identity.
          // ProjectDefaults stores that identity canonically as ModelRef + the
          // separate harness selection, so never persist harnessId inside model.
          const defaults = structuredClone(patch.defaults);
          const model = defaults.model as ({ providerID: string; modelID: string; harnessId?: unknown } | null | undefined);
          if (model?.harnessId !== undefined) {
            const harnessId = model.harnessId;
            if (typeof harnessId !== "string" || !HARNESS_ID.test(harnessId)) {
              throw Object.assign(new Error("defaults.model.harnessId must be a valid harness id"), { code: "invalid-input" });
            }
            defaults.model = { providerID: model.providerID, modelID: model.modelID };
            if (defaults.harness === undefined) defaults.harness = { mode: "pinned", harnessId };
          }
          project.defaults = { ...project.defaults, ...defaults };
        }
        persist(items.map((candidate) => candidate === existing ? project : candidate));
        return publicProject(project);
      },
      async getPresentationSettings(id): Promise<ProjectPresentationSettingsDto> {
        const own = requireUserProject(id);
        return presentationDto(requireUserProject(own.parentProjectId ?? id).presentation);
      },
      async putPresentationSettings(id, input, expectedRevision): Promise<ProjectPresentationSettingsDto> {
        const own = requireUserProject(id);
        const existing = requireUserProject(own.parentProjectId ?? id);
        const project = structuredClone(existing);
        const settings = normalizeIncomingPresentationSettings(input);
        const current = presentationDto(project.presentation);
        if (expectedRevision !== undefined) {
          if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
            throw Object.assign(new Error("expected revision must be a non-negative integer"), { code: "invalid-input" });
          }
          if (current.revision !== expectedRevision) {
            throw Object.assign(new Error("project presentation changed; refresh and retry"), { code: "conflict" });
          }
        }
        // An unchanged push from a record that already exists is a no-op: the
        // client accepts an equal revision (it only drops older ones).
        if (current.revision > 0 && JSON.stringify(settings) === JSON.stringify(current.settings)) {
          return { ...current, settings: { ...current.settings } };
        }
        const next: StoredProjectPresentationSettings = {
          revision: current.revision + 1,
          updatedAt: Date.now(),
          settings,
        };
        project.presentation = next;
        persist(items.map((candidate) => candidate === existing ? project : candidate));
        return { ...next, settings: { ...next.settings } };
      },
    };
  };

  return {
    ...view(undefined),
    projectTemplates,
    forSpace: (ctx) => view(ctx.spaceId),
    updateChecked: (ctx, id, patch, accept) => (view(ctx.spaceId).update as (
      id: string, patch: ProjectPatch, accept: (repositoryRoot: string) => void,
    ) => Promise<Project>)(id, patch, accept),
    async provision(input) {
      if (!input.spaceId || !CANONICAL_PROJECT_ID.test(input.id)) {
        throw Object.assign(new Error("canonical project id and Space are required"), { code: "invalid-input" });
      }
      if (input.remote) {
        if (input.personalOwner || input.room || input.people || input.privateOwner) throw Object.assign(new Error("a personal project is local"), { code: "invalid-input" });
        if (input.createDirectory) throw Object.assign(new Error("remote provisioning cannot create a local directory"), { code: "invalid-input" });
        return addRemote(input.path, input.remote, input.name, input.spaceId, input.id);
      }
      const path = resolve(input.path);
      if (input.personalOwner) {
        const existing = items.find((p) => p.personalOwner === input.personalOwner && p.spaceId === input.spaceId);
        if (existing) return publicProject(existing);
        if (items.some((p) => p.path === path && p.spaceId === input.spaceId)) {
          throw Object.assign(new Error("personal project path is already registered"), { code: "conflict" });
        }
      }
      if (input.room) {
        const room = input.room;
        const parent = items.find((p) => p.id === room.parentId && p.spaceId === input.spaceId);
        if (!parent || isPackageWorkspace(parent) || isRoom(parent) || parent.personalOwner) {
          throw Object.assign(new Error("project not found"), { code: "not-found" });
        }
        const existing = items.find((p) => p.roomOwner === room.owner && p.parentProjectId === room.parentId && p.spaceId === input.spaceId);
        if (existing) return presented(existing);
      }
      if (input.people) {
        if (input.personalOwner || input.room) throw Object.assign(new Error("the people room belongs to the Space"), { code: "invalid-input" });
        const existing = items.find((p) => p.peopleRoom && p.spaceId === input.spaceId);
        if (existing) return publicProject(existing);
      }
      if (input.createDirectory || input.personalOwner || input.room || input.people || input.privateOwner) mkdirSync(path, { recursive: true });
      // The file every reader is shown instead of the folder.
      if (input.people) ensureNoWorkspaceFile(path);
      return add(path, input.name, input.spaceId, input.composition, input.id, input.personalOwner, input.room, input.managedOperation, input.people, input.privateOwner);
    },
    spaceOfProject: (id) => items.find((p) => p.id === id)?.spaceId,
    holdsServerData: (path) => {
      const abs = resolve(path);
      return [abs, canonicalExistingPath(abs)].some((candidate) =>
        dataRoots.some((root) => pathWithinRoot(root, candidate, caseInsensitive) !== undefined));
    },
    reservedForPersonal: (path) => insidePersonalStorage(resolve(path)),
    managedProject(spaceId, managedOperation) {
      const project = items.find((p) => p.managedOperation === managedOperation && p.spaceId === spaceId);
      return project ? publicProject(project) : undefined;
    },
    localPathRegistered(path) {
      const abs = resolve(path);
      return items.some((p) => !p.remote && p.path === abs);
    },
    personalProject(spaceId, ownerId) {
      const project = items.find((p) => p.personalOwner === ownerId && p.spaceId === spaceId);
      return project ? publicProject(project) : undefined;
    },
    privateRoom(spaceId, parentId, ownerId) {
      const project = items.find((p) => p.roomOwner === ownerId && p.parentProjectId === parentId && p.spaceId === spaceId);
      return project ? presented(project) : undefined;
    },
    parentOfRoom: (id) => items.find((p) => p.id === id)?.parentProjectId,
    isPeopleRoom: (id) => items.some((p) => p.id === id && p.peopleRoom === true),
    peopleRoomFolder: (spaceId) => items.find((p) => p.peopleRoom && p.spaceId === spaceId)?.path,
    peopleProject(spaceId) {
      const project = items.find((p) => p.peopleRoom && p.spaceId === spaceId);
      return project ? publicProject(project) : undefined;
    },
    projectById: (id) => {
      const project = items.find((p) => p.id === id);
      return project ? presented(project) : undefined;
    },
    privateProjectsOwnedBy: (ownerId) => items.filter((p) => p.roomOwner === ownerId || p.personalOwner === ownerId || p.privateOwner === ownerId).map(presented),
    projectsOfTemplate(templateId, ownerPackageId) {
      if (projectTemplates.get(templateId)?.ownerPackageId !== ownerPackageId) return [];
      return items.flatMap((p) => p.spaceId && p.composition?.template === templateId
        ? [{ id: p.id, spaceId: p.spaceId, ...(p.privateOwner ? { ownerUserId: p.privateOwner } : {}) }]
        : []);
    },
    adoptIntoSpace(spaceId) {
      const orphans = items.filter((p) => !p.spaceId && !isPackageWorkspace(p));
      if (orphans.length === 0) return 0;
      const orphanIds = new Set(orphans.map((project) => project.id));
      persist(items.map((project) => orphanIds.has(project.id) ? { ...project, spaceId } : project));
      return orphans.length;
    },
    renamePackageChoices(renames) {
      let changed = 0;
      const next = items.map((project) => {
        const overrides = project.composition?.packageOverrides;
        if (!project.composition || !overrides) return project;
        let moved: Record<string, "include" | "exclude"> | undefined;
        let template = project.composition.template;
        for (const { id, formerIds } of renames) {
          for (const former of formerIds) {
            if (Object.hasOwn(moved ?? overrides, former)) {
              moved ??= { ...overrides };
              if (!Object.hasOwn(moved, id)) moved[id] = moved[former]!;
              delete moved[former];
            }
            // The one sanctioned rewrite of `template`: ids carry their
            // package's id as a prefix, so they follow a rename.
            if (template === former || template?.startsWith(`${former}.`)) {
              template = id + template.slice(former.length);
              moved ??= { ...overrides };
            }
          }
        }
        if (!moved) return project;
        changed += 1;
        const { template: _old, ...rest } = project.composition;
        return { ...project, composition: { ...rest, packageOverrides: moved, ...(template ? { template } : {}) } };
      });
      if (changed > 0) persist(next);
      return changed;
    },
    async ensurePackageWorkspace(input) {
      if (!input.spaceId) throw Object.assign(new Error("spaceId is required"), { code: "invalid-input" });
      if (!PACKAGE_ID.test(input.packageId)) {
        throw Object.assign(new Error("invalid package id"), { code: "invalid-input" });
      }
      const path = resolve(input.path);
      mkdirSync(path, { recursive: true });
      const existing = items.find((project) =>
        isPackageWorkspace(project)
        && project.spaceId === input.spaceId
        && project.internal.packageId === input.packageId);
      if (existing) {
        if (existing.path !== path) {
          const updated = { ...existing, path };
          persist(items.map((project) => project === existing ? updated : project));
          return publicProject(updated);
        }
        return publicProject(existing);
      }
      const project: StoredProject = {
        id: packageWorkspaceId(input.spaceId, input.packageId),
        path,
        name: `${input.packageId} workspace`,
        spaceId: input.spaceId,
        createdAt: Date.now(),
        internal: { kind: "package-workspace", packageId: input.packageId },
      };
      const collision = items.find((candidate) => candidate.id === project.id);
      if (collision) {
        throw Object.assign(new Error("package workspace id collision"), { code: "conflict" });
      }
      persist([...items, project]);
      return publicProject(project);
    },
  };
}
