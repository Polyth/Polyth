// Autonomous server-package discovery. Workspace feature packages opt in with
// a `"polyth": { "serverEntry": "./src/serverEntry.ts", "descriptor": ... }`
// marker in package.json; the entry default-exports a `registerPackage(host)`
// factory returning a `ServerPackage` (routes + enable/disable hooks). The
// server scans packages/*, loads every marked entry, and wires it into the
// package lifecycle — no static imports, descriptors, or manual registration
// in the composition root.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep, win32 } from "node:path";
import { pathToFileURL } from "node:url";
import { cap } from "@polyth/contracts";
import { OPTIONAL_EDITIONS } from "@polyth/contracts/edition";
import type {
  AgentCapabilityContributionRegistry,
  AgentRuntime,
  AuthPrincipal,
  AuthResolution,
  CapabilityKey,
  CreateIsolatedSessionInput,
  DelegatedIsolationDto,
  Disposable,
  HarnessSelection,
  IsolationMergeResultDto,
  IsolationStatusDto,
  IsolateSessionResultDto,
  JsonObject,
  ModelDescriptor,
  ModelRef,
  NotificationRecord,
  OpenCodeRuntimePolicyDto,
  PackageDescriptorDto,
  Plugin,
  ProjectService,
  RemoteAccessPolicy,
  RequestIngress,
  RewindFileKept,
  RewindFilesOutcome,
  RewindFilesPreview,
  RewindRestorePreview,
  RouteHandler,
  SessionEvent,
  WorkspaceCheckpointUnavailable,
  SessionIsolation,
  SessionPersistence,
  SessionPerson,
  SessionProjection,
  SessionStartRequest,
  StartSessionResult,
  SecureSafeService,
  SessionService,
  SessionPrivacy,
  SpaceContext,
  SpaceStorage,
  DeploymentProfile
} from "@polyth/contracts";
import type { RuntimeMutationStore } from "@polyth/session";
import type { TrustedServerPluginHost } from "./trustedServerEntry.ts";
import type { PairedSocketRegistry } from "./pairedSockets.ts";
import type { PeopleHost } from "./personConnections.ts";
import { packageScopedSecureSafe } from "./opaqueNamespace.ts";
import type { SettingsArea } from "./settingsTree.ts";

const err = (code: string, message: string) => Object.assign(new Error(message), { code });

// ---- server package contract ------------------------------------------------------

/** What a feature package's serverEntry returns; mirrors the server's
 *  packageLifecycle contract. `routes` is added to the route registry while the
 *  package is enabled and removed when it is disabled. */
export function localOnlyRemoteAccess(routeScopes: readonly string[]): RemoteAccessPolicy {
  return { routeScopes, http: [] };
}

/** What a feature package's serverEntry returns. Remote access is default-deny:
 *  omit `remoteAccess` and paired devices cannot reach the package. */
export interface ServerPackage {
  routes?: RouteHandler;
  remoteAccess?: RemoteAccessPolicy;
  /** Its settings page for agents; there while the package is enabled. */
  settings?: SettingsArea;
  /** The server start waits for this, one package after another: register here,
   *  and leave checks and upkeep to `afterStart`. */
  onEnable?: () => void | Promise<void>;
  /** Work that can wait until the server answers. Runs once the port is open,
   *  or right after `onEnable` for a package enabled later. Nobody waits for
   *  it, and requests are already served meanwhile: end it in `onDisable`. */
  afterStart?: () => void | Promise<void>;
  onDisable?: () => void | Promise<void>;
  /** Detach HTTP/WS ingress before the HTTP server drain. Packages that own
   *  upgraded sockets must implement this so `server.close()` is not pinned.
   *  A long pass over the data is told to end here too: `onDisable` waits. */
  stopIngress?: () => void | Promise<void>;
}

export type ServerPackageFactory = (
  host: ServerPackageHost,
) => ServerPackage | Promise<ServerPackage>;

// ---- shared core services on the host --------------------------------------------

/** Session fan-out to connected clients (structural mirror of the server's
 *  Broadcaster; events must already be persisted before they are broadcast). */
export interface ServerBroadcast {
  event(ev: SessionEvent): void;
  projection(p: SessionProjection): void;
  notification?(record: NotificationRecord): void;
  pluginChanged?(packageId: string): void;
  packageChanged?(pkg: PackageDescriptorDto): void;
  /** One repository's worktree topology changed. Scoped to the affected
   *  project so clients refetch that topology and nothing else. */
  worktreesChanged?(projectId: string): void;
}

/** Per-project agent-runtime pool (structural mirror of the server's pool). */
export interface ServerRuntimePool {
  /** `cwd` overrides the project root — that is how worktree sessions are isolated. */
  forProject(projectId: string, cwd?: string, targetHarnessId?: string): Promise<AgentRuntime>;
  forSession?(projection: SessionProjection, cwd: string, targetHarnessId?: string): Promise<AgentRuntime>;
  restartAll?(): Promise<number>;
  /** Release project-scoped utility runtimes acquired in `cwd` before that
   *  directory is deleted. Canonical session leases are not affected. */
  retireWorkspace?(cwd: string): Promise<void>;
  /** Whether any runtime of this canonical session is cached, starting or
   *  still being released (its native files may be in use). Reads only. */
  hasSessionRuntime?(sessionId: string): boolean;
}

/** A session's runtime plus the context needed to run one-shot completions on it. */
export interface SessionRuntimeBinding {
  rt: AgentRuntime;
  cwd: string;
  model?: ModelRef;
  agent?: string;
}

export interface ServerOneShotOptions {
  cwd: string;
  prompt: string;
  model?: ModelRef;
  agent?: string;
  timeoutMs?: number;
  /** Stable logical task identity for response-loss deduplication. */
  taskId?: string;
  /** Utility purpose forwarded on the turn so the adapter can recognise it
   *  (for example a native agent choice or a measured probe). */
  purpose?: string;
}

export interface ServerSmallModelOptions {
  cwd: string;
  prompt: string;
  systemPrompt?: string;
  model?: ModelRef;
  maxOutputTokens: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  responseSchema?: JsonObject;
  purpose?: string;
  /** Only the runtime's tool-less direct completion may answer. Without one the
   *  call fails `unsupported` instead of running the prompt as an agent turn —
   *  required whenever the prompt carries untrusted evidence. */
  requireDirect?: boolean;
}

export interface ServerSmallModelResult {
  text: string;
  providerID: string;
  modelID: string;
  inputTruncated: boolean;
  transport: "direct" | "compatibility";
  latencyMs: number;
  firstTokenMs?: number;
}

export type AppendEventOptions = Partial<
  Pick<SessionEvent, "ignorable" | "surfaceOp" | "sourceEventSeqs" | "producerPlugin">
>;

/** Handed to `onHttpServer` callbacks once the gateway's HTTP server exists. */
export interface HttpServerContext {
  server: import("node:http").Server;
  /** Public listener id, or `polyth-link` for the internal tunnel ingress. */
  listenerId: string;
  /** Canonical HTTP handler shared by the public listener and tunnel ingress. */
  dispatch(
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
    ingress: RequestIngress,
  ): Promise<void>;
  resolve(
    request: import("node:http").IncomingMessage,
    ingress: RequestIngress,
  ): AuthResolution;
  /** True when the upgrade may proceed. Uses the listener's trusted ingress. */
  authorize(request: import("node:http").IncomingMessage): boolean;
  /** Immutable identity accepted for this upgrade. */
  identity(request: import("node:http").IncomingMessage): AuthResolution;
  /** Re-read live paired-device grants. Null means the principal is gone/revoked. */
  refreshPrincipal(principal: AuthPrincipal): AuthPrincipal | null;
  /** Close matching paired-device sockets on revoke/disconnect. */
  pairedSockets: PairedSocketRegistry;
}

/** Cross-package service seam. Each discovered package constructs its own
 *  services during `registerPackage` and provides them under well-known keys
 *  (`serverServiceKey(name)`); the composition root only provides the few
 *  infrastructure seams packages cannot build themselves (voice settings,
 *  secure-safe, config applier, remote probe). Resolve dependencies lazily
 *  (inside `onEnable` or route handlers), never at `registerPackage` time —
 *  load order between packages is alphabetical, not dependency-sorted. */
export interface ServerServiceRegistry {
  /** Register a service instance. Throws on a duplicate id. */
  provide<T>(key: CapabilityKey<T>, service: T): void;
  get<T>(key: CapabilityKey<T>): T | undefined;
  /** Like `get`, but throws `not-found` when the service is missing. */
  require<T>(key: CapabilityKey<T>): T;
  ids(): string[];
}

/** Well-known id convention for shared server services: `polyth.service.<name>`. */
export const serverServiceKey = <T>(name: string): CapabilityKey<T> =>
  cap<T>(`polyth.service.${name}`);

/** Package-owned policy, consumed lazily by the managed physical runtime owner. */
export interface ServerOpenCodeRuntimePolicy {
  read(space: SpaceContext): OpenCodeRuntimePolicyDto;
  /** An absent Space id refreshes all currently materialized Spaces. */
  onChange(listener: (spaceId?: string) => void): Disposable;
}

export const SERVER_OPENCODE_RUNTIME_POLICY =
  serverServiceKey<ServerOpenCodeRuntimePolicy>("opencode.runtime-policy");

export interface ServerTurnCompletedEvent {
  sessionId: string;
  assistantText: string;
  userId?: string;
}

export interface ServerTurnCompletionBus {
  subscribe(
    listener: (event: ServerTurnCompletedEvent) => void | Promise<void>,
  ): Disposable;
}

export const SERVER_TURN_COMPLETION_BUS =
  serverServiceKey<ServerTurnCompletionBus>("session.turn-completed");

/** A turn began in a session, whoever sent its prompt. Published after its
 *  `turn/started` is durable; never for a keep-alive turn or a replayed
 *  event. Observation only. Optional: older hosts do not provide it. */
export interface ServerTurnStartedEvent {
  sessionId: string;
  turnId: string;
}

export interface ServerTurnStartedBus {
  subscribe(listener: (event: ServerTurnStartedEvent) => void | Promise<void>): Disposable;
}

export const SERVER_TURN_STARTED_BUS =
  serverServiceKey<ServerTurnStartedBus>("session.turn-started");

/** Every terminal turn stop, whatever its reason. Published after the stop
 *  is durable; a stop with a pending provider-limit resume is still
 *  published (listeners check `projection.resume`). Observation only. */
export interface ServerTurnStoppedEvent {
  sessionId: string;
  reason: "completed" | "aborted" | "error";
}

export interface ServerTurnStoppedBus {
  subscribe(listener: (event: ServerTurnStoppedEvent) => void | Promise<void>): Disposable;
}

export const SERVER_TURN_STOPPED_BUS =
  serverServiceKey<ServerTurnStoppedBus>("session.turn-stopped");

/** A live permission request that waits for a person's decision: no rule or
 *  automatic approval decided it (a decided answer that failed to deliver is
 *  never published), its card is published and the session waits. Published
 *  after the request is durable; requests re-published after a reconnect are
 *  not repeated. Observation only; an answer goes
 *  through the ordinary `replyPermission` of an authorized session facade. */
export interface ServerPermissionWaitingEvent {
  sessionId: string;
  requestId: string;
  /** False when the Space never answers automatically (it has a guarded
   *  member): nothing may approve this request for a person. */
  automaticAllowed: boolean;
}

export interface ServerPermissionWaitingBus {
  subscribe(listener: (event: ServerPermissionWaitingEvent) => void | Promise<void>): Disposable;
}

export const SERVER_PERMISSION_WAITING_BUS =
  serverServiceKey<ServerPermissionWaitingBus>("session.permission-waiting");

