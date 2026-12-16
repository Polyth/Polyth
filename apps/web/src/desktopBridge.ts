export type DesktopControlPosition = "left" | "right";
export type DesktopControlTheme = "system" | "dark" | "light";
export type DesktopWindowAction = "minimize" | "toggle-maximize" | "close";
/** Release channel the desktop updater follows; see apps/desktop/src/updaterChannel.ts. */
export type DesktopUpdateChannel = "stable" | "nightly";
/** Keep-awake holds the blocker only while an agent works, or the whole run. */
export type DesktopKeepAwakeMode = "working" | "always";
/** The artwork the app icon wears (Settings → Appearance → App icon). */
export type DesktopAppIcon = "original" | "flat" | "mono";

export interface DesktopSettings {
  closeToTray: boolean;
  startMinimized: boolean;
  launchAtLogin: boolean;
  keepAwake: boolean;
  /** Absent from shells older than keep-awake modes (they behave as "always"). */
  keepAwakeMode?: DesktopKeepAwakeMode;
  automaticUpdates: boolean;
  updateChannel: DesktopUpdateChannel;
  lowResourceMode: boolean;
  /** Disable GPU acceleration (applies after restart). Kept separate from
   *  low-resource mode: on most machines software rendering is slower. */
  softwareRendering: boolean;
  reduceAnimations: boolean;
  controlsPosition: DesktopControlPosition;
  /** Linux: follow the desktop environment's button layout. Absent from
   *  shells older than it (they always use controlsPosition). */
  controlsFollowSystem?: boolean;
  controlsTheme: DesktopControlTheme;
  /** Absent from shells older than the alternative app icons. */
  appIcon?: DesktopAppIcon;
}

export type DesktopCaptionButton = "minimize" | "maximize" | "close";

/** The caption-button layout the Linux desktop environment uses. */
export interface DesktopSystemControls {
  side: DesktopControlPosition;
  /** In on-screen order, left to right. */
  buttons: DesktopCaptionButton[];
}

