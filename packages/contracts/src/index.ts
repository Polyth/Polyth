// Polyth public contracts. Type-only. No implementation imports allowed here.
// Erasable TS only (no enums/namespaces) — Node strips types at runtime.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HarnessNativePluginManager, HarnessNativeSkillManager } from "./capabilityInstallations.ts";
import type { ProjectRepository, SessionRepositoryScope, SessionWorkspace, SessionWorkspaceSelection, WorkspaceContext } from "./workspace.ts";
export type { ProjectRepository, SessionRepositoryScope, SessionWorkspace, SessionWorkspaceSelection, WorkspaceContext, WorkspaceRepository } from "./workspace.ts";
import type { CompactionPreference } from "./compactionPolicy.ts";
import type { ProjectKind } from "./projectComposition.ts";
export type { CompactionMode, CompactionPreference } from "./compactionPolicy.ts";

export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
export { readErrorDiagnostics, type ErrorDiagnostics } from "./errorDiagnostics.ts";
import type { SessionFindFilter, SessionFoundFacts } from "./sessionFind.ts";
export { keepFound, parseSessionFind, sessionFindCursor, sessionFindSummaryQuery, sessionFindText, sessionFoundLine, type ParsedSessionFind, type SessionFindFilter, type SessionFindParse, type SessionFoundFacts } from "./sessionFind.ts";
import type { RequestAs, SettingsChangeCard } from "./settingsChange.ts";
export {
  settingsChangeLines, settingsChangeParts, settingsChangePlace, settingsModelText, settingsValueText,
  type RequestAs, type SettingsAsk, type SettingsChangeCard, type SettingsChangePart, type SettingsChangeRow, type SettingsRisk,
} from "./settingsChange.ts";
export type JsonObject = { [k: string]: JsonValue };

export interface Disposable { dispose(): void | Promise<void> }

/** Server route contribution shared by trusted server plugins and the gateway. */
export type RouteHandler = (request: RouteRequest) => Promise<boolean>;

/** How this process accepted a request. Built by the listener or internal
 *  dispatcher — never parsed from client headers. */
export type RequestIngress =
  | {
      kind: "public-http";
      listenerId: string;
      loopback: boolean;
      secure: boolean;
      /** True when a trusted proxy relayed the request: the peer address is
       *  the proxy's, never the client's. Absent on older builders. */
      proxied?: boolean;
    }
  | {
      kind: "polyth-link";
      connectionId: string;
      transport: "direct" | "relay";
    }
  | {
      kind: "internal";
      serviceId: string;
      /** A read done for this person: their role in that Space and nothing
       *  more. Anything but a `GET` is refused. */
      person?: { userId: string; spaceId: string };
    };

/** Immutable caller identity for one request. Private keys and raw secrets
 *  never appear here. */
export type AuthPrincipal =
  | { readonly kind: "anonymous" }
  | {
      readonly kind: "local-user";
      readonly sessionId?: string;
      readonly trustedLoopback: true;
    }
  | {
      readonly kind: "ui-session";
      readonly sessionId: string;
      readonly rememberedDeviceId: string;
      /** Present only for a guarded account: its capability ceiling. */
      readonly accountGrants?: readonly string[];
    }
  | {
      readonly kind: "paired-device";
      readonly deviceId: string;
      readonly deviceEndpointId: string;
      readonly connectionId: string;
      readonly transport: "direct" | "relay";
      readonly grants: readonly string[];
      readonly grantRevision: number;
      /** Present only for a guarded account: intersected with `grants`. */
      readonly accountGrants?: readonly string[];
    }
  | {
      /** A person's command-line bearer token (device sign-in or automation).
       *  Default-deny like a paired device: only `grants` are reachable. */
      readonly kind: "access-token";
      readonly tokenId: string;
      /** `companion`: issued to a paired phone for its watch, bound to that
       *  device and reaching only the companion paths (`companionPathAllowed`). */
      readonly tokenKind: "device" | "automation" | "joined-server" | "companion";
      readonly grants: readonly string[];
      /** Present when the token is pinned to one Space. */
      readonly spaceId?: string;
      /** Present only for a guarded account: intersected with `grants`. */
      readonly accountGrants?: readonly string[];
    }
  | {
      readonly kind: "internal-service";
      readonly serviceId: string;
    };

export interface AuthResolution {
  readonly principal: AuthPrincipal;
  readonly authenticated: boolean;
}

export type AuthScope = AuthPrincipal["kind"];

export interface AuthStatusDto {
  required: boolean;
  authorized: boolean;
  scope: AuthScope;
  /** The caller's own account, for a `ui-session` scope only: the same id
   *  `/api/auth/accounts` reports as `currentAccountId`, so boot needs no
   *  second round trip. Older servers omit it. */
  accountId?: string;
}

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";

/** Package-owned remote HTTP rule. `path` is a deterministic pattern with
 *  optional `:param` segments — not an executable regular expression. */
export interface RemoteHttpRule {
  methods: readonly HttpMethod[];
  path: string;
  capability: string;
  mutation: boolean;
  maxBodyBytes?: number;
}

export interface RemoteWebSocketRule {
  path: string;
  capability: string;
}

export interface RemoteAccessPolicy {
  routeScopes: readonly string[];
  http: readonly RemoteHttpRule[];
  websocket?: readonly RemoteWebSocketRule[];
}

export const REMOTE_PATH_PATTERN = /^(?:\/[A-Za-z0-9._-]+|\/:[A-Za-z][A-Za-z0-9_]*)+$/;

export function isRemotePathPattern(pattern: string): boolean {
  return pattern.length > 0 && pattern.length <= 256 && REMOTE_PATH_PATTERN.test(pattern);
}

/** Reject encoded dots, backslashes, NUL, duplicate separators, and any
 *  percent-encoding: remote paths are matched literally, so an encoded
 *  segment can never mean the same route as its decoded form. */
export function canonicalizeRemotePath(path: string): string | null {
  if (typeof path !== "string" || path.length === 0 || path.length > 2048) return null;
  if (!path.startsWith("/") || path.includes("//") || path.includes("\\") || path.includes("\0")) return null;
  if (path.includes("%")) return null;
  const parts = path.split("/").slice(1);
  for (const part of parts) {
    if (!part || part === "." || part === "..") return null;
    if (!/^[A-Za-z0-9._-]+$/.test(part)) return null;
  }
  return path;
}

export function remotePathPatternsOverlap(left: string, right: string): boolean {
  return remotePathPartsOverlap(remotePathParts(left), remotePathParts(right));
}

/** What a declared pattern is compared by; null when it is no pattern. Whoever
 *  compares many patterns takes each apart once. */
export function remotePathParts(pattern: string): string[] | null {
  return isRemotePathPattern(pattern) ? pattern.split("/").slice(1) : null;
}

export function remotePathPartsOverlap(left: readonly string[] | null, right: readonly string[] | null): boolean {
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.startsWith(":") || b.startsWith(":")) continue;
    if (a !== b) return false;
  }
  return true;
}

/** Match a declared remote path pattern against a request pathname. */
export function matchRemotePath(pattern: string, path: string): boolean {
  if (!isRemotePathPattern(pattern)) return false;
  const canonical = canonicalizeRemotePath(path);
  if (!canonical) return false;
  const patternParts = pattern.split("/").slice(1);
  const pathParts = canonical.split("/").slice(1);
  if (patternParts.length !== pathParts.length) return false;
  for (let i = 0; i < patternParts.length; i++) {
    const expected = patternParts[i]!;
    const actual = pathParts[i]!;
    if (expected.startsWith(":")) {
      if (!/^[A-Za-z0-9._-]+$/.test(actual)) return false;
      continue;
    }
    if (expected !== actual) return false;
  }
  return true;
}

export interface RouteRequest {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  path: string;
  method: string;
  ingress: RequestIngress;
  principal: AuthPrincipal;
  /** Resolved tenant context: identity + Space + membership role, validated
   *  by the gateway BEFORE any handler runs. Handlers must scope every
   *  resource lookup through it and must never trust a client-supplied
   *  space/tenant id. */
  space: SpaceContext;
  /** Throws and maps to 401/403. Handlers must not continue after this. */
  requireCapability(capability: string): void;
  body(): Promise<Record<string, unknown>>;
  json(code: number, body: unknown): void;
}

/** Internal services that may administer Polyth Link. Empty by default. */
export const LOCAL_TUNNEL_ADMIN_SERVICES: readonly string[] = [];

/** Administration of pairing, devices, grants, and identity.
 *  Anonymous callers and paired devices without full access are denied.
 *  Unauthenticated local users are only allowed on verified loopback.
 *  Authenticated UI sessions are allowed on public HTTP. Internal services are
 *  denied unless their serviceId is explicitly allowlisted. */
export function requireLocalTunnelAdmin(
  request: Pick<RouteRequest, "ingress" | "principal">,
  opts?: { allowInternalServices?: readonly string[] },
): void {
  const principal = request.principal;
  if (principalHasFullAccess(principal)) return;
  if (principal.kind === "paired-device") {
    throw Object.assign(new Error("not allowed"), { code: "forbidden" });
  }
  if (principal.kind === "anonymous") {
    throw Object.assign(new Error("authentication required"), { code: "unauthorized" });
  }
  if (principal.kind === "internal-service") {
    const allowed = opts?.allowInternalServices ?? LOCAL_TUNNEL_ADMIN_SERVICES;
    if (!allowed.includes(principal.serviceId)) {
      throw Object.assign(new Error("not allowed"), { code: "forbidden" });
    }
    return;
  }
  if (request.ingress.kind !== "public-http") {
    throw Object.assign(new Error("not allowed"), { code: "forbidden" });
  }
  if (principal.kind === "ui-session") return;
  if (principal.kind === "local-user" && request.ingress.loopback === true) return;
  throw Object.assign(new Error("not allowed"), { code: "forbidden" });
}

// ---------------------------------------------------------------- tenancy

/** Deployment/security profile. Executor selection, host-filesystem browsing,
 *  and package trust all branch on this ONE value instead of scattered
 *  `if (cloud)` checks. Read once at boot from POLYTH_DEPLOYMENT_PROFILE. */
export type DeploymentProfile =
  /** Desktop/local: one trusted operator, host execution, host browsing. */
  | "local-trusted"
  /** Shared server, trusted humans: spaces isolate data, host execution stays. */
  | "server-trusted"
  /** Hosted: tenants are untrusted, execution must be sandboxed. */
  | "multi-tenant-sandboxed";

export const DEPLOYMENT_PROFILES: readonly DeploymentProfile[] = [
  "local-trusted",
  "server-trusted",
  "multi-tenant-sandboxed",
];

export const isDeploymentProfile = (value: unknown): value is DeploymentProfile =>
  typeof value === "string" && (DEPLOYMENT_PROFILES as readonly string[]).includes(value);

/** Host directory browsing (`/api/browse`) exposes the server's filesystem and
 *  is therefore a trusted-deployment affordance only. */
export const allowsHostFilesystemBrowsing = (profile: DeploymentProfile): boolean =>
  profile !== "multi-tenant-sandboxed";

/** Tenant-installed packages may only run in the control plane where every
 *  tenant is already trusted with the host. */
export const allowsTenantPackagesInControlPlane = (profile: DeploymentProfile): boolean =>
  profile === "local-trusted";

/** Interactive OpenCode provider-auth mutations write the host-global
 *  OpenCode credential store. That is honest only when the deployment has
 *  one trusted operator boundary. */
export const allowsInteractiveProviderAuth = (profile: DeploymentProfile): boolean =>
  profile === "local-trusted";

/** Membership role inside one Space. Ordered least → most privileged. */
export type SpaceRole = "viewer" | "member" | "admin" | "owner";

export const SPACE_ROLES: readonly SpaceRole[] = ["viewer", "member", "admin", "owner"];

const SPACE_ROLE_RANK: Record<SpaceRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

export const isSpaceRole = (value: unknown): value is SpaceRole =>
  typeof value === "string" && (SPACE_ROLES as readonly string[]).includes(value);

/** True when `role` is at least as privileged as `required`. */
export const roleAtLeast = (role: SpaceRole, required: SpaceRole): boolean =>
  SPACE_ROLE_RANK[role] >= SPACE_ROLE_RANK[required];

/** A person (or service identity) that can hold memberships. Distinct from
 *  AuthPrincipal: a principal is one authenticated request channel, an
 *  identity is the durable account behind it. */
export interface UserDto {
  id: string;
  /** Display name. Never a credential. */
  name: string;
  createdAt: number;
}

/** A Space is the tenant boundary: the unit that owns projects, sessions,
 *  files, secrets, integrations, and executions. User-facing name is "Space";
 *  `spaceId` is the tenant id everywhere in the server. */
export interface SpaceDto {
  id: string;
  name: string;
  /** Stable url/path-safe identifier. Also the on-disk directory name. */
  slug: string;
  /** The ink of the Space's glyph: a hex colour (`isSpaceColor`). */
  color?: string;
  /** The Space's own icon, set by one of its admins and seen by every member
   *  (`isSpaceIcon`): a short glyph or emoji, a bundled project-icon path, or
   *  a small SVG / PNG / ICO `data:` URL. It travels inline with the Space, so
   *  it is capped at `SPACE_ICON_MAX_BYTES`. Absent: the Space shows its
   *  monogram. */
  icon?: string;
  createdAt: number;
  updatedAt: number;
  /** The default space is the fallback selection and cannot be deleted. */
  isDefault: boolean;
}

/** The most a Space icon's image may weigh, decoded. A Space's icon is sent
 *  inline with every Space list, to this server's clients and to servers that
 *  joined it, so it is far smaller than a project's. */
export const SPACE_ICON_MAX_BYTES = 64 * 1024;

const SPACE_COLOR = /^#[0-9a-fA-F]{3,8}$/;
const SPACE_ICON_PATH = /^\/assets\/project-icons\/[a-z0-9]+(?:-[a-z0-9]+)*\.svg$/;
const SPACE_ICON_IMAGE = /^data:image\/(?:png|svg\+xml|x-icon|vnd\.microsoft\.icon)(?:;charset=utf-8)?;base64,([A-Za-z0-9+/]+={0,2})$/i;
// A `data:` URL of SPACE_ICON_MAX_BYTES in base64, with room for its prefix.
const SPACE_ICON_MAX_CHARS = Math.ceil(SPACE_ICON_MAX_BYTES / 3) * 4 + 64;

/** Whether `color` is a colour a Space may carry. */
export const isSpaceColor = (color: unknown): color is string =>
  typeof color === "string" && SPACE_COLOR.test(color);

/**
 * Whether `icon` has a shape a Space icon may have: a glyph or emoji of at
 * most 16 characters with no control characters, a bundled
 * `/assets/project-icons/<name>.svg` path, or a base64 SVG / PNG / ICO `data:`
 * URL of at most `SPACE_ICON_MAX_BYTES`.
 *
 * Shape and size only. Every boundary that takes an icon from outside checks
 * it (the Space store, the list another server sends to a joined-servers transport, the
 * glyph that draws it); the HTTP route that accepts one also sanitizes an
 * SVG's content, and the glyph draws an image as a mask or an `<img>`, where
 * an SVG can neither run script nor load anything.
 */
export function isSpaceIcon(icon: unknown): icon is string {
  if (typeof icon !== "string" || !icon || icon.length > SPACE_ICON_MAX_CHARS) return false;
  if (SPACE_ICON_PATH.test(icon)) return true;
  if (!icon.startsWith("data:")) return icon.length <= 16 && !/[\u0000-\u001f\u007f]/.test(icon);
  const image = SPACE_ICON_IMAGE.exec(icon);
  if (!image) return false;
  const base64 = image[1]!;
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor(base64.length / 4) * 3 - padding;
  return bytes > 0 && bytes <= SPACE_ICON_MAX_BYTES;
}

export interface SpaceMemberDto {
  userId: string;
  spaceId: string;
  role: SpaceRole;
  createdAt: number;
  /** Display name, so members can address each other (mentions, new
   *  conversations). Absent without canonical identity. */
  name?: string;
  /** The person's account cannot be used (disabled, suspended or
   *  offboarding): the membership stands, but nobody can write to them.
   *  Absent for an active account and without canonical identity. */
  disabled?: true;
}

/** One Space as seen by the current user, with their own role attached. */
export interface SpaceSummaryDto extends SpaceDto {
  role: SpaceRole;
  memberCount: number;
}

/** A Space of another Polyth server that this person joined through Polyth
 *  Link and opens here as one more Space. Theirs alone: nobody else on this
 *  server sees it (docs/architecture/polyth-link.md "Joined Spaces"). */
export interface JoinedSpaceDto {
  /** Opaque, `rmt_` + 24 hex; fits the Space cookie, names nothing by itself. */
  id: string;
  /** The other server's name for the Space. */
  name: string;
  /** What this person calls the Space here, the name every switcher shows:
   *  their own `label` when they set one; else `serverLabel` when that server
   *  shares a single Space with them; else `name`. A server that predates the
   *  field omits it: fall back to `name`. */
  displayName?: string;
  /** The person's own label for this Space, when they set one. Theirs alone:
   *  the other server and its members never learn it. */
  label?: string;
  /** The Space's colour and icon as the other server sends them, kept only
   *  when they pass `isSpaceColor` / `isSpaceIcon`. */
  color?: string;
  icon?: string;
  /** The person's role there. */
  role: SpaceRole;
  memberCount: number;
  /** The other server, as the person named it or as it calls itself. */
  serverLabel: string;
  connectionId: string;
  /** Whether the Link connection is up right now. */
  online: boolean;
  /** The person's own account id on the other server, which names them as
   *  an author there ("me" in that Space's chats). Absent until connected. */
  remoteUserId?: string;
}

/** `/api/spaces` payload: what the switcher renders. */
export interface SpacesStateDto {
  user: UserDto;
  spaces: SpaceSummaryDto[];
  activeSpaceId: string;
  deployment: DeploymentProfile;
  /** False when the caller may not create more spaces (quota/profile). */
  canCreate: boolean;
  /** Spaces of other servers this person joined; `activeSpaceId` may name one. */
  joined?: JoinedSpaceDto[];
  /** This server's own name, as its owner chose it. Sent only with `joined`
   *  and only when chosen: it heads this server's Spaces in the switcher. */
  serverName?: string;
}

/** Resolved, validated tenant context for one request, socket, or job.
 *
 * It is only ever CONSTRUCTED by the server after authenticating the identity
 * and checking membership. Receiving one is proof that the check happened —
 * that is why services take it as their first argument instead of a bare
 * `spaceId` string that a client could have supplied. */
export interface SpaceContext {
  readonly spaceId: string;
  readonly spaceSlug: string;
  readonly userId: string;
  readonly role: SpaceRole;
  readonly deployment: DeploymentProfile;
  /** Absolute, canonical, per-space storage root. Never client-derived. */
  readonly storageDir: string;
}

/** Per-Space storage handle handed to packages. A package never sees the
 *  server's data directory: it sees its own directory inside ONE Space and
 *  cannot address another tenant's. `path()` validates against traversal and
 *  symlink escape — it is the only supported way to build a path from
 *  user-influenced input. */
export interface SpaceStorage {
  readonly root: string;
  /** `<space>/packages/<packageId>`, created on demand. */
  packageDir(packageId: string): string;
  /** Validated path inside this Space. Throws `invalid-path` on escape. */
  path(relative: string): string;
}

/** Space-scoped audit record. Values of secrets are NEVER recorded — only the
 *  handle that was resolved. */
export interface SpaceAuditEvent {
  time: number;
  spaceId: string;
  userId: string;
  /** `space.created`, `space.switched`, `secret.resolved`, `runner.created`… */
  action: string;
  /** Type + id of the affected resource, when there is one. */
  resource?: { kind: string; id: string };
  outcome: "allowed" | "denied";
  detail?: JsonObject;
}

// ---------------------------------------------------------------- execution plane

/** What a Space's execution is permitted to do. Distinct from the UI/navigation
 *  `capabilities` concept: this one is enforced by the executor, never the UI.
 *  Phase 1 only records it; Phase 2+ executors enforce it. */
export interface ExecutionPolicy {
  /** `none` | `project-ro` | `project-rw` | `space-rw` | `host-rw`. */
  filesystem: "none" | "project-ro" | "project-rw" | "space-rw" | "host-rw";
  shell: boolean;
  network: {
    internet: boolean;
    /** RFC1918 / link-local / metadata endpoints. Denied for hosted tenants. */
    privateNetworks: boolean;
  };
  browser: boolean;
  /** Secure-Safe handles this execution may resolve — never the values. */
  secrets: readonly string[];
  resources: {
    cpuCores?: number;
    memoryBytes?: number;
    diskBytes?: number;
    processes?: number;
    wallClockMs?: number;
  };
}

/** Where an execution runs. `host` is today's behavior; the rest are the
 *  hardening path and must not require changes to session/project APIs. */
export type ExecutionBackendKind =
  | "host"
  | "container"
  | "sandboxed-container"
  | "microvm"
  | "remote-worker";

/** One unit of disposable compute. A Runner is ephemeral; the Space is the
 *  persistent state it mounts. Never assume runner lifetime == session
 *  lifetime, and never assume the runner can reach the control plane. */
export interface RunnerSpec {
  spaceId: string;
  /** Logical owner (session, workflow run, scheduled job) for recovery. */
  ownerKind: "session" | "workflow" | "schedule" | "adhoc";
  ownerId: string;
  cwd: string;
  /** Additional persistent state to mount (worktrees, project roots). */
  mounts: readonly { source: string; target: string; mode: "ro" | "rw" }[];
  env: Readonly<Record<string, string>>;
  policy: ExecutionPolicy;
}

/** Durable identity of a live runner. Recovery after a server restart MUST
 *  match on spaceId as well as runnerId — never on runnerId alone. */
export interface RunnerHandle {
  runnerId: string;
  spaceId: string;
  backend: ExecutionBackendKind;
  ownerKind: RunnerSpec["ownerKind"];
  ownerId: string;
  state: "starting" | "ready" | "stopping" | "gone";
  createdAt: number;
}

export interface ExecCommand {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
}

/** The narrow protocol between the control plane and the execution plane.
 *  Everything Polyth wants to run against tenant state goes through this, so a
 *  container/microVM/remote-worker backend can be substituted without touching
 *  session or project APIs. Implementations receive an already-validated
 *  SpaceContext; they never resolve tenancy themselves. */
export interface ExecutionBackend {
  readonly kind: ExecutionBackendKind;
  /** Provision compute for `spec`. May reuse a warm runner. */
  acquire(ctx: SpaceContext, spec: RunnerSpec): Promise<RunnerHandle>;
  exec(ctx: SpaceContext, runner: RunnerHandle, command: ExecCommand): Promise<ExecResult>;
  /** Destroy the runner. Persistent Space state must survive. */
  release(ctx: SpaceContext, runner: RunnerHandle): Promise<void>;
  /** Runners this backend believes it owns — used by restart recovery, which
   *  must re-validate tenant ownership before adopting any of them. */
  list(ctx: SpaceContext): Promise<RunnerHandle[]>;
}

// ---------------------------------------------------------------- capabilities

export interface CapabilityKey<T> {
  readonly id: string;      // e.g. "polyth.sessionPersistence"
  readonly version: string; // semver range supported by consumer
  // phantom: T is carried at type level only
  readonly __t?: T;
}
export const cap = <T>(id: string, version = "1"): CapabilityKey<T> => ({ id, version });

// ---------------------------------------------------------------- session events

export interface SessionEvent<T extends JsonObject = JsonObject> {
  id: string;              // uuid
  sessionId: string;
  seq: number;             // monotonic per session, transactionally allocated
  time: number;            // ms epoch
  type: string;            // "assistant/chunk" etc.
  data: T;
  ignorable?: boolean;     // not part of model history derivation
  surfaceOp?: "append" | "replace";
  sourceEventSeqs?: number[];
  producerPlugin?: string;
  v: 1;
}

/** Protocol-neutral durable events emitted when mutation state becomes
 * externally observable. These events are ignorable canonical facts; the
 * operations table remains authoritative for execution state. */
export const CANONICAL_MUTATION_EVENT_TYPES = [
  "mutation/prepared",
  "mutation/claimed",
  "mutation/confirmed",
  "mutation/rejected",
  "mutation/uncertainty-recorded",
  "mutation/nonapplication-confirmed",
  "mutation/fenced",
] as const;
export type CanonicalMutationEventType = (typeof CANONICAL_MUTATION_EVENT_TYPES)[number];

export const CANONICAL_RECONCILIATION_EVENT_TYPES = [
  "reconciliation/started",
  "reconciliation/completed",
  "reconciliation/blocked",
] as const;
export type CanonicalReconciliationEventType = (typeof CANONICAL_RECONCILIATION_EVENT_TYPES)[number];

// Data payloads for the M1 vocabulary (all must stay JSON-serializable)
export interface CompactionRecoveryMetadata {
  compactionSeq: number;
  goalRestored?: boolean;
  pinnedSourceSeqs?: number[];
  /** Workspace AGENTS.md instructions were delivered again after compaction. */
  workspaceInstructionsRestored?: boolean;
}
export interface RuntimeEpochRecoveryMetadata {
  epoch: number;
  markerSeq: number;
  goalRestored?: boolean;
  pinnedSourceSeqs?: number[];
}
export interface UserMessageData {
  text: string;
  /** Authorized repository roots persisted before this turn reaches its runtime. */
  workspace?: WorkspaceContext;
  attachments?: AttachmentRef[];
  /** Agent handoff prompt shown as a semantic GitHub card, not a user bubble. */
  githubConflictResolution?: boolean;
  /** Model-visible recovery instructions kept separate from the visible bubble. */
  recoveryContext?: string;
  /** Durable dedup key proving this compaction was handled by this turn. */
  compactionRecovery?: CompactionRecoveryMetadata;
  /** Durable proof that a confirmed turn restored one fresh runtime epoch. */
  runtimeEpochRecovery?: RuntimeEpochRecoveryMetadata;
  /** Context-window level this turn announced to the model (dedup key). */
  contextPressure?: { level: number };
}
export interface GithubConflictResolutionStartedData {
  prNumber: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}
export interface AssistantChunkData { partId: string; text: string }
export interface AssistantReasoningChunkData { partId: string; text: string }
export interface AssistantMessageData { partId: string; text: string; reasoning?: string; tokens?: TokenUsage; cost?: number }
export interface ToolCallData { callId: string; tool: string; input: JsonObject; partId?: string }
export interface ToolResultData { callId: string; tool: string; output: string; title?: string; metadata?: JsonObject; attachments?: AttachmentRef[]; input?: JsonObject }
export interface ToolErrorData { callId: string; tool: string; error: string }
export interface PermissionPreview {
  title: string;
  lines: string[];
  risk?: "low" | "medium" | "high";
  /** Stable reason codes for a high risk (`@polyth/permissions`
   * PERMISSION_RISK_REASONS). Auto-Approve never answers such a request;
   * clients localize the codes and ignore unknown ones. `outside-task` is
   * added by the Judgment second opinion, which can only leave a request for a
   * person. */
  reasons?: string[];
  /** How far outside the person's task Judgment rated a held request (0–1). */
  scopeCheck?: { probability: number };
}
export type PermissionScope = "once" | "session" | "project";
export interface PermissionRequestData {
  requestId: string; permission: string; patterns: string[]; metadata?: JsonObject; tool?: string;
  /** Server-generated, secret-redacted preview (optional; old events lack it). */
  preview?: PermissionPreview;
  allowedScopes?: PermissionScope[];
  /** Only a person answers it, one call at a time. */
  manual?: boolean;
  /** The call reaches somebody outside and was made in a matter, or asked for
   *  in a chat whose purpose holds what leaves it (`SessionPurposes`): its
   *  whole content is at `GET /api/sessions/:id/permissions/:requestId/input`,
   *  and answering `once` holds it (`permission/held`) instead of running it. */
  outgoing?: OutgoingEffect;
  /** A change to Polyth itself: allowing it makes the change as that person. */
  change?: SettingsChangeCard;
  /** The request this one answers: a person had asked for another wording. */
  revises?: string;
}
/** A tool call that reaches somebody outside. `undo`: `later` when what it did
 *  can still be taken back afterwards, `none` when it cannot. */
export interface OutgoingEffect { undo: "none" | "later" }
/** `permission/held`: a person let the call out and it leaves at `until`
 *  (server clock), or stands still (`null`). The request stays open. */
export interface PermissionHeldData { requestId: string; until: number | null; by?: string }
/** `permission/hold-cancelled`: nothing left; the request is open as before.
 *  `reason` is absent when a person took it back. */
export interface PermissionHoldCancelledData {
  requestId: string;
  by?: string;
  /** `changed`: what would have left is no longer what was shown. */
  reason?: "late" | "release-failed" | "server-restarted" | "changed";
}
/** `permission/edited`: a person changed what would go; the new content is at
 *  the same `input` address. Nothing of it is in the event log. */
export interface PermissionEditedData { requestId: string; by?: string }
export type PermissionHoldAction = "start" | "stop" | "cancel";
/** What is true after the action. */
export type PermissionHoldResult = { state: "held"; until: number | null } | { state: "open" };
/** What an outgoing call is about, for a call whose arguments only carry ids.
 *  Facts under stable keys; every value is other people's plain text: data,
 *  never markup or instructions. An absent key was not learned. */
export interface OutgoingAbout {
  /** Who it goes to (or, for access that is withdrawn, who loses it). */
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text?: string;
  /** Names of the files that go with it. */
  files?: string[];
  /** The file or folder it acts on, as it is now. `into`: the folder it goes to. */
  file?: { name: string; kind?: string; folder?: string; owner?: string; into?: string };
  /** The event as it is now. `start` and `end`: a date or an RFC 3339 time.
   *  `told`: how many guests Google writes to, when that is known. */
  event?: {
    title: string; start: string; end: string; where?: string;
    guests: string[]; told?: number; repeats?: "series" | "occurrence";
  };
  /** Who has the file now, its owner included. `anyone`: whoever has the link. */
  access?: { count: number; names: string[]; anyone?: true };
  /** Something above was cut or could not be read. */
  more?: true;
  /** Changes whenever what would leave changes. Once shown, the call runs
   *  only while the tool still answers the same mark. */
  mark?: string;
}
/** The whole held input, secrets redacted. `truncated` when it is over the
 *  bound and long texts were cut. `about` is absent when the tool has nothing
 *  to add; after `failed`, `?again=1` asks it once more. */
export interface PermissionInputDto {
  requestId: string; tool: string; input: JsonObject; truncated?: true;
  about?: OutgoingAbout | { failed: true };
  /** Grows with every change. Sent back with the press, so that only what the
   *  person had before them goes. */
  revision: number;
  /** Names of the arguments a person may change; absent when there are none. */
  editable?: string[];
  /** Its wordings, oldest first; `current` is the one that would go. */
  versions?: PermissionInputVersion[];
  current?: number;
}
/** One wording of what waits to go: the values of its editable arguments. */
export interface PermissionInputVersion {
  by: "agent" | "person";
  /** What the person asked for, when it is the agent's answer to that. */
  words?: string;
  at: number;
  input: JsonObject;
}
/** Changes to the editable arguments (an empty value clears one), or an earlier version by its place. */
export type PermissionInputEdit = { input: JsonObject } | { version: number };
export interface PermissionResolvedData {
  requestId: string; reply: "once" | "always" | "reject"; scope?: "session" | "project";
  /** With `reject`: what the person asks to be written differently. */
  revise?: string;
}
/** A person handed one open subagent request to the parent session's agent.
 * The child's record names the delegate; the parent's mirrored card carries
 * `sourceSessionId` instead. A person may still answer the request. */
export interface PermissionDelegatedData {
  requestId: string;
  delegateSessionId?: string;
  /** Wake-message admission id; a repeated delegation reuses it. */
  operationId?: string;
  sourceSessionId?: string;
}
export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
  /** Markdown the agent wrote to show what this option means: a small mockup,
   *  a code snippet, a diagram. Untrusted; see `questionPreview`. */
  preview?: string;
}
/** The most characters one option's preview keeps. */
export const QUESTION_PREVIEW_MAX = 6_000;
/** An option's preview as a runtime sent it: text only, without the blank
 *  lines around it (a mockup's own indentation stays), cut at its limit. */
export function questionPreview(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const text = value.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  return text.length > QUESTION_PREVIEW_MAX ? `${text.slice(0, QUESTION_PREVIEW_MAX - 1)}…` : text;
}
export interface QuestionItem {
  id: string;
  title?: string;
  prompt: string;
  type: "single" | "multi" | "text";
  options?: QuestionOption[];
  required?: boolean;
  allowOther?: boolean;
}
export interface QuestionRequestData { requestId: string; questions: JsonObject[] }
export interface SecretRequestData {
  requestId: string;
  handle: string;
  label: string;
  purpose?: string;
  kind?: SecureSafeKind;
  existing?: boolean;
  /** `agent-tool`: opened by the Credential Vault request tool, which is
   *  waiting on it; the reply settles that call instead of a runtime request.
   *  Absent: a runtime question marked as a secret request. */
  origin?: "agent-tool";
  /** The waiting package tool's name, for `origin: "agent-tool"`. */
  tool?: string;
}
/** What an agent asks the person to store; the value never passes through
 *  the agent. See `ToolExecutionContext.requestSecret`. */
export interface AgentSecretRequest {
  handle: string;
  label: string;
  purpose?: string;
  kind?: SecureSafeKind;
}
/** Where a saved secret request lands; see `SessionService.replySecret`. */
export type SecretSaveDestination =
  | { partition: "personal"; userId: string }
  | { partition: "space" };
export interface SecretResolvedData {
  requestId: string;
  action: "saved" | "dismissed";
  handle?: string;
}
export interface RuntimeEpochIdentity {
  authorityId: string;
  generation: number;
  epoch: number;
}
export interface RuntimeEpochReplacedData {
  old: RuntimeEpochIdentity;
  new: RuntimeEpochIdentity;
  reason: string;
}
export interface RuntimeRequestExpiredData {
  requestId: string;
  epoch: number;
  reason: "runtime-epoch-replaced";
}
/** Ignorable marker written when reconciliation reattaches to the SAME owned
 *  backend session after a Polyth restart interrupted an in-flight turn. The
 *  named `turn-submit` / `turn-steer` operations stay `unknown` (never
 *  auto-resolved), but no longer gate send admission — the warm backend is
 *  proven alive, so a new turn may continue on it. Any reserved queue draft
 *  for those turns is held for review, never re-sent. */
export interface RuntimeRestartRecoveredData {
  authorityId: string;
  generation: number;
  reconciliationOrdinal: number;
  recoveredOperationIds: string[];
}

export interface TurnStartedData { turnId: string; model?: ModelRef; agent?: string }

export type TelemetryQuality = "native" | "derived" | "estimated" | "unknown";
export type FeatureSupport = "native" | "emulated" | "unsupported";
export type AttachmentModality = "image" | "file" | "pdf" | "audio" | "url";
export type RuntimeErrorCode =
  | "rate-limited" | "quota-exhausted" | "overloaded" | "auth-expired"
  | "invalid-attachment"
  /** The provider refused the selected model for this account/plan. Recoverable
   * by picking another model; never by waiting or by silently substituting one. */
  | "model-unavailable"
  /** The conversation no longer fits and the harness refuses every message until
   * it is compacted. Neither waiting nor resending can clear it. */
  | "context-full"
  | "unsupported" | "unknown";

/**
 * Why a harness's model list looks the way it does. `empty` requires an
 * authoritative answer of zero models; `pending` and `unavailable` must never
 * be collapsed into it, or "still discovering" becomes "has no models".
 */
/** Why an empty catalog came back. `runtime-empty` is a transient runtime
 *  answer that may recover; `models-hidden` is an authoritative account-level
 *  filter that must not be retried as though the engine were missing. */
export type ModelDiscoveryEmptyCode = "runtime-empty" | "models-hidden";
export type ModelDiscoveryState =
  | { state: "available" }
  | { state: "pending" }
  /** A successful answer that listed no usable models. `reason` is present
   *  when a caller has a human-readable diagnostic; `code` when the surface
   *  must choose a structured recovery action. */
  | { state: "empty"; reason?: string; code?: ModelDiscoveryEmptyCode }
  | { state: "unavailable"; reason: string; link?: HarnessAvailabilityLink };

/** Product-level rejection vocabulary for a refused turn or refused control.
 *  Adapters, admission and the composer all speak these codes so the user sees
 *  one message per real cause instead of adapter-development prose. */
export type TurnRejectionCode =
  /** The harness/model cannot do this at all. */
  | "unsupported"
  /** The attachment itself is the problem (unreadable, wrong shape, too big). */
  | "invalid-attachment"
  /** The requested model is not in this harness's catalog. */
  | "invalid-model"
  /** The requested reasoning variant is not advertised for this model. */
  | "invalid-variant"
  /** The harness could not be asked what it supports right now. */
  | "discovery-unavailable"
  /** The harness needs a native sign-in before it can answer. */
  | "auth"
  /** The native call was made and failed on the provider side. */
  | "native-failure"
  /** The runtime explicitly refused (already in MutationOutcome use). */
  | "runtime-rejected";

/** Provider failure classification for an error turn/stopped. */
export type RateLimitScope =
  | "rate"
  | "quota"
  | "overloaded"
  /** The provider refused this one request (`4xx invalid request`), or the
   *  request was lost on the wire (connection reset/timeout). Not proof that
   *  the conversation is broken, so it is auto-retried a few times with
   *  backoff and becomes an ordinary failure once that budget runs out. */
  | "request"
  | "unknown";

/** What the backend adapter could tell about a provider-limit failure — the
 *  raw hint before the server applies its resume policy. */
export interface RateLimitRetryHint {
  scope: RateLimitScope;
  provider?: string;
  /** Provider-advised wait in seconds, when it could be parsed from the error. */
  retryAfterSec?: number;
  /** Absolute ms epoch when the provider window resets. */
  resetAt?: number;
  /** Default true when omitted; false = never auto-retry. */
  retryable?: boolean;
  /** Stop auto-resending after this many attempts; the message stays failed.
   *  Omitted = unbounded (the provider-capacity policy: the user cancels the
   *  wait or switches model). */
  maxAttempts?: number;
}

/** Resume guidance the server attaches to an error turn/stopped when the
 *  failure is a provider rate-limit / quota exhaustion. */
export interface RateLimitRetry extends RateLimitRetryHint {
  /** ms epoch when the server will auto-resend the last user message. */
  resumeAt: number;
  /** 1 on the first limit hit for this message, incremented on repeats. */
  attempt: number;
}

export interface TurnStoppedData {
  turnId: string;
  reason: "completed" | "aborted" | "error";
  error?: string;
  code?: RuntimeErrorCode;
  retry?: RateLimitRetry;
  /** A person paused the session: the turn was interrupted (`reason` stays
   *  "aborted" for old readers), but the work is not over. Continue or Stop
   *  ends the pause with `session/pause-ended`. */
  paused?: true;
  /** A completed turn whose output stopped at the model's output-token limit
   *  (the adapter's own signal). Absent where a harness reports none. */
  outputLimit?: true;
}

/** `turn/incomplete`: a turn ended `completed` but the answer is not whole
 *  (`empty`: no assistant text and no tool call; `length`: the model hit its
 *  output-token limit). A fact, recorded before any automatic continuation is
 *  delivered. Old reducers ignore the unknown type. */
export const TURN_INCOMPLETE_EVENT = "turn/incomplete" as const;
export interface TurnIncompleteData {
  turnId: string;
  kind: "empty" | "length";
  /** Polyth sent its one hidden continuation for this turn. */
  autoContinued: boolean;
}

/** `session/pause-ended`: a paused session was continued (its next turn was
 *  admitted) or stopped for good. A stop finishes the interrupted work as
 *  aborted for anyone waiting on it. Old reducers ignore the unknown type. */
export const SESSION_PAUSE_ENDED_EVENT = "session/pause-ended" as const;
export interface SessionPauseEndedData {
  outcome: "continued" | "stopped";
  /** seq of the paused `turn/stopped` this ends. */
  stopSeq?: number;
  source?: string;
}

/** Something armed to wake this chat later. A durable session watch with
 *  `wake` delivery is `kind: "session"` and names the chat it waits on in
 *  `sourceSessionId`; a package wait (`polyth_wait`) carries its own kind
 *  (`pid`, `file`, `seconds`, `github-run`…) and label. `SessionProjection.waits`
 *  keeps the armed ones, folded from `session/wait-armed` and
 *  `session/wait-ended` by `foldSessionWaits`. Polyth-originated: not runtime
 *  turn content, not model-visible. Old reducers ignore both types. */
export interface SessionWait {
  id: string;
  kind: string;
  /** The producer's short label ("the process 123 (node)", a CI run). A
   *  `session` wait has none: a reader resolves the waited-on chat's title
   *  from the chats it may read, so no title crosses a sharing boundary. */
  label?: string;
  sourceSessionId?: string;
  sourceProjectId?: string;
  /** ms epoch it was armed. */
  since: number;
  /** ms epoch after which it ends as timed out, when it is bounded. */
  deadline?: number;
}
export const SESSION_WAIT_ARMED_EVENT = "session/wait-armed" as const;
export const SESSION_WAIT_ENDED_EVENT = "session/wait-ended" as const;
export interface SessionWaitEndedData {
  id: string;
  /** fired, cancelled, timed-out, removed… — informational only. */
  outcome?: string;
  /** A person cancelled it from the chat (`SessionService.cancelWait`). The
   *  agent did not, so the chat's next turn is told. */
  by?: "person";
  byUserId?: string;
}
export type SessionWaitChange =
  | { op: "armed"; wait: SessionWait }
  | { op: "ended"; id: string; outcome?: string };
/** At most this many armed waits are kept on one projection; the oldest go first. */
export const SESSION_WAITS_MAX = 16;

/** The projection's armed waits after one change. Re-arming an id replaces
 *  it; ending an unknown id changes nothing. Returns undefined for none, so
 *  the field disappears instead of lingering as an empty list. */
export function foldSessionWaits(
  waits: readonly SessionWait[] | undefined,
  change: SessionWaitChange,
): SessionWait[] | undefined {
  const kept = (waits ?? []).filter((wait) => wait.id !== (change.op === "armed" ? change.wait.id : change.id));
  const next = change.op === "armed" ? [...kept, change.wait].slice(-SESSION_WAITS_MAX) : kept;
  return next.length > 0 ? next : undefined;
}

/** `tool/keep-running`: a person (or, when nobody answered, an enabled
 *  Judgment use) told Polyth that one open call is just slow and silent, so
 *  its silence stop is off (the hard execution ceiling stays). With
 *  `via: "activity"` Polyth saw the call's own processes working and gave it
 *  one more silence window from the event's time; it can repeat.
 *  Polyth-originated: not runtime turn content, not model-visible. Old
 *  reducers ignore the unknown type. */
export const TOOL_KEEP_RUNNING_EVENT = "tool/keep-running" as const;
export interface ToolKeepRunningData {
  callId: string;
  byUserId?: string;
  /** Set when a judge or Polyth's process check kept it, never by a click. */
  via?: "judge" | "activity";
  /** The Judgment use that decided (with `via: "judge"`). */
  useId?: string;
  /** How many processes of the call were running (with `via: "activity"`). */
  processes?: number;
}
/** Who may keep a call running, as `keepToolRunning` options: a person's id,
 *  or a server-side judge (`via: "judge"` with its use id). The HTTP route
 *  only ever passes the signed-in person's id. */
export interface KeepToolRunningOptions {
  userId?: string;
  via?: "judge";
  useId?: string;
}

/** How long a command may stay silent before Polyth stops it, per Space. */
export const TOOL_SILENCE_MINUTES = [10, 20, 30, 60] as const;
export type ToolSilenceMinutes = typeof TOOL_SILENCE_MINUTES[number];
export const DEFAULT_TOOL_SILENCE_MINUTES: ToolSilenceMinutes = 10;
/** No tool call runs longer than this, whatever the silence limit is. */
export const TOOL_HARD_LIMIT_MINUTES = 60;
export interface ToolSilenceLimit {
  minutes: ToolSilenceMinutes;
  /** Recent earlier limits, oldest first, each with the time it ended. */
  earlier?: Array<{ minutes: ToolSilenceMinutes; until: number }>;
}
export const isToolSilenceMinutes = (value: unknown): value is ToolSilenceMinutes =>
  (TOOL_SILENCE_MINUTES as readonly unknown[]).includes(value);
/** The limit for a silence that began at `since`: the one set at that time, so
 *  a lower limit never stops a call that is already quiet at once. */
export const toolSilenceMinutesAt = (limit: ToolSilenceLimit, since: number): ToolSilenceMinutes =>
  limit.earlier?.find((entry) => since < entry.until)?.minutes ?? limit.minutes;

export interface TurnResumeCancelledData {
  turnId?: string;
  /** "user" cancelled the wait, "model-switch" continued on another model,
   *  "resumed" the scheduled resend fired. */
  reason: "user" | "model-switch" | "resumed";
}
export interface TokenUsage { input: number; output: number; reasoning?: number; cacheRead?: number; cacheWrite?: number }
export interface UsageRecordedData {
  model: ModelRef;
  tokens: TokenUsage;
  cost?: number;
  costSource?: TelemetryQuality;
  /** Canonical turn/harness context when the adapter can provide it. */
  turnId?: string;
  harnessId?: string;
  agentKind?: "main" | "subagent";
  /** Normalized observation quality; legacy adapters may omit it. */
  quality?: "exact" | "derived" | "estimated";
  /** The counters sum several model requests (a turn total or the remainder of
   * one), so they count toward totals but do not describe the live context. */
  aggregate?: boolean;
  /** Lifetime of the prompt cache this request wrote, when the provider
   * reports it (Anthropic's 5-minute / 1-hour `cache_creation` split). Absent
   * when the request wrote no cache or the provider does not say. */
  cacheTtlMs?: number;
}
export interface ContextWindowState {
  limitTokens?: number;
  usedTokens?: number;
  remainingTokens?: number;
  fraction?: number;
  source: TelemetryQuality;
  updatedAt: number;
  compaction?: { active?: boolean; lastAt?: number };
  /** Invalidates occupancy when the harness or runtime generation changes. */
  harnessId?: string;
  generation?: number;
}
/** What a person can recognise in a context window, biggest differences first.
 *  `other` is what the harness cannot attribute; it is never folded into a
 *  named group. */
export const CONTEXT_GROUPS = ["files", "conversation", "tools", "instructions", "memory", "other"] as const;
export type ContextGroup = (typeof CONTEXT_GROUPS)[number];
/** Counts only: no text, names or paths. The groups add up to `totalTokens`. */
export interface ContextBreakdown {
  totalTokens: number;
  groups: Record<ContextGroup, number>;
}
/** Why the agent stopped remembering the older messages word for word. */
export type MemoryShortenedReason = "compacted" | "process" | "copy" | "project" | "agent" | "rewind";
export interface MemoryShortenedDto {
  count: number;
  last?: { at: number; reason: MemoryShortenedReason };
}
export interface RuntimeCommandDescriptor {
  id: string;
  name: string;
  description?: string;
  owner: "native";
  harnessId: string;
  acceptsArguments?: boolean;
  argumentHint?: string;
  aliases?: string[];
  availability?: "session" | "runtime" | "static";
  invocation: "raw-native-input";
}
export interface RuntimeAttachmentSupport {
  modalities: Partial<Record<AttachmentModality, FeatureSupport>>;
}

/**
 * What the server knows about the session's live runtime, as the composer
 * consumes it. `attachmentSupport` is the harness level only; the composer
 * intersects it with the next-turn model's capabilities using `remote` and
 * `materializeAvailable` so both sides compute delivery from the same inputs.
 */
export interface RuntimeFeaturesDto {
  capabilities: RuntimeCapabilities;
  commands: RuntimeCommandDescriptor[];
  contextWindow?: ContextWindowState;
  /** Whether the current runtime has produced telemetry, can produce it but
   * has no sample yet, or does not implement it. A reported zero is therefore
   * distinct from missing telemetry. */
  telemetry?: {
    usage: { status: "reported" | "unavailable" | "unsupported" };
    context: { status: "reported" | "unavailable" | "unsupported" };
  };
  attachmentSupport: Partial<Record<AttachmentModality, FeatureSupport>>;
  /** The session's execution root lives on another host. */
  remote: boolean;
  /** Staged uploads can be copied into the execution root. */
  materializeAvailable: boolean;
  /** The live runtime can say what fills the context (`AgentRuntime.contextBreakdown`). */
  contextBreakdown?: true;
}
export interface RuntimeCommandSupport {
  discovery: FeatureSupport;
  invoke: "raw-native-input" | "unsupported";
}
export interface GoalAttachedData { objective: string; budgetTokens?: number; maxContinuations?: number }
export interface GoalAuditData { verdict: "keep" | "done" | "stuck"; consecutiveStuck: number; note?: string }
export interface ContextPinnedData { sourceEventSeq: number }
export interface ContextUnpinnedData { sourceEventSeq: number }
export interface SessionCompactedData {
  backendEventId?: string;
}
export interface CompactionPartRecordedData {
  partId: string;
  messageId?: string;
  auto?: boolean;
}
export interface GoalContextRestoredData {
  compactionSeq: number;
  sourceMessageSeq: number;
}
export interface ContextRestoredData {
  compactionSeq: number;
  sourceMessageSeq: number;
  pinnedSourceSeqs: number[];
}
export interface SessionRewoundData {
  /** The reverted user/message seq. That message and its following tail are hidden. */
  atSeq: number;
  restoredText?: string;
  /** What the rollback did to the files on disk. Absent on markers written
   *  before file rollback existed (and by older clients): files untouched. */
  files?: RewindFilesOutcome;
}
export interface SessionRewindClearedData {
  /** Seq of the session/rewound marker being resolved. */
  rewindSeq: number;
  /** True when a new send replaces the hidden tail; false/absent means redo. */
  replaced?: boolean;
  /** Files a redo put back as they were before the rollback. */
  files?: { restored: number; kept: number };
}

// ------------------------------------------------- workspace checkpoints
//
// The server snapshots a session's checkout at every turn it admits (before
// the prompt reaches the runtime) and again when that turn stops. A rewind may
// then put the files that turn changed back, file by file, only where the
// file still holds exactly what the agent left. Event type:
// `workspace/checkpoint` (ignorable; never model history).

/** Why a checkpoint could not be taken. */
export type WorkspaceCheckpointUnavailable =
  | "not-git"
  | "remote"
  | "timeout"
  | "error"
  | "service-missing";

export interface WorkspaceCheckpointData {
  /** Seq of the user/message whose admitted turn this checkpoint brackets. */
  promptSeq: number;
  phase: "before" | "after";
  /** Snapshot commit (a full working-tree tree, ignore rules honoured). */
  commit?: string;
  /** Repository top-level the snapshot covers. */
  root?: string;
  unavailable?: WorkspaceCheckpointUnavailable;
  /** Repo-relative paths left out of the snapshot (too large), capped. */
  skipped?: string[];
  skippedMore?: number;
}

/** Why a rollback leaves every file as it is. */
export type RewindFilesUnavailableReason =
  | "no-changes"
  | "not-git"
  | "remote"
  | "no-snapshot"
  | "mid-turn"
  | "branch-changed"
  | "service-missing"
  | "error";

/** Why one changed file stays as it is. */
export type RewindFileKeepReason =
  /** Its content differs from what the agent left: someone edited it since. */
  | "changed-after"
  /** Another chat was working in this checkout while it changed. */
  | "other-chat"
  /** It changed between this chat's turns, outside them. */
  | "between-steps"
  /** It was too large to snapshot. */
  | "too-large"
  /** A submodule or another entry the rollback cannot write. */
  | "unsupported"
  /** Writing it failed (permissions, disk). */
  | "write-failed";

export interface RewindFileChange {
  /** Repo-relative path. */
  path: string;
  /** What the agent did to it: rollback undoes that. */
  kind: "modified" | "added" | "deleted";
  additions?: number;
  deletions?: number;
  binary?: boolean;
  /** Changed by a command, not an edit tool; attributed because no other
   *  chat worked in the checkout meanwhile. */
  byCommand?: boolean;
}

export interface RewindFileKept {
  path: string;
  reason: RewindFileKeepReason;
}

/** GET /api/sessions/:id/rewind/preview?atSeq= — what a rollback to that
 *  message would do to the files. Read-only. */
export interface RewindFilesPreview {
  /** False: the rollback is conversation-only; `reason` says why. */
  available: boolean;
  reason?: RewindFilesUnavailableReason;
  /** The session's turn is still running; files restore only after it stops. */
  turnRunning: boolean;
  restore: RewindFileChange[];
  keep: RewindFileKept[];
}

/** Persisted on `session/rewound.files`. Lists are capped; counts are exact. */
export interface RewindFilesOutcome {
  /** restored: files were put back; kept: the person chose conversation only;
   *  unavailable: nothing could be put back (`reason`). */
  mode: "restored" | "kept" | "unavailable";
  reason?: RewindFilesUnavailableReason;
  restored: number;
  kept: number;
  /** Snapshot of the checkout just before the rollback wrote anything. */
  undo?: string;
  /** Snapshot right after the rollback: what a redo compares against. */
  rolled?: string;
  root?: string;
  /** Restored repo-relative paths (capped at 500). */
  paths?: string[];
  keptFiles?: RewindFileKept[];
}

/** GET /api/sessions/:id/rewind/clear/preview — what a redo would put back. */
export interface RewindRestorePreview {
  restore: number;
  /** Files changed since the rollback: a redo leaves them as they are. */
  keep: RewindFileKept[];
}

// ---------------------------------------------------------------- fork lineage

/** Editable composer seed carried by a per-message fork marker. Never
 *  model-visible: the target prompt is excluded from the child history and
 *  exists only as this draft until the user sends it. */
export interface ForkDraft {
  text: string;
  attachments?: AttachmentRef[];
  memory?: MemoryNarrowing;
}

/** `session/forked` marker payload (ignorable). Legacy whole-session markers
 *  carry only `fromSessionId` (+ optional `atSeq`); per-message forks add the
 *  excluded prompt seq, the copied-through seq, and the draft seed. */
export interface SessionForkedData {
  fromSessionId: string;
  /** Legacy whole-session fork bound: events copied up to and including atSeq. */
  atSeq?: number;
  /** Per-message fork: the excluded source `user/message` seq. */
  sourceAtSeq?: number;
  /** Highest source seq copied into the child prefix (0 = empty prefix). */
  copiedThroughSeq?: number;
  draft?: ForkDraft;
}

/** Typed fork response: the child ref plus the lineage/draft the client
 *  persists before navigating to the child. */
export interface ForkResult extends SessionRef {
  fromSessionId?: string;
  sourceAtSeq?: number;
  draft?: ForkDraft;
}

// ---------------------------------------------------------------- M3 workflows: multirun / fusion / walkthrough

export type MultirunRunStatus = "pending" | "running" | "completed" | "failed";
export interface MultirunRunDto {
  id: string; model?: ModelRef; agent?: string; status: MultirunRunStatus;
  output: string; tokens?: TokenUsage; cost?: number; error?: string;
  /** Wall-clock lifecycle supplied by the runner when available. */
  startedAt?: number; finishedAt?: number;
}
export interface MultirunDto { id: string; prompt: string; runs: MultirunRunDto[]; pickedRunId?: string }

export interface MultirunStartedData { multirunId: string; prompt: string; runs: Array<{ runId: string; model?: ModelRef; agent?: string }> }
export interface MultirunRunProgressData {
  multirunId: string; runId: string; status: MultirunRunStatus; output: string;
  tokens?: TokenUsage; cost?: number; error?: string;
  startedAt?: number; finishedAt?: number;
}
export interface MultirunCompletedData { multirunId: string }
export interface MultirunPickedData { multirunId: string; runId: string }

export type WorkflowPipeMode = "direct" | "ancestors";
export type WorkflowPermissionPolicy = "auto" | "manual";
export type WorkflowNodeStatus = "queued" | "running" | "done" | "error" | "skipped" | "stopped";
export type WorkflowRunStatus = "running" | "done" | "error" | "stopped";
/** A review unit's parsed decision. Only `changes-requested` sends work back. */
export type WorkflowReviewVerdict = "approved" | "changes-requested";
export type WorkflowCategory = "development" | "visual" | "research" | "review" | "devops" | "general";
export type WorkflowExecutionProfile = "balanced" | "economy" | "quality" | "single-harness" | "multi-harness-economy";

export interface WorkflowNodeDto {
  id: string;
  role: string;
  prompt: string;
  model?: ModelRef;
  /** Auto route. When present the run resolves this node's model at launch
   * instead of pinning `model`: the inherited chat/launch model while it is
   * allowed and compatible with the node's harness, otherwise the first
   * allowed entry. An empty list allows every model; when a pinned node
   * harness differs from the launch harness, the model stays unset so the
   * selected harness chooses its own default. */
  allowedModels?: ModelRef[];
  /** Routing role from the launcher's delegation policy (Settings →
   * Orchestration): `explore`, `implement`, `verify`, `review`, `vision`,
   * `write` or a `custom-…` id. While that person routes By role, the unit
   * runs on the role's first usable model, chosen when the unit starts. In
   * Auto mode, for system runs and when no model of the role is usable, the
   * unit keeps the route this node resolves to without the role. */
  routingRole?: string;
  agent?: string;
  /** Absent preserves the project's existing harness selection. */
  harness?: HarnessSelection;
  /** Presentation grouping; each member remains an ordinary DAG execution unit. */
  group?: string;
  kind?: "lead" | "worker" | "review";
  position?: { x: number; y: number };
}

export interface WorkflowEdgeDto {
  id: string;
  source: string;
  target: string;
}

export interface WorkflowRunOptionsDto {
  pipe?: WorkflowPipeMode;
  permissions?: WorkflowPermissionPolicy;
  maxParallel?: number;
  nodeTimeoutMs?: number;
  /** How many times a review unit may send work back to the units directly
   * before it (0 disables the loop). Default 2, at most 5. */
  reviewRounds?: number;
}

export interface WorkflowDto {
  id: string;
  projectId: string;
  name: string;
  description?: string;
  category?: WorkflowCategory;
  profile?: WorkflowExecutionProfile;
  /** Canonical bundled definitions are read-only; customization creates a copy. */
  builtin?: boolean;
  preset?: { id: string; version: number };
  /** Legacy definitions without a revision begin at revision zero. */
  revision?: number;
  nodes: WorkflowNodeDto[];
  edges: WorkflowEdgeDto[];
  defaults?: WorkflowRunOptionsDto;
  createdAt: number;
  updatedAt: number;
}

export interface WorkflowPreferencesDto {
  selectedId?: string;
  pinnedIds: string[];
  recentIds: string[];
  /** Ordering only; categories never constrain project behavior or access. */
  category?: WorkflowCategory;
}

export interface WorkflowLaunchOptionsDto {
  /** Reuse for the same launch after a lost response; a different intent conflicts. */
  clientOperationId?: string;
  attachments?: AttachmentRef[];
  context?: "recent" | "request";
  sourceMessageSeq?: number;
  /** Defaults captured from the parent chat for nodes without assignments. */
  model?: ModelRef;
  harness?: HarnessSelection;
  agent?: string;
  /** What the launcher already located, one line each (`path:line — fact`).
   * Every unit receives them and is told not to search for them again. */
  facts?: string[];
  /** Wake the parent chat's agent when the run settles or waits for a fix or
   * a review decision. Set by the workflow agent tool. */
  wake?: boolean;
}

/** How the result of a settled run was used. `accepted`: as delivered;
 * `reworked`: kept after more work outside the run; `discarded`: not used. */
export type WorkflowRunOutcomeValue = "accepted" | "reworked" | "discarded";

export interface WorkflowRunOutcomeDto {
  value: WorkflowRunOutcomeValue;
  note?: string;
  at: number;
  /** Who recorded it: the person, or the parent chat's agent. Never an id. */
  by: "person" | "agent";
}

export interface WorkflowOutcomeInputDto {
  value: WorkflowRunOutcomeValue;
  note?: string;
}

/** Settled runs of one template, counted for comparing routes of work. */
export interface WorkflowOutcomeSummaryDto {
  workflowId: string;
  name: string;
  runs: number;
  done: number;
  error: number;
  stopped: number;
  accepted: number;
  reworked: number;
  discarded: number;
  /** Settled runs nobody recorded an outcome for. */
  unrecorded: number;
  /** Units that ran, and how many of them a review sent back at least once. */
  units: number;
  reworkedUnits: number;
}

export interface WorkflowRunOutcomeData {
  runId: string;
  outcome: WorkflowRunOutcomeDto;
}

export interface WorkflowRunContextDto {
  conversation?: string;
  attachments?: AttachmentRef[];
  sourceMessageSeq?: number;
}

export interface WorkflowRetryInputDto {
  nodeId: string;
  clientOperationId?: string;
  replacement?: Pick<WorkflowNodeDto, "model" | "harness" | "agent">;
  /** Also keep the replacement route on the run's template, so every later
   * run of it uses it. A bundled template keeps it as this project's route. */
  saveToWorkflow?: boolean;
}

/** How Judgment classified a review report that carried no explicit verdict
 * line. Additive and optional: `verdict` stays the applied decision, and
 * `uncertain` here means none was applied and a person should look. */
export interface WorkflowReviewJudgmentDto {
  verdict: WorkflowReviewVerdict | "uncertain";
  topChoice: "approved" | "changes_requested" | "cannot_tell";
  topProbability: number;
  margin: number;
  probabilities: { approved: number; changes_requested: number; cannot_tell: number };
}

/** One finding from a review report. Blockers send work back; notes are
 * optional suggestions that never do. */
export interface WorkflowReviewFindingDto {
  severity: "blocker" | "note";
  path?: string;
  line?: number;
  message: string;
}

/** A blocker an executor deliberately did not change, with its reason. */
export interface WorkflowDisputeDto {
  finding: string;
  reason: string;
}

/** What a person decides once the review rounds are spent. */
export type WorkflowReviewDecision = "accepted" | "another-round" | "timed-out";

/** A review the run holds because its rounds are spent and blockers remain:
 * each open blocker next to the builder's matching reply, if any. */
export interface WorkflowReviewDecisionRequestDto {
  items: Array<{ finding: WorkflowReviewFindingDto; reply?: string }>;
  /** False once the extra rounds a person can grant are used up. */
  canAnotherRound: boolean;
}

export interface WorkflowDecisionInputDto {
  nodeId: string;
  action: "accept" | "another-round";
  /** Guidance for the executors; another-round only. */
  note?: string;
  clientOperationId?: string;
}

export interface WorkflowRunNodeDto {
  id: string;
  role: string;
  status: WorkflowNodeStatus;
  sessionId?: string;
  model?: ModelRef;
  agent?: string;
  harness?: HarnessSelection;
  /** The routing role that chose `model` and `harness` for this pass; absent
   * when the unit runs on its own route. */
  routedRole?: string;
  group?: string;
  attempt?: number;
  /** Only true when the server can prove that restarting this unit is safe. */
  retryable?: boolean;
  /** The unit failed before its turn was admitted and the running run holds
   * it for a person: a retry, with another route if needed, continues it in
   * place. Cleared when the run moves on without it. */
  needsFix?: boolean;
  /** 1 on the first pass; incremented each time a review sends the unit's work
   * back (executors) or the unit re-runs on reworked upstream output. */
  round?: number;
  /** Review units only: the decision parsed from the latest completed report. */
  verdict?: WorkflowReviewVerdict;
  /** Review units only: set when Judgment, not a verdict line, produced the decision. */
  judgment?: WorkflowReviewJudgmentDto;
  /** Review units only: the findings listed in the latest report. */
  findings?: WorkflowReviewFindingDto[];
  /** Review units only: the most rounds the run allows this gate right now. */
  roundLimit?: number;
  /** Review units only: the run waits for a person to settle the open blockers. */
  needsDecision?: WorkflowReviewDecisionRequestDto;
  /** Review units only: how the open blockers were settled. */
  decision?: WorkflowReviewDecision;
  /** Review units only: what the person asked of the extra round they granted,
   * until the gate reviews again. */
  decisionNote?: string;
  /** Executors only: blockers deliberately left unchanged in the latest round. */
  disputes?: WorkflowDisputeDto[];
  activity?: string;
  prompt?: string;
  output?: string;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface WorkflowRunDto {
  id: string;
  workflowId: string;
  /** Owning project and parent log are included for project-wide monitoring. */
  projectId?: string;
  parentSessionId?: string;
  name: string;
  input: string;
  clientOperationId?: string;
  context?: WorkflowRunContextDto;
  /** Immutable definition used by this execution, including after edits/restarts. */
  definition?: WorkflowDto;
  result?: string;
  interrupted?: boolean;
  retryOf?: string;
  /** Effective options make an honest full-run retry possible after navigation. */
  options?: Required<WorkflowRunOptionsDto>;
  status: WorkflowRunStatus;
  startedAt: number;
  finishedAt?: number;
  layers: string[][];
  nodes: WorkflowRunNodeDto[];
  /** Code locations the launcher and the finished units reported, one line
   * each. Later units receive them instead of searching again. */
  facts?: string[];
  /** How the settled run's result was used, once someone records it. */
  outcome?: WorkflowRunOutcomeDto;
  /** The parent chat's agent is woken when the run settles or waits. */
  wake?: boolean;
}

export interface WorkflowRunStartedData {
  runId: string;
  workflowId: string;
  projectId?: string;
  parentSessionId?: string;
  name: string;
  input: string;
  clientOperationId?: string;
  context?: WorkflowRunContextDto;
  definition?: WorkflowDto;
  retryOf?: string;
  options?: Required<WorkflowRunOptionsDto>;
  startedAt: number;
  layers: string[][];
  nodes: WorkflowRunNodeDto[];
  /** The parent chat's agent started the run and is woken to steer it. */
  wake?: boolean;
}

export interface WorkflowNodeProgressData {
  runId: string;
  nodeId: string;
  node: WorkflowRunNodeDto;
}

export interface WorkflowRunCompletedData {
  runId: string;
  status: WorkflowRunStatus;
  finishedAt: number;
  result?: string;
  interrupted?: boolean;
}

export interface FusionWeightDto { model: string; weight: number }
export interface FusionSourceDto { model: string; answer: string }
export type FusionStatus = "running" | "completed" | "failed";
export interface FusionDto {
  id: string; answer: string; weights: FusionWeightDto[]; disagreements: string[];
  sources: FusionSourceDto[]; status: FusionStatus; error?: string;
}

export interface FusionStartedData { fusionId: string; prompt: string; models: string[] }
export interface FusionCompletedData {
  fusionId: string; status: FusionStatus; answer: string;
  weights: FusionWeightDto[]; disagreements: string[];
  sources: FusionSourceDto[]; error?: string;
}

export type WalkthroughStepStatus = "pending" | "approved" | "rejected";
export interface WalkthroughStepDto { file: string; explanation: string; diff: string; status: WalkthroughStepStatus }

export interface WalkthroughStepApprovedData { stepIndex: number; file: string }
export interface WalkthroughStepRejectedData { stepIndex: number; file: string }

export interface AttachmentRef {
  id: string;
  name: string;
  mime: string;
  size: number;
  /** Display/download URL. Required (http/https) for kind "url"; for project
   *  files it is the sanitized raw endpoint and purely presentational. */
  url?: string;
  /** Attachment class; absent means "file" (backward compatible). */
  kind?: "file" | "image" | "range" | "url" | "browser-context";
  /** Repository-relative path for file/image/range attachments. */
  path?: string;
  /** Omitted retains the session execution-root compatibility behavior. */
  repositoryId?: string;
  /** 1-based inclusive line range (kind "range" only). */
  range?: [number, number];
  /** Structured browser page/element/area/text context (kind "browser-context"). */
  browserContext?: BrowserContext;
}

export const PROMPT_HISTORY_DEFAULT_LIMIT = 40;
export const PROMPT_HISTORY_MIN_LIMIT = 1;
export const PROMPT_HISTORY_MAX_LIMIT = 200;

export function clampPromptHistoryLimit(value: unknown, fallback = PROMPT_HISTORY_DEFAULT_LIMIT): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(PROMPT_HISTORY_MAX_LIMIT, Math.max(PROMPT_HISTORY_MIN_LIMIT, n));
}

/** Composer prompt-history navigation. `session` is the active conversation;
 *  `space` is every eligible session in the current Space. Legacy stored
 *  `"server"` values mean `space` — there is no cross-Space user history. */
export type PromptHistoryScope = "session" | "space";

export function parsePromptHistoryScope(value: unknown): PromptHistoryScope {
  if (value === "space" || value === "server") return "space";
  return "session";
}

/** One submitted composer payload, oldest-first / newest-last in API responses. */
export interface PromptHistoryEntryDto {
  id: string;
  sessionId: string;
  projectId: string;
  /** Session worktree when the prompt was stored; empty/absent means the project root. */
  worktreePath?: string;
  seq: number;
  time: number;
  text: string;
  attachments: AttachmentRef[];
}

export interface PromptHistoryDto {
  entries: PromptHistoryEntryDto[];
}

/** Lightweight conversation navigation, newest first. No attachments or turn output. */
export interface SessionPromptDto {
  id: string;
  seq: number;
  preview: string;
}

export interface SessionPromptPageDto {
  prompts: SessionPromptDto[];
  /** Exclusive sequence cursor for the next older page; null at history start. */
  beforeSeq: number | null;
}

/** One message as the timeline shows it: a person's words or an agent's, never tools, reasoning, hidden or rewound text. */
export interface SaidMessage {
  /** The id the browser's model gives the same message: a user message's event id, an assistant message's `partId` (else its event id). */
  id: string;
  sessionId: string;
  /** Canonical event seq (reveal target). */
  seq: number;
  role: "user" | "assistant";
  /** Shown text, whole (markdown). */
  text: string;
  time: number;
  /** The client's id of this submission, when the browser sent one. */
  clientOperationId?: string;
  attachments?: AttachmentRef[];
  /** A short remark before more work in the same turn ("Let me look first"): the answer follows. */
  aside?: true;
}
/** Position in a merged, time-ordered list of several chats. */
export interface SaidCursor { time: number; sessionId: string; seq: number }
export interface SaidQuery {
  /** The chats of one conversation, 1..400. */
  sessionIds: readonly string[];
  /** Only messages with from <= time < to (ms). */
  from?: number;
  to?: number;
  /** 1..500, default 200. */
  limit?: number;
  /** Exclusive: only messages older than this position. */
  before?: SaidCursor;
}
/** `messages` oldest first; `before` continues to older ones, null at the start of the history. */
export interface SaidPage { messages: SaidMessage[]; before: SaidCursor | null }
export interface SaidSearchQuery extends SaidQuery { q: string; role?: "user" | "assistant" }
export interface SaidSearchHit {
  id: string; sessionId: string; seq: number; role: "user" | "assistant"; time: number;
  /** Bounded plain-text excerpt and the `[start, end)` ranges in it that matched. */
  snippet: string; ranges: Array<[number, number]>;
}
/** `hits` newest first. `total` counts every match in the range, before paging.
 *  `close`: nothing matched as typed; these hold the nearest words, listed in `words`. */
export interface SaidSearchPage { hits: SaidSearchHit[]; total: number; before: SaidCursor | null; close?: { words: string[] } }
export interface SaidDaysQuery { sessionIds: readonly string[]; from?: number; to?: number; timeZone: string }
/** A day (in `timeZone`) that holds something said. */
export interface SaidDay {
  /** YYYY-MM-DD */
  day: string;
  /** Time of its first and last message. */
  from: number; to: number;
  user: number; assistant: number;
  /** The person's first words that day on one plain line, at most 160 characters. */
  gist?: string;
}

/** Display-only: remove complete leading internal recovery blocks. */
export function stripRecoveryContextBlocks(text: string): string {
  const leading = /^\s*<(polyth-(?:runtime-epoch-recovery|compaction-recovery|context-pressure))\b[^>]*>[\s\S]*?<\/\1>\s*/;
  let visible = text;
  while (true) {
    const next = visible.replace(leading, "");
    if (next === visible) return visible;
    visible = next;
  }
}
export interface ModelRef { providerID: string; modelID: string; variant?: string }
/** Model identity once it crosses a harness boundary. Runtime-local APIs may
 * keep using ModelRef because their harness is already fixed by the runtime. */
export interface HarnessModelRef extends ModelRef { harnessId: string }
export interface HarnessAgentRef { harnessId: string; agent: string }

/** An explicit recovery route.  Supplying `harness` makes the resume use the
 * same safe switch-before-send transaction as a normal submitted turn; an
 * absent harness continues on the current runtime leg. */
export interface ResumeTurnOptions {
  model?: ModelRef;
  harness?: HarnessSelection;
  /** Compact the native context before resending; defaults to the pending
   *  plan's `compactFirst`. Ignored across a harness switch, where the old
   *  runtime's context is not the one that continues. */
  compact?: boolean;
}

/** Browser-local execution choices for a conversation that does not exist
 * yet. The server receives these atomically when the first send materializes
 * the canonical session. */
export interface DraftExecutionConfig {
  harnessSelection: HarnessSelection;
  /** Browser-only intent bit: distinguishes untouched Auto from a user who
   * explicitly chose Auto over a project default. */
  harnessSelectionExplicit?: boolean;
  model?: HarnessModelRef;
  profileId?: string;
  agent?: HarnessAgentRef;
  thinking?: string;
  mode?: string;
  features?: Record<string, boolean>;
}

// Model-visible derivation: these types feed deriveMessages()
export const MODEL_VISIBLE_TYPES = [
  "user/message",
  "assistant/message",
  "tool/call",
  "tool/result",
  "tool/error",
  "question/asked",
  "question/answered",
  "package/attached",
  "package/context",
] as const;

export interface ModelMessage {
  role: "user" | "assistant" | "tool";
  parts: Array<
    | { type: "text"; text: string }
    | { type: "reasoning"; text: string }
    | { type: "file"; name: string; mime: string; path?: string; url?: string; range?: [number, number] }
    | { type: "tool-call"; callId: string; tool: string; input: JsonObject }
    | { type: "tool-result"; callId: string; tool: string; output: string; isError?: boolean }
  >;
}

// ---------------------------------------------------------------- session service

/** How a session title was chosen. `polyth` is the prompt-derived fallback the
 * canonical layer writes before a harness can refine it; `placeholder` is the
 * untitled default. `generated` is a package-owned semantic title. Harnesses
 * must treat prompt fallbacks/placeholders as refinable and
 * `manual`/`native`/`generated` as final. */
export type SessionTitleSource = "manual" | "native" | "generated" | "polyth" | "placeholder";

/** What woke the automation that started a session. */
export type SessionOriginWake = "schedule" | "heartbeat" | "event" | "manual" | "alert";
export const SESSION_ORIGIN_WAKES: readonly SessionOriginWake[] = ["schedule", "heartbeat", "event", "manual", "alert"];

/** A session a package's automation started without a person — an agent's
 * own conversation, a monitoring incident chat. Lists use it to hide such
 * sessions on request and to draw them as automation rather than as chats. */
export interface SessionOrigin {
  /** Owning package id, a short lowercase id (`agents`, `monitoring`). */
  source: string;
  /** What woke it when the session started. A long-lived agent conversation
   * keeps the first wake; the owning package knows the later ones. */
  wake: SessionOriginWake;
  /** Who started it, as people know it: the agent's name, "Monitoring".
   * Plain text, at most 80 characters. */
  label: string;
  /** The owning package's own id of it (the agent's id), so that what its
   * sessions open leads back to it. */
  id?: string;
}

/** The chat an agent worked in when it opened another one that stands on its
 * own (no `parentId` leads back). Ids only: who may read the opened chat need
 * not be able to read that one. */
export interface SessionOpener {
  sessionId: string;
  /** The `source` and `id` of that chat's `SessionOrigin`, when an automation
   * worked there. */
  source?: string;
  id?: string;
}

/** A well-formed origin, or null. The label is trimmed, single-line and cut
 * to 80 characters. */
export function normalizeSessionOrigin(value: unknown): SessionOrigin | null {
  const raw = value && typeof value === "object" ? value as Partial<Record<keyof SessionOrigin, unknown>> : null;
  if (!raw || typeof raw.source !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(raw.source)) return null;
  if (!SESSION_ORIGIN_WAKES.includes(raw.wake as SessionOriginWake)) return null;
  const label = typeof raw.label === "string" ? raw.label.replace(/\s+/g, " ").trim().slice(0, 80).trim() : "";
  if (!label) return null;
  const id = typeof raw.id === "string" && SESSION_ORIGIN_ID.test(raw.id) ? raw.id : undefined;
  return { source: raw.source, wake: raw.wake as SessionOriginWake, label, ...(id ? { id } : {}) };
}

const SESSION_ORIGIN_ID = /^[\w.:-]{1,128}$/;

/** `source:id` of a `SessionSummaryQuery.openedBy` filter, as HTTP carries it. */
export function parseSessionOpener(value: string): { source: string; id: string } | null {
  const [, source, id] = /^([a-z][a-z0-9-]{0,39}):(.+)$/.exec(value) ?? [];
  return source && id && SESSION_ORIGIN_ID.test(id) ? { source, id } : null;
}

export interface CreateSessionInput {
  projectId: string;
  /** Advanced membership selection; omitted means all Project repositories. */
  repositoryIds?: readonly string[];
  /** Trusted checkout-owner seam. Public creation accepts IDs, never paths. */
  workspace?: SessionWorkspace;
  harness?: HarnessSelection;
  title?: string;
  /** Internal seam: the canonical title provenance at the moment a runtime is
   * asked to create/reset/resume. Lets a title-emulating harness distinguish a
   * Polyth prompt fallback (refinable) from a user/native/generated title (final). */
  titleSource?: SessionTitleSource;
  model?: ModelRef;
  agent?: string;
  parentId?: string;      // subagent / fork parent
  /** Immutable package-owned session kind (for example `playground`).
   * Omitted means an ordinary chat. See `SessionProjection.purpose`. */
  purpose?: string;
  /** Internal seam: the automation that starts this session when no person
   * does. HTTP session-create must not accept it. See `SessionProjection.origin`. */
  origin?: SessionOrigin;
  /** Internal seam: an agent opens this chat as one of its own. HTTP
   * session-create must not accept it. See `SessionProjection.openedBy`. */
  openedBy?: SessionOpener;
  /** Internal seam: an agent delegates this chat (`agent.spawn`). HTTP
   * session-create must not accept it. See `SessionProjection.delegated`. */
  delegated?: true;
  worktreeId?: string;
  /** absolute path of a git worktree; when set the session's runtime uses it as cwd */
  worktreePath?: string;
  /** Session folder (`SessionFolderDto.id`) of the same project the chat is
   * created in; any other id is refused. See `SessionProjection.folderId`. */
  folderId?: string;
  /**
   * Internal seam: isolation allocates this so the managed worktree marker
   * matches the session. HTTP session-create must not accept a client id.
   */
  id?: string;
  /**
   * Internal seam: `id` was derived from a client's create-operation key, and
   * the chat may be created under another id the server reserved for a process
   * kept ready (docs/architecture/multi-harness.md#a-process-kept-ready). The
   * service calls this with that id before it writes the row; it must record
   * durably that the key now means that id, or throw. HTTP session-create
   * must not accept it from a client; it is never stored or forwarded.
   */
  idAlias?: (reservedId: string) => void | Promise<void>;
  /** Immutable isolation origin; persisted on the projection through restarts. */
  isolation?: SessionIsolation;
  /** Existing OpenCode session to adopt rather than create. Internal adapter seam. */
  backendSessionId?: string;
  /** The audience a person chose for this chat before it existed (Spaces
   *  §14.3), applied under their sharing rights before anyone reads it, so the
   *  agent knows from its first turn that others are here and never reaches
   *  that person's personal notes. A plain create only: `SessionStartRequest`
   *  refuses it, since its first turn could be admitted before the change. */
  sharing?: SessionCreationSharing;
}

/** How a new chat is shared from the moment it exists. */
export interface SessionCreationSharing {
  /** `private` is the default and needs no entry here. */
  visibility: "restricted" | "space";
  /** People given access by name, each at most the creator's `maxGrant`. */
  grants?: readonly { userId: string; access: SessionAccessLevel }[];
}

export interface SessionRef { id: string }
/** What a new chat does once it exists. Sent with its create so the server
 *  owns the whole start: no later client request is needed, and a client that
 *  closes after the request cannot lose the prompt. */
export interface SessionStartRequest {
  /** First prompt. Queued durably with the chat and delivered once its
   *  runtime is ready. Its model/agent are the chat's own creation route. */
  firstTurn?: Pick<UserTurnInput, "text" | "attachments" | "command" | "autoTitle">;
  /** As `UserTurnInput.agentProfileId`: a string selects a profile, `null`
   *  clears a project default, omitted inherits it. */
  agentProfileId?: string | null;
  /** The chat's approval setting, present from its first projection. */
  autoAccept?: AutoAcceptSetting;
  /** Package start-step payloads keyed by step id (`SESSION_START_STEPS` in
   *  `@polyth/plugins`). An unknown id is rejected before anything is created. */
  extensions?: Record<string, JsonObject>;
  /** The message the chat starts from. Needs `firstTurn`: the chat records it
   *  (`SESSION_SEED_EVENT`) before that turn and hands it to the agent as
   *  reference text ahead of the person's words, which alone fill their bubble. */
  seed?: SessionSeed;
}

/** A message a new chat starts from ("Start a new session from this answer"
 *  or "…from this prompt"): who wrote it where it came from, and its text.
 *  The person starting the chat carries it; it is reference, not authority. */
export interface SessionSeed {
  role: "user" | "assistant";
  text: string;
}
/** Longest `SessionSeed.text`, in UTF-16 code units. */
export const SESSION_SEED_MAX_CHARS = 200_000;
/** `session/seed`: the message a chat was started from, shown at its top as a
 *  folded preview. Written once, before the first turn; ignorable (the agent
 *  reads it through that turn's text, never from this event). */
export const SESSION_SEED_EVENT = "session/seed" as const;
export interface SessionSeedData extends SessionSeed {
  /** Who started the chat with it. Server-stamped. */
  carriedBy?: SessionPerson;
}
/** A well-formed seed from wire or stored data, else undefined. */
export function normalizeSessionSeed(value: unknown): SessionSeed | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as { role?: unknown; text?: unknown };
  if (row.role !== "user" && row.role !== "assistant") return undefined;
  if (typeof row.text !== "string" || !row.text.trim() || row.text.length > SESSION_SEED_MAX_CHARS) return undefined;
  return { role: row.role, text: row.text };
}
export interface StartSessionInput extends CreateSessionInput {
  start: SessionStartRequest;
  /** Account-scoped key of the first turn's admission (`UserTurnInput.clientOperationId`).
   *  A repeated start with the same key never queues the prompt twice. */
  clientOperationId?: string;
}
/** `queueId` while the first turn waits for the runtime; `turnId` when the
 *  runtime was already there and admitted it at once. */
export interface StartSessionResult extends SessionRef {
  queueId?: string;
  turnId?: string;
}
/** `delivery/fallback-queued` reason of a start's first turn: the chat is
 *  starting, not stalled. */
export const SESSION_STARTING_QUEUE_REASON = "session-starting" as const;
/** A started chat whose runtime could not be created. The first prompt left
 *  the queue: `text` is back in its author's draft, and `attachments` name the
 *  pills to restore. `author` is whose prompt it was: only that person's
 *  composer takes it back. Ignorable; old reducers skip it. */
export const SESSION_START_FAILED_EVENT = "session/start-failed" as const;
export interface SessionStartFailedData {
  code: string;
  message: string;
  text?: string;
  attachments?: AttachmentRef[];
  author?: SessionPerson;
}
export interface TurnRef { turnId: string }
/** Explicit per-turn/session memory narrowing. `inherit` preserves the
 * project/session policy; `off` can only reduce delivery or harvesting. */
export interface MemoryNarrowing {
  read?: "inherit" | "off";
  remember?: "inherit" | "off";
}
export interface UserTurnInput {
  text: string;
  /** Per-turn memory narrowing. Omitted fields inherit the project/session
   * policy; callers can only turn a channel off, never enable or broaden it. */
  memory?: MemoryNarrowing;
  /** Opaque client UUID reused only to recover this exact session admission.
   * The durable operation ledger validates its session, kind, and intent. */
  clientOperationId?: string;
  command?: { id: string; args?: string };
  /** Keep this model-visible prompt out of ordinary user chat bubbles. */
  githubConflictResolution?: boolean;
  /** Model-visible retry/regeneration of an already-visible prompt. The
   * canonical event remains durable for runtime continuity, but chat/prompt
   * recall must not render it as a second user submission. */
  hiddenUserMessage?: boolean;
  /** Server-package only (never read from HTTP): what chat surfaces show for
   * this prompt in place of its model-visible `text`; an empty string keeps
   * the prompt out of the chat. Unlike `hiddenUserMessage` the prompt stays
   * conversation: compaction, recovery and memory still read `text`. An
   * agent's composed wake prompt uses it to show only the person's words. */
  displayText?: string;
  /** Server-package only (never read from HTTP): a prompt-cache keep-alive.
   * The turn is cache maintenance, not conversation — it implies
   * `hiddenUserMessage`, chat surfaces hide its reply, and it fires no
   * turn-completion hooks or notifications and does not move `lastTurnAt`. */
  keepAlive?: boolean;
  /** Accept OpenCode's generated title for this first prompt when the session
   *  still has a placeholder title. The client owns the user preference; the
   *  server owns the append + projection update. */
  autoTitle?: boolean;
  attachments?: AttachmentRef[];
  model?: ModelRef;
  agent?: string;
  /** Optional submit-time route intent. When it differs from the canonical
   * session route, the server completes the safe harness switch before this
   * turn is admitted. Absence preserves the current route. */
  harness?: HarnessSelection;
  /** Active-turn delivery admission; defaults to "normal". */
  delivery?: DeliveryMode;
  /** Atomically reject open questions / deny open permissions of this session before admission. */
  dismissPending?: boolean;
  /** The queue row this send promotes (steer from the queue). The server
   *  removes it once the send is accepted, in the same request, so a dropped
   *  connection cannot leave the delivered message waiting in the queue. */
  consumesQueueId?: string;
  /** Resolve model/agent/options through a stored agent profile at send time.
   *  A string selects a profile, `null` explicitly clears the session's
   *  stored profile, and an omitted field inherits it. The three are never
   *  conflated. */
  agentProfileId?: string | null;
  /** Set by the server's rate-limit auto-resume when it re-sends the last user
   * message. Auto-resumes are hidden repeats in ordinary chat surfaces. */
  autoResume?: boolean;
  /** Server-stamped only. `SessionService.send` replaces whatever a caller put
   *  here with `TurnAdmission.author`; it is never read from request input. */
  author?: SessionPerson;
  /** Server-stamped only, like `author`: the agent chat whose `session.send`
   *  wrote this prompt (`TurnAdmission.bySessionId`). Prompt navigation and
   *  recall skip such prompts when a person wrote others; the timeline shows
   *  them. Older events lack it; request input never supplies it. */
  sentBySessionId?: string;
}

/** A person in a session: who wrote a message, or on whose behalf the
 *  session acts. Always minted by the server from an authenticated Space
 *  context, never accepted from a request body. */
export interface SessionPerson {
  userId: string;
  /** Display name when this was recorded. A snapshot for presentation, not
   *  an identity: authorization always uses `userId`. */
  name?: string;
  /** How the person reached the session without typing the message: a
   *  delegated child acts for whoever ran its parent's turn, a scheduled run
   *  for the schedule's owner, a judge's fixed message for the person who
   *  gave that judge the action. */
  via?: "delegation" | "schedule" | "judge";
}

/** A well-formed `SessionPerson` from stored or wire data, else undefined.
 *  Unknown fields are dropped; a name is bounded for presentation. */
export function normalizeSessionPerson(value: unknown): SessionPerson | undefined {
  if (!value || typeof value !== "object") return undefined;
  const row = value as { userId?: unknown; name?: unknown; via?: unknown };
  if (typeof row.userId !== "string" || !row.userId || row.userId.length > 200) return undefined;
  const name = typeof row.name === "string" ? row.name.trim().slice(0, 120) : "";
  return {
    userId: row.userId,
    ...(name ? { name } : {}),
    ...(row.via === "delegation" || row.via === "schedule" || row.via === "judge" ? { via: row.via } : {}),
  };
}

/** Server-only admission facts carried beside a `UserTurnInput`. The
 *  Space-scoped facade sets `author` from the authenticated person; trusted
 *  server code acting for someone else (a schedule) passes it explicitly and
 *  the facade checks that the person is still an active member. HTTP input
 *  never reaches this value. */
export interface TurnAdmission {
  author?: SessionPerson;
  /** Server-set: the agent chat whose session.send this is. An interrupt it
   *  causes is recorded as its own (`turn/stopped.abortedBySessionId`), so a
   *  wake watch it armed on the target does not report it back. */
  bySessionId?: string;
}

/** The person a per-person session operation (draft, read cursor, pin)
 *  belongs to. Server-set by the Space-scoped facade. */
export interface SessionPersonScope {
  userId: string;
}

/** The person who answers a request. `request` is their own request, when they
 *  answered over HTTP: what they allow is then done as them. Server-set. */
export interface AnsweringPerson extends SessionPersonScope {
  request?: RequestAs;
}

// ---------------------------------------------------------------- people talking in a session

/** Event type of one person writing to other people in a session. */
export const PERSON_MESSAGE_EVENT = "person/message" as const;
/** Bounds for `PersonMessageInput`. */
export const PERSON_MESSAGE_MAX_CHARS = 16_000;
export const PERSON_MESSAGE_MAX_MENTIONS = 32;

/** `person/message` payload. It never starts, queues or steers a turn and is
 *  not model-visible, except that `carryToAgent` makes the next prompt carry
 *  it as reference data (see `pendingPackageContext`). Old clients ignore the
 *  unknown type. */
export interface PersonMessageData {
  /** The words; empty is allowed when the message carries an attachment. */
  text: string;
  /** Server-prepared attachment refs (files, images, links, browser context).
   *  Same shape and existence rules as a prompt attachment, but they are only
   *  for the people reading the message and never reach a model unless the
   *  message is handed over by an explicit later path. */
  attachments?: AttachmentRef[];
  /** Server-stamped from the authenticated person, never from input. */
  author: SessionPerson;
  /** Mentioned people, filtered server-side to people who can open the
   *  session; names are presentation snapshots. */
  mentions: SessionPerson[];
  /** The next agent prompt carries this message. Needs `collaborate`. */
  carryToAgent?: boolean;
  /** Seq of the `person/message` this replies to. */
  replyToSeq?: number;
  /** People the message names who cannot open the chat, and who was asked to
   *  open it for them. They are told only if the chat is opened to them, by
   *  a later `person/access-resolved`. */
  accessRequest?: PersonAccessRequest;
  /** The author asks the people who manage the chat to archive or delete it;
   *  `text` is an optional note. Answered by `person/chat-request-resolved`,
   *  or by the chat being archived or deleted. */
  chatRequest?: PersonChatRequest;
}

/** What someone who does not manage a chat may ask its managers to do. */
export type PersonChatRequestAction = "archive" | "delete";
export const isPersonChatRequestAction = (value: unknown): value is PersonChatRequestAction =>
  value === "archive" || value === "delete";

/** A `person/message` asking for its chat to be archived or deleted. */
export interface PersonChatRequest {
  action: PersonChatRequestAction;
  /** Who was asked: the owner when they manage the chat, else someone who does. */
  approver: SessionPerson;
}

/** Event type of the answer to a message's `chatRequest`. Never model-visible;
 *  old clients ignore the unknown type. A request answered by deleting the
 *  chat has none: the chat and its history are gone. */
export const PERSON_CHAT_REQUEST_RESOLVED_EVENT = "person/chat-request-resolved" as const;
export type PersonChatRequestOutcome = "archived" | "declined";
export interface PersonChatRequestResolvedData {
  /** The `person/message` whose request this answers. */
  messageSeq: number;
  outcome: PersonChatRequestOutcome;
  /** Server-stamped from the authenticated person, never from input. */
  by: SessionPerson;
}

/** Answer to a message's `chatRequest`. Needs `manage`. */
export interface PersonChatRequestDecisionInput {
  decision: "archive" | "delete" | "decline";
}

export interface PersonChatRequestDecisionResult {
  outcome: PersonChatRequestOutcome | "deleted";
}

/** Event type of a person leaving a chat they had been added to by name.
 *  People-only: never model-visible and never a prompt; old clients ignore the
 *  unknown type. */
export const PERSON_LEFT_EVENT = "person/left" as const;
export interface PersonLeftData {
  /** Server-stamped from the authenticated person, never from input. */
  person: SessionPerson;
}

/** Someone without the right to share named people who cannot open the chat. */
export interface PersonAccessRequest {
  /** Space members who could not open the chat when the message was sent. */
  people: SessionPerson[];
  /** Who may open it: the owner when they are able to, else someone who is. */
  approver: SessionPerson;
}

/** Event type of the answer to a message's `accessRequest`. Never model-visible
 *  and never a prompt; old clients ignore the unknown type. */
export const PERSON_ACCESS_RESOLVED_EVENT = "person/access-resolved" as const;
export type PersonAccessOutcome = "shared" | "declined";
export interface PersonAccessResolvedData {
  /** The `person/message` whose request this answers. */
  messageSeq: number;
  outcome: PersonAccessOutcome;
  /** Server-stamped from the authenticated person, never from input. */
  by: SessionPerson;
  /** `shared`: those who can open the chat now. `declined`: those asked for. */
  people: SessionPerson[];
}

/** One person a chat is opened to together with a message. */
export interface PersonMessageShare {
  userId: string;
  access: SessionAccessLevel;
}

/** What a client may supply for a `person/message`. */
export interface PersonMessageInput {
  /** Required unless `attachments` is non-empty. */
  text: string;
  /** Prepared like prompt attachments (shape-checked, existence-checked,
   *  bounded); people-only, never model-visible. */
  attachments?: AttachmentRef[];
  /** User ids. Unknown people and people who cannot open the session are
   *  dropped without revealing whether they exist. */
  mentions?: string[];
  carryToAgent?: boolean;
  replyToSeq?: number;
  /** Open the chat to these people with this message, under the sender's own
   *  sharing rights: refused as a whole if they do not allow it, in which case
   *  no message is recorded. People who can already open it are skipped; ids
   *  that are not active Space members are dropped without a trace. */
  shareWith?: PersonMessageShare[];
  /** Ask whoever can share to open the chat to these people (user ids). Ids
   *  that are not people outside the chat are dropped without a trace. */
  requestAccessFor?: string[];
  /** Ask the chat's managers to archive or delete it; `text` may then be
   *  empty. Refused for someone who manages the chat (they can do it
   *  themselves), in a direct chat, while the author's earlier request is
   *  unanswered, and when nobody can answer. */
  chatRequest?: PersonChatRequestAction;
  /** Opaque client UUID: a retry with the same id returns the first result. */
  clientOperationId?: string;
}

export interface PersonMessageResult {
  seq: number;
  /** Mentioned user ids that were kept. */
  mentions: string[];
  /** User ids the chat was asked to be opened to. */
  requested?: string[];
}

/** Answer to a message's `accessRequest`. */
export interface PersonAccessDecisionInput {
  decision: "share" | "decline";
  /** Access for `share`; `view` when absent. */
  access?: SessionAccessLevel;
}

export interface PersonAccessDecisionResult {
  outcome: PersonAccessOutcome;
  /** User ids the outcome is about. */
  people: string[];
}

/** Server-set by the Space-scoped facade: never from a request body. */
export interface PersonMessageAdmission extends TurnAdmission {
  /** Opens the chat to these people under the acting person's own sharing
   *  rights, or throws. */
  openChatTo?(people: readonly PersonMessageShare[]): Promise<void>;
  /** Takes the acting person off the chat's people list, or throws. */
  leaveChat?(): Promise<void>;
  /** Archives the chat and its subagents as the acting person, or throws. */
  archiveChat?(): Promise<void>;
  /** Deletes the chat and its subagents as the acting person, or throws. */
  deleteChat?(): Promise<void>;
}

/** A person who can be mentioned in a session (the reader excluded). */
export interface SessionMentionCandidateDto {
  userId: string;
  name?: string;
  access: SessionAccessLevel;
}

/** A chat the reader may reference from the composer with `@`. */
export interface ChatMentionCandidateDto {
  sessionId: string;
  title: string;
  /** Last activity (ms): `lastTurnAt` when there is one, else `updatedAt`. */
  updatedAt: number;
}

/** A chat reference lives in the message text as `[@Title](polyth://session/<id>)`
 *  so it travels through the queue, steering and retries untouched. The label
 *  is presentation only: the server and the timeline use the live title and
 *  re-check access, never the label. A message may also name a chat by a bare
 *  `polyth://session/<id>` link or by its id alone (`sessionReferences`). */
export const SESSION_MENTION_SCHEME = "polyth://session/" as const;
/** Most chats one message may reference; the rest are ignored. */
export const MAX_SESSION_MENTIONS = 5;
// Written by hand (an agent's answer, a paste) it may lack the "@" or carry a
// longer title than `sessionMentionToken` gives it.
const SESSION_MENTION_TOKEN = /\[@?[^[\]\n]{0,200}\]\(polyth:\/\/session\/([A-Za-z0-9_-]{1,80})\)/g;

/** The token for one chat; the label cannot close or nest the link. */
export function sessionMentionToken(sessionId: string, title: string): string {
  const label = title.replace(/[\][()<>\\\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return `[@${label || "chat"}](${SESSION_MENTION_SCHEME}${sessionId})`;
}

/** Chat ids named by well-formed tokens in a text: first-seen order, no
 *  duplicates, at most `limit`. Malformed tokens are ignored. */
export function sessionMentionIds(text: string, limit: number = MAX_SESSION_MENTIONS): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(SESSION_MENTION_TOKEN)) {
    const id = match[1]!;
    if (ids.includes(id)) continue;
    ids.push(id);
    if (ids.length >= limit) break;
  }
  return ids;
}

/** How a text names a chat: the `[@Title](polyth://session/<id>)` token, a bare
 *  `polyth://session/<id>` link, or the chat's id alone. */
export type SessionReferenceKind = "mention" | "link" | "id";

/** One chat reference in a text; `[from, to)` is the whole reference. */
export interface SessionReference {
  id: string;
  from: number;
  to: number;
  kind: SessionReferenceKind;
  /** It is a word of its own: only space, the text's edge or the punctuation
   *  of prose touches it (`(id)`, `"id".`). False for an id inside a path, a
   *  URL, a query (`?session=id`) or a file name (`id.jsonl`): a surface that
   *  redraws references leaves those as written. */
  standalone: boolean;
}

/** Most distinct ids of one text that are looked up as chats. A pasted log can
 *  hold many UUIDs that are no chats; the lookup stays bounded. */
export const MAX_SESSION_REFERENCE_CANDIDATES = 16;
/** Most references one scan returns, so a huge text costs a bounded list. */
const MAX_SESSION_REFERENCES_SCANNED = 256;

// Polyth mints chat ids with `randomUUID`. Every quantifier is exact, so both
// scans are linear.
const SESSION_UUID = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const SESSION_UUID_ONLY = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const SESSION_BARE_LINK = /polyth:\/\/session\/([A-Za-z0-9_-]{1,80})/g;

/** Part of a longer word or id: `a1b2…` glued to letters, digits, `_` or `-`. */
const idChar = (char: string | undefined): boolean => char !== undefined && /[0-9A-Za-z_-]/.test(char);

const PROSE_OPENERS = "([\"'\u00ab\u201c\u2018*>";
const PROSE_CLOSERS = ")]\"'\u00bb\u201d\u2019*.,;:!?";
const blank = (char: string | undefined): boolean => char === undefined || /\s/.test(char);

/** Only the punctuation of prose lies between `[from, to)` and the nearest
 *  space or edge of the text, on both sides. */
function standsAlone(text: string, from: number, to: number): boolean {
  let before = from - 1;
  for (let steps = 0; steps < 4 && before >= 0 && PROSE_OPENERS.includes(text[before]!); steps += 1) before -= 1;
  if (!blank(text[before])) return false;
  let after = to;
  for (let steps = 0; steps < 6 && after < text.length && PROSE_CLOSERS.includes(text[after]!); steps += 1) after += 1;
  return blank(text[after]);
}

/** Whether a string has the shape of a chat id Polyth mints (a UUID). */
export function isSessionUuid(value: string): boolean {
  return SESSION_UUID_ONLY.test(value);
}

/** Every chat reference in a text, in reading order and without overlaps: the
 *  mention token, a bare `polyth://session/<id>` link, and a bare UUID that
 *  stands alone (not glued into a longer word). A bare UUID only MAY be a chat:
 *  the caller looks it up and leaves it as text when it is none. UUIDs come
 *  back lowercase, as they are stored. Linear in the text. */
export function sessionReferences(text: string, limit: number = MAX_SESSION_REFERENCES_SCANNED): SessionReference[] {
  const found: SessionReference[] = [];
  if (!text || limit < 1) return found;
  const max = Math.min(limit, MAX_SESSION_REFERENCES_SCANNED);
  const covered = (from: number, to: number) => found.some((ref) => from < ref.to && to > ref.from);
  // Cheapest test first: every form holds a hyphenated UUID or the scheme.
  const hasScheme = text.includes(SESSION_MENTION_SCHEME);
  if (hasScheme) {
    for (const match of text.matchAll(SESSION_MENTION_TOKEN)) {
      found.push({ id: match[1]!, from: match.index, to: match.index + match[0].length, kind: "mention", standalone: true });
      if (found.length >= max) break;
    }
    if (found.length < max) {
      for (const match of text.matchAll(SESSION_BARE_LINK)) {
        let from = match.index;
        let to = from + match[0].length;
        // An id that runs on past 80 characters is no id of ours.
        if (idChar(text[to]) || covered(from, to)) continue;
        // Markdown's `<address>` is one link, its brackets included.
        if (text[from - 1] === "<" && text[to] === ">") { from -= 1; to += 1; }
        const id = match[1]!;
        found.push({ id: isSessionUuid(id) ? id.toLowerCase() : id, from, to, kind: "link", standalone: standsAlone(text, from, to) });
        if (found.length >= max) break;
      }
    }
  }
  if (found.length < max && text.includes("-")) {
    for (const match of text.matchAll(SESSION_UUID)) {
      const from = match.index;
      const to = from + match[0].length;
      if (idChar(text[from - 1]) || idChar(text[to]) || covered(from, to)) continue;
      found.push({ id: match[0].toLowerCase(), from, to, kind: "id", standalone: standsAlone(text, from, to) });
      if (found.length >= max) break;
    }
  }
  return found.sort((a, b) => a.from - b.from);
}

/** The same words for a place that holds no link (a headline, a button, a
 *  notification): of a chat's link its title stays, as written there, and of a
 *  bare address nothing. A chat named by its id alone stays as written. */
export function withoutSessionLinks(text: string): string {
  if (!text.includes(SESSION_MENTION_SCHEME)) return text;
  let words = "";
  let at = 0;
  for (const { kind, from, to } of sessionReferences(text)) {
    if (kind === "id") continue;
    const link = text.slice(from, to);
    words += text.slice(at, from) + (kind === "mention" ? link.slice(link[1] === "@" ? 2 : 1, link.indexOf("](")) : "");
    at = to;
  }
  return words + text.slice(at);
}

/** The first 8 characters of a chat id, or the first 12 with or without the
 *  hyphen between them (an isolated workspace is named by those 12), and the
 *  ellipsis that may stand for the rest. */
const SHORT_SESSION_ID = /([0-9a-fA-F]{8})(?:-?([0-9a-fA-F]{4}))?(\u2026|\.{3})?/g;

/** Words of a text shaped like the beginning of a chat id, the way agents and
 *  logs shorten one, in reading order; `id` is that beginning as ids are
 *  stored. Commits, dates and colours have the same shape, so such a word only
 *  MAY be a chat: a surface draws it as one when exactly one chat of the
 *  reader's own list begins with it, and never asks the server. Whole ids are
 *  `sessionReferences`' business and are not returned. Linear in the text. */
export function shortSessionReferences(text: string, limit: number = MAX_SESSION_REFERENCE_CANDIDATES): Array<Pick<SessionReference, "id" | "from" | "to">> {
  const found: Array<Pick<SessionReference, "id" | "from" | "to">> = [];
  for (const match of text.matchAll(SHORT_SESSION_ID)) {
    if (found.length >= limit) break;
    const from = match.index;
    const to = from + match[0].length;
    if (idChar(text[from - 1]) || (!match[3] && idChar(text[to])) || !standsAlone(text, from, to)) continue;
    found.push({ id: (match[2] ? `${match[1]}-${match[2]}` : match[1]!).toLowerCase(), from, to });
  }
  return found;
}

/** Ids a text may name as chats, without duplicates, at most `limit`: first the
 *  explicit ones (mention tokens and bare links) in reading order, then bare
 *  UUIDs, so a pasted log full of ids never crowds out a deliberate mention.
 *  The caller checks each one; only `MAX_SESSION_MENTIONS` chats are listed. */
export function sessionReferenceIds(text: string, limit: number = MAX_SESSION_REFERENCE_CANDIDATES): string[] {
  const refs = sessionReferences(text);
  const ids: string[] = [];
  for (const explicit of [true, false]) {
    for (const ref of refs) {
      if ((ref.kind !== "id") !== explicit || ids.includes(ref.id)) continue;
      if (ids.length >= limit) return ids;
      ids.push(ref.id);
    }
  }
  return ids;
}

/** A project or a chat folder a message names, the way a chat is named:
 *  `[@Name](polyth://project/<projectId>)`,
 *  `[@Name](polyth://folder/<projectId>/<folderId>)`, or the same link bare (a
 *  folder's copied link). The label is presentation only: the server and the
 *  timeline use the live name and re-check access, never the label. */
export const PROJECT_MENTION_SCHEME = "polyth://project/" as const;
export const FOLDER_MENTION_SCHEME = "polyth://folder/" as const;
/** Most projects and folders one message may reference; the rest are ignored. */
export const MAX_PLACE_MENTIONS = 5;

/** One project or folder reference in a text; `[from, to)` is all of it.
 *  `token` is true for the `[@Name](…)` form, false for a bare link. */
export type PlaceReference =
  | { kind: "project"; projectId: string; from: number; to: number; token: boolean }
  | { kind: "folder"; projectId: string; folderId: string; from: number; to: number; token: boolean };

const PLACE_ID = "[A-Za-z0-9_-]{1,80}";
const PLACE_LINK = new RegExp(`(\\[@[^\\]\\n]{0,80}\\]\\()?polyth:\\/\\/(?:project\\/(${PLACE_ID})|folder\\/(${PLACE_ID})\\/(${PLACE_ID}))(\\))?`, "g");

/** The label a project or folder token carries: it cannot close or nest the link. */
function placeLabel(name: string, fallback: string): string {
  return name.replace(/[\][()<>\\\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || fallback;
}

/** A project's link: what a copy writes, and what a token points at. */
export function projectMentionLink(projectId: string): string {
  return `${PROJECT_MENTION_SCHEME}${projectId}`;
}

/** A chat folder's link. The project rides along: a folder is looked up in it. */
export function folderMentionLink(projectId: string, folderId: string): string {
  return `${FOLDER_MENTION_SCHEME}${projectId}/${folderId}`;
}

export function projectMentionToken(projectId: string, name: string): string {
  return `[@${placeLabel(name, "project")}](${projectMentionLink(projectId)})`;
}

export function folderMentionToken(projectId: string, folderId: string, name: string): string {
  return `[@${placeLabel(name, "folder")}](${folderMentionLink(projectId, folderId)})`;
}

/** Every project and folder reference in a text, in reading order: tokens
 *  and bare links. A link glued into a longer id (`…/<id>x`) is none. At most
 *  `limit`; linear in the text. */
export function placeReferences(text: string, limit = 32): PlaceReference[] {
  const found: PlaceReference[] = [];
  if (!text || limit < 1 || !text.includes("polyth://")) return found;
  for (const match of text.matchAll(PLACE_LINK)) {
    const opened = match[1] !== undefined;
    const closed = match[5] !== undefined;
    // `[@Name](link` with no `)` is a bare link after some text.
    const token = opened && closed;
    const from = match.index + (opened && !token ? match[1]!.length : 0);
    const to = match.index + match[0].length - (closed && !token ? 1 : 0);
    if (idChar(text[to]) && !token) continue;
    if (match[2] !== undefined) found.push({ kind: "project", projectId: match[2], from, to, token });
    else found.push({ kind: "folder", projectId: match[3]!, folderId: match[4]!, from, to, token });
    if (found.length >= limit) break;
  }
  return found;
}

/** `GET /api/sessions/:id/sharing/outsiders`: the Space members who cannot open
 *  the chat, and what the reader can do about that. Any reader of the chat may
 *  ask; the names are the ones `GET …/sharing` already gives them. */
export interface SessionMentionOutsidersDto {
  people: Array<{ userId: string; name?: string }>;
  /** `share`: the reader opens the chat themselves. `request`: `approver` is
   *  asked to. `none`: nobody can right now, so a mention stays plain text. */
  action: "share" | "request" | "none";
  /** `share`: access levels the reader may give, lowest first. */
  levels: SessionAccessLevel[];
  /** `request`: who is asked. */
  approver?: SessionPerson;
  /** `share`: opening this private chat stops its agent loading the reader's
   *  personal MCP servers (Spaces §14.6). */
  personalMcpDetachedOnShare?: boolean;
}

/** `GET /api/sharing/new-chat?projectId=`: the same answer for a chat that does
 *  not exist yet, read as its owner-to-be. `action` is never `request`: nobody
 *  else could open a chat before it is opened to them. */
export interface NewChatPeopleDto extends SessionMentionOutsidersDto {
  /** Those the chat reaches as soon as it exists, by the Space's default audience. */
  inside: SessionMentionCandidateDto[];
  /** Audiences the owner-to-be may pick when the chat is created, as their
   *  sharing rights and the Space policy allow (never `private`, the default). */
  visibilities: SessionVisibility[];
  /** The owner-to-be has personal MCP servers, so a chat that starts shared
   *  runs without them (Spaces §14.6). */
  hasPersonalMcpServers?: true;
}

/** Package-free purpose of a people-first session: no runtime, no agent;
 *  agent sessions are started from selected messages. */
export const SESSION_PURPOSE_CONVERSATION = "conversation" as const;

export interface CreateConversationInput {
  /** The project the conversation belongs to. Absent: it belongs to no project
   *  and lives in the Space's people room (`Project.people`), which the server
   *  creates on first use. */
  projectId?: string;
  /** The one chat two people share. Needs exactly one participant and no
   *  `projectId`. If the pair already has one, `text` is posted there and its
   *  id is returned instead of a second chat. Its audience never changes. */
  direct?: boolean;
  title?: string;
  /** People invited at start (user ids, the creator excluded). At least one.
   *  Each gets `collaborate` access to the conversation. */
  participants: string[];
  /** The opening message; it mentions every participant. */
  text: string;
  clientOperationId?: string;
}

/** `conversation/session-started`: an agent session started from messages
 *  of this conversation. Rendered as a link card; never model-visible. */
export const CONVERSATION_SESSION_STARTED_EVENT = "conversation/session-started" as const;
export interface ConversationSessionStartedData {
  sessionId: string;
  title: string;
  /** Seqs of the `person/message` events the session was started from. */
  sourceSeqs: number[];
  startedBy: SessionPerson;
}

export interface StartSessionFromConversationInput {
  /** The project the session works in. Required when the conversation
   *  belongs to no project (it lives in the people room); otherwise absent
   *  or the conversation's own project. */
  projectId?: string;
  /** `person/message` seqs to carry; at least one. */
  sourceSeqs: number[];
  /** Optional instruction appended after the carried messages. */
  prompt?: string;
  title?: string;
  /** One-time copy of the participant list, editable before start. The
   *  caller becomes the owner; these people get the given access. */
  participants: Array<{ userId: string; access: SessionAccessLevel }>;
  harness?: HarnessSelection;
  model?: ModelRef;
  clientOperationId?: string;
}

export interface StartSessionFromConversationResult {
  sessionId: string;
  /** Seq of the `conversation/session-started` card in the conversation. */
  cardSeq: number;
}

/** Who besides its owner can open a chat (Spaces §14.3). `private`: the owner
 *  only. `restricted`: the owner and the people it is shared with. `space`:
 *  every member of the Space, plus anyone given more access by name. */
export type SessionVisibility = "private" | "restricted" | "space";
export const SESSION_VISIBILITIES: readonly SessionVisibility[] = ["private", "restricted", "space"];
export const isSessionVisibility = (value: unknown): value is SessionVisibility =>
  typeof value === "string" && (SESSION_VISIBILITIES as readonly string[]).includes(value);

/** One person's access to a chat, lowest first. `view` reads it;
 *  `collaborate` also sends messages and answers its requests; `manage` also
 *  shares, renames, archives and deletes it and changes its settings. */
export type SessionAccessLevel = "view" | "collaborate" | "manage";
export const SESSION_ACCESS_LEVELS: readonly SessionAccessLevel[] = ["view", "collaborate", "manage"];
export const isSessionAccessLevel = (value: unknown): value is SessionAccessLevel =>
  typeof value === "string" && (SESSION_ACCESS_LEVELS as readonly string[]).includes(value);
/** Whether `level` grants at least `required`; no level grants nothing. */
export const sessionAccessAtLeast = (level: SessionAccessLevel | undefined, required: SessionAccessLevel): boolean =>
  level !== undefined && SESSION_ACCESS_LEVELS.indexOf(level) >= SESSION_ACCESS_LEVELS.indexOf(required);

/** The reading person's view of a chat's sharing. The server adds it to every
 *  projection it returns or broadcasts, per person; it is never persisted. */
export interface SessionSharingView {
  /** Effective audience. A delegated subagent reports its parent's. */
  visibility: SessionVisibility;
  /** Follows the sharing of the chat it was delegated from. */
  inherited?: boolean;
  /** The reader's own access. */
  access: SessionAccessLevel;
  /** The owning person, when that is someone other than the reader. Absent
   *  for the reader's own chats and for chats server work created. */
  owner?: SessionPerson;
  /** Someone other than the reader can open this chat. */
  shared: boolean;
  /** It was given to someone else by name, whatever its audience. */
  named?: boolean;
  /** The Space has other members, so who reads a chat is worth saying. */
  multiPerson?: boolean;
  /** The reader opens this chat because it was shared with them by name, and
   *  may leave it (`SessionService.leave`). Absent for the owner, a Space-wide
   *  chat, a delegated subagent and a direct chat. */
  canLeave?: true;
}

/** What a chat's memory and tools may reach. Server-derived: a private chat
 *  reaches its owner's personal notes, any other chat never does. */
export interface SessionPrivacy {
  /** The one person who can open this chat, when that is the case. */
  privateTo?: string;
  /** Everyone who can open it. */
  audience: SessionPerson[];
  /** How many people can open the project it lives in; for a private room,
   *  the project the room belongs to. */
  projectAudience: number;
  /** Someone besides `privateTo` really works in that project (`Project.othersHere`). */
  othersHere?: boolean;
  /** The chat lives in a person's private room. */
  inPrivateRoom?: boolean;
}

/** A person a chat is shared with by name. */
export interface SessionShareGrantDto {
  userId: string;
  name?: string;
  access: SessionAccessLevel;
}

/** A Space member a chat can be shared with. */
export interface SessionSharePersonDto {
  userId: string;
  name?: string;
  role: SpaceRole;
}

/** `GET /api/sessions/:id/sharing`: who can open the chat and what the reader
 *  may change. */
export interface SessionSharingDto {
  sessionId: string;
  visibility: SessionVisibility;
  /** Everyone else who can open the chat, in member order. */
  readers?: SessionPerson[];
  /** A delegated subagent: its sharing follows `parentSessionId`. */
  inherited: boolean;
  parentSessionId?: string;
  /** Absent for a chat server work created. */
  owner?: SessionPerson;
  /** The reader's access. */
  access: SessionAccessLevel;
  /** People the chat is shared with by name. */
  grants: SessionShareGrantDto[];
  /** Members of the Space other than the owner, for the people picker. */
  people: SessionSharePersonDto[];
  /** The reader may change the audience or the people list. */
  canShare: boolean;
  /** Audiences the reader may pick. Always includes `private`. */
  allowedVisibilities: SessionVisibility[];
  /** Highest access the reader may give; null when they may give none. */
  maxGrant: SessionAccessLevel | null;
  /** Shown to the owner only: they have personal MCP servers, which attach
   *  to their private chats alone. While this chat is open to anyone else,
   *  its next agent launch runs without them (Spaces §14.6). */
  personalMcpDetachedOnShare?: boolean;
  /** Who answers the reader's request to archive or delete the chat
   *  (`PersonMessageInput.chatRequest`). Absent when the reader manages it or
   *  nobody does. A direct chat refuses requests whatever this says. */
  requestsGoTo?: SessionPerson;
  /** Optimistic-concurrency token for `PUT`. */
  revision: number;
}

/** `PUT /api/sessions/:id/sharing`. `grants` replaces the whole people list.
 *  Making a chat private removes every person from it. */
export interface SessionSharingUpdate {
  visibility?: SessionVisibility;
  grants?: Array<{ userId: string; access: SessionAccessLevel }>;
  expectedRevision?: number;
  /** The person confirmed that opening this chat lets others read what the
   *  agent already saw of their personal notes (`personalContext`). Without
   *  it, widening such a chat is refused; narrowing never needs it. */
  acknowledgePersonalContext?: boolean;
}

/** A Space's sharing policy, set by its admins (`GET/PUT /api/sharing/policy`). */
export interface SpaceSharingPolicy {
  /** Audience of a new chat a person starts. */
  defaultVisibility: "private" | "space";
  /** Chats may be opened to the whole Space. */
  allowSpaceVisibility: boolean;
  /** Members who are not Space admins may share their chats. */
  membersMayShare: boolean;
  /** The highest access a member who is not an admin may give. */
  maxMemberAccess: SessionAccessLevel;
}

export interface SpaceSharingPolicyDto extends SpaceSharingPolicy {
  /** 0 until an admin first saves the policy. */
  revision: number;
  /** The reader is a Space admin. */
  canEdit: boolean;
}

export const DEFAULT_SPACE_SHARING_POLICY: Readonly<SpaceSharingPolicy> = Object.freeze({
  defaultVisibility: "private",
  allowSpaceVisibility: true,
  membersMayShare: true,
  maxMemberAccess: "manage",
});

export type SessionStatus =
  | "idle"
  | "working"
  | "waiting"
  | "reconciling"
  | "epoch-pending"
  | "unknown"
  | "finished"
  | "failed"
  | "archived";

/** True while a lifecycle mutation (merge/keep/discard/resolve) must wait. */
export const isolationBlocksUserMutation = (status: SessionStatus): boolean =>
  status === "working"
  || status === "unknown"
  || status === "waiting"
  || status === "reconciling"
  || status === "epoch-pending"
  || status === "archived";

/** A delegated child still at work: its isolated checkout keeps changing, and
 *  its parent waits for it (the agent through its completion wake, the person
 *  through the subagent list) before anyone is asked to merge or discard it.
 *  An archived child is at rest: its unmerged work is stranded. */
export const delegatedChildRunning = (status: SessionStatus): boolean =>
  isolationBlocksUserMutation(status) && status !== "archived";

/** The subagents of `sessionId` (children, grandchildren…, by `parentId`)
 *  that still run. Their work is unfinished — shared-workspace children write
 *  straight into the parent's checkout — so the parent's isolated work is not
 *  ready to integrate, discard or publish while any is listed. */
export function runningSubagents<T extends Pick<SessionProjection, "id" | "parentId" | "forkOf" | "status">>(
  sessions: readonly T[],
  sessionId: string,
): T[] {
  const byId = new Map(sessions.map((candidate) => [candidate.id, candidate]));
  const descends = (candidate: T): boolean => {
    const seen = new Set<string>();
    for (let parentId = candidate.parentId; parentId && !seen.has(parentId); parentId = byId.get(parentId)?.parentId) {
      if (parentId === sessionId) return true;
      seen.add(parentId);
    }
    return false;
  };
  return sessions.filter((candidate) => candidate.id !== sessionId && !candidate.forkOf && delegatedChildRunning(candidate.status) && descends(candidate));
}

/** Blocking statuses where no agent turn runs but Polyth has not yet proven
 *  the runtime settled (recovery, reconciliation, an unconfirmed outcome).
 *  Unlike a working turn, these can last, so the isolation card says why. */
export const isolationRuntimeUnsettled = (status: SessionStatus): boolean =>
  status === "unknown"
  || status === "reconciling"
  || status === "epoch-pending";

/** Derived unresolved-request counters; always computed from durable events. */
export interface SessionAttention {
  questions: number;
  permissions: number;
  unread: number;
  goalStatus?: string;
  /** Per reader: `person/message` events mentioning the reader after the
   *  reader's own read cursor. Absent or 0 means none. */
  mentions?: number;
}

/** One piece of work a harness runs in the background for a session (a
 *  backgrounded shell, monitor or subagent) that will report back when it
 *  settles. Ids are the harness's own task ids. */
export interface RuntimeBackgroundTask {
  id: string;
  description?: string;
  kind?: string;
}

/** Background work of the session's native process that has not reported back
 *  yet. Server-owned and durable: a process can only report its own work, so
 *  when that process ends first this record is what still knows the work
 *  existed. Polyth then wakes the session to say it was lost, so nothing it
 *  promised to wait for is left unanswered. */
export interface SessionNativeBackgroundTasks {
  /** Live tasks of the process wired when they were reported. */
  tasks?: RuntimeBackgroundTask[];
  /** When `tasks` became non-empty. */
  since?: number;
  /** The process that reported `tasks` was detached at this time; unless the
   *  same process is wired again they are lost. */
  orphanedAt?: number;
  /** Tasks whose process ended before they reported, awaiting the wake that
   *  tells the session. */
  lost?: { tasks: RuntimeBackgroundTask[]; at: number; reason: string };
}

export type BackgroundWorkKind = "multirun" | "fusion" | "workflow";
export interface BackgroundWorkState {
  multirun?: number;
  fusion?: number;
  /** Active workflow-package runs hosted by this session. */
  workflow?: number;
  /** Earliest still-active background workflow. */
  startedAt?: number;
  /** Latest terminal workflow, used for replay-deduped completion notices. */
  lastResult?: {
    id: string;
    kind: BackgroundWorkKind;
    status: "completed" | "failed";
    at: number;
  };
}

/** Background work a session still has live: what a parent needs to know when
 *  an otherwise finished child goes idle. */
export interface SessionLiveBackgroundWork {
  count: number;
  /** At most three short names. */
  names: string[];
}

/** Live background work of a session, or undefined when it has none.
 *  Native harness tasks count unless the process that ran them was lost. */
export const liveBackgroundWork = (
  projection: Pick<SessionProjection, "backgroundWork"> & { nativeBackgroundTasks?: unknown },
): SessionLiveBackgroundWork | undefined => {
  const names: string[] = [];
  let count = 0;
  const native = projection.nativeBackgroundTasks as
    | { tasks?: Array<{ id?: string; description?: string; kind?: string }>; lost?: unknown }
    | undefined;
  if (native && !native.lost && Array.isArray(native.tasks)) {
    for (const task of native.tasks) {
      count += 1;
      const label = (task.description ?? task.kind ?? task.id ?? "task").replace(/\s+/g, " ").trim();
      names.push(label.length > 40 ? `${label.slice(0, 39)}…` : label);
    }
  }
  const work = projection.backgroundWork;
  for (const kind of ["multirun", "fusion", "workflow"] as const) {
    const n = work?.[kind] ?? 0;
    if (n > 0) {
      count += n;
      names.push(n > 1 ? `${kind} ×${n}` : kind);
    }
  }
  return count > 0 ? { count, names: names.slice(0, 3) } : undefined;
};

/** "idle, but 2 background tasks still running: a, b" */
export const liveBackgroundWorkNote = (work: SessionLiveBackgroundWork): string =>
  `idle, but ${work.count} background ${work.count === 1 ? "task" : "tasks"} still running: ${work.names.join(", ")}${work.count > work.names.length ? ", …" : ""}`;

export type WorktreeState = "ready" | "bootstrapping" | "busy" | "missing";

/** Isolation lifecycle is independent of agent runtime status (`idle`/`working`). */
export type IsolationState =
  | "active"
  | "merge-ready"
  | "merging"
  | "publishing"
  | "conflict"
  | "rebind-pending"
  | "cleanup-pending"
  | "missing"
  | "unowned"
  | "corrupt";

/**
 * Durable publication intent. Persisted BEFORE the irreversible target-ref
 * update so restart can tell "not published" from "already published".
 */
export interface IsolationPublishIntent {
  expectedTargetSha: string;
  resultCommit: string;
  snapshotSha: string;
  targetRef: string;
  /** Atomic Git receipt fields written by the earlier lifecycle implementation. */
  receiptRef?: string;
  checkoutPath?: string;
  sourceRevision?: string;
}

/**
 * Durable receipt for an AI-assisted repair of local work in the destination
 * checkout. The snapshot is a Git commit, not a working-tree mutation: the
 * original checkout remains untouched until the resolved publication is ready.
 */
export interface IsolationTargetRepair {
  kind: "target-overlap";
  targetHead: string;
  /** HEAD-independent working-tree hash captured before AI reconciliation. */
  targetFingerprint: string;
  snapshotSha: string;
  files: string[];
  /** Set once the snapshot has been incorporated into the isolated branch. */
  applied?: boolean;
}

/**
 * Session isolation origin. The current backend is a managed Git worktree;
 * `kind` keeps the session-level concept open for later backends.
 *
 * `sourceSessionId` is lineage of the session that requested isolation.
 * `targetPath` is the repository root, `targetBranch` is the local branch,
 * `originPath` is the concrete checkout merge-back returns to, and
 * `baseCommit` is ancestry. Isolation is only created when `targetBranch`
 * is checked out somewhere; the session never claims that branch while
 * running in a different workspace. `targetBranch` + `originPath` change only
 * by an explicit at-rest choice of another checked-out target before a merge
 * (`IsolationRetargetInput`, `IsolationMergeInput.target`), never once a
 * publication intent exists.
 */
export interface SessionIsolationIdentity {
  kind: "git-worktree";
  createdAt: string;
  worktreePath: string;
  worktreeBranch: string;
  targetPath: string;
  targetBranch: string;
  /** Checkout identity merge-back returns to. Restore this checkout before
   *  recovery, or choose another target while the work is still at rest. */
  originPath?: string;
  baseCommit: string;
  sourceSessionId?: string;
}

/** Backward-compatible name retained for public consumers. */
export type IsolationOrigin = SessionIsolationIdentity;

/** State-specific durable payload. Optional `never` fields keep property reads
 * ergonomic while rejecting contradictory new writes at compile time. */
export type IsolationLifecycle =
  | {
      state: "active" | "merge-ready" | "missing" | "unowned" | "corrupt";
      /** Fingerprint of HEAD + dirty tree when the user chose Keep isolated. */
      dismissedRevision?: string;
      conflict?: never;
      publish?: never;
      resultCommit?: never;
      sourceSnapshotSha?: never;
      targetRepair?: IsolationTargetRepair;
    }
  | {
      state: "conflict";
      /** `at` (ms epoch) is when the merge attempt found the conflict; only a
       *  turn completed after it can have resolved it. Older records lack it. */
      conflict: { message: string; files: string[]; at?: number };
      dismissedRevision?: never;
      publish?: never;
      resultCommit?: never;
      sourceSnapshotSha?: never;
      targetRepair?: IsolationTargetRepair;
    }
  | {
      /** Legacy name normalized to `publishing` on read. */
      state: "merging";
      /** Persisted before the irreversible target-ref update. */
      publish: IsolationPublishIntent;
      dismissedRevision?: never;
      conflict?: never;
      resultCommit?: never;
      sourceSnapshotSha?: never;
      targetRepair?: IsolationTargetRepair;
    }
  | {
      /** Canonical state persisted before the irreversible target-ref update. */
      state: "publishing";
      publish: IsolationPublishIntent;
      dismissedRevision?: never;
      conflict?: never;
      resultCommit?: never;
      sourceSnapshotSha?: never;
      sourceRevision?: never;
      rebound?: never;
      targetRepair?: IsolationTargetRepair;
    }
  | {
      state: "rebind-pending" | "cleanup-pending";
      /** Published commit SHA; absent for discard cleanup. */
      resultCommit?: string;
      /** Exact source snapshot integrated before publication. */
      sourceSnapshotSha?: string;
      /** Legacy fingerprint retained so an in-flight record remains recoverable. */
      sourceRevision?: string;
      /** `false` is a legacy rebind-pending encoding; cleanup may omit it. */
      rebound?: true;
      dismissedRevision?: never;
      conflict?: never;
      publish?: never;
      targetRepair?: IsolationTargetRepair;
    }
;

export type SessionIsolation = SessionIsolationIdentity & IsolationLifecycle;

/** Replacing a lifecycle strips phase-owned payload while retaining the
 * cross-phase target-repair receipt until the caller explicitly clears it. */
export function transitionIsolation(
  isolation: SessionIsolationIdentity,
  phase: IsolationLifecycle,
): SessionIsolation {
  const raw = isolation as unknown as SessionIsolationIdentity & Record<string, unknown>;
  const {
    state: _state,
    conflict: _conflict,
    publish: _publish,
    resultCommit: _result,
    sourceSnapshotSha: _snapshot,
    sourceRevision: _revision,
    rebound: _rebound,
    dismissedRevision: _dismissed,
    targetRepair: _targetRepair,
    ...identity
  } = raw;
  const next = { ...identity, ...phase } as SessionIsolation;
  // Target-repair metadata spans ordinary lifecycle phases. It is mutable
  // (the isolated branch records when the snapshot was applied), but it is
  // not a publication intent and therefore survives phase transitions unless
  // the caller explicitly replaces/clears it.
  if (_targetRepair !== undefined && !Object.prototype.hasOwnProperty.call(phase, "targetRepair")) {
    next.targetRepair = _targetRepair as IsolationTargetRepair;
  }
  return next;
}

/** Normalize legacy records without mutating their input; malformed data fails closed. */
export function normalizeIsolation(value: SessionIsolation): SessionIsolation {
  const raw = value as unknown as SessionIsolationIdentity & Record<string, unknown>;
  const commit = (part: unknown): part is string =>
    typeof part === "string" && /^[0-9a-f]{40,64}$/i.test(part);
  const targetRepair = (part: unknown): part is IsolationTargetRepair => {
    if (!part || typeof part !== "object") return false;
    const repair = part as Partial<IsolationTargetRepair>;
    return repair.kind === "target-overlap"
      && commit(repair.targetHead)
      && typeof repair.targetFingerprint === "string"
      && /^[0-9a-f]{16}$/i.test(repair.targetFingerprint)
      && commit(repair.snapshotSha)
      && Array.isArray(repair.files)
      && repair.files.every((file) => typeof file === "string")
      && (repair.applied === undefined || typeof repair.applied === "boolean");
  };
  const clean = (): SessionIsolation => {
    const copy = { ...value } as SessionIsolation & Record<string, unknown>;
    delete copy.targetRepair;
    return transitionIsolation(copy, { state: "corrupt" });
  };
  const corrupt = () => clean();
  if (raw.targetRepair !== undefined && !targetRepair(raw.targetRepair)) return corrupt();
  if (![raw.createdAt, raw.worktreePath, raw.worktreeBranch, raw.targetPath, raw.targetBranch, raw.baseCommit]
    .every((part) => typeof part === "string" && part.length > 0)) return corrupt();
  if (raw.originPath !== undefined && typeof raw.originPath !== "string") return corrupt();
  if (raw.sourceSessionId !== undefined && typeof raw.sourceSessionId !== "string") return corrupt();
  const state = raw.state;
  // The original implementation persisted `merging` before it had any
  // irreversible intent. Restarting that exact legacy shape is safely active.
  if (state === "merging" && raw.publish === undefined) {
    if (raw.resultCommit !== undefined || raw.sourceSnapshotSha !== undefined
      || raw.sourceRevision !== undefined) return corrupt();
    return transitionIsolation(value, { state: "active" });
  }
  if (state === "merging" || state === "publishing") {
    const intent = raw.publish as Partial<IsolationPublishIntent> | undefined;
    if (!intent || ![intent.expectedTargetSha, intent.resultCommit, intent.snapshotSha].every(commit)
      || typeof intent.targetRef !== "string"
      || intent.targetRef !== `refs/heads/${String(raw.targetBranch).replace(/^refs\/heads\//, "")}`) return corrupt();
    const receiptFields = [intent.receiptRef, intent.checkoutPath, intent.sourceRevision];
    if (receiptFields.some((part) => part !== undefined)
      && !receiptFields.every((part) => typeof part === "string" && part.length > 0)) return corrupt();
    if (intent.receiptRef !== undefined && !intent.receiptRef.startsWith("refs/polyth/isolation/")) return corrupt();
    if (raw.targetRepair && raw.targetRepair.targetHead !== intent.expectedTargetSha) return corrupt();
    return transitionIsolation(value, { state: "publishing", publish: intent as IsolationPublishIntent });
  }
  if (state === "conflict") {
    if (raw.publish !== undefined || raw.resultCommit !== undefined || raw.sourceSnapshotSha !== undefined
      || raw.sourceRevision !== undefined || raw.rebound !== undefined || raw.dismissedRevision !== undefined) return corrupt();
    const conflict = raw.conflict as { message?: unknown; files?: unknown; at?: unknown } | undefined;
    if (!conflict || typeof conflict.message !== "string" || !Array.isArray(conflict.files)
      || !conflict.files.every((file) => typeof file === "string")) return corrupt();
    const at = typeof conflict.at === "number" && Number.isFinite(conflict.at) ? { at: conflict.at } : {};
    return transitionIsolation(value, {
      state: "conflict",
      conflict: { message: conflict.message, files: conflict.files as string[], ...at },
    });
  }
  if (state === "rebind-pending" || state === "cleanup-pending") {
    if (raw.publish !== undefined || raw.conflict !== undefined || raw.dismissedRevision !== undefined) return corrupt();
    if (raw.sourceRevision !== undefined && typeof raw.sourceRevision !== "string") return corrupt();
    if (raw.resultCommit !== undefined && !commit(raw.resultCommit)) return corrupt();
    if (raw.sourceSnapshotSha !== undefined && !commit(raw.sourceSnapshotSha)) return corrupt();
    if (state === "rebind-pending" && raw.rebound !== undefined) return corrupt();
    if (state === "cleanup-pending" && raw.rebound !== undefined
      && raw.rebound !== true && raw.rebound !== false) return corrupt();
    const nextState = state === "cleanup-pending" && raw.rebound === false ? "rebind-pending" : state;
    return transitionIsolation(value, {
      state: nextState,
      ...(typeof raw.resultCommit === "string" ? { resultCommit: raw.resultCommit } : {}),
      ...(typeof raw.sourceSnapshotSha === "string" ? { sourceSnapshotSha: raw.sourceSnapshotSha } : {}),
      ...(typeof raw.sourceRevision === "string" ? { sourceRevision: raw.sourceRevision } : {}),
      ...(nextState === "cleanup-pending" && raw.rebound === true ? { rebound: true as const } : {}),
    });
  }
  if (["active", "merge-ready", "missing", "unowned", "corrupt"].includes(String(state))) {
    if (raw.conflict !== undefined || raw.publish !== undefined || raw.resultCommit !== undefined
      || raw.rebound !== undefined || raw.sourceRevision !== undefined || raw.sourceSnapshotSha !== undefined
      || raw.dismissedRevision !== undefined && typeof raw.dismissedRevision !== "string") return corrupt();
    const normalized = transitionIsolation(value, {
      state: state as "active" | "merge-ready" | "missing" | "unowned" | "corrupt",
      ...(typeof raw.dismissedRevision === "string" ? { dismissedRevision: raw.dismissedRevision } : {}),
    });
    if (state === "missing" || state === "unowned" || state === "corrupt") delete normalized.targetRepair;
    return normalized;
  }
  return corrupt();
}

export const isManagedIsolationBranch = (branch?: string | null): boolean =>
  !!branch && /^polyth\/(isolate|integrate)\//.test(branch.replace(/^refs\/heads\//, ""));

export interface SessionIsolationMerge {
  targetBranch: string;
  /** Published result commit on the target branch. */
  commit: string;
  /** ms epoch when publication was recorded. */
  at: number;
}

/** Publication receipt carried by an isolation that has already reached its
 * target branch: rebind/cleanup after a merge keeps `resultCommit`; discard
 * cleanup never has one. */
export function publishedIsolationMerge(
  isolation: SessionIsolation | null | undefined,
): Omit<SessionIsolationMerge, "at"> | null {
  if (!isolation || (isolation.state !== "rebind-pending" && isolation.state !== "cleanup-pending")) return null;
  return isolation.resultCommit ? { targetBranch: isolation.targetBranch, commit: isolation.resultCommit } : null;
}

/** A chat whose isolated work was merged back after its last turn is
 * finished: it takes no keep-alive. A later turn (`lastTurnAt`, which
 * keep-alives never move) or a fresh isolation (which drops the receipt)
 * opens it again. */
export const sessionFinishedByMerge = (
  session: Pick<SessionProjection, "isolationMerge" | "lastTurnAt">,
): boolean => !!session.isolationMerge && session.isolationMerge.at >= (session.lastTurnAt ?? 0);

export const isolationNeedsRecovery = (state: IsolationState): boolean =>
  state === "merging" || state === "publishing" || state === "rebind-pending" || state === "cleanup-pending";

export function isolationActions(status: IsolationStatusDto, sessionStatus?: SessionStatus) {
  const state = status.effectiveState ?? status.isolation?.state;
  const blocked = !!sessionStatus && isolationBlocksUserMutation(sessionStatus);
  const active = state === "active" || state === "merge-ready" || state === "conflict";
  return {
    canReview: active,
    // `targetDirty` is informational: Git carries compatible local work
    // forward. Keep honoring the legacy blocking reason for older servers.
    canMerge: active && !blocked && status.suggestion?.hasChanges === true
      && status.suggestion.reason !== "dirty-target"
      && status.suggestion.reason !== "target-overlap"
      && status.suggestion.reason !== "destination-unavailable",
    canKeep: active && !blocked,
    canResolve: (state === "conflict" || status.suggestion?.reason === "target-overlap")
      && !blocked && status.suggestion?.reason !== "destination-unavailable",
    canDiscard: (active || state === "missing") && !blocked && status.suggestion?.reason !== "destination-unavailable",
    needsRecovery: !!state && !blocked && (isolationNeedsRecovery(state) || state === "missing" || state === "unowned" || state === "corrupt"),
  };
}

export interface CreateIsolatedSessionInput {
  projectId: string;
  /** Package-owned chat lane, with the same validation as CreateSessionInput. */
  purpose?: string;
  repositoryIds?: readonly string[];
  harness?: HarnessSelection;
  title?: string;
  model?: ModelRef;
  agent?: string;
  sourceSessionId?: string;
  /** Local branch that is currently checked out; merge-back returns to that workspace. */
  targetBranch?: string;
  /** As `CreateSessionInput.sharing`: the audience chosen before the chat
   *  existed (Spaces §14.3). Refused together with a `start`. */
  sharing?: SessionCreationSharing;
}

/** `POST /api/worktrees/sessions`: start a chat in a linked worktree the
 *  server allocates first, so the client makes one request. `new-worktree`
 *  picks a unique codename branch from `base` (or HEAD); `branch` opens or
 *  creates the worktree of that branch. Keyed by `clientOperationId` like
 *  `createSession`: a resend returns the first chat and its worktree. */
export interface StartWorktreeSessionInput {
  projectId: string;
  target:
    | { kind: "new-worktree"; base?: string }
    | { kind: "branch"; branch: string; base?: string };
  purpose?: string;
  repositoryIds?: readonly string[];
  harness?: HarnessSelection;
  title?: string;
  model?: ModelRef;
  agent?: string;
  start?: SessionStartRequest;
  clientOperationId?: string;
}

export interface IsolationSuggestionDto {
  eligible: boolean;
  hasChanges: boolean;
  targetBranch: string;
  targetDirty: boolean;
  revision: string;
  reason?:
    | "not-isolated"
    | "working"
    /** The session rests but its runtime is not proven settled; `hasChanges`
     *  is still read so the card can say the work waits. */
    | "runtime-recovering"
    | "no-turn"
    | "no-changes"
    | "dismissed"
    | "conflict"
    | "target-overlap"
    | "dirty-target"
    | "missing"
    | "unowned"
    | "corrupt"
    | "destination-unavailable"
    | "merging";
  /** Set when the agent checked out a branch of its own in the session's
   *  checkout (the work integrates from it as usual): that branch's name. */
  checkedOutBranch?: string;
}

/** A delegated agent session working in its own managed checkout. The checkout
 *  was branched from the delegating session's checkout and merges back into
 *  it, so the delegating session owes it a merge or discard decision. */
export interface DelegatedIsolationDto {
  sessionId: string;
  title: string;
  status: SessionStatus;
  /** Effective isolation state (derived from Git when it can be read). */
  state: IsolationState;
  /** Work the merge target does not have yet. Unknown, and reported false,
   *  while the child is still running. */
  hasChanges: boolean;
  /** HEAD + dirty-tree fingerprint of the child checkout; "" when unknown. */
  revision: string;
  worktreePath: string;
  worktreeBranch: string;
  targetBranch: string;
  conflictFiles?: string[];
}

export interface IsolationStatusDto {
  isolation: SessionIsolation | null;
  suggestion: IsolationSuggestionDto | null;
  /** Delegated isolated sessions that merge back into this session's
   *  checkout. While any remain, this session can neither merge nor discard:
   *  removing its checkout would strand their work. */
  delegated?: DelegatedIsolationDto[];
  /** Derived from Git + persisted isolation without writing. */
  effectiveState?: IsolationState | null;
  /** Local branches this session's work can be integrated into instead: every
   *  ordinary branch currently checked out in a checkout of the same
   *  repository. Listed only while there is work to integrate and the target
   *  can still be chosen; older servers omit it. */
  targets?: IsolationTargetDto[];
  /** Local branches checked out nowhere that the work can be integrated into
   *  too (`IsolationMergeInput.target` without `path`): Polyth first opens an
   *  ordinary linked checkout of the chosen branch, and the session returns
   *  there. Sorted by name, at most `ISOLATION_BRANCH_TARGETS_MAX`; listed
   *  under the same conditions as `targets`. Older servers omit it. */
  branches?: string[];
  actions?: {
    canReview: boolean;
    canMerge: boolean;
    canKeep: boolean;
    canResolve: boolean;
    canDiscard: boolean;
    canRecover: boolean;
    canAbandon: boolean;
    /** The work can be integrated into a branch from `targets` other than the
     *  recorded one, or into one of `branches` (`IsolationMergeInput.target`). */
    canChooseTarget?: boolean;
  };
}

/** A branch an isolated session can be integrated into: a local branch and
 *  the checkout it is checked out in, which the session returns to. */
export interface IsolationTargetDto {
  branch: string;
  path: string;
  /** This checkout is the one the session was isolated from. */
  origin: boolean;
  /** The recorded target: integrating without a `target` uses this one. */
  current: boolean;
}

/** `POST /api/isolation/:sessionId/merge` body. `target` integrates into
 *  another checked-out branch than the recorded one: the session's target is
 *  rewritten to it (a durable, at-rest choice) and the usual merge runs.
 *  `push` then publishes the target branch from its checkout to its upstream
 *  remote (else `origin`) with the acting person's account; a refused push
 *  never undoes the merge (`IsolationMergeResultDto.pushed`). */
export interface IsolationMergeInput {
  /** Without `path`, `branch` is one of the status's `branches`: a checkout
   *  of it is opened first. */
  target?: { branch: string; path?: string };
  push?: boolean;
}

/** `POST /api/isolation/:sessionId/retarget` body: choose the branch the work
 *  will be integrated into, without integrating yet. One of the status's
 *  `targets`; the change is recorded as an `isolation/retargeted` event. */
export interface IsolationRetargetInput {
  branch: string;
  /** Omitted for one of the status's `branches` (a checkout is opened). */
  path?: string;
}

/** Cap on `IsolationStatusDto.branches`. */
export const ISOLATION_BRANCH_TARGETS_MAX = 200;

/** The push a merge ran after publishing (`IsolationMergeInput.push`). */
export type IsolationTargetPushDto =
  | { ok: true; remote: string; branch: string }
  | { ok: false; remote: string; branch: string; code?: string; message: string };

export interface IsolationMergeResultDto {
  ok: true;
  commit: string;
  targetBranch: string;
  session: SessionProjection;
  /** False when Git published but rebind/cleanup still needs recovery. */
  finalized: boolean;
  /** Present when the merge was asked to push its target branch. */
  pushed?: IsolationTargetPushDto;
}

/** Result of moving an existing ordinary session into its own managed
 *  checkout (`POST /api/isolation/:sessionId/isolate`). */
export interface IsolateSessionResultDto {
  ok: true;
  session: SessionProjection;
  /** Where merge-back returns: the branch the session worked on before. */
  targetBranch: string;
  /** Uncommitted paths left in the checkout the session worked in. The
   *  isolated checkout starts from that checkout's last commit. */
  originUncommitted: number;
}

/** Result of committing and pushing an isolated workspace to a remote branch.
 *  The isolation itself is untouched: the session keeps its own workspace. */
export interface IsolationPushResultDto {
  ok: true;
  branch: string;
  remote: string;
  commit: string;
}

export function isGitWorktreeIsolation(
  value: SessionIsolation | null | undefined,
): value is SessionIsolation {
  return !!value && value.kind === "git-worktree";
}

/** Idle assist: recap + one suggested follow-up, keyed to the log tail.
 *  Projection-only — it is never model-visible unless the user sends it. */
export interface SessionAssist {
  recap: string;
  /** Absent when there is no grounded follow-up — a finished task, a closed
   *  conversation. "No suggestion" is a legitimate result, so it is modelled
   *  as an absent field rather than an empty call to action. */
  suggestion?: string;
  /** Raw log seq the assist settled against; only newer conversation activity makes it stale. */
  atSeq: number;
  generatedAt: number;
}

/** Server-owned pending resume after a provider rate-limit / quota stop. */
export interface SessionResumeState {
  /** ms epoch when the last user message is auto-resent. */
  resumeAt: number;
  scope: RateLimitScope;
  provider?: string;
  /** Provider-advised wait in seconds, when the error carried one. */
  retryAfterSec?: number;
  /** Absolute ms epoch when the provider window resets. */
  resetAt?: number;
  /** 1 on the first limit hit for this message, incremented on repeats. */
  attempt: number;
  /** seq of the user/message that will be re-sent. */
  userMessageSeq: number;
  /** Bounded retry policy this wait belongs to; absent = unbounded. */
  maxAttempts?: number;
  /** Run native context compaction before the resend so the replay spends
   *  fewer tokens. Consumed (cleared) by the first compaction attempt. */
  compactFirst?: boolean;
}

/** A person paused this session mid-turn (`turn/stopped` with `paused`).
 *  Set by the paused stop and cleared by `session/pause-ended`. */
export interface SessionPauseState {
  /** ms epoch of the paused stop. */
  at: number;
  /** seq of the paused `turn/stopped`. */
  stopSeq: number;
}

/** Durable receipt of a chat's latest move to another project, written in the
 *  same transaction as its `session/project-moved` event. It is the only
 *  evidence canonical reconciliation accepts for finishing a move whose
 *  resource registry update was interrupted. */
export interface SessionProjectMove {
  fromProjectId: string;
  toProjectId: string;
  /** ms epoch of the commit. */
  at: number;
  operationId: string;
}

/** Evidence that the native leg named by `runtimeBinding` executes nothing, so
 *  the next execution may start a fresh epoch without another proof. `released`
 *  is the harness's own receipt; `at-rest` means Polyth held no runtime, turn or
 *  admission for the session when the binding was left behind. It stops
 *  counting as soon as the binding it names is replaced. */
export interface SessionReleasedExecution extends ExecutionReleaseProof {
  proof: "released" | "at-rest";
}

/** Payload of the ignorable `session/project-moved` marker. */
export interface SessionProjectMovedData {
  fromProjectId: string;
  toProjectId: string;
  /** Names at the time of the move: the log outlives both projects. */
  fromProjectName?: string;
  toProjectName?: string;
  /** The chat the person moved; a delegated subagent names its top ancestor. */
  rootSessionId: string;
  operationId: string;
}

export const SESSION_PROJECT_MOVED_EVENT = "session/project-moved" as const;

/** Why a chat cannot move right now. Stable identifiers: clients word them. */
export type SessionMoveBlockReason =
  | "archived"
  | "busy"
  | "delegated"
  | "isolated"
  | "other-machine"
  | "package-owned"
  | "personal-context"
  | "private"
  | "queued"
  | "too-large"
  | "unsupported"
  | "widening";

export interface SessionMoveBlock {
  reason: SessionMoveBlockReason;
  message: string;
}

export interface SessionMoveInput {
  projectId: string;
  /** Refuses the move when the chat has meanwhile left this project. */
  expectedProjectId?: string;
  /** The person confirmed that moving this chat where more people can open it
   *  shows them what its agent already saw of their personal notes. Required
   *  for any move that adds a reader to such a chat; never for a move that
   *  does not widen it (Spaces §14.6). */
  acknowledgePersonalContext?: boolean;
}

/** What a move would do, without doing it. */
export interface SessionMovePreview {
  sessionId: string;
  fromProjectId: string;
  toProjectId: string;
  /** Every chat that moves: the chat itself, then its delegated subagents. */
  sessionIds: string[];
  /** A running native leg has to be replaced in the target's folder. */
  restartsAgent: boolean;
  /** People who can open the chat only after the move, and only before it. */
  gains: SessionPerson[];
  loses: SessionPerson[];
  /** Set when the move would be refused. */
  blocked?: SessionMoveBlock;
}

export interface SessionMoveResult {
  session: SessionProjection;
  /** Every chat that moved; empty when the chat was already there. */
  sessionIds: string[];
  operationId?: string;
}

/** Server-internal seam between the canonical layer and the domain service.
 *  Never reachable from a request: routes pass only `SessionMoveInput`. */
export interface SessionMoveHooks {
  /** Runs after the domain commit, before any reader hears of the move. */
  afterCommit?(move: SessionProjectMove, sessionIds: readonly string[]): void;
  /** Who could open each moved chat before it left. */
  formerReaders?: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface SessionProjection {
  /** Complete navigator subset; absent detail fields only invalidate their cache. */
  summary?: true;
  /** Navigator-only isolation marker, without checkout ownership details. */
  isolationSummary?: "git-worktree";
  /** Navigator-only: the repository ids of a subset session
   *  (`sessionRepositoryScope` in `@polyth/contracts/workspace`). Present only
   *  on summaries, where `workspace` stays out; absent means the whole
   *  Project (or a reader that predates the field). Derived, never stored. */
  repositoryScope?: SessionRepositoryScope;
  /** Resumable native import; canonical events remain authoritative. */
  historyImport?: { state: "pending" | "in-progress" | "failed" | "complete"; count: number; digest?: string; code?: string };
  id: string; projectId: string; parentId?: string;
  /** The chat this one was forked from (`session/forked`): a fork carries
   *  `parentId` for lineage but is a chat of its own — never a delegated
   *  subagent, so subagent classification excludes `forkOf` rows. Absent on
   *  ordinary chats and legacy forks (whose lineage lives in the copied
   *  `session/forked` marker alone). */
  forkOf?: string;
  /** Immutable package-owned session kind, set at creation. A purpose session
   * belongs to the workbench profile that declares the same `sessionPurpose`
   * and receives that package's per-turn context; forks inherit it. Absent
   * means an ordinary chat. */
  purpose?: string;
  /** The two people of a direct conversation (`CreateConversationInput.direct`),
   *  ids sorted. Set once at creation; its audience stays these two. A reader
   *  finds the other person by dropping their own id. */
  directPeople?: [string, string];
  /** The automation that started this session without a person. Set once at
   * creation by trusted server code, never accepted over HTTP and never
   * inherited by forks or delegated children. Absent on ordinary chats. */
  origin?: SessionOrigin;
  /** The agent that opened this chat without filing it under its own, as every
   * chat an automation opens. Set once at creation by trusted server code,
   * never beside `parentId` and never inherited by forks. */
  openedBy?: SessionOpener;
  /** An agent opened this chat with `agent.spawn`, so its answer is read by an
   * agent and it starts with less text. Set once at creation by trusted server
   * code, always beside `parentId`; a fork does not keep it. A child without
   * it (`session.create`, a workflow step, a native child) starts in full. */
  delegated?: true;
  /** Snapshot of this session's repository membership and checkout roots. */
  workspace?: SessionWorkspace;
  /** Absence on legacy sessions is migrated to Auto with the bundled harness. */
  harness?: HarnessSelection;
  resolvedHarnessId?: string;
  /** The current native leg is private: it was created on a harness whose
   * private sessions are on in Harness Settings, so its transcript is not in
   * that harness's own history (Polyth keeps it) and it resumes private.
   * Private sessions are a harness setting, not a property of the chat: a leg
   * on another harness follows that harness's setting and updates this mark,
   * and any harness can take the chat. Unrelated to sharing
   * (`privateSessionOwner`). */
  privateSession?: true;
  runtimeLeg?: RuntimeLeg;
  harnessTransition?: HarnessTransition;
  /** Owning Space, denormalized from the project so listing/broadcast filters
   *  never need a project join. Backfilled by session-store migration v10. */
  spaceId?: string;
  /** The person this session currently acts for: the author of its latest
   *  admitted human message, or the authenticated person who created it (that
   *  is recorded before its runtime exists, so a Relay can resolve its member
   *  accounts). A delegated child inherits its parent's at creation;
   *  agent/system prompts never change it. Tools, credentials and outside
   *  services must act as this person and nobody else. Absent on sessions no
   *  person has written to or created since authorship shipped. */
  actor?: SessionPerson;
  /** The agent of this chat, or one of its subagents, has read someone's
   *  personal notes. The harness's own context now holds them, so the chat can
   *  no longer be opened to others (Spaces §14.6). A fork keeps it. */
  personalContext?: true;
  /** The reader's view of who can open this chat. Added per person on every
   *  read and broadcast; never persisted. Absent without canonical identity. */
  sharing?: SessionSharingView;
  /** The reader muted this chat (per person, like `draft`). */
  muted?: boolean;
  /** Archived for the reader alone (per person, like `muted`): their view
   *  reads `status: "archived"` while the chat itself is not, and nobody
   *  else's changes. Absent when the chat itself is archived. Restored with
   *  `SessionService.setPersonArchived`, or by a mention. */
  archivedForMe?: true;
  title: string;
  /** How the current title was chosen; O(1) precedence without log scans. */
  titleSource?: SessionTitleSource;
  status: SessionStatus;
  model?: ModelRef; agent?: string;
  createdAt: number; updatedAt: number;
  lastTurnAt?: number; tokenTotals?: TokenUsage; costTotal?: number;
  /** Live context occupancy from runtime telemetry; never inferred from tokenTotals. */
  contextWindow?: ContextWindowState;
  /** Bumps when the in-memory native command catalog changes. */
  nativeCommandsRevision?: number;
  /** The current harness leg's suggested next prompt. Live-only: it belongs to
   * the idle composer, clears when a turn starts and is never persisted. */
  promptSuggestion?: string;
  worktreePath?: string;
  /** Isolation lifecycle; independent of `status`. */
  isolation?: SessionIsolation;
  /** Durable receipt that this session's isolated branch was published into
   *  its target branch. Written when publication is proven, it outlives the
   *  isolation record and cleanup; a fresh isolation clears it. */
  isolationMerge?: SessionIsolationMerge;
  backendSessionId?: string;
  /** Durable identity of the endpoint generation that owns backendSessionId.
   * A generation-only binding may not be silently carried to a replacement. */
  runtimeBinding?: PersistedRuntimeBinding;
  /** Presentation-only endpoint control for epoch-pending chrome.
   * Not an identity field and not stored on PersistedRuntimeBinding. */
  runtimeControl?: "owned" | "borrowed";
  /** Highest canonical event sequence whose runtime-derived projection effects
   * were applied. Makes post-ingestion projection repair idempotent. */
  runtimeObservationSeq?: number;
  goal?: { objective: string; status: string };
  // -- optional metadata (backward compatible: absent on old records) --
  attention?: SessionAttention;
  labelIds?: string[];
  folderId?: string;
  branch?: string;
  worktreeId?: string;
  worktreeState?: WorktreeState;
  agentProfileId?: string;
  /** Organization metadata, never written to the session event log. */
  pinned?: { position: number };
  /** Durable navigation/notification state for workflows that outlive a view. */
  backgroundWork?: BackgroundWorkState;
  /** See `SessionNativeBackgroundTasks`. */
  nativeBackgroundTasks?: SessionNativeBackgroundTasks;
  /** Small-model idle assist; stale once the log grows past atSeq. */
  assist?: SessionAssist;
  /** Pending auto-resume after a provider rate-limit / quota stop. The server
   *  owns the timer and re-sends the last user message at resumeAt; the UI
   *  shows a countdown with cancel / switch-model actions. Cleared when the
   *  resend starts, the user cancels, or any newer turn begins. */
  resume?: SessionResumeState;
  /** The latest move to another project; see `SessionProjectMove`. */
  projectMove?: SessionProjectMove;
  /** See `SessionReleasedExecution`. */
  releasedExecution?: SessionReleasedExecution;
  /** A person paused the session's turn; the work waits for Continue (or a
   *  Stop that ends it). Its status is idle meanwhile. Agents may not continue
   *  it, and wakes addressed to it wait until the pause ends. */
  paused?: SessionPauseState;
  /** What is armed to wake this chat later (see `SessionWait`). Absent when
   *  nothing is; written only through `SessionService.recordWait`. */
  waits?: SessionWait[];
  /** Durable counter for a bounded provider-error auto-retry chain, keyed to
   *  the prompt the chain replays (`anchorSeq` is the original user message,
   *  so an auto-resume resend keeps it). It outlives the pending wait, which
   *  `turn/started` clears, so `attempts` counts real resends and a persistent
   *  provider rejection stops the loop instead of retrying forever. Removed
   *  when the chain settles: a terminal stop, a fresh prompt, a manual resume
   *  or an explicit cancel. */
  autoRetry?: { anchorSeq: number; attempts: number; maxAttempts?: number };
  /** Effective auto-accept policy (own setting or nearest parent's) —
   *  drives the loud header indicator. Never a global default. True for both
   *  "on" (routine actions) and "all" (Full access). */
  autoAccept?: boolean;
  /** Effective Full access: every request no explicit deny rule blocks is
   *  approved automatically, high-risk ones included. Only a person sets it,
   *  directly or through a judge they gave that action (it acts with their
   *  access, so it cannot reach a chat they could not manage). */
  autoAcceptAll?: boolean;
  /** Explicit durable choice owned by this canonical session. Absent means
   *  inherit, preserving projections written before this field existed. */
  autoAcceptSetting?: "on" | "off" | "all";
  /** Session-owned memory narrowing. Omitted fields inherit project policy. */
  memoryPolicy?: MemoryNarrowing;
  /** This chat's own "Chat memory" choice; absent follows the person's default. */
  compactionPreference?: CompactionPreference;
  /** Per-session composer draft text, persisted server-side so it syncs
   *  across clients. Cleared on send. */
  draft?: string;
  /** Timestamp (ms) of the last authoritative draft write; clients use it as
   * a compare-and-set witness and preserve unordered local/server variants. */
  draftUpdatedAt?: number;
  /** The draft's pending attachment pills (metadata only; the bytes already
   *  live on the server, e.g. under `_inbox/`). Written with `draft` under the
   *  same `draftUpdatedAt` witness, so text and pills never drift apart across
   *  devices. Absent means none. Server-sanitized: URLs are recomputed. */
  draftAttachments?: AttachmentRef[];
  /** Navigator-only: the first line of the reader's own unsent draft, at
   *  most `SESSION_DRAFT_PREVIEW_MAX` characters. Present only on summaries,
   *  where the full `draft` stays out; absent means no draft. Derived, never
   *  stored. */
  draftPreview?: string;
}

export const SESSION_DRAFT_PREVIEW_MAX = 120;
/** Most pills a synced draft keeps; the same bound a sent turn has. */
export const MAX_DRAFT_ATTACHMENTS = 50;

/** First non-blank line of a draft, bounded for the navigator; undefined for
 *  a blank draft. A draft of attachments only previews as their names, so a
 *  chat whose draft is a photo still reads as a draft on every device. Shared
 *  by every summary producer so they agree. */
export function sessionDraftPreview(
  draft: string | undefined | null,
  attachments?: readonly Pick<AttachmentRef, "name">[] | null,
): string | undefined {
  const line = draft?.split("\n").find((candidate) => candidate.trim())?.trim();
  if (line) return line.slice(0, SESSION_DRAFT_PREVIEW_MAX);
  const names = (attachments ?? []).map((ref) => ref.name.trim()).filter(Boolean);
  return names.length ? `📎 ${names.join(", ")}`.slice(0, SESSION_DRAFT_PREVIEW_MAX) : undefined;
}

/** Per-session auto-accept policy. "inherit" (the default) walks to the
 *  nearest ancestor with an explicit setting; the root default is off.
 *  "off" on a child is the explicit opt-out from an inherited "on"/"all".
 *  "on" approves routine requests and holds high-risk ones for a person;
 *  "all" (Full access) approves everything no explicit deny rule blocks. */
export type AutoAcceptSetting = "on" | "all" | "off" | "inherit";

/** Effective auto-accept level after inheritance. */
export type AutoAcceptLevel = "off" | "routine" | "all";

export interface AutoAcceptDto {
  setting: AutoAcceptSetting;
  /** Any automatic approval applies ("on" or "all"). */
  effective: boolean;
  /** Which requests are approved automatically; older servers omit it. */
  level?: AutoAcceptLevel;
  /** The level "inherit" would give: the nearest ancestor's, else the Space's
   *  "Full access always" default. Older servers omit it. */
  inherited?: AutoAcceptLevel;
}

/** Persisted binding snapshot for session debug. Identity hashes only — no
 * prompts, tokens, or provider credentials. */
export interface SessionDebugRuntimeBindingDto {
  authorityId: string;
  generation: number;
  epoch: number;
  continuity: "verified" | "generation-only";
  protocol: "legacy" | "v2";
  location: RuntimeLocation;
  historyBaseline?: "empty" | "copied" | "import";
}

/** Attached-endpoint snapshot for session debug. Never includes URL,
 * authentication values, or instance tokens. */
export interface SessionDebugEndpointDto {
  authorityId: string;
  generation: number;
  control: { kind: "owned" | "borrowed"; source?: "shared" | "external" };
}

export interface SessionDebugEpochReplacedDto {
  reason: string;
  old: RuntimeEpochIdentity;
  new: RuntimeEpochIdentity;
  seq: number;
}

/** Computed recovery-plan stats. Never includes recoveryContext text. */
export interface SessionDebugRecoveryPlanDto {
  epoch: number;
  markerSeq: number;
  omittedMessages: number;
  omittedPins: number;
  omittedKnowledge: number;
  omittedSummaries: number;
  sectionsCapped: string[];
  sectionChars: {
    intent: number;
    durable: number;
    summaries: number;
    dialogue: number;
  };
  goalRestored: boolean;
  restored: boolean;
}

/** Bounded failure facts for session diagnostics. Tool inputs are never
 * included; identifiers, a safe error code and elapsed time are enough to
 * locate the failing boundary without exposing submitted content. */
export interface SessionDebugErrorDto {
  seq: number;
  time: number;
  type: string;
  message: string;
  callId?: string;
  tool?: string;
  mcpServer?: string;
  operation?: string;
  code?: string;
  durationMs?: number;
  /** True when an adapter supplied only its generic fallback message. */
  messageFallback?: true;
}

/** Volatile first-create/first-turn timing, in milliseconds on a monotonic
 * clock. Missing stages were not observed; samples do not survive restart. */
export interface SessionSpawnTimingDto {
  /** Wall-clock timestamp for identifying the creation sample. */
  startedAt: number;
  harnessId?: string;
  runtimeAcquireMs?: number;
  nativeSessionCreateMs?: number;
  turnAdmissionMs?: number;
  /** A start only: from validated creation to its reply (row and first turn durable). */
  startReplyMs?: number;
  /** From validated creation to the first accepted runtime turn-content event. */
  firstRuntimeEventMs?: number;
  /** True only when acquisition reused an initialized runtime entry. */
  warmRuntimeHit?: boolean;
  /** Physical local process launch to health readiness, when observed. */
  runtimeSpawnMs?: number;
}

/** Durable + live diagnostics exposed to authenticated agent clients. Secret
 * values are never present: pending requests contain opaque ids only. */
export interface SessionDebugDto {
  /** Bounded in-memory creation sample; absence is unknown, not zero. */
  spawnTiming?: SessionSpawnTimingDto;
  /** Diagnostics sample a bounded newest window; absence outside it is unknown. */
  historyWindow?: { fromSeq: number; throughSeq: number; complete: boolean };
  recoveryPlanStatus?: "computed" | "outside-window";
  status: SessionStatus;
  eventCount: number;
  latestSeq: number;
  lastEvent?: { seq: number; time: number; type: string };
  runtime: {
    attached: boolean;
    activeTurn: boolean;
    admissionPending: boolean;
    turnId?: string;
    backendSessionId?: string;
    worktreePath?: string;
  };
  queue: QueueItemDto[];
  pending: {
    permissions: string[];
    questions: string[];
    secrets: string[];
  };
  recentErrors: SessionDebugErrorDto[];
  runtimeBinding?: SessionDebugRuntimeBindingDto;
  endpoint?: SessionDebugEndpointDto;
  counts: {
    fencedOperations: number;
    unknownOperations: number;
    heldForReview: number;
  };
  lastEpochReplaced?: SessionDebugEpochReplacedDto;
  recoveryPlan?: SessionDebugRecoveryPlanDto;
}

/** Trusted package callback under the canonical session lock, after proven
 * runtime release. Never transport callbacks or paths through public HTTP. */
export interface WorkspaceMutationScope {
  snapshot(): Promise<SessionProjection>;
  commit(workspace: SessionWorkspace, scalar?: {
    worktreePath?: string | null;
    branch?: string | null;
    isolation?: SessionIsolation | null;
  }): Promise<SessionProjection>;
}

export interface SessionService {
  switchHarness?(
    sessionId: string,
    selection: HarnessSelection,
    timing?: "after-turn" | "stop-now",
    /** Launch-time selection for the target leg. A submit-time route change
     *  passes the model/agent its own first turn will use, so a launch-locked
     *  runtime is created with that selection instead of its default. */
    launch?: RuntimeLaunchSelection,
    /** Server-only: a Relay hand-over between member accounts. Never taken
     *  from an HTTP body. */
    relay?: HarnessRelayHandover,
  ): Promise<SessionProjection>;
  /** Cancel is valid only while the previous runtime still owns authority. */
  cancelHarnessSwitch?(sessionId: string): Promise<SessionProjection>;
  /** Restart the current harness through the switch transaction: stop now,
   *  prove release, then start a fresh native leg on the same harness. No
   *  replacement happens without release proof; a pending transition is
   *  continued instead of starting another. */
  restartRuntime?(sessionId: string): Promise<SessionProjection>;
  /** Create a chat. `admission.author` is the authenticated person creating
   *  it; the server records them as the chat's actor before any runtime is
   *  acquired, so per-person harness selection (a Relay's member accounts)
   *  already acts for the right person while the first turn is still queued. */
  create(input: CreateSessionInput, admission?: TurnAdmission): Promise<SessionRef>;
  /**
   * Internal seam for a layer that allocates a new chat's id before `create`
   * or `start` (the canonical resource authority): the id reserved for a
   * process kept ready that fits this chat exactly, or undefined
   * (docs/architecture/multi-harness.md#a-process-kept-ready). `input` is the
   * create input; an `id` in it must come with `idAlias`. The caller creates
   * the chat under the returned id or gives it back with
   * `releaseReservedSessionId`. Never reachable from a client.
   */
  reserveSessionId?(input: CreateSessionInput, admission?: TurnAdmission): Promise<string | undefined>;
  /** The chat a reserved id was returned for was not created. */
  releaseReservedSessionId?(sessionId: string): Promise<void>;
  /** Create a chat and own its whole start. Resolves once the canonical row
   *  and the first turn's queue row are durable — before the runtime exists.
   *  Runtime creation and delivery continue on the server, survive a restart,
   *  and a failure leaves the chat `failed` with `SESSION_START_FAILED_EVENT`.
   *  `admission` is server-only, as for `send`. */
  start?(input: StartSessionInput, admission?: TurnAdmission): Promise<StartSessionResult>;
  /** Canonical membership mutation. Preserves session identity and rejects
   * stale revisions or an unsafe in-flight execution transition. */
  updateWorkspace?(sessionId: string, selection: SessionWorkspaceSelection): Promise<SessionProjection>;
  /** Internal checkout-owner update, with optimistic revision protection.
   * Never expose caller-supplied paths through a public HTTP endpoint. */
  patchWorkspace?(sessionId: string, workspace: SessionWorkspace, expectedRevision?: number): Promise<SessionProjection>;
  /** Fences admission for the entire checkout mutation. Releases the actual
   * runtime first and establishes its next epoch after the callback settles. */
  withWorkspaceMutation?<T>(sessionId: string, expectedRevision: number, mutate: (scope: WorkspaceMutationScope) => Promise<T>): Promise<T>;
  /** Result carries turnId for admitted turns or queueId+queued for deferred delivery.
   *  `admission` is server-only (see TurnAdmission); `input.author` is ignored. */
  send(sessionId: string, input: UserTurnInput, admission?: TurnAdmission): Promise<SendResult>;
  /** Read-only recovery view for one account-scoped client admission token.
   * It projects the existing durable operation/queue authorities. */
  clientMutationStatus?(sessionId: string, clientOperationId: string): Promise<ClientMutationStatusDto>;
  /** Stop. On a paused session it ends the pause for good. `bySessionId` is
   *  the agent chat that asked (session.cancel): the stop is recorded as its
   *  own, so a wake watch it armed on this chat does not report it back. */
  abort(sessionId: string, options?: { source?: string; bySessionId?: string }): Promise<void>;
  /** A person pauses the running turn: it is interrupted like Stop, but the
   *  stop is recorded as paused (projection.paused), and whoever waits on the
   *  session learns it paused, not that it ended. Rejects `not-running` when
   *  no turn is under way. */
  pause?(sessionId: string, options?: { source?: string }): Promise<void>;
  /** Continue a paused session: a hidden turn on the same history asks the
   *  agent to carry on from where it was interrupted. Rejects `not-paused`. */
  continuePaused?(sessionId: string, options?: { source?: string }): Promise<SendResult>;
  /** Turn off the silence stop for one open call of the current turn (the
   *  hard ceiling stays); records `tool/keep-running`. Idempotent. Rejects
   *  `conflict` when the call is not open in the current turn. */
  keepToolRunning?(sessionId: string, callId: string, options?: KeepToolRunningOptions): Promise<void>;
  /** Compact the conversation context: the runtime's native compaction when
   * it has one, otherwise Polyth's own (summary + fresh native leg); a native
   * compaction the harness refuses or fails falls back to Polyth's. Resolves
   * once the compaction is under way; `session/compacted` or
   * `session/compaction-failed` records its outcome. */
  compact?(sessionId: string): Promise<void>;
  /** Drop a pending rate-limit auto-resume (projection.resume). No-op when
   *  nothing is scheduled. */
  cancelResume?(sessionId: string): Promise<void>;
  /** Choose whether the pending rate-limit resume compacts the native context
   *  before it resends (projection.resume.compactFirst). Rejects `no-resume`
   *  when nothing is scheduled. */
  setResumeCompact?(sessionId: string, compact: boolean): Promise<void>;
  /** Run the pending rate-limit resume immediately: re-send the last user
   *  message now, optionally choosing its model and/or safe harness route.
   *  A bare ModelRef remains accepted for older callers. Rejects `no-resume`
   *  when nothing is scheduled. */
  resumeNow?(sessionId: string, options?: ResumeTurnOptions | ModelRef): Promise<SendResult>;
  /** No atSeq: copy the complete effective history. With atSeq: per-message
   *  fork — the child prefix ends strictly BEFORE the target user message and
   *  the excluded prompt returns as an editable draft. */
  fork(sessionId: string, atSeq?: number): Promise<ForkResult>;
  /** Soft-rewind to a user message without mutating prior events.
   *  `files: "restore"` also puts back the files the cut turns changed (only
   *  while no turn runs); the default keeps every file as it is. */
  rewind?(sessionId: string, atSeq: number, options?: { files?: "restore" | "keep" }): Promise<SessionEvent>;
  /** What a rollback to `atSeq` would do to the files. Read-only. */
  previewRewindFiles?(sessionId: string, atSeq: number): Promise<RewindFilesPreview>;
  /** Restore the tail hidden by the active rewind marker, and the files that
   *  rollback put back where they are still exactly as it left them. */
  clearRewind?(sessionId: string): Promise<SessionEvent>;
  /** What clearRewind would put back on disk. Read-only. */
  previewRewindRestore?(sessionId: string): Promise<RewindRestorePreview>;
  /** Execute a composer `!` command through the shell permission family. */
  /** `person`: the signed-in person running it; their Credential Vault
   *  entries resolve first. Absent → Space entries only. */
  runShell?(sessionId: string, command: string, person?: SessionPersonScope): Promise<ShellTurnResult>;
  archive(sessionId: string): Promise<void>;
  restore(sessionId: string): Promise<void>;
  /** Hard-delete the session (durable log + projection + queue) and any
   *  package-owned isolation resources. Callers confirm destructive intent
   *  upstream. An already-absent workspace needs no runtime rebind; a present
   *  workspace is removed only after exact ownership is proven and any
   *  execution bound to it has verified release. Uncertain upstream identity
   *  remains fenced by the durable
   *  deletion tombstone. Optional so existing fakes/tests remain valid. */
  delete?(sessionId: string, options?: SessionDeleteOptions): Promise<void>;
  list(projectId?: string): Promise<SessionProjection[]>;
  sync(projectId: string): Promise<SessionProjection[]>;
  snapshot(sessionId: string): Promise<SessionProjection>;
  /** Live runtime feature surface for composer/settings diagnostics. */
  runtimeFeatures?(sessionId: string): Promise<RuntimeFeaturesDto>;
  /** What fills the context, from the live runtime only; null when unknown. */
  contextBreakdown?(sessionId: string): Promise<ContextBreakdown | null>;
  /** How often the agent lost the exact older messages of this chat. */
  memoryShortened?(sessionId: string): Promise<MemoryShortenedDto>;
  /** `page` (beforeSeq/limit) selects the newest events in the window so deep
   *  logs hydrate incrementally; implementations may ignore it. */
  events(sessionId: string, afterSeq?: number, page?: EventPage): Promise<SessionEvent[]>;
  /** Fixed-high-water contiguous forward replay, independent of runtime startup. */
  replayPage?(sessionId: string, afterSeq: number, highWater?: number): Promise<SessionReplayPage>;
  /** Explicit lifecycle request, separate from persisted reads. */
  activate?(sessionId: string, options?: SessionActivateOptions): Promise<void>;
  summaries?(input: SessionSummaryQuery): Promise<SessionSummaryPage>;
  /** What was said in some chats of one conversation, newest page first. Persistence only. */
  said?(query: SaidQuery): Promise<SaidPage>;
  searchSaid?(query: SaidSearchQuery): Promise<SaidSearchPage>;
  saidDays?(query: SaidDaysQuery): Promise<SaidDay[]>;
  /** Read-only troubleshooting state. Does not attach or wake a runtime. */
  debug?(sessionId: string): Promise<SessionDebugDto>;
  /** `person` is the signed-in person answering; a Credential Vault run card
   *  accepts only the turn's own person. */
  replyPermission(sessionId: string, requestId: string, reply: "once" | "always" | "reject", scope?: "session" | "project", person?: AnsweringPerson): Promise<void>;
  /** A person's press on an open outgoing request of a matter. `start` begins
   *  the ten seconds (again after `stop` or `cancel`; no change while they
   *  run), `stop` freezes them, `cancel` returns the request to open. The
   *  only way such a call is let out: `replyPermission` refuses to. `start`
   *  answers undefined for any other request, which `replyPermission` takes.
   *  Too late throws `already-released` or `already-cancelled`. */
  /** With `revision` (`PermissionInputDto`) a `start` for anything but what is
   *  current throws `changed`. */
  holdPermission?(sessionId: string, requestId: string, action: PermissionHoldAction, person?: SessionPersonScope, options?: { revision?: number }): Promise<PermissionHoldResult | undefined>;
  /** The whole input of an open outgoing request. Never in the event log. */
  permissionInput?(sessionId: string, requestId: string, person?: SessionPersonScope, options?: { again?: boolean }): Promise<PermissionInputDto>;
  /** A person's own change to an open outgoing request: the call would run
   *  with it, and its agent is told. Takes back a running hold: whatever is
   *  changed needs a new press. */
  editPermissionInput?(sessionId: string, requestId: string, edit: PermissionInputEdit, person?: SessionPersonScope): Promise<PermissionInputDto>;
  /** A person asks for another wording: the call is refused with their words
   *  for the agent, and its next call of that tool in this turn names the
   *  request it `revises`. */
  revisePermission?(sessionId: string, requestId: string, words: string, person?: SessionPersonScope): Promise<void>;
  /** A person hands one open subagent permission request to its parent
   *  session's agent. Accepts the child or the parent's mirrored card,
   *  records the delegation durably and wakes the parent with the redacted
   *  request. Repeating it re-sends the same wake. */
  delegatePermission?(sessionId: string, requestId: string): Promise<void>;
  /** The parent agent's answer to a request a person delegated to it. Refused
   *  unless that open request is delegated to `delegateSessionId`. */
  replyDelegatedPermission?(delegateSessionId: string, sessionId: string, requestId: string, reply: "once" | "reject"): Promise<void>;
  replyQuestion(sessionId: string, requestId: string, answers: JsonObject): Promise<void>;
  /** `destination` is decided by the Space facade from the signed-in person,
   *  their role, the chat's audience and `reply.partition`; absent (trusted
   *  system callers) saves into the Space. */
  replySecret?(
    sessionId: string,
    requestId: string,
    reply: { action: "save"; value: string; partition?: SecureSafePartition } | { action: "dismiss" },
    destination?: SecretSaveDestination,
  ): Promise<void>;
  // -- additions (optional so existing fakes/tests remain valid) --
  /** Append session/metadata-changed and update the projection title. */
  rename?(sessionId: string, title: string): Promise<void>;
  /** Name a session whose request never reaches it as a visible user turn
   *  (a workflow parent launched with a task) through the same automatic
   *  ladder as a first message: Custom Titles when enabled, else the
   *  prompt-derived fallback. No-op unless the title is still a placeholder;
   *  settles once the title is applied or given up. */
  requestAutomaticTitle?(sessionId: string, request: string): Promise<void>;
  /** Folder/label assignment; folder must belong to the session's project.
   *  Folders and labels are shared Space organization; with `person` the pin
   *  is that person's own and never changes anyone else's view. */
  organize?(sessionId: string, patch: SessionOrganizePatch, person?: SessionPersonScope): Promise<void>;
  /** Projection-only reconciliation after a linked worktree is removed. */
  markWorktreeMissing?(projectId: string, worktreePath: string): Promise<void>;
  /** Record a verified in-place branch rename without resetting the runtime:
   * the checkout path and execution authority are unchanged. */
  renameWorktreeBranch?(sessionId: string, input: {
    /** The linked checkout; absent for a chat on the project's own checkout. */
    worktreePath?: string;
    from: string;
    to: string;
  }): Promise<SessionProjection>;
  /** Remove every isolated checkout of an archived session tree, with its branch
   *  and everything else Polyth made for it; the sessions stay archived on the
   *  checkouts their work targeted. Host-only cleanup: no Space or package facade
   *  exposes it, and a caller checks access by archiving the tree first. */
  releaseArchivedCheckouts?(sessionId: string, options?: {
    /** Release only the archived members whose checkouts hold no work (nothing
     *  beyond the target branch, a clean tree) and keep every other one; a
     *  member that cannot be released is skipped instead of failing the call. */
    onlyEmpty?: boolean;
  }): Promise<void>;
  /** What moving this chat to another project of its Space would do. Reads
   *  only: a blocked move is reported, not thrown. */
  previewMoveToProject?(sessionId: string, input: SessionMoveInput): Promise<SessionMovePreview>;
  /**
   * Move this chat and its delegated subagents to another project of the same
   * Space, atomically: the history and id stay, the event log gains a marker
   * and the next execution starts a fresh native leg in the target's folder.
   * Files stay where they are. Moving to the current project is a no-op.
   */
  moveToProject?(sessionId: string, input: SessionMoveInput, hooks?: SessionMoveHooks): Promise<SessionMoveResult>;
  /** Persist isolation metadata without changing runtime cwd. */
  patchIsolation?(sessionId: string, isolation: SessionIsolation | null): Promise<SessionProjection>;
  /**
   * Move the same session onto a different workspace (after merge/discard).
   * Stops session-local processes tied to the previous cwd and starts a fresh
   * backend epoch in the new cwd so history survives the transition.
   */
  rebindWorkspace?(sessionId: string, input: {
    /** Trusted, registered destination; surface selections never set this directly. */
    executionRepositoryId?: string;
    /** Internal validated membership committed with the new runtime binding. */
    workspace?: SessionWorkspace;
    expectedWorkspaceRevision?: number;
    worktreePath?: string | null;
    branch?: string | null;
    isolation?: SessionIsolation | null;
    /** Trusted isolation cleanup relocating a descendant out of the checkout
     *  its owner is releasing. Lets an archived or unknown descendant that never
     *  reached a native session (no runtime binding) move as metadata only; a
     *  session with an execution still needs the ordinary release path.
     *  Surface callers never set this. */
    relocateManagedCheckout?: boolean;
  }): Promise<SessionProjection>;
  queueList?(sessionId: string): Promise<QueueItemDto[]>;
  /** Keep this session's native runtime (and with it every process the
   *  agent started inside it) from being released as idle until `untilMs`,
   *  or until the hold is released. For server-owned waits on work that runs
   *  in the agent's process tree. Bounded by the idle policy's background
   *  hold; in memory only, so the owner re-applies it after a restart. */
  holdRuntime?(sessionId: string, holdId: string, untilMs: number): void;
  releaseRuntimeHold?(sessionId: string, holdId: string): void;
  /** Server-owned: records that something was armed to wake this chat, or
   *  that it ended — a durable `session/wait-armed` / `session/wait-ended`
   *  event, then `waits` on the projection (navigator and chat show it).
   *  A no-op for an unknown chat or an end that changes nothing. */
  recordWait?(sessionId: string, change: SessionWaitChange): Promise<void>;
  /** A person cancels one of the chat's `waits`: whoever armed it lets go of
   *  it, so it never wakes the chat, and the chat's next turn is told. What it
   *  waited on is not stopped. A no-op once that wait has ended. */
  cancelWait?(sessionId: string, waitId: string, options?: { userId?: string }): Promise<void>;
  /** Temporarily holds the queue head while it is edited in the composer. */
  queueEditStart?(sessionId: string, queueId: string): Promise<QueueItemDto>;
  queueEdit?(sessionId: string, queueId: string, text: string): Promise<QueueItemDto>;
  queueSendNow?(sessionId: string, queueId: string, text: string): Promise<SendResult>;
  queueEditCancel?(sessionId: string, queueId: string): Promise<void>;
  queueReorder?(sessionId: string, ids: string[]): Promise<QueueItemDto[]>;
  queueRemove?(sessionId: string, queueId: string): Promise<void>;
  /** Hands the automatic notices waiting in this chat's queue
   *  (`DeliveryMode` "notice") to its running turn: they leave the queue and
   *  come back as one text for the caller to show the model at this step.
   *  `undefined` when none waits or no turn runs. `via` says who asks: the
   *  harness itself, or a Polyth tool result, which leaves them to a harness
   *  that takes them at every step (`RuntimeCapabilities.turnNotices`). */
  takeNotices?(sessionId: string, via: "harness" | "tool"): Promise<string | undefined>;
  /** Pin/unpin a model-visible message by its canonical source-event sequence. */
  pinContext?(sessionId: string, sourceEventSeq: number): Promise<SessionEvent>;
  unpinContext?(sessionId: string, sourceEventSeq: number): Promise<SessionEvent>;
  /** Import half: backend sessions not yet adopted (items) + how many the
   *  backend has in total, so the UI can tell "none exist" from "all imported". */
  backendSessions?(projectId: string): Promise<{ items: RuntimeSession[]; total: number }>;
  /** Adopt the selected backend sessions; returns the new projections. */
  importBackendSessions?(projectId: string, backendIds: string[]): Promise<SessionProjection[]>;
  /** Read the session's auto-accept policy (own setting + effective). */
  autoAcceptGet?(sessionId: string): Promise<AutoAcceptDto>;
  /** Set the policy; enabling reconciles already-pending requests. */
  autoAcceptSet?(sessionId: string, setting: AutoAcceptSetting): Promise<AutoAcceptDto>;
  /** Read/set session-owned memory narrowing; empty means inherit project policy. */
  memoryPolicyGet?(sessionId: string): Promise<{ setting: MemoryNarrowing }>;
  memoryPolicySet?(sessionId: string, setting: MemoryNarrowing): Promise<{ setting: MemoryNarrowing }>;
  /** Set this chat's "Chat memory" choice; null returns it to the person's default. */
  setCompactionPreference?(sessionId: string, preference: CompactionPreference | null): Promise<{ preference: CompactionPreference | null }>;
  /** User-confirmed borrowed/external runtime replacement. Never auto-epochs. */
  confirmBorrowedRuntimeEpoch?(sessionId: string): Promise<SessionProjection>;
  /** Persist a per-session composer draft server-side (synced via projection).
   *  With `person` the draft is that person's own: other people reading the
   *  same session never see it. `attachments` is untrusted input the service
   *  sanitizes; it replaces the draft's pills, and omitted keeps them (a
   *  server-side text restore). An HTTP client always sends the whole draft. */
  saveDraft?(
    sessionId: string, text: string, expectedDraftUpdatedAt?: number | null, person?: SessionPersonScope,
    attachments?: readonly unknown[],
  ): Promise<DraftSaveResult>;
  /** Advance the user's read cursor (highest seen event seq) and broadcast the
   *  updated attention so navigator unread bold reflects what was viewed.
   *  With `person` the cursor is that person's own. */
  markRead?(sessionId: string, seq: number, person?: SessionPersonScope): Promise<void>;
  /** Trusted server seam: this chat's agent read someone's personal notes. */
  markPersonalContext?(sessionId: string): Promise<void>;
  /** Append a `person/message`. Never touches the runtime, queue or turn;
   *  allowed while a turn runs. Needs `view`; `carryToAgent` needs
   *  `collaborate`. Notifies mentioned people (kind `mention`) and, in a
   *  conversation, every unmuted participant (kind `message`). */
  postPersonMessage?(sessionId: string, input: PersonMessageInput, admission?: PersonMessageAdmission): Promise<PersonMessageResult>;
  /** Answers a message's `accessRequest`; a repeat returns the first answer. */
  decidePersonAccess?(sessionId: string, messageSeq: number, input: PersonAccessDecisionInput, admission?: PersonMessageAdmission): Promise<PersonAccessDecisionResult>;
  /** People the reader may mention here: those who can open the session. */
  mentionCandidates?(sessionId: string, person?: SessionPersonScope): Promise<SessionMentionCandidateDto[]>;
  /** Chats the reader may reference with `@` from this chat: same project,
   *  readable by the reader and by everyone who can open this chat. */
  chatMentionCandidates?(sessionId: string, person?: SessionPersonScope): Promise<ChatMentionCandidateDto[]>;
  /** Mute/unmute one chat for one person: only mentions, and requests that
   *  need them, notify. */
  setPersonMute?(sessionId: string, muted: boolean, person?: SessionPersonScope): Promise<void>;
  /** Archive or restore one top-level chat for one person (`view`): their
   *  views read it as archived (`archivedForMe`), nobody else's change. A
   *  mention, and in a conversation another person's message, restores it. */
  setPersonArchived?(sessionId: string, archived: boolean, person?: SessionPersonScope): Promise<void>;
  /** The acting person leaves a chat shared with them by name (`view`): their
   *  grant goes, everyone still inside reads `person/left`. Refused for the
   *  owner, a Space-wide chat, a delegated subagent and a direct chat. */
  leave?(sessionId: string, admission?: PersonMessageAdmission): Promise<void>;
  /** Answers a message's `chatRequest` (`manage`) by archiving or deleting the
   *  chat, or declining; a repeat returns the first answer. */
  decideChatRequest?(
    sessionId: string, messageSeq: number, input: PersonChatRequestDecisionInput, admission?: PersonMessageAdmission,
  ): Promise<PersonChatRequestDecisionResult>;
  /** Create a runtime-less `conversation` session shared with participants. */
  createConversation?(input: CreateConversationInput, admission?: TurnAdmission): Promise<SessionRef>;
  /** Start an ordinary agent session from conversation messages. Needs
   *  `collaborate` on the conversation; the caller owns the new session. */
  startSessionFromConversation?(conversationId: string, input: StartSessionFromConversationInput, admission?: TurnAdmission): Promise<StartSessionFromConversationResult>;
}

/** Optimistic concurrency guard for a destructive session delete. */
export interface SessionDeleteOptions {
  expectedLastEventSeq?: number;
  /** Projection concurrency witness for background cleanup. A mismatch means
   *  draft/status/workspace metadata changed after eligibility was checked. */
  expectedUpdatedAt?: number;
}

/** Authoritative draft-write receipt. A conflict means no projection mutation. */
export interface DraftSaveResult { draftUpdatedAt: number }

export interface ClientMutationStatusDto {
  state: DurableOperationState | "queued" | "absent";
  mutationKind?: RuntimeMutationKind | "queue-admission";
  updatedAt?: number;
  code?: string;
  message?: string;
}

export interface SessionOrganizePatch {
  /** null clears the folder assignment */
  folderId?: string | null;
  labelIds?: string[];
  /** null unpins; position controls ordering in the pinned sidebar section. */
  pinned?: { position: number } | null;
}

// ---------------------------------------------------------------- persistence

/** One copied event of an atomic child snapshot. Copied events keep their
 *  exact source times and payloads but receive fresh child ids; `sourceSeq`
 *  records lineage provenance instead of reusing one event id across sessions. */
export interface ChildSnapshotEvent {
  time: number;
  type: string;
  data: JsonObject;
  ignorable?: boolean;
  surfaceOp?: "append" | "replace";
  producerPlugin?: string;
  /** Source-session seq this copied event was derived from. */
  sourceSeq?: number;
}

/** Atomic child publication: prefix events + projection + one lineage marker
 *  commit in a single store transaction or not at all. */
export interface ChildSnapshotInput {
  childSessionId: string;
  events: ChildSnapshotEvent[];
  projection: SessionProjection;
  marker: { type: string; data: JsonObject; ignorable?: boolean };
}

export interface ChildSnapshotResult {
  events: SessionEvent[];
  marker: SessionEvent;
}

/** Why a client activates a session. `warm` (the default, and what older
 *  clients send) starts the native runtime for an imminent turn. `open` means
 *  a person opened the chat to read it: the runtime starts only when the
 *  session has work that needs one (queued prompt, open request, import,
 *  unsettled status); a quiet idle chat stays without a process until the
 *  client asks to warm it or a prompt is sent. */
export interface SessionActivateOptions {
  intent?: "open" | "warm";
}

/** Keyset pagination for event reads. `limit` returns the NEWEST matching
 *  events (still in ascending seq order); `beforeSeq` bounds the window from
 *  above so older history pages backward without offset scans. */
export interface EventPage {
  /** Explicit forward contract. Absent keeps the legacy newest-window meaning. */
  direction?: "forward";
  /** Inclusive fixed replay high-water mark. */
  throughSeq?: number;
  maxBytes?: number;
  /** Exclusive upper bound: only events with seq < beforeSeq. */
  beforeSeq?: number;
  /** Maximum number of events; the newest ones in the window are returned. */
  limit?: number;
  /** Legacy browser hint. All history reads are persistence-only; runtime
   * activation is an explicit lifecycle operation regardless of this value. */
  prefetch?: boolean;
}

export interface SessionReplayPage {
  events: SessionEvent[];
  cursor: number;
  highWater: number;
  complete: boolean;
}

/** Complete navigator fields. Absence clears the old value; omitted detail
 * fields are merely uncached and must be fetched by id before execution use.
 * Every input of the web session-status resolver is included, so a row keeps
 * the correct icon before it is opened: without `resume`, `runtimeControl`
 * and `harnessTransition` a summary row misreads a provider-limit pause as a
 * failure and a dormant owned epoch as an unexpected runtime change. */
export const SESSION_SUMMARY_FIELDS = ["id", "spaceId", "projectId", "parentId", "forkOf", "purpose", "directPeople", "origin", "openedBy", "title", "titleSource", "status", "createdAt", "updatedAt", "lastTurnAt", "model", "agent", "resolvedHarnessId", "folderId", "labelIds", "pinned", "branch", "worktreeId", "worktreePath", "autoAcceptSetting", "autoAccept", "autoAcceptAll", "attention", "resume", "paused", "waits", "runtimeControl", "harnessTransition", "historyImport", "backgroundWork", "goal", "isolationSummary", "isolationMerge", "sharing", "draftPreview", "repositoryScope"] as const satisfies readonly (keyof SessionProjection)[];

/** Unread top-level chats per project the rail query returns; enough to show "9+". */
export const RAIL_STATUS_UNREAD_PER_PROJECT = 10;
/** Page cap of a `railStatus` summaries read. */
export const RAIL_STATUS_LIMIT_MAX = 1000;

export interface SessionSummaryQuery {
  projectId?: string;
  worktreePath?: string;
  /** Reject a continuation if membership/order changed since its first page. */
  revision?: number;
  /** Internal scope, overridden by SpaceServices; never trusted from HTTP input. */
  spaceId?: string;
  /** Internal: whose read cursor `attentionOnly` uses. Overridden by
   *  SpaceServices; never trusted from HTTP input. */
  personId?: string;
  cursor?: { updatedAt: number; id: string };
  limit?: number;
  query?: string;
  archived?: boolean;
  attentionOnly?: boolean;
  /** Internal, never read from HTTP: the rows the project rail needs to draw
   *  its status marks for every project — each chat that is working, waiting,
   *  or has an open question/permission, plus each project's
   *  `RAIL_STATUS_UNREAD_PER_PROJECT` newest top-level chats with a reply past
   *  the reader's own read cursor. A chat with no cursor is read, matching
   *  `attention.unread`. Raises the page cap to `RAIL_STATUS_LIMIT_MAX`. */
  railStatus?: boolean;
  /** Only rows the reader pinned: their own pin (v21), else the shared
   *  pre-v21 one. Recency pages never guarantee an old pinned chat. */
  pinned?: boolean;
  /** Only these rows (at most 100). A reconnecting socket re-reads the rows its
   *  client still shows as active, whose end it may have missed. */
  ids?: readonly string[];
  fromTime?: number;
  toTime?: number;
  /** Only sessions whose explicit repository subset includes this Project
   *  repository id (`sessionInRepositoryScope`); whole-project sessions never
   *  match. A delegated child follows its root parent. Requires `projectId`;
   *  at most `REPOSITORY_SCOPE_ID_MAX` characters. */
  repositoryId?: string;
  /** Only chats filed directly in this session folder (`SessionFolderDto.id`),
   *  not in its subfolders. At most `SESSION_FOLDER_ID_MAX` characters. */
  folderId?: string;
  /** Only chats opened by this automation's sessions (`SessionProjection.openedBy`),
   *  in any project of the Space. */
  openedBy?: { source: string; id: string };
  /** Internal, never read from HTTP: only the chats delegated from one of these
   *  (at most 100), archived ones too unless `archived` says otherwise. A fork
   *  is a chat of its own and never one of them. */
  parentIds?: readonly string[];
  /** Internal, never read from HTTP: the Project's current repository ids,
   *  which the route reads from the gateway-scoped project. A subset listing
   *  every one of them is the whole Project and does not match. */
  projectRepositoryIds?: readonly string[];
  /** Finder narrowing (`parseSessionFind`). A read with it also answers
   *  `SessionSummaryPage.found`. */
  find?: SessionFindFilter;
}

export interface SessionSummaryPage {
  sessions: SessionProjection[];
  /** Finder reads only: isolation state, label names and last error by id. */
  found?: Record<string, SessionFoundFacts>;
  next?: { updatedAt: number; id: string };
  complete: boolean;
  /** Space-scoped catalog revision at this page read. Pages are not a deletion snapshot. */
  revision: number;
}

export interface SessionPersistence {
  /** Host-internal checkout safety. Spans Spaces; never return foreign ids to a caller. */
  workspaceReference?(path: string, kind: "isolation" | "usage", exceptSessionId?: string): Promise<SessionProjection | undefined>;
  /** Compatibility for old projections without a durable workspace manifest. */
  legacyWorkspaceReference?(projectId: string, exceptSessionId: string): Promise<SessionProjection | undefined>;
  /** Indexed control facts; independent of token/chunk volume. Never a replay cursor. */
  eventsOfTypes?(sessionId: string, types: readonly string[], afterSeq: number, throughSeq: number, limit?: number): Promise<SessionEvent[]>;
  eventAt?(sessionId: string, seq: number): Promise<SessionEvent | undefined>;
  hasRequest?(sessionId: string, type: string, requestId: string): Promise<boolean>;
  summaries?(input: SessionSummaryQuery): Promise<SessionSummaryPage>;
  /** Bounded atomic append and optional publication. expectedSeq is a CAS guard. */
  appendBatch?(sessionId: string, events: Array<CanonicalEventInput & { time?: number }>, opts?: { projection?: SessionProjection; expectedSeq?: number; markRead?: boolean }): Promise<SessionEvent[]>;
  /** All-or-nothing `appendBatch` across several sessions. `patch` runs inside
   *  the transaction against the latest row, so a projection-only write between
   *  the caller's read and this commit (a draft, a read cursor) is never lost. */
  appendBatches?(entries: ReadonlyArray<{
    sessionId: string;
    events: Array<CanonicalEventInput & { time?: number }>;
    expectedSeq: number;
    patch(current: SessionProjection): SessionProjection;
  }>): Promise<Array<{ events: SessionEvent[]; projection: SessionProjection }>>;
  append(sessionId: string, type: string, data: JsonObject, opts?: Partial<Pick<SessionEvent, "ignorable" | "surfaceOp" | "sourceEventSeqs" | "producerPlugin">>): Promise<SessionEvent>;
  events(sessionId: string, afterSeq?: number, page?: EventPage): Promise<SessionEvent[]>;
  /** Indexed existence check (no full-log scan). Optional so fakes stay valid. */
  hasEventOfType?(sessionId: string, type: string): Promise<boolean>;
  /** Newest durable turn boundary, answered by an indexed lookup rather than
   *  a full-log replay. Optional so fakes stay valid; absence means the caller
   *  must treat turn closure as unproven. */
  lastTurnEventType?(sessionId: string): Promise<"started" | "stopped" | undefined>;
  latestSeq(sessionId: string): Promise<number>;
  /**
   * Newest event seq of every session in one Space (optionally one project),
   * in a single indexed read; 0 for a session without events. The Space fence
   * is part of the query: a session of another Space is never in the result.
   * Optional so fakes stay valid.
   */
  latestSeqs?(scope: { spaceId: string; projectId?: string }): Promise<Map<string, number>>;
  /**
   * The sessions of one Space (optionally one project) whose log has an event
   * of this type, in a single indexed read. For a rare type: it reads every
   * such event. The Space fence is part of the query, as in `latestSeqs`.
   * Optional so fakes stay valid.
   */
  sessionsWithEventOfType?(type: string, scope: { spaceId: string; projectId?: string }): Promise<ReadonlySet<string>>;
  /** The sessions, of every Space, that have a request of this kind open: one
   *  small table instead of each session's log. Packages do not get it.
   *  Optional so fakes stay valid. */
  sessionsWithOpenRequest?(kind: "permission" | "question"): Promise<ReadonlySet<string>>;
  /** Bytes of this chat's stored history. Optional so fakes stay valid. */
  eventBytes?(sessionId: string): Promise<number>;
  copyTo(srcSessionId: string, dstSessionId: string, upToSeq?: number): Promise<void>;
  upsertProjection(p: SessionProjection): Promise<void>;
  projection(sessionId: string): Promise<SessionProjection | undefined>;
  /** Whether this session was deleted for good (its deletion tombstone), as
   *  opposed to a row that is only missing. */
  sessionDeleted?(sessionId: string): Promise<boolean>;
  /** `opts.spaceId` restricts the listing to one tenant. Callers that hold a
   *  SpaceContext must always pass it — it is the authoritative filter, not a
   *  convenience. The rows are the caller's own copies, but their nested values
   *  are shared and frozen: copy one before changing it. */
  projections(projectId?: string, opts?: { spaceId?: string }): Promise<SessionProjection[]>;
  /** All-or-nothing child snapshot (per-message fork publication). Optional so
   *  existing fakes remain valid; callers must treat absence as unsupported. */
  publishChildSession?(input: ChildSnapshotInput): Promise<ChildSnapshotResult>;
  /** Atomic read-modify-write on the latest projection row. Returns the exact
   *  committed projection (broadcast that, never a stale in-memory copy). */
  patchProjection?(sessionId: string, patch: (current: SessionProjection) => SessionProjection): Promise<SessionProjection | undefined>;
  /** Hard-delete one session's events, projection, and queued messages in a
   *  single transaction. Optional so existing fakes remain valid. */
  deleteSession?(sessionId: string): Promise<void>;
  /** Advance the user's read cursor (highest seen event seq); returns whether
   *  it moved. Optional so existing fakes remain valid. */
  setReadCursor?(sessionId: string, seq: number): Promise<boolean>;
  // -- each person's own view of a shared session (optional for fakes) --
  /** Synchronous: one person's draft, read cursor and pin per session. */
  personStates?(sessionIds: readonly string[], personId: string): Record<string, SessionPersonState>;
  /** Synchronous: the ids among these that any person pinned (v21). A pin is a
   *  promise to come back, so no automatic cleanup may take such a session;
   *  readers that decide for the whole Space rather than for one person use
   *  this instead of scanning `personStates` per member. Optional so fakes
   *  remain valid. */
  pinnedSessionIds?(sessionIds: readonly string[]): ReadonlySet<string>;
  /** Synchronous: one person's unread assistant messages per session. */
  unreadFor?(sessionIds: readonly string[], personId: string): Record<string, number>;
  setPersonReadCursor?(sessionId: string, personId: string, seq: number): Promise<boolean>;
  savePersonDraft?(sessionId: string, personId: string, text: string, draftUpdatedAt: number, attachments?: readonly AttachmentRef[]): Promise<void>;
  setPersonPin?(sessionId: string, personId: string, pinned: { position: number } | null): Promise<void>;
  /** Shown-text pages/search/days fenced to one Space; internal persistence seams. */
  said?(query: SaidQuery & { spaceId: string }): Promise<SaidPage>;
  searchSaid?(query: SaidSearchQuery & { spaceId: string }): Promise<SaidSearchPage>;
  saidDays?(query: SaidDaysQuery & { spaceId: string }): Promise<SaidDay[]>;
  close(): Promise<void>;
}

/** One person's own view of a shared session. Each field is present only
 *  once that person chose it; `pinned: null` is an explicit unpin. */
export interface SessionPersonState {
  readSeq?: number;
  draft?: string;
  draftUpdatedAt?: number;
  /** The draft's pills, present only when it holds any. */
  draftAttachments?: AttachmentRef[];
  pinned?: { position: number } | null;
  /** Seq of the newest `person/message` that mentions this person. */
  lastMentionSeq?: number;
  /** A muted chat notifies this person only of mentions and of what needs them. */
  muted?: boolean;
  /** When this person archived the chat for themselves; absent when they did not. */
  archivedAt?: number;
}

// ---------------------------------------------------------------- agent runtime (backend seam)

/** Runtime location is explicit in every binding; callers normalize directory
 * before constructing it. */
export interface RuntimeLocation {
  directory: string;
  workspace?: string;
}

export type RuntimeControl =
  | { kind: "owned"; instanceToken: string }
  | { kind: "borrowed"; source: "shared" | "external" };

export type RuntimeConfigAuthority =
  | { kind: "read-only" }
  | { kind: "writable"; targetId: string };

/** Environment variable names and resolvers are capabilities, not persisted
 * credential values. */
export type RuntimeAuthentication =
  | { kind: "none" }
  | { kind: "basic-env"; usernameEnv: string; passwordEnv: string }
  | { kind: "endpoint-headers"; resolve: () => Promise<Record<string, string>> };

export interface RuntimeEndpoint {
  authorityId: string;
  continuity: "verified" | "generation-only";
  generation: number;
  url: string;
  location: RuntimeLocation;
  control: RuntimeControl;
  config: RuntimeConfigAuthority;
  authentication: RuntimeAuthentication;
}

export interface BaseRuntimeEndpointLease {
  endpoint(): Promise<RuntimeEndpoint>;
  refresh(reason: "connect" | "disconnect" | "unauthorized"): Promise<RuntimeEndpoint>;
  dispose(): Promise<void>;
}

export interface OwnedRuntimeEndpointLease extends BaseRuntimeEndpointLease {
  readonly control: { kind: "owned"; instanceToken: string };
  restart(reason: "crash" | "config" | "manual"): Promise<RuntimeEndpoint>;
}

export interface BorrowedRuntimeEndpointLease extends BaseRuntimeEndpointLease {
  readonly control: { kind: "borrowed"; source: "shared" | "external" };
}

export type RuntimeEndpointLease = OwnedRuntimeEndpointLease | BorrowedRuntimeEndpointLease;

export type ReplayPolicy =
  | { kind: "never" }
  | { kind: "same-operation-id"; contract: string };

export type MutationOutcome<T> =
  | { kind: "confirmed"; value: T; receipt?: string }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "unknown"; operationId: string; message: string };

export type MutationTransportResult<T> =
  | {
      kind: "response";
      status: number;
      headers: Readonly<Record<string, string>>;
      body: T;
    }
  | { kind: "unknown"; operationId: string; message: string };

/** Wire paths remain adapter-private values. No provider DTO crosses this
 * query/mutation/stream safety boundary. */
export interface OpenCodeTransport {
  query<T>(request: {
    method: "GET" | "HEAD";
    path: string;
    deadlineMs: number;
  }): Promise<T>;
  mutate<T>(request: {
    method: "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    body?: unknown;
    operationId: string;
    deadlineMs: number;
    replay: ReplayPolicy;
  }): Promise<MutationTransportResult<T>>;
  stream(request: {
    path: string;
    after?: string;
    signal: AbortSignal;
    /** Confirmed HTTP SSE handshake, not merely an attempted connection. */
    onOpen?(): void;
    /** Any received bytes, including SSE comments/heartbeats. */
    onActivity?(): void;
    onEvent(value: unknown): void;
  }): Promise<void>;
}

/** Normalized mutation names used in durable rows and canonical events. */
export type RuntimeMutationKind =
  | "session-create"
  | "session-reset"
  | "session-fork"
  | "session-revert"
  | "turn-submit"
  | "turn-steer"
  | "turn-abort"
  | "session-compact"
  | "session-delete"
  | "permission-reply"
  | "question-reply"
  | "question-reject"
  | "secret-reply";

export interface RuntimeSessionBinding {
  canonicalSessionId: string;
  backendSessionId?: string;
  authorityId: string;
  generation: number;
  continuity: "verified" | "generation-only";
  location: RuntimeLocation;
}

export type RuntimeReconciliationBinding = RuntimeSessionBinding & {
  reconciliationOrdinal?: number;
  /** Durable per-entity checkpoints already canonicalized for this backend
   * session. Pull reconstruction derives canonical facts from final upstream
   * state, so without them it cannot know which facts Polyth already holds. */
  checkpoints?: readonly ObservationCheckpoint[];
};

export interface PersistedRuntimeBinding {
  backendSessionId: string;
  authorityId: string;
  generation: number;
  /** Deliberate backend-identity break counter. Missing on legacy rows means epoch 0. */
  epoch?: number;
  continuity: "verified" | "generation-only";
  protocol: "legacy" | "v2";
  location: RuntimeLocation;
  /** First-reconciliation handling for backend history already represented by
   * canonical copied events, or intentionally imported from the backend. */
  historyBaseline?: "empty" | "copied" | "import";
}

export interface RuntimeTurnBinding {
  session: RuntimeSessionBinding;
  text: string;
  command?: { id: string; owner: "native"; name: string; args?: string };
  attachments?: AttachmentRef[];
  model?: ModelRef;
  agent?: string;
}

export interface RuntimeSnapshot {
  authorityId: string;
  generation: number;
  location: RuntimeLocation;
  backendSessionId: string;
  reconciliationOrdinal: number;
  state: {
    value: "running" | "idle" | "failed" | "interrupted" | "unknown";
    watermark?: string;
    /** Provider-normalized monotonic evidence. A terminal state is destructive
     * only when this order is comparable with the stored order for `domain`. */
    comparison?: {
      domain: string;
      order: number;
    };
    /** Exact confirmed operation that makes a fresh-session idle state causal
     * without pretending its unversioned status text is monotonic evidence. */
    causalOperationId?: string;
  };
  completeness: {
    events: "complete" | "partial" | "unverifiable";
    permissions: "complete" | "partial" | "unverifiable";
    questions: "complete" | "partial" | "unverifiable";
  };
  cursorAfter?: string;
  permissions: Array<{
    requestId: string;
    permission: string;
    patterns: string[];
    /** Stable upstream entity revision when the protocol exposes one. */
    revision?: string;
  }>;
  questions: Array<{
    requestId: string;
    questions: JsonObject[];
    /** Stable upstream entity revision when the protocol exposes one. */
    revision?: string;
  }>;
  /** One native observation with every canonical event normalization derived
   * from it. The members are one admission unit: identity, state rank and
   * checkpoint decide once for the whole entry, so a split member can never
   * suppress its siblings and a re-observed source can never re-append them. */
  events: Array<{
    entityKey: string;
    revision: string;
    artifactKind?: ObservationArtifactKind;
    events: RuntimeEvent[];
    stateRank?: number;
    checkpoint?: JsonObject;
  }>;
  /** Protocol-proven links between durable Polyth operations and accepted
   * upstream entities. Adapters omit this when the backend exposes no stable
   * operation receipt; equal content is never evidence. */
  acceptedOperations?: Array<{
    operationId: string;
    mutationKind: RuntimeMutationKind;
    receipt?: string;
    entityId?: string;
    backendSessionId?: string;
  }>;
  /** Protocol-proven evidence that a specific durable operation had no
   * upstream effect. Completeness alone is not causal proof; adapters omit
   * this unless an operation lookup or pinned causally-newer snapshot contract
   * proves non-application. */
  nonAppliedOperations?: Array<{
    operationId: string;
    mutationKind: RuntimeMutationKind;
    requestId?: string;
    backendSessionId?: string;
  }>;
}

/** A protocol-neutral, semantically identified runtime observation. SSE and
 * pull/history producers use the same identity so the session store can claim
 * the canonical event batch exactly once. */
export interface RuntimeObservation {
  channel: "sse" | "pull";
  entityKey: string;
  identity: ObservationIdentity;
  reconciliationOrdinal: number;
  events: RuntimeEvent[];
  /** Explicit non-model-visible evidence that an identified upstream artifact
   * cannot be merged with the durable checkpoint without guessing. */
  uncertainty?: {
    code: "divergent-content" | "terminal-payload-changed";
    message: string;
  };
  checkpoint?: {
    stateRank?: number;
    value: JsonObject;
  };
  cursorAfter?: string;
}

/** Runtime connectivity notifications are evidence triggers, not mutation
 * outcomes. Consumers reconcile durable sessions before reopening admission. */
export type RuntimeLifecycleNotification =
  | {
      type: "stream-connected" | "stream-disconnected";
      authorityId?: string;
      generation?: number;
      reason?: string;
    }
  | {
      type: "endpoint-replaced";
      authorityId: string;
      generation: number;
      reason: "connect" | "disconnect" | "unauthorized" | "crash" | "config" | "manual";
    };

export interface ProtocolCapabilities {
  eventReplay: "none" | "contract-tested";
  pendingSnapshot: "none" | "partial" | "complete-causal";
  idempotentMutations: ReadonlySet<RuntimeMutationKind>;
  /** Read-only negotiated native surfaces for this protocol generation. */
  commands?: boolean;
  compaction?: boolean;
}

/** One provider the backend can list — id + display name only. Used for the
 *  "add a provider" picker, never the (potentially huge) per-model payload. */
export interface AvailableProviderDescriptor {
  id: string;
  name: string;
  /** Declared environment variable *names* (never values) the provider reads. */
  env?: string[];
  /** Documentation / "get a key" URL when the catalog supplies one. */
  docs?: string;
}

/** How a provider instance entered the managed set. */
export type ProviderOrigin = "builtin" | "custom" | "externally-configured";

/** Quiet user-facing readiness. Distinct from `enabled` (visibility toggle). */
export type ProviderStatus = "ready" | "needs-setup" | "disabled";

export interface ProviderStatusInput {
  enabled: boolean;
  /** Has a config stanza, explicit add, or live models. */
  configured: boolean;
  /** Polyth or OpenCode stored a credential. Never the secret itself. */
  hasCredential: boolean;
  /** OpenCode reported the provider as currently serving models. */
  connected: boolean;
  /** False when the provider is configured for no-auth. Undefined = assume auth may be required. */
  authRequired?: boolean;
}

/**
 * Derive the single user-facing status.
 *
 * !enabled → Disabled
 * runtime connected → Ready (includes environment auth)
 * known API-key provider without a credential → Needs setup
 * stored credential → Ready
 * configured no-auth provider → Ready
 * otherwise → Needs setup
 *
 * Disconnected catalogue models never imply readiness.
 */
export function deriveProviderStatus(input: ProviderStatusInput): ProviderStatus {
  if (!input.enabled) return "disabled";
  if (input.connected) return "ready";
  if (input.authRequired === true && !input.hasCredential) return "needs-setup";
  if (input.hasCredential) return "ready";
  if (input.configured && input.authRequired === false) return "ready";
  return "needs-setup";
}

/** Controlled custom-provider adapters. Never accept an arbitrary npm spec. */
export type CustomProviderProtocol = "openai-compatible" | "openai-responses";

/** npm packages Polyth may write for custom providers. The UI never supplies these. */
export const CUSTOM_PROVIDER_ADAPTERS: Record<CustomProviderProtocol, string> = {
  "openai-compatible": "@ai-sdk/openai-compatible",
  "openai-responses": "@ai-sdk/openai",
};

export type CustomProviderAuthMode = "api-key" | "none";

/** Precise header mutation. Omit the whole patch to leave existing headers
 *  untouched. OpenCode stores these values in provider options — Polyth never
 *  returns the values on public DTOs. */
export interface CustomProviderHeaderPatch {
  /** Replace/add only these names. */
  set?: Record<string, string>;
  /** Delete only these names. */
  unset?: string[];
  /** Drop every header, then apply `set` if present. */
  clear?: boolean;
}

/** Polyth-owned slice written into `opencode.json` `provider.<id>`. Only
 *  OpenCode-understood fields are persisted there. Secrets go through
 *  OpenCode auth; Polyth ownership/authMode live in Polyth persistence. */
export interface CustomProviderApply {
  id: string;
  name: string;
  protocol: CustomProviderProtocol;
  baseURL: string;
  authMode?: CustomProviderAuthMode;
  headerPatch?: CustomProviderHeaderPatch;
  /** Merge by model id. Discovery is merge-only and never deletes models. */
  models?: Record<string, CustomProviderModelApply>;
}

export interface CustomProviderModelApply {
  name?: string;
  context?: number;
  output?: number;
}

export interface CustomProviderConfigDto {
  protocol: CustomProviderProtocol;
  baseURL: string;
  /** Absent when Polyth does not know the auth requirement. */
  authMode?: CustomProviderAuthMode;
  hasHeaders: boolean;
  /** Names only — never values. */
  headerNames: string[];
  /** Models declared in the Polyth-owned config stanza. */
  modelIDs?: string[];
}

/** Server-side view of one provider stanza. Header values stay here and must
 *  never be copied into a browser DTO. */
export interface ProviderInspect {
  id: string;
  name: string;
  owned: boolean;
  protocol?: CustomProviderProtocol;
  authMode?: CustomProviderAuthMode;
  baseURL?: string;
  /** Server-only. Never serialize this object to the browser. */
  headers?: Record<string, string>;
  headerNames: string[];
  modelIDs: string[];
}

/** Narrow config port so feature packages do not import OpenCode internals. */
export interface ProviderConfigPort {
  readConfig(): Promise<Record<string, unknown>>;
  applyCustomProvider(input: CustomProviderApply): Promise<void>;
  /** Remove a Polyth-owned custom provider stanza. Unknown sibling providers
   *  and unowned fields of other entries are preserved. */
  removeCustomProvider(id: string): Promise<void>;
  inspectProvider(id: string): Promise<ProviderInspect | undefined>;
  mergeDiscoveredModels(
    id: string,
    discovered: ReadonlyArray<{ id: string; name?: string }>,
  ): Promise<void>;
  addManualModel(id: string, model: CustomProviderModelApply & { id: string }): Promise<void>;
  /** Remove one Polyth-configured model id. Sibling models and unknown fields stay. */
  removeConfiguredModel(id: string, modelId: string): Promise<void>;
}

export interface ProviderAuthPromptOption {
  label: string;
  value: string;
  hint?: string;
}

/** One extra field a provider's login flow needs before it can start (e.g.
 *  GitLab's instance URL, GitHub Enterprise's deployment type). */
export interface ProviderAuthPrompt {
  type: "text" | "select";
  key: string;
  message: string;
  placeholder?: string;
  options?: ProviderAuthPromptOption[];
  when?: { key: string; op: "eq" | "neq"; value: string };
}

/** One way to authenticate a provider as reported by the OpenCode wire.
 *  Current upstream only emits `oauth` and `api`. `upstreamIndex` is the
 *  original array index on that provider's method list — it is not recomputed
 *  after skipping malformed entries. */
export interface ProviderAuthMethod {
  type: "oauth" | "api";
  label: string;
  prompts?: ProviderAuthPrompt[];
  upstreamIndex: number;
}

/** Current OpenCode authorize HTTP body: url, method, instructions only. */
export interface ProviderAuthorization {
  url: string;
  method: "auto" | "code";
  instructions: string;
}

/** Persist a credential through OpenCode PUT /auth/:id. Never sent to browsers. */
export type ProviderAuthWrite =
  | { type: "api"; key: string; metadata?: Record<string, string> }
  | { type: "wellknown"; key: string; token: string };

export type AuthMethodKind = "oauth" | "api";

export type AuthFieldKind = "text" | "secret" | "url" | "email" | "otp" | "select" | "boolean";

export type AuthProvenance =
  | "opencode-plugin"
  | "provider-metadata"
  | "environment"
  /** A method Polyth supplies itself, e.g. the first-party PKCE sign-in. */
  | "polyth";

export type AuthCapabilityStatus = "loaded" | "empty" | "unavailable" | "failed";

export type AuthPhase =
  | "starting"
  | "browser_action_required"
  | "device_action_required"
  | "awaiting_code"
  | "waiting"
  | "validating"
  | "connected"
  | "configured_unverified"
  | "failed"
  | "denied"
  | "expired"
  | "cancelled"
  | "stale";

export type AuthErrorCode =
  | "AUTH_CAPABILITY_UNAVAILABLE"
  | "AUTH_DISCOVERY_FAILED"
  | "AUTH_METHOD_UNAVAILABLE"
  | "AUTH_INPUT_INVALID"
  | "AUTH_CREDENTIAL_INVALID"
  | "AUTH_DENIED"
  | "AUTH_EXPIRED"
  | "AUTH_CALLBACK_FAILED"
  | "AUTH_SAVE_FAILED"
  | "AUTH_SESSION_STALE"
  | "AUTH_RUNTIME_RESTARTED"
  | "AUTH_REMOTE_LOOPBACK_UNREACHABLE"
  | "AUTH_PROVIDER_UNREACHABLE"
  | "AUTH_RATE_LIMITED"
  | "AUTH_NETWORK_ERROR"
  | "AUTH_PROVIDER_PROTOCOL_CHANGED"
  | "AUTH_WELLKNOWN_UNSAFE"
  | "AUTH_CANCELLED";

export type CredentialSourceKind =
  | "none"
  | "environment"
  | "unknown";

export type CredentialVerification = "verified" | "saved" | "unverified" | "invalid" | "needs_reauth";

export type AuthUrlKind = "authorization" | "device_verification" | "informational" | "unknown";

export interface AuthErrorDto {
  code: AuthErrorCode;
  message: string;
  details?: string;
  field?: string;
}

export interface NormalizedAuthField {
  key: string;
  kind: AuthFieldKind;
  label: string;
  placeholder?: string;
  options?: ProviderAuthPromptOption[];
  when?: { key: string; op: "eq" | "neq"; value: string };
  secret: boolean;
  autocomplete?: string;
}

export interface NormalizedAuthMethod {
  id: string;
  upstreamIndex: number;
  fingerprint: string;
  provenance: AuthProvenance;
  kind: AuthMethodKind;
  label: string;
  fields: NormalizedAuthField[];
  usable: boolean;
  unavailability?: AuthErrorDto;
  docsUrl?: string;
}

export interface ProviderCredentialStatus {
  source: CredentialSourceKind;
  verification: CredentialVerification;
  accountHint?: string;
  expiresAt?: number;
  /** Environment variable *names* still supplying credentials after a disconnect. */
  envVarNames?: string[];
}

export interface AuthAttemptDto {
  id: string;
  providerId: string;
  methodId: string;
  upstreamIndex: number;
  fingerprint: string;
  revision: string;
  authorityId: string;
  generation: number;
  phase: AuthPhase;
  createdAt: number;
  expiresAt?: number;
  instructions?: string;
  url?: string;
  urlKind?: AuthUrlKind;
  userCode?: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  loopbackWarning?: boolean;
  error?: AuthErrorDto;
}

export interface WellKnownPreviewDto {
  origin: string;
  hash: string;
  command: string[];
  env: string;
}

export interface ProviderAuthView {
  providerId: string;
  discovery: {
    status: AuthCapabilityStatus;
    provenance: AuthProvenance[];
    revision: string;
    authorityId: string;
    generation: number;
    error?: AuthErrorDto;
  };
  methods: NormalizedAuthMethod[];
  credential?: ProviderCredentialStatus;
  activeAttempt?: AuthAttemptDto;
}

export interface ProviderAuthCapabilitiesDto {
  revision: string;
  authorityId: string;
  generation: number;
  discoveredAt: number;
  providers: Record<string, ProviderAuthView>;
  discovery: {
    status: AuthCapabilityStatus;
    provenance: AuthProvenance[];
    error?: AuthErrorDto;
  };
}

export interface ProtocolAdapter {
  readonly protocol: "legacy" | "v2";
  capabilities(): Promise<ProtocolCapabilities>;
  models(): Promise<ModelDescriptor[]>;
  agents(): Promise<AgentDescriptor[]>;
  /** Every provider the backend currently exposes (id + name only) — for the
   *  "add a provider" picker. Optional: legacy backends may not support it. */
  listAllProviders?(): Promise<AvailableProviderDescriptor[]>;
  /** Special login flows registered per provider id. Absence means discovery
   *  could not list methods — it is not an invitation to invent an API key. */
  providerAuthMethods?(): Promise<Record<string, ProviderAuthMethod[]>>;
  /** Start a provider's OAuth flow; `inputs` answers that method's prompts. */
  providerAuthorize?(
    providerID: string,
    method: number,
    inputs?: Record<string, string>,
  ): Promise<ProviderAuthorization>;
  /** Complete OAuth. `code` is omitted for auto/device flows whose callback
   * blocks while the user finishes browser authentication. */
  providerAuthCallback?(providerID: string, method: number, code?: string): Promise<boolean>;
  /** Store a plain API key (plus any extra prompt answers) for a provider. */
  setProviderApiKey?(providerID: string, key: string, metadata?: Record<string, string>): Promise<boolean>;
  /** Persist OpenCode Auth.Info (api or wellknown). Secret values never return. */
  setProviderAuth?(providerID: string, info: ProviderAuthWrite): Promise<boolean>;
  /** Revoke stored credentials for a provider. */
  removeProviderAuth?(providerID: string): Promise<boolean>;
  sessions(): Promise<RuntimeSession[]>;
  history(input: RuntimeSessionBinding): Promise<RuntimeSessionMessage[]>;
  eventStreamPath(): string | undefined;
  ensureSession(
    input: RuntimeSessionBinding,
    operationId: string,
    title?: string,
  ): Promise<MutationOutcome<{ backendSessionId: string }>>;
  resetSession(
    input: RuntimeSessionBinding,
    title: string | undefined,
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string }>>;
  branchSession(
    input: {
      source: RuntimeSessionBinding;
      target: RuntimeSessionBinding;
      title?: string;
      history: ModelMessage[];
    },
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string }>>;
  submit(
    input: RuntimeTurnBinding,
    operationId: string,
  ): Promise<MutationOutcome<{ admissionId?: string }>>;
  steer(
    input: RuntimeTurnBinding,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  abort(
    input: RuntimeSessionBinding,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  deleteSession(
    input: RuntimeSessionBinding,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  replyPermission(
    input: RuntimeSessionBinding,
    requestId: string,
    reply: "once" | "always" | "reject",
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  replyQuestion(
    input: RuntimeSessionBinding,
    requestId: string,
    answers: JsonObject,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  commands?(): Promise<RuntimeCommandDescriptor[]>;
  compact?(
    input: RuntimeSessionBinding,
    operationId: string,
    model?: ModelRef,
  ): Promise<MutationOutcome<Record<string, never>>>;
  reconcile(input: RuntimeReconciliationBinding, after?: string): Promise<RuntimeSnapshot>;
}

// ------------------------------------------------ durable mutation/reconciliation vocabulary

export type DurableOperationState =
  | "prepared"
  | "executing"
  | "confirmed"
  | "rejected"
  | "unknown"
  | "not-applied"
  | "fenced";
export type OperationState = DurableOperationState;
export type RuntimeOperationState = DurableOperationState;

export interface DurableOperation {
  operationId: string;
  sessionId: string;
  ordinal: number;
  mutationKind: RuntimeMutationKind;
  state: DurableOperationState;
  replay: ReplayPolicy;
  createdAt: number;
  updatedAt: number;
  code?: string;
  message?: string;
  receipt?: string;
  ownerEventSeq?: number;
}

export interface CanonicalEventInput {
  type: string;
  data: JsonObject;
  ignorable?: boolean;
  surfaceOp?: "append" | "replace";
  sourceEventSeqs?: number[];
  producerPlugin?: string;
}

export interface PrepareOperationInput {
  sessionId: string;
  mutationKind: RuntimeMutationKind;
  /** Optional client-provided UUID. Reuse is accepted only for the exact
   * durable session/kind/intent already recorded in this store. */
  clientOperationId?: string;
  /** Hash of the exact client request bound to a client operation id. It is
   * persisted in the existing mutation/prepared event, not a second ledger. */
  clientRequestFingerprint?: string;
  /** Every generic preparation has one owning intent event in the same
   * transaction. Queue, create, response, and deletion use specialized APIs. */
  intentEvent: CanonicalEventInput;
  replay?: ReplayPolicy;
}

export interface PreparedOperationResult {
  operation: DurableOperation;
  intentEvent: SessionEvent;
  stateEvent: SessionEvent;
}

export interface PrepareSessionCreateInput {
  projection: SessionProjection;
  createdEvent: CanonicalEventInput;
  replay?: ReplayPolicy;
}

export interface PreparedSessionCreateResult {
  operation: DurableOperation;
  createdEvent: SessionEvent;
  stateEvent: SessionEvent;
  projection: SessionProjection;
}

/** Atomic durable half of an epoch replacement. The reset operation must
 * already be protocol-confirmed with the replacement backend session receipt.
 * Pre-reset prepared operations are rejected and executing operations become
 * unknown. Only an owned fence may then move those unknowns to fenced. */
export interface RuntimeEpochTransitionInput {
  sessionId: string;
  expectedBinding: PersistedRuntimeBinding;
  replacementBinding: PersistedRuntimeBinding;
  resetOperationId: string;
  reason: string;
  /** Atomically publish routing with the fresh runtime binding. `launch` is
   *  what the fresh native leg was actually created with; it replaces the
   *  previous harness's model/agent rather than carrying them across. */
  harness?: { transitionId: string; selection: HarnessSelection; leg: RuntimeLeg; launch?: RuntimeLaunchSelection };
  fence?: RuntimeEpochFence;
}

export interface RuntimeEpochTransitionResult {
  marker: SessionEvent;
  projection: SessionProjection;
  fencedOperations: DurableOperation[];
  heldQueueItems: QueueItemDto[];
}

/** Warm-restart recovery for a session whose in-flight turn was interrupted
 *  by a Polyth restart (`executing` → `unknown` at boot) but whose owned
 *  backend session is still alive and has been re-verified by reconciliation.
 *  Writes an ignorable `runtime/restart-recovered` marker naming the stranded
 *  `turn-submit` / `turn-steer` operations and holds any reserved queue draft
 *  for review. The operations stay `unknown` (never auto-resolved); the marker
 *  only lifts them out of the send-admission barrier. No binding change. */
export interface RuntimeRestartRecoveryInput {
  sessionId: string;
  authorityId: string;
  generation: number;
  reconciliationOrdinal: number;
}

export interface RuntimeRestartRecoveryResult {
  marker: SessionEvent;
  recoveredOperationIds: string[];
  heldQueueItems: QueueItemDto[];
}

export type OperationClaimResult =
  | { kind: "claimed"; operation: DurableOperation; event?: SessionEvent }
  | { kind: "not-claimed"; operation?: DurableOperation };

export type OperationSettlement =
  | { kind: "confirmed"; receipt?: string }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "unknown"; code?: string; message: string }
  | { kind: "not-applied"; code?: string; message: string }
  /** An `unknown` outcome a later confirmed operation superseded: still
   *  unknown, never re-sent, and no longer gating the session. */
  | { kind: "fenced"; code: string; message: string };

export interface QueueReservation {
  queueItem: QueueItemDto;
  operation: DurableOperation;
  reservedAt: number;
}

export interface QueueReservationInput {
  sessionId: string;
  mutationKind?: "turn-submit" | "turn-steer";
  replay?: ReplayPolicy;
}

export type QueueReservationResult =
  | { kind: "empty" }
  | { kind: "reserved"; reservation: QueueReservation }
  | { kind: "blocked"; reservation: QueueReservation }
  | { kind: "held"; queueItem: QueueItemDto };

export type ObservationArtifactKind =
  | "message"
  | "part"
  | "tool"
  | "permission"
  | "question"
  | "status"
  | "turn";

/** Generation is captured for audit/fencing but deliberately excluded from
 * durable semantic uniqueness. */
export interface ObservationIdentity {
  authorityId: string;
  generation: number;
  location: RuntimeLocation;
  backendSessionId: string;
  artifactKind: ObservationArtifactKind;
  entityId: string;
  revision: string;
}

export interface ObservationEntityKey {
  authorityId: string;
  location: RuntimeLocation;
  backendSessionId: string;
  artifactKind: ObservationArtifactKind;
  entityId: string;
}

export interface ObservationCheckpoint {
  key: ObservationEntityKey;
  revision: string;
  stateRank?: number;
  value: JsonObject;
  updatedAt: number;
}

export interface ObservationCursorKey {
  authorityId: string;
  location: RuntimeLocation;
  backendSessionId: string;
  channel: string;
}

export interface ObservationIngestionInput {
  sessionId: string;
  identity: ObservationIdentity;
  reconciliationOrdinal: number;
  events: CanonicalEventInput[];
  checkpoint?: {
    stateRank?: number;
    value: JsonObject;
  };
  cursor?: {
    key: ObservationCursorKey;
    after: string;
  };
}

export interface SnapshotIngestionInput {
  sessionId: string;
  observations: ObservationIngestionInput[];
}

export interface SnapshotIngestionResult {
  /** One result per observation, in order. A snapshot repeats the whole native
   *  history of a chat, so a duplicate does not read back the events and the
   *  checkpoint it first produced: `events` is empty. */
  observations: ObservationIngestionResult[];
}

export type ObservationIngestionResult =
  | { kind: "applied"; events: SessionEvent[]; checkpoint?: ObservationCheckpoint }
  | { kind: "duplicate"; events: SessionEvent[]; checkpoint?: ObservationCheckpoint };

export type DurableReconciliationState = "reconciling" | "ready" | "blocked" | "unknown";

export interface DurableReconciliation {
  sessionId: string;
  ordinal: number;
  state: DurableReconciliationState;
  reason?: string;
  updatedAt: number;
}

export interface DeletionTombstoneBinding {
  canonicalSessionId: string;
  authorityId: string;
  generation: number;
  location: RuntimeLocation;
  backendSessionId: string;
}

export interface DeletionTombstone {
  binding: DeletionTombstoneBinding;
  operationId: string;
  createdAt: number;
  retiredAt?: number;
  retirement?: { kind: "confirmed" } | { kind: "purged"; policy: string };
}

export interface PrepareDeletionTombstoneInput {
  binding: DeletionTombstoneBinding;
  replay?: ReplayPolicy;
}

export interface PreparedDeletionTombstoneResult {
  tombstone: DeletionTombstone;
  operation: DurableOperation;
}

export type ResponseIntentInput =
  | {
      kind: "permission";
      sessionId: string;
      requestId: string;
      reply: "once" | "always" | "reject";
      scope?: "session" | "project";
      /** Durable provenance for a server-side Auto-Approve decision. */
      auto?: boolean;
    }
  | {
      kind: "question";
      sessionId: string;
      requestId: string;
      answers: JsonObject;
      reject?: boolean;
    }
  | {
      kind: "secret";
      sessionId: string;
      requestId: string;
      action: "save" | "dismiss";
      handle?: string;
    };

export interface DurableResponseIntent {
  kind: ResponseIntentInput["kind"];
  sessionId: string;
  requestId: string;
  operationId: string;
  payload: JsonObject;
  createdAt: number;
}

export type ResponseIntentChoice =
  | { kind: "chosen"; intent: DurableResponseIntent; operation: DurableOperation }
  | { kind: "existing"; intent: DurableResponseIntent; operation: DurableOperation };

export type ResponseIntentSettlement =
  | { kind: "confirmed"; receipt?: string; completionEvent: CanonicalEventInput }
  | { kind: "rejected"; code: string; message: string }
  | { kind: "unknown"; code?: string; message: string }
  | { kind: "not-applied"; code?: string; message: string };

export interface ModelDescriptor { /** Present in aggregated/prospective catalogs; runtime-local catalogs may omit it. */ harnessId?: string; providerID: string; modelID: string; /** The concrete model id this row currently routes to when `modelID` is an alias the harness resolves itself (Claude Code `opus` → `claude-opus-5-5`). Turn telemetry reports the concrete id; this maps it back to the row a selection must name. Read live from the harness, never from a static table; absent when the id is already concrete or the harness does not say. */ resolvedModelID?: string; /** Other names the harness itself resolves to this row, read live from the harness (Mistral Vibe offers `mistral-medium-3.5` before its catalog loads and `mistral-medium-latest` after). A selection saved under an alias names this row; an alias two rows claim names neither. */ aliases?: string[]; name: string; providerName?: string; context?: number; /** Conflicting native context evidence: omit context and refuse fallback enrichment. Absent preserves legacy missing/known semantics. Serializable across catalogs and caches. */ contextStatus?: "conflict"; cost?: { input: number; output: number }; /** Normalized values include `input:text`, `output:image`, `input:none`, `toolcall`, and `attachment`. */ capabilities?: string[]; /** Named reasoning variants the backend advertises for this model (for example low/medium/high). A selected variant is `ModelRef.variant`; there is no parallel thinking field. */ variants?: string[]; /** The variant the backend applies when `ModelRef.variant` is absent, when it names one. */ defaultVariant?: string; /** Provider has live credentials (backend `connected[]`); undefined = unknown/assume connected. */ connected?: boolean }
export interface AgentDescriptor {
  /** Present in aggregated/prospective catalogs; runtime-local catalogs may omit it. */
  harnessId?: string;
  name: string;
  description?: string;
  /** `auto` delegates model selection to the agent that launches this role. */
  mode: "primary" | "subagent" | "all" | "auto";
  /** OpenCode's role-level system prompt, when exposed by the backend. */
  prompt?: string;
  /** Role-specific model override. */
  model?: ModelRef;
}
export interface RuntimeCapabilities {
  streaming: boolean;
  permissions: boolean;
  questions: boolean;
  compaction: boolean;
  /** The harness's own automatic compaction can be turned off for one session
   *  (`AgentRuntime.setAutoCompaction`). */
  autoCompactionSwitch?: boolean;
  subagents: boolean;
  steering?: boolean;
  resume?: boolean;
  usage?: boolean;
  cost?: boolean;
  fork?: boolean;
  mcp?: boolean;
  title?: FeatureSupport;
  attachments?: RuntimeAttachmentSupport;
  commands?: RuntimeCommandSupport;
  contextOccupancy?: TelemetryQuality;
  /** The harness can predict the next user prompt after a turn. */
  promptSuggestions?: boolean;
  /** The runtime adds waiting notices to its running turn itself, after every
   *  step (`SessionService.takeNotices`). */
  turnNotices?: boolean;
  /** Model, effort and agent are frozen when the native session is created (a
   *  CLI launch). A selection change is not a per-turn option: it needs a fresh
   *  native leg launched with that selection. Runtimes that set this also
   *  report their live launch through `AgentRuntime.launchSelection()`. */
  launchLocked?: boolean;
}

// Harnesses construct AgentRuntime; they never own canonical sessions.
export type HarnessSelection = { mode: "auto" } | { mode: "pinned"; harnessId: string };
/** Where the newest release of a harness CLI is published, so Settings can
 *  say an update exists before running `updateCommand`. Fixed by the backend;
 *  never derived from user input. */
export type HarnessReleaseSource =
  | {
      kind: "npm";
      package: string;
      distTag?: string;
      /** The command this package installs, when `updateCommand` runs a
       *  package manager instead of the CLI itself (`npm install -g …`): the
       *  update goes into the npm prefix that command's install lives in. */
      bin?: string;
    }
  /** A vendor page (an installer script) whose text names the current
   *  release; the first capture group of `pattern` is the version. */
  | { kind: "page"; url: string; pattern: string };
export interface HarnessDescriptor {
  id: string;
  name: string;
  integration: string;
  /** Default selection order; smaller comes first. */
  priority: number;
  autoSelect?: boolean;
  setupUrl?: string;
  /** Unattended install command for the server's own platform, in the syntax
   *  of its system shell: POSIX `sh` on Linux/macOS, `cmd.exe` on Windows.
   *  Polyth runs it through that shell, never the person's terminal shell —
   *  in the background with stdin closed, or in a setup terminal on request.
   *  It installs for the current user only: no prompts, no sudo and no
   *  administrator rights, and the CLI lands where executable discovery
   *  looks without a PATH change. */
  installCommand?: string;
  /** Interactive sign-in command, same syntax rule as `installCommand`. */
  signInCommand?: string;
  /** Sign-in for a person whose browser is not on this machine (a phone, a
   *  remote browser, a proxied origin): a device-code flow instead of a
   *  `localhost` callback that browser could never reach. Absent = the
   *  `signInCommand` flow already works from any browser. */
  deviceSignInCommand?: string;
  /** The CLI's own self-update argv; `[0]` is the binary name, resolved like the
   *  harness executable and run without a shell. */
  updateCommand?: readonly string[];
  /** `"installer"`: when `updateCommand` fails, Polyth runs `installCommand`
   *  instead, which installs the newest release in place. For a CLI whose
   *  own updater needs things its installer does not (Cursor's `agent update`
   *  needs a live sign-in; its installer downloads anonymously). */
  updateFallback?: "installer";
  /** Where the newest release of this CLI is published, so Settings can say
   *  an update exists before running `updateCommand`. */
  releaseSource?: HarnessReleaseSource;
  /** The CLI ships inside the Polyth desktop app and updates with it, so
   *  Settings offers no update of its own. */
  bundled?: boolean;
  /** Other apps that ship their own copy of this CLI, recognised by a piece
   *  of the folder that copy lives in, so Settings can name who updates it. */
  externalApps?: readonly { pathIncludes: string; name: string }[];
  /** Names one of several accounts of the same native harness (for example a
   *  second Claude Code login). The picker keeps the shared logo, gives the
   *  account its own tint and names it on hover. */
  accountLabel?: string;
  /** Present on every harness of a family that supports several native
   *  logins: the default harness and each `<family>-<account>` harness. */
  accounts?: HarnessAccountsRef;
  /** A private account added by a non-owner account: only that user sees it,
   *  may pin a chat to it, and it is never chosen by Auto. Absent = shared. */
  accountOwnerUserId?: string;
  /** A shared account the instance owner or a harness manager limited to
   *  these people; absent = everyone. Never set on a private account. */
  accountAllowedUserIds?: readonly string[];
  /** A shared account limited to these Spaces; absent = every Space. */
  accountAllowedSpaceIds?: readonly string[];
  /** Present only on a family's Relay harness (`<family>-relay`): it runs no
   *  native process of its own. Resolving it picks one of the acting person's
   *  member accounts (`HarnessProvider.relay`), and the chat runs on that
   *  account's harness while its selection stays pinned to the Relay. */
  relay?: HarnessRelayRef;
  /** How this harness's CLI is found and installed on a POSIX machine Polyth
   *  reaches over SSH. Absent means it can only be set up there by hand. */
  remoteHost?: HarnessRemoteHostSupport;
  /** A private session's native conversation is kept by Polyth
   *  (`HarnessContext.privateHistoryDir`), so a new process continues it
   *  instead of starting from a retelling. Only with `privateSessions`. */
  keepsPrivateHistory?: true;
  /** The adapter can run a conversation without the harness saving it to its
   *  own history (`HarnessContext.privateSession`). A Space turns it on per
   *  harness in Harness Settings; absent means every conversation is saved
   *  natively too. */
  privateSessions?: true;
  /** The tool connectors this harness loads from the person's account by
   *  itself, as its agent should read them named. Present only when the adapter
   *  honours `HarnessContext.withoutAccountConnectors`; absent means it has none. */
  accountConnectors?: string;
  /** The adapter's local process can start inside a separated person's file
   *  sandbox (`HarnessLaunchEnv.sandbox`): its launch goes through
   *  `withLaunchEnv` and the process authority, and it names the folders the
   *  harness needs outside the project (its login, its generated files) with
   *  `withLaunchSandboxPaths`. Absent: where the server sandboxes separated
   *  people, their chats on this harness are refused (Spaces §14.7). */
  personSandbox?: true;
}
/** Backend-declared support for one harness on an SSH host. */
export interface HarnessRemoteHostSupport {
  /** CLI executable looked up on the host's PATH (plain name, no path). */
  binary: string;
  /** Fixed unattended POSIX install command, run as the SSH user without
   *  sudo. No user input is ever interpolated into it. */
  installCommand?: string;
  /** Fixed interactive POSIX sign-in command for the host's own login (plain
   *  binary name, no local paths or account environment). The browser is
   *  never on the host, so it must not rely on a `localhost` callback. */
  signInCommand?: string;
  /** Conversations of a remote project can run on this harness on the host.
   *  Without `localConfig` it runs on the host's own sign-in and config. */
  sessions?: boolean;
  /** The backend can bring this machine's configuration to the host when it
   *  starts there (non-secret, except Pi's API keys on a host with none). */
  localConfig?: boolean;
  /** The backend can run the harness on THIS machine for a remote project,
   *  on this machine's sign-in, with its shell and file tools executed on the
   *  host. The host then needs neither the CLI nor a login. */
  localPlacement?: boolean;
}
/** Where the account list of one multi-account harness family is managed. */
export interface HarnessAccountsRef {
  /** The default harness id, for example `codex`; also its logo identity. */
  family: string;
  /** The family's local-only accounts route, for example
   *  `/api/backend-codex/accounts`. */
  endpoint: string;
}
/** Where one harness account keeps the native credentials its provider limits
 * are read from. Server-only: it is never part of a roster or snapshot. */
export interface HarnessLimitsAccount {
  /** The limits source the account belongs to, for example `claude`. */
  family: string;
  /** The account's private native configuration directory (the value its CLI
   * receives as `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, ...). */
  configDir: string;
}
/** A Space's own title and color for a harness. With a title, `name` is that
 *  title and `defaultName` keeps the descriptor's name. */
export interface HarnessAppearanceIdentity {
  defaultName?: string;
  /** `#rrggbb`. */
  color?: string;
}
/** Stable, process-free presentation metadata for the harness picker. */
export interface HarnessRosterItem {
  identity: Pick<HarnessDescriptor, "id" | "name" | "integration" | "accountLabel" | "accounts" | "relay"> & HarnessAppearanceIdentity;
  policy: {
    enabled: boolean;
    priority: number;
    autoSelect: boolean;
  };
}
export type HarnessAvailabilityState =
  | "not-installed"
  | "starting"
  | "ready"
  | "setup-required"
  | "auth-required"
  | "partially-configured"
  | "degraded"
  | "offline"
  | "incompatible"
  | "unknown";
export interface HarnessProbe {
  harnessId: string;
  installed: boolean;
  authenticated: boolean | "unknown";
  /** When the harness's stored sign-in ends (epoch ms), as its CLI's own
   *  local report states it. Only for a signed-in login; absent when the CLI
   *  does not report one. Never derived from credential files. */
  authExpiresAt?: number;
  healthy: boolean;
  version?: string;
  message?: string;
  /** Legacy providers may omit this; the registry derives it conservatively. */
  state?: HarnessAvailabilityState;
  /** For a remote project: the harness runs on THIS machine and only its
   *  tools reach the host (`SshHarnessPlacement` `local`), so it is installed
   *  and signed in here. */
  runsHere?: boolean;
  /** The harness command is on this machine but does not start: a launcher
   *  left pointing at a removed install, a file that cannot be executed. Sent
   *  with `installed: false` and `state: "not-installed"`, so a client that
   *  does not know this field still offers Install. */
  installBroken?: HarnessInstallBroken;
  /** A page the person opens to clear what blocks the harness right now
   *  (see {@link HarnessAvailabilityLink}). */
  link?: HarnessAvailabilityLink;
}
/** A page that clears a harness's current blocker, e.g. a provider's browser
 *  check the native CLI waits on. The adapter sets it only from a pattern it
 *  allowlists (an exact https origin and path), never from free-form native
 *  output; clients still open nothing but `https:`. */
export interface HarnessAvailabilityLink {
  url: string;
  /** Button text, e.g. "Open the Nous check". */
  label: string;
}
export interface HarnessInstallBroken {
  /** The command that was found, as a person would look for it. */
  command: string;
  /** Why it does not start, in the system's own words (one line). */
  reason: string;
}
/** How close a harness sign-in is to its end. `soon` starts 10 days ahead,
 *  as Claude Code's own warning does; `imminent` in the last 48 hours. */
export type HarnessSignInExpiryLevel = "none" | "soon" | "imminent" | "ended";
export const HARNESS_SIGN_IN_SOON_MS = 10 * 24 * 60 * 60 * 1000;
export const HARNESS_SIGN_IN_IMMINENT_MS = 48 * 60 * 60 * 1000;
export const harnessSignInExpiry = (
  expiresAt: number | undefined,
  now: number = Date.now(),
): { level: HarnessSignInExpiryLevel; remainingMs?: number } => {
  if (expiresAt === undefined || !Number.isFinite(expiresAt)) return { level: "none" };
  const remainingMs = expiresAt - now;
  const level = remainingMs <= 0 ? "ended"
    : remainingMs <= HARNESS_SIGN_IN_IMMINENT_MS ? "imminent"
      : remainingMs <= HARNESS_SIGN_IN_SOON_MS ? "soon"
        : "none";
  return { level, remainingMs };
};
export type HarnessControlKind = "toggle" | "select" | "text" | "action";
export type HarnessControlScope = "draft" | "session" | "project" | "harness";
export type HarnessControlPlacement =
  | "composer-primary"
  | "composer-more"
  | "harness-overview"
  | "harness-settings";
export type HarnessControlApplySemantics =
  | "live"
  | "next-turn"
  | "restart-required"
  | "new-session-only"
  | "read-only";
export interface HarnessControlDescriptor {
  id: string;
  label: string;
  description?: string;
  kind: HarnessControlKind;
  scope: HarnessControlScope;
  placement?: HarnessControlPlacement;
  priority?: number;
  applySemantics: HarnessControlApplySemantics;
  danger?: "none" | "confirm" | "destructive";
  available?: boolean;
  unavailableReason?: string;
  choices?: Array<{ value: string; label: string; description?: string }>;
  value?: JsonValue;
}
export interface HarnessDiscovery {
  /** Readiness learned during lazy native discovery. This refines the cheap
   * probe without requiring every harness to start while chat is opening. */
  state?: HarnessAvailabilityState;
  authenticated?: boolean | "unknown";
  message?: string;
  /** With a state other than `ready`: the page that clears it. */
  link?: HarnessAvailabilityLink;
  capabilities?: RuntimeCapabilities;
  catalog?: {
    providers?: Array<{ id: string; name: string; connected?: boolean }>;
    models?: ModelDescriptor[];
    agents?: AgentDescriptor[];
    roles?: AgentDescriptor[];
    modes?: string[];
    features?: string[];
  };
  controls?: HarnessControlDescriptor[];
  restartRequired?: boolean;
  pendingChanges?: number;
  native?: JsonValue;
}
/** Cheap, read-only configuration state that does not require native startup. */
export interface HarnessConfigurationMetadata {
  restartRequired?: boolean;
  pendingChanges?: number;
}
export interface HarnessSnapshot {
  identity: {
    id: string;
    name: string;
    integration: string;
    version?: string;
    accountLabel?: string;
    accounts?: HarnessAccountsRef;
    /** A family's Relay harness; see `HarnessDescriptor.relay`. */
    relay?: HarnessRelayRef;
    /** The provider can list this harness's own native plugins. */
    nativePlugins?: true;
    /** The provider can list this harness's own skills. */
    nativeSkills?: true;
  } & HarnessAppearanceIdentity;
  availability: HarnessProbe & { state: HarnessAvailabilityState; checkedAt: number };
  policy: {
    enabled: boolean;
    priority: number;
    autoSelect: boolean;
    /** New conversations on this harness are private sessions. Present only
     *  when the harness declares `privateSessions`. */
    privateSessions?: boolean;
    /** `HarnessDescriptor.keepsPrivateHistory`: what the setting's text says. */
    keepsPrivateHistory?: true;
  };
  setup?: {
    installCommand?: string;
    signInCommand?: string;
    /** Display form of `HarnessDescriptor.updateCommand`. */
    updateCommand?: string;
    setupUrl?: string;
  };
  capabilities?: RuntimeCapabilities;
  /** Static projection support for desired agent capabilities. This is safe to
   * expose before a native runtime or detail discovery exists. */
  capabilitySupport?: HarnessCapabilitySupport;
  catalog?: HarnessDiscovery["catalog"];
  configuration?: {
    controls: HarnessControlDescriptor[];
    restartRequired?: boolean;
    pendingChanges?: number;
  };
  context: {
    spaceId: string;
    projectId: string;
    cwd: string;
    remote?: boolean;
    revision: string;
    fetchedAt: number;
  };
  stale?: boolean;
  refreshing?: boolean;
  message?: string;
  native?: JsonValue;
}
/** Whether a newer release of one harness CLI is published. */
export interface HarnessUpdateStatus {
  harnessId: string;
  /** Version text the harness reported, e.g. "codex-cli 0.160.0". */
  installed?: string;
  /** Comparable installed version, e.g. "0.160.0". */
  current?: string;
  /** Newest published version, e.g. "0.162.1". */
  latest?: string;
  /** True only when both versions parsed and `latest` is newer. */
  available: boolean;
  /** When `latest` was looked up (epoch ms). */
  checkedAt?: number;
  /** Why there is no comparable answer. */
  reason?: "unsupported" | "remote" | "bundled" | "not-installed" | "unavailable" | "unparsed";
  /** The caller may run this harness's own update command from Settings. */
  canUpdate: boolean;
  /** The copy in use is a launcher over something neither npm nor Polyth
   *  installed (a wrapper over another app's bundled CLI), so no updater here
   *  can replace it: `launcher` is the file found, `location` what it starts
   *  (a file, or the folder it picks from), `app` who owns that when known. */
  external?: { launcher: string; location?: string; app?: string };
  /** Automatic updates on this machine; absent for a remote project. */
  autoUpdate?: HarnessAutoUpdateState;
}
/** Whether the server installs a harness CLI's new releases by itself
 *  (`PUT /api/harnesses/:id/auto-update`). It updates only while none of the
 *  harness's chats is working, then restarts each runtime still on the old
 *  version once its chat is idle. Machine-wide; only the instance owner can
 *  switch it and only the owner receives `pending` and `last`. */
export interface HarnessAutoUpdateState {
  enabled: boolean;
  /** The caller may switch it: the instance owner, for a local CLI with an updater. */
  canChange: boolean;
  /** `update`: `version` is published and waits for the chats to go idle.
   *  `restart`: the update ran; chats still on the old version restart once idle. */
  pending?: { kind: "update"; version: string } | { kind: "restart" };
  /** The last automatic attempt. `from`/`to` are the versions installed before
   *  and after; a failed attempt for one release is retried a day later. */
  last?: { at: number; ok: boolean; latest?: string; from?: string; to?: string; message?: string };
}
export interface HarnessContext {
  /** Server-validated context for provider-owned per-Space storage. */
  space?: SpaceContext;
  spaceId: string;
  projectId: string;
  cwd: string;
  /** Session-specific engines must isolate their native maps and processes. */
  sessionId?: string;
  /**
   * The session's acting person (`SessionProjection.actor`, §14.2) when the
   * context was built; meaningful only with `sessionId`. Contextual tools may
   * use it to offer only what that person can use. Absent means unknown or
   * system work. A runtime's tool list is minted when it is created, so a new
   * actor later in the chat keeps that list; calls still resolve per actor.
   */
  actorUserId?: string;
  /** Only while a process is kept ready for a chat that does not exist yet:
   *  the chat it is prepared to resemble. `resolveCapabilities` may offer what
   *  it would offer that chat. It grants nothing: the list is computed again
   *  without it when a new chat asks for the process, which is given only when
   *  both are equal, and no permission or call may ever be decided by it. */
  likeSessionId?: string;
  model?: ModelRef;
  remote?: boolean;
  /** A private session (`SessionProjection.privateSession`): the native
   * runtime must not save this conversation to the harness's own history.
   * Polyth's canonical history still keeps it. The runtime pool sets it only
   * for a provider whose descriptor declares `privateSessions`. */
  privateSession?: true;
  /** With `privateSession`, for a local chat on a harness that declares
   * `keepsPrivateHistory`: the folder (0700, in the chat's Space, this chat's
   * and this harness's alone) where the harness writes the conversation as
   * `<nativeSessionId>.jsonl`. Absent: the native conversation is not kept. */
  privateHistoryDir?: string;
  /** Set by the server on the context it hands `createRuntime`: this chat's
   * processes start without the connectors the harness loads from the person's
   * account (a delegated worker's short start), whatever the person's own
   * preference. MCP servers of the person, the project or Polyth are not
   * these. Only for a descriptor with `accountConnectors`. */
  withoutAccountConnectors?: true;
  /** Set by the runtime pool on the context it hands `createRuntime`: what a
   * local process launched for this chat adds to its environment so the
   * agent's own shell reaches Polyth's tools (`polyth-tools`). Backends apply
   * it with `withLaunchEnv` from `@polyth/harness-runtime`, never to a remote
   * launch. Holds a file path, never a credential. */
  launchEnv?: HarnessLaunchEnv;
  /** Set by the runtime pool for a chat's runtime while Polyth records native
   * transcripts: whether a later process may continue the native session this
   * one runs, so the runtime may declare `verified` endpoint continuity.
   * `verified: true`: the runtime starts without a native session of its own
   * harness, or Polyth checked the existing one against what it recorded
   * (docs/architecture/multi-harness.md#verified-native-continuity).
   * `verified: false`: `nativeSessionId` failed that check; the runtime stays
   * `generation-only` while bound to it, and becomes `verified` once it starts
   * a new one. Absent: nothing was checked; stay `generation-only`. A provider
   * that cannot reopen its native session in a new process ignores it. */
  nativeContinuity?:
    | {
        readonly verified: true;
        /** The harness itself refused to continue that native session: end its
         *  proof for good, so no later runtime tries it again. */
        endProof?(): Promise<void>;
      }
    | { readonly verified: false; readonly nativeSessionId: string };
}

/** What an `ensureSession` rejection may carry when the native session was not
 *  opened and nothing reached the model. "refused": the harness does not take
 *  this session, and its proof has ended. "not-started": anything else (a
 *  missing program, a slow start); the session is as good as it was. */
export interface NativeResumeFailure {
  readonly nativeResume?: "refused" | "not-started";
}

/** See {@link HarnessContext.launchEnv}. */
export interface HarnessLaunchEnv {
  /** Variables to set (names never contain KEY, TOKEN or SECRET, which some
   *  harnesses strip from their shell). */
  env: Readonly<Record<string, string>>;
  /** Directories put in front of PATH. */
  pathPrepend: readonly string[];
  /** Set when the chat acts for a person the owner keeps apart
   *  (`AccountLimits.separated`): their private home directory. The process then
   *  takes its Git, GitHub, GnuPG and SSH identity from there instead of the
   *  host's (`personCredentialEnv`, Spaces §14.7). */
  personHome?: string;
  /** Set with `personHome` when this host can also contain the person's
   *  files: the process must then start inside the sandbox this describes.
   *  `withLaunchEnv` carries it to the process authority, which wraps the
   *  launch or fails it; a launcher never drops it to run on the host. */
  sandbox?: PersonLaunchSandbox;
}

/**
 * The filesystem sandbox of a process started for a person the owner keeps
 * apart (Spaces §14.7): an allowlist, decided by the server per person and
 * enforced by `personSandboxLaunch` (`@polyth/kernel/person-sandbox`, which
 * documents each field).
 */
export interface PersonSandboxPolicy {
  enforcer: "bwrap";
  executable: string;
  home: string;
  hostHome: string;
  protected: readonly string[];
  launchRoots: readonly string[];
  readOnly: readonly string[];
  readWrite: readonly string[];
}

/** A person's sandbox policy with what one launch adds to it (the chat's own
 *  grant folder, a harness's login folder): paths Polyth's code names.
 *  `projectRoots` are the folders of the chat's project as the registry names
 *  them; the working directory is mounted through one of them. */
export interface PersonLaunchSandbox {
  policy: PersonSandboxPolicy;
  projectRoots: readonly string[];
  readOnly: readonly string[];
  readWrite: readonly string[];
}

/** What Polyth wants an agent to have. Distinct from RuntimeCapabilities, which
 * describe execution features of a live AgentRuntime. */
export type AgentCapabilityKind =
  | "instruction"
  | "mcp-server"
  | "tool"
  | "skill"
  | "context"
  | "extension";
export type AgentCapabilityScope = "deployment" | "space" | "project" | "session";
/** How a harness actually delivers a capability. `unsupported` is explicit. */
export type CapabilityProjectionMode =
  | "native"
  | "mcp"
  | "prompt"
  | "filesystem"
  | "config"
  | "emulated"
  | "unsupported";
export type CapabilityMutability =
  | "immediate"
  | "session-create"
  | "requires-restart"
  | "immutable";
export type CapabilityProvisionStatus =
  | "applied"
  | "pending"
  | "pending-restart"
  | "degraded"
  | "unsupported"
  | "failed"
  | "unverifiable";

export interface AgentCapabilitySupport {
  modes: readonly CapabilityProjectionMode[];
  mutability: CapabilityMutability;
  /** False when this kind cannot safely leave the local host. Default true for local. */
  remote?: boolean;
  /** Where this harness materializes the capability. A desired scope narrower
   * than this is unsupported rather than collapsed onto a wider config file. */
  configScope?: AgentCapabilityScope;
  /** For skill support only: the harness can enforce per-skill tool exclusions. */
  skillDisallowedTools?: boolean;
  /** For tool support only: how Polyth's own agent tools reach a local
   * runtime. `stdio` (default) launches the bridge process; `http` hands the
   * harness the loopback MCP endpoint directly, for a harness that takes HTTP
   * servers per session but stdio servers only at process launch. A remote
   * runtime always uses HTTP. */
  agentToolsTransport?: "stdio" | "http";
}

/** Who owns volatile application state. Independent of `configScope`. */
export type HarnessCapabilityTargetLifetime = "session" | "physical-runtime";

export interface HarnessCapabilitySupport {
  harnessId: string;
  /** Defaults to `session`. OpenCode project overlays use `physical-runtime`. */
  targetLifetime?: HarnessCapabilityTargetLifetime;
  kinds: { [K in AgentCapabilityKind]?: AgentCapabilitySupport };
}

/** Evidence supplied by a harness for a capability projection. The source is
 * a short, sanitized description of the observation; it must not contain
 * prompts, credentials or tool output. */
export type HarnessCapabilityEvidenceStage = "staged" | "discovered" | "connected" | "invocable";
export interface HarnessCapabilityEvidence {
  stage: HarnessCapabilityEvidenceStage;
  source: string;
}

/** Fields shared by every capability descriptor. `spaceId`/`projectId` filter
 * resolution when a contribution is not deployment-wide. */
export interface AgentCapabilityBase {
  id: string;
  owner: string;
  scope: AgentCapabilityScope;
  revision: string;
  spaceId?: string;
  projectId?: string;
  /** Harnesses that must not receive this capability. */
  excludedHarnessIds?: string[];
  /** Which harnesses receive this capability, applied after
   * `excludedHarnessIds`. Absent means every harness. */
  harnessRule?: CapabilityHarnessRule;
}

/** Targets a capability by harness and harness family. The most specific
 * entry wins: the harness id, then its family (`HarnessAccountsRef.family`, or
 * the harness's own id when it has no accounts), then `default`. */
export interface CapabilityHarnessRule {
  default: boolean;
  families?: Record<string, boolean>;
  harnesses?: Record<string, boolean>;
}

/** The family a harness belongs to for `CapabilityHarnessRule`. */
export const harnessFamilyOf = (harness: { id: string; accounts?: { family: string } }): string =>
  harness.accounts?.family ?? harness.id;

/** Whether a capability rule lets this harness receive it. */
export function harnessRuleAllows(rule: CapabilityHarnessRule | undefined, harness: { id: string; accounts?: { family: string } }): boolean {
  if (!rule) return true;
  const own = rule.harnesses?.[harness.id];
  if (own !== undefined) return own;
  const family = rule.families?.[harnessFamilyOf(harness)];
  return family ?? rule.default;
}

/** Serializable desired-state descriptor. Executors and secret values never appear. */
export type AgentCapabilityDescriptor =
  | (AgentCapabilityBase & {
      kind: "instruction";
      title?: string;
      text: string;
    })
  | (AgentCapabilityBase & {
      kind: "mcp-server";
      name: string;
      enabled: boolean;
      transport: McpTransport;
      raw?: JsonObject;
    })
  | (AgentCapabilityBase & {
      kind: "tool";
      name: string;
      description: string;
      inputSchema: JsonObject;
      trust: TrustClass;
      mutating: boolean;
      /** This call reaches somebody outside (sends, invites, shares, deletes
       *  for others). In a matter it always waits for a person, then ten
       *  seconds in which it can be taken back. */
      outgoing?: OutgoingEffect;
    })
  | (AgentCapabilityBase & {
      kind: "skill";
      name: string;
      title: string;
      description: string;
      instructions: string;
      /** Tools the harness must remove while this skill is active. */
      disallowedTools?: string[];
      /** Host folder holding this skill's `SKILL.md` and supporting files. A
       * prompt-delivered harness then reads the skill on demand instead of
       * carrying its whole text in every prompt. */
      bundleDir?: string;
    })
  | (AgentCapabilityBase & {
      kind: "context";
      title: string;
      text: string;
    })
  | (AgentCapabilityBase & {
      kind: "extension";
      namespace: string;
      schemaVersion: string;
      value: JsonValue;
    });

/** Grant passed to package-owned package-tool authorization hooks. */
export interface AgentToolAuthorizationGrant {
  spaceId: string;
  projectId: string;
  cwd: string;
  harnessId?: string;
  sessionId?: string;
  /** Host-resolved Space storage when the grant Space is known. Never client-derived. */
  storage?: SpaceStorage;
}

export interface AgentCapabilityContribution {
  descriptor: AgentCapabilityDescriptor;
  /** Trusted in-process handler. Never serialized; never sent to a model. */
  execute?: ToolExecutor;
  /** Optional package-owned auto-approval for package-tool authorization.
   *  Never serialized; must not override permission deny rules. */
  autoApprove?: (grant: AgentToolAuthorizationGrant) => boolean | Promise<boolean>;
  /** `autoApprove` also answers the harness's own question about this tool.
   *  Without it a harness that asks before every MCP call still shows a card
   *  while Auto-Approve is off. Only for tools that touch nothing but the
   *  package's own records of the person in this chat; ignored for an
   *  `outgoing` tool. Deny rules and guarded Spaces still win. */
  answersHarness?: boolean;
  /** For an `outgoing` tool: what this very call is about, for the person who
   *  lets it out. Only reads, as the same person and with the same checks as
   *  `execute`; throws when it may not or cannot read, and never asks for more
   *  rights. Empty when the arguments already say it all. Never serialized;
   *  its answer never reaches a model or the event log. */
  about?: (input: JsonObject, ctx: ToolExecutionContext) => Promise<OutgoingAbout>;
  /** For an `outgoing` tool: what of a waiting call a person may change by hand
   *  before they let it out. Pure; never serialized. */
  edit?: AgentToolEdit;
}
export interface AgentToolEdit {
  /** Names of the arguments that may be changed in this very call. */
  fields(input: JsonObject): readonly string[];
  /** The whole call with the changes (only those names, an empty value clears
   *  one). It keeps nothing that would still say the old words, and throws
   *  when `execute` could not run the result. */
  apply(input: JsonObject, changes: JsonObject): JsonObject;
}

export interface HarnessCapabilityRecord {
  capabilityId: string;
  kind: AgentCapabilityKind;
  owner: string;
  desiredRevision: string;
  appliedRevision?: string;
  mode: CapabilityProjectionMode;
  status: CapabilityProvisionStatus;
  mutability?: CapabilityMutability;
  /** Sanitized reason. Must never contain secret values or full prompts. */
  reason?: string;
  /** Optional positive observation of the capability projection. */
  evidence?: HarnessCapabilityEvidence;
}

export interface HarnessProvisioningPlan {
  harnessId: string;
  desiredRevision: string;
  items: Array<{
    capability: AgentCapabilityDescriptor;
    mode: CapabilityProjectionMode;
    mutability: CapabilityMutability;
  }>;
  /** Controller-owned revision retention set for physical-runtime cleanup. */
  keepRevisions?: readonly string[];
}

export interface HarnessProvisioningResult {
  harnessId: string;
  desiredRevision: string;
  records: HarnessCapabilityRecord[];
}

/** Resolves secret handles at the trusted apply boundary only. */
export interface CapabilitySecretResolver {
  mcpSecrets(serverId: string): Record<string, string>;
}

/** Identity of a native materialization target. Desired state may be Space or
 * project scoped; application state is always this target. */
export interface HarnessProvisioningTarget {
  spaceId: string;
  projectId: string;
  cwd: string;
  harnessId: string;
  sessionId?: string;
  authorityId?: string;
  generation?: number;
}

/** Native admission acknowledgement. `applied` requires capability-specific
 * evidence that the current target is using the revision; `unverifiable` means
 * the native create API accepted the payload without sufficient observation. */
export interface HarnessCapabilityApplicationReceipt {
  target: HarnessProvisioningTarget;
  desiredRevision: string;
  capabilityIds: string[];
  outcome: Extract<CapabilityProvisionStatus, "applied" | "unverifiable" | "failed">;
  reason?: string;
  /** Optional positive observation of the capability projection. */
  evidence?: HarnessCapabilityEvidence;
}

/** Durable negative intent for a retired native MCP name. Canonical deletion
 * must win over backend discovery after restart. */
export interface McpTombstone {
  name: string;
  revision: number;
  retiredAt: number;
}

export interface HarnessProvisioner {
  /** Process-free projection metadata. This is used by cheap harness
   * snapshots, so it must not start a runtime or perform native discovery. */
  support(context: HarnessContext): HarnessCapabilitySupport | Promise<HarnessCapabilitySupport>;
  apply(
    context: HarnessContext,
    plan: HarnessProvisioningPlan,
    secrets: CapabilitySecretResolver,
  ): Promise<HarnessProvisioningResult>;
  /** Drop launch overlays and other volatile target state. Never deletes
   * user-owned backend configuration. */
  release?(context: HarnessContext, options?: { keepRevisions?: readonly string[] }): void;
}

export interface AgentCapabilityContributionRegistry {
  register(owner: string, contribution: AgentCapabilityContribution): Disposable;
  list(): AgentCapabilityContribution[];
  /** Descriptors visible in this Space/project/session. Executors stay behind the registry. */
  resolve(context: HarnessContext): AgentCapabilityDescriptor[];
  contribution(capabilityId: string): AgentCapabilityContribution | undefined;
  executor(capabilityId: string): ToolExecutor | undefined;
}

export interface HarnessCapabilityStatusDto {
  harnessId: string;
  desiredRevision: string;
  records: HarnessCapabilityRecord[];
  target?: HarnessProvisioningTarget;
}

/** Read-only diagnostics for desired vs applied capability state. */
export interface HarnessProvisioningQuery {
  status(context: HarnessContext, harnessId?: string): HarnessCapabilityStatusDto[];
}

/** A CLI whose own updater installs every version side by side, one entry of
 *  one directory each, and keeps the old ones. After an update Polyth ran,
 *  it removes the entries that are neither the active version nor in use by
 *  a running process. Owned by the backend; the generic pruner knows no
 *  vendor layout. */
export interface HarnessVersionStore {
  /** The directory holding one entry per installed version, given the real
   *  path of the resolved update binary; undefined when this install is not
   *  that layout (npm, Homebrew, a custom build). */
  directory(executablePath: string): string | undefined;
  /** Names of entries that are installed versions. Anything else in the
   *  directory (a download in progress, a lock) is never touched. */
  entry: RegExp;
}

/** How much canonical history a runtime recovery may retell to one harness. */
export interface HarnessRecoveryLimits {
  maxMessages: number;
  maxChars: number;
}

/** How the runtime pool keeps one native process of a harness ready for the
 * next new chat. The process is created by `createRuntime` for a session id
 * the pool reserved, so it is owned and recorded like any other. Nothing here
 * may submit anything to a model provider. */
export interface HarnessStandby {
  /** Everything a launch for `context` would hand the native process now
   * (program and its installed build, arguments, environment, staged files),
   * as an opaque value that is equal only for an identical launch. Read when
   * the process starts and again before a chat takes it. */
  launchIdentity(context: HarnessContext): Promise<string>;
  /** Resolves once the runtime's native process answers locally. */
  warm(runtime: AgentRuntime): Promise<void>;
  /** `listener` runs once when the runtime's native process is gone. */
  onExit(runtime: AgentRuntime, listener: () => void): { dispose(): void };
  /** Native readiness asked of this very process now, after it has read the
   * harness's sign-in and configuration again: the answer `discover` gives. */
  verify(runtime: AgentRuntime, context: HarnessContext): Promise<Pick<HarnessDiscovery, "state" | "authenticated" | "message">>;
  /** For a reserved id that no chat took, after its runtime was disposed or
   * when a server that stopped left it: end whatever of its process tree is
   * left, prove the release, and only then remove its ownership record. False
   * while release is not proven; the record stays. Never called for an id a
   * chat owns. */
  reclaim(context: HarnessContext): Promise<boolean>;
}

export interface HarnessProvider {
  descriptor: HarnessDescriptor;
  /** The room this harness wants for the retelling a fresh native session gets
   * when Polyth cannot continue the previous one. The server bounds it by a
   * fixed ceiling and by the model's context window, and uses its default when
   * this is absent or the window is unknown. Harness switches, forks, Snapshots
   * and compaction always use the default. */
  recoveryLimits?: HarnessRecoveryLimits;
  /** Side-by-side installs of this harness's CLI to prune after an update. */
  versionStore?: HarnessVersionStore;
  /** Ownership of the runtime returned by createRuntime. Session runtimes are
   * disposed when that canonical session releases its lease. Workspace
   * runtimes are shared infrastructure and are retired by their owning pool. */
  runtimeLifetime?: "session" | "workspace";
  /** Static capability surface for idle/unwired sessions; no process start. */
  staticFeatures?: RuntimeCapabilities;
  probe(context: HarnessContext): Promise<HarnessProbe>;
  /** Prospective metadata. Implementations must not create a native execution
   * session merely to answer this call. Expensive discovery is requested only
   * for a selected detail surface. */
  discover?(context: HarnessContext): Promise<HarnessDiscovery>;
  /** Read-only configuration state for cheap snapshots. */
  inspectConfiguration?(context: HarnessContext): Promise<HarnessConfigurationMetadata>;
  /** Explicit metadata refresh. Drop only this context's cached discovery;
   * never modify native configuration or execution state. */
  invalidateDiscovery?(context: HarnessContext): void;
  /** Applies one descriptor-declared, UI-safe native control. Providers retain
   * authority over validation and native config ownership. */
  applyControl?(context: HarnessContext, controlId: string, value: JsonValue): Promise<void>;
  createRuntime(context: HarnessContext): Promise<AgentRuntime>;
  /** Declared by a harness whose native process can be started before its
   * chat exists and still be exactly the process that chat would have started
   * (docs/architecture/multi-harness.md#a-process-kept-ready). Absent: the
   * runtime pool never keeps one ready for this harness. */
  standby?: HarnessStandby;
  /** The local file that holds one native session's transcript (Claude Code's
   * `projects/<cwd>/<id>.jsonl`, a Codex rollout, a Pi session file), found
   * from the native session id alone. Undefined when this machine holds none:
   * a private session (Polyth knows where it keeps those itself), a harness
   * running on a remote host, an unknown id.
   * Read-only; it never starts a process. Used to record native transcript
   * skeletons (docs/architecture/multi-harness.md#native-transcript-skeletons). */
  nativeTranscriptPath?(nativeSessionId: string): Promise<string | undefined>;
  /** Whether one complete line of such a transcript is the harness's own
   * bookkeeping (a title, cost or ownership state it writes when a process
   * ends), never conversation the model sees. Lines like that may follow the
   * last turn Polyth recorded without ending native continuity
   * (docs/architecture/multi-harness.md#verified-native-continuity). Absent:
   * no line is. */
  nativeTranscriptBookkeeping?(line: string): boolean;
  /** What this harness leaves outside `HarnessContext.privateHistoryDir` for
   * the private sessions kept there. Both take such folders, act only on the
   * native session ids found in them, and are called only when no process runs
   * those sessions. `settle` moves it into the folder (after a crash; a runtime
   * does so itself when it ends). `forget` deletes it, before the folder goes. */
  privateHistory?: {
    settle(dirs: readonly string[]): Promise<void>;
    forget(dirs: readonly string[]): Promise<void>;
  };
  /** Release/fence a persisted execution without constructing a runtime in
   * its workspace. Required for recovery when that workspace vanished. */
  releaseExecution?(context: HarnessContext, binding: RuntimeSessionBinding, operationId: string): Promise<MutationOutcome<ExecutionReleaseProof>>;
  /** Backend-owned projector. Absence means every Polyth capability is unsupported. */
  provisioner?: HarnessProvisioner;
  source?: SessionSourceProvider;
  /** The harness's own plugin system, managed in its native scope. Absent
   * means the harness has none Polyth can read. */
  plugins?: HarnessNativePluginManager;
  /** The harness's own skills and the Space's policy for inheriting them.
   * Absent means Polyth cannot discover this harness's native skills. */
  skills?: HarnessNativeSkillManager;
  /** Account credentials for provider limits. Each account of a multi-account
   * harness returns its own location so Usage reports that account's limits
   * and never falls back to another login. Absent means the provider's
   * default account. Must not start a process. */
  limitsAccount?(): HarnessLimitsAccount | undefined;
  /** One stateless completion on this harness's own login, answered by its
   * CLI's print mode: no runtime, native session or project, so background work
   * that has none can reach a harness whose runtime exists only for a canonical
   * session. It runs a real model turn in `request.cwd`, and only on this
   * server's own login. `request.model` is required. Absent: use a project
   * runtime's `completeSmallModel`. */
  completeUtility?(request: SmallModelCompletionRequest): Promise<SmallModelCompletionResult>;
  /** Only on a Relay harness (`descriptor.relay`). `createRuntime` of a Relay
   *  is never called: the registry resolves it to a member's provider. */
  relay?: HarnessRelayPolicy;
}

/** Identifies a family's Relay harness in the roster. */
export interface HarnessRelayRef {
  /** The account family (`HarnessAccountsRef.family`) whose logins it spends. */
  family: string;
  /** `relay.policy` of the family's descriptor. */
  policy?: HarnessRelayVendorPolicy;
}

/** How a vendor's terms treat one person spending several accounts in turn.
 *  `prohibited`: several accounts per person are forbidden, so the family gets
 *  no Relay. `unsupported`: rotation is not a supported use and may get the
 *  accounts suspended; Relay stays off until someone turns it on knowingly.
 *  `tolerated`: several accounts are allowed; Relay is on unless turned off. */
export type HarnessRelayVendorPolicy = "prohibited" | "unsupported" | "tolerated";
/** Why a Relay chat moved from one member account to another. */
export type HarnessRelayCause =
  /** The running account fell to the person's hand-over level in a limit window. */
  | "limit"
  /** The provider refused a turn for rate limits or quota. */
  | "rate-limited"
  /** The running account stopped being usable (signed out, removed, access withdrawn). */
  | "unavailable";
/** Server-only annotation of a Relay hand-over, kept on the transition and
 *  copied into its `harness/switched` event for the timeline divider. */
export interface HarnessRelayHandover {
  relayId: string;
  cause: HarnessRelayCause;
  /** When the account it left refills, if known (epoch ms). */
  refillsAt?: number;
}
/** What a Relay may run right now for one acting person. */
export interface HarnessRelayPlan {
  /** Member harness ids in the order to try. The sticky member comes first
   *  while it still qualifies. Already limited to accounts the context's actor
   *  may use in the context's Space. Empty when none can run now. */
  candidates: string[];
  /** With no candidate: the earliest time a member is expected to refill. */
  exhaustedUntil?: number;
}
export interface HarnessRelayPolicy {
  /** Never starts a process or a model turn. `stickyId` is the member the
   *  chat runs on now, if any. */
  plan(context: HarnessContext, stickyId?: string): Promise<HarnessRelayPlan>;
  /** A member refused a turn for limits: skip it until `until` (or a
   *  conservative default when the provider stated no time). */
  refused(harnessId: string, until?: number): void;
  /** Whether the harness list and the picker show this Relay to the actor
   *  (it has enough member accounts they may use). Cheap: no member probes.
   *  Absent: always listed. */
  listed?(actor: { userId: string; spaceId: string; allowedHarnesses: readonly string[] | null }): Promise<boolean>;
}
export interface HarnessRegistry {
  register(provider: HarnessProvider): Disposable;
  /** Observe an unregister attempt before the provider leaves the roster.
   * Listeners may reject the disposal to keep the provider available (for
   * example, while a package-owned runtime still has canonical session
   * leases). Implementations that do not support lifecycle fencing may omit
   * this optional seam. */
  onUnregister?(listener: (provider: HarnessProvider) => void | Promise<void>): Disposable;
  providers(): HarnessProvider[];
  /** Exact registered-provider lookup; unavailable during unregister.
   * No probe, policy, or auto-select. */
  get(id: string): HarnessProvider | undefined;
  probe(context: HarnessContext): Promise<HarnessProbe[]>;
  /** `checked.witness`: the runtime pool's own native readiness check of the
   * process that will run this chat (a process kept ready), made at `at`. It
   * answers for that harness only while seconds old; a registry that does not
   * know it checks as usual. */
  resolve(context: HarnessContext, selection: HarnessSelection, stickyId?: string, checked?: { witness?: { harnessId: string; at: number } }): Promise<HarnessProvider>;
  /** Process-free picker metadata. Availability remains owned by snapshots;
   * this roster exists so labels and logos never wait for native probes. */
  roster(context: HarnessContext): Promise<HarnessRosterItem[]>;
  /** `verify` (with `detail`) waits for the native check instead of
   * answering with a last-known catalog while it runs in the background. */
  snapshots(context: HarnessContext, options?: { harnessId?: string; force?: boolean; detail?: boolean; verify?: boolean }): Promise<HarnessSnapshot[]>;
  invalidate(context?: Partial<Pick<HarnessContext, "spaceId" | "projectId" | "cwd" | "remote">> & { harnessId?: string }): void;
  /** Whether new conversations on this harness start as private sessions in
   * the context's Space: its preference is on and it declares
   * `privateSessions`. No probe. */
  privateSessions?(context: HarnessContext, harnessId: string): Promise<boolean>;
  /** Before the pool creates a runtime of `harnessId` for a chat: rebuild the
   * session's native transcript if Polyth removed it, then answer what that
   * runtime gets as `HarnessContext.nativeContinuity`. Never throws; a
   * transcript that cannot be rebuilt stays missing and the session recovers
   * as it would without one (docs/architecture/multi-harness.md#native-transcript-skeletons). */
  prepareNativeResume?(projection: SessionProjection, harnessId: string, unwritten?: boolean): Promise<HarnessContext["nativeContinuity"]>;
  /** The folder a private chat's runtime gets as
   * `HarnessContext.privateHistoryDir`; undefined when it is not kept. */
  privateHistoryDir?(context: HarnessContext, harnessId: string): Promise<string | undefined>;
}
export interface RuntimeLeg {
  id: string;
  harnessId: string;
  nativeSessionId: string;
  startedAt: number;
  /** Highest effective user/assistant dialogue seq confirmed in native history. */
  canonicalThroughSeq: number;
  /** User-authored role intent, independent of a profile's old model/account route. */
  agentIntent?: string;
  bootstrap: "native-resume" | "continuity" | "empty";
}
/** The selection a native execution is actually bound to. Some runtimes accept
 * model/effort/agent only when the native session is created (a CLI launch),
 * so a fresh leg must be created with the selection its first turn will use,
 * and the canonical record must publish what was launched — including a
 * provider default the runtime resolved on its own. */
export interface RuntimeLaunchSelection {
  model?: ModelRef;
  agent?: string;
}
/** Provider-proven identity of one session execution incarnation. Abort
 * acknowledgement is not this proof: the named backend session must be idle. */
export interface ExecutionReleaseProof {
  authorityId: string;
  generation: number;
  backendSessionId: string;
}

export type RuntimeEpochFence =
  | { mode: "destroyed"; authorityId: string; generation: number }
  | ({ mode: "session-released" } & ExecutionReleaseProof);

/** Durable switch intent. No target may admit work before the epoch commit. */
export type HarnessTransition = {
  id: string;
  selection: HarnessSelection;
  targetHarnessId: string;
  timing: "after-turn" | "stop-now";
  /** Submit-time intent for the target leg. Absent means no selection was
   *  stated and the target runtime resolves its own default. */
  launch?: RuntimeLaunchSelection;
  /** Set when a Relay moved the chat between its member accounts. */
  relay?: HarnessRelayHandover;
  /** A rewind replacement on the same harness: the target leg may start from
   *  the released leg's native history before the rewound turn instead of
   *  canonical continuity. */
  nativePrefix?: RuntimeNativePrefix;
} & (
  | { phase: "requested"; attempt?: number; lastAttemptAt?: number }
  | { phase: "released"; released: ExecutionReleaseProof; attempt?: number; lastAttemptAt?: number }
  | {
      phase: "failed";
      released: ExecutionReleaseProof;
      attempt: number;
      lastAttemptAt: number;
      error: {
        stage: "starting-target" | "creating-native-session" | "publishing-route";
        code?: string;
        message: string;
      };
    }
);
export interface SourceRecord { role: "user" | "assistant"; text: string; time?: number }
export interface SourceSession { ref: string; title: string; updatedAt?: number }
/** Provider-local native ids/paths are opaque outside the source. No live sync. */
export interface SessionSourceProvider {
  list(context: HarnessContext): Promise<SourceSession[]>;
  read(context: HarnessContext, ref: string): AsyncIterable<SourceRecord>;
}
/** Why a project's agent runtime could not be started. An empty model catalog
 * is a symptom with many causes; this carries the cause itself so the UI can
 * state it instead of guessing that the backend is down. */
export interface RuntimeUnavailableReport {
  projectId: string;
  cwd: string;
  /** Error `code` the failure carried (`unavailable`, `restart-deferred`, …). */
  code: string;
  message: string;
  /** Locations checked while looking for the OpenCode CLI, when the failure
   * was a lookup. Absent for every other kind of failure. */
  searched?: string[];
  /** Consecutive failures since this runtime was last usable. */
  attempts: number;
  firstFailedAt: string;
  lastFailedAt: string;
}
export interface RuntimeDiagnosticsDto {
  /** True when every known runtime is usable. */
  ok: boolean;
  runtimes: RuntimeUnavailableReport[];
}
export interface RuntimeSession {
  id: string;
  title: string;
  parentId?: string;
  createdAt: number;
  updatedAt: number;
  /** Present only when the protocol supplies a stable create-operation
   * receipt. Used to recover an unknown create without issuing another POST. */
  operationId?: string;
}
export interface RuntimeSessionMessage { role: "user" | "assistant"; text: string; reasoning?: string }

export interface CanonicalTurnRequest {
  sessionId: string;       // canonical session id; adapter maps to backend id
  text: string;
  command?: { id: string; owner: "native"; name: string; args?: string };
  /** Already persisted in the user/message event before startTurn is called. */
  attachments?: AttachmentRef[];
  /** Server-resolved membership, persisted with the user message. Never take
   * paths from a public turn input. Missing roots grant no execution access. */
  workspace?: WorkspaceContext;
  model?: ModelRef;
  agent?: string;
  /** A stateless server utility turn (small-model compatibility path). It is
   * not a conversation, so adapters must not append session capability text
   * (behavior, delegation, context) to it. `purpose` is the small-model
   * purpose (e.g. "custom-title"); an adapter may pick a lighter native agent. */
  utility?: { purpose?: string };
}

/** A stateless, small-model completion.  Unlike a turn this has no canonical
 * session, no tools, and no event stream to persist.  It is deliberately
 * optional on AgentRuntime so adapters which cannot safely address a provider
 * directly can retain the session-backed compatibility path. */
export interface SmallModelCompletionRequest {
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  model?: ModelRef;
  maxOutputTokens?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** A provider-neutral JSON-schema-shaped value. Providers may decline it. */
  responseSchema?: JsonObject;
}

export interface SmallModelCompletionResult {
  text: string;
  providerID: string;
  modelID: string;
  inputTruncated: boolean;
  transport: "direct" | "compatibility";
  latencyMs: number;
  firstTokenMs?: number;
}

/** One image crossing the runtime boundary as bytes. Never a path: the caller
 * owns reading and writing files inside its own tenant boundary. */
export interface ImageGenerationImage {
  /** `image/png`, `image/jpeg` or `image/webp`. */
  mime: string;
  data: Uint8Array;
}

export type ImageGenerationAspect = "square" | "landscape" | "portrait";

/** A stateless image generation or edit, billed by the model's provider.
 * Like a small-model completion it has no canonical session, no tools and no
 * event stream. The backend that owns the provider's credential makes the
 * request; feature packages never see that credential. */
export interface ImageGenerationRequest {
  model: ModelRef;
  prompt: string;
  /** Source images for an edit, or references for a new image. The caller has
   *  already bounded their count and size. Absent or empty: text to image. */
  images?: ImageGenerationImage[];
  /** Omitted: the provider's default shape. */
  aspect?: ImageGenerationAspect;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ImageGenerationResult {
  /** At least one image; a response without one is a failure, not a result. */
  images: ImageGenerationImage[];
  /** Text the model returned beside the image, when it did. */
  text?: string;
  providerID: string;
  modelID: string;
  latencyMs: number;
}

/** Provider-neutral exact-history branch request.
 *  `sourceSessionId` and `target.sessionId` are canonical ids; the server
 *  passes only the canonical effective model history and never knows a
 *  backend message id. When `target.sessionId === sourceSessionId` the
 *  adapter prepares a replacement backend for the same canonical session and
 *  swaps its mapping only after the exact prefix is verified. */
export interface RuntimeBranchRequest {
  sourceSessionId: string;
  target: CreateSessionInput & { sessionId: string; cwd: string };
  history: ModelMessage[];
}

/** The native history a fresh runtime epoch may start from after a rewind:
 *  everything the released leg's backend session held before one turn.
 *  `beforeTurnId` is Polyth's own durable id of the first discarded turn start
 *  (the operation id the adapter received in `startTurnOperation`), never a
 *  backend message id. `canonicalThroughSeq` is the canonical dialogue that
 *  prefix covers. */
export interface RuntimeNativePrefix {
  backendSessionId: string;
  beforeTurnId: string;
  canonicalThroughSeq: number;
}

/** Create a backend session on a NEW runtime as an exact native copy of a
 *  released leg's history before one turn. See
 *  `AgentRuntime.createSessionFromPrefixOperation`. */
export interface RuntimePrefixRequest {
  target: CreateSessionInput & { sessionId: string; cwd: string };
  sourceBackendSessionId: string;
  beforeTurnId: string;
}

// Runtime events the adapter yields; session service translates + persists them.
export type RuntimeEvent =
  | { type: "turn/started"; turnId: string; model?: ModelRef }
  | { type: "session/title-generated"; title: string }
  | { type: "assistant/chunk"; partId: string; text: string }
  | { type: "assistant/reasoning-chunk"; partId: string; text: string }
  | { type: "assistant/message"; partId: string; text: string; reasoning?: string; tokens?: TokenUsage; cost?: number }
  | { type: "tool/call"; callId: string; tool: string; input: JsonObject; status: "pending" | "running" }
  | { type: "tool/started"; callId: string; tool: string; input: JsonObject }
  /** Liveness of one running call (output arrived, the harness reported
   *  progress). EPHEMERAL: never appended to the session log or event store,
   *  never model-visible, never replayed. The server only counts it as watchdog
   *  activity and relays it live. `at` is epoch ms on the adapter's clock. */
  | { type: "tool/progress"; callId: string; at: number }
  | { type: "tool/result"; callId: string; tool: string; output: string; title?: string; metadata?: JsonObject; input?: JsonObject }
  | { type: "tool/error"; callId: string; tool: string; error: string; input?: JsonObject; mcpServer?: string }
  | { type: "permission/requested"; requestId: string; permission: string; patterns: string[]; metadata?: JsonObject; tool?: string }
  | { type: "question/asked"; requestId: string; questions: JsonObject[] }
  | ({ type: "secret/requested" } & SecretRequestData)
  /** `summary` is the harness's own condensed context, when it shares one.
   * It is recovery/reader material, never assistant dialogue. */
  | { type: "session/compacted"; backendEventId?: string; summary?: string }
  /** A compaction the runtime accepted (`completion: "pending"`) failed. */
  | { type: "session/compaction-failed"; error?: string }
  | { type: "compaction/part-recorded"; partId: string; messageId?: string; auto?: boolean }
  | ({ type: "context/updated" } & ContextWindowState)
  | { type: "runtime/commands-changed"; commands: RuntimeCommandDescriptor[] }
  /** The harness's own prediction of the user's next prompt, offered after a
   * turn. Presentation-only: never dialogue and never canonical history. */
  | { type: "runtime/prompt-suggestion"; suggestion: string }
  /** Work the harness ran in the background for this session (a backgrounded
   * shell or subagent) settled while no Polyth turn was live. The runtime never
   * admits a turn for it itself: Polyth turns `text` into one hidden, idempotent
   * send keyed by `wakeId`. Not dialogue and never a canonical row. */
  | { type: "runtime/wake-requested"; wakeId: string; reason: "background-task"; text: string }
  /** The full set of the process's live background tasks, sent whenever it
   * changes (replace semantics). `lost` names tasks the runtime knows ended
   * with their process and will never report. Not dialogue and never a
   * canonical row: the server keeps it on the projection. */
  | { type: "runtime/background-tasks"; tasks: RuntimeBackgroundTask[]; lost?: RuntimeBackgroundTask[] }
  | { type: "turn/stopped"; turnId?: string; reason: "completed" | "aborted" | "error"; error?: string; code?: RuntimeErrorCode; retry?: RateLimitRetryHint; outputLimit?: true }
  | ({ type: "usage/recorded" } & UsageRecordedData)
  // Full revisioned snapshots: replay-deterministic task/subagent state.
  | { type: "task/snapshot"; listId: string; revision: number; items: Array<{ id: string; text: string; status: TaskItemStatus }> }
  | { type: "subagent/snapshot"; revision: number; agents: Array<{ sessionId: string; label: string; status: string; currentTask?: string }> };

/**
 * Runtime events that assert model-visible work inside a turn — including the
 * turn's own terminal marker, because a turn that Polyth never admitted never
 * ended either. Polyth owns turn admission, so these are canonical history only
 * for a turn Polyth admitted. Shared by the session service's ingestion fence
 * and by adapter-side guards that must not report a turn the session never
 * started.
 *
 * Requests are deliberately absent. A `permission/requested` or
 * `question/asked` that arrives without a visible turn is still a truthful,
 * answerable fact, and dropping it would strand the tool call waiting for a
 * reply that was never asked for. Refuse fabricated output, never a request.
 */
export const RUNTIME_TURN_CONTENT_EVENT_TYPES = [
  "assistant/chunk",
  "assistant/reasoning-chunk",
  "assistant/message",
  "tool/call",
  "tool/started",
  "tool/progress",
  "tool/result",
  "tool/error",
  "usage/recorded",
  "turn/stopped",
] as const;

const RUNTIME_TURN_CONTENT_EVENT_TYPE_SET: ReadonlySet<string> =
  new Set(RUNTIME_TURN_CONTENT_EVENT_TYPES);

/** Minimum spacing of `tool/progress` per call (adapter side). */
export const TOOL_PROGRESS_MIN_INTERVAL_MS = 2_000;

/** One shared throttle for `tool/progress`: at most one event per call per
 *  `TOOL_PROGRESS_MIN_INTERVAL_MS`. `take` returns true when the caller should
 *  emit; `forget` releases a finished call. Bounded: an unfinished call's slot
 *  is dropped by `clear()` at turn end. */
export interface ToolProgressThrottle {
  take(callId: string, now?: number): boolean;
  forget(callId: string): void;
  clear(): void;
}
export const createToolProgressThrottle = (
  minIntervalMs: number = TOOL_PROGRESS_MIN_INTERVAL_MS,
): ToolProgressThrottle => {
  const last = new Map<string, number>();
  return {
    take(callId, now = Date.now()) {
      const prev = last.get(callId);
      if (prev !== undefined && now - prev < minIntervalMs) return false;
      last.set(callId, now);
      return true;
    },
    forget(callId) { last.delete(callId); },
    clear() { last.clear(); },
  };
};

/** Longest `tool/error` text an adapter reports. */
export const MAX_TOOL_ERROR_CHARS = 8_000;
const TOOL_ERROR_CUT = "\n[error text truncated]\n";
/** A failed call's own words for `tool/error`: trimmed and bounded. A long one
 *  keeps its start and its end, where a command says why it failed. */
export const boundToolError = (text: string): string => {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_TOOL_ERROR_CHARS) return trimmed;
  const half = Math.floor((MAX_TOOL_ERROR_CHARS - TOOL_ERROR_CUT.length) / 2);
  return `${trimmed.slice(0, half)}${TOOL_ERROR_CUT}${trimmed.slice(-half)}`;
};

export const runtimeEventHasTurnContent = (type: string): boolean =>
  RUNTIME_TURN_CONTENT_EVENT_TYPE_SET.has(type);

/**
 * Whether one runtime batch's turn content may become canonical history.
 *
 * Content is admitted when a turn is already live, or when the batch carries the
 * `turn/started` of the turn it belongs to — content that shares a batch with
 * that marker is the same turn's output in transport order, held before the
 * marker rather than dropped. Without either, the content is work Polyth never
 * admitted: a stranded leg, a replaced runtime, or a harness running its own
 * loop, and none of it belongs in the session's history.
 *
 * This governs turn content only. Bookkeeping that no turn owns — capability and
 * context telemetry, command inventories — is never turn content and is never
 * gated by it.
 */
export const runtimeBatchAdmitsTurnContent = (
  events: readonly { type: string }[],
  turnAdmitted: boolean,
): boolean => turnAdmitted || events.some((event) => event.type === "turn/started");

export interface AgentRuntime {
  readonly harnessId?: string;
  /** Set by the runtime pool: this runtime serves a private session and keeps
   * nothing in the harness's own history (`HarnessContext.privateSession`). */
  readonly privateSession?: true;
  /** Positive proof that THIS backend session on THIS authority generation can
   * no longer continue the previous execution. Abort acknowledgement is not
   * sufficient. Unknown is never permission to start a target. Must remain
   * idempotently re-verifiable for the supplied binding incarnation. */
  releaseExecution?(binding: RuntimeSessionBinding, operationId: string): Promise<MutationOutcome<ExecutionReleaseProof>>;
  capabilities(): Promise<RuntimeCapabilities>;
  /** What the live native leg was actually launched with. Set only by a
   *  launch-locked runtime: the server compares it with the next turn's
   *  selection and starts a fresh leg instead of sending a turn the runtime
   *  would refuse. Absent means no exact selection is known. */
  launchSelection?(): RuntimeLaunchSelection | undefined;
  models(): Promise<ModelDescriptor[]>;
  agents(): Promise<AgentDescriptor[]>;
  /** Every provider the backend currently exposes (id + name only) — for the
   *  "add a provider" picker. Optional: legacy backends may not support it. */
  listAllProviders?(): Promise<AvailableProviderDescriptor[]>;
  /** Special login flows registered per provider id. Absence means discovery
   *  could not list methods — it is not an invitation to invent an API key. */
  providerAuthMethods?(): Promise<Record<string, ProviderAuthMethod[]>>;
  /** Start a provider's OAuth flow; `inputs` answers that method's prompts. */
  providerAuthorize?(
    providerID: string,
    method: number,
    inputs?: Record<string, string>,
  ): Promise<ProviderAuthorization>;
  /** Complete OAuth. `code` is omitted for auto/device flows whose callback
   * blocks while the user finishes browser authentication. */
  providerAuthCallback?(providerID: string, method: number, code?: string): Promise<boolean>;
  /** Store a plain API key (plus any extra prompt answers) for a provider. */
  setProviderApiKey?(providerID: string, key: string, metadata?: Record<string, string>): Promise<boolean>;
  /** Persist OpenCode Auth.Info (api or wellknown). Secret values never return. */
  setProviderAuth?(providerID: string, info: ProviderAuthWrite): Promise<boolean>;
  /** Revoke stored credentials for a provider. */
  removeProviderAuth?(providerID: string): Promise<boolean>;
  /** Continue the native session `canonical.backendSessionId` names. A runtime
   *  that knows no turn started may reject with a {@link NativeResumeFailure}. */
  ensureSession(canonical: CreateSessionInput & { sessionId: string; cwd: string }): Promise<string>;
  /** Operation-aware create. The supplied durable ID is used for this one
   * attempt and ambiguity is returned instead of hidden replay. */
  createSessionOperation?(
    canonical: CreateSessionInput & { sessionId: string; cwd: string },
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string; launch?: RuntimeLaunchSelection }>>;
  /** Fresh-epoch counterpart of `branchSession` for runtimes that own one
   *  native process per session and so cannot swap history in place: create
   *  this runtime's backend session holding EXACTLY the source backend
   *  session's native history before the named turn. Rejects
   *  `history-mismatch` when that prefix cannot be proven (the turn is not in
   *  the source, the source is gone) and `unsupported` when the session keeps
   *  no native history; a rejection applied nothing, and the caller then
   *  creates an empty session and delivers canonical continuity instead. */
  createSessionFromPrefixOperation?(
    request: RuntimePrefixRequest,
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string; launch?: RuntimeLaunchSelection }>>;
  /** Replace one canonical session's backend history with a fresh backend session. */
  resetSession?(canonical: CreateSessionInput & { sessionId: string; cwd: string }): Promise<string>;
  resetSessionOperation?(
    canonical: CreateSessionInput & { sessionId: string; cwd: string },
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string }>>;
  /** Create a backend session holding EXACTLY the requested canonical history
   *  (native fork at the exact predecessor). Returns the backend child id.
   *  Rejects `history-mismatch` when the read-back child history differs and
   *  `unsupported` when the runtime cannot branch or hydrate exact history —
   *  never approximates with a hidden prompt, summary, or optimistic copy. */
  branchSession?(request: RuntimeBranchRequest): Promise<string>;
  branchSessionOperation?(
    request: RuntimeBranchRequest,
    operationId: string,
  ): Promise<MutationOutcome<{ backendSessionId: string }>>;
  /** Best-effort discard of an unreferenced backend branch after a failed
   *  canonical publication. Never throws for an unknown session. */
  discardSession?(sessionId: string): Promise<void>;
  discardSessionOperation?(
    sessionId: string,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  sessions(): Promise<RuntimeSession[]>;
  history(sessionId: string): Promise<RuntimeSessionMessage[]>;
  startTurn(req: CanonicalTurnRequest): Promise<void>; // events flow via onEvent
  startTurnOperation?(
    req: CanonicalTurnRequest,
    operationId: string,
  ): Promise<MutationOutcome<{ admissionId?: string }>>;
  /** Direct stateless provider request for lightweight utility inference.
   * Implementations must not create a backend session. */
  completeSmallModel?(request: SmallModelCompletionRequest): Promise<SmallModelCompletionResult>;
  /** Whether `generateImage` can address this model now: its provider has a
   *  direct image transport and a stored credential for it. Synchronous and
   *  free of network calls, so a settings list can ask for every candidate.
   *  It says nothing about the model itself; callers also require the
   *  catalog's `output:image` capability. */
  canGenerateImage?(model: ModelRef): boolean;
  /** Direct stateless provider request that returns image bytes. Rejects with
   *  `code: "unsupported"` when `canGenerateImage` would be false, and with
   *  `auth-rejected` / `invalid-model` / `refused` / `unavailable` for a
   *  provider failure. Never retried by the caller: a retry could bill twice.
   *  Implementations must not create a backend session. */
  generateImage?(request: ImageGenerationRequest): Promise<ImageGenerationResult>;
  /** Live steering of an active turn. A supplied model/agent applies to this
   *  steering prompt, so changing providers does not silently retain the
   *  active turn's old selection. Returns false when unsupported/rejected;
   *  callers must fall back to queueing. Optional so old fakes remain valid. */
  steer?(sessionId: string, text: string, model?: ModelRef, agent?: string): Promise<boolean>;
  steerOperation?(
    sessionId: string,
    text: string,
    operationId: string,
    model?: ModelRef,
    agent?: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  abort(sessionId: string): Promise<void>;
  abortOperation?(
    sessionId: string,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  replyPermission(sessionId: string, requestId: string, reply: "once" | "always" | "reject"): Promise<void>;
  replyPermissionOperation?(
    sessionId: string,
    requestId: string,
    reply: "once" | "always" | "reject",
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  replyQuestion(sessionId: string, requestId: string, answers: JsonObject): Promise<void>;
  replyQuestionOperation?(
    sessionId: string,
    requestId: string,
    answers: JsonObject,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  replySecret?(sessionId: string, requestId: string, result: SecretResolvedData): Promise<void>;
  replySecretOperation?(
    sessionId: string,
    requestId: string,
    result: SecretResolvedData,
    operationId: string,
  ): Promise<MutationOutcome<Record<string, never>>>;
  endpoint?(): Promise<RuntimeEndpoint>;
  protocol?(): Promise<ProtocolAdapter["protocol"]>;
  reconcile?(
    binding: RuntimeReconciliationBinding,
    after?: string,
  ): Promise<RuntimeSnapshot>;
  /** Present on runtimes that can preserve semantic upstream identity. When a
   * consumer subscribes here, identified events are delivered through this
   * seam instead of the legacy unindexed onEvent path. */
  onObservation?(cb: (sessionId: string, observation: RuntimeObservation) => void): Disposable;
  onLifecycle?(cb: (notification: RuntimeLifecycleNotification) => void): Disposable;
  onEvent(cb: (sessionId: string, ev: RuntimeEvent) => void): Disposable;
  /** Native slash-command catalog for this session, when discovery is supported. */
  commands?(sessionId: string): Promise<RuntimeCommandDescriptor[]>;
  /** Turn the harness's own automatic compaction on or off for this session.
   *  Called before every turn and when the person changes their choice, so it
   *  must be cheap when nothing changes. Declared by `autoCompactionSwitch`. */
  setAutoCompaction?(sessionId: string, enabled: boolean): Promise<void>;
  /** What fills this session's context window. Called only when a person opens
   *  the context card. It must never start a process or a billed request, and
   *  answers undefined whenever it cannot tell. */
  contextBreakdown?(sessionId: string): Promise<ContextBreakdown | undefined>;
  /** Whether `contextBreakdown` can answer right now. Cheap and synchronous. */
  contextBreakdownReady?(): boolean;
  /** Request context compaction when the runtime exposes a real API. */
  compact?(sessionId: string, model?: ModelRef): Promise<void>;
  /** `completion: "pending"`: the runtime accepted the compaction and finishes
   * it in the background, reporting the end with `session/compacted` or
   * `session/compaction-failed`. Otherwise it is done when confirmed. */
  compactOperation?(
    sessionId: string,
    operationId: string,
    model?: ModelRef,
  ): Promise<MutationOutcome<{ completion?: "pending" }>>;
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------- tools & permissions

export interface ToolDefinition {
  name: string; description: string;
  inputSchema: JsonObject;      // JSON schema
  trust: TrustClass;
  /** Namespaced contribution id when this tool is package-published. */
  id?: string;
  mutating?: boolean;
}
export interface ToolExecutionContext {
  sessionId: string;
  projectId: string;
  cwd: string;
  signal?: AbortSignal;
  /** Grant Space. Handlers must not trust a model-supplied space id. */
  spaceId?: string;
  /** The person this turn acts for (`SessionProjection.actor`), resolved by
   *  the server when the call runs. A tool that uses a personal account or
   *  credential uses this person's and nobody else's; absent means system
   *  work with no person, which must never borrow a member's account. */
  actorUserId?: string;
  /** Show the person the protected Credential Vault form in this session and
   *  wait until they save or dismiss it. Resolves with the handle and outcome
   *  only; the value goes from the form straight to the server. Absent when
   *  the call has no canonical session or the Vault is unavailable. */
  requestSecret?(request: AgentSecretRequest): Promise<SecretResolvedData>;
}
export type ToolExecutor = (input: JsonObject, ctx: ToolExecutionContext) => Promise<{ output: string; metadata?: JsonObject }>;

export type ToolGuardVerdict =
  | { kind: "abstain" }
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "require-approval"; request: PermissionRequestData };

export interface PermissionGuard {
  id: string;
  check(call: { tool: string; input: JsonObject; sessionId: string; projectId: string }): Promise<ToolGuardVerdict> | ToolGuardVerdict;
}

// ---------------------------------------------------------------- projects

export interface ProjectDefaults {
  agentProfileId?: string | null;
  /** null/absence inherits global Auto ordering. */
  harness?: HarnessSelection | null;
  agent?: string | null;
  /** null explicitly inherits the browser's global session default. */
  model?: ModelRef | null;
  /** Persist composer model choices as this project's default. */
  rememberModelSelection?: boolean;
  groupingMode?: string;
  worktreeBehavior?: "project-root" | "fresh-worktree";
  /** Session isolation level this project offers. Absent means off: no
   *  isolation controls appear. `workspace` is a Polyth-managed Git worktree;
   *  a virtualized environment level is planned but not yet a valid value. */
  isolation?: ProjectIsolationLevel;
  /** With isolation on, preselect it for every new chat in this project. */
  isolateByDefault?: boolean;
}

export type ProjectIsolationLevel = "off" | "workspace";

/** Isolation is opt-in per project: absent settings mean no isolation
 * controls at all. The legacy `fresh-worktree` behavior implied it. */
export function projectIsolationLevel(defaults?: ProjectDefaults): ProjectIsolationLevel {
  return defaults?.isolation ?? (defaults?.worktreeBehavior === "fresh-worktree" ? "workspace" : "off");
}

export function projectIsolatesByDefault(defaults?: ProjectDefaults): boolean {
  return projectIsolationLevel(defaults) !== "off"
    && (defaults?.isolateByDefault ?? defaults?.worktreeBehavior === "fresh-worktree");
}

/** Binding of a project to a workspace on a remote machine. When present,
 * `Project.path` is the path ON that machine and the agent runtime runs there
 * (see `RemoteHost`); local filesystem features degrade honestly. */
export interface ProjectRemote {
  kind: "ssh";
  /** SSH connection id from the SSH connection inventory. */
  connectionId: string;
}

export interface Project {
  id: string; path: string; name: string;
  /** Absent legacy rows resolve to a single repository named `primary`. */
  repositories?: ProjectRepository[];
  primaryRepositoryId?: string;
  /** Original scalar cwd identity retained when defaults or registrations change. */
  legacyRepositoryId?: string;
  /** Owning Space. Absent only on records written before tenancy shipped;
   *  the boot migration backfills them into the default Space. */
  spaceId?: string;
  color?: string; icon?: string; createdAt: number;
  /** Fresh-session hero greeting. Absent uses the built-in localized line;
   *  an empty string hides it; `{project}` marks where the name appears. */
  greeting?: string;
  defaults?: ProjectDefaults;
  labelIds?: string[];
  remote?: ProjectRemote;
  /** The signed-in person's own place to start chatting without choosing a
   *  folder: a private, non-Git directory in Space storage, created on first
   *  run (`POST /api/projects/personal`). Only its owner can see it. While it
   *  is a person's only project the shell shows no project chrome at all. */
  personal?: true;
  /** The Space's people room: where conversations that belong to no project
   *  live (`CreateConversationInput.projectId` absent). Every member can open
   *  it, each chat in it is open only to its participants. It is created on
   *  first use, nobody can rename, move or delete it, and `list()` never
   *  returns it: the shell shows its chats under Team, not as a project. */
  people?: true;
  /** A person's private room ("Only me") inside this project: owner-only, with
   *  its own folder and chats, shown under the project rather than beside it.
   *  Appearance and composition follow the parent. `list()` never returns it. */
  parentProjectId?: string;
  /** A room whose project was deleted: now an ordinary private project, whose
   *  personal notes stay bound to the old project id. */
  detachedFromProjectId?: string;
  /** How many other people can open this project. Only on the shell's own
   *  list (`GET /api/projects`), which is per reader. */
  sharedWith?: number;
  /** Someone else really works here: they own it, have a chat or a private
   *  room in it, or were given it by name. Being able to open it isn't enough;
   *  the interface says nothing about other people until this is set. */
  othersHere?: boolean;
}

const rootProjectLists = new WeakMap<readonly object[], readonly object[]>();
/** The projects a person picks from: never the private rooms or the people
 *  room the shell's registry also holds so a chat in one can find its project.
 *  The same input array yields the same output array, so this is safe in a
 *  store selector. */
export function rootProjects<T extends { parentProjectId?: string; people?: true }>(projects: readonly T[]): readonly T[] {
  const known = rootProjectLists.get(projects);
  if (known) return known as readonly T[];
  const roots = projects.some((project) => project.parentProjectId !== undefined || project.people === true)
    ? projects.filter((project) => project.parentProjectId === undefined && project.people !== true)
    : projects;
  rootProjectLists.set(projects, roots);
  return roots;
}

/** Agent-oriented project inventory with session activity counts. */
export interface AgentProjectSummaryDto {
  project: Project;
  sessionCount: number;
  activeSessionCount: number;
  archivedSessionCount: number;
  latestActivityAt?: number;
}

/** One cross-project session inventory row with a bounded recent event tail. */
export interface AgentSessionSummaryDto {
  session: SessionProjection;
  project: Project | null;
  eventCount: number;
  latestSeq: number;
  recentEvents: SessionEvent[];
}

export interface AgentSessionListDto {
  projects: AgentProjectSummaryDto[];
  sessions: AgentSessionSummaryDto[];
  total: number;
  limit: number;
  offset: number;
}

/** Complete agent read model: canonical projection, conversation, state, and
 * a bounded event window. The dedicated events endpoint pages the full log. */
export interface AgentSessionDetailDto {
  session: SessionProjection;
  project: Project | null;
  events: SessionEvent[];
  messages: ModelMessage[];
  state: SessionDebugDto;
  eventWindow: {
    total: number;
    returned: number;
    truncatedBeforeSeq?: number;
  };
  links: Record<string, string>;
}

export interface ProjectPatch {
  /** Repository inventory edits are metadata-only; removal never deletes files. */
  repository?:
    | { action: "add"; path: string; alias?: string }
    | { action: "rename"; repositoryId: string; alias: string }
    | { action: "make-primary"; repositoryId: string }
    | { action: "relocate"; repositoryId: string; path: string }
    | { action: "remove"; repositoryId: string };
  name?: string;
  color?: string;
  icon?: string;
  /** "" hides the greeting; null restores the built-in default. */
  greeting?: string | null;
  defaults?: ProjectDefaults;
}

/** Project presentation record. Current clients share deliberate widget,
 * mobile panel and capability layouts. The remaining accepted keys are
 * compatibility for older clients; current clients keep window, session and
 * tab navigation on the device. The server bounds the JSON record. */
export const PROJECT_PRESENTATION_SETTING_KEYS = [
  "widgetLayout",
  "workspacePanel",
  "workspacePane",
  "workbenchLayout",
  "capabilityLayout",
  "canvasEnabled",
  /** `{ [profileId]: boolean }`: which optional workbench profiles the
   *  project offers in the header's view switch (like `canvasEnabled`). */
  "workbenchProfiles",
  "workspaceMode",
  "workspaceState",
] as const;
export type ProjectPresentationSettingKey = typeof PROJECT_PRESENTATION_SETTING_KEYS[number];

export interface ProjectPresentationSettingsDto {
  revision: number;
  updatedAt: number;
  settings: Partial<Record<ProjectPresentationSettingKey, JsonValue>>;
}

/** Clone a GitHub/GitLab repository on the current Polyth host or an SSH host. */
export interface ProjectCloneInput {
  repository: string;
  parentPath: string;
  name?: string;
  remote?: ProjectRemote;
  /** Code-hosting account that authenticates the clone and becomes the
   *  project's source-control account (local clones only). */
  account?: { provider: string; accountId: string };
  /** Source-control identity (profile) whose SSH key authenticates the clone
   *  instead of an account. The clone and its `origin` use the SSH address, and
   *  the key stays the repository's SSH command for fetch, pull and push
   *  (local clones only; exclusive with `account`). */
  identity?: { profileId: string };
}

/** What the new-project flow may offer in this deployment
 *  (`GET /api/projects/managed`). */
export interface ManagedProjectLocationDto {
  /** The host folder picker works here; a sandboxed deployment has none, and
   *  neither has a person kept to their own folder (Spaces §14.7). */
  canChooseFolder: boolean;
  /** Display form of the Polyth folder where the person can reach it directly
   *  (`~/Polyth` on Desktop). Absent when it lives in server storage. */
  rootLabel?: string;
}

export interface ProjectService {
  list(): Promise<Project[]>;
  add(path: string, name?: string): Promise<Project>;
  create(path: string, name?: string): Promise<Project>;
  /** Clone a Git repository into a new child of `parentPath`, then register it. */
  clone?(repository: string, parentPath: string): Promise<Project>;
  remove(id: string): Promise<void>;
  get(id: string): Promise<Project | undefined>;
  /** PATCH metadata/defaults; optional so old fakes remain valid. */
  update?(id: string, patch: ProjectPatch): Promise<Project>;
  /** Presentation-only layout state, isolated with the project scope. */
  getPresentationSettings?(id: string): Promise<ProjectPresentationSettingsDto>;
  putPresentationSettings?(
    id: string,
    settings: Record<string, unknown>,
    expectedRevision?: number,
  ): Promise<ProjectPresentationSettingsDto>;
  /** Register a project whose path lives on a remote machine — the local
   *  existence check does not apply. Optional so old fakes remain valid. */
  addRemote?(path: string, remote: ProjectRemote, name?: string): Promise<Project>;
  /** The caller's personal project (`Project.personal`), created on first
   *  use. Refused with `conflict` while the caller can already see another
   *  project: it is the first-run start, not a second project kind. Optional
   *  so old fakes remain valid. */
  ensurePersonal?(name?: string): Promise<Project>;
  /** The caller's private room in a project they can open, created on first
   *  use. Only a person has one; a room or a personal project has none. */
  ensurePrivateRoom?(parentProjectId: string): Promise<Project>;
  /** The Space's people room (`Project.people`), created on first use. Only a
   *  person may ask for it. Optional so old fakes remain valid. */
  ensurePeople?(): Promise<Project>;
  /** Rooms of one project this caller may open: their own, or every room for
   *  trusted server work. Optional so old fakes remain valid. */
  privateRooms?(parentProjectId: string): Promise<Project[]>;
  /** `list()` plus the caller's own rooms, each with `sharedWith`: what the
   *  shell's project registry holds. */
  listForShell?(): Promise<Project[]>;
  /** The one folder this caller's new local projects go in, when the server
   *  keeps them to it (a person kept apart on a host that sandboxes them,
   *  Spaces §14.7): `add`/`create` refuse a path outside it and any remote
   *  path, and a caller that writes before registering (a clone) must target
   *  it. Undefined when the caller may choose a folder. Optional so old fakes
   *  remain valid. */
  confinedRoot?(): Promise<string | undefined>;
}

// ---------------------------------------------------------------- packages

export type PackageSettingsGroup = "Workspace" | "Engineering" | "Customize" | "System";

/** Data left behind by a package id that no installed package claims
 *  (`GET /api/packages/residue`). `spaceId` is null for deployment-wide data. */
export interface PackageResidueDto {
  id: string;
  bytes: number;
  locations: Array<{ spaceId: string | null; bytes: number }>;
}

export type PackageMaturity = "stable" | "beta" | "in-progress";

export interface PackageDescriptorDto {
  id: string;
  name: string;
  description: string;
  core: boolean;
  enabled: boolean;
  status?: "ready" | "disabled";
  /** Development maturity. `beta` packages work but are not well tested;
   *  `in-progress` packages are unfinished. Both ship off by default and are
   *  labelled, with a warning while enabled, in the package library.
   *  Absent = stable. */
  maturity?: PackageMaturity;
  /** Positive integer. Raising it makes every install forget its saved on/off
   *  choice for this package once and return to `enabled`: how a release
   *  switches a package off for the people who had turned it on. */
  resetChoice?: number;
  /** What turning the package on costs beyond the ordinary (model requests,
   *  server or device work), by locale code; `en` is always present. The
   *  package library shows it, and asks to confirm, before turning the
   *  package on. */
  enableNotice?: Record<string, string>;
  settingsGroup?: PackageSettingsGroup;
  /** Emoji or short icon label for the settings navigation. */
  icon?: string;
  hasSettings: boolean;
}

// ------------------------------------------------ package onboarding tours

/** Visual for a tour step: either a real screenshot (`kind: "image"` + `src`)
 * or a named decorative pattern (`kind: "pattern"` + `pattern`) the web app
 * draws itself, so tours need no bundled assets. */
export interface PackageOnboardingMedia {
  kind: "image" | "pattern";
  /** Image URL, required when kind is "image". */
  src?: string;
  /** Pattern key (e.g. "branches", "waveform", "tiles", "orbit", "rays"),
   * or a drawing of one feature (`TOUR_ART` in the web app),
   * used when kind is "pattern". Unknown keys fall back to a typographic
   * treatment of the tour title. */
  pattern?: string;
}

/** Where a step's highlighted control lives, so the overlay can caption it
 * honestly ("In these settings" vs "In the workspace pane" etc.). */
export type PackageOnboardingHighlightWhere =
  | "settings"
  | "workspace"
  | "pane"
  | "composer"
  | "header";

export interface PackageOnboardingStep {
  id: string;
  title: string;
  /** Short plain-text copy; a sentence or two per step. */
  body: string;
  /** Exact UI label of the control this step explains, if any. */
  highlight?: string;
  /** Location of the highlighted control. Defaults to "settings". */
  highlightWhere?: PackageOnboardingHighlightWhere;
  /** Name of the shell glyph the control itself wears (`TOUR_ICONS` in the web
   * app). Shown with `where`, so the person knows what to look for. */
  icon?: string;
  /** Where the feature lives, in the interface's own words. */
  where?: string;
  media?: PackageOnboardingMedia;
  /** "Show me": closes the tour and points at the real controls with arrows
   * and captions (see {@link PackageOnboardingSpotlightStep}). */
  spotlight?: PackageOnboardingSpotlightStep[];
}

/** One caption of a spotlight guide over the live interface: the first
 * visible match of `anchors` is framed and an arrow runs from the caption to
 * it; with no visible match the caption is centred. Copy is already
 * translated. */
export interface PackageOnboardingSpotlightStep {
  /** CSS selectors tried in order; prefer `[data-guide="…"]` hooks. */
  anchors: string[];
  title: string;
  body: string;
  /** Side of the target the caption prefers. Defaults to `bottom`. */
  prefer?: "right" | "left" | "bottom" | "top";
  /** A place to open before this step, by the id it was registered under
   * (`host.onboarding.guidePlace`), so the control is on screen. An id nobody
   * registered is skipped. */
  place?: string;
}

/** A package's multi-step introduction overlay. Tours are registered
 * client-side (by the package installer or the built-in tour list) and shown
 * over the settings modal; skip/complete flags are pure UI preference state
 * and never enter the session event log. */
export interface PackageOnboardingTour {
  packageId: string;
  title: string;
  steps: PackageOnboardingStep[];
}

// ---------------------------------------------------------------- Home Assistant

// Imported by the external managed `home-assistant` plugin: keep these shapes
// stable even if nothing in this repository references them.
export interface HomeAssistantEntitySelection {
  stateEntityId: string;
  lightEntityId: string;
  climateEntityId: string;
  sensorEntityIds: string[];
}

/** Safe, browser-visible settings. `tokenEnv` is a reference; token values are
 * write-only and never appear in this shape. */
export interface HomeAssistantConfigDto {
  baseUrl: string;
  tokenEnv: string;
  tokenConfigured: boolean;
  entities: HomeAssistantEntitySelection;
}

export interface HomeAssistantConfigInput {
  baseUrl?: string;
  tokenEnv?: string;
  /** Write-only long-lived access token. */
  token?: string;
  entities?: Partial<HomeAssistantEntitySelection>;
}

export interface HomeAssistantConnectionDto {
  status: "connected" | "unconfigured" | "unavailable";
  baseUrl: string;
  checkedAt: number;
  version?: string;
  message?: string;
}

export interface HomeAssistantEntityDto {
  entityId: string;
  state: string;
  attributes: Record<string, JsonValue>;
  lastChanged: string;
  lastUpdated: string;
}

// ---------------------------------------------------------------- SSH remotes

/** How the OpenSSH client authenticates. Password auth is intentionally not
 * supported: Polyth delegates authentication to the user's OpenSSH setup
 * (agent, default keys, ssh_config) or an explicit identity FILE PATH — no
 * secret material is ever stored or returned. */
export type SshAuthMode = "agent" | "identity-file";

export interface SshConnectionDto {
  id: string;
  name: string;
  /** Hostname, IP, or an ssh_config Host alias. */
  host: string;
  port?: number;
  user?: string;
  authMode: SshAuthMode;
  /** Private-key path on the LOCAL machine (never key content). */
  identityFile?: string;
  /** Per-harness configuration source on this host. Only exceptions are
   *  stored; a harness that is not listed uses `local`. */
  harnessConfig?: Record<string, SshHarnessConfigSource>;
  /** Per-harness placement on this host. Only exceptions are stored; a
   *  harness that is not listed runs on the `host`. */
  harnessPlacement?: Record<string, SshHarnessPlacement>;
  createdAt: number;
}

/** Where a harness runs for a project on an SSH host. `host` runs its CLI
 * there, on the host's own sign-in. `local` runs it on this machine, on this
 * machine's sign-in, and only its shell and file tools reach the host: nothing
 * has to be installed or signed in there. Honoured by backends that declare
 * `HarnessRemoteHostSupport.localPlacement`. */
export type SshHarnessPlacement = "host" | "local";

/** Where a harness on an SSH host takes its configuration from. `local`
 * layers this machine's non-secret configuration (models, providers, agents)
 * over the host's own at launch; `remote` uses only the host's own files.
 * Credentials stay on this machine, except that `local` Pi copies its API-key
 * credentials (never OAuth) to a private folder on a host whose own Pi
 * configuration offers no models. */
export type SshHarnessConfigSource = "local" | "remote";

export interface SshConnectionInput {
  name?: string;
  host?: string;
  port?: number;
  user?: string;
  authMode?: SshAuthMode;
  identityFile?: string;
  /** Replaces the stored exceptions; `local` entries are dropped. */
  harnessConfig?: Record<string, SshHarnessConfigSource>;
  /** Replaces the stored exceptions; `host` entries are dropped. */
  harnessPlacement?: Record<string, SshHarnessPlacement>;
}

/** One enabled harness as found on an SSH host. */
export interface SshRemoteHarnessDto {
  harnessId: string;
  name: string;
  /** Unknown until the host has been reached. */
  installed: boolean | "unknown";
  version?: string;
  /** Polyth can install it with the harness's own fixed installer. */
  installable: boolean;
  /** The exact installer command, shown before it runs. */
  installCommand?: string;
  /** Remote projects can run conversations on it. */
  sessions: boolean;
  configSource: SshHarnessConfigSource;
  /** Whether `local` configuration is actually forwarded for this harness. */
  localConfig: boolean;
  /** Where its conversations run for this connection's projects. */
  placement: SshHarnessPlacement;
  /** Whether the harness can run on this machine with its tools on the host. */
  localPlacement: boolean;
  setupUrl?: string;
  message?: string;
}

export interface SshRemoteHarnessesDto {
  connectionId: string;
  /** Present when the host was reached; absent for a configuration-only list. */
  checkedAt?: number;
  items: SshRemoteHarnessDto[];
  message?: string;
}

export type SshConnectionState = "connected" | "disconnected" | "unreachable" | "auth-failed";

export interface SshConnectionStatusDto {
  id: string;
  state: SshConnectionState;
  checkedAt: number;
  /** Round-trip time of the last real probe (test), not of mux checks. */
  latencyMs?: number;
  message?: string;
}

export interface SshBrowseEntryDto { name: string; path: string }
export interface SshBrowseDto {
  path: string;
  parent: string | null;
  home: string;
  entries: SshBrowseEntryDto[];
}

/** Generic transport to a machine reachable over an established connection.
 * Implemented by the SSH feature package and consumed by backend-opencode to
 * run the agent runtime ON the remote host — the transport itself knows
 * nothing about OpenCode. */
export interface RemoteProcessHandle {
  /** Combined stdout+stderr of the remote process, as it streams in. */
  onOutput(cb: (chunk: string) => void): Disposable;
  onExit(cb: (code: number | null) => void): Disposable;
  /** Input for an interactive remote process, when the host supports it.
   * Resolves only after the local transport accepts the write; rejects when
   * the process has exited or its input channel can no longer accept data. */
  write?(data: string): Promise<void>;
  /** Best-effort termination of the remote process. */
  kill(): Promise<void>;
}

export interface RemoteForwardHandle extends Disposable {
  localPort: number;
}

export interface RemoteReverseForwardHandle extends Disposable {
  remotePort: number;
}

export interface RemoteHost {
  /** Human-readable identity for error messages (e.g. "user@host"). */
  label: string;
  /** Run a command to completion (bounded output, POSIX sh on the far side). */
  exec(
    command: string,
    opts?: { timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<{ code: number; stdout: string; stderr: string }>;
  /** Start a long-lived remote process whose output can be observed. `stdin`
   * requests a raw non-TTY input pipe for programmatic secrets or protocols. */
  start(command: string, opts?: { interactive?: boolean; stdin?: "pipe" }): Promise<RemoteProcessHandle>;
  /** Local argv that runs `argv` on the host with separate raw (non-TTY)
   * stdin/stdout/stderr pipes. The caller spawns it under its own process
   * authority, so the local end has an owned lifecycle; closing it closes
   * the remote program's input. `env` values are visible in process lists on
   * both machines and must never carry secrets. */
  processCommand?(
    argv: readonly string[],
    opts?: { cwd?: string; env?: Readonly<Record<string, string>> },
  ): { command: string; args: string[] };
  /** Forward a fresh local port to `remotePort` on the remote loopback. */
  forward(remotePort: number): Promise<RemoteForwardHandle>;
  /** Expose a local loopback port on the remote loopback. Implementations may
   * allocate `remotePort` when it is omitted; an explicit port is used when a
   * transport must recreate the same endpoint after reconnecting. */
  reverseForward?(localPort: number, remotePort?: number): Promise<RemoteReverseForwardHandle>;
}

// ---------------------------------------------------------------- task trackers

export type TaskTrackerProvider = "jira" | "trello" | "linear";
export type TaskTrackerProviderMode = "live" | "demo";
export type TaskTrackerBoardType = "kanban" | "scrum" | "simple" | "unknown";
export type TaskTrackerStatusCategory = "todo" | "in_progress" | "done" | "unknown";

/** Where a provider's live credentials come from. `personal` is the calling
 *  member's own account, `connection` the Space-shared one; `none` means not
 *  connected. */
export type TaskTrackerProviderSource = "personal" | "connection" | "env" | "demo" | "none";

/** Public identity of a connected tracker account. Never carries credentials. */
export interface TaskTrackerAccountDto {
  name: string;
  email?: string;
  avatarUrl?: string;
  /** Jira site origin, e.g. `https://acme.atlassian.net`, or the Linear
   *  workspace, e.g. `https://linear.app/acme`. */
  site?: string;
}

export interface TaskTrackerProviderDto {
  provider: TaskTrackerProvider;
  /** Live uses configured credentials; demo is an in-memory credential-free sandbox. */
  mode: TaskTrackerProviderMode;
  configured: boolean;
  /** Environment-variable names only. Credential values are never returned. */
  requiredEnv: string[];
  /** False when the Space turned this provider off. Absent on older servers. */
  enabled?: boolean;
  source?: TaskTrackerProviderSource;
  account?: TaskTrackerAccountDto;
}

export interface TaskTrackerProjectDto {
  provider: TaskTrackerProvider;
  id: string;
  key: string;
  name: string;
  url?: string;
  avatarUrl?: string;
}

export interface TaskTrackerBoardDto {
  provider: TaskTrackerProvider;
  id: string;
  name: string;
  type: TaskTrackerBoardType;
  projectId?: string;
  projectKey?: string;
  url?: string;
}

export interface TaskTrackerStatusDto {
  id: string;
  name: string;
  category: TaskTrackerStatusCategory;
}

export interface TaskTrackerAttachmentDto {
  id: string;
  name: string;
  mimeType: string;
  size?: number;
  url?: string;
  thumbnailUrl?: string;
  createdAt?: string;
}

export interface TaskTrackerCommentDto {
  id: string;
  author: string;
  authorAvatarUrl?: string;
  text: string;
  createdAt?: string;
}

/** A tracker user as the tracker names them. `id` is the tracker's own
 *  account id (Jira accountId, Trello member id, Linear user id); it is empty
 *  only when the tracker returned a name alone. */
export interface TaskTrackerPersonDto {
  id: string;
  name: string;
  avatarUrl?: string;
}

/** Urgency on one scale for every tracker; `none` means not prioritized. */
export type TaskTrackerPriority = "urgent" | "high" | "medium" | "low" | "none";

export interface TaskTrackerPriorityDto {
  level: TaskTrackerPriority;
  /** The tracker's own name for it, e.g. Jira "Highest" or Linear "Urgent". */
  name: string;
}

/** The tracker account the board acts as. `own` is true when that account is
 *  the caller's: their personal connection, the shared one they connected
 *  themselves, or the demo sandbox. A board offers "assigned to me" only then. */
export interface TaskTrackerViewerDto {
  person: TaskTrackerPersonDto;
  own: boolean;
}

export interface TaskTrackerTaskDto {
  provider: TaskTrackerProvider;
  id: string;
  key: string;
  title: string;
  description: string;
  url?: string;
  boardId?: string;
  projectId?: string;
  projectKey?: string;
  status: TaskTrackerStatusDto;
  availableStatuses?: TaskTrackerStatusDto[];
  labels: string[];
  assignees: string[];
  /** The same people with their tracker ids and avatars, in the order of
   *  `assignees`. Absent on older servers. */
  assigneePeople?: TaskTrackerPersonDto[];
  /** Absent when the tracker has no priority field (Trello). */
  priority?: TaskTrackerPriorityDto;
  dueAt?: string;
  updatedAt?: string;
  attachments?: TaskTrackerAttachmentDto[];
  /** The attachment the tracker shows as the card cover (Trello). Boards
   *  without one lead with the first image. */
  coverAttachmentId?: string;
  comments?: TaskTrackerCommentDto[];
  /** Comment total when list responses omit the comments themselves. */
  commentCount?: number;
}

export interface TaskTrackerTaskQuery {
  boardId?: string;
  projectId?: string;
  limit?: number;
}

/** Durable task-link projection returned for one Polyth session. */
export interface TaskTrackerSessionTaskDto {
  provider: TaskTrackerProvider;
  taskId: string;
  taskKey: string;
  title: string;
  statusId: string;
  statusName: string;
  completed: boolean;
  selectedAtSeq: number;
  updatedAtSeq: number;
}

/** New tracker task. Jira needs a project (a board resolves to its project);
 *  Trello needs a board and files the card in its first open to-do list;
 *  Linear needs a team (a board names its team and, for a project board, the
 *  project). */
export interface TaskTrackerCreateTaskInput {
  projectId?: string;
  boardId?: string;
  title: string;
  description?: string;
}

/** An image file attached to a tracker task; `data` is base64 without a
 *  `data:` prefix. */
export interface TaskTrackerAttachmentInput {
  name: string;
  mimeType: string;
  data: string;
}

/** Attachment bytes read through the tracker's authenticated API. */
export interface TaskTrackerAttachmentContent {
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}

/** New tracker board. Jira needs a project and makes a kanban or scrum board
 *  (with its own project filter); Trello makes a board in the workspace, or a
 *  personal board when `projectId` is absent, with the default lists; Linear
 *  needs a team and makes a Linear project in it. */
export interface TaskTrackerCreateBoardInput {
  name: string;
  projectId?: string;
  /** Jira only; defaults to kanban. */
  type?: "kanban" | "scrum";
}

/** One kanban column in board order. Trello lists, Linear workflow states and
 *  sandbox columns hold one status whose id is the column id; a Jira column
 *  maps several workflow statuses. */
export interface TaskTrackerColumnDto {
  id: string;
  name: string;
  category: TaskTrackerStatusCategory;
  statusIds: string[];
}

export interface TaskTrackerBoardColumnsDto {
  columns: TaskTrackerColumnDto[];
  /** True when Polyth can add, rename, reorder and remove columns here. */
  editable: boolean;
  /** How removing a column ends: Trello archives a list with its cards; the
   *  sandbox deletes only an empty column. */
  removal?: "archive" | "delete-empty";
  /** Where the tracker manages columns when Polyth can't (Jira, Linear). */
  manageUrl?: string;
}

/** `position` is the zero-based index among the board's columns. */
export interface TaskTrackerColumnInput {
  name?: string;
  position?: number;
}

export interface TaskTrackerUpdateTaskInput {
  title?: string;
  description?: string;
}

export interface TaskTrackerService {
  providers(): TaskTrackerProviderDto[];
  listProjects(provider: TaskTrackerProvider): Promise<TaskTrackerProjectDto[]>;
  listBoards(provider: TaskTrackerProvider, projectId?: string): Promise<TaskTrackerBoardDto[]>;
  listTasks(provider: TaskTrackerProvider, query: TaskTrackerTaskQuery): Promise<TaskTrackerTaskDto[]>;
  getTask(provider: TaskTrackerProvider, taskId: string): Promise<TaskTrackerTaskDto>;
  updateStatus(
    provider: TaskTrackerProvider,
    taskId: string,
    statusId: string,
  ): Promise<TaskTrackerTaskDto>;
  /** Optional for older implementations; updates title and/or description. */
  updateTask?(
    provider: TaskTrackerProvider,
    taskId: string,
    input: TaskTrackerUpdateTaskInput,
  ): Promise<TaskTrackerTaskDto>;
  /** Optional for older implementations; absent means creation is unsupported. */
  createTask?(provider: TaskTrackerProvider, input: TaskTrackerCreateTaskInput): Promise<TaskTrackerTaskDto>;
  /** Optional for older implementations; absent means board creation is unsupported. */
  createBoard?(provider: TaskTrackerProvider, input: TaskTrackerCreateBoardInput): Promise<TaskTrackerBoardDto>;
  /** Optional for older implementations; plain-text comment on the task. */
  addComment?(provider: TaskTrackerProvider, taskId: string, text: string): Promise<void>;
  /** Optional for older implementations; uploads image files to the task. */
  addAttachments?(provider: TaskTrackerProvider, taskId: string, files: TaskTrackerAttachmentInput[]): Promise<void>;
  /** Optional; absent means attachment previews link straight to the tracker. */
  attachmentContent?(
    provider: TaskTrackerProvider,
    taskId: string,
    attachmentId: string,
    preview: boolean,
  ): Promise<TaskTrackerAttachmentContent>;
  /** Optional for older implementations; absent means the board's columns
   *  are only known from its tasks' statuses. */
  listColumns?(provider: TaskTrackerProvider, boardId: string): Promise<TaskTrackerBoardColumnsDto>;
  createColumn?(provider: TaskTrackerProvider, boardId: string, input: TaskTrackerColumnInput): Promise<TaskTrackerColumnDto>;
  updateColumn?(
    provider: TaskTrackerProvider,
    boardId: string,
    columnId: string,
    input: TaskTrackerColumnInput,
  ): Promise<TaskTrackerColumnDto>;
  removeColumn?(provider: TaskTrackerProvider, boardId: string, columnId: string): Promise<void>;
  /** Moves a task into a board column (a Jira workflow transition into one
   *  of the column's statuses). */
  moveTask?(
    provider: TaskTrackerProvider,
    taskId: string,
    boardId: string,
    columnId: string,
  ): Promise<TaskTrackerTaskDto>;
  /** Archives a task: Trello closes the card, Jira archives the issue (Jira
   *  Premium/Enterprise), Linear archives the issue. All can be restored in
   *  the tracker. */
  archiveTask?(provider: TaskTrackerProvider, taskId: string): Promise<void>;
  /** Deletes a task in the tracker (Linear moves it to its trash for 30 days). */
  deleteTask?(provider: TaskTrackerProvider, taskId: string): Promise<void>;
  /** Optional; the account the board acts as, so it can offer "assigned to
   *  me". Absent on older implementations. */
  currentUser?(provider: TaskTrackerProvider): Promise<TaskTrackerViewerDto>;
}

export interface TaskSelectedData {
  provider: TaskTrackerProvider;
  taskId: string;
  taskKey: string;
  title: string;
  url?: string;
  statusId: string;
  statusName: string;
}

export interface TaskStatusChangedData extends TaskSelectedData {
  previousStatusId: string;
  previousStatusName: string;
}

export interface TaskCompletedData extends TaskSelectedData {}

// ---------------------------------------------------------------- UI contributions (host + client shared shapes)

/** Canonical slot vocabulary — the runtime list backs `UiSlot` so the
 *  server-managed manifest boundary can reject unknown slot names. */
export const UI_SLOTS = [
  "app.nav", "app.header.actions", "app.window.controls", "session.header.actions", "session.header.status", "session.list.badges",
  // Back from the open chat to the package page that owns it (an agent's
  // session goes back to its agent). Context: sessionId and presentation
  // ("bar" before the desktop title, "island" beside the phone menu). Render
  // the host `SessionBackButton` or nothing; the host itself draws Back to
  // where a link opened the chat from, and a delegated child's Back to its
  // parent, and then mounts no contribution.
  "session.header.back",
  // A sign at the top inline-end corner of the open chat, for a package page
  // about that chat (`PageDefinition.chat`). Context: sessionId and
  // presentation ("corner" over the transcript, "island" among the phone
  // header's actions). Render one large `IconButton` or nothing; the chat
  // keeps its pinned message clear of it.
  "session.header.corner",
  "sidebar.footer",
  // `composer.voice`: the mic of a composer with one field, beside its Send.
  "composer.leading", "composer.execution", "composer.trailing", "composer.voice", "modelPicker.header", "contextRail.tabs",
  // Settings → Source control: the person's own hosting accounts, the Space
  // admin's shared ones, and provider facts about the active project.
  "settings.pages", "settings.footer", "settings.integrations", "settings.integrations.space", "settings.integrations.project", "commandPalette.commands",
  "git.repository.identity", "git.repository.identity.provider", "git.change-request.create", "project.repository.options",
  // Actions on the page a browser surface shows, drawn in its toolbar.
  // Context: projectId, sessionId (null for an unsaved chat), `page` (a
  // `WebPageHandle` from @polyth/web-sdk) and `compact` (icons only).
  "browser.page.actions",
  // Actions on the file an editor pane shows, drawn in its toolbar. Context: a
  // `FileActionsContext` from @polyth/web-sdk.
  "files.file.actions",
  // Widget definitions enter through the catalog/settings seams. The six
  // workspace slots are first-class placement targets alongside panel and
  // toolbar slots, rather than a canvas-only parallel vocabulary.
  "widget.catalog", "widget.settings", "workspace.canvas",
  "workspace.header", "workspace.left", "workspace.main",
  "workspace.right", "workspace.bottom", "workspace.floating",
  // focused slots: seams instead of mega-component imports
  "workspace.main.tabs", "workspace.right.tabs",
  // Widget-areas (WA1): every shell region the layout engine can host widgets
  // in is a named area. `workspace.rail` is the right icon rail (replaces the
  // capability-tier rails); the header/sidebar/composer rows are fine-grained
  // toolbars the Widget Library can target directly.
  "app.header.leading", "app.header.center", "workspace.rail",
  "sidebar.toolbar", "composer.meta", "composer.pending",
  // The navigator's Project rail: launchers and icon widgets under the
  // project icons, a draggable rail like the top and right ones.
  "sidebar.rail",
  // Package details inside the composer context-pie card (cache warmth, ...).
  "composer.context.details",
  // One line under the card's total when nothing says what fills the context.
  "composer.context.share",
  // Headless next-prompt sources. An agent composer mounts every contribution
  // for as long as it shows a session, whatever the person placed on its rail;
  // a contribution draws nothing and offers through
  // `context.composerDraft.offerSuggestion` (the host's one suggestion chip).
  "composer.suggestion",
  // Headless draft-completion sources. Every composer mounts each
  // contribution for as long as it is on screen, a new chat's and a people
  // conversation's included; a contribution draws nothing and offers through
  // `context.composerDraft.offerCompletion` (the field's one inline
  // continuation).
  "composer.completion",
  // Package indicators that belong to the selected route: the quiet row above
  // the editor, immediately after the model and effort chips. Context carries
  // the effective model/harness (see docs/dev/ui.md §4.1), so a contribution
  // can speak about the route without reaching into the shell store.
  "composer.config",
  // The opt-in status bar along the bottom of the workspace column. Each end
  // is its own area so a mini-widget can sit on either side of the bar.
  "app.statusbar.leading", "app.statusbar.trailing",
  // project creation sources beyond the local folder picker (e.g. SSH remotes)
  "project.create.options",
  "session.timeline.before", "session.timeline.event", "session.timeline.after", "session.composer.before",
  // Package notes inside one pending approval request of the permission card,
  // just above its decisions (for example a judge's verdict). Context:
  // sessionId (the chat showing the card), requestId, and sourceSessionId for
  // a delegated child's mirrored request. A contribution renders nothing when
  // it has nothing to say about that request. A note that extends the card's
  // policy action also gets policyLevel (the level that action turns on, null
  // when the card offers none) and addPolicyEffect(effect) => remove.
  "session.permission.notes",
  // The permission card of one chosen session, for a page that shows that
  // session's requests outside its timeline (an agent's conversation). Context:
  // sessionId, and requestIds the page knows are open. Renders nothing when no
  // request needs a person.
  "session.permission.requests",
  // The credential form of one chosen session, for the same pages: the vault's
  // own protected form, so a value never passes through the page. Context:
  // sessionId, and requestIds to show only those (all open ones without it).
  // Renders nothing when no form is open.
  "session.secret.requests",
  "settings.harness.detail",
  "settings.packages.content",
  "session.footer",
  "settings.users.invite.notice",
  // Settings → Users → Add user: more ways for the new person to reach this
  // server than its web address (the Polyth app over Polyth Link). Data only:
  // `meta.inviteMethod` (InviteMethodSlotMeta in @polyth/web-sdk); the flow
  // lists each as a choice and never mounts `render`.
  "settings.users.invite.methods",
  // Settings → Spaces: a section below this server's Spaces (Polyth Link: the
  // other servers joined, and joining one). Mounted with `{ settingsTarget }`;
  // `meta.joinsServers: true` says it handles the page's `join` target
  // (joining another server lives on this page, not in the Space menus).
  "settings.spaces.sections",
  // Settings → Voice: another package's part of the one Voice destination
  // (voice mode adds Conversation). `meta.sectionId` and `meta.label` name the
  // part. Every contribution is mounted for every part, so it draws only when
  // `context.sectionId` is its own: with `{ part: "line", sectionId, open }`
  // its line on the landing, with `{ part: "page", sectionId, settingsTarget }`
  // its own page.
  "settings.voice.sections",
  // Fresh-session widgets (starters, recents, or a plugin replacement). This
  // is deliberately a slot rather than a SessionHero import: idle-screen
  // information density is user-configurable and plugins can replace it.
  "session.empty.widgets",
  "session.message.actions",
  // Tabs beside the prompt list in the chat's bookmark popover. Described by
  // `meta.promptTab` (PromptTabSlotMeta in @polyth/web-sdk). A tab with content
  // for the chat also fills the icon and shows it though its setting is off.
  "session.prompt.tabs",
  // Actions on a transcript selection, beside Quote and Copy in the floating
  // toolbar and the touch strip. Data only: `meta.selectionAction`
  // (SelectionActionSlotMeta in @polyth/web-sdk); the host draws the buttons.
  "session.selection.actions",
  // Actions in a rendered code fence's header, beside Copy. Context:
  // CodeBlockActionSlotContext (@polyth/web-sdk): sessionId?, lang, text,
  // streaming. Mounted only for completed blocks; `meta.codeAction.languages`
  // (CodeBlockActionSlotMeta) limits it to those fence languages.
  "session.code.actions",
  // What a package can do with the work another chat holds, offered where a
  // page asks the person to act on that chat (an agent's "Needs you"). Data
  // only: `meta.workActions` (SessionWorkActionsSlotMeta in @polyth/web-sdk);
  // the page draws the buttons.
  "session.work.actions",
  "sidebar.project.actions", "sidebar.session.actions",
  // Rows of a chat menu's one **Move to** list (folder, checkout, isolated
  // workspace), drawn after the host's own Project… row. The list already says
  // "Move to", so a row names only the destination ("Folder…"). Every host of
  // `sidebar.session.actions` hosts this slot too. Context: sessionId, status,
  // closeMenu().
  "sidebar.session.move",
  // A chat dropped on another checkout of its own project in the navigator.
  // The host mounts it only while that drop waits for its confirmation, which
  // the contribution renders. Context: sessionId, projectId, target
  // ({ worktreePath } | { main: true }), onClose().
  "session.checkout.move",
  // Package actions for the sessions selected in the navigator, rendered as
  // menu items in the selection bar's menu. Context: sessionIds (string[]),
  // closeMenu(), done() — ends the selection and refreshes the lists — and
  // report(operation, succeeded, failed: {id, code}[]) — announces the result.
  "sidebar.sessions.bulk.actions",
  // Package rows at the top of a project's session list, above pinned chats
  // (for example agents). Context: projectId, activeSessionId, onNavigate?.
  // `meta.navigatorSection` (NavigatorSectionSlotMeta in @polyth/web-sdk)
  // makes it hideable and lets it unfold from its capability's action row;
  // with `navigatorTop` the person can draw it once, for every project, at the
  // top of the navigator (`placement: "navigator"`, `scope: "all"`).
  "sidebar.project.leading",
  // Buttons right beside a project's New chat in the navigator (the desktop
  // and phone project rows). Context:
  // ProjectCreateSlotContext in @polyth/web-sdk (projectId, surface, openList).
  "sidebar.project.create",
  // Trailing actions on a container heading in a project's session list
  // (`sessions.registerContainers` in @polyth/web-sdk, for example a folder's
  // New chat and ⋯). Context: ContainerActionsSlotContext in @polyth/web-sdk.
  "sidebar.container.actions",
  // Package-owned floating layers over the whole shell, mounted once (for
  // example transient result cards). A contribution renders nothing until it
  // has something to show and positions itself.
  "app.layers",
  // Language smarts for the code editor (completions, hover, problems). Each
  // contribution's `meta.provider` is a data-only EditorIntelligenceProvider
  // (packages/editor/widgets/intelligence.ts); the editor owns CodeMirror.
  "editor.intelligence",
  "workStatus.sections", // deprecated compatibility id; the retired WorkStatus host is no longer mounted
] as const;

export type UiSlot = (typeof UI_SLOTS)[number];

export function isUiSlot(value: string): value is UiSlot {
  return (UI_SLOTS as readonly string[]).includes(value);
}

/** Canonical locale vocabulary — every message catalog covers all of these. */
export const LOCALES = [
  "uk", "en", "de", "fr", "pl", "pt-BR", "it", "es", "zh-CN", "bg", "ar", "pt",
] as const;

export type Locale = (typeof LOCALES)[number];

/** Per-locale message catalogs a package contributes; the web app merges the
 *  bundles from every package into one catalog per locale. English is the
 *  canonical key set — `K` is derived from a package's `en` catalog so a
 *  missing or extra key in any locale fails the typecheck. */
export type LocaleBundle<K extends string = string> = Record<Locale, Record<K, string>>;

export type WidgetKind = "widget" | "mini-widget";
export type WidgetAudience = "simple" | "standard" | "power";
export type WidgetScope = "global" | "workspace" | "plugin";
export type PanelItemSize = "compact" | "standard" | "wide" | "large";

export interface WidgetSize {
  w: number;
  h: number;
}

/** Serializable half of a plugin-owned widget. The client pairs `module` with
 * an allowlisted renderer. A plugin may declare zero, one, or many of these.
 * Full widgets and toolbar/panel actions share this contribution shape; `kind`
 * only controls host sizing/chrome. */
export interface WidgetContributionDescriptor {
  id: string;
  module: string;
  title: string;
  description: string;
  kind: WidgetKind;
  defaultSlot: UiSlot;
  supportedSlots: UiSlot[];
  order?: number;
  category?: string;
  capabilities?: string[];
  /** Preferred size for a newly added widget. It is guidance, not a resize
   * constraint: users may shrink the widget below this size afterward. */
  recommendedSize?: WidgetSize;
  defaultSize?: WidgetSize;
  minSize?: WidgetSize;
  maxSize?: WidgetSize;
  audience?: WidgetAudience;
  showIn?: WidgetAudience[];
  scope?: WidgetScope;
  resizable?: boolean;
  duplicatable?: boolean;
  recommended?: boolean;
  defaultVisible?: boolean;
  panelSizes?: PanelItemSize[];
  panelDefaultSize?: PanelItemSize;
  /** Where a fresh phone Workspace shows this widget among the summary
   *  widgets under its launchers, per project kind: lower ranks first, ties by
   *  widget id. A kind not listed does not show it by default. */
  panelDefaultRanks?: Partial<Record<ProjectKind, number>>;
  panelTitle?: string;
  /** JSON Schema-shaped, browser-visible per-instance settings metadata. */
  settingsSchema?: JsonObject;
}

export interface UiSlotItem {
  id: string;
  slot: UiSlot;
  order?: number;
  module: string;             // lazy client module key resolved by the shell
  props?: JsonObject;
  requiresCapabilities?: string[];
  platforms?: Array<"web" | "desktop" | "vscode" | "mobile">;
}

export interface UiContributionRegistry {
  addSlot(item: UiSlotItem): Disposable;
  list(slot: UiSlot): UiSlotItem[];
}

// ---------------------------------------------------------------- plugin runtime

export type TrustClass = "ui-only" | "pure" | "workspace" | "network" | "device" | "privileged" | "credentialed";

export interface PluginManifest {
  id: string;
  version: string;
  trust: TrustClass;
  provides?: string[];        // capability ids
  requires?: string[];
  optionalRequires?: string[];
  /** Optional UI surface. Omitted/empty means this plugin has no widgets. */
  widgets?: WidgetContributionDescriptor[];
}

export interface PluginContext {
  provide<T>(key: CapabilityKey<T>, value: T, priority?: number): Disposable;
  inject<T>(key: CapabilityKey<T>): T;                     // throws if missing
  optional<T>(key: CapabilityKey<T>): T | undefined;
  on(event: string, cb: (payload: never) => void): Disposable;
  emit(event: string, payload: JsonObject): void;
  waterfall<T>(event: string, value: T): Promise<T>;       // serial reduce through listeners
  effect(disposer: () => void | Promise<void>): void;      // owned by plugin scope
  contribute(item: UiSlotItem): Disposable;
  config<T = JsonObject>(): T;
  scope(
    id: string,
    opts?: { config?: JsonObject; capabilities?: Array<CapabilityKey<unknown>> },
  ): PluginContext;                                        // child scope
  log(level: "debug" | "info" | "warn" | "error", msg: string, data?: JsonObject): void;
}

export interface Plugin<TConfig = JsonObject> {
  manifest: PluginManifest;
  setup(ctx: PluginContext, config: TConfig): void | Promise<void>;
}

// ---------------------------------------------------------------- terminal (M3)

export interface TerminalWorkspace {
  kind: "composite";
  revision: number;
  repositoryIds: readonly string[];
}

export interface TerminalCreateInput {
  projectId: string;
  repositoryId?: string;
  /** Trusted terminal-owner metadata, derived from the authorized session. */
  workspace?: TerminalWorkspace;
  /** override cwd; defaults to the project path (UI passes a session's worktreePath here) */
  cwd?: string;
  /** command to run; omitted = interactive shell */
  cmd?: string;
  /** when set, terminal/created|closed events are appended to this session's log */
  sessionId?: string;
  cols?: number;
  rows?: number;
}

export interface TerminalInfo {
  id: string;
  title: string;
  cwd: string;
  projectId: string;
  sessionId?: string;
  repositoryId?: string;
  workspace?: TerminalWorkspace;
  createdAt: number;
  running: boolean;
  /** Set once the process has exited (exited-but-not-closed terminals stay listed). */
  exitCode?: number | null;
  /** A harness install/sign-in terminal. It belongs to the machine, not to a
   *  chat or repository, so every Terminal view of its project shows it. */
  purpose?: "harness-setup";
}

export interface TerminalCreatedData {
  terminalId: string;
  projectId: string;
  cwd: string;
  cmd?: string;
}

export interface TerminalClosedData {
  terminalId: string;
  projectId: string;
  exitCode: number | null;
}

// ================================================================ extension contracts
// All additions below are optional/additive: old event logs, JSON stores and
// clients keep working; unknown events stay ignorable.

// ---------------------------------------------------------------- delivery & queue

/** How a message reaches a chat whose turn is running. `notice` is for the
 *  server's own automatic wakes (never read from HTTP): it joins the running
 *  turn at its next step (`SessionService.takeNotices`), waits in the queue
 *  while it cannot, and never interrupts. Notices still waiting when the chat
 *  is free run as one turn. */
export type DeliveryMode = "normal" | "steer" | "queue" | "interrupt" | "notice";

export interface QueueItemDto {
  id: string;
  sessionId: string;
  position: number;
  text: string;
  delivery: DeliveryMode;
  createdAt: number;
  /** Preserved across queueing so deferred sends keep their attachments. */
  attachments?: AttachmentRef[];
  /** Preserved so a deferred native command cannot degrade into prompt text. */
  command?: { id: string; args?: string };
  /** Preserve retry/regeneration presentation semantics through deferred delivery. */
  hiddenUserMessage?: boolean;
  /** Preserve the chat presentation of a prompt whose model text differs
   * (`UserTurnInput.displayText`); an empty string keeps it out of view. */
  displayText?: string;
  /** Preserve the validated per-turn memory narrowing while queued. */
  memory?: MemoryNarrowing;
  /** A fenced prior-epoch admission is a draft for explicit review, never dispatchable. */
  heldForReview?: boolean;
  /** Who queued it; dispatch admits the turn as this person. */
  author?: SessionPerson;
}

export interface QueueEnqueuedData { queueId: string; text: string; delivery: string; hiddenUserMessage?: boolean; displayText?: string; memory?: MemoryNarrowing; author?: SessionPerson }
export interface QueueDispatchedData { queueId: string }
export interface QueueEditedData { queueId: string; text: string }
export interface QueueReorderedData { ids: string[] }
export interface QueueRemovedData { queueId: string }
/** `queueIds`: queued notices that joined the running turn; like every notice
 *  they are model-visible only. */
export interface DeliverySteeredData { text: string; hiddenUserMessage?: boolean; queueIds?: string[] }
export interface DeliveryFallbackQueuedData { queueId: string; reason: string }

export interface SendResult {
  turnId?: string;
  queueId?: string;
  queued?: boolean;
  /** The running turn was asked to stop so this queued message runs next
   *  (an interrupt, or a steer the runtime could only honour by stopping). */
  interrupting?: boolean;
}

export interface ShellTurnResult {
  callId: string;
  status: "pending" | "completed" | "rejected";
  requestId?: string;
}

// ---------------------------------------------------------------- editor & files

export interface EditorLocation { path: string; startLine?: number; endLine?: number; column?: number }

export interface FileStatDto {
  path: string;
  kind: "file" | "dir";
  size: number;
  mime?: string;
  revision?: string;
}

export type FileRenderKind = "text" | "markdown" | "html" | "json" | "binary";

// ---------------------------------------------------------------- tasks & subagents

export type TaskItemStatus = "pending" | "active" | "done" | "failed";
export interface TaskSnapshotData {
  listId: string;
  revision: number;
  items: Array<{ id: string; text: string; status: TaskItemStatus }>;
}
export interface SubagentSnapshotData {
  revision: number;
  agents: Array<{ sessionId: string; label: string; status: string; currentTask?: string }>;
}

// ---------------------------------------------------------------- agent profiles

export interface AgentProfile {
  id: string;
  name: string;
  /** Absent means a legacy profile whose origin is not known. */
  harnessId?: string;
  providerID: string;
  modelID: string;
  agent?: string;
  mode?: string;
  thinking?: string;
  features: Record<string, boolean>;
  notes?: string;
  icon?: string;
  color?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}
export interface AgentProfileSeed { harnessId?: string; providerID: string; modelID: string; name?: string }
export interface AgentProfileRepair { field: string; from: string; to: string; reason: string }

// ---------------------------------------------------------------- system info

export interface SystemInfoDto {
  version: string;
  applicationUrl: string;
  tunnelUrl: string | null;
  dataDirLabel: string;
  capabilities: string[];
  /** What keeping a person apart (`AccountLimits.separated`) means on this
   *  server: `files` when their agents and terminals run in a file sandbox,
   *  `identity` when only their Git/GitHub/SSH identity moves (§14.7). Absent
   *  from an older server: treat as `identity`. */
  peopleSeparation?: "files" | "identity";
}

/** One downloadable installer asset of the latest published release. */
export interface ReleaseDownloadDto {
  platform: "windows" | "macos" | "linux" | "android";
  arch: "x64" | "arm64" | null;
  label: string;
  url: string;
  size: number | null;
}

/** Latest release resolved server-side from the configured GitHub repository.
 * `enabled` is false when `POLYTH_UPDATE_REPOSITORY` is unset, so the web build
 * hides the download section instead of rendering a broken link; `error` is a
 * plain reason when the repository is configured but the lookup failed. */
export interface ReleaseDownloadsDto {
  enabled: boolean;
  release: {
    version: string;
    releaseUrl: string;
    publishedAt: string;
    downloads: ReleaseDownloadDto[];
  } | null;
  error: string | null;
  /** Set when that release is newer than this server: the command that updates
   *  it, for how it was installed (`polyth update`, Homebrew, Docker, a
   *  checkout). Absent from older servers. */
  update?: { version: string; command: string } | null;
}

/** `GET`/`PUT /api/system/auto-update`: a server that installs its own
 *  updates (a packaged npm or Homebrew install, or a source checkout through a
 *  package's driver) and restarts through its service once no chat is
 *  working. Absent (404) on older servers. */
export interface ServerAutoUpdateDto {
  /** How this server updates (its package manager, or `checkout`: git);
   *  null when it cannot. */
  install: "npm" | "homebrew" | "checkout" | null;
  /** Why this server cannot update itself, when it cannot. */
  unavailable: string | null;
  enabled: boolean;
  /** The caller may turn it on or off (the instance owner). */
  canChange: boolean;
  /** `waiting`: a newer release is ready to install or restart into once no
   *  chat is working. */
  phase: "off" | "idle" | "checking" | "waiting" | "installing" | "restarting";
  /** The newer release the last check found. */
  available: string | null;
  /** Chats working now, while `phase` is `waiting`. */
  busy: number;
  checkedAt: number | null;
  /** The last update attempt, kept across the restart it caused. */
  last: { at: number; from: string; to: string; ok: boolean; message: string } | null;
  /** Where updates come from (`origin/devel`), for the instance owner.
   *  Absent from older servers. */
  source?: string | null;
  /** Why the last check could not offer an update (local changes, a
   *  diverged branch); details for the instance owner only. Absent from
   *  older servers. */
  problem?: string | null;
}

const RELEASE_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Polyth release order: numbers first, then a stable release above its own
 *  prerelease (`1.2.357` > `1.2.357-nightly` > `1.2.356`). Null when either is
 *  not a release version. */
export function compareReleaseVersions(a: string, b: string): number | null {
  const left = RELEASE_VERSION.exec(a);
  const right = RELEASE_VERSION.exec(b);
  if (!left || !right) return null;
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff !== 0) return Math.sign(diff);
  }
  if (left[4] === right[4]) return 0;
  if (!left[4]) return 1;
  if (!right[4]) return -1;
  return left[4] < right[4] ? -1 : 1;
}

/** Server-persisted client preferences (Appearance, chat, notifications, and
 * registered feature UI adapters). The web client owns the opaque schema.
 * Revision increments on each accepted write; clients use it to reject stale
 * writes and merge pending local edits after a conflict. */
export interface ClientSettingsDto {
  revision: number;
  updatedAt: number;
  settings: Record<string, unknown>;
}

// ---------------------------------------------------------------- folders & labels

export interface SessionFolderDto {
  id: string;
  projectId: string;
  parentId?: string;
  name: string;
  /** Optional short description of what the folder holds (agents read it
   * beside the name; the name stays the main cue). At most
   * SESSION_FOLDER_NOTE_MAX characters; absent when empty. */
  note?: string;
  position: number;
  revision: number;
}

/** Longest `SessionFolderDto.note`, in characters. */
export const SESSION_FOLDER_NOTE_MAX = 500;

/** Longest `SessionSummaryQuery.folderId` a summaries read accepts. */
export const SESSION_FOLDER_ID_MAX = 128;

export interface WorkspaceLabel {
  id: string;
  name: string;
  color: string;
  position: number;
  revision: number;
}

export interface BulkSessionResult {
  succeeded: string[];
  failed: Array<{ id: string; code: string }>;
}

// ---------------------------------------------------------------- pane surfaces

export interface WorkspaceSurface {
  id: string;
  title: string;
  icon: string;
  placement: "main" | "right" | "either";
  singleton: boolean;
  keepAlive?: boolean;
  module: string;
  requiresCapabilities?: string[];
}

export interface PaneTabState {
  instanceId: string;
  surfaceId: string;
  resource?: string;
  title?: string;
  dirty?: boolean;
}

// ---------------------------------------------------------------- schedule cadence

export type ScheduleCadence =
  | { kind: "at"; at: number }
  | { kind: "every"; everyMinutes: number }
  | { kind: "cron"; expression: string; timeZone: string };

export interface ScheduleTarget {
  mode: "existing-session" | "new-session-per-run" | "dedicated-session";
  sessionId?: string;
  worktreePolicy?: "project-root" | "fresh-worktree";
}

export type ScheduleOverlapPolicy = "skip" | "queue" | "parallel";

export interface ScheduleRunDto {
  runId: string;
  taskId: string;
  startedAt: number;
  finishedAt?: number;
  status: "running" | "completed" | "failed" | "skipped";
  error?: string;
  sessionId?: string;
}

// ---------------------------------------------------------------- knowledge

export type KnowledgeKind = "note" | "spec" | "plan" | "memory";
export interface KnowledgeItem {
  id: string;
  projectId: string;
  kind: KnowledgeKind;
  title: string;
  body: string;
  tags: string[];
  source: "user" | "agent" | "import";
  sourceSessionId?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}
export interface KnowledgeAttachedData {
  knowledgeId: string;
  revision: number;
  title: string;
  body: string;
  digest: string;
}

// ---------------------------------------------------------------- spec-driven tracks

export type TrackStatus = "draft" | "running" | "blocked" | "completed";
export type TrackStepStatus = "pending" | "running" | "failed" | "completed";

export interface TrackTestResult {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  truncated: boolean;
  /** Bounded tail of the test output. */
  output: string;
  completedAt: number;
}

export interface TrackStepDto {
  id: string;
  title: string;
  prompt: string;
  testCommand: string;
  commitMessage?: string;
  status: TrackStepStatus;
  sessionId?: string;
  scheduleTaskId?: string;
  startedAt?: number;
  completedAt?: number;
  commitSha?: string;
  test?: TrackTestResult;
  error?: string;
}

export interface TrackDto {
  id: string;
  projectId: string;
  title: string;
  status: TrackStatus;
  specKnowledgeId: string;
  planKnowledgeId: string;
  planRevision: number;
  steps: TrackStepDto[];
  currentStep: number;
  sessionId?: string;
  budgetTokens?: number;
  maxContinuations?: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface TrackStepInput {
  title: string;
  prompt?: string;
  testCommand: string;
  commitMessage?: string;
}

export interface TrackCreateInput {
  projectId: string;
  title: string;
  spec: string;
  steps: TrackStepInput[];
  budgetTokens?: number;
  maxContinuations?: number;
}

// ---------------------------------------------------------------- quotas

export interface QuotaWindow {
  id: string;
  label: string;
  used: number;
  limit: number;
  unit: "tokens" | "requests" | "currency" | "percent";
  resetsAt?: number;
  periodMs?: number;
}

export interface QuotaSnapshot {
  providerId: string;
  accountLabel?: string;
  windows: QuotaWindow[];
  fetchedAt: number;
  stale: boolean;
  error?: { code: string; message: string };
}

export interface QuotaPace {
  usageFraction: number;
  timeFraction: number;
  pace: "under" | "on-track" | "over";
  predictedAtReset?: number;
  exhaustsAt?: number;
}

// ---------------------------------------------------------------- review & walkthrough

export interface ReviewFinding {
  severity: "critical" | "high" | "medium" | "low";
  path?: string;
  line?: number;
  body: string;
  confidence: number;
}
export interface ReviewAssessment {
  summary: string;
  findings: ReviewFinding[];
  riskScore: 1 | 2 | 3 | 4 | 5;
  confidenceScore: 1 | 2 | 3 | 4 | 5;
}

export type WalkthroughSource =
  | { kind: "working-tree"; projectId: string }
  | { kind: "range"; projectId: string; base: string; head: string }
  | { kind: "pull-request"; projectId: string; number: number };

export interface GeneratedWalkthroughStop {
  id: string;
  path: string;
  hunkDigest: string;
  diff: string;
  explanation: string;
}
export interface GeneratedWalkthroughStage {
  id: string;
  title: string;
  explanation: string;
  stops: GeneratedWalkthroughStop[];
}
export interface GeneratedWalkthroughDto {
  id: string;
  source: WalkthroughSource;
  sourceDigest: string;
  status: "queued" | "running" | "ready" | "failed";
  stages: GeneratedWalkthroughStage[];
  error?: string;
  createdAt: number;
}

export type CheckStatus =
  | "queued" | "in_progress" | "success" | "failure" | "cancelled"
  | "skipped" | "neutral" | "timed_out" | "action_required";
export interface PrCheck {
  id: string;
  name: string;
  workflow?: string;
  status: CheckStatus;
  startedAt?: string;
  completedAt?: string;
  url?: string;
  summary?: string;
}

export interface ReviewFlowState {
  id: string;
  sessionId: string;
  status: "idle" | "implementing" | "awaiting-review" | "reviewing" | "passed" | "changes-requested" | "failed" | "paused" | "stopped";
  iteration: number;
  maxIterations: number;
  baseDigest: string;
  latestReviewId?: string;
  stoppedReason?: string;
}

// ---------------------------------------------------------------- MCP & plugins

export type McpTransport =
  | { kind: "stdio"; command: string; args: string[]; envKeys: string[] }
  | { kind: "http"; url: string; headersSecretRefs: string[] };

export type McpStatus = "disabled" | "starting" | "connected" | "error";

export interface McpServerDto {
  id: string;
  name: string;
  transport: McpTransport;
  enabled: boolean;
  status: McpStatus;
  lastError?: string;
  revision: number;
}

/** One entry in OpenCode's `plugin` config array. Tuple entries carry the
 * plugin's JSON-serializable options without exposing Polyth's managed-plugin
 * installation surface. */
export type OpenCodePluginConfigEntry = string | [string, JsonObject];

export interface OpenCodePluginEntryDto {
  spec: string;
  options?: JsonObject;
}

/** Pure paste-parser result used by the settings preview. */
export interface OpenCodePluginPreviewDto {
  entries: OpenCodePluginEntryDto[];
  errors: string[];
  /** Top-level config keys intentionally not imported in this v1 flow. */
  ignoredKeys: string[];
}

export interface OpenCodePluginListResponseDto {
  plugins: OpenCodePluginEntryDto[];
}

export interface OpenCodePluginImportRequestDto {
  plugins: OpenCodePluginConfigEntry[];
}

export interface OpenCodePluginImportResponseDto extends OpenCodePluginListResponseDto {
  imported: string[];
  pendingRestart: true;
}

export interface OpenCodePluginRemoveResponseDto extends OpenCodePluginListResponseDto {
  removed: boolean;
  pendingRestart: boolean;
}

export type OpenCodePendingChangeKind =
  | "agent"
  | "behavior"
  | "mcp"
  | "plugins"
  | "provider-visibility"
  | "provider-config"
  | "runtime-capabilities";

export interface OpenCodePendingChangeDto {
  id: string;
  kind: OpenCodePendingChangeKind;
  label: string;
}

/** Space-owned retention of unused managed OpenCode workspaces. Active
 * sessions and uncertain execution are protected regardless of this policy. */
export interface OpenCodeRuntimePolicyDto {
  mode: "default" | "keep-warm" | "off";
  /** Used by keep-warm; Default retains the ten-minute lifecycle policy. */
  idleTtlMinutes: number;
  /** Budget for unused workspaces in this Space, excluding protected work. */
  maxWarmWorkspaces: number;
}

export interface OpenCodeRuntimePolicyStateDto {
  revision: number;
  settings: OpenCodeRuntimePolicyDto;
}

export const DEFAULT_OPENCODE_RUNTIME_POLICY: Readonly<OpenCodeRuntimePolicyDto> = Object.freeze({
  mode: "default",
  idleTtlMinutes: 60,
  maxWarmWorkspaces: 2,
});

export interface OpenCodePendingResponseDto {
  changes: OpenCodePendingChangeDto[];
  count: number;
}

export interface OpenCodeApplyRestartResponseDto {
  applied: number;
  restarted: number;
}

// ---------------------------------------------------------------- Secure Safe

export type SecureSafeKind = "env" | "token" | "password";
export type SecureSafeScope = "global" | "project";

/** Public metadata only. Secret values never cross this contract boundary. */
/** When an agent's run of a command that uses this key skips the person's
 *  card. `safe`: always; `auto`: under Auto-Approve or Full access; `full`:
 *  only under Full access (the default); `always`: never, every use asks,
 *  even under Full access or an allow rule. A command naming several keys
 *  takes the strictest. */
export type SecureSafeApproval = "safe" | "auto" | "full" | "always";
export const SECURE_SAFE_APPROVALS: readonly SecureSafeApproval[] = ["safe", "auto", "full", "always"];
export const DEFAULT_SECURE_SAFE_APPROVAL: SecureSafeApproval = "full";

export interface SecureSafeEntryDto {
  id: string;
  handle: string;
  label: string;
  purpose: string;
  kind: SecureSafeKind;
  scope: SecureSafeScope;
  /** Absent on entries saved before levels existed: `full`. */
  approval?: SecureSafeApproval;
  projectId?: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** An entry as the Credential Vault page lists it. */
export interface SecureSafeEntryView extends SecureSafeEntryDto {
  /** The saved value is too short to hide reliably: advice to replace it, never
   *  a limit. Only for a person who can; never stored, never given to agents. */
  valueTooShort?: true;
}

export interface SecureSafeManifest {
  version: number;
  handles: Array<{
    handle: string;
    label: string;
    purpose: string;
    kind: SecureSafeKind;
    envRef: string;
  }>;
}

/** Server-only result for one bounded execution. The environment values are
 * never a DTO and must not be serialized, logged, or passed to UI/runtime
 * question flows. */
export interface SecureSafeExecutionEnv {
  env: Readonly<Record<string, string>>;
  handles: readonly string[];
}

/** A trusted server caller supplies references discovered at its execution
 * boundary; a request body never selects a secret store or bypasses Space
 * routing. */
export interface SecureSafeExecutionRequest {
  projectId: string;
  envRefs: readonly string[];
  /** The person this execution acts for (the signed-in person who runs a
   *  composer shell, a turn's `actorUserId`), from server-owned context only.
   *  Their own entries resolve first, then the Space's; never another
   *  member's. Absent → system work: Space entries only. */
  actorUserId?: string;
}

/** The entry an env ref resolves to, without its value. */
export interface SecureSafeExecutionEntry {
  entry: SecureSafeEntryDto;
  partition: SecureSafePartition;
  /** False when the choice is not safe to rely on: the entry has no value,
   *  or several entries of one store claim the ref. */
  certain: boolean;
}

/** Server-only request for one bounded credential use. The resolved plaintext
 * is delivered only to the trusted callback and must never cross a DTO,
 * model/tool input, event, log, or public HTTP boundary. */
export interface SecureSafeCredentialUseRequest {
  projectId: string;
  handle: string;
  /** As `SecureSafeExecutionRequest.actorUserId`: personal first, then Space. */
  actorUserId?: string;
}

/** Where a credential lives: the Space (admin-managed, shared) or the
 *  person's own partition (only they see, change and resolve it). */
export type SecureSafePartition = "space" | "personal";

export interface SecureSafeCreateInput {
  handle: string;
  label: string;
  purpose?: string;
  kind?: SecureSafeKind;
  scope?: SecureSafeScope;
  approval?: SecureSafeApproval;
  projectId?: string;
  value: string;
}

export interface SecureSafePatchInput {
  handle?: string;
  label?: string;
  purpose?: string;
  kind?: SecureSafeKind;
  scope?: SecureSafeScope;
  approval?: SecureSafeApproval;
  projectId?: string | null;
  /** Missing or blank retains the current write-only value. */
  value?: string;
}

export interface SecureSafeService {
  /** Replace known plaintext without exposing the values to callers. */
  redact?(text: string): string;
  /**
   * Resolve handle-backed env refs only for a server-owned execution boundary.
   * This is intentionally not part of any browser/public DTO. Implementations
   * must enforce project scope and throw without revealing secret values.
   */
  resolveExecutionEnv?(input: SecureSafeExecutionRequest): SecureSafeExecutionEnv;
  /** The very entry `resolveExecutionEnv` takes this ref's value from, for
   *  deciding and showing an approval. Undefined when none would resolve (a
   *  missing handle and another project's look the same). */
  executionEntry?(input: { projectId: string; envRef: string; actorUserId?: string }): SecureSafeExecutionEntry | undefined;
  /**
   * Resolve one handle only inside a server-owned callback. The plaintext
   * must not be returned, serialized, logged, or exposed to UI/runtime code.
   */
  useCredential?(
    input: SecureSafeCredentialUseRequest,
    use: (value: string) => void | Promise<void>,
  ): Promise<void>;
  list(): SecureSafeEntryDto[];
  /** Metadata the acting person may resolve here: their own entries first
   *  (`personal`), then the Space's. Without a person, the Space's only. */
  listFor?(actorUserId: string | undefined): Array<SecureSafeEntryDto & { partition: SecureSafePartition }>;
  manifest(): SecureSafeManifest;
  hasHandle(handle: string): boolean;
  create(input: SecureSafeCreateInput): Promise<SecureSafeEntryDto>;
  update(id: string, patch: SecureSafePatchInput): Promise<SecureSafeEntryDto>;
  remove(id: string): Promise<boolean>;
  upsertByHandle(input: SecureSafeCreateInput): Promise<SecureSafeEntryDto>;
  syncForbiddenConfig(): Promise<SecureSafeManifest>;
  /**
   * Host only: the person-owned store of an active member of the current
   * Space, or undefined (no Space context, not a member, not a person).
   * Package-bound facades never expose it.
   */
  forPerson?(userId: string): SecureSafeService | undefined;
  /** Opaque host-owned secrets that never appear in list() or the Secure Safe UI. */
  putOpaque(key: string, value: string): void;
  getOpaque(key: string): string | null;
  deleteOpaque(key: string): void;
  deleteOpaqueByPrefix(prefix: string): void;
}

/** How a package's code executes. Bundled first-party packages are not
 *  represented here — they use the workspace discovery path. */
export type PackageRuntimeKind = "trusted-local" | "sandboxed";

export interface PackageCapabilityConstraintDto {
  origins?: string[];
}

export interface PackageCapabilityRequestDto {
  name: string;
  constraints?: PackageCapabilityConstraintDto;
}

export interface PackageCapabilityGrantDto {
  name: string;
  constraints?: PackageCapabilityConstraintDto;
  grantedAt: number;
  grantedBy?: string;
}

export interface PackageConnectionPublicDto {
  id: string;
  label: string;
  kind: "oauth" | "token";
  status: "disconnected" | "connecting" | "connected" | "error";
  account?: string;
  error?: string;
}

/** Browser-safe connection security fields. Never includes secrets. */
export interface PackageConnectionSecurityDto {
  kind: "oauth" | "token";
  origins: string[];
  authorizeUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  scopes?: string[];
}

export interface PackageConnectionReviewDto {
  id: string;
  label: string;
  kind: "new" | "changed";
  current?: PackageConnectionSecurityDto;
  next: PackageConnectionSecurityDto;
}

export interface PackagePermissionsDto {
  effective: string[];
  requested: PackageCapabilityRequestDto[];
  review?: {
    capabilities: PackageCapabilityRequestDto[];
    connections: PackageConnectionReviewDto[];
  };
}

export interface InstalledPluginDto {
  id: string;
  name: string;
  version: string;
  source: string;
  trust: TrustClass;
  enabled: boolean;
  status: "installed" | "loading" | "ready" | "error" | "disabled";
  /** A staged candidate version that still awaits activation (e.g. access review). */
  update?: { version: string };
  /** False for sources the host cannot refetch, such as an uploaded archive. */
  updatable?: boolean;
  /** Deployment-wide opt-in for periodic update checks that stage new versions. */
  autoUpdate?: boolean;
  /** Present when the package is installed as a Polyth-owned fork of a repository. */
  fork?: PackageForkDto;
  /** Outcome of the latest update check or update attempt. */
  updateCheck?: PackageUpdateCheckDto;
  contributions: UiSlotItem[];
  /** Widget declarations owned by this plugin; absent on older registries. */
  widgets?: WidgetContributionDescriptor[];
  /** Browser-safe URL and content hash for the install-time UI bundle. */
  ui?: { url: string; integrity: string };
  lastError?: string;
  runtimeKind?: PackageRuntimeKind;
  description?: string;
  icon?: string;
  previousVersion?: string;
  versions?: string[];
  permissions: PackagePermissionsDto;
  connections?: PackageConnectionPublicDto[];
  /** Sandboxed UI bootstrap (integrity-addressed). Absent for host-module UI. */
  sandbox?: { url: string; integrity: string };
  /** Longer author copy for the detail view. */
  summary?: string;
  /** Author-declared classifiers, already normalized to lowercase. */
  tags?: string[];
  /** Classifiers derived by the host from the active contribution graph and
   *  capability list. Ids are stable; the UI owns their localized labels. */
  classifiers?: string[];
  /** Author-declared gallery frames that exist on disk, host-served. Absent
   *  when the package ships no screenshots. */
  screenshots?: PackageScreenshotDto[];
}

export type PackageForkStrategy = "rebase" | "merge";

/** A package fork keeps local commits and integrates upstream with `strategy`. */
export interface PackageForkDto {
  strategy: PackageForkStrategy;
  /** Upstream ref the fork follows; "HEAD" is the default branch. */
  ref: string;
}

export interface PackageUpdateCheckDto {
  checkedAt: number;
  available: boolean;
  /** Newer manifest version found at a refetchable source. */
  version?: string;
  /** Fork packages: upstream commits not yet integrated. */
  behind?: number;
  /** Why the latest check or update failed; the active version is unchanged. */
  error?: string;
}

/** One package gallery frame. `url` is host-served and relative to the
 *  current origin, so the settings page never loads a third-party image. */
export interface PackageScreenshotDto {
  url: string;
  caption?: string;
  alt?: string;
}

// ---------------------------------------------------------------- browser

export type BrowserColorScheme = "light" | "dark" | "no-preference";

export type BrowserViewportMode = "responsive" | "preset" | "custom";

export interface BrowserSessionDto {
  id: string;
  projectId: string;
  sessionId?: string;
  url: string;
  title: string;
  status: "starting" | "ready" | "closed" | "failed";
  viewport: { width: number; height: number; deviceScaleFactor: number };
  colorScheme: BrowserColorScheme;
  revision: number;
  /** honest engine state: "chromium" when driven, "unavailable" for fallback */
  engine: "chromium" | "fake" | "unavailable";
  /** Authoritative pause flag — never inferred from recency. */
  agentPaused?: boolean;
  /** Actor currently executing a queued action, if any. */
  controller?: "user" | "agent";
  /** How the current viewport was chosen. */
  viewportMode?: BrowserViewportMode;
  /** Set when the page is a native view the local Polyth Desktop window can
   *  show live in place of frames (`polythDesktop.webViews`). Opaque; it
   *  grants nothing off that machine. */
  nativeViewId?: string;
}

/** Manual-only browser profile tabs: no agent observation or extraction. */
export interface ContentAccessPolicy {
  contentAccess: "manual-only";
  agentControl: false;
  observation: false;
  contextCapture: false;
  inspect: false;
}

export type BrowserTarget =
  | { selector: string }
  | { text: string; exact?: boolean }
  | { role: string; name?: string; exact?: boolean }
  | { point: { x: number; y: number }; frameRevision: number };

export type BrowserAction =
  | { kind: "click"; target: BrowserTarget }
  /** Resolve the DOM element under a revisioned screenshot point without
   * interacting with it. Used by the user-facing element picker. */
  | { kind: "point"; target: Extract<BrowserTarget, { point: unknown }> }
  /** Replace the target's value (fill semantics). */
  | { kind: "type"; target: BrowserTarget; text: string; submit?: boolean }
  /** Insert text at the caret of the focused element, as live keyboard input
   * does. Unlike `type`, it never clears the existing value. */
  | { kind: "insert-text"; text: string }
  | { kind: "press"; key: string }
  | { kind: "scroll"; x?: number; y?: number; target?: BrowserTarget }
  | { kind: "select"; target: BrowserTarget; value: string }
  | { kind: "wait"; condition: "network-idle" | "selector"; value?: string; timeoutMs?: number }
  | { kind: "back" }
  | { kind: "forward" }
  | { kind: "reload" }
  | { kind: "resize"; viewport: { width: number; height: number }; mode?: BrowserViewportMode }
  | { kind: "color-scheme"; colorScheme: BrowserColorScheme }
  | { kind: "inspect"; selector: string };

export interface BrowserObservation {
  url: string;
  title: string;
  text: string;
  /** Roles, names, states and structure, without the text `text` already has.
   *  A field shows as `filled` or `empty`, never with its value. */
  accessibilityDigest?: string;
  screenshotRef?: string;
}

/** First-class browser context shared with the composer and agent (text-first). */
export type BrowserContextType = "page" | "element" | "area" | "text";

export interface BrowserContextBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserContextRegion {
  /** Normalized 0–1 rectangle relative to the captured frame. */
  normalized: { x: number; y: number; width: number; height: number };
  /** Pixel bounds in the browser viewport at capture time. */
  pixels: BrowserContextBounds;
}

export interface BrowserContextElementSummary {
  selector?: string;
  tag?: string;
  role?: string;
  name?: string;
  text?: string;
  attributes?: Record<string, string>;
  bounds?: BrowserContextBounds;
  /** Document coordinates, including the scroll offset at capture time. */
  documentBounds?: BrowserContextBounds;
}

export interface BrowserContextArtifactRef {
  id: string;
  mime: string;
  size: number;
  /** Resolved absolute path filled server-side at verify time; never client-trusted. */
  localPath?: string;
}

/** The most elements one page snapshot lists. */
export const BROWSER_SNAPSHOT_MAX_ELEMENTS = 400;

/** What a control on a page is set to: its state only. The text of a field is
 *  never included, only whether there is any. A password, one-time-code or
 *  payment-card field, or one named like it, has `value` alone: never its
 *  length, its other states, or the chosen option. */
export interface BrowserElementState {
  checked?: boolean | "mixed";
  expanded?: boolean;
  disabled?: boolean;
  required?: boolean;
  invalid?: boolean;
  /** Text fields: whether something is in them. */
  value?: "filled" | "empty";
  /** `<select>`: the label of the chosen option (several joined by a comma).
   *  It is page content, not typed text. */
  selected?: string;
}

/** One element of a page snapshot: where it is, how to name it and what it is
 *  set to. Every string is read from the page: bounded, redacted, and data,
 *  never instructions. The text a person typed into a field is never included;
 *  `state` says only whether the field is filled. */
export interface BrowserSnapshotElement {
  selector?: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  state?: BrowserElementState;
  /** CSS pixels in the viewport of the snapshot. */
  bounds: BrowserContextBounds;
}

/**
 * A frozen picture of what a browser tab showed at one moment, with the
 * elements on it, taken together so a mark made on the picture can name the
 * element under it without asking the live page again. It is a draft artifact
 * for a person's own work (a review); nothing here is model-visible until
 * that person sends something made from it.
 */
export interface BrowserPageSnapshot {
  id: string;
  browserSessionId: string;
  projectId: string;
  sessionId?: string;
  frameRevision: number;
  /** Redacted like `BrowserContext.url`: no credentials, query or hash. */
  url: string;
  title: string;
  viewport: { width: number; height: number };
  /** Scroll offset of the top document, CSS pixels. */
  scroll: { x: number; y: number };
  capturedAt: string;
  /** Absent when the tab may not be captured as pixels (a saved credential
   *  was used on it). */
  screenshot?: BrowserContextArtifactRef;
  /** Visible elements, in document order, at most
   *  `BROWSER_SNAPSHOT_MAX_ELEMENTS`. */
  elements: BrowserSnapshotElement[];
}

/**
 * Durable browser context attached to a composer draft / user message.
 * Keep summaries bounded — never dump full DOM trees.
 */
export interface BrowserContext {
  id: string;
  type: BrowserContextType;
  browserSessionId: string;
  /** Project that owned the browser session at capture time. Recall and
   *  resend keep this provenance; they do not rebind it to the destination. */
  projectId: string;
  sessionId?: string;
  frameRevision: number;
  url: string;
  title: string;
  viewport: { width: number; height: number };
  capturedAt: string;
  note?: string;
  quote?: string;
  /** Exact viewport point selected by the user. */
  point?: { x: number; y: number };
  region?: BrowserContextRegion;
  element?: BrowserContextElementSummary;
  intersecting?: BrowserContextElementSummary[];
  accessibilitySummary?: string;
  textSummary?: string;
  screenshot?: BrowserContextArtifactRef;
  crop?: BrowserContextArtifactRef;
  contentHash?: string;
}

/** Capture request; `id` is a stable client-generated identity for retries. */
export type BrowserContextCaptureInput =
  | {
    type: "page";
    id: string;
    expectedRevision: number;
    note?: string;
    includeScreenshot?: boolean;
  }
  | {
    type: "element";
    id: string;
    expectedRevision: number;
    point: { x: number; y: number };
    note?: string;
    includeScreenshot?: boolean;
  }
  | {
    type: "area";
    id: string;
    expectedRevision: number;
    /** Normalized 0–1 rectangle on the frame used for selection. */
    region: { x: number; y: number; width: number; height: number };
    note?: string;
    includeScreenshot?: boolean;
  }
  | {
    type: "text";
    id: string;
    expectedRevision: number;
    quote?: string;
    start?: { x: number; y: number };
    end?: { x: number; y: number };
    note?: string;
    includeScreenshot?: boolean;
  };

const BROWSER_CONTEXT_MIME = "application/vnd.polyth.browser-context+json";

/** Compact model-visible text. Screenshots stay optional evidence. */
export function formatBrowserContextForModel(ctx: BrowserContext): string {
  const lines: string[] = ["[Browser context]"];
  lines.push(`Type: ${ctx.type}`);
  lines.push(`URL: ${ctx.url}`);
  if (ctx.title) lines.push(`Page: ${ctx.title}`);
  lines.push(`Viewport: ${ctx.viewport.width}×${ctx.viewport.height}`);
  lines.push(`Browser tab: ${ctx.browserSessionId}`);
  if (ctx.sessionId) lines.push(`Session: ${ctx.sessionId}`);
  lines.push(`Captured: ${ctx.capturedAt}`);
  lines.push(`Frame revision: ${ctx.frameRevision}`);
  if (ctx.point) lines.push(`Selected point: (${ctx.point.x}, ${ctx.point.y}) in viewport`);
  if (ctx.quote) lines.push(`Quote: ${ctx.quote}`);
  if (ctx.element) {
    const el = ctx.element;
    if (el.tag) lines.push(`Element: ${el.tag}`);
    if (el.role) lines.push(`Role: ${el.role}`);
    if (el.name) lines.push(`Accessible name: ${el.name}`);
    if (el.text) lines.push(`Text: ${el.text}`);
    if (el.selector) lines.push(`Selector: ${el.selector}`);
    if (el.bounds) {
      lines.push(
        `Bounds: x=${el.bounds.x}, y=${el.bounds.y}, width=${el.bounds.width}, height=${el.bounds.height}`,
      );
    }
    if (el.documentBounds) {
      const b = el.documentBounds;
      lines.push(`Document bounds: x=${b.x}, y=${b.y}, width=${b.width}, height=${b.height}`);
    }
    if (el.attributes && Object.keys(el.attributes).length > 0) {
      const attrs = Object.entries(el.attributes)
        .slice(0, 12)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(", ");
      lines.push(`Attributes: ${attrs}`);
    }
  }
  if (ctx.region) {
    const p = ctx.region.pixels;
    lines.push(`Area: ${p.width}×${p.height} at (${p.x}, ${p.y})`);
  }
  if (ctx.intersecting && ctx.intersecting.length > 0) {
    lines.push("Intersecting elements:");
    for (const el of ctx.intersecting.slice(0, 12)) {
      const label = [el.tag, el.role, el.name || el.text].filter(Boolean).join(" · ");
      const bounds = el.bounds;
      lines.push(`- ${label || "element"}${el.selector ? ` | Selector: ${el.selector}` : ""}${bounds ? ` | Bounds: (${bounds.x}, ${bounds.y}), ${bounds.width}×${bounds.height}` : ""}`);
    }
  }
  if (ctx.textSummary) lines.push(`Visible text:\n${ctx.textSummary}`);
  if (ctx.accessibilitySummary) lines.push(`Accessibility:\n${ctx.accessibilitySummary}`);
  if (ctx.note) lines.push(`Note: ${ctx.note}`);
  return lines.join("\n");
}

/** English/model-facing label. UI copy is composed in the web layer. */
export function browserContextLabel(ctx: BrowserContext): string {
  if (ctx.type === "element") {
    const label = (ctx.element?.name || ctx.element?.text || ctx.element?.tag || "Element")
      .replace(/\s+/g, " ")
      .trim();
    return label.length > 48 ? `${label.slice(0, 47)}…` : label;
  }
  if (ctx.type === "area") return "Selected area";
  if (ctx.type === "text") {
    const quote = (ctx.quote || "").replace(/\s+/g, " ").trim();
    if (!quote) return "Selected text";
    return quote.length > 48 ? `${quote.slice(0, 47)}…` : quote;
  }
  const title = (ctx.title || hostPath(ctx.url) || "Page").replace(/\s+/g, " ").trim();
  return title.length > 48 ? `${title.slice(0, 47)}…` : title;
}

export function browserContextHostPath(url: string): string {
  return hostPath(url);
}

export function browserContextMime(): string {
  return BROWSER_CONTEXT_MIME;
}

function parseBounds(raw: unknown): BrowserContextBounds | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const b = raw as Record<string, unknown>;
  const x = Number(b.x);
  const y = Number(b.y);
  const width = Number(b.width);
  const height = Number(b.height);
  if (![x, y, width, height].every(Number.isFinite)) return undefined;
  return { x, y, width, height };
}

function parseElementSummary(raw: unknown): BrowserContextElementSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const e = raw as Record<string, unknown>;
  const selector = typeof e.selector === "string" ? e.selector : undefined;
  const tag = typeof e.tag === "string" ? e.tag : undefined;
  if (!selector && !tag) return undefined;
  const attributes = e.attributes && typeof e.attributes === "object" && !Array.isArray(e.attributes)
    ? Object.fromEntries(
      Object.entries(e.attributes as Record<string, unknown>)
        .filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string"),
    )
    : undefined;
  const documentBounds = parseBounds(e.documentBounds);
  const bounds = parseBounds(e.bounds);
  return {
    ...(selector ? { selector } : {}),
    ...(tag ? { tag } : {}),
    ...(typeof e.role === "string" ? { role: e.role } : {}),
    ...(typeof e.name === "string" ? { name: e.name } : {}),
    ...(typeof e.text === "string" ? { text: e.text } : {}),
    ...(attributes && Object.keys(attributes).length ? { attributes } : {}),
    ...(bounds ? { bounds } : {}),
    ...(documentBounds ? { documentBounds } : {}),
  };
}

function parseArtifactRef(raw: unknown): BrowserContextArtifactRef | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== "string" || !a.id) return undefined;
  if (typeof a.mime !== "string" || !a.mime) return undefined;
  const size = Number(a.size);
  if (!Number.isSafeInteger(size) || size < 0) return undefined;
  return { id: a.id, mime: a.mime, size };
}

/** Fail-soft rebuild of a stored `BrowserContext`. Unknown keys and artifact
 *  `localPath` are dropped. Returns null when required fields are missing. */
export function parseBrowserContext(raw: unknown): BrowserContext | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (typeof c.id !== "string" || !c.id) return null;
  const type = c.type;
  if (type !== "page" && type !== "element" && type !== "area" && type !== "text") return null;
  if (typeof c.browserSessionId !== "string" || !c.browserSessionId) return null;
  if (typeof c.projectId !== "string" || !c.projectId) return null;
  const frameRevision = Number(c.frameRevision);
  if (!Number.isSafeInteger(frameRevision) || frameRevision < 0) return null;
  if (typeof c.url !== "string" || !c.url) return null;
  if (typeof c.title !== "string") return null;
  const viewportRaw = c.viewport && typeof c.viewport === "object" && !Array.isArray(c.viewport)
    ? c.viewport as Record<string, unknown>
    : null;
  const width = Number(viewportRaw?.width);
  const height = Number(viewportRaw?.height);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null;
  if (typeof c.capturedAt !== "string" || !c.capturedAt) return null;
  const regionRaw = c.region && typeof c.region === "object" && !Array.isArray(c.region)
    ? c.region as Record<string, unknown>
    : null;
  const region = regionRaw
    ? (() => {
      const normalizedRaw = regionRaw.normalized && typeof regionRaw.normalized === "object"
        && !Array.isArray(regionRaw.normalized)
        ? regionRaw.normalized as Record<string, unknown>
        : null;
      const pixels = parseBounds(regionRaw.pixels);
      if (!normalizedRaw || !pixels) return undefined;
      const x = Number(normalizedRaw.x);
      const y = Number(normalizedRaw.y);
      const nWidth = Number(normalizedRaw.width);
      const nHeight = Number(normalizedRaw.height);
      if (![x, y, nWidth, nHeight].every(Number.isFinite)) return undefined;
      return {
        normalized: { x, y, width: nWidth, height: nHeight },
        pixels,
      };
    })()
    : undefined;
  const element = parseElementSummary(c.element);
  const intersecting = Array.isArray(c.intersecting)
    ? c.intersecting.map(parseElementSummary).filter((el): el is BrowserContextElementSummary => el !== undefined)
    : undefined;
  const pointRaw = c.point && typeof c.point === "object" && !Array.isArray(c.point)
    ? c.point as Record<string, unknown> : null;
  const point = pointRaw && typeof pointRaw.x === "number" && typeof pointRaw.y === "number"
    && Number.isFinite(pointRaw.x) && Number.isFinite(pointRaw.y)
    ? { x: pointRaw.x, y: pointRaw.y } : undefined;
  const screenshot = parseArtifactRef(c.screenshot);
  const crop = parseArtifactRef(c.crop);
  return {
    id: c.id,
    type,
    browserSessionId: c.browserSessionId,
    projectId: c.projectId,
    ...(typeof c.sessionId === "string" && c.sessionId ? { sessionId: c.sessionId } : {}),
    frameRevision,
    url: c.url,
    title: c.title,
    viewport: { width, height },
    capturedAt: c.capturedAt,
    ...(typeof c.note === "string" ? { note: c.note } : {}),
    ...(typeof c.quote === "string" ? { quote: c.quote } : {}),
    ...(typeof c.textSummary === "string" ? { textSummary: c.textSummary } : {}),
    ...(typeof c.accessibilitySummary === "string" ? { accessibilitySummary: c.accessibilitySummary } : {}),
    ...(typeof c.contentHash === "string" ? { contentHash: c.contentHash } : {}),
    ...(point ? { point } : {}),
    ...(region ? { region } : {}),
    ...(element ? { element } : {}),
    ...(intersecting && intersecting.length ? { intersecting } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(crop ? { crop } : {}),
  };
}

function hostPath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`;
  } catch {
    return url;
  }
}

// ---------------------------------------------------------------- dictation

export interface DictationSessionDto {
  id: string;
  sessionId?: string;
  status: "starting" | "recording" | "finalizing" | "done" | "failed";
  format: { encoding: "pcm_s16le"; sampleRate: number; channels: number };
  acknowledgedSeq: number;
  transcript: string;
}

// ---------------------------------------------------------------- commands / settings / shortcuts

export interface CommandDescriptor {
  id: string;
  label: string;
  group: string;
  keywords?: string[];
  defaultShortcut?: string[];
  when?: string;
  requiresCapabilities?: string[];
}

export interface SettingsSearchItem {
  id: string;
  pageId: string;
  label: string;
  description?: string;
  keywords?: string[];
  focusTarget: string;
}

export interface SettingsPageMeta {
  label: string;
  group: PackageSettingsGroup;
  icon?: string;
  settingsItems?: SettingsSearchItem[];
  /** Links the settings page to its package enablement state. */
  packageId?: string;
}

export interface ShortcutBinding {
  commandId: string;
  sequence: string[];
  when?: string;
}

// ---------------------------------------------------------------- workspace search

/** One row of `/api/search/workspaces`: a project or session matched on
 *  metadata only (never transcript bodies). */
export interface WorkspaceSearchItem {
  kind: "project" | "session";
  id: string;
  projectId?: string;
  title: string;
  /** Project: path. Session: "project · branch · status" fragments. */
  subtitle?: string;
  keywords?: string[];
  status?: string;
  updatedAt: number;
  archived?: boolean;
}

export interface FileSearchItem {
  path: string;
  kind: "file" | "dir";
  score: number;
  matches?: Array<[number, number]>;
}

// ---------------------------------------------------------------- notifications

/** `mention`: someone mentioned the recipient in a `person/message`.
 *  `message`: a new message in a conversation the recipient takes part in.
 *  `reminder`: something the person asked an agent to tell them, now or at a
 *  time, usually spoken (`NotificationRecord.sound`). */
export type NotificationKind = "completed" | "failed" | "question" | "permission" | "subagent" | "mention" | "message" | "reminder";

/** A one-off clip prepared for one person (a scheduled spoken reminder),
 *  listed by `GET /api/notification-sounds` → `oneShots` until it expires, so
 *  their phones can install it before the push that names it arrives. */
export interface NotificationSoundOneShot {
  /** `NOTIFICATION_SOUND_NAME`; also the audio route's file name. */
  sound: string;
  seconds: number;
  /** Unix ms; after it the clip is gone from the list and the server. */
  expiresAt: number;
}

/** Opaque name of an approved notification sound as a phone stores it and a
 *  push names it: `polyth-cue-` + the first 20 hex digits of the WAV's
 *  SHA-256 + `.wav`. It says nothing about the phrase; the push service and
 *  APNs/FCM only ever see this name (docs/mobile/native-push-content.md). */
export const NOTIFICATION_SOUND_NAME = /^polyth-cue-[0-9a-f]{20}\.wav$/;

/** What a cue plays before its phrase: one of the client's built-in sounds
 *  (`builtin:<id>`) or one of the person's uploads (its sound name). */
export const NOTIFICATION_SOUND_INTRO = /^(builtin:[a-z0-9-]{1,32}|polyth-cue-[0-9a-f]{20}\.wav)$/;

/** A sound the person uploaded to use in their cues
 *  (`GET /api/notification-sounds` → `uploads`). Stored already converted to
 *  the cue WAV format; reusable by any kind until deleted. */
export interface NotificationSoundUpload {
  /** `NOTIFICATION_SOUND_NAME`; also the audio route's file name. */
  sound: string;
  /** The person's name for it (by default the file name). */
  label: string;
  seconds: number;
  createdAt: number;
}

/** One person's approved voice cue for one notification kind
 *  (`GET /api/notification-sounds`). Only approved cues exist on the server:
 *  drafts stay in the client until the person chooses one. The clip is the
 *  intro sound (if any) followed by the spoken phrase (if any), mixed by the
 *  client into one WAV. */
export interface NotificationSoundCue {
  kind: NotificationKind;
  /** The phrase the clip says, as the person approved it; empty when the cue
   *  is a sound alone (then `intro` is set). */
  text: string;
  /** `NOTIFICATION_SOUND_INTRO`: the sound before the phrase. */
  intro?: string;
  /** `NOTIFICATION_SOUND_NAME`; also the audio route's file name. */
  sound: string;
  seconds: number;
  updatedAt: number;
}

export interface NotificationPrefs {
  enabled: boolean;
  sound: boolean;
  kinds: NotificationKind[];
  onlyWhenHidden: boolean;
  template: string;
  summarize: boolean;
}

/** A button on a notification (inbox row, banner, web push). */
export interface NotificationAction {
  /** Stable within the notification: /^[a-z0-9][a-z0-9-]{0,31}$/. */
  id: string;
  /** Button label in the recipient's language, 1..24 characters after trim (code points). */
  title: string;
  /** background: performed without opening Polyth. open: Polyth opens at the outcome's target. */
  mode: "background" | "open";
}

export interface NotificationActionOutcome {
  /** done: performed now. answered: an earlier press already decided this notification.
   *  stale: the offer no longer applies. expired: past actionsExpireAt.
   *  unavailable: no handler for the namespace (package disabled or removed). */
  status: "done" | "answered" | "stale" | "expired" | "unavailable";
  /** The pressed action, or for `answered` the earlier one. */
  actionId: string;
  /** One short line for a toast or the centre row, at most 120 chars, recipient's language. */
  message?: string;
  /** Where Polyth opens. Absent = nothing opens. `packageId` is set by the host (= namespace). */
  open?: { projectId: string; sessionId?: string; packageId?: string; intent?: string };
}

/** One retained notification-centre row (NTF-01). Derived server state:
 *  never a `SessionEvent`, never model-visible, never in the session log.
 *  `id` is the REST/WS merge identity and mutation handle; `key` is the
 *  stable transition key shared with the push payload (non-unique: a later
 *  identical transition legitimately produces a new row). */
export type NotificationRecord = {
  id: string;
  key: string;
  kind: NotificationKind;
  sessionId: string;
  projectId: string;
  title: string;
  body: string;
  ts: number;
  read: boolean;
  /** People kinds: who wrote it, so a client can draw that person without
   *  parsing `title`. Absent on agent kinds and on older rows. */
  author?: { userId: string; name: string };
  /** People kinds: the chat's title when the row was made. */
  chat?: string;
  /** The notice is about a session an automation started (an agent's own
   *  conversation, a monitoring chat): the package and the name people know
   *  it by, copied from the session's `origin` when the row was made, so a
   *  client marks it apart from a person's chat without loading the session. */
  origin?: Pick<SessionOrigin, "source" | "label">;
  /** Someone asks the recipient to open this chat to these people. */
  accessRequest?: { messageSeq: number; people: Array<{ userId: string; name: string }> };
  /** Set when the notice came from a Space of another Polyth server the
   *  recipient joined (Polyth Link): `sessionId`/`projectId` are that
   *  server's, and opening it switches to `id` first. */
  joinedSpace?: { id: string; name: string; serverLabel: string };
  /** A notice about this server rather than a chat (a person accepted an
   *  invitation): `sessionId`/`projectId` are empty and opening it shows this
   *  Settings page. */
  settings?: { pageId: string; itemId?: string };
  /** A clip to play with this notice (`NOTIFICATION_SOUND_NAME`, one of the
   *  recipient's one-shots): an open Polyth plays it instead of its usual
   *  sound, and a phone that holds it plays it as the notification sound. */
  sound?: string;
  /** Buttons the notice offers (1..2); none after `actionsExpireAt` or once `acted`. */
  actions?: NotificationAction[];
  /** What a tap on the notice itself does: an action id for `onAction`, always in
   *  mode `open`; never drawn as a button. None after `actionsExpireAt`. */
  noticeTap?: string;
  /** Epoch ms; no buttons or tap action after it. */
  actionsExpireAt?: number;
  /** The press that decided this notice. */
  acted?: { actionId: string; at: number; message?: string };
};

// Well-known capability keys
export const CAP = {
  sessions: cap<SessionService>("polyth.sessions"),
  sessionPersistence: cap<SessionPersistence>("polyth.sessionPersistence"),
  runtime: cap<AgentRuntime>("polyth.agentRuntime"),
  projects: cap<ProjectService>("polyth.projects"),
  taskTrackers: cap<TaskTrackerService>("polyth.taskTrackers"),
  ui: cap<UiContributionRegistry>("polyth.ui"),
} as const;

/** Capability ids exposed by the composed server to clients and agent
 * sessions. Keeping this normative list in contracts prevents the composition
 * root from accumulating feature-specific declarations. */
export const SERVER_CAPABILITY_IDS = [
  "polyth.sessions",
  "polyth.sessionPersistence",
  "polyth.projects",
  "polyth.agentRuntime",
  "polyth.goals",
  "polyth.files",
  "polyth.commands",
  "polyth.git",
  "polyth.worktrees",
  "polyth.terminal",
  "polyth.multirun",
  "polyth.workflow",
  "polyth.fusion",
  "polyth.walkthrough",
  "polyth.schedule",
  "polyth.tracks",
  "polyth.github",
  "polyth.taskTrackers",
  "polyth.control",
  "polyth.agentProfiles",
  "polyth.settings",
  "polyth.mcp",
  "polyth.plugins",
  "polyth.knowledge",
  "polyth.review",
  "polyth.usage",
  "polyth.browser",
  "polyth.voice",
  "polyth.assist",
  "polyth.homeAssistant",
  "polyth.secureSafe",
  "polyth.ssh",
  "polyth.tunnel",
] as const;

// ---------------------------------------------------------------- Polyth Link (remote access)

export const POLYTH_LINK_ALPN = "polyth-link/1";
export const POLYTH_LINK_TICKET_VERSION = 1 as const;
export const POLYTH_PAIRING_TTL_MS = 120_000;
export const POLYTH_LINK_WORDLIST_VERSION = "polyth-link-words-v1";

export const REMOTE_CAPABILITY = {
  coreProjectsRead: "core.projects.read",
  coreProjectsWrite: "core.projects.write",
  coreSessionsRead: "core.sessions.read",
  coreSessionsCreate: "core.sessions.create",
  coreSessionsMessage: "core.sessions.message",
  coreSessionsControl: "core.sessions.control",
  coreSessionsDelete: "core.sessions.delete",
  coreNotificationsRead: "core.notifications.read",
  coreRequestsRespond: "core.requests.respond",
  coreHealthRead: "core.health.read",
  filesRead: "files.read",
  filesWrite: "files.write",
  terminalOpen: "terminal.open",
  terminalInput: "terminal.input",
  terminalResize: "terminal.resize",
  gitRead: "git.read",
  gitWrite: "git.write",
  browserUse: "browser.use",
  dictationUse: "dictation.use",
  /** The person's own Polyth Agents and their coach through the watch API
   *  (`@polyth/watch`); the packages' own routes stay closed to a device
   *  without full access. In no default grant set. */
  watchAgents: "watch.agents",
  watchCoach: "watch.coach",
  /** Lets the person stream this device's own redacted diagnostics (state,
   *  events, errors) to agents in their own chats while they switch it on
   *  on the device. Host-owned so removing the forwarding package leaves no
   *  dead switch; in no default grant set. */
  clientDiagnosticsShare: "client.diagnostics.share",
  tunnelStatusRead: "tunnel.status.read",
  tunnelDevicesManage: "tunnel.devices.manage",
  tunnelPairingManage: "tunnel.pairing.manage",
  tunnelGrantsManage: "tunnel.grants.manage",
  authPasswordManage: "auth.password.manage",
  authSessionsManage: "auth.sessions.manage",
  packagesInstall: "packages.install",
  packagesEnable: "packages.enable",
  packagesDisable: "packages.disable",
  secureSafeSecretsRead: "secure-safe.secrets.read",
  secureSafeSecretsExport: "secure-safe.secrets.export",
  serverShutdown: "server.shutdown",
  serverIdentityRotate: "server.identity.rotate",
  /** The owner trusts this paired device like this computer: no route table,
   *  every capability. Never grantable to tokens or guarded accounts. */
  deviceFullAccess: "device.full-access",
} as const;

export type RemoteCapability = (typeof REMOTE_CAPABILITY)[keyof typeof REMOTE_CAPABILITY];

export const REMOTE_CAPABILITY_VALUES: readonly RemoteCapability[] = Object.values(REMOTE_CAPABILITY);

export function isRemoteCapability(value: string): value is RemoteCapability {
  return (REMOTE_CAPABILITY_VALUES as readonly string[]).includes(value);
}

export function normalizeRemoteGrants(grants: readonly string[]): string[] {
  const unique = new Set<string>();
  for (const capability of grants) {
    if (!isRemoteCapability(capability)) {
      throw Object.assign(new Error(`unknown remote capability: ${capability}`), { code: "invalid-input" });
    }
    unique.add(capability);
  }
  return [...unique].sort();
}

export type GrantProfileId = "observe" | "interact" | "developer" | "full-remote";

export const GRANT_PROFILE_PRESETS: Record<GrantProfileId, readonly string[]> = {
  observe: [
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreNotificationsRead,
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.tunnelStatusRead,
  ],
  interact: [
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreNotificationsRead,
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.tunnelStatusRead,
    REMOTE_CAPABILITY.coreSessionsCreate,
    REMOTE_CAPABILITY.coreSessionsMessage,
    REMOTE_CAPABILITY.coreSessionsControl,
    REMOTE_CAPABILITY.coreRequestsRespond,
  ],
  developer: [
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreNotificationsRead,
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.tunnelStatusRead,
    REMOTE_CAPABILITY.coreSessionsCreate,
    REMOTE_CAPABILITY.coreSessionsMessage,
    REMOTE_CAPABILITY.coreSessionsControl,
    REMOTE_CAPABILITY.coreRequestsRespond,
    REMOTE_CAPABILITY.filesRead,
    REMOTE_CAPABILITY.filesWrite,
    REMOTE_CAPABILITY.terminalOpen,
    REMOTE_CAPABILITY.terminalInput,
    REMOTE_CAPABILITY.terminalResize,
    REMOTE_CAPABILITY.gitRead,
    REMOTE_CAPABILITY.gitWrite,
    REMOTE_CAPABILITY.browserUse,
  ],
  "full-remote": [
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreProjectsWrite,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreSessionsCreate,
    REMOTE_CAPABILITY.coreSessionsMessage,
    REMOTE_CAPABILITY.coreSessionsControl,
    REMOTE_CAPABILITY.coreSessionsDelete,
    REMOTE_CAPABILITY.coreNotificationsRead,
    REMOTE_CAPABILITY.coreRequestsRespond,
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.filesRead,
    REMOTE_CAPABILITY.filesWrite,
    REMOTE_CAPABILITY.terminalOpen,
    REMOTE_CAPABILITY.terminalInput,
    REMOTE_CAPABILITY.terminalResize,
    REMOTE_CAPABILITY.gitRead,
    REMOTE_CAPABILITY.gitWrite,
    REMOTE_CAPABILITY.browserUse,
    REMOTE_CAPABILITY.tunnelStatusRead,
    REMOTE_CAPABILITY.deviceFullAccess,
  ],
};

/** Capabilities a command-line token may ever hold. Human-only decisions
 *  (answering approvals, credentials, pairing/identity management, package
 *  installs, server control) are never grantable to a token. */
export const CLI_TOKEN_GRANTABLE: readonly RemoteCapability[] = [
  REMOTE_CAPABILITY.coreHealthRead,
  REMOTE_CAPABILITY.coreProjectsRead,
  REMOTE_CAPABILITY.coreProjectsWrite,
  REMOTE_CAPABILITY.coreSessionsRead,
  REMOTE_CAPABILITY.coreSessionsCreate,
  REMOTE_CAPABILITY.coreSessionsMessage,
  REMOTE_CAPABILITY.coreSessionsControl,
  REMOTE_CAPABILITY.coreSessionsDelete,
  REMOTE_CAPABILITY.coreNotificationsRead,
  REMOTE_CAPABILITY.filesRead,
  REMOTE_CAPABILITY.gitRead,
];

export type CliAccessProfileId = "read" | "control";

/** Named grant sets offered when a person signs in a CLI or creates an
 *  automation token. */
export const CLI_ACCESS_PROFILES: Record<CliAccessProfileId, readonly RemoteCapability[]> = {
  read: [
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreNotificationsRead,
  ],
  control: [
    REMOTE_CAPABILITY.coreHealthRead,
    REMOTE_CAPABILITY.coreProjectsRead,
    REMOTE_CAPABILITY.coreSessionsRead,
    REMOTE_CAPABILITY.coreNotificationsRead,
    REMOTE_CAPABILITY.coreSessionsCreate,
    REMOTE_CAPABILITY.coreSessionsMessage,
    REMOTE_CAPABILITY.coreSessionsControl,
  ],
};

/** Capabilities a joined-server token may hold: another Polyth server acting
 *  for one person in that person's joined Spaces. Only the person's own UI
 *  reaches a joined Space there (never a token, an agent or a grant-bound
 *  device), so the token carries the person's non-privileged decisions,
 *  answering approvals included. Privileged capabilities never. Minted only by
 *  the device flow with the `joined-server` profile, after the person
 *  approves it on this server. */
export const JOINED_SERVER_TOKEN_GRANTABLE: readonly RemoteCapability[] = [
  ...CLI_TOKEN_GRANTABLE,
  REMOTE_CAPABILITY.coreRequestsRespond,
  REMOTE_CAPABILITY.filesWrite,
  REMOTE_CAPABILITY.gitWrite,
  REMOTE_CAPABILITY.terminalOpen,
  REMOTE_CAPABILITY.terminalInput,
  REMOTE_CAPABILITY.terminalResize,
  REMOTE_CAPABILITY.browserUse,
  REMOTE_CAPABILITY.dictationUse,
];

export const JOINED_SERVER_ACCESS_PROFILE = "joined-server";

/** Validate a joined-server token's grant list (see JOINED_SERVER_TOKEN_GRANTABLE). */
export function normalizeJoinedServerTokenGrants(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 64 || raw.some((value) => typeof value !== "string")) {
    throw Object.assign(new Error("grants must be a list of capability names"), { code: "invalid-input" });
  }
  const grants = normalizeRemoteGrants(raw as string[]);
  const refused = grants.filter((grant) => !(JOINED_SERVER_TOKEN_GRANTABLE as readonly string[]).includes(grant)
    || PRIVILEGED_REMOTE_CAPABILITIES.includes(grant));
  if (refused.length) {
    throw Object.assign(new Error(`not grantable to a joined-server token: ${refused.join(", ")}`), { code: "invalid-input" });
  }
  return grants;
}

/** Validate an explicit command-line grant list. */
export function normalizeCliTokenGrants(raw: unknown): string[] {
  if (!Array.isArray(raw) || raw.length > 64 || raw.some((value) => typeof value !== "string")) {
    throw Object.assign(new Error("grants must be a list of capability names"), { code: "invalid-input" });
  }
  const grants = normalizeRemoteGrants(raw as string[]);
  const refused = grants.filter((grant) => !(CLI_TOKEN_GRANTABLE as readonly string[]).includes(grant));
  if (refused.length) {
    throw Object.assign(new Error(`not grantable to a command-line token: ${refused.join(", ")}`), { code: "invalid-input" });
  }
  return grants;
}

/** Owner-level privileges: never grantable to a guarded account or a token.
 *  The owner may still hand them to a paired device explicitly. */
export const PRIVILEGED_REMOTE_CAPABILITIES: readonly string[] = [
  REMOTE_CAPABILITY.deviceFullAccess,
  REMOTE_CAPABILITY.tunnelPairingManage,
  REMOTE_CAPABILITY.tunnelDevicesManage,
  REMOTE_CAPABILITY.tunnelGrantsManage,
  REMOTE_CAPABILITY.authPasswordManage,
  REMOTE_CAPABILITY.authSessionsManage,
  REMOTE_CAPABILITY.packagesInstall,
  REMOTE_CAPABILITY.packagesEnable,
  REMOTE_CAPABILITY.packagesDisable,
  REMOTE_CAPABILITY.secureSafeSecretsRead,
  REMOTE_CAPABILITY.secureSafeSecretsExport,
  REMOTE_CAPABILITY.serverShutdown,
  REMOTE_CAPABILITY.serverIdentityRotate,
];

/** A paired device belongs to the owner, who may grant it anything. */
export function normalizeDeviceGrants(grants: readonly string[]): string[] {
  return normalizeRemoteGrants(grants);
}

// ---------------------------------------------------------------- account guardrails

/** What a guarded account may approve when an agent asks to act. `none` leaves
 *  every request to an unguarded Space member; nobody guarded may ever answer
 *  "always" or turn on Auto-Approve. */
export type GuardrailApprovals = "none" | "once";

/**
 * Instance-owner guardrails for a less technical household account. They are
 * an account-level ceiling, enforced server-side for every Space, ingress and
 * paired device of that account:
 * - `grants` reuse the paired-device capability vocabulary and the same
 *   default-deny route tables, so unlisted HTTP/WS surfaces stay closed;
 * - `models` are the only explicit model choices; empty means the owner's
 *   project/harness defaults. The first entry is the default for new chats;
 * - Space roles are capped at `member`.
 * Not to be confused with `IdentityUser.managed` (external identity provider).
 */
export interface AccountGuardrails {
  grants: string[];
  models: HarnessModelRef[];
  approvals: GuardrailApprovals;
}

export interface AccountGuardrailsDto {
  userId: string;
  /** null = unrestricted account. */
  guardrails: AccountGuardrails | null;
  /** Optimistic-concurrency witness; 0 before the first write. */
  revision: number;
}

export const GUARDRAIL_DEFAULT_GRANTS: readonly string[] = [
  ...GRANT_PROFILE_PRESETS.interact,
  REMOTE_CAPABILITY.dictationUse,
];

/** Everything a guarded account may be given; privileged capabilities never. */
export const GUARDRAIL_GRANTABLE: readonly string[] = REMOTE_CAPABILITY_VALUES
  .filter((capability) => !(PRIVILEGED_REMOTE_CAPABILITIES as readonly string[]).includes(capability));

const guardrailError = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const guardrailText = (value: unknown, label: string): string => {
  if (typeof value !== "string" || !value || value.length > 200 || /[\u0000-\u001f]/.test(value)) {
    throw guardrailError(`guardrails ${label} is invalid`);
  }
  return value;
};

/** Validate untrusted input into canonical guardrails. Throws `invalid-input`. */
export function normalizeAccountGuardrails(raw: unknown): AccountGuardrails {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw guardrailError("guardrails must be an object");
  const input = raw as Record<string, unknown>;
  if (!Array.isArray(input.grants)) throw guardrailError("guardrails grants must be a list");
  const grants = normalizeRemoteGrants(input.grants as string[]);
  for (const capability of grants) {
    if (!GUARDRAIL_GRANTABLE.includes(capability)) throw guardrailError(`capability cannot be granted: ${capability}`);
  }
  if (!Array.isArray(input.models) || input.models.length > 50) throw guardrailError("guardrails models must be a list");
  const seen = new Set<string>();
  const models: HarnessModelRef[] = [];
  for (const entry of input.models as unknown[]) {
    if (!entry || typeof entry !== "object") throw guardrailError("guardrails model is invalid");
    const row = entry as Record<string, unknown>;
    const model: HarnessModelRef = {
      harnessId: guardrailText(row.harnessId, "harnessId"),
      providerID: guardrailText(row.providerID, "providerID"),
      modelID: guardrailText(row.modelID, "modelID"),
    };
    const key = `${model.harnessId}\u0000${model.providerID}\u0000${model.modelID}`;
    if (seen.has(key)) continue;
    seen.add(key);
    models.push(model);
  }
  if (input.approvals !== "none" && input.approvals !== "once") throw guardrailError("guardrails approvals must be none or once");
  return { grants, models, approvals: input.approvals };
}

/** The allowed entry matching a requested model, or undefined. A harness, when
 *  known, must match too: the same provider model on another harness is a
 *  different execution route. */
export function guardrailModel(
  guardrails: Pick<AccountGuardrails, "models">,
  requested: { harnessId?: string; providerID: string; modelID: string },
): HarnessModelRef | undefined {
  return guardrails.models.find((model) => model.providerID === requested.providerID
    && model.modelID === requested.modelID
    && (requested.harnessId === undefined || model.harnessId === requested.harnessId));
}

// ---------------------------------------------------------------- account limits

/**
 * Instance-owner limits for any account except an instance owner. Independent
 * of Protected mode (`AccountGuardrails`): an account may be limited, guarded,
 * both or neither. Every field is a ceiling enforced server-side; `null` means
 * "no limit" for that field.
 * - `projects`: the only project ids the account can see or use, in any
 *   Space; sessions follow their project. Empty = no project.
 * - `createProjects`: `false` stops the account adding, creating or cloning
 *   projects; `null` allows it. A project list also rules out adding projects,
 *   because a new project could never be on that list.
 * - `harnesses`: the only harness ids its chats may run on. The first entry is
 *   used when a chat does not pin one. Empty = no assistant.
 * - `messagesPerDay` / `chatsPerDay`: counted per server-local day.
 */
export interface AccountLimits {
  projects: string[] | null;
  createProjects: boolean | null;
  harnesses: string[] | null;
  messagesPerDay: number | null;
  chatsPerDay: number | null;
  /** People separation (Spaces §14.7): this person's agents and terminals take
   *  their Git, GitHub and SSH identity from their own private home instead of
   *  the host's. Present only when on, so limits without it keep their shape. */
  separated?: true;
}

export interface AccountUsageToday {
  /** Server-local `YYYY-MM-DD`. */
  day: string;
  messages: number;
  chats: number;
}

export interface AccountLimitsDto {
  userId: string;
  /** null = no limits. */
  limits: AccountLimits | null;
  /** Optimistic-concurrency witness; 0 before the first write. */
  revision: number;
  usage: AccountUsageToday;
}

export const ACCOUNT_LIMIT_MAX_IDS = 200;
export const ACCOUNT_LIMIT_MAX_PER_DAY = 100_000;

const limitIds = (value: unknown, label: string): string[] | null => {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > ACCOUNT_LIMIT_MAX_IDS) throw guardrailError(`limits ${label} must be a list or null`);
  return [...new Set(value.map((entry) => guardrailText(entry, label)))];
};
const limitCount = (value: unknown, label: string): number | null => {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > ACCOUNT_LIMIT_MAX_PER_DAY) {
    throw guardrailError(`limits ${label} must be a whole number or null`);
  }
  return value;
};
/** `false` limits; `true` and `null` both mean no limit, stored as null. */
const limitFlag = (value: unknown, label: string): boolean | null => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw guardrailError(`limits ${label} must be true, false or null`);
  return value ? null : false;
};

/** `true` separates; `false`, `null` and absent all mean not separated. */
const limitSeparated = (value: unknown): boolean => {
  if (value === null || value === undefined) return false;
  if (typeof value !== "boolean") throw guardrailError("limits separated must be true, false or null");
  return value;
};

/** Validate untrusted input into canonical limits. Throws `invalid-input`. */
export function normalizeAccountLimits(raw: unknown): AccountLimits {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw guardrailError("limits must be an object");
  const input = raw as Record<string, unknown>;
  return {
    projects: limitIds(input.projects ?? null, "projects"),
    createProjects: limitFlag(input.createProjects ?? null, "createProjects"),
    harnesses: limitIds(input.harnesses ?? null, "harnesses"),
    messagesPerDay: limitCount(input.messagesPerDay ?? null, "messagesPerDay"),
    chatsPerDay: limitCount(input.chatsPerDay ?? null, "chatsPerDay"),
    ...(limitSeparated(input.separated) ? { separated: true as const } : {}),
  };
}

/** Limits with every field null restrict nothing; store them as removed. */
export const accountLimitsEmpty = (limits: AccountLimits): boolean =>
  limits.projects === null && limits.createProjects === null && limits.harnesses === null
  && limits.messagesPerDay === null && limits.chatsPerDay === null && limits.separated !== true;

/** Does the owner keep this account apart from the host's own logins? */
export const accountLimitSeparated = (limits: AccountLimits | null): boolean => limits?.separated === true;

export const accountLimitAllowsProject = (limits: AccountLimits | null, projectId: string): boolean =>
  !limits || limits.projects === null || limits.projects.includes(projectId);

export const accountLimitAllowsHarness = (limits: AccountLimits | null, harnessId: string): boolean =>
  !limits || limits.harnesses === null || limits.harnesses.includes(harnessId);

// ---------------------------------------------------------------- account permissions

/**
 * Installation-wide authority the instance owner hands to another account.
 * Default-deny: an account without an entry has none of them, and an instance
 * owner implicitly holds all of them.
 * - `harnesses.manage`: turn harnesses on/off and reorder them for its Spaces,
 *   add its own private harness accounts (native logins) and choose who may
 *   use shared ones.
 * - `harnesses.personal`: add, rename and remove its own private harness
 *   accounts, and nothing else.
 */
export type AccountPermission = "harnesses.manage" | "harnesses.personal";

export const ACCOUNT_PERMISSIONS: readonly AccountPermission[] = ["harnesses.manage", "harnesses.personal"];

export const isAccountPermission = (value: unknown): value is AccountPermission =>
  typeof value === "string" && (ACCOUNT_PERMISSIONS as readonly string[]).includes(value);

export interface AccountPermissionsDto {
  userId: string;
  permissions: AccountPermission[];
  /** Optimistic-concurrency witness; 0 before the first write. */
  revision: number;
}

/** Validate untrusted input into a canonical, ordered permission list. */
export function normalizeAccountPermissions(raw: unknown): AccountPermission[] {
  if (!Array.isArray(raw) || raw.length > ACCOUNT_PERMISSIONS.length * 4) {
    throw guardrailError("permissions must be a list");
  }
  for (const entry of raw) {
    if (!isAccountPermission(entry)) throw guardrailError(`unknown permission: ${String(entry)}`);
  }
  return ACCOUNT_PERMISSIONS.filter((permission) => raw.includes(permission));
}

/** Who may use one harness account: a private owner, or a shared account's
 *  allowlists. Absent everywhere = every person in every Space. */
export type HarnessAccessRule = Pick<HarnessDescriptor, "accountOwnerUserId" | "accountAllowedUserIds" | "accountAllowedSpaceIds">;

/** A harness the caller may see and pick in a Space: a private account
 *  harness only for the account that added it; a shared one when its
 *  allowlists (absent = everyone, every Space) name the caller and the Space.
 *  An allowlisted Space is never matched without a Space. */
export const harnessVisibleToUser = (
  descriptor: HarnessAccessRule,
  userId: string | undefined,
  spaceId: string | undefined,
): boolean => descriptor.accountOwnerUserId
  ? descriptor.accountOwnerUserId === userId
  : (!descriptor.accountAllowedUserIds || (!!userId && descriptor.accountAllowedUserIds.includes(userId)))
    && (!descriptor.accountAllowedSpaceIds || (!!spaceId && descriptor.accountAllowedSpaceIds.includes(spaceId)));

/** A harness the caller may see, pick and run on in a Space under its account
 *  limits: its own private login always, a shared harness only when its
 *  allowlists admit the caller and Space and the owner's list (null = every
 *  harness) names it, and never another user's private login. */
export const harnessUsableByUser = (
  descriptor: Pick<HarnessDescriptor, "id"> & HarnessAccessRule,
  userId: string | undefined,
  allowedHarnesses: readonly string[] | null | undefined,
  spaceId: string | undefined,
): boolean => descriptor.accountOwnerUserId
  ? descriptor.accountOwnerUserId === userId
  : harnessVisibleToUser(descriptor, userId, spaceId) && (!allowedHarnesses || allowedHarnesses.includes(descriptor.id));

/** Limits on the allowlists of one shared harness account. */
export const HARNESS_ACCESS_LIST_MAX = 64;
const HARNESS_ACCESS_ID = /^[A-Za-z0-9][A-Za-z0-9_:.-]{0,199}$/;

/** Validate one untrusted allowlist: `null`, absent or empty = no restriction
 *  (undefined); otherwise a de-duplicated list of syntactically valid ids. */
export function normalizeHarnessAccessList(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > HARNESS_ACCESS_LIST_MAX) {
    throw guardrailError(`${label} must be a list of up to ${HARNESS_ACCESS_LIST_MAX} ids`);
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || !HARNESS_ACCESS_ID.test(entry) || entry.startsWith("system:")) {
      throw guardrailError(`${label} contains an invalid id`);
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return out.length ? out : undefined;
}

/** Body of `PUT /api/<package>/accounts/:id/access` (shared accounts only). */
export interface HarnessAccountAccessUpdate {
  /** People who may use the account; null or [] = everyone. */
  allowedUserIds: string[] | null;
  /** Spaces it may be used in; null or [] = every Space. */
  allowedSpaceIds: string[] | null;
}

/** Server service `harness.person-defaults`, provided by harness-runtime and
 *  read by the session facade: the acting person's saved default harness, only
 *  while it is registered, enabled in the context's Space and usable by them
 *  there (private owner, shared allowlists, account limits). */
export interface HarnessPersonDefaults {
  usableDefault(ctx: SpaceContext): Promise<string | undefined>;
}
export const HARNESS_PERSON_DEFAULTS_SERVICE = "harness.person-defaults";

/** `GET|PUT /api/harnesses/default`: the caller's own default harness for new
 *  chats that pin none. Stored with the person, never with a Space. */
export interface PersonHarnessDefaultDto {
  /** The saved choice; null = none. */
  harnessId: string | null;
  /** The saved choice is usable by the caller in the current Space now; an
   *  unusable choice is kept but ignored until it is usable again. */
  usable: boolean;
}

/** What a harness install or sign-in terminal does. Sign-in also covers
 *  signing in again or switching the account. */
export type HarnessSetupAction = "install" | "sign-in";

/** `GET /api/harnesses/:id/setup-terminal?action=&projectId=` previews and
 *  `POST /api/harnesses/:id/setup-terminal {action, projectId}` opens the
 *  terminal. The server picks the command and the machine, so the preview is
 *  exactly what runs. `remote` = the project's SSH host, where its chats run
 *  this harness on the host's own sign-in; otherwise this machine. */
export interface HarnessSetupTerminalPreviewDto {
  harnessId: string;
  action: HarnessSetupAction;
  target: "local" | "remote";
  command: string;
  /** The sign-in confirms through a one-time code entered in any browser,
   *  because the caller's browser is not on the machine that signs in. */
  deviceCode?: boolean;
}

export interface HarnessSetupTerminalDto extends HarnessSetupTerminalPreviewDto {
  terminalId: string;
  projectId: string;
  title: string;
}

/** The machine a harness install runs on, for plain-language copy ("this
 *  Mac", "your SSH host build-box"). `os` is the server's own platform for a
 *  local install; an SSH host is always POSIX and named by its label. */
export type HarnessInstallMachine =
  | { kind: "local"; os: "darwin" | "win32" | "linux" | "other" }
  | { kind: "remote"; label: string };

/** `GET /api/harnesses/:id/install?projectId=`: what an automatic install
 *  would run, and where. The server picks both; the preview is exactly what
 *  runs, and the browser never sends a command. */
export interface HarnessInstallPreviewDto {
  harnessId: string;
  harnessName: string;
  target: "local" | "remote";
  machine: HarnessInstallMachine;
  command: string;
  /** Hosts the installer downloads from, read from the command itself
   *  (`antigravity.google`, `nodejs.org`, `registry.npmjs.org`, …). */
  sources: string[];
  /** The caller's browser runs on the machine that installs (direct loopback),
   *  so copy may say "this computer". */
  browserOnMachine: boolean;
  /** The harness's own setup guide, for a person who prefers to do it by hand. */
  setupUrl?: string;
  /** This server starts no installer (the workstation edition): the person
   *  runs `command` themselves. An Install request would be refused. */
  manualOnly?: true;
}

/** Where a background install got to. `queued` = another install on the same
 *  machine runs first (installers may share a Node.js download);
 *  `verifying` = the installer exited 0 and Polyth is checking that it now
 *  finds the CLI. */
export type HarnessInstallPhase = "queued" | "running" | "verifying" | "succeeded" | "failed" | "cancelled";

/** Why an install failed, for plain-language help. Classified from the exit
 *  and the installer's own words; `unknown` keeps the raw output as the
 *  explanation. */
export type HarnessInstallFailureKind =
  | "network"
  | "permission"
  | "disk-space"
  | "unsupported-platform"
  | "checksum"
  | "prerequisite"
  | "timeout"
  | "not-found-after-install"
  | "interrupted"
  | "unknown";

/** One background install (`POST|GET|DELETE /api/harnesses/:id/install`,
 *  `GET /api/harnesses/installs`). Installs are machine-wide: one per harness
 *  and machine at a time; a second start joins the running one. Only a
 *  harness manager sees them. */
export interface HarnessInstallDto extends HarnessInstallPreviewDto {
  id: string;
  phase: HarnessInstallPhase;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  /** The installer's latest meaningful line, ANSI-free, for a one-line
   *  activity hint. Absent until it prints something useful. */
  activity?: string;
  /** Bounded ANSI-free tail of the installer's merged output. */
  output: string;
  /** The output tail dropped older text. */
  truncated?: boolean;
  /** `message` is plain English for logs and fallbacks; `tool` names what a
   *  `prerequisite` failure is missing (`curl`, `bash`, …). */
  failure?: { kind: HarnessInstallFailureKind; message: string; tool?: string };
  /** What Polyth found after a successful run. */
  result?: { installed: boolean; version?: string; state: HarnessAvailabilityState };
}

/** Account-level capability ceiling carried by a guarded principal. */
export function principalAccountGrants(principal: AuthPrincipal): readonly string[] | undefined {
  return principal.kind === "ui-session" || principal.kind === "paired-device" || principal.kind === "access-token"
    ? principal.accountGrants
    : undefined;
}

/** A paired device its owner trusts like this computer. A guarded account's
 *  ceiling still binds its devices. */
export function principalHasFullAccess(principal: AuthPrincipal): boolean {
  return principal.kind === "paired-device" && !principal.accountGrants
    && principal.grants.includes(REMOTE_CAPABILITY.deviceFullAccess);
}

/** Principals that only reach the default-deny remote route table. */
export function isGrantBoundPrincipal(principal: AuthPrincipal): boolean {
  return (principal.kind === "paired-device" && !principalHasFullAccess(principal)) || principal.kind === "access-token";
}

/** Bearer tokens a paired phone fetches over Polyth Link for its Apple Watch,
 *  so the watch can reach this server's public HTTPS origin itself. One per
 *  device; it dies with the device's grant. */
export const COMPANION_TOKEN_PREFIX = "pwc_";

/** The most a companion token may carry: what the watch routes need, never
 *  more than the issuing device itself holds. */
export const WATCH_COMPANION_GRANTS: readonly string[] = Object.freeze([
  REMOTE_CAPABILITY.coreProjectsRead,
  REMOTE_CAPABILITY.coreSessionsRead,
  REMOTE_CAPABILITY.coreSessionsMessage,
  REMOTE_CAPABILITY.coreSessionsCreate,
  REMOTE_CAPABILITY.coreSessionsControl,
  REMOTE_CAPABILITY.coreRequestsRespond,
  REMOTE_CAPABILITY.coreNotificationsRead,
  REMOTE_CAPABILITY.dictationUse,
  REMOTE_CAPABILITY.watchAgents,
  REMOTE_CAPABILITY.watchCoach,
]);

const COMPANION_NOTIFICATION = /^\/api\/notifications\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMPANION_WATCH = /^\/api\/watch\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/;

/** Paths a companion token reaches: the watch package's routes and the read
 *  of one notification. `path` excludes the query. A dot segment or an
 *  encoded byte is refused before any route table is consulted. */
export function companionPathAllowed(method: string, path: string): boolean {
  if (path.length > 1024 || path.split("/").some((segment) => segment === "." || segment === "..")) return false;
  if (method === "GET" && COMPANION_NOTIFICATION.test(path)) return true;
  return (method === "GET" || method === "POST") && COMPANION_WATCH.test(path);
}

/** Local web UI principals keep existing unrestricted WS/HTTP behavior unless
 *  their account carries guardrails; a full-access device behaves the same. */
export function isLocalUiPrincipal(principal: AuthPrincipal): boolean {
  return principal.kind === "local-user" || principal.kind === "ui-session" || principalHasFullAccess(principal);
}

/** Capability check for paired devices and guarded accounts. Unguarded local
 *  UI principals are unrestricted. */
export function principalAllowsRemoteCapability(principal: AuthPrincipal, capability: string): boolean {
  const ceiling = principalAccountGrants(principal);
  if (ceiling && !ceiling.includes(capability)) return false;
  if (isLocalUiPrincipal(principal)) return true;
  if (principal.kind === "paired-device" || principal.kind === "access-token") return principal.grants.includes(capability);
  return false;
}

export type PolythLinkTransport = "direct" | "relay";
export type PolythLinkPathPolicy = "direct-preferred" | "relay-only" | "air-gapped";

export interface PolythLinkCandidate {
  kind: "iroh";
  endpointId: string;
  relayUrls: string[];
  directAddresses?: string[];
  priority: number;
  policy: "direct-preferred" | "relay-only";
}

export interface PolythPairingTicketV1 {
  version: 1;
  kind: "polyth-link-pair";
  pairingId: string;
  inviteSecret: string;
  host: { endpointId: string; label?: string };
  issuedAt: string;
  expiresAt: string;
  protocol: { alpn: typeof POLYTH_LINK_ALPN; minVersion: 1; maxVersion: 1 };
  candidates: PolythLinkCandidate[];
}

export type PairingHostState =
  | "created"
  | "claimed"
  | "proof-verified"
  | "waiting-device-confirmation"
  | "waiting-host-confirmation"
  | "committing"
  | "committed"
  | "expired"
  | "cancelled"
  | "rejected"
  | "failed";

export interface PairingDevicePreview {
  label: string;
  platform?: string;
  model?: string;
  appVersion?: string;
  endpointFingerprint: string;
}

export interface PairingOfferDto {
  pairing: {
    id: string;
    expiresAt: string;
    safetyPhrase: string[] | null;
    state: PairingHostState;
  };
  ticket: string;
  /** The v1 pairing link people copy. The QR code itself (`qrModules`) shows
   *  the compact v2 form of the same ticket; see docs/protocols/polyth-link-v1.md. */
  qrPayload: string;
}

export interface PairingStateDto {
  id: string;
  state: PairingHostState;
  expiresAt: string;
  device?: PairingDevicePreview;
  safetyPhrase: string[] | null;
  requestedGrants: string[];
  deviceConfirmed: boolean;
  hostConfirmed: boolean;
  transport?: PolythLinkTransport;
}

export interface TunnelDeviceDto {
  id: string;
  label: string;
  platform?: string;
  model?: string;
  appVersion?: string;
  endpointFingerprint: string;
  createdAt: number;
  updatedAt: number;
  lastSeenAt?: number;
  revokedAt?: number;
  grantRevision: number;
  grants: string[];
  lastTransport?: PolythLinkTransport;
  online: boolean;
  activeConnectionCount: number;
}

export interface TunnelStatusDto {
  enabled: boolean;
  available: boolean;
  pairingAvailable: boolean;
  hostBinaryFound: boolean;
  hostProcessReady: boolean;
  endpointBound: boolean;
  ingressReady: boolean;
  activePolicy: PolythLinkPathPolicy | null;
  mode: PolythLinkPathPolicy;
  hostFingerprint: string | null;
  fingerprint: string | null;
  relayConfigured: boolean;
  identityAvailable: boolean;
  identityError?: string;
  lastErrorCode?: string;
  unsupportedPlatform?: boolean;
  activeConnections: number;
  activeDevices: number;
  directConnections: number;
  relayConnections: number;
}

export interface TunnelDiagnosticsDto {
  appVersion: string;
  irohVersion: string;
  hostFingerprint: string | null;
  relayUrls: string[];
  path?: PolythLinkTransport;
  rttMs?: number;
  recentErrors: string[];
  grantRevision?: number;
  packageStatus: string;
}

export interface PackageEvent {
  packageId: string;
  type: string;
  revision: number;
  data: JsonObject;
}

export type PolythLinkErrorCode =
  | "pairing-invalid"
  | "pairing-expired"
  | "pairing-claimed"
  | "pairing-cancelled"
  | "pairing-rejected"
  | "pairing-confirmation-required"
  | "pairing-storage-failed"
  | "host-identity-mismatch"
  | "host-identity-corrupt"
  | "host-identity-rotated"
  | "device-unknown"
  | "device-revoked"
  | "device-grant-denied"
  | "device-grant-stale"
  | "relay-unreachable"
  | "direct-unreachable"
  | "transport-unavailable"
  | "transport-outcome-unknown"
  | "transport-protocol-error"
  | "transport-version-unsupported"
  | "proxy-bootstrap-invalid"
  | "proxy-session-invalid"
  | "proxy-origin-denied"
  | "request-path-denied"
  | "request-header-invalid"
  | "request-too-large"
  | "request-rate-limited"
  | "stream-limit-exceeded"
  | "forbidden"
  | "unauthorized";

export interface PolythLinkErrorDto {
  error: PolythLinkErrorCode;
  message: string;
  retryable: boolean;
  detail?: string;
}

// ---------------------------------------------------------------- handoff bridge

export interface ContextSourceDescriptorDto {
  id: string;
  label: string;
  description: string;
  defaultOn?: boolean;
}

export interface ContextBundleSourceDto {
  id: string;
  params?: JsonObject;
  tokens: number;
  fingerprint: string;
  status: "ok" | "missing" | "error";
  error?: string;
}

export interface ContextBundleWarningDto {
  tokens: number;
  largestSources: Array<{ id: string; label: string; tokens: number }>;
}

export interface ContextBundleSectionDto {
  id: string;
  sourceId: string;
  title: string;
  body: string;
  tokens: number;
  fingerprint: string;
}

export interface ContextBundleOmissionDto {
  sourceId: string;
  label: string;
  total: number;
  included: number;
  omitted: number;
  reason: string;
}

export interface ContextBundleDto {
  id: string;
  projectId: string;
  sessionId: string;
  presetId: string;
  label: string;
  instruction: string;
  sections: ContextBundleSectionDto[];
  sources: ContextBundleSourceDto[];
  markdown: string;
  tokens: number;
  createdAt: number;
  fingerprints: Record<string, string>;
  omissions?: ContextBundleOmissionDto[];
  warning?: ContextBundleWarningDto;
}

export interface HandoffPresetDto {
  id: string;
  label: string;
  instruction: string;
  sources: Array<{ id: string; params?: JsonObject }>;
}

export interface HandoffResultImportedData {
  provenance: {
    /** Written by the Chat Workspace package (now an external repository);
     *  kept so recorded handoff results stay readable. */
    sourceKind: "chat-workspace";
    provider: string;
    profileName: string;
    tabTitle?: string;
    bundleId?: string;
    bundleLabel?: string;
  };
  textHash: string;
}

export interface HandoffBundleStaleDto {
  stale: boolean;
  staleSources: Array<{ id: string; reason: string }>;
}

// ---------------------------------------------------------------------------
// Canonical model + attachment control rules.
//
// These are pure decisions every layer has to agree on: which delivery
// modality an attachment ref is, what the harness ∩ model ∩ remote-policy
// intersection actually supports, and whether a (model, variant) pair is
// sendable. They live on the contract surface because the browser, the
// admission path and every adapter must apply the SAME rule — a composer that
// offers what the send refuses, or a variant honoured on one path and dropped
// on another, is the bug this prevents. `@polyth/harness-runtime` re-exports
// them so adapters keep one import site.
// ---------------------------------------------------------------------------

const MODEL_INPUT_MODALITIES = new Set<AttachmentModality>(["image", "pdf", "audio"]);

/** Classify one attachment ref into a delivery modality. */
export const attachmentModality = (ref: AttachmentRef): AttachmentModality | undefined => {
  if (ref.kind === "browser-context") {
    const shot = ref.browserContext?.crop ?? ref.browserContext?.screenshot;
    if (shot?.mime?.startsWith("image/")) return "image";
    return undefined;
  }
  // Presentational `/api/files/raw` URLs on path attachments must not win over
  // mime/kind. True link attachments use kind: "url".
  if (ref.kind === "url") return "url";
  if (ref.mime?.startsWith("image/") || ref.kind === "image") return "image";
  if (ref.mime === "application/pdf") return "pdf";
  if (ref.mime?.startsWith("audio/")) return "audio";
  if (ref.path || ref.kind === "file" || ref.kind === "range") return "file";
  if (ref.url) return "url";
  return undefined;
};

const modalityFromCapability = (cap: string): AttachmentModality | undefined => {
  if (cap === "input:image") return "image";
  if (cap === "attachment" || cap === "input:file") return "file";
  if (cap === "input:pdf") return "pdf";
  if (cap === "input:audio") return "audio";
  if (cap === "input:url") return "url";
  return undefined;
};

const intersectSupport = (
  a: FeatureSupport | undefined,
  b: FeatureSupport | undefined,
): FeatureSupport | undefined => {
  if (a === "unsupported" || b === "unsupported") return "unsupported";
  if (a === "emulated" || b === "emulated") return "emulated";
  if (a === "native" && b === "native") return "native";
  return undefined;
};

export interface EffectiveAttachmentDelivery {
  support: Partial<Record<AttachmentModality, FeatureSupport>>;
  /** Modalities Polyth itself converts to prompt text because neither the
   *  harness nor the model takes them natively. Their support reads
   *  `emulated`; the ref never reaches the adapter. */
  projected: AttachmentModality[];
}

/**
 * Intersection of harness capabilities, model capabilities, and remote policy,
 * plus Polyth's own fallbacks. A PDF that the harness or model cannot take
 * natively is still deliverable: the server extracts its text layer into the
 * prompt, so every harness accepts a PDF wherever Polyth can read its bytes.
 */
export const effectiveAttachmentDelivery = (
  harness: RuntimeCapabilities,
  modelCapabilities: readonly string[] | undefined,
  remote: boolean,
  materializeAvailable = false,
): EffectiveAttachmentDelivery => {
  const support = intersectedAttachmentSupport(harness, modelCapabilities, remote, materializeAvailable);
  const projected: AttachmentModality[] = [];
  if (support.pdf === undefined && (!remote || materializeAvailable)) {
    support.pdf = "emulated";
    projected.push("pdf");
  }
  return { support, projected };
};

/** Intersection of harness capabilities, model capabilities, and remote policy. */
export const effectiveAttachmentSupport = (
  harness: RuntimeCapabilities,
  modelCapabilities: readonly string[] | undefined,
  remote: boolean,
  materializeAvailable = false,
): Partial<Record<AttachmentModality, FeatureSupport>> =>
  effectiveAttachmentDelivery(harness, modelCapabilities, remote, materializeAvailable).support;

const intersectedAttachmentSupport = (
  harness: RuntimeCapabilities,
  modelCapabilities: readonly string[] | undefined,
  remote: boolean,
  materializeAvailable: boolean,
): Partial<Record<AttachmentModality, FeatureSupport>> => {
  const harnessModalities = harness.attachments?.modalities ?? {};
  const modelModalities = new Map<AttachmentModality, FeatureSupport>();
  for (const cap of modelCapabilities ?? []) {
    const modality = modalityFromCapability(cap);
    if (modality) modelModalities.set(modality, "native");
  }
  const result: Partial<Record<AttachmentModality, FeatureSupport>> = {};
  const keys = new Set<AttachmentModality>([
    ...Object.keys(harnessModalities) as AttachmentModality[],
    ...modelModalities.keys(),
  ]);
  for (const modality of keys) {
    const harnessSupport = harnessModalities[modality];
    const modelSupport = modelModalities.get(modality);
    if (!harnessSupport || harnessSupport === "unsupported") continue;
    if (MODEL_INPUT_MODALITIES.has(modality)
      && modelCapabilities !== undefined
      && modelSupport === undefined) continue;
    if (modelSupport === "unsupported") continue;
    if (remote && (modality === "file" || modality === "pdf" || modality === "audio")) {
      if (!materializeAvailable) continue;
      const intersected = intersectSupport(harnessSupport, modelSupport ?? "native");
      if (intersected) result[modality] = intersected === "native" ? "emulated" : intersected;
      continue;
    }
    const intersected = intersectSupport(harnessSupport, modelSupport ?? "native");
    if (intersected) result[modality] = intersected;
  }
  return result;
};

export type ModelSelection =
  | {
    ok: true;
    /** Absent when the catalog could not answer for this harness. */
    descriptor?: ModelDescriptor;
    /** Absent means "use the backend's own default reasoning mode". */
    variant?: string;
  }
  | { ok: false; code: Extract<TurnRejectionCode, "invalid-model" | "invalid-variant">; message: string };

const belongsToHarness = (descriptor: ModelDescriptor, harnessId?: string): boolean =>
  harnessId === undefined || descriptor.harnessId === undefined || descriptor.harnessId === harnessId;

/** The models a harness can actually route to, in catalog order. */
export const harnessModels = (
  catalog: readonly ModelDescriptor[],
  harnessId?: string,
): ModelDescriptor[] => catalog.filter((descriptor) => belongsToHarness(descriptor, harnessId));

/**
 * Find the descriptor a ref names. Provider + model are both identity fields;
 * adapters whose native protocol omits a provider must normalize one before
 * publishing their canonical catalog.
 */
export const findModelDescriptor = (
  catalog: readonly ModelDescriptor[],
  ref: Pick<ModelRef, "providerID" | "modelID">,
  harnessId?: string,
): ModelDescriptor | undefined => {
  const rows = harnessModels(catalog, harnessId).filter((descriptor) => descriptor.providerID === ref.providerID);
  const exact = rows.find((descriptor) => descriptor.modelID === ref.modelID);
  if (exact) return exact;
  // A name the harness resolves itself (a model saved before a rename, or
  // offered under another name while its catalog loaded) selects the row that
  // claims it, unless more than one does.
  const claimed = rows.filter((descriptor) => descriptor.aliases?.includes(ref.modelID));
  return claimed.length === 1 ? claimed[0] : undefined;
};

/**
 * Validate a model + variant selection against a harness catalog.
 *
 * An empty catalog for the harness means "not discoverable right now", not
 * "no such model": validation defers to the adapter rather than inventing a
 * rejection the user cannot act on.
 */
export function resolveModelSelection(
  catalog: readonly ModelDescriptor[],
  ref: ModelRef | undefined,
  harnessId?: string,
): ModelSelection {
  if (!ref) return { ok: true };
  const known = harnessModels(catalog, harnessId);
  const descriptor = findModelDescriptor(catalog, ref, harnessId);
  const variant = ref.variant?.trim() ? ref.variant : undefined;
  if (!descriptor) {
    if (known.length === 0) return { ok: true, ...(variant ? { variant } : {}) };
    return {
      ok: false,
      code: "invalid-model",
      message: `${ref.modelID} is not available on this engine. Pick a model from the list.`,
    };
  }
  if (!variant) return { ok: true, descriptor };
  const variants = descriptor.variants ?? [];
  if (!variants.includes(variant)) {
    return {
      ok: false,
      code: "invalid-variant",
      message: variants.length
        ? `${descriptor.name} does not offer the "${variant}" thinking level. Choose one of: ${variants.join(", ")}.`
        : `${descriptor.name} does not offer a thinking level.`,
    };
  }
  return { ok: true, descriptor, variant };
}

/**
 * Reconcile a remembered variant against the model that is actually selected.
 * `reconciled` is true when the request could not be honoured, so the caller
 * can show the effective value instead of keeping a stale one.
 */
export function resolveVariantPreference(
  descriptor: Pick<ModelDescriptor, "variants" | "defaultVariant"> | undefined,
  requested: string | undefined,
): { variant?: string; reconciled: boolean } {
  const variants = descriptor?.variants ?? [];
  const wanted = requested?.trim() ? requested : undefined;
  if (variants.length === 0) return { reconciled: wanted !== undefined };
  if (wanted && variants.includes(wanted)) return { variant: wanted, reconciled: false };
  const fallback = descriptor?.defaultVariant && variants.includes(descriptor.defaultVariant)
    ? descriptor.defaultVariant
    : undefined;
  return { ...(fallback ? { variant: fallback } : {}), reconciled: wanted !== undefined };
}

/** Elements that only appear in a rendered HTML document, never in ordinary
 *  prose, so an incidental `<` in a message is left untouched. */
const MARKUP_BODY = /<\s*(?:!doctype\s+html|html|head|body|title|h[1-6]|p|div|center|br|table|pre)\b/i;

// The title and tag scans below walk the text with indexOf instead of lazy
// `[^>]*` / `[\s\S]*?` patterns: an unterminated `<title` or `<script` repeated
// many times would make those patterns rescan the rest of the body from every
// opener. Each scan is linear because a missing ">" or closing tag ends it.
const matchesAt = (text: string, at: number, word: string): boolean =>
  text.slice(at, at + word.length).toLowerCase() === word;

/** The text of the first `<title ...>...</title>` element, if any. */
function markupTitle(html: string): string | undefined {
  const closing = /<\/title>/gi;
  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at + 1)) {
    if (!matchesAt(html, at + 1, "title")) continue;
    const open = html.indexOf(">", at + 6);
    if (open === -1) return undefined;
    closing.lastIndex = open + 1;
    const end = closing.exec(html);
    return end ? html.slice(open + 1, end.index) : undefined;
  }
  return undefined;
}

/** The text with `<script>`/`<style>` elements and every remaining tag replaced by a space. */
function markupVisibleText(html: string): string {
  const unclosed = new Set<string>();
  let out = "";
  let from = 0;
  let at = html.indexOf("<");
  while (at !== -1) {
    const name = ["script", "style"].find((word) => matchesAt(html, at + 1, word) && !/\w/.test(html[at + 1 + word.length] ?? " "));
    if (name && !unclosed.has(name)) {
      const open = html.indexOf(">", at + 1 + name.length);
      const close = open === -1 ? null : new RegExp(`</${name}>`, "gi");
      if (close) close.lastIndex = open + 1;
      const end = close?.exec(html);
      if (end) {
        out += `${html.slice(from, at)} `;
        from = end.index + end[0].length;
        at = html.indexOf("<", from);
        continue;
      }
      // Without a ">" or a closing tag here there is none later either.
      if (open === -1) break;
      unclosed.add(name);
    }
    at = html.indexOf("<", at + 1);
  }
  out += html.slice(from);
  // Remaining tags: "<" up to the next ">" (an unclosed "<" is plain text).
  let text = "";
  let tail = 0;
  for (let lt = out.indexOf("<"); lt !== -1;) {
    const gt = out.indexOf(">", lt + 1);
    if (gt === -1) break;
    text += `${out.slice(tail, lt)} `;
    tail = gt + 1;
    lt = out.indexOf("<", tail);
  }
  return text + out.slice(tail);
}

export interface ErrorBodyTextOptions {
  /** Maximum returned length before an ellipsis is appended. */
  limit?: number;
}

/** A reference outside Unicode (or a surrogate) is kept as written rather than throwing. */
const markupCodePoint = (match: string, code: number): string =>
  code >= 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff) ? String.fromCodePoint(code) : match;

const decodeMarkupEntities = (text: string): string =>
  text
    .replace(/&nbsp;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/&#x([0-9a-f]+);/gi, (match, hex: string) => markupCodePoint(match, Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (match, dec: string) => markupCodePoint(match, Number.parseInt(dec, 10)));

/**
 * Reduce a non-JSON HTTP error body to one readable line.
 *
 * Gateways and proxies answer with a full HTML page; embedding that page in an
 * `Error.message` leaks tags into any error surface. When the body renders as
 * markup, its `<title>` is the page's own short summary (for example
 * "504 Gateway Time-out"); otherwise the visible text is used. Plain text is
 * returned unchanged so punctuation and newlines survive.
 */
export function errorBodyText(body: string, options: ErrorBodyTextOptions = {}): string {
  const trimmed = body.trim();
  if (!trimmed || !MARKUP_BODY.test(trimmed)) return trimmed;
  const limit = options.limit ?? 200;
  const title = markupTitle(trimmed)?.trim();
  const visible = markupVisibleText(trimmed);
  const chosen = title || visible;
  const collapsed = decodeMarkupEntities(chosen).replace(/\s+/g, " ").trim();
  return collapsed.length > limit ? `${collapsed.slice(0, limit - 1).trimEnd()}…` : collapsed;
}