/** An open tool call has been quiet for a while (one minute before Polyth's
 *  silence stop by default) and nobody kept it running. Published once per
 *  quiet stretch, never for a kept call. Observation only: keeping it goes
 *  through an authorized facade's `keepToolRunning` (a judge passes
 *  `via: "judge"`); doing nothing lets the silence stop run at `stopsAt`.
 *  Read the call itself through that facade; this event names it only. */
export interface ServerToolQuietEvent {
  sessionId: string;
  callId: string;
  /** The call's tool name as the harness reported it. */
  tool: string;
  startedAt: number;
  /** When the call last showed activity (its start without progress frames). */
  quietSince: number;
  /** When the silence stop runs if nothing changes. */
  stopsAt: number;
  /** The session's Space (from its projection) when known. */
  spaceId?: string;
  projectId?: string;
}

export interface ServerToolQuietBus {
  subscribe(listener: (event: ServerToolQuietEvent) => void | Promise<void>): Disposable;
}

export const SERVER_TOOL_QUIET_BUS =
  serverServiceKey<ServerToolQuietBus>("session.tool-quiet");

/** Wake-ups for a package route that holds a request open until a chat moves
 *  (a client that can keep no WebSocket, like the watch). A wake is a hint and
 *  carries nothing: the route reads again through its own scoped services,
 *  which decide what the caller may see. Register before reading, so nothing
 *  that happens in between is missed. */
export interface ServerSessionWaits {
  /** The next stored event of this chat, `ms` (at most 30 s), or an abort. */
  event(sessionId: string, ms: number, signal?: AbortSignal): Promise<void>;
  /** The next change of any chat's summary. */
  projection(ms: number, signal?: AbortSignal): Promise<void>;
}

export const SERVER_SESSION_WAITS =
  serverServiceKey<ServerSessionWaits>("session.waits");

/** One armed wait of a chat (`SessionProjection.waits`). */
export interface ServerSessionWaitRef {
  spaceId: string;
  sessionId: string;
  id: string;
}

/** Who arms waits on chats (`SessionService.recordWait`) also lets go of one
 *  that a person cancels there (`SessionService.cancelWait`). */
export interface ServerSessionWaitOwners {
  /** `release` ends the wait so that it never wakes the chat, and answers
   *  whether it was this owner's. It throws when the wait may still fire: the
   *  chat then keeps showing it. The host records the end and who asked for
   *  it, so the owner does not. Register in `onEnable`, dispose in `onDisable`;
   *  a wait cancelled in between has its `session/wait-ended` in the chat's log. */
  register(release: (wait: ServerSessionWaitRef) => Promise<boolean>): Disposable;
}

export const SERVER_SESSION_WAIT_OWNERS =
  serverServiceKey<ServerSessionWaitOwners>("session.wait-owners");

/** Whether a person's account can be used, for what works in their name without
 *  them (an agent, a schedule): it asks before it starts something and stops
 *  when told. Nothing of the person's goes. */
export interface ServerAccountAccess {
  /** False once the account is paused, disabled or removed. */
  active(userId: string): boolean;
  /** The account was just paused or disabled, or it is about to be removed:
   *  a removal waits for the listeners before it erases anything. */
  onClosed(listener: (userId: string) => void | Promise<void>): Disposable;
}

export const SERVER_ACCOUNT_ACCESS =
  serverServiceKey<ServerAccountAccess>("server.account-access");

/** A server account the owner is removing. Listeners run, and are awaited,
 *  before its credential goes, so access a package granted to the account
 *  (a paired phone, a token) ends with it. A failing listener is logged and
 *  does not keep the account. */
export interface ServerAccountRemovedEvent {
  userId: string;
}

export interface ServerAccountRemovalBus {
  subscribe(listener: (event: ServerAccountRemovedEvent) => void | Promise<void>): Disposable;
}

/** What a person asked to be called (Settings → Users), made safe to stand in
 *  a prompt. Undefined when the person has no name or accounts are not in use.
 *  Only for words addressed to that same person. */
export const SERVER_PERSON_NAME =
  serverServiceKey<(userId: string) => string | undefined>("server.person-name");

export const SERVER_ACCOUNT_REMOVAL_BUS =
  serverServiceKey<ServerAccountRemovalBus>("server.account-removed");

/** A package holding someone's private data says how much, so the instance
 *  owner can see its size when deciding about an account, and nothing else. */
export interface ServerPersonDataVolume {
  contribute(measure: (userId: string) => number | Promise<number>): Disposable;
}

export const SERVER_PERSON_DATA_VOLUME =
  serverServiceKey<ServerPersonDataVolume>("server.person-data-volume");

/** What one automatic-update install attempt left behind. */
export interface SelfUpdateResult {
  ok: boolean;
  /** What the install holds now (its version or revision), when readable. */
  installed: string | null;
  message: string;
  /** The source does not offer that release yet (a tap behind GitHub). */
  notYet?: boolean;
}

/** How this server installs its own updates. The packaged server's host passes
 *  its npm or Homebrew driver; a package may contribute one for another kind
 *  of install (a source checkout) through `SERVER_SELF_UPDATE`. The host
 *  decides when (no chat working) and restarts through its service. */
export interface ServerSelfUpdater {
  kind: "npm" | "homebrew" | "checkout";
  /** Why this install cannot update itself (no service restarts it, the
   *  install is not writable…), or null. Read again at every check. */
  readonly unavailable: string | null;
  /** What runs now, when releases are not named by the server's version (a
   *  checkout's revision). Also settles the previous update after a restart. */
  current?(): Promise<string>;
  /** Where updates come from, for the person (`origin/devel`). */
  source?(): string | null;
  /** The newest update this install's source offers. Throws with a plain
   *  reason when it cannot update now (local changes, a diverged branch). */
  newest(current: string): Promise<string | null>;
  /** Whether `candidate` replaces `current`; release order when absent. */
  isNewer?(candidate: string, current: string): boolean;
  /** Installs `target` and checks the result. Never restarts anything. */
  apply(target: string, current: string): Promise<SelfUpdateResult>;
}

/** Self-update drivers contributed by packages. The host uses one only when a
 *  service restarts this process after it exits for an update, and never
 *  over the driver its own host passed. One driver at a time. */
export interface ServerSelfUpdateDrivers {
  /** The service that restarts this server on an unsuccessful exit, or null. */
  readonly restartingService: string | null;
  contribute(driver: ServerSelfUpdater): Disposable;
}

export const SERVER_SELF_UPDATE =
  serverServiceKey<ServerSelfUpdateDrivers>("server.self-update");

/** A Space of another Polyth server that one person on this server joined
 *  through a joined-servers transport (Polyth Link today; see
 *  docs/architecture/polyth-link.md "Joined Spaces").
 *  It belongs to that person alone: no one else on this server sees it. */
export type JoinedSpace = import("@polyth/contracts").JoinedSpaceDto;

/** Where a request goes while a joined Space is active. The host decides
 *  which paths follow the Space (forwarded) and which stay on this server;
 *  the service only carries a request it is handed, as the person's paired
 *  device on the other server, and never forwards this server's cookies,
 *  authorization or CSRF headers. */
export interface JoinedSpacesService {
  /** The joined Spaces of one person (cached lists; never another person's). */
  list(userId: string): JoinedSpace[];
  /** The joined Space with this id, only when it is this person's. */
  get(userId: string, joinedSpaceId: string): JoinedSpace | undefined;
  /** Sends one HTTP request to the other server in that Space and streams
   *  the answer back. `path` is the canonical path with its query. */
  forwardHttp(userId: string, joinedSpaceId: string, input: {
    method: string;
    path: string;
    req: import("node:http").IncomingMessage;
    res: import("node:http").ServerResponse;
  }): Promise<void>;
  /** Hands a WebSocket upgrade (`/ws`) to the other server in that Space. */
  forwardUpgrade(userId: string, joinedSpaceId: string, input: {
    path: string;
    req: import("node:http").IncomingMessage;
    socket: import("node:stream").Duplex;
    head: Buffer;
  }): Promise<void>;
  /** This server's own name, as its owner chose it; "" when none was chosen.
   *  The Space switcher heads this server's Spaces with it beside the other
   *  servers' names. Never the host name. */
  serverName?(): string;
}

export const SERVER_JOINED_SPACES =
  serverServiceKey<JoinedSpacesService>("server.joined-spaces");

/** How the joined-servers core reaches one connection's other server: an
 *  origin and the credential headers that server checks. The core sends only
 *  these credentials, never anything a browser sent to this server, and never
 *  logs or returns them. */
export interface JoinedEndpoint {
  /** `http://127.0.0.1:<port>` (a Link client's loopback proxy) or an
   *  `https://` origin. Any other scheme is refused by the core. */
  readonly origin: string;
  /** `cookie` (Link proxy session) or `authorization` (`Bearer pth_…`). */
  readonly auth: Readonly<Record<string, string>>;
  /** An `https://` endpoint only: the person who joined it was the instance
   *  owner, so loopback and private-network addresses may be reached. Absent
   *  or false: public addresses only (the core vets every connection). */
  readonly allowPrivateNetwork?: boolean;
  /** TEST SEAM: PEM of an extra certificate authority to trust. Production
   *  transports never set it; TLS verification is never turned off. */
  readonly ca?: string;
}

/** One connection as its transport holds it. The transport owns the identity
 *  or credential; the core owns the cached Spaces, labels and notices. */
export interface JoinedTransportConnection {
  /** Unique across transports. Link keeps its client's ids unchanged, so
   *  existing joined Space ids (`rmt_…`, a hash over it) stay stable. */
  readonly id: string;
  /** The other server's name as the transport learned it; "" when unknown. */
  readonly label: string;
  readonly revoked: boolean;
}

export type JoinedTransportState = "connected" | "reconnecting" | "offline" | "revoked";

/** A join in progress, as the person's UI renders it. Transport-specific
 *  fields (safety words, a user code and the page to approve it on) live in
 *  `detail`; they are never secrets. */
export interface JoinedJoinAttempt {
  readonly attemptId: string;
  readonly transport: string;
  /** What the person must do next. "confirm": compare and confirm (Link
   *  safety words); "approve-elsewhere": approve on the other server, then
   *  call confirm, which waits for the approval. `confirm` then answers the
   *  retryable error code `authorization-pending` (HTTP 409) while the other
   *  server has no decision yet; the attempt stays and confirm is called
   *  again. */
  readonly step: "confirm" | "approve-elsewhere";
  readonly detail: Readonly<Record<string, string>>;
  readonly expiresAt: number;
}

/** Who is joining, decided by the route from the signed-in account: only the
 *  instance owner may point this server at a private or local network. */
export interface JoinedJoinContext {
  readonly instanceOwner: boolean;
}

/** One way to reach other Polyth servers (Polyth Link, an HTTPS address).
 *  Every call is for one person, keyed by account id; a transport never
 *  lets one person reach another's connections. */