/** The macOS traffic-light group as the window placed it, in CSS px. */
export interface DesktopCaptionGeometry {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What the window shows: this computer's server, the bundled server list, or
 *  another Polyth. Absent from shells older than client mode (they are always
 *  on this computer's server). */
export type DesktopWindowSurface = "local" | "hub" | "remote";

/** The server on screen, by the name the person knows it. */
export interface DesktopServerInfo {
  kind: "local" | "link" | "address";
  label: string;
}

export interface DesktopInfo {
  appVersion: string;
  opencodeVersion: string;
  platform: string;
  arch: string;
  dataDir: string;
  logPath: string;
  packaged: boolean;
  trayAvailable: boolean;
  canLaunchAtLogin: boolean;
  keepAwakeActive: boolean;
  lowResourceMode: boolean;
  softwareRendering: boolean;
  /** The macOS 12 build on macOS 12: updates come from stable releases only.
   *  Absent from shells older than that build. */
  macLegacyUpdates?: boolean;
  /** One stable-only feed, no channel choice. Absent from older shells. */
  stableOnlyUpdates?: boolean;
  /** "workstation": the local-only edition. Absent from older shells (standard). */
  edition?: "standard" | "workstation";
  /** Absent from shells older than client mode. */
  server?: DesktopServerInfo;
}

/** The blocker as the desktop main process holds it. */
export interface DesktopKeepAwakeState {
  enabled: boolean;
  mode: DesktopKeepAwakeMode;
  /** The renderer's last report of a working agent. */
  working: boolean;
  active: boolean;
}

export interface DesktopWindowState {
  maximized: boolean;
  fullscreen: boolean;
  visible: boolean;
  focused: boolean;
  /** Linux: the desktop environment's caption-button layout (null when it
   *  cannot be read). Absent on other platforms and older shells. */
  systemControls?: DesktopSystemControls | null;
}

/** The native Windows caption overlay: its background (`#rrggbbaa`, sent
 *  fully transparent so the renderer's own surface shows under the buttons;
 *  older shells accept only `#rrggbb`), its glyph colour (`#rrggbb`) and its
 *  CSS-px height. */
export interface DesktopTitleBarAppearance {
  color: string;
  symbolColor: string;
  height: number;
}

/** The desktop settings a second window's caption controls read: where the
 *  buttons sit and how the chrome performs. Nothing else of the settings
 *  reaches a second window. */
export type DesktopSecondWindowSettings = Pick<
  DesktopSettings,
  "controlsPosition" | "controlsFollowSystem" | "controlsTheme" | "lowResourceMode" | "reduceAnimations"
>;

/** What a second window (`window=chat|pane`) is told about its own chrome. */
export interface DesktopSecondWindowChrome {
  platform: string;
  settings: DesktopSecondWindowSettings;
  state: DesktopWindowState;
}

/** The second-window bridge (`window.polythDesktopWindow`,
 *  apps/desktop/src/secondWindowPreload.ts): the caption controls of the
 *  window that asks, and nothing else. Every other desktop channel answers
 *  the main window only. */
export interface PolythDesktopWindowApi {
  getChrome(): Promise<DesktopSecondWindowChrome>;
  windowAction(action: DesktopWindowAction): Promise<DesktopWindowState>;
  /** macOS: centre the traffic lights on the header band (CSS px). */
  syncCaptionControls(band: number): Promise<DesktopCaptionGeometry | null>;
  /** Windows: the native caption overlay's colours and height. */
  setTitleBarAppearance(appearance: DesktopTitleBarAppearance): Promise<void>;
  onSettingsChanged(listener: (settings: DesktopSecondWindowSettings) => void): () => void;
  onWindowState(listener: (state: DesktopWindowState) => void): () => void;
}

/** Native menu commands the renderer carries out with its own handlers. */
export type DesktopCommand = "open-settings" | "new-session" | "search-sessions" | "command-palette" | "report-bug" | "join-server";

export interface DesktopUpdateState {
  phase:
    | "idle" | "checking" | "available" | "downloading" | "downloaded"
    | "installing" | "installed" | "up-to-date" | "error" | "disabled";
  message: string;
  version?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  /** "manual" builds (ad-hoc signed macOS) only open the release page. */
  installMode?: "in-app" | "manual";
  /** The desktop's small update window is on screen and shows the progress itself. */
  progressWindow?: boolean;
}

export interface DesktopSetupClaim {
  claimToken: string;
  /** Epoch ms after which the server refuses the claim (absent from older shells). */
  expiresAt?: number;
}

export interface DesktopSetupClaimRequest {
  /** Rotate out the current claim (after the server refused it) instead of reusing it. */
  fresh?: boolean;
}

/** First run for an owner who uses Polyth alone: no password, name from the OS. */
export type DesktopLocalSetupResult =
  | { ok: true }
  | { ok: false; error: "setup-completed" | "recovery-required" | "unavailable" };

/** Resetting a forgotten owner password on the computer that runs Polyth. */
export type DesktopOwnerPasswordResetResult =
  | { ok: true; login: string }
  | { ok: false; error: "cancelled" | "invalid-input" | "forbidden" | "unavailable" };

export interface DesktopServerAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopServersView {
  active: { kind: "local" } | { kind: "link"; id: string } | { kind: "address"; url: string };
  runLocalServer: boolean;
  local: "running" | "setup" | "stopped";
  /** The Link client is part of this build. */
  linkAvailable: boolean;
  addresses: { url: string; lastUsedAt: number }[];
}

/** A failure travels as a value: IPC keeps only an error's message. */
export type DesktopServersResult<T> = { ok: true; result: T } | { ok: false; code: string };

export type DesktopOpenServer = { kind: "local"; path?: string } | { kind: "address"; url: string; path?: string };

/** A project as another server's zone lists it: what its row draws. */
export interface DesktopServerZoneProject {
  id: string;
  name: string;
  icon?: string;
  color?: string;
}

/** A server other than the one on screen, with the projects its own page
 *  listed the last time it was open (apps/desktop/src/serverZones.ts). */
export interface DesktopServerZone {
  key: string;
  kind: "local" | "link" | "address";
  /** Empty for this computer: the page names it in its own language. */
  label: string;
  /** False once a pairing was revoked: opening leads to the server list. */
  available: boolean;
  folded: boolean;
  projects: DesktopServerZoneProject[];
  /** Null until that server's page was open once. */
  reportedAt: number | null;
}

export interface DesktopServerZonesView {
  /** "ask": this page is another server's, and the person has not let that
   *  server list their other servers yet. */
  access: "granted" | "ask";
  zones: DesktopServerZone[];
}

/** A saved server not yet dealt with after servers became joined Spaces
 *  (apps/desktop/src/servers.ts): names, kinds and addresses only. */
export interface DesktopServerMigrationEntry {
  key: string;
  kind: "link" | "address";
  label: string;
  url?: string;
}

export type DesktopServerMigrationAction = "added" | "keep" | "remove";

/** A join request main holds for this computer's shell: validated, or empty. */
export interface DesktopJoinRequest {
  input?: string;
}

export interface PolythDesktopServersApi {
  /** The native server menu at `anchor`; the page never reads the list. */
  menu(anchor?: DesktopServerAnchor): Promise<void>;
  /** Show the server list, optionally leading with adding a server. */
  list(options?: { add?: boolean }): Promise<void>;
  /** The open server's page lost its local proxy: reconnect it at `path`. */
  resume(path?: string): Promise<void>;
  /** The rest answer only on the server list's own page. */
  state(): Promise<DesktopServersView>;
  open(target: DesktopOpenServer): Promise<DesktopServersResult<void>>;
  link(method: string, params?: Record<string, unknown>): Promise<DesktopServersResult<unknown>>;
  forgetAddress(url: string): Promise<DesktopServersView>;
  setRunLocalServer(run: boolean): Promise<DesktopServersView>;
  /** Join another server as a Space: this computer's shell opens Settings →
   *  Spaces with the join dialog, optionally prefilled. Absent from shells older
   *  than joined Spaces. */
  join?(input?: string): Promise<void>;
  /** This computer's own page only: the request `join` left, read once. */
  takeJoinRequest?(): Promise<DesktopJoinRequest | null>;
  /** This computer's own page only: saved servers still to deal with. */
  migration?(): Promise<DesktopServerMigrationEntry[]>;
  resolveMigration?(key: string, action: DesktopServerMigrationAction): Promise<DesktopServerMigrationEntry[]>;
  /** Server zones answer on a server's own page; absent from shells older
   *  than zones. The other servers, for the page of the one on screen. */
  zones?(): Promise<DesktopServerZonesView>;
  /** This page's own projects, kept for the other servers' navigators. */
  reportZoneProjects?(projects: DesktopServerZoneProject[]): Promise<void>;
  /** Another server's page asks to list the zones: the app asks the person. */
  allowZones?(): Promise<DesktopServerZonesView>;
  /** Moves the window to a zone's server, at one of its listed projects. */
  openZone?(key: string, projectId?: string): Promise<DesktopServersResult<void>>;
  foldZone?(key: string, folded: boolean): Promise<DesktopServerZonesView>;
}

export interface PolythDesktopApi {
  /** Absent from shells older than client mode. */
  surface?: DesktopWindowSurface | null;
  /** A local Link proxy serves this page, so it can lose that proxy. */
  linkProxy?: boolean;
  /** This computer runs its own server, so other servers are joined Spaces in
   *  its shell and the window never moves to one unless asked ("Open in window"). */
  joinsServers?: boolean;
  servers?: PolythDesktopServersApi;
  getInfo(): Promise<DesktopInfo>;
  requestSetupClaim(request?: DesktopSetupClaimRequest): Promise<DesktopSetupClaim>;
  restartAfterSetup(): Promise<void>;
  /** Finish first run without a password (absent from older shells). */
  completeLocalSetup?(): Promise<DesktopLocalSetupResult>;
  /** Re-open this window's owner session while the owner has no password;
   *  false once they protected the account (absent from older shells). */
  renewOwnerSession?(): Promise<boolean>;
  /** Reset a forgotten owner password on this computer after the operating
   *  system confirmed the person (absent from older shells). */
  resetOwnerPassword?(password: string): Promise<DesktopOwnerPasswordResetResult>;
  /** Confirm, from the main process, that this window may protect the
   *  account now (absent from older shells). */
  confirmOwnerSession?(): Promise<boolean>;
  getSettings(): Promise<DesktopSettings>;
  setSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
  windowAction(action: DesktopWindowAction): Promise<DesktopWindowState>;
  getWindowState(): Promise<DesktopWindowState>;
  setTitleBarAppearance(appearance: DesktopTitleBarAppearance): Promise<void>;
  /** macOS: centre the traffic lights on a caption band of this many CSS px
   *  and report where they landed (null elsewhere). Absent from older shells. */
  syncCaptionControls?(band: number): Promise<DesktopCaptionGeometry | null>;
  revealPath(path: string): Promise<void>;
  openPath(path: string): Promise<void>;
  /** Where a dropped or picked file sits on this computer; "" for one made in
   *  the page (a paste) and on another server's window. Absent from older shells. */
  pathForFile?(file: File): string;
  openDataFolder(): Promise<void>;
  quit(): Promise<void>;
  /** Absent from shells older than the main-window update notice. */
  getUpdateState?(): Promise<DesktopUpdateState>;
  checkForUpdates(): Promise<DesktopUpdateState>;
  downloadUpdate(): Promise<DesktopUpdateState>;
  installUpdate(): Promise<void>;
  /** Brings the small update window forward; absent from older shells. */
  showUpdateProgress?(): Promise<void>;
  /** Keep-awake state and agent activity; absent from shells older than modes. */
  getKeepAwakeState?(): Promise<DesktopKeepAwakeState>;
  setAgentActivity?(working: boolean): Promise<DesktopKeepAwakeState>;
  onKeepAwakeState?(listener: (state: DesktopKeepAwakeState) => void): () => void;
  onSettingsChanged(listener: (settings: DesktopSettings) => void): () => void;
  onWindowState(listener: (state: DesktopWindowState) => void): () => void;
  onCommand(listener: (command: DesktopCommand) => void): () => void;
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void;
  /** Nightly bug reports (apps/desktop/src/types.ts `PolythDesktopBugReportApi`).
   *  Only the bug-report package uses it, through its own structural type. */
  bugReport?: unknown;
}

declare global {
  interface Window {
    polythDesktop?: PolythDesktopApi;
    polythDesktopWindow?: PolythDesktopWindowApi;
  }
}

export const desktopBridge = (): PolythDesktopApi | undefined =>
  typeof window === "undefined" ? undefined : window.polythDesktop;

/** A Desktop second window's own caption-control bridge; undefined in the
 *  main window and in a browser. */
export const desktopWindowBridge = (): PolythDesktopWindowApi | undefined =>
  typeof window === "undefined" ? undefined : window.polythDesktopWindow;

/** The bridge only when the window shows this computer's own server: file paths
 *  name files here, and only then may they open in the native file manager. */
export const localDesktopBridge = (): PolythDesktopApi | undefined => {
  const bridge = desktopBridge();
  // Undefined is a shell older than client mode, always on this computer's server.
  return bridge && (bridge.surface === undefined || bridge.surface === "local") ? bridge : undefined;
};

/** The window shows another Polyth, through Link or by address. */
export const onRemoteDesktopSurface = (): boolean => desktopBridge()?.surface === "remote";

/** The window runs this computer's own server: the server and the client are
 *  one app, so settings described as "this device vs. the server" have no
 *  second side here. Shells older than client mode (no `surface` field) are
 *  always this computer's server; an unknown surface (`null`, main.ts's "not
 *  the main window or an address it cannot place") is a client we cannot
 *  classify, so it keeps everything a client gets. */
export const onServerHostSurface = (): boolean => localDesktopBridge() !== undefined;