export interface JoinedTransport {
  /** Lowercase id: `link`, `address`. */
  readonly kind: string;
  /** Whether this transport recognises what the person typed or pasted
   *  (a pairing link, an `https://` address). Pure, no I/O. */
  accepts(input: string): boolean;
  /** The person's connections; the transport's list is authoritative. */
  list(userId: string): Promise<JoinedTransportConnection[]>;
  /** Opens (or reopens) the connection and returns how to reach it. */
  open(userId: string, connectionId: string): Promise<JoinedEndpoint>;
  /** Cheap liveness for an endpoint `open` returned. */
  status(userId: string, connectionId: string, endpoint: JoinedEndpoint): Promise<JoinedTransportState>;
  /** Reads what the input names before anything is stored (server name). */
  parse(userId: string, input: string, context?: JoinedJoinContext): Promise<{ label: string }>;
  begin(userId: string, input: string, deviceLabel: string, context?: JoinedJoinContext): Promise<JoinedJoinAttempt>;
  /** Finishes a join; resolves with the new connection. */
  confirm(userId: string, attemptId: string): Promise<JoinedTransportConnection>;
  cancel(userId: string, attemptId: string): Promise<void>;
  rename(userId: string, connectionId: string, label: string): Promise<JoinedTransportConnection>;
  /** Drops the connection here and, where the protocol allows, revokes this
   *  server's credential on the other server. */
  forget(userId: string, connectionId: string): Promise<void>;
  /** Releases what the person holds open when nothing needs it. */
  release(userId: string): Promise<void>;
  /** Deletes everything the transport keeps for an account. */
  removeAccount(userId: string): Promise<void>;
  /** One-time handover of state the core kept before it had its own package
   *  (the Link package's `joined/<hash>/account.json`). `legacyUserIds`
   *  names the people who still have such state, so their connections open
   *  at start; `takeLegacyAccount` reads it without changing anything (null
   *  when none); the core calls `retireLegacyAccount` only after it saved its
   *  own copy, so a crash in between loses nothing. */
  legacyUserIds?(): string[];
  takeLegacyAccount?(userId: string): Record<string, unknown> | null;
  retireLegacyAccount?(userId: string): void;
  /** This server's own name as its owner chose it; "" when none. */
  serverName?(): string;
}

/** Transports contributed by packages; provided by the joined-servers
 *  package. Resolve it lazily (enable hook), never at registration. */
export interface JoinedTransports {
  contribute(transport: JoinedTransport): Disposable;
}

export const SERVER_JOINED_TRANSPORTS =
  serverServiceKey<JoinedTransports>("server.joined-transports");

/** Notices for one person that no session of this server owns: today, those
 *  a joined Space's own server raised for the person (a mention, a message,
 *  an approval or question, a finished turn). The host files them in the
 *  person's notification list and sends them to the person's devices like
 *  any other, by the person's notification settings, tagged with
 *  `record.joinedSpace`; they never enter a session's history. A later
 *  notice with the same `key` replaces the earlier one. */
export interface ServerPersonNotices {
  deliver(userId: string, record: import("@polyth/contracts").NotificationRecord & {
    joinedSpace: NonNullable<import("@polyth/contracts").NotificationRecord["joinedSpace"]>;
  }): void;
  /** The other server cleared it (read there, answered, withdrawn). */
  withdraw(userId: string, key: string): void;
  /** A notice about this server for one person in one of their Spaces here
   *  (someone accepted their invitation): filed in that Space's inbox and
   *  alerted like a person's message; opening it shows `settings`. Dropped
   *  when the person cannot read that Space's notifications. */
  notify(account: { userId: string; spaceId: string }, notice: {
    key: string;
    title: string;
    body: string;
    /** The person the notice is about, drawn as their monogram. */
    author?: { userId: string; name: string };
    settings: { pageId: string; itemId?: string };
  }): void;
}

export const SERVER_PERSON_NOTICES =
  serverServiceKey<ServerPersonNotices>("server.person-notices");

/** Spoken notices for one person (a reminder an agent was asked to say).
 *  The package that speaks owns the words, the voice and the timing; the host
 *  owns the clip's storage, the person's inbox and every device delivery
 *  (packages/server/src/notificationSounds.ts, docs/mobile/native-push-content.md). */
export interface ServerVoiceNotices {
  /** Keeps a one-off clip for one person until `expiresAt` and asks that
   *  person's open apps to install it now (a phone then plays it from a push
   *  even while closed). `wav` is 16-bit PCM WAV, 8–48 kHz, at most 29.5 s and
   *  2 MiB. Returns its opaque `NOTIFICATION_SOUND_NAME`. Throws `{code:
   *  "invalid"}` for a clip outside those limits. */
  prepare(account: { userId: string; spaceId: string }, clip: { wav: Buffer; expiresAt: number }): string;
  /** Files a `reminder` notice in the person's inbox and alerts their devices
   *  by their notification settings. `sound` (from `prepare`) plays on a phone
   *  that holds it, else the phone's usual sound; an open Polyth plays it
   *  in-app. `sessionId`/`projectId` name the chat it came from, if any, so
   *  opening the notice opens that chat. A later notice with the same `key`
   *  replaces the earlier one. Resolves once filed; device delivery goes on. */
  deliver(account: { userId: string; spaceId: string }, notice: {
    key: string;
    title: string;
    body: string;
    sound?: string;
    sessionId?: string;
    projectId?: string;
    /** One or two buttons (see `onAction`). Kept only when every entry is
     *  valid and a handler is registered for the key's namespace (its prefix
     *  before the first `:`); otherwise the notice goes out without buttons.
     *  Never throws because of them. */
    actions?: Array<{ id: string; title: string; mode: "background" | "open" }>;
    /** What a tap on the notice itself does: an action id for `onAction`, always in mode `open`. It need not be among
     *  `actions` and is never drawn as a button. Kept under the same rules as `actions` (valid id, a handler for the
     *  namespace); otherwise a tap opens the chat or the project as before. */
    tap?: string;
    /** Epoch ms after which the buttons are gone. Default now + 24 h, clamped
     *  to [now + 60 s, now + 7 d]. */
    expiresAt?: number;
  }): Promise<void>;
  /** Handles presses of the buttons on notices whose key starts with
   *  `namespace:`. One handler per namespace (a second throws `{code:
   *  "invalid-input"}`); the returned disposer removes only this
   *  registration. Handlers must be idempotent: a failed or timed-out call
   *  (10 s) may run again. `open` is checked by the host (project openable by
   *  the account, session readable) and reaches the web app together with
   *  `intent`, which only the package's own page receives (`onPackageIntent`).
   *  Optional: a host from before notice buttons lacks it. */
  onAction?(namespace: string, handler: (input: {
    account: { userId: string; spaceId: string };
    notification: { id: string; key: string; projectId?: string; sessionId?: string };
    actionId: string;
  }) => Promise<{
    status: "done" | "answered" | "stale";
    /** For `answered`: the action that decided the notice earlier; the host
     *  stamps it instead of the pressed one. Ignored for other statuses. */
    actionId?: string;
    message?: string;
    open?: { projectId: string; sessionId?: string; intent?: string };
  }>): () => void;
  /** The notice was answered somewhere else (on the package's own page): stamps
   *  that person's unanswered rows with `key` as acted and read, saves them and
   *  tells their open apps, as a press would. Other people's rows are never
   *  touched. Optional: a host from before notice buttons lacks it. */
  resolve?(account: { userId: string; spaceId: string }, key: string, acted: { actionId: string; message?: string }): Promise<void>;
}

export const SERVER_VOICE_NOTICES =
  serverServiceKey<ServerVoiceNotices>("server.voice-notices");

/** One event as a calendar source reports it: enough to plan a day around,
 *  nothing about who else attends or what the invitation says. */
export interface CalendarEventSummary {
  /** Opaque, unique within its source and calendar. */
  id: string;
  calendarId: string;
  /** Empty when the calendar hides it from this person. */
  title: string;
  /** ISO-8601 instant; for an all-day event the local date `YYYY-MM-DD`. */
  start: string;
  /** Exclusive end, in the same form as `start`. */
  end: string;
  allDay: boolean;
  status: "confirmed" | "tentative";
  /** False when the event does not block the person's time. */
  busy: boolean;
}

/** A calendar a package can read for one person (Google, Outlook…). Read-only:
 *  changing events stays with the owning package's own agent tools. */
export interface CalendarSource {
  /** Lowercase id, the owning package's: `google`. */
  id: string;
  label: string;
  /** This person's OWN connected accounts that may read calendars in this
   *  Space; never a Space-wide service account. Empty when none. `label` is
   *  what the person recognises the account by (often its address): show it
   *  to that person only, never log it. */
  accounts(person: { userId: string; spaceId: string }): Promise<Array<{ id: string; label: string }>>;
  /** Events overlapping `[timeMin, timeMax)` (ISO-8601 instants) in that
   *  account's calendars the person keeps visible, cancelled ones left out,
   *  ordered by start. Rejects with `code: "not-found"` for an account that is
   *  not this person's, `"unavailable"` when the provider cannot be reached or
   *  its grant is gone. `complete: false` when the provider cut the list. */
  listEvents(person: { userId: string; spaceId: string }, input: {
    accountId: string;
    timeMin: string;
    timeMax: string;
    signal?: AbortSignal;
  }): Promise<{ events: CalendarEventSummary[]; timeZone?: string; complete: boolean }>;
}

/** Where calendar packages offer their source and others find them. The
 *  caller passes the person it already authenticated (a route's `rc.space`, a
 *  tool's acting person), never an id a client sent. */
export interface ServerCalendarSources {
  /** One source per id; a second registration of an id replaces the first. */
  register(source: CalendarSource): Disposable;
  list(): CalendarSource[];
  get(id: string): CalendarSource | undefined;
}

export const SERVER_CALENDAR_SOURCES =
  serverServiceKey<ServerCalendarSources>("server.calendar-sources");

/** True for an id shaped like a joined Space's (not proof that it is one). */
export const isJoinedSpaceId = (value: string | null | undefined): value is string =>
  typeof value === "string" && /^rmt_[0-9a-f]{24}$/.test(value);

/** An event source a package offers agents (Monitoring, Git, Home Assistant…). */
export interface AgentEventSourceDescriptor {
  /** Lowercase id, e.g. `monitoring`. */
  id: string;
  label: string;
  types: Array<{ id: string; label: string }>;
  /** Event fields the source fills that a wake can filter on (besides
   *  `title` and `text`), e.g. `repo`. Optional for older sources. */
  fields?: Array<{ id: string; label: string }>;
}

export interface AgentEventPublication {
  source: string;
  type: string;
  /** Space the event belongs to; agents outside it never see it. */
  spaceId: string;
  /** Narrows the event to one project; absent = every project in the Space. */
  projectId?: string;
  /** Short human title. Event text is data for agents, never instructions. */
  title: string;
  /** Extra filterable facts; `text` is shown to the agent (bounded), and
   *  `url` is shown as its link. */
  fields?: Record<string, string>;
  /** The one agent wake this event is for (see {@link AgentEventSubscription}),
   *  e.g. because it was read with that agent owner's account. No other
   *  agent sees it, and only that owner sees it in previews. */
  target?: { agentId: string; triggerId: string };
}

/** One active agent wake on a source, with what it asked for. Lets a source
 *  watch exactly the things a wake names (a repository in a `repo` filter)
 *  and act as the agent's owner. */
export interface AgentEventSubscription {
  spaceId: string;
  projectId: string;
  agentId: string;
  triggerId: string;
  /** The person the agent acts for; absent for an agent nobody owns. */
  ownerUserId?: string;
  /** Event types the wake listens to. */
  types: string[];
  filters: Array<{ field: string; op: "equals" | "not-equals" | "contains" | "not-contains"; value: string }>;
}

/** Provided by the Agents package. Sources register once and publish events;
 *  `subscribed` lets a source skip work nobody listens to. */
export interface AgentEventSources {
  register(source: AgentEventSourceDescriptor): Disposable;
  publish(event: AgentEventPublication): void;
  /** Projects (per Space) with an active agent waking on `source`. */
  subscribed(source: string): Array<{ spaceId: string; projectId: string }>;
  /** Every active agent wake on `source`. Optional for older hosts. */
  subscriptions?(source: string): AgentEventSubscription[];
}

export const AGENT_EVENT_SOURCES =
  serverServiceKey<AgentEventSources>("agents.event-sources");

/** Text in English plus any translations, keyed by locale (`uk`, `pt-BR`…).
 *  Readers fall back to `en`. */
export type GuideText = string | ({ en: string } & Record<string, string>);

/** One step of a visual guide over the live interface: a spotlight on the
 *  first visible match of `anchors` with an arrow and a caption. No visible
 *  match centres the caption. */
export interface GuideSpotlightStep {
  /** CSS selectors tried in order. Prefer `[data-guide="…"]` hooks. */
  anchors: string[];
  title: GuideText;
  body: GuideText;
  prefer?: "right" | "left" | "bottom" | "top";
  /** A place the interface opens before this step (`agents/plan`): an id a web
   *  entry registered with `host.onboarding.guidePlace`. */
  place?: string;
}

/** One "what's new" item a package announces. */
export interface GuideNewsItem {
  /** Unique within the package, e.g. `hold-to-talk`. */
  id: string;
  /** Release day, `YYYY-MM-DD`; newest items are shown first, those of one
   *  day in the order the package lists them. */
  date: string;
  title: GuideText;
  /** A sentence or two. */
  body: GuideText;
  /** Picture for the modal: a URL the browser can load or a pattern name
   *  the shell draws (`waveform`, `orbit`, `rays`, `tiles`, `branches`, or a
   *  drawing of one feature: `apps/web/src/components/tourArt.tsx`). */
  media?: { kind: "image"; src: string } | { kind: "pattern"; pattern: string };
  /** The glyph the control itself wears, by its name in `TOUR_ICONS`
   *  (`apps/web/src/components/tourIcons.ts`). */
  icon?: string;
  /** Where the feature lives, in the interface's own words. */
  where?: GuideText;
  /** The feature exists on this kind of device only: elsewhere the item is not
   *  announced, and nobody is reminded of it. */
  device?: "phone" | "desktop";
  /** Where a "New" mark sits until the person has seen the item. */
  badge?: string[];
  /** "Show me": arrows and captions over the real controls. */
  spotlight?: GuideSpotlightStep[];
}

/** A package's part of the handbook. Pages are reference text an assistant
 *  reads on demand, never all at once: keep each under ~6 000 characters. */
export interface PackageGuideContribution {
  packageId: string;
  title: GuideText;
  /** One line: what the feature is for. Goes into the handbook's index. */
  summary: GuideText;
  /** Words people use when they ask about it (any language). */
  keywords?: string[];
  /** Markdown reference page. */
  page: GuideText;
  news?: GuideNewsItem[];
}

/** Provided by the Start package. Any package may register its handbook page
 *  and announcements; nothing breaks when Start is absent. */
export interface PackageGuideRegistry {
  register(contribution: PackageGuideContribution): Disposable;
  list(): readonly PackageGuideContribution[];
}

export const PACKAGE_GUIDES =
  serverServiceKey<PackageGuideRegistry>("guide.contributions");

/** `text` in `locale`, its language without the region, then English. */
export function guideText(text: GuideText, locale: string): string {
  if (typeof text === "string") return text;
  return text[locale] ?? text[locale.split("-")[0]!] ?? text.en;
}

/** Lets a package say an idle session's last answer waits on its person
 *  (e.g. a Judgment assessment). The host re-sends that session's turn
 *  notification as a question with the same key, so the OS notification is
 *  replaced rather than duplicated. Delivery only: it changes no state. */
export interface ServerSessionAttention {
  waitingForPerson(sessionId: string): void;
  /** Take over the routine "finished"/"failed" turn notifications of the
   *  sessions `owns` accepts (for example an agent's own sessions, whose
   *  package decides which results deserve the person's attention). Requests
   *  for approvals and answers still notify as usual, unless `attention`
   *  takes them too: `"held"` when the package tells of the request itself,
   *  now or later, and says so with `told`; `"done"` when nobody is to be told;
   *  `false` leaves it to the host, as does an error. When the claim is
   *  disposed the host tells what is still held and unanswered. Only the notice
   *  is taken: the card and the counters stay. Optional for older hosts. */
  claimTurnNotifications?(owns: (sessionId: string) => boolean, options?: {
    attention?(request: { sessionId: string; kind: "question" | "permission"; requestId?: string }): "held" | "done" | false;
  }): Disposable & { told?(sessionId: string): void };
  /** One notification about a session the caller owns. A later call with the
   *  same `key` replaces it. Delivery only: it changes no session state.
   *  `recipient` names the person a session started by server work (an
   *  agent's run) acts for: it becomes the session's notification owner when
   *  none is recorded yet, only while that person is a member of the
   *  session's Space. A recorded owner is never replaced. `title` names who
   *  speaks: it stands in place of "Polyth — chat title", and `statusText` is
   *  then the whole body, without the chat's title before it. */
  notify?(sessionId: string, input: {
    kind: "completed" | "failed";
    statusText: string;
    title?: string;
    key: string;
    recipient?: { userId: string };
  }): void;
}
export const SESSION_ATTENTION_SERVICE =
  serverServiceKey<ServerSessionAttention>("session.attention");

/** "paused": a person paused the source mid-turn. Not final: the watch stays
 *  armed and reports again when the work ends. A watch for "aborted" hears it
 *  too. */
export type ServerSessionWatchReason = "completed" | "error" | "aborted" | "paused";
export type ServerSessionWatchDelivery = "observe" | "wake";

export interface ServerSessionWatchDto {
  id: string;
  sourceSessionId: string;
  targetSessionId: string;
  events: ServerSessionWatchReason[];
  delivery: ServerSessionWatchDelivery;
  once: boolean;
  each?: boolean;
  createdAt: number;
}

export interface ServerSessionWatchCreateInput {
  sourceSessionId: string;
  targetSessionId: string;
  events?: ServerSessionWatchReason[];
  delivery?: ServerSessionWatchDelivery;
  /** One-shot is the safe default for agent orchestration. */
  once?: boolean;
  /** Wake the target at once when this chat ends. By default a target at rest
   *  that waits for several chats is woken once for all: when the last one
   *  still at work has ended, or 15 minutes after the first. A failure, a stop
   *  or a pause always wakes it at once, with the results so far. */
  each?: boolean;
}

export interface ServerSessionWatchService {
  create(space: SpaceContext, input: ServerSessionWatchCreateInput): Promise<ServerSessionWatchDto>;
  list(space: SpaceContext, input?: {
    sourceSessionId?: string;
    targetSessionId?: string;
  }): Promise<ServerSessionWatchDto[]>;
  /** targetSessionId scopes agent-owned deletion to its own receiving session. */
  remove(space: SpaceContext, id: string, targetSessionId?: string): Promise<boolean>;
  /** The target has just read the source's newest messages, its log through
   *  `throughSeq`: withdraws wakes still waiting in the target's queue that
   *  report a completed stop of the source at or before that seq, which
   *  would otherwise start a turn to announce what it has already read.
   *  Resolves to how many were withdrawn. */
  withdrawObserved?(space: SpaceContext, input: {
    sourceSessionId: string;
    targetSessionId: string;
    throughSeq: number;
  }): Promise<number>;
  /** The target has dealt with the source itself, by merging, discarding or
   *  archiving it: withdraws every wake about it still waiting in the
   *  target's queue and ends the target's one-shot watches on it. With
   *  `continuedAfter` the target sent the source more work instead, whose log
   *  stood at that seq before: only wakes about earlier stops go, and a target
   *  that loses one is watching again, so the source's next end wakes it. */
  handled?(space: SpaceContext, input: {
    sourceSessionId: string;
    targetSessionId: string;
    continuedAfter?: number;
  }): Promise<{ withdrawn: number; watching: boolean }>;
}

export const SERVER_SESSION_WATCHES =
  serverServiceKey<ServerSessionWatchService>("session.watches");

/** For a harness that adds waiting notices to its running turn itself
 *  (`RuntimeCapabilities.turnNotices`): `SessionService.takeNotices` for one of
 *  its own sessions, asked after every step. */
export interface ServerTurnNotices {
  take(sessionId: string): Promise<string | undefined>;
}

export const SERVER_TURN_NOTICES =
  serverServiceKey<ServerTurnNotices>("session.turn-notices");

export interface ServerDelegatedSessionInput {
  /** The delegating session; the child becomes its canonical subagent. */
  parentSessionId: string;
  title?: string;
  harness?: HarnessSelection;
  model?: ModelRef;
  agent?: string;
}

export interface ServerDelegatedSessionCreated {
  id: string;
  isolation: SessionIsolation;
  /** Uncommitted paths in the parent's checkout. The child starts from the
   *  parent's last commit and does not see them. */
  originUncommitted: number;
}

export interface ServerDelegatedMergeResult {
  /** False when the child held no changes and its checkout was only released. */
  merged: boolean;
  commit?: string;
  targetBranch: string;
  /** False when the merge published but returning or cleaning the child's
   *  checkout still needs recovery; merging again resumes it. */
  finalized: boolean;
  session: SessionProjection;
}

/** Git-owned isolated checkouts for Polyth delegation. A delegated child is
 *  branched from its parent's current checkout — nested when that checkout is
 *  itself a managed isolation — and merges back into it. Callers authorize the
 *  parent/child relationship and Space before calling. */
export interface ServerSessionIsolationService {
  /** A new chat in its own managed checkout, branched from the project's
   *  current checkout, exactly as the new-session dialog's isolated option
   *  starts one. Pass the requester's scoped `sessions` so the chat is created
   *  in their Space and owned by them; the project is checked there. Refuses a
   *  project that is not a local Git repository. */
  createIsolatedSession(
    input: CreateIsolatedSessionInput & { start?: SessionStartRequest; clientOperationId?: string },
    options?: { sessions?: Pick<SessionService, "create" | "start" | "snapshot"> },
  ): Promise<StartSessionResult>;
  createDelegatedSession(input: ServerDelegatedSessionInput): Promise<ServerDelegatedSessionCreated>;
  /** The parent's delegated isolated children that still hold an isolation record. */
  delegatedChildren(parentSessionId: string): Promise<DelegatedIsolationDto[]>;
  /** Merge a delegated child into its parent's checkout and release the child's
   *  checkout. Never starts an AI repair of the parent's uncommitted work: an
   *  overlap is refused so the parent can commit its own changes first. */
  mergeDelegated(sessionId: string): Promise<ServerDelegatedMergeResult>;
  discard(sessionId: string): Promise<SessionProjection>;
  resolveWithAgent(sessionId: string): Promise<{ sessionId: string }>;
  /** The isolation card's state: what Merge, Keep or Discard may do now.
   *  Read-only; derived from Git and the persisted record. */
  getStatus(sessionId: string): Promise<IsolationStatusDto>;
  /** Exactly what the card's Merge button runs: commit the isolated work into
   *  the branch it started from and release the checkout (including the AI
   *  repair of overlapping uncommitted target work the button offers).
   *  Callers authorize the session before calling. */
  mergeBack(sessionId: string): Promise<IsolationMergeResultDto>;
  /** Move an existing ordinary session into its own managed checkout,
   *  branched from the checkout it works in now, which is also where its
   *  merge-back returns. Pass the requester's scoped `sessions`: the session is
   *  read and rebound through it, so its Space and the right to manage the
   *  chat are checked there. Refuses a running, archived or isolated chat. */
  isolateSession(
    sessionId: string,
    options?: { sessions?: Pick<SessionService, "snapshot" | "rebindWorkspace"> },
  ): Promise<IsolateSessionResultDto>;
}

export const SERVER_SESSION_ISOLATION =
  serverServiceKey<ServerSessionIsolationService>("isolation");

/** One admitted turn of the session being rolled back, oldest first. */
export interface WorkspaceCheckpointTurn {
  /** Seq of the user/message that started the turn. */
  promptSeq: number;
  /** Snapshot commits taken before the prompt reached the runtime and after
   *  the turn stopped. */
  before: string;
  after: string;
  /** Paths this chat's edit tools reported during the turn, absolute or
   *  relative to `cwd`; the service normalises them and drops outsiders. */
  touched: string[];
  /** Repo-relative paths either snapshot left out (too large). */
  skipped?: string[];
}

export type WorkspaceCheckpointCaptureResult =
  | { commit: string; root: string; skipped: string[]; skippedMore?: number }
  | { unavailable: WorkspaceCheckpointUnavailable };

/** What a redo needs: the snapshots a rollback recorded and what it wrote. */
export interface WorkspaceRestoreInput {
  cwd: string;
  undo: string;
  rolled: string;
  /** Repo-relative paths the rollback restored. */
  paths: string[];
}

/** Git-owned per-turn checkpoints and the file-by-file rollback built on them.
 *  A file is only ever written when it still holds exactly the content the
 *  compare names (what the agent left, or what the rollback wrote): every
 *  other file stays as it is and is reported, never merged or overwritten.
 *  The user's index, HEAD and branches are never changed. Callers authorize
 *  the session and resolve its checkout before calling. */
export interface WorkspaceCheckpointService {
  /** Snapshot the checkout's working tree under the session's checkpoint
   *  refs. Gives up (`timeout`) rather than exceed `budgetMs`. */
  capture(input: {
    cwd: string;
    sessionId: string;
    promptSeq: number;
    phase: "before" | "after";
    budgetMs: number;
  }): Promise<WorkspaceCheckpointCaptureResult>;
  /** What a rollback of `turns` would put back now. Read-only. */
  previewRewind(input: { cwd: string; sessionId: string; turns: WorkspaceCheckpointTurn[] }): Promise<Omit<RewindFilesPreview, "turnRunning">>;
  /** Put back every file the preview would, re-checking each one right
   *  before writing it. `mode: "unavailable"` when nothing could be. */
  applyRewind(input: { cwd: string; sessionId: string; turns: WorkspaceCheckpointTurn[] }): Promise<RewindFilesOutcome>;
  previewRestore(input: WorkspaceRestoreInput): Promise<RewindRestorePreview>;
  /** Redo: write back the pre-rollback content of every restored file that
   *  still holds exactly what the rollback wrote. */
  applyRestore(input: WorkspaceRestoreInput): Promise<{ restored: number; kept: number; keptFiles: RewindFileKept[] }>;
  /** Drop a deleted session's checkpoint refs. */
  forget(sessionId: string, cwd?: string): Promise<void>;
}

export const SERVER_WORKSPACE_CHECKPOINTS =
  serverServiceKey<WorkspaceCheckpointService>("workspace.checkpoints");

/** Native transcript skeletons a harness package records per session
 *  (docs/architecture/multi-harness.md#native-transcript-skeletons). */
export interface NativeSkeletonService {
  /** Drop a deleted session's skeletons. */
  forget(session: { id: string; spaceId?: string }): Promise<void>;
}

export const SERVER_NATIVE_SKELETONS =
  serverServiceKey<NativeSkeletonService>("harness.native-skeletons");

/** The account's starred model-picker entries as harness-qualified
 *  `harness::provider/model` keys, in the user's saved order. Read-only and
 *  scoped to one account; the web client owns the preference itself. */
export interface ServerModelFavoritesService {
  favorites(userId: string): string[];
}

export const SERVER_MODEL_FAVORITES =
  serverServiceKey<ServerModelFavoritesService>("models.favorites");

/** The server's native model catalog across every enabled harness: the list
 *  the model picker and the send preflight validate against. */
export interface ServerRuntimeCatalogService {
  /** `maxAgeMs` bounds the age of the server's copy for a caller that must act
   *  on the current list; an older copy is re-read through the harness
   *  registry first. Omitted: the server-lifetime copy. */
  models(options?: { maxAgeMs?: number }): Promise<ModelDescriptor[]>;
  invalidateModels(): void;
}

export const SERVER_RUNTIME_CATALOG =
  serverServiceKey<ServerRuntimeCatalogService>("runtime.catalog");

/** One spawnable harness/model pair ranked for delegation. `providerID` and
 *  `modelID` name the row of the harness's live catalog, which can differ from
 *  what telemetry reported (`opus`, not the `claude-opus-5-5` it runs). */
export interface ServerModelRoutingCandidate {
  harnessId: string;
  providerID: string;
  modelID: string;
  /** What an alias row runs now, as a readable name (`Claude Opus 5.5` for
   *  `opus`); absent for a concrete id. */
  runs?: string;
  /** The live catalog lists this selection. False only when the harness's
   *  catalog could not be read; pairs it no longer lists are left out. */
  listed: boolean;
  favorite: boolean;
  /** Turns and sessions observed in the window, failed turns among them. */
  turns: number;
  sessions: number;
  failed: number;
  lastUsedAt?: number;
  /** False when the harness is not registered on this server right now. */
  available: boolean;
  /** Worst applicable quota window as a 0..1 fraction; absent when unknown. */
  quotaUsed?: number;
  /** The window `quotaUsed` was read from: its label, reset and pace. */
  quotaWindow?: { sourceId: string; label: string; resetsAt?: number; pace?: "under" | "on-track" | "over" };
  /** Earliest reset of an exhausted window when `blocked`. */
  blockedUntil?: number;
  blocked: boolean;
  /** The harness as its registry names it ("Claude Code · Work"); absent
   *  when it is not registered now. */
  harnessName?: string;
  /** Position among the person's favorites (0 = first); absent when not starred. */
  favoriteIndex?: number;
  /** Why the caller's `order` moved this row; absent when it kept its place. */
  placed?: ServerModelRoutingPlacement;
  /** Every live quota window that meters this model, not just the fullest. */
  quotaWindows?: Array<{ sourceId: string; windowId: string }>;
}

/** `pinned`/`demoted`: the row's own key; `preferred`/`avoided`: its harness. */
export type ServerModelRoutingPlacement = "pinned" | "preferred" | "avoided" | "demoted";

/** A person's own order on top of the automatic ranking. Usable rows still
 *  come before unusable ones; inside each group, pinned rows (in `pin` order)
 *  lead, then preferred harnesses, the rest, avoided harnesses and finally
 *  demoted rows (in `demote` order), each keeping the automatic order. */
export interface ServerModelRoutingOrder {
  /** `harness::provider/model` keys listed first. A pinned pair is listed
   *  even when unused in the window, like a favorite. */
  pin?: readonly string[];
  /** Keys listed last. */
  demote?: readonly string[];
  /** Harness-wide placement by harness id. */
  harnesses?: Readonly<Record<string, "prefer" | "avoid">>;
}

export interface ServerModelRoutingQuota {
  /** Quota source id, e.g. `claude`, `claude-work`, `github-copilot`. */
  sourceId: string;
  label?: string;
  /** Registry name of the one harness whose listed models this source
   *  meters; absent when it meters several or none is registered. */
  harnessName?: string;
  windows: Array<{ id: string; label: string; used: number; resetsAt?: number; pace?: "under" | "on-track" | "over" }>;
  stale: boolean;
  fetchedAt: number;
}

export interface ServerModelRoutingReport {
  windowDays: number;
  generatedAt: number;
  candidates: ServerModelRoutingCandidate[];
  quotas: ServerModelRoutingQuota[];
  /** Candidates dropped by the row limit. */
  omitted: number;
  /** Used or starred pairs left out because their harness's live catalog no
   *  longer offers them. */
  unlisted: number;
  /** Pairs left out because the caller's `exclude` named them; absent = 0. */
  excluded?: number;
  /** No live model catalog could be read: candidates keep the names
   *  telemetry and favorites used, unverified. */
  catalogUnavailable?: boolean;
  /** Every other model the enabled harnesses' live catalogs offer that is not
   *  a candidate (neither starred nor used in the window), grouped by harness
   *  in catalog order. Never-delegate models and disconnected providers are
   *  left out; absent under an explicit `pairs` allow-list. Listed so an
   *  agent can see everything and ask the person when the favorites have
   *  nothing fit for the task. */
  others?: ServerModelRoutingOtherModels[];
  /** Compact agent-facing rendering: one line per candidate and quota source. */
  text: string;
}

export interface ServerModelRoutingOtherModels {
  harnessId: string;
  harnessName?: string;
  models: Array<{ providerID: string; modelID: string; runs?: string }>;
}

export interface ServerModelRoutingOptions {
  limit?: number;
  windowDays?: number;
  harnessId?: string;
  /** Rank exactly these `harness::provider/model` keys, used or not: a
   *  caller with its own allow-list gets their quota headroom without the
   *  shortlist's usage filter. */
  pairs?: readonly string[];
  /** `harness::provider/model` keys never to list (a person's "never
   *  delegate to"). Matched after catalog naming, so an alias row and the
   *  model it runs are the same pair. */
  exclude?: readonly string[];
  /** Harness ids never to list; their rows count as `excluded`. */
  excludeHarnesses?: readonly string[];
  order?: ServerModelRoutingOrder;
  /** Rows `text` prints when fewer than `limit` (its "+N more" counts from
   *  there): a settings page lists every row yet shows an agent's exact cut. */
  textLimit?: number;
}

/** Usage-owned delegation shortlist: favorites ∪ most-used harness/model
 *  pairs, named as the live catalogs name them and annotated with live quota
 *  headroom. */
export interface ServerModelRoutingService {
  candidates(space: SpaceContext, options?: ServerModelRoutingOptions): Promise<ServerModelRoutingReport>;
}

export const SERVER_MODEL_ROUTING =
  serverServiceKey<ServerModelRoutingService>("models.routing");

/** A person's delegation routing policy, resolved against live quota: which
 *  model each kind of delegated work goes to now, what to skip and what never
 *  to use. Provided by an optional package; the session control tool prints
 *  `brief.text`, a blank line, then the shortlist built with `exclude`. */
export interface ServerDelegationPolicyBrief {
  /** Agent-facing lines placed before the shortlist; empty when the person
   *  only reordered or trimmed the list. */
  text: string;
  /** `harness::provider/model` keys to leave out of the shortlist. */
  exclude: string[];
  /** Harness ids to leave out of the shortlist. */
  excludeHarnesses?: string[];
  /** The person's own order for the shortlist. */
  order?: ServerModelRoutingOrder;
}

export interface ServerDelegationPolicyService {
  /** Undefined when the person behind `space` leaves routing entirely to
   *  Polyth's automatic ranking. `harnessId` narrows the brief to one harness. */
  brief(space: SpaceContext, options?: { harnessId?: string }): Promise<ServerDelegationPolicyBrief | undefined>;
  /** The model the person behind `space` routes `roleId` work to right now:
   *  the first usable one of that role's chain whose `harness::provider/model`
   *  key is not in `exclude`. Undefined in Auto mode, for an unknown, disabled
   *  or empty role, and when nothing in the chain is usable. Optional: older
   *  providers answer only `brief`. */
  route?(space: SpaceContext, roleId: string, options?: { exclude?: readonly string[] }): Promise<ServerDelegationRoute | undefined>;
}

export interface ServerDelegationRoute {
  harnessId: string;
  providerID: string;
  modelID: string;
}

export const SERVER_DELEGATION_POLICY =
  serverServiceKey<ServerDelegationPolicyService>("delegation.policy");

/** Whether delegated work may start right now. Provided by an optional package.
 *  The host asks before an agent opens a chat or writes to another one, and
 *  before a workflow starts a unit, so nothing exists yet when the answer is
 *  no. The person's own actions are never asked about. */
export interface ServerDelegationGate {
  /** `sessionId` is the chat that hands work out. `to` is the chat it writes
   *  to: the gate tells a new task from a report to a chat it works for and
   *  from words to one that is at work already. The caller has admitted both.
   *  Undefined means go on; otherwise why not, in a sentence a person may see
   *  too, and what its agent is to do instead. */
  refusal(sessionId: string, to?: string): Promise<{ reason: string; advice: string } | undefined>;
}

export const SERVER_DELEGATION_GATE =
  serverServiceKey<ServerDelegationGate>("delegation.gate");

export type ServerSessionTitleMode = "fallback" | "always";

export interface ServerSessionTitlePolicy {
  mode: ServerSessionTitleMode;
  fallbackDelayMs: number;
  /** Also name a chat that never ran after its owner's unsent draft. */
  drafts?: boolean;
}

/** Optional package-owned semantic title generator. The canonical session
 * service keeps title arbitration; this service owns policy and inference. */
export interface ServerSessionTitleGenerator {
  policy(sessionId: string): Promise<ServerSessionTitlePolicy | undefined> | ServerSessionTitlePolicy | undefined;
  generate(input: { sessionId: string; prompt: string }): Promise<string | undefined>;
}

export const SERVER_SESSION_TITLE_GENERATOR =
  serverServiceKey<ServerSessionTitleGenerator>("session.title-generator");

/** Model-visible, chat-hidden context a package attaches to every turn of
 *  sessions created with its `purpose` (see `SessionProjection.purpose`).
 *  Register in `onEnable`, dispose in `onDisable`; one owner per purpose. */
export interface SessionPurposeRegistry {
  register(purpose: string, context: (session: SessionProjection) => string, options?: SessionPurposeOptions): Disposable;
}
export interface SessionPurposeOptions {
  /** An outgoing call that asks in such a chat is read whole, may be changed,
   *  and is held for ten seconds after the press, as in a matter. Unlike there
   *  it still runs without asking where a rule or the package allows it. */
  holdsOutgoing?: boolean;
}

export const SESSION_PURPOSES =
  serverServiceKey<SessionPurposeRegistry>("session.purposes");

/** What a start step is told about the chat being started. `author` is the
 *  server's admission fact. Derive the Space from `session`, never from the
 *  payload. */
export interface SessionStartStepContext {
  projectId: string;
  /** The first prompt of this start, when it has one. */
  firstTurnText?: string;
  author?: SessionPerson;
}

/** One package-owned step of a chat's start, fed by
 *  `SessionStartRequest.extensions[id]`. It replaces a client request that
 *  used to follow session creation. */
export interface SessionStartStep {
  /** Reject a malformed payload before anything is created. */
  validate?(payload: JsonObject, ctx: SessionStartStepContext): void | Promise<void>;
  /** Runs once the chat's row exists and before its first turn is queued.
   *  Idempotent: a resent start runs it again. A throw fails the start. */
  run(payload: JsonObject, ctx: SessionStartStepContext & { session: SessionProjection }): Promise<void>;
}

/** Register in `onEnable`, dispose in `onDisable`; one owner per id. */
export interface SessionStartStepRegistry {
  register(id: string, step: SessionStartStep): Disposable;
}

export const SESSION_START_STEPS =
  serverServiceKey<SessionStartStepRegistry>("session.start-steps");

/** Package-owned, model-visible sections appended to the deployment-wide
 *  global behavior every harness receives. `section()` is read synchronously
 *  whenever behavior is projected; return "" to contribute nothing. Call
 *  `changed()` after the section's content changes so harnesses re-project.
 *  Register in `onEnable`, dispose in `onDisable`; one owner per id. */
export interface ServerBehaviorSectionRegistry {
  register(id: string, section: () => string): Disposable;
  changed(): Promise<void>;
}

export const SERVER_BEHAVIOR_SECTIONS =
  serverServiceKey<ServerBehaviorSectionRegistry>("behavior.sections");

/** What a turn-context contributor is told about the admitted turn. `space` is
 *  the server-resolved Space scope (never client-supplied); `worktreePath` is
 *  the turn's checkout for local projects, else undefined. */
export interface TurnContextInput {
  readonly space: SpaceContext;
  readonly sessionId: string;
  readonly projectId: string;
  /** The admitted message's author (the people block's "Speaking now");
   *  undefined for a system/agent-originated send. Per-person data must be
   *  filtered to this person, and omitted when it is undefined. */
  readonly userId: string | undefined;
  readonly worktreePath: string | undefined;
}

/** Returns one complete `<polyth-…>…</polyth-…>` block, or "" for nothing. */
export type TurnContextContributor = (input: TurnContextInput) => string | Promise<string>;

/** Package-owned, model-visible per-turn blocks, collected when Polyth admits a
 *  user message and persisted with it before runtime delivery (like the people
 *  and memory blocks). Slow or failing contributors are skipped; the total
 *  budget is 150 ms and the combined text is capped at 2 KB. Register in
 *  `onEnable` (resolve the service lazily), dispose in `onDisable`. */
export interface TurnContextRegistry {
  register(contributor: TurnContextContributor): Disposable;
}

export const TURN_CONTEXT = serverServiceKey<TurnContextRegistry>("turn.context");

/** What kind of model-visible thing a context source is. `behavior` is one
 *  section of the global behavior text; the rest are capability kinds. */
export type ContextSourceKind =
  | "behavior"
  | "instruction"
  | "skill"
  | "tool"
  | "context"
  | "extension"
  | "mcp-server";

/** `lazy` keeps an agent tool callable but out of the tool list: the model
 *  reaches it through the one `polyth_more_tools` tool. Other kinds treat
 *  `lazy` as `on`. */
export type ContextSourceState = "on" | "lazy" | "off";

/** Identity of one source. `id` is the capability id, or
 *  `behavior:<section id>` for a behavior section. */
export interface ContextSourceRef {
  readonly id: string;
  readonly kind: ContextSourceKind;
  /** Package id, `polyth` for the server, `person` for the editable text. */
  readonly owner: string;
}

/** What a policy is asked about: ids the server resolved, never client input. */
export interface ContextSourceScope {
  readonly spaceId: string;
  readonly projectId: string;
  readonly harnessId?: string;
  readonly sessionId?: string;
  /** The chat is a delegated worker: an agent opened it with `agent.spawn`
   *  (`SessionProjection.delegated`). No opinion then means the server's
   *  worker set, not `on`. Never set for a runtime several chats share. */
  readonly worker?: true;
}

/** The section only a delegated worker gets: who reads it and how to finish. */
export const DELEGATED_WORKER_SOURCE_ID = "behavior:delegated-worker";

/** The connectors a harness loads from the person's account by itself
 *  (`HarnessDescriptor.accountConnectors`). Asked about for a delegated worker
 *  only, where no opinion means it starts without them; never reported. */
export const ACCOUNT_CONNECTORS_SOURCE_ID = "harness:account-connectors";

/** One source with its size and the state the current policy gives it.
 *  Sizes are characters of what Polyth hands the harness, not provider tokens. */
export interface ContextSourceReport extends ContextSourceRef {
  readonly title: string;
  /** First sentence of a skill's or agent tool's own description. */
  readonly description?: string;
  /** A skill's or agent tool's own name (`title` may be a display name). */
  readonly name?: string;
  /** Characters in the first prompt while the source is `on`. */
  readonly chars: number;
  /** Characters the model loads only when it asks for them: the body of a
   *  skill the harness lists natively, the schema of a lazy tool. */
  readonly deferredChars: number;
  /** The server keeps this source whatever the policy answers. */
  readonly locked: boolean;
  /** Whether `lazy` is offered for this source (agent tools only). */
  readonly lazy: boolean;
  readonly state: ContextSourceState;
}

/** Answers for one source in one scope; `undefined` means no opinion (`on`, or
 *  the server's worker set for a delegated worker).
 *  Called synchronously on every projection: answer from memory, never do I/O.
 *  A throwing policy counts as no opinion. */
export type ContextSourcePolicy = (
  source: ContextSourceRef,
  scope: ContextSourceScope,
) => ContextSourceState | undefined;

/** Everything Polyth itself adds to a chat's first prompt, and the one policy
 *  that may leave parts of it out. Locked sources (the privacy default, the
 *  credential boundary) and the person's own MCP servers are reported but
 *  never asked about. Resolve lazily in `onEnable`; dispose the policy in
 *  `onDisable`. */
export interface ContextSourceRegistry {
  /** One policy at a time; a second owner is a `conflict`. */
  setPolicy(owner: string, policy: ContextSourcePolicy): Disposable;
  /** Call after the policy's answers change so live harnesses re-project. */
  changed(): Promise<void>;
  /** Whether `harnessId` provisions each chat apart, so an answer for one
   *  `sessionId` reaches that chat alone. False for a runtime that several
   *  chats share (its tool list is minted per runtime). Absent on older hosts. */
  perChat?(scope: {
    readonly space: SpaceContext;
    readonly projectId: string;
    readonly harnessId: string;
  }): Promise<boolean>;
  /** Sources for one project of `space` (gateway-validated). A project that is
   *  not the Space's own reports as if no project were given. */
  report(scope: {
    readonly space: SpaceContext;
    readonly projectId?: string;
    readonly harnessId?: string;
    readonly sessionId?: string;
  }): Promise<ContextSourceReport[]>;
}

export const CONTEXT_SOURCES = serverServiceKey<ContextSourceRegistry>("context.sources");

/** Server-owned application surface exposed to controlled browser packages.
 *
 * The returned origins are network reachability exceptions only: the
 * operator-declared canonical identity origin, plus the loopback login origin
 * for a local-trusted deployment while the public listener requires ordinary
 * UI authentication and an isolated browser therefore cannot inherit ambient
 * loopback authority. They do not authenticate the browser or confer a Space
 * identity.
 */
export interface ServerApplicationSurface {
  controlledBrowserSelfOrigins(): readonly string[];
  /** The operator-declared public HTTPS origin (`POLYTH_PUBLIC_ORIGIN`), or
   *  null when this server is reachable only locally or over Polyth Link. */
  publicOrigin?(): string | null;
  /** The port this server answers on, or null while it is not listening. */
  listenerPort?(): number | null;
}

export const SERVER_APPLICATION_SURFACE =
  serverServiceKey<ServerApplicationSurface>("server.application-surface");

export function createServerServiceRegistry(): ServerServiceRegistry {
  const services = new Map<string, unknown>();
  return {
    provide(key, service) {
      if (services.has(key.id)) throw err("conflict", `server service already provided: ${key.id}`);
      services.set(key.id, service);
    },
    get: <T>(key: CapabilityKey<T>) => services.get(key.id) as T | undefined,
    require<T>(key: CapabilityKey<T>): T {
      if (!services.has(key.id)) throw err("not-found", `server service not provided: ${key.id}`);
      return services.get(key.id) as T;
    },
    ids: () => [...services.keys()].sort(),
  };
}

const CAPABILITY_SERVICE = serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities");
// Ids of `SPACE_SECURE_SAFE` and the host Credential Vault router (declared
// beside their users; repeated here to keep this module import-cycle free).
const SECURE_SAFE_SPACES_SERVICE = serverServiceKey("secure-safe.spaces").id;
const SECURE_SAFE_SERVICE = serverServiceKey("secure-safe").id;

// A bound registry → the package it is bound to. Only the host binds, once,
// where it builds a package host (`hostFor` / `managedPackageServices` in the
// server). Binding a bound registry again nested the vault namespace
// (`pkg.<id>:pkg.<id>:…`) and hid every secret written before, so it throws;
// the map never yields the unbound registry, so a package cannot rebind its
// view to another id.
const packageServiceOwners = new WeakMap<ServerServiceRegistry, string>();

/** Bind capability registration to the receiving package id so a plugin cannot
 * self-assert `owner: "polyth"` or harvest another package's namespace, and
 * bind Credential Vault opaque keys to the package's own namespace. Takes the
 * unbound host registry; a registry it returned cannot be bound again. */
export function bindPackageServices(
  services: ServerServiceRegistry,
  pluginId: string,
): ServerServiceRegistry {
  const owner = packageServiceOwners.get(services);
  if (owner !== undefined) {
    throw err("conflict", `package services are already bound to "${owner}"`);
  }
  const wrap = <T>(key: CapabilityKey<T>, value: T): T => {
    if (key.id === SECURE_SAFE_SERVICE) {
      return packageScopedSecureSafe(value as SecureSafeService, pluginId) as T;
    }
    if (key.id === SECURE_SAFE_SPACES_SERVICE) {
      const registry = value as { forSpace(space: SpaceContext): SecureSafeService; forSpaceId(spaceId: string): SecureSafeService | undefined };
      return {
        forSpace: (space: SpaceContext) => packageScopedSecureSafe(registry.forSpace(space), pluginId),
        forSpaceId: (spaceId: string) => {
          const safe = registry.forSpaceId(spaceId);
          return safe ? packageScopedSecureSafe(safe, pluginId) : undefined;
        },
      } as T;
    }
    if (key.id !== CAPABILITY_SERVICE.id) return value;
    const registry = value as AgentCapabilityContributionRegistry;
    const bound: AgentCapabilityContributionRegistry = {
      register(_owner, contribution) {
        return registry.register(pluginId, {
          ...contribution,
          descriptor: { ...contribution.descriptor, owner: pluginId },
        });
      },
      list: () => registry.list().filter((item) => item.descriptor.owner === pluginId),
      resolve: (context) => registry.resolve(context).filter((item) => item.owner === pluginId),
      contribution: (id) => registry.contribution(id)?.descriptor.owner === pluginId
        ? registry.contribution(id)
        : undefined,
      executor: (_id) => undefined,
    };
    return bound as T;
  };
  const packageServices: ServerServiceRegistry = {
    provide: (key, service) => services.provide(key, service),
    get(key) {
      const value = services.get(key);
      return value === undefined ? undefined : wrap(key, value);
    },
    require(key) {
      return wrap(key, services.require(key));
    },
    ids: () => services.ids(),
  };
  packageServiceOwners.set(packageServices, pluginId);
  return packageServices;
}

/** Fail closed when a host hands package code services that the host did not
 * bind to that package (unbound, or bound to another id). */
export function assertPackageServices(services: ServerServiceRegistry, pluginId: string): void {
  const owner = packageServiceOwners.get(services);
  if (owner !== pluginId) {
    throw err(
      "invalid-input",
      owner === undefined
        ? `services for "${pluginId}" are not bound to the package`
        : `services for "${pluginId}" are bound to "${owner}"`,
    );
  }
}

/** The host handed to every discovered workspace package. Extends the trusted
 *  plugin host with the shared core services the composition root constructs,
 *  so cross-dependent packages resolve autonomously instead of being hand-wired
 *  in `packages/server/src/index.ts`. */
/** A kind of project the creation wizard offers, contributed by a package. The
 *  web side registers the same `id` with its look (`host.projectTemplates`). */
export interface ServerProjectTemplate {
  /** Unique; prefix with the package id. */
  id: string;
  /** `private`: only its creator can open the project. Default `space`. */
  visibility?: "private" | "space";
  /** Called once after managed creation provisioned a project of this
   *  template, so the package can prepare it (register its agent tools) before
   *  any chat exists. A failure is swallowed: creation never depends on it, and
   *  a package must also prepare lazily and on startup. Not called for an
   *  idempotent replay of an earlier creation. */
  onProjectCreated?(project: { id: string; spaceId: string; ownerUserId: string }): void | Promise<void>;
}

export interface ServerPackageHost extends TrustedServerPluginHost {
  /** Offer a project template. The owner package is bound by the host; the
   *  returned function removes it: call it when the package is disabled.
   *  Absent on hosts older than this seam. */
  projectTemplates?: {
    register(definition: ServerProjectTemplate): () => void;
    /** The projects made from a template THIS package registered, in every
     *  Space, for work that no request starts (a timer, a startup walk).
     *  `ownerUserId` is the one person who can open a `private` template's
     *  project; a `space` template's project has none. Another package's
     *  template, or an unregistered one, answers an empty list. Absent on
     *  hosts older than this method. */
    projects?(templateId: string): Array<{ id: string; spaceId: string; ownerUserId?: string }>;
  };
  /**
   * Tenancy seam. A package should NOT answer "who is the user / which Space /
   * where is my data / may this be accessed" for itself — it receives an
   * already-validated `SpaceContext` on every request (`rc.space`) and asks the
   * host for the rest:
   *
   *   host.spaceStorage(rc.space).packageDir(id)  // its own dir in that Space
   *   host.spaceStorage(rc.space).path(relative)  // validated, escape-proof
   *   host.deployment                             // trusted vs hosted profile
   *
   * `storageDir` (inherited) stays the SHARED, non-tenant root. It is correct
   * for genuinely deployment-wide state (a binary cache, a trusted registry)
   * and wrong for anything a Space owns. Packages still holding tenant state
   * there are being migrated; new tenant state goes through `spaceStorage`.
   */
  spaceStorage(ctx: SpaceContext): SpaceStorage;
  /** Mint the canonical non-human context for trusted background work in one
   * known Space. The host, not a feature package, owns storage-path and
   * authority resolution; callers must first derive the Space from a
   * canonical resource such as a project or session. */
  systemSpaceContext(spaceId: string): SpaceContext;
  /** The canonical context of one person in one Space, for trusted work done
   * on their behalf — an agent acting for the person who sent the turn sees
   * only the chats that person can open. Undefined unless they are an active
   * member (and on installations with a single person). Take the person from
   * server state such as a session's actor, never from request input. */
  personSpaceContext?(userId: string, spaceId: string): SpaceContext | undefined;
  /** What a chat may reach: whose private chat it is and who reads it. The only
   * source for granting a chat a person's notes; undefined means nothing
   * personal exists to reach. */
  sessionPrivacy?(spaceId: string, sessionId: string): SessionPrivacy | undefined;
  /** Record that the agent of this chat read someone's personal notes. Such a
   * chat can no longer be opened to others (Spaces §14.6). */
  markPersonalContext?(sessionId: string): Promise<void>;
  /** Person-owned data (connected accounts, §14.4): storage and secrets under
   * `people/<userId>`, outside every Space, bound to this package's id. The
   * server always provides it; test hosts may omit it. Pick whose account to
   * use with `resolveConnectionOwner`. */
  people?: PeopleHost;
  /** Resolve tenant-scoped core services inside request handlers. */
  forSpace(ctx: SpaceContext): { projects: ProjectService; sessions: SessionService };
  /** The archives of `action` are this agent chat's own, so it is not woken to
   *  hear of them. Absent on older hosts. */
  runWithArchiveActor?<T>(bySessionId: string, action: () => T): T;
  /** Deployment/security profile. Branch on this instead of ad-hoc
   *  `if (cloud)` checks — see `allowsHostFilesystemBrowsing`,
   *  `allowsTenantPackagesInControlPlane`, and `allowsInteractiveProviderAuth`
   *  in @polyth/contracts. */
  deployment: DeploymentProfile;
  /** The version this server reports in `/api/health` (`X.Y.Z`,
   *  `X.Y.N-nightly`). Absent on hosts older than this field. */
  version?: string;
  projects: ProjectService;
  /** Canonical session service. The reference is stable, but the service is
   *  composed AFTER package load — capture it in closures freely, never invoke
   *  its methods while `registerPackage` runs. */
  sessions: SessionService;
  /** Append-only session event store. Appends here are NOT broadcast; use
   *  `events.append` for the persist-then-broadcast pattern. */
  store: SessionPersistence & RuntimeMutationStore;
  broadcast: ServerBroadcast;
  runtimes: ServerRuntimePool;
  /** Bound to `pluginId` by the host (`bindPackageServices`); the loader
   *  rejects a host whose services are unbound or bound to another id. */
  services: ServerServiceRegistry;
  /** Persist an event to the session log, then broadcast it. Pass
   *  `producerPlugin`/`ignorable` opts exactly as the feature requires. */
  events: {
    append(
      sessionId: string,
      type: string,
      data: JsonObject,
      opts?: AppendEventOptions,
    ): Promise<SessionEvent>;
  };
  /** One-shot cheap-model completion on a throwaway backend session (never a
   *  user session; never written to the canonical log). */
  oneShot(runtime: AgentRuntime, opts: ServerOneShotOptions): Promise<string>;
  /** Lightweight utility inference. Uses a direct provider request whenever
   * supported; oneShot is only a compatibility fallback. */
  smallModelComplete(runtime: AgentRuntime, opts: ServerSmallModelOptions): Promise<ServerSmallModelResult>;
  smallModelInputBudget(runtime: AgentRuntime, model: ModelRef | undefined, maxOutputTokens: number): Promise<number>;
  /** Account-configured cheap model for auditors/summaries, including its
   * owning harness. Omit userId only for background work that has no requester. */
  smallModel(userId?: string): (ModelRef & { harnessId?: string }) | undefined;
  /** Resolve a session's project runtime + cwd/model/agent context. */
  resolveSessionRuntime(sessionId: string): Promise<SessionRuntimeBinding>;
  /** Mount a kernel plugin on the composition root; dispose to unmount. */
  loadPlugin(plugin: Plugin): Promise<Disposable>;
  /** Defer work until the gateway's HTTP server exists (e.g. attaching a WS
   *  upgrade channel). Callbacks registered during package load run before the
   *  core session gateway claims `/ws` upgrades, preserving upgrade priority. */
  onHttpServer(cb: (ctx: HttpServerContext) => void): void;
  /** Re-run HTTP-server callbacks against an additional listener (tunnel ingress). */
  attachHttpChannels(ctx: HttpServerContext): void;
  /** Start the canonical private Polyth Link HTTP/WS ingress. */
  startTunnelIngress(opts: {
    socketPath: string;
    secret: string;
    lookup(connectionId: string): Extract<RequestIngress, { kind: "polyth-link" }> | null;
  }): Promise<{ close(): Promise<void> }>;
  /** Enabled package remote-access policies plus whatever the registry currently holds. */
  remotePolicies(): ReadonlyArray<{ owner: string; policy: RemoteAccessPolicy }>;
  /** Tunnel ingress supplies the live paired-device principal. Never reads headers. */
  attachPairedDeviceResolver(
    resolver: (ingress: Extract<RequestIngress, { kind: "polyth-link" }>) => AuthPrincipal | null,
  ): void;
  /** Tunnel supplies its companion tokens (`pwc_…`: an Apple Watch's on the
   *  public HTTPS origin, issued through a paired device or for a one-time
   *  code). `resolve` maps a presented token, `refresh` re-reads one by token
   *  id; both answer null once the device or watch is removed. `claim` trades
   *  a one-time code for a token, `release` ends such a token. */
  attachCompanionResolver(resolver: {
    resolve(token: string): AuthPrincipal | null;
    refresh(tokenId: string): AuthPrincipal | null;
    claim?(input: { code: string; label: string }): { userId: string; token: string } | null;
    release?(token: string): void;
  }): void;
  /** Close WebSocket/proxy sockets belonging to one paired device. */
  closePairedDevice(deviceId: string): void;
  pairedSockets: PairedSocketRegistry;
  /**
   * Administrative Space enumeration for the package manager.
   * Wired only when `pluginId` is `"plugins"`. Third-party packages must not call this.
   */
  packageSpaces?(): PackageSpaceAdminView[];
  /** Host-owned delegation wired only for `pluginId: "plugins"`.
   * Resolves services lazily, bound to an installed package's canonical id.
   * Managed entries receive the resulting view, never this factory. */
  managedPackageServices?: (packageId: string) => ServerServiceRegistry;
}

/** Canonical Space identity + storage for package-manager administration. */
export interface PackageSpaceAdminView {
  spaceId: string;
  storage: SpaceStorage;
}

// ---- discovery --------------------------------------------------------------------

/** Composition/infrastructure packages may never be discovered as features. */
export const INFRASTRUCTURE_PACKAGE_DIRS: ReadonlySet<string> = new Set([
  "contracts",
  "kernel",
  "session",
  "tenancy",
  "outbound",
  "server",
  "web-sdk",
  "package-sdk",
  "standing-chat",
]);

export interface DiscoveredServerPackage {
  /** Directory name; doubles as the package-lifecycle / registry id. */
  id: string;
  /** package.json "name", e.g. "@polyth/<id>". */
  packageName: string;
  /** Absolute package directory. */
  dir: string;
  /** The polyth.serverEntry marker value, relative to `dir`. */
  entryPath: string;
  /** Package-owned settings/lifecycle metadata from polyth.descriptor. */
  descriptor: PackageDescriptorDto;
  /** Ids the package was installed under before (`polyth.formerIds`). The
   *  host moves their data directories to `id` once (server packageRename).
   *  Absent = none. */
  formerIds?: string[];
  /** Editions beyond standard the package ships in (`polyth.editions`).
   *  The workstation edition bundles only packages that list it. */
  editions?: string[];
}

const FORMER_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_FORMER_IDS = 8;

/** Validated `polyth.formerIds`: distinct package ids other than the package's
 *  own. A malformed list refuses the package, like a malformed entry path. */
function formerIdsOf(id: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_FORMER_IDS
    || value.some((item) => typeof item !== "string" || !FORMER_ID.test(item) || item === id)) {
    throw err("invalid-input", `package "${id}" polyth.formerIds must list at most ${MAX_FORMER_IDS} other package ids`);
  }
  return [...new Set(value as string[])];
}

/** Validated `polyth.editions`: known optional editions only. A malformed or
 *  unknown entry refuses the package, so a typo cannot silently drop it. */
function editionsOf(id: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !OPTIONAL_EDITIONS.includes(item as never))) {
    throw err("invalid-input", `package "${id}" polyth.editions may list only ${OPTIONAL_EDITIONS.join(", ")}`);
  }
  return [...new Set(value as string[])];
}

const validEntryPath = (entry: string): boolean =>
  !!entry
  && !entry.includes("\\")
  && !isAbsolute(entry)
  && !win32.isAbsolute(entry)
  && !entry.split("/").includes("..");

const SETTINGS_GROUPS = new Set(["Workspace", "Engineering", "Customize", "System"]);
const MATURITIES = new Set(["stable", "beta", "in-progress"]);

function packageDescriptor(id: string, value: unknown): PackageDescriptorDto {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw err("invalid-input", `package "${id}" must declare a polyth.descriptor object`);
  }
  const descriptor = value as Record<string, unknown>;
  if (
    typeof descriptor.name !== "string" || !descriptor.name.trim()
    || typeof descriptor.description !== "string" || !descriptor.description.trim()
    || typeof descriptor.core !== "boolean"
    || typeof descriptor.enabled !== "boolean"
    || typeof descriptor.hasSettings !== "boolean"
  ) {
    throw err(
      "invalid-input",
      `package "${id}" polyth.descriptor requires name, description, core, enabled, and hasSettings`,
    );
  }
  if (
    descriptor.settingsGroup !== undefined
    && (typeof descriptor.settingsGroup !== "string"
      || !SETTINGS_GROUPS.has(descriptor.settingsGroup))
  ) {
    throw err("invalid-input", `package "${id}" polyth.descriptor.settingsGroup is invalid`);
  }
  if (
    descriptor.icon !== undefined
    && (typeof descriptor.icon !== "string" || !descriptor.icon.trim())
  ) {
    throw err("invalid-input", `package "${id}" polyth.descriptor.icon must be a non-empty string`);
  }
  if (descriptor.core && !descriptor.enabled) {
    throw err("invalid-input", `core package "${id}" must be enabled by default`);
  }
  if (descriptor.maturity !== undefined && !MATURITIES.has(descriptor.maturity as string)) {
    throw err("invalid-input", `package "${id}" polyth.descriptor.maturity is invalid`);
  }
  if ((descriptor.maturity === "in-progress" || descriptor.maturity === "beta") && descriptor.enabled) {
    throw err("invalid-input", `${descriptor.maturity} package "${id}" must be disabled by default`);
  }
  if (
    descriptor.resetChoice !== undefined
    && (!Number.isSafeInteger(descriptor.resetChoice) || (descriptor.resetChoice as number) < 1 || descriptor.core)
  ) {
    throw err("invalid-input", `package "${id}" polyth.descriptor.resetChoice must be a positive integer on a package that is not core`);
  }
  const enableNotice = enableNoticeOf(id, descriptor.enableNotice);
  return {
    id,
    name: descriptor.name,
    description: descriptor.description,
    core: descriptor.core,
    enabled: descriptor.enabled,
    hasSettings: descriptor.hasSettings,
    ...(typeof descriptor.settingsGroup === "string"
      ? { settingsGroup: descriptor.settingsGroup as PackageDescriptorDto["settingsGroup"] }
      : {}),
    ...(typeof descriptor.icon === "string" ? { icon: descriptor.icon } : {}),
    ...(descriptor.maturity === "in-progress" || descriptor.maturity === "beta"
      ? { maturity: descriptor.maturity as "in-progress" | "beta" }
      : {}),
    ...(descriptor.resetChoice !== undefined ? { resetChoice: descriptor.resetChoice as number } : {}),
    ...(enableNotice ? { enableNotice } : {}),
  };
}

const NOTICE_LIMIT = 1_000;

/** `polyth.descriptor.enableNotice`: one English text, or texts by locale
 *  code with `en` among them. Each is plain text up to 1000 characters. */
function enableNoticeOf(id: string, value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const refuse = () => err("invalid-input", `package "${id}" polyth.descriptor.enableNotice must be a text, or texts by locale with "en", each 1-${NOTICE_LIMIT} characters`);
  const texts = typeof value === "string" ? { en: value } : value;
  if (!texts || typeof texts !== "object" || Array.isArray(texts)) throw refuse();
  const out: Record<string, string> = {};
  for (const [locale, text] of Object.entries(texts as Record<string, unknown>)) {
    if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(locale) || typeof text !== "string" || !text.trim() || text.length > NOTICE_LIMIT) throw refuse();
    out[locale] = text.trim();
  }
  if (!out.en) throw refuse();
  return out;
}

/** Scan `packagesDir` for workspace packages that opt in to server discovery
 *  via a `polyth.serverEntry` package.json marker. Unmarked and unreadable
 *  packages are skipped; a marked infrastructure package or an invalid entry
 *  path is a developer error and throws. Results sort by id for determinism. */
export async function discoverServerPackages(
  packagesDir: string,
): Promise<DiscoveredServerPackage[]> {
  let entries;
  try {
    entries = await readdir(packagesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const discovered: DiscoveredServerPackage[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(packagesDir, entry.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    } catch {
      continue; // no package.json (or unparseable) — cannot opt in
    }
    const pkg = parsed as {
      name?: unknown;
      polyth?: { serverEntry?: unknown; descriptor?: unknown; formerIds?: unknown; editions?: unknown };
    } | null;
    const entryPath = pkg?.polyth?.serverEntry;
    if (entryPath === undefined) continue;
    if (INFRASTRUCTURE_PACKAGE_DIRS.has(entry.name)) {
      throw err(
        "invalid-input",
        `infrastructure package "${entry.name}" must not declare polyth.serverEntry`,
      );
    }
    if (typeof entryPath !== "string" || !validEntryPath(entryPath)) {
      throw err(
        "invalid-input",
        `package "${entry.name}" polyth.serverEntry must be a relative path without ".." or backslashes`,
      );
    }
    discovered.push({
      id: entry.name,
      packageName: typeof pkg?.name === "string" ? pkg.name : `@polyth/${entry.name}`,
      dir,
      entryPath,
      descriptor: packageDescriptor(entry.name, pkg?.polyth?.descriptor),
      formerIds: formerIdsOf(entry.name, pkg?.polyth?.formerIds),
      editions: editionsOf(entry.name, pkg?.polyth?.editions),
    });
  }
  // A former id that names a package present now is that package's own id:
  // its data is never taken over.
  const present = new Set(discovered.map((pkg) => pkg.id));
  for (const pkg of discovered) pkg.formerIds = (pkg.formerIds ?? []).filter((former) => !present.has(former));
  return discovered.sort((a, b) => a.id.localeCompare(b.id));
}

// ---- loader -----------------------------------------------------------------------

const inside = (base: string, candidate: string): boolean =>
  candidate === base || candidate.startsWith(base + sep);

/** Import a discovered package's serverEntry and run its registerPackage
 *  factory. The entry must stay inside the package directory and must
 *  default-export a function returning a `ServerPackage`. */
export async function loadServerPackage(
  discovered: DiscoveredServerPackage,
  host: ServerPackageHost,
): Promise<ServerPackage> {
  // The host binds `host.services` when it builds the package host; the loader
  // only checks it, so services are bound exactly once.
  if (host.services) assertPackageServices(host.services, host.pluginId);
  const dir = await realpath(discovered.dir);
  const requested = resolve(dir, discovered.entryPath);
  if (!inside(dir, requested)) {
    throw err("invalid-path", `server entry for "${discovered.id}" escapes its package directory`);
  }
  const entry = await realpath(requested);
  if (!inside(dir, entry)) {
    throw err("invalid-path", `server entry for "${discovered.id}" escapes its package directory`);
  }
  if (!(await stat(entry)).isFile()) {
    throw err("invalid-input", `server entry for "${discovered.id}" must resolve to a file`);
  }

  const loaded = await import(pathToFileURL(entry).href) as { default?: unknown };
  if (typeof loaded.default !== "function") {
    throw err(
      "invalid-input",
      `server entry for "${discovered.id}" must default-export a registerPackage(host) function`,
    );
  }

  const pkg = await (loaded.default as ServerPackageFactory)(host);
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    throw err("invalid-input", `registerPackage for "${discovered.id}" must return a ServerPackage object`);
  }
  for (const field of ["routes", "onEnable", "afterStart", "onDisable", "stopIngress"] as const) {
    if (pkg[field] !== undefined && typeof pkg[field] !== "function") {
      throw err(
        "invalid-input",
        `registerPackage for "${discovered.id}" returned a non-function "${field}"`,
      );
    }
  }
  if (pkg.settings !== undefined && (!pkg.settings || typeof pkg.settings !== "object" || typeof pkg.settings.title !== "string")) {
    throw err("invalid-input", `registerPackage for "${discovered.id}" returned invalid settings`);
  }
  if (pkg.remoteAccess !== undefined) {
    if (!pkg.remoteAccess || typeof pkg.remoteAccess !== "object" || Array.isArray(pkg.remoteAccess)) {
      throw err("invalid-input", `registerPackage for "${discovered.id}" returned invalid remoteAccess`);
    }
  }
  return pkg;
}
