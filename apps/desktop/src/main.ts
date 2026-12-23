import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  powerSaveBlocker,
  protocol,
  screen,
  session,
  shell,
  systemPreferences,
  Tray,
  type ContextMenuParams,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type Rectangle,
  type WebContents,
} from "electron";
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { boot } from "@polyth/server";
import { appIconFileName } from "./appIcon.ts";
import { bugReportOrigin, createBugReportClient, encodeScreenshot, MARKED_SCREENSHOT_MAX_BYTES, type BugReportClient } from "./bugReport.ts";
import { cliLauncherPlan, installCliLauncher, openPathFromArgv } from "./cliInstall.ts";
import { createDesktopLog, type DesktopLog } from "./desktopLog.ts";
import { setLinuxAutostartEnabled } from "./linuxAutostart.ts";
import { validateAbsoluteLocalPath } from "./localPath.ts";
import { extraZoomShortcuts } from "./zoomShortcuts.ts";
import { desktopServerPackages } from "./serverPackages.ts";
import { createDesktopSetupClaimBroker } from "./setupClaim.ts";
import { hubResponse } from "./hubProtocol.ts";
import { imageMenuItems } from "./imageMenu.ts";
import { osDisplayName } from "./osDisplayName.ts";
import { desktopUserAgent } from "./userAgent.ts";
import { createPolythLinkClient, type PolythLinkClient } from "./polythLinkClient.ts";
import { withoutForeignSessionCookies } from "./sessionCookieGuard.ts";
import { readSavedServerPort, reserveServerPort, saveServerPort } from "./serverPort.ts";
import {
  DEFAULT_SERVERS_STATE,
  forgetServerKey,
  isConnectionId,
  isThisComputersServer,
  joinInput,
  markMigrated,
  MIGRATION_ACTIONS,
  pendingMigrations,
  type MigrationAction,
  normalizeServerAddress,
  readServersStateSync,
  rememberAddress,
  sameTarget,
  serverKey,
  startupPlan,
  writeServersState,
  type DesktopServersState,
  type DesktopServerTarget,
} from "./servers.ts";
import {
  foldZone,
  planZoneOpen,
  pruneZoneSnapshots,
  readZoneSnapshotsSync,
  recordZoneReport,
  serverZonesView,
  writeZoneSnapshots,
  zonesEnabled,
  type ZoneSnapshots,
  type ZoneSources,
} from "./serverZones.ts";
import {
  DEFAULT_DESKTOP_SETTINGS,
  normalizeDesktopSettings,
  readDesktopSettings,
  readDesktopSettingsSync,
  writeDesktopSettings,
} from "./settings.ts";
import type {
  DesktopCommand,
  DesktopInfo,
  DesktopKeepAwakeState,
  DesktopLocalSetupResult,
  DesktopOwnerPasswordResetResult,
  DesktopJoinRequest,
  DesktopOpenServer,
  DesktopServerAnchor,
  DesktopServerMigrationEntry,
  DesktopServerInfo,
  DesktopServersResult,
  DesktopServerZonesView,
  DesktopServersView,
  DesktopSettings,
  DesktopSystemControls,
  DesktopUpdateState,
  DesktopWindowAction,
  DesktopWindowPlacement,
  DesktopWindowState,
} from "./types.ts";
import { assertUpdaterCapability } from "./updaterCapability.ts";
import { followsMacLegacyFeed, pinnedUpdaterChannel, resolveUpdaterConfig, updateChannelForVersion } from "./updaterChannel.ts";
import { desktopEdition, EditionUnavailableError, workstationServersState, workstationWindowRequestAllowed } from "./edition.ts";
import { releasePageUrl, resolveUpdateInstallMode, type UpdateInstallMode } from "./updaterInstallMode.ts";
import {
  parsePendingUpdate,
  pendingUpdateOutcome,
  UPDATE_WINDOW_ACTIONS,
  UPDATE_WINDOW_SIZE,
  updateWindowBounds,
  type UpdateWindowAction,
} from "./updateWindowView.ts";
import {
  desktopChromeOptions,
  macCaptionGeometry,
  macTrafficLightGroup,
  macTrafficLightPosition,
  normalizeTitleBarAppearance,
  trayIconSize,
} from "./windowChrome.ts";
import { readLinuxSystemControls } from "./linuxButtonLayout.ts";
import { stagedChromiumExecutable } from "./chromiumResource.ts";
import { keepAwakeWanted } from "./keepAwake.ts";
import { createDesktopNativeWebViews, type DesktopNativeWebViews } from "./nativeWebViews.ts";
import {
  blockedFromLocalServer,
  channelAllowed,
  clipboardReadAccess,
  clipboardWriteAllowed,
  HUB_SCHEME,
  hubUrl,
  linkRequest,
  navigationAllowed,
  safeNextPath,
  settingsPatchFor,
  windowSurface,
  type HubOptions,
  type WindowOrigins,
} from "./windowSurface.ts";
import { secondWindowRequest, type SecondWindowRequest } from "./secondWindows.ts";
import { SECOND_WINDOW_CHANNELS, secondWindowSettings } from "./secondWindowChrome.ts";

declare const __POLYTH_OPENCODE_VERSION__: string;
declare const __POLYTH_DESKTOP_FLAVOR__: string;
type DesktopAutoUpdater = typeof import("electron-updater").autoUpdater;
let autoUpdater: DesktopAutoUpdater | null = null;
const backgroundStart = process.argv.includes("--background");
/** The macOS 12 build on macOS 12 updates from its own stable-only feed. */
const macLegacyUpdates = followsMacLegacyFeed(__POLYTH_DESKTOP_FLAVOR__, process.platform, process.getSystemVersion());
/**
 * The workstation edition (docs/security/workstation-edition.md) is a
 * local-only shell: this computer's server on loopback, no Polyth Link, no
 * other servers, and a stable-only update feed of its own.
 */
const edition = desktopEdition(__POLYTH_DESKTOP_FLAVOR__);
const workstation = edition === "workstation";
/** A feed the build is pinned to whatever the chosen channel; null = the chosen channel. */
const pinnedUpdates = pinnedUpdaterChannel(__POLYTH_DESKTOP_FLAVOR__, process.platform, process.getSystemVersion());
/** Where feedback goes; null when an administrator turned it off (src/bugReport.ts). */
const reportOrigin = bugReportOrigin({ version: app.getVersion(), edition, env: process.env });

interface SavedWindowState {
  bounds?: Rectangle;
  maximized?: boolean;
}

const isE2e = process.env.POLYTH_DESKTOP_E2E === "1";
const startupSmoke = process.env.POLYTH_DESKTOP_STARTUP_SMOKE === "1";
const bootstrapLogPath = startupSmoke && process.env.POLYTH_DESKTOP_USER_DATA
  ? join(resolve(process.env.POLYTH_DESKTOP_USER_DATA), "desktop", "polyth-bootstrap.log")
  : null;
const bootstrapTrace = (message: string): void => {
  if (!bootstrapLogPath) return;
  try {
    mkdirSync(dirname(bootstrapLogPath), { recursive: true });
    appendFileSync(bootstrapLogPath, `${new Date().toISOString()} ${message}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {}
};
bootstrapTrace(`main module evaluated on ${process.platform}-${process.arch}`);
// The server list's own origin; privileges must be declared before the app is ready.
protocol.registerSchemesAsPrivileged([
  { scheme: HUB_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
if (process.env.POLYTH_DESKTOP_USER_DATA) {
  bootstrapTrace("before app.setPath(userData)");
  app.setPath("userData", resolve(process.env.POLYTH_DESKTOP_USER_DATA));
  bootstrapTrace("after app.setPath(userData)");
}
bootstrapTrace("before reading startup settings");
/** Until the user picks one, a build follows the channel it was published on. */
const desktopSettingsDefaults: DesktopSettings = {
  ...DEFAULT_DESKTOP_SETTINGS,
  updateChannel: updateChannelForVersion(app.getVersion()),
};
const startupSettings = readDesktopSettingsSync(join(app.getPath("userData"), "desktop", "settings.json"), desktopSettingsDefaults);
bootstrapTrace("after reading startup settings");
const startupLowResourceMode = startupSettings.lowResourceMode;
const startupSoftwareRendering = startupSettings.softwareRendering;
// GPU acceleration is independent of low-resource mode: on integrated
// graphics, software compositing moves every scroll/typing frame onto the CPU
// and is slower than the GPU path. It is only an escape hatch for bad drivers.
if (startupSoftwareRendering) app.disableHardwareAcceleration();
if (startupLowResourceMode) {
  app.commandLine.appendSwitch("disk-cache-size", String(32 * 1024 * 1024));
  process.env.POLYTH_TERM_REPLAY_BYTES ??= String(64 * 1024);
  process.env.POLYTH_MAX_TERMINALS ??= "4";
}
if (process.platform === "linux") {
  app.commandLine.appendSwitch("enable-transparent-visuals");
}
let mainWindow: BrowserWindow | null = null;
/** The small update window: download progress, the restart prompt and the handover to the installer. */
let updateWindow: BrowserWindow | null = null;
let updateWindowCloseTimer: NodeJS.Timeout | null = null;
let tray: Tray | null = null;
let settings: DesktopSettings;
let baseUrl = "";
const desktopSetupClaims = createDesktopSetupClaimBroker(() => requireDesktopSetupLifecycle().issueSetupClaim());
let dataDir = "";
/** Real Chromium pages behind the browser, hosted here for the in-process server. */
let nativeWebViews: DesktopNativeWebViews | null = null;
let logPath = "";
/** Writes `logPath`; null until start() names it. */
let desktopLog: DesktopLog | null = null;
let settingsPath = "";
let windowStatePath = "";
let serverPortPath = "";
let serversPath = "";
let linkClientDir = "";
let servers: DesktopServersState = DEFAULT_SERVERS_STATE;
let serversWrite: Promise<void> = Promise.resolve();
let zoneSnapshotsPath = "";
let zoneSnapshots: ZoneSnapshots = {};
let zoneSnapshotsWrite: Promise<void> = Promise.resolve();
let linkClient: PolythLinkClient | null = null;
let bugReports: BugReportClient | null = null;
/** Other servers this launch has opened: their origin, and which server it is. */
const remoteOrigins = new Map<string, Exclude<DesktopServerTarget, { kind: "local" }>>();
/** The saved Link servers as the native menus show them; the list refreshes it. */
let linkConnections: { id: string; hostLabel: string; revoked: boolean }[] = [];
let lastLinkNudgeAt = 0;
let serverLifecycle: Awaited<ReturnType<typeof boot>> | null = null;
let updateState: DesktopUpdateState = { phase: "idle", message: "Updates are ready to check." };
let quitting = false;
/** app.quit() reached before-quit (quitAndInstall quits only once its installer started). */
let quitStarted = false;
let serverStopped = false;
let keepAwakeBlockerId: number | null = null;
/** The renderer's last report of a working agent; cleared when it reloads or dies. */
let agentsWorking = false;
let updateStartupTimer: NodeJS.Timeout | null = null;
let updateTimer: NodeJS.Timeout | null = null;
let updateInstallMode: UpdateInstallMode = "in-app";
/** "Try again" in the update window: download the release the next check finds. */
let downloadWhenFound = false;
/** The user asked for this download: its end (ready or failed) reopens the update window. */
let downloadWatched = false;
let updatePendingPath = "";
let saveBoundsTimer: NodeJS.Timeout | null = null;
/** A saved maximized window is maximized when first shown, never while hidden:
 *  on Windows `maximize()` also shows the window, which would defeat
 *  start-hidden and login-item background starts. */
let pendingMaximize = false;

app.setName("Polyth");
// Windows groups taskbar buttons and attributes toast notifications by the
// AppUserModelID; it must match the installer's appId or notifications from
// the renderer are dropped/unbranded.
if (process.platform === "win32") app.setAppUserModelId("com.polyth.desktop");

const log = (message: string, error?: unknown): void => {
  const suffix = error === undefined
    ? ""
    : ` ${error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error)}`;
  const line = `${new Date().toISOString()} ${message}${suffix}\n`;
  console.log(`[desktop] ${message}`, error ?? "");
  desktopLog?.write(line);
};

const packagedResource = (name: string): string => join(process.resourcesPath, name);

/** The icon artwork the person picked (Settings → Appearance → App icon).
 *  `original` carries the re-framed mark of scripts/prepare-icon.mjs, Windows
 *  with the 256px build/icon-win.png its .ico tops out at; `flat` and `mono`
 *  are 512px (appIcon.ts), the mono one following the OS theme. */
const appIconPath = (): string => {
  const name = appIconFileName(settings?.appIcon ?? "original", process.platform, nativeTheme.shouldUseDarkColors);
  return app.isPackaged ? packagedResource(name) : join(app.getAppPath(), "build", name);
};

/** Put the current icon on everything that draws it: the windows (Windows and
 *  Linux; macOS draws the bundle icon, not a window one), the Dock and the
 *  tray. A packaged app's file or bundle icon stays the one it was installed
 *  with: the OS reads that at install time. */
const applyAppIcon = (): void => {
  const path = appIconPath();
  const icon = nativeImage.createFromPath(path);
  if (icon.isEmpty()) {
    log(`App icon unreadable: ${path}`);
    return;
  }
  if (process.platform === "darwin") app.dock?.setIcon(icon);
  else for (const window of BrowserWindow.getAllWindows()) if (!window.isDestroyed()) window.setIcon(icon);
  if (tray && !tray.isDestroyed()) {
    const size = trayIconSize(process.platform);
    tray.setImage(icon.resize({ width: size, height: size, quality: "best" }));
  }
};

const opencodePath = (): string => {
  const executable = process.platform === "win32" ? "opencode.exe" : "opencode";
  return app.isPackaged
    ? packagedResource(join("opencode", `${process.platform}-${process.arch}`, executable))
    : join(app.getAppPath(), "resources", "opencode", `${process.platform}-${process.arch}`, executable);
};

const webDistPath = (): string => app.isPackaged
  ? packagedResource("web")
  : resolve(app.getAppPath(), "../web/dist");

const webPackagesPath = (): string => app.isPackaged
  ? packagedResource("packages")
  : resolve(app.getAppPath(), "../../packages");

const linkHostPath = (): string | undefined => {
  if (workstation) return undefined;
  if (process.env.POLYTH_LINK_HOST) return process.env.POLYTH_LINK_HOST;
  const executable = process.platform === "win32" ? "polyth-link-host.exe" : "polyth-link-host";
  return app.isPackaged ? packagedResource(join("polyth-link", executable)) : undefined;
};

const linkClientBinary = (): string | undefined => {
  if (workstation) return undefined;
  if (process.env.POLYTH_LINK_CLIENT) return process.env.POLYTH_LINK_CLIENT;
  const executable = process.platform === "win32" ? "polyth-link-client.exe" : "polyth-link-client";
  return app.isPackaged ? packagedResource(join("polyth-link", executable)) : undefined;
};

const readSavedWindowState = (): SavedWindowState => {
  try {
    const raw = JSON.parse(readFileSync(windowStatePath, "utf8")) as SavedWindowState;
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
};

const visibleBounds = (saved?: Rectangle): Rectangle | undefined => {
  if (!saved || ![saved.x, saved.y, saved.width, saved.height].every(Number.isFinite)) return undefined;
  if (saved.width < 700 || saved.height < 500) return undefined;
  const intersects = screen.getAllDisplays().some(({ workArea }) =>
    saved.x < workArea.x + workArea.width
    && saved.x + saved.width > workArea.x
    && saved.y < workArea.y + workArea.height
    && saved.y + saved.height > workArea.y);
  return intersects ? saved : undefined;
};

const saveWindowState = (): void => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const previous = readSavedWindowState();
  const next: SavedWindowState = {
    bounds: mainWindow.isMaximized() ? previous.bounds : mainWindow.getBounds(),
    maximized: mainWindow.isMaximized() || pendingMaximize,
  };
  const temp = `${windowStatePath}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(windowStatePath), { recursive: true });
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, windowStatePath);
  } catch (error) {
    log("Could not save window state", error);
  }
};

const scheduleWindowStateSave = (): void => {
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = setTimeout(saveWindowState, 250);
  saveBoundsTimer.unref?.();
};

/** Linux: the desktop environment's caption-button layout, re-read when the
 *  window gains focus (at most every 5 s) so a change in GNOME/KDE settings
 *  reaches Polyth's buttons without a restart. */
let systemControls: DesktopSystemControls | null = null;
let systemControlsReadAt = 0;
let systemControlsReading: Promise<void> | null = null;
const refreshSystemControls = (): Promise<void> => {
  if (process.platform !== "linux") return Promise.resolve();
  if (systemControlsReading) return systemControlsReading;
  if (systemControlsReadAt && Date.now() - systemControlsReadAt < 5000) return Promise.resolve();
  systemControlsReading = readLinuxSystemControls().then((next) => {
    systemControlsReadAt = Date.now();
    const changed = JSON.stringify(next) !== JSON.stringify(systemControls);
    systemControls = next;
    if (changed) broadcastWindowState();
  }).catch(() => { systemControlsReadAt = Date.now(); }).finally(() => { systemControlsReading = null; });
  return systemControlsReading;
};

/** Open second windows by request key (openSecondWindow below). */
const secondWindows = new Map<string, BrowserWindow>();

const windowStateOf = (window: BrowserWindow | null): DesktopWindowState => {
  const live = window && !window.isDestroyed() ? window : null;
  return {
    maximized: live?.isMaximized() ?? false,
    fullscreen: live?.isFullScreen() ?? false,
    visible: live?.isVisible() ?? false,
    focused: live?.isFocused() ?? false,
    ...(process.platform === "linux" ? { systemControls } : {}),
  };
};
const windowState = (): DesktopWindowState => windowStateOf(mainWindow);

const sendToRenderer = (channel: string, value: unknown): void => {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send(channel, value);
};

/** Whether the small update window owns the update progress. It owns it from
 *  the moment it exists, not only once it is painted: the main-window notice
 *  and the small window sit in the same corner, so a notice that outlived
 *  window creation could be covered by a window without a single click
 *  reaching it. Closing the window (not hiding it) releases the progress. */
const updateWindowOpen = (): boolean => !!updateWindow && !updateWindow.isDestroyed();

/** The updater state as both windows see it. */
const publishedUpdateState = (): DesktopUpdateState => ({ ...updateState, progressWindow: updateWindowOpen() });

const broadcastUpdateState = (): void => {
  const state = publishedUpdateState();
  sendToRenderer("desktop:update:state", state);
  if (updateWindow && !updateWindow.isDestroyed() && !updateWindow.webContents.isDestroyed()) {
    updateWindow.webContents.send("desktop:update:state", state);
  }
};

/** A second window's own state, on its own channel (secondWindowChrome.ts). */
const sendSecondWindowState = (window: BrowserWindow): void => {
  if (window.isDestroyed() || window.webContents.isDestroyed()) return;
  window.webContents.send(SECOND_WINDOW_CHANNELS.state, windowStateOf(window));
};

const broadcastWindowState = (): void => {
  sendToRenderer("desktop:window:state", windowState());
  // The Linux caption layout is shared: every second window follows it too.
  for (const window of secondWindows.values()) sendSecondWindowState(window);
};

const sendCommand = (command: DesktopCommand): void => {
  showWindow();
  sendToRenderer("desktop:command", command);
};

const revealWindow = (window: BrowserWindow): void => {
  if (pendingMaximize) {
    pendingMaximize = false;
    window.maximize();
  }
  window.show();
  window.focus();
};

const showWindow = (): void => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    void createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  revealWindow(mainWindow);
  broadcastWindowState();
};

const applyLoginSetting = async (): Promise<void> => {
  if (!app.isPackaged) return;
  if (process.platform === "linux") {
    const file = await setLinuxAutostartEnabled({ enabled: settings.launchAtLogin });
    log(`Linux launch-at-login ${settings.launchAtLogin ? "enabled" : "disabled"}: ${file}`);
    return;
  }
  if (process.platform !== "darwin" && process.platform !== "win32") return;
  app.setLoginItemSettings({
    openAtLogin: settings.launchAtLogin,
    ...(process.platform === "darwin"
      ? { openAsHidden: settings.launchAtLogin, args: settings.launchAtLogin ? ["--background"] : [] }
      : { args: settings.launchAtLogin ? ["--background"] : [] }),
  });
};

const keepAwakeActive = (): boolean => keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId);

const keepAwakeState = (): DesktopKeepAwakeState => ({
  enabled: settings.keepAwake,
  mode: settings.keepAwakeMode,
  working: agentsWorking,
  active: keepAwakeActive(),
});

const applyKeepAwakeSetting = (): void => {
  const active = keepAwakeActive();
  const wanted = keepAwakeWanted(settings, agentsWorking);
  if (wanted && !active) {
    keepAwakeBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    log(`Keep-awake started (${settings.keepAwakeMode})`);
  } else if (!wanted && active && keepAwakeBlockerId !== null) {
    powerSaveBlocker.stop(keepAwakeBlockerId);
    keepAwakeBlockerId = null;
    log("Keep-awake stopped");
  }
  sendToRenderer("desktop:keep-awake:state", keepAwakeState());
};

/** A reloaded or crashed renderer can no longer report its agents: forget the
 *  last report so a "working" blocker never outlives the page that asked. */
const resetAgentActivity = (): void => {
  if (!agentsWorking) return;
  agentsWorking = false;
  applyKeepAwakeSetting();
};

const persistSettings = async (patch: unknown): Promise<DesktopSettings> => {
  const requested = patch && typeof patch === "object" && !Array.isArray(patch)
    ? patch as Partial<DesktopSettings>
    : {};
  // Choosing a side is a manual choice: a renderer that predates following
  // the system layout sends only the side, and it must still take effect.
  const explicitSide = "controlsPosition" in requested && !("controlsFollowSystem" in requested)
    ? { controlsFollowSystem: false }
    : {};
  const next = normalizeDesktopSettings({ ...settings, ...requested, ...explicitSide }, desktopSettingsDefaults);
  const channelChanged = next.updateChannel !== settings.updateChannel;
  const iconChanged = next.appIcon !== settings.appIcon;
  settings = next;
  if (iconChanged) applyAppIcon();
  await applyLoginSetting();
  applyKeepAwakeSetting();
  if (channelChanged) applyUpdateChannel();
  refreshAutomaticUpdateSchedule();
  await writeDesktopSettings(settingsPath, settings);
  sendToRenderer("desktop:settings:changed", settings);
  const chromeSettings = secondWindowSettings(settings);
  for (const window of secondWindows.values()) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(SECOND_WINDOW_CHANNELS.settings, chromeSettings);
  }
  rebuildTrayMenu();
  return settings;
};

const setUpdateState = (next: DesktopUpdateState): DesktopUpdateState => {
  const previousPhase = updateState.phase;
  updateState = { ...next, installMode: updateInstallMode };
  broadcastUpdateState();
  // Progress ticks only refresh the windows; the tray and the log follow phases.
  if (next.phase !== "downloading" || previousPhase !== "downloading") {
    rebuildTrayMenu();
    log(`Updater: ${next.phase} — ${next.message}`);
  }
  return publishedUpdateState();
};

const checkForUpdates = async (): Promise<DesktopUpdateState> => {
  if (!app.isPackaged || isE2e) {
    return setUpdateState({
      phase: "disabled",
      message: app.isPackaged ? "Update checks are disabled in the desktop test harness." : "Update checks are available in packaged builds.",
    });
  }
  try {
    const updater = autoUpdater;
    if (!updater) throw new Error("Updater is not configured");
    assertUpdaterCapability({ packaged: app.isPackaged });
    await updater.checkForUpdates();
  } catch (error) {
    setUpdateState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
  }
  return publishedUpdateState();
};

function refreshAutomaticUpdateSchedule(): void {
  if (updateStartupTimer) clearTimeout(updateStartupTimer);
  if (updateTimer) clearInterval(updateTimer);
  updateStartupTimer = null;
  updateTimer = null;
  if (!settings.automaticUpdates || !app.isPackaged || isE2e) return;
  updateStartupTimer = setTimeout(() => {
    updateStartupTimer = null;
    void checkForUpdates();
  }, startupLowResourceMode ? 60_000 : 12_000);
  updateStartupTimer.unref?.();
  updateTimer = setInterval(() => void checkForUpdates(), 6 * 60 * 60 * 1_000);
  updateTimer.unref?.();
}

/** A download the user asked for shows its progress in the small update window. */
const downloadUpdate = async ({ showProgress = false }: { showProgress?: boolean } = {}): Promise<DesktopUpdateState> => {
  if (updateState.phase !== "available") {
    if (showProgress && (updateState.phase === "downloading" || updateState.phase === "downloaded")) {
      if (updateState.phase === "downloading") downloadWatched = true;
      void showUpdateWindow();
    }
    return publishedUpdateState();
  }
  if (updateInstallMode === "manual") return openUpdateReleasePage();
  const version = updateState.version;
  setUpdateState({
    phase: "downloading", message: `Downloading Polyth ${version ?? "update"}…`, ...(version ? { version } : {}),
  });
  downloadWatched = showProgress;
  if (showProgress) void showUpdateWindow();
  try {
    const updater = autoUpdater;
    if (!updater) throw new Error("Updater is not configured");
    await updater.downloadUpdate();
  } catch (error) {
    setUpdateState({ phase: "error", message: error instanceof Error ? error.message : String(error) });
    if (downloadWatched) void showUpdateWindow();
    downloadWatched = false;
  }
  return publishedUpdateState();
};

/** "Try again" after a failed download or install: check, then download what it finds. */
const retryUpdate = async (): Promise<void> => {
  if (updateState.phase === "available") { await downloadUpdate({ showProgress: true }); return; }
  downloadWhenFound = updateInstallMode === "in-app";
  await checkForUpdates();
};

const clearUpdateWindowCloseTimer = (): void => {
  if (updateWindowCloseTimer) clearTimeout(updateWindowCloseTimer);
  updateWindowCloseTimer = null;
};

const closeUpdateWindow = (): void => {
  clearUpdateWindowCloseTimer();
  if (updateWindow && !updateWindow.isDestroyed()) updateWindow.close();
};

const createUpdateWindow = (): BrowserWindow => {
  const display = mainWindow && !mainWindow.isDestroyed()
    ? screen.getDisplayMatching(mainWindow.getBounds())
    : screen.getPrimaryDisplay();
  const window = new BrowserWindow({
    ...updateWindowBounds(display.workArea, UPDATE_WINDOW_SIZE),
    show: false,
    frame: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    roundedCorners: true,
    title: "Polyth update",
    icon: appIconPath(),
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#14171d" : "#ffffff",
    webPreferences: {
      preload: join(import.meta.dirname, "update-window-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  if (process.platform !== "darwin") window.setMenuBarVisibility(false);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  // Hiding closes it: a hidden window would keep the app alive once the main
  // window is gone. Reopening rebuilds it from the current state.
  window.on("show", broadcastUpdateState);
  window.on("closed", () => {
    if (updateWindow !== window) return;
    updateWindow = null;
    clearUpdateWindowCloseTimer();
    broadcastUpdateState();
  });
  void window.loadFile(join(import.meta.dirname, "update-window.html")).catch((error: unknown) => log("Update window failed to load", error));
  return window;
};

/**
 * Shows the small update window without taking focus from the main window
 * (`focus` for an explicit "show progress"). Resolves once it is painted, or
 * after a short wait, so a state about to end the process is seen first.
 */
function showUpdateWindow({ focus = false }: { focus?: boolean } = {}): Promise<void> {
  if (isE2e) return Promise.resolve();
  clearUpdateWindowCloseTimer();
  const existing = updateWindow && !updateWindow.isDestroyed() ? updateWindow : null;
  const window = existing ?? createUpdateWindow();
  updateWindow = window;
  // The notice in the main window steps aside as soon as the small window
  // exists, not only once it is painted: while it is being created both were
  // visible in the same corner, and the small window covered the notice's
  // restart button.
  broadcastUpdateState();
  const reveal = () => {
    if (window.isDestroyed()) return;
    try {
      if (focus) window.show();
      else if (!window.isVisible()) window.showInactive();
      window.moveTop();
    } catch (error) {
      log("Could not reveal the update window", error);
    }
  };
  if (existing && !window.webContents.isLoading()) {
    reveal();
    return Promise.resolve();
  }
  return new Promise((resolveShown) => {
    // A page that never reports ready-to-show (a broken bundle, a vanished
    // html file) must still reveal the window: otherwise the app waits and
    // then quits with no progress surface at all. The 1.5 s fallback reveals
    // whatever the window has rather than silently staying hidden.
    const timer = setTimeout(() => {
      reveal();
      resolveShown();
    }, 1_500);
    window.once("ready-to-show", () => { clearTimeout(timer); reveal(); resolveShown(); });
  });
}

/** An explicit "show progress": the window comes forward and follows the download to its end. */
function showUpdateProgress(): Promise<void> {
  if (updateState.phase === "downloading") downloadWatched = true;
  return showUpdateWindow({ focus: true });
}

/** Closes a window that only reports news (installed, up to date) after a while. */
const closeUpdateWindowLater = (delayMs: number): void => {
  clearUpdateWindowCloseTimer();
  updateWindowCloseTimer = setTimeout(() => {
    updateWindowCloseTimer = null;
    if (!["available", "downloading", "downloaded", "installing", "error"].includes(updateState.phase)) closeUpdateWindow();
  }, delayMs);
  updateWindowCloseTimer.unref?.();
};

const runUpdateWindowAction = async (action: UpdateWindowAction): Promise<void> => {
  if (action === "hide") closeUpdateWindow();
  else if (action === "download") await downloadUpdate({ showProgress: true });
  else if (action === "install") await installUpdate();
  else await retryUpdate();
};

/** Started on first use: an install that only runs its own server never spawns it. */
const requireLinkClient = (): PolythLinkClient => {
  if (linkClient) return linkClient;
  const binary = linkClientBinary();
  if (!binary || !existsSync(binary)) throw Object.assign(new Error("link-unavailable"), { code: "link-unavailable" });
  const client = createPolythLinkClient({
    binary,
    dataDir: linkClientDir,
    webDist: webDistPath(),
    packagesDir: webPackagesPath(),
    log,
  });
  // Its sessions and proxies went with it: an open page has nothing behind it.
  client.onExit(() => {
    if (servers.active.kind !== "link" || surfaceOf(mainWindow?.webContents.getURL() ?? "") !== "remote") return;
    void openServerList({ open: servers.active.id, resume: true });
  });
  linkClient = client;
  return client;
};

/** One write at a time, and each writes the latest state: a change often comes
 *  right after another, and an older write must not land on top of a newer one. */
const persistServers = (next: DesktopServersState): void => {
  servers = next;
  serversWrite = serversWrite
    .then(() => writeServersState(serversPath, servers))
    .catch((error: unknown) => log("Could not save the server list", error));
};

const persistZoneSnapshots = (next: ZoneSnapshots): void => {
  if (next === zoneSnapshots) return;
  zoneSnapshots = next;
  zoneSnapshotsWrite = zoneSnapshotsWrite
    .then(() => writeZoneSnapshots(zoneSnapshotsPath, zoneSnapshots))
    .catch((error: unknown) => log("Could not save the server zones", error));
};

const windowOrigins = (): WindowOrigins => ({
  local: baseUrl ? new URL(baseUrl).origin : null,
  remote: new Set(remoteOrigins.keys()),
});

const surfaceOf = (url: string) => windowSurface(url, windowOrigins());

const serversView = (): DesktopServersView => {
  const lifecycle = serverLifecycle;
  const binary = linkClientBinary();
  return {
    active: servers.active,
    runLocalServer: servers.runLocalServer,
    local: !lifecycle ? "stopped" : "setup" in lifecycle && lifecycle.setup === true ? "setup" : "running",
    linkAvailable: !!binary && existsSync(binary),
    addresses: servers.addresses,
  };
};

const addressLabel = (url: string): string => {
  try { return new URL(url).host; } catch { return url; }
};

const activeServerInfo = (): DesktopServerInfo => {
  const active = servers.active;
  if (active.kind === "link") {
    return { kind: "link", label: linkConnections.find((item) => item.id === active.id)?.hostLabel || "Polyth" };
  }
  return active.kind === "address" ? { kind: "address", label: addressLabel(active.url) } : { kind: "local", label: "This computer" };
};

/** The name a pairing shows on the other computer's device list: the platform,
 *  never the host name, which often carries a person's name to someone else's
 *  server. The Link page numbers repeats ("Mac 2"). */
const deviceLabel = (): string =>
  process.platform === "darwin" ? "Mac" : process.platform === "win32" ? "Windows PC" : "Linux PC";

const dropLinkOrigin = (connectionId: string): void => {
  for (const [origin, target] of remoteOrigins) {
    if (target.kind === "link" && target.id === connectionId) remoteOrigins.delete(origin);
  }
};

/** Live Link sessions are only ever the one on screen. */
const disconnectLinkSessions = async (except?: string): Promise<void> => {
  const ids = [...remoteOrigins.values()].flatMap((target) => target.kind === "link" && target.id !== except ? [target.id] : []);
  for (const connectionId of ids) {
    dropLinkOrigin(connectionId);
    await linkClient?.invoke("disconnect", { connectionId }).catch((error: unknown) => log("Could not close a Link session", error));
  }
};

const refreshLinkConnections = async (): Promise<void> => {
  if (workstation) return;
  // Nothing was ever paired: no reason to start the client for a menu.
  if (!existsSync(join(linkClientDir, "connections.json"))) return;
  try {
    rememberLinkConnections(await requireLinkClient().invoke("connections.list"));
  } catch (error) {
    log("Could not read the saved servers", error);
  }
};

const rememberLinkConnections = (raw: unknown): void => {
  linkConnections = (Array.isArray(raw) ? raw as Array<Record<string, unknown>> : [])
    .filter((item) => isConnectionId(item.id))
    .map((item) => ({
      id: item.id as string,
      hostLabel: typeof item.hostLabel === "string" ? item.hostLabel : "",
      revoked: item.revoked === true || item.pairingState === "revoked",
    }));
  // A real answer names every paired server: the zones of the rest are stale.
  if (Array.isArray(raw)) {
    persistZoneSnapshots(pruneZoneSnapshots(zoneSnapshots, new Set([
      "local",
      ...linkConnections.map((link) => `link:${link.id}`),
      ...servers.addresses.map((address) => `address:${address.url}`),
    ])));
  }
  rebuildTrayMenu();
};

/** A proxy the client just opened, in the shape the list expects, and the port
 *  to ask for next time so this server keeps its origin and its shell state. */
const noteLinkLaunch = (raw: Record<string, unknown>, fallbackId?: string): { origin: string; bootstrapUrl: string; connectionId: string } => {
  const origin = String(raw.origin ?? "");
  const bootstrapUrl = String(raw.bootstrapUrl ?? raw.bootstrap ?? "");
  const connectionId = String(raw.connectionId ?? fallbackId ?? "");
  if (!origin || !bootstrapUrl || !isConnectionId(connectionId)) {
    throw Object.assign(new Error("transport-protocol-error"), { code: "transport-protocol-error" });
  }
  const parsed = new URL(origin);
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") {
    throw Object.assign(new Error("transport-protocol-error"), { code: "transport-protocol-error" });
  }
  remoteOrigins.set(parsed.origin, { kind: "link", id: connectionId });
  const port = Number(parsed.port);
  if (servers.linkPorts[connectionId] !== port) {
    persistServers({ ...servers, linkPorts: { ...servers.linkPorts, [connectionId]: port } });
  }
  return { origin: parsed.origin, bootstrapUrl, connectionId };
};

const failureCode = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : "unavailable";
};

const linkCall = async (rawMethod: unknown, rawParams: unknown): Promise<DesktopServersResult<unknown>> => {
  if (workstation) return { ok: false, code: new EditionUnavailableError("Polyth Link").code };
  try {
    const { method, params } = linkRequest(rawMethod, rawParams);
    const client = requireLinkClient();
    const id = typeof params.connectionId === "string" ? params.connectionId : undefined;
    const port = id ? servers.linkPorts[id] : undefined;
    const sent = method === "pairing.begin"
      ? { label: deviceLabel(), ...params }
      : (method === "connect" || method === "connection.recover") && port
        ? { ...params, preferredPort: port }
        : params;
    const result = await client.invoke<Record<string, unknown>>(method, sent);
    switch (method) {
      case "connections.list":
        rememberLinkConnections(result);
        return { ok: true, result };
      case "connect":
      case "pairing.confirm": {
        const launch = noteLinkLaunch(result, id);
        await refreshLinkConnections();
        return { ok: true, result: launch };
      }
      case "connection.recover":
        if (result.state === "orphaned") {
          // The host answered that this pairing never finished: the identity is
          // useless, so it goes and the person pairs again.
          await client.invoke("forget", { connectionId: id });
          await refreshLinkConnections();
          return { ok: true, result: { state: "needs-pairing", connectionId: id } };
        }
        return { ok: true, result: { state: "connected", launch: noteLinkLaunch(result, id) } };
      case "disconnect":
        if (id) dropLinkOrigin(id);
        return { ok: true, result };
      case "forget": {
        if (id) {
          dropLinkOrigin(id);
          const { [id]: _forgotten, ...linkPorts } = servers.linkPorts;
          const active = servers.active.kind === "link" && servers.active.id === id
            ? { kind: "local" as const }
            : servers.active;
          persistServers(forgetServerKey({ ...servers, linkPorts, active }, `link:${id}`));
          const { [`link:${id}`]: _zone, ...zones } = zoneSnapshots;
          persistZoneSnapshots(zones);
        }
        await refreshLinkConnections();
        return { ok: true, result };
      }
      default:
        return { ok: true, result };
    }
  } catch (error) {
    return { ok: false, code: failureCode(error) };
  }
};

const loadInWindow = async (url: string): Promise<void> => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    await createWindow(url);
    return;
  }
  showWindow();
  await mainWindow.loadURL(url).catch((error: unknown) => log("Window navigation failed", error));
};

/** The workstation edition has no server list: only this computer's server opens. */
const openServerList = (options: HubOptions = {}): Promise<void> => workstation
  ? openServer({ kind: "local" })
  : loadInWindow(hubUrl(options));

/** The status route of a server, with where its redirects ended: `net.fetch`
 *  reports neither the final URL nor, in manual mode, the redirect's target. */
const readServerStatus = (url: string): Promise<{ finalUrl: string; status: number; text: string }> =>
  new Promise((resolvePromise, rejectPromise) => {
    let finalUrl = url;
    let hops = 0;
    const request = net.request({ url, redirect: "manual" });
    const timer = setTimeout(() => {
      request.abort();
      rejectPromise(new Error("timed out"));
    }, 8_000);
    const fail = (error: Error): void => {
      clearTimeout(timer);
      rejectPromise(error);
    };
    request.on("redirect", (_status, _method, location) => {
      hops += 1;
      if (hops > 5) {
        request.abort();
        fail(new Error("too many redirects"));
        return;
      }
      finalUrl = location;
      request.followRedirect();
    });
    request.on("response", (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
      });
      response.on("end", () => {
        clearTimeout(timer);
        resolvePromise({ finalUrl, status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") });
      });
      response.on("error", fail);
    });
    request.on("error", fail);
    request.end();
  });

/**
 * Polyth answers its status route with a boolean `required`; nothing else does.
 * Returns the origin that answered: a server that sends http to https (or to
 * another name) is that origin from here on, because a page the window was not
 * told about has no surface and so no window controls.
 */
const checkServerAddress = async (url: string): Promise<string> => {
  const unreachable = (cause: unknown): Error => {
    log(`Could not reach ${url}`, cause);
    return Object.assign(new Error("server-unreachable"), { code: "server-unreachable" });
  };
  let answer: Awaited<ReturnType<typeof readServerStatus>>;
  try {
    answer = await readServerStatus(`${url}/api/auth/status`);
  } catch (error) {
    throw unreachable(error);
  }
  // A proxy in front of a stopped server answers too: that is not a wrong address.
  if (answer.status >= 500) throw unreachable(new Error(`HTTP ${answer.status}`));
  let body: unknown = null;
  try {
    body = JSON.parse(answer.text);
  } catch { /* not this API */ }
  if (answer.status >= 400 || typeof (body as { required?: unknown } | null)?.required !== "boolean") {
    throw Object.assign(new Error("not-polyth"), { code: "not-polyth" });
  }
  return normalizeServerAddress(new URL(answer.finalUrl).origin);
};

const openServer = async (target: DesktopOpenServer): Promise<void> => {
  if (workstation && target.kind !== "local") throw new EditionUnavailableError("Connecting to another server");
  if (target.kind === "local") {
    if (!servers.runLocalServer) persistServers({ ...servers, runLocalServer: true });
    if (!serverLifecycle) await startServer();
    await loadInWindow(`${baseUrl}${safeNextPath(target.path) ?? ""}`);
    return;
  }
  const typed = normalizeServerAddress(target.url);
  if (isThisComputersServer(typed, baseUrl)) return openServer({ kind: "local" });
  const url = await checkServerAddress(typed);
  if (isThisComputersServer(url, baseUrl)) return openServer({ kind: "local" });
  remoteOrigins.set(url, { kind: "address", url });
  persistServers(rememberAddress(servers, url, Date.now()));
  await loadInWindow(`${url}${safeNextPath(target.path) ?? ""}`);
};

/**
 * First-run setup of this computer's server never finished and the person went
 * to another server: they only connect. The setup server holds nothing, so it
 * stops now, and choosing "This computer" later brings first-run back.
 */
const retireUnfinishedLocalSetup = async (): Promise<void> => {
  const lifecycle = serverLifecycle;
  if (!lifecycle || !("setup" in lifecycle) || lifecycle.setup !== true) return;
  serverLifecycle = null;
  baseUrl = "";
  desktopSetupClaims.reset();
  persistServers({ ...servers, runLocalServer: false });
  await lifecycle.shutdown().catch((error: unknown) => log("Could not stop the setup server", error));
  log("Stopped the unfinished first-run server: this app connects to another Polyth");
};

/** The window reached a page: remember the server it belongs to. */
const noteWindowServer = (url: string): void => {
  const surface = surfaceOf(url);
  if (surface === "remote") {
    let origin = "";
    try { origin = new URL(url).origin; } catch { return; }
    const target = remoteOrigins.get(origin);
    if (target && !sameTarget(target, servers.active)) persistServers({ ...servers, active: target });
    void disconnectLinkSessions(target?.kind === "link" ? target.id : undefined);
    void retireUnfinishedLocalSetup();
  } else if (surface === "local") {
    if (servers.active.kind !== "local") persistServers({ ...servers, active: { kind: "local" } });
    void disconnectLinkSessions();
  }
  rebuildTrayMenu();
};

/** A connection may have gone stale while this computer slept or the window sat
 *  in the background. Reading the status makes the client probe it, as the phone
 *  apps do on returning to the foreground. */
const nudgeActiveLink = (): void => {
  const active = servers.active;
  if (active.kind !== "link" || !linkClient) return;
  const now = Date.now();
  if (now - lastLinkNudgeAt < 30_000) return;
  lastLinkNudgeAt = now;
  void linkClient.invoke("status", { connectionId: active.id }).catch(() => undefined);
};

type RemoteConsent = "microphone" | "clipboard" | "zones";

const REMOTE_CONSENT: Record<RemoteConsent, {
  list: "microphoneServers" | "clipboardServers" | "zoneServers";
  message: (label: string) => string;
  detail: string;
}> = {
  microphone: {
    list: "microphoneServers",
    message: (label) => `Let ${label} use the microphone?`,
    detail: "This Polyth is on another computer. It hears what the microphone on this computer picks up while it records.",
  },
  clipboard: {
    list: "clipboardServers",
    message: (label) => `Let ${label} read the clipboard?`,
    detail: "This Polyth is on another computer. It reads what you copied on this computer when you choose Paste in it.",
  },
  zones: {
    list: "zoneServers",
    message: (label) => `Show your other servers in ${label}?`,
    detail: "Its sidebar will list this computer and the other servers you connected, with their projects, so you can move between them. That server will see their names.",
  },
};

/** Whether the person already let another server have this. */
const remoteConsented = (origin: string, use: RemoteConsent): boolean => {
  const target = remoteOrigins.get(origin);
  return target !== undefined && servers[REMOTE_CONSENT[use].list].includes(serverKey(target));
};

const remoteConsentAsks = new Map<string, Promise<boolean>>();

/**
 * This window never asks before using the microphone or reading the clipboard
 * on this computer's own server. Another server is asked about once, by name,
 * because its packages run in this window. Remembered per server; a second
 * request while the question is open waits for the same answer.
 */
const allowRemote = (origin: string, use: RemoteConsent): Promise<boolean> => {
  const target = remoteOrigins.get(origin);
  if (!target) return Promise.resolve(false);
  const key = serverKey(target);
  const { list, message, detail } = REMOTE_CONSENT[use];
  if (servers[list].includes(key)) return Promise.resolve(true);
  const pending = remoteConsentAsks.get(`${use}:${key}`);
  if (pending) return pending;
  const label = target.kind === "address"
    ? addressLabel(target.url)
    : linkConnections.find((item) => item.id === target.id)?.hostLabel || "this server";
  const options = {
    type: "question" as const,
    message: message(label),
    detail,
    buttons: ["Allow", "Don't allow"],
    defaultId: 1,
    cancelId: 1,
  };
  const ask = (async () => {
    const { response } = await (mainWindow && !mainWindow.isDestroyed()
      ? dialog.showMessageBox(mainWindow, options)
      : dialog.showMessageBox(options));
    if (response !== 0) return false;
    if (!servers[list].includes(key)) persistServers({ ...servers, [list]: [...servers[list], key] });
    return true;
  })().finally(() => remoteConsentAsks.delete(`${use}:${key}`));
  remoteConsentAsks.set(`${use}:${key}`, ask);
  return ask;
};

const zoneSources = (): ZoneSources => {
  const lifecycle = serverLifecycle;
  return {
    servers,
    links: linkConnections,
    // A server still in first-run setup holds nothing to go back to.
    localAvailable: lifecycle ? !("setup" in lifecycle && lifecycle.setup === true) : servers.runLocalServer,
    snapshots: zoneSnapshots,
  };
};

/** The server a page belongs to, read from its own frame, never from what it says. */
const senderServer = (event: IpcMainInvokeEvent): DesktopServerTarget | null => {
  const url = event.senderFrame?.url ?? "";
  const surface = surfaceOf(url);
  if (surface === "local") return { kind: "local" };
  if (surface !== "remote") return null;
  try { return remoteOrigins.get(new URL(url).origin) ?? null; } catch { return null; }
};

const NO_ZONES: DesktopServerZonesView = { access: "granted", zones: [] };

const zonesFor = async (event: IpcMainInvokeEvent): Promise<DesktopServerZonesView> => {
  const sender = senderServer(event);
  // Other servers are joined Spaces here: no zones while this computer runs its own.
  if (workstation || !sender || !zonesEnabled(servers)) return NO_ZONES;
  await refreshLinkConnections();
  return serverZonesView(sender, zoneSources());
};

const openZone = async (event: IpcMainInvokeEvent, request: unknown): Promise<DesktopServersResult<void>> => {
  const sender = senderServer(event);
  if (workstation || !sender) return { ok: false, code: "invalid-request" };
  const plan = planZoneOpen(sender, zoneSources(), request as { key?: unknown; projectId?: unknown } | null);
  if (!plan) return { ok: false, code: "invalid-request" };
  try {
    if (plan.kind === "server-list") await openServerList();
    else if (plan.kind === "link") await openServerList({ open: plan.id, ...(plan.path ? { next: plan.path } : {}) });
    else await openServer(plan);
    return { ok: true, result: undefined };
  } catch (error) {
    log("Could not open the server zone", error);
    // The list says why, in the page's language, and offers the way on.
    const code = failureCode(error);
    void openServerList({ error: code });
    return { ok: false, code };
  }
};

/** A join request waiting for this computer's shell to take it (`desktop:servers:join:take`). */
let pendingJoin: DesktopJoinRequest | null = null;

/**
 * Shows this computer's shell on Settings → Spaces with the join dialog open,
 * optionally prefilled (an https address or a pairing link, validated here and
 * again by the dialog). Never moves the window to another server. A computer
 * that runs no server of its own only connects, so the server list opens.
 */
const joinServer = async (rawInput?: unknown): Promise<void> => {
  if (workstation) return openServer({ kind: "local" });
  if (!servers.runLocalServer) return openServerList({ add: true });
  const input = joinInput(rawInput);
  pendingJoin = input ? { input } : {};
  if (surfaceOf(mainWindow?.webContents.getURL() ?? "") === "local") {
    sendCommand("join-server");
    return;
  }
  // The shell takes the request when it starts (installDesktopIntegration).
  await openServer({ kind: "local" });
};

/** Saved servers still to deal with, for the notice in this computer's shell. */
const migrationEntries = (): DesktopServerMigrationEntry[] =>
  workstation ? [] : pendingMigrations(servers, linkConnections.map((link) => ({ id: link.id, label: link.hostLabel })));

const resolveMigration = async (entry: DesktopServerMigrationEntry, action: MigrationAction): Promise<void> => {
  if (action !== "remove") {
    persistServers(markMigrated(servers, entry.key));
    return;
  }
  if (entry.kind === "address" && entry.url) {
    const url = entry.url;
    const active = servers.active.kind === "address" && servers.active.url === url ? { kind: "local" as const } : servers.active;
    persistServers(forgetServerKey({ ...servers, active, addresses: servers.addresses.filter((address) => address.url !== url) }, entry.key));
    const { [entry.key]: _zone, ...zones } = zoneSnapshots;
    persistZoneSnapshots(zones);
    rebuildTrayMenu();
    return;
  }
  const id = entry.key.slice("link:".length);
  const forgotten = await linkCall("forget", { connectionId: id });
  if (forgotten.ok) persistServers(forgetServerKey(servers, entry.key));
};

const serverMenuItems = (): MenuItemConstructorOptions[] => {
  const active = servers.active;
  return [
    {
      label: "This computer",
      type: "radio",
      checked: active.kind === "local",
      click: () => void openServer({ kind: "local" }).catch((error: unknown) => log("Could not open this computer's server", error)),
    },
    ...linkConnections.map((connection): MenuItemConstructorOptions => ({
      label: connection.hostLabel || "Polyth",
      type: "radio",
      checked: active.kind === "link" && active.id === connection.id,
      enabled: !connection.revoked,
      click: () => {
        if (active.kind === "link" && active.id === connection.id && surfaceOf(mainWindow?.webContents.getURL() ?? "") === "remote") return;
        void openServerList({ open: connection.id });
      },
    })),
    ...servers.addresses.map((address): MenuItemConstructorOptions => ({
      label: addressLabel(address.url),
      type: "radio",
      checked: active.kind === "address" && active.url === address.url,
      click: () => {
        void openServer({ kind: "address", url: address.url })
          .catch((error: unknown) => void openServerList({ error: failureCode(error) }));
      },
    })),
    { type: "separator" },
    servers.runLocalServer
      ? { label: "Join a Server…", click: () => void joinServer() }
      : { label: "Add Server…", click: () => void openServerList({ add: true }) },
    { label: "Manage Servers…", click: () => void openServerList() },
  ];
};

const popupServerMenu = async (anchor?: unknown): Promise<void> => {
  await refreshLinkConnections();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const rect = anchor as Partial<DesktopServerAnchor> | null | undefined;
  const placed = rect && [rect.x, rect.y, rect.height].every(Number.isFinite)
    ? { x: Math.round(rect.x!), y: Math.round(rect.y! + rect.height!) }
    : {};
  Menu.buildFromTemplate(serverMenuItems()).popup({ window: mainWindow, ...placed });
};

const shutdownServer = async (): Promise<void> => {
  if (serverStopped) return;
  serverStopped = true;
  if (updateStartupTimer) clearTimeout(updateStartupTimer);
  updateStartupTimer = null;
  if (updateTimer) clearInterval(updateTimer);
  updateTimer = null;
  if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
  saveBoundsTimer = null;
  saveWindowState();
  if (keepAwakeBlockerId !== null && powerSaveBlocker.isStarted(keepAwakeBlockerId)) {
    powerSaveBlocker.stop(keepAwakeBlockerId);
  }
  keepAwakeBlockerId = null;
  // Closed before the app quits: an installer replaces this binary next.
  await linkClient?.close().catch((error: unknown) => log("Link client shutdown failed", error));
  linkClient = null;
  await serversWrite;
  await zoneSnapshotsWrite;
  await serverLifecycle?.shutdown().catch((error) => log("Server shutdown failed", error));
  serverLifecycle = null;
  log("Polyth server stopped");
};

const quitApp = (): void => {
  quitting = true;
  app.quit();
};

function rebuildTrayMenu(): void {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: mainWindow?.isVisible() ? "Focus Polyth" : "Show Polyth", click: showWindow },
    { label: "Hide", enabled: mainWindow?.isVisible() ?? false, click: () => { mainWindow?.hide(); broadcastWindowState(); } },
    { type: "separator" },
    { label: "Servers", visible: !workstation, submenu: serverMenuItems() },
    { type: "separator" },
    { label: "Open data folder", visible: servers.runLocalServer, click: () => void shell.openPath(dataDir).then((error) => { if (error) log(`Could not open data folder: ${error}`); }) },
    { label: "Install command-line tool…", visible: app.isPackaged, click: () => void installCommandLineTool() },
    { label: "Close to tray", type: "checkbox", checked: settings.closeToTray, click: ({ checked }) => void persistSettings({ closeToTray: checked }) },
    { label: "Launch at login", type: "checkbox", visible: app.isPackaged && ["darwin", "linux", "win32"].includes(process.platform), checked: settings.launchAtLogin, click: ({ checked }) => void persistSettings({ launchAtLogin: checked }) },
    { label: settings.keepAwakeMode === "working" ? "Keep awake while agents work" : "Keep awake while running", type: "checkbox", checked: settings.keepAwake, click: ({ checked }) => void persistSettings({ keepAwake: checked }) },
    { type: "separator" },
    { label: "Update automatically", type: "checkbox", checked: settings.automaticUpdates, click: ({ checked }) => void persistSettings({ automaticUpdates: checked }) },
    {
      label: "Update channel",
      visible: pinnedUpdates === null,
      submenu: (["stable", "nightly"] as const).map((channel): MenuItemConstructorOptions => ({
        label: channel === "stable" ? "Stable" : "Nightly",
        type: "radio",
        checked: settings.updateChannel === channel,
        click: () => void persistSettings({ updateChannel: channel }),
      })),
    },
    {
      label: updateState.phase === "downloading"
        ? "Show update download…"
        : updateState.phase === "downloaded" ? "Restart to update"
          : updateState.phase === "installing" ? "Installing update…" : "Check for updates",
      enabled: updateState.phase !== "checking" && updateState.phase !== "installing",
      click: () => {
        if (updateState.phase === "downloaded") void installUpdate();
        else if (updateState.phase === "downloading") void showUpdateProgress();
        else void checkForUpdates();
      },
    },
    { type: "separator" },
    { label: "Quit Polyth", accelerator: "CommandOrControl+Q", click: quitApp },
  ]));
}

const createTray = (): void => {
  const size = trayIconSize(process.platform);
  const icon = nativeImage.createFromPath(appIconPath()).resize({ width: size, height: size, quality: "best" });
  tray = new Tray(icon);
  tray.setToolTip("Polyth");
  tray.on("click", () => {
    if (mainWindow?.isVisible()) { mainWindow.hide(); broadcastWindowState(); }
    else showWindow();
  });
  tray.on("double-click", showWindow);
  rebuildTrayMenu();
  log("System tray created with context menu");
};

/** Write a user-owned `polyth` launcher that runs the bundled CLI with this
 *  app's own binary (no separate Node.js needed). */
const installCommandLineTool = async (): Promise<void> => {
  const plan = cliLauncherPlan({
    platform: process.platform,
    executable: process.execPath,
    ...(process.env.APPIMAGE ? { appImage: process.env.APPIMAGE } : {}),
    cliScript: packagedResource(join("cli", "polyth.cjs")),
    home: app.getPath("home"),
    ...(process.env.LOCALAPPDATA ? { localAppData: process.env.LOCALAPPDATA } : {}),
  });
  try {
    await installCliLauncher(plan);
    log(`Installed the polyth command-line tool at ${plan.path}`);
    await dialog.showMessageBox({
      type: "info",
      message: "The polyth command is installed",
      detail: `${plan.path}\n\n${plan.pathHint}\n\nTry: polyth status`,
    });
  } catch (error) {
    log("Command-line tool install failed", error);
    await dialog.showMessageBox({ type: "error", message: "Could not install the polyth command", detail: (error as Error).message });
  }
};

/** `polyth open` relaunches the app with `--polyth-open=/p/…/s/…`; the single
 *  instance receives it here and navigates its own window. */
const openFromSecondInstance = (argv: readonly string[]): void => {
  showWindow();
  const path = openPathFromArgv(argv);
  // The local CLI names a chat on this computer's server, wherever the window is.
  if (!path || !baseUrl || !mainWindow || mainWindow.isDestroyed()) return;
  void mainWindow.loadURL(`${baseUrl}${path}`).catch((error) => log("Could not open the requested path", error));
};

/** Shortcuts shown in the native menu are owned by the renderer keymap
 *  (`@polyth/hotkeys`); they are displayed but not registered, so the web
 *  handler — which honours user remapping — stays the single owner. */
const rendererShortcut = (accelerator: string): Pick<MenuItemConstructorOptions, "accelerator" | "registerAccelerator"> => ({
  accelerator,
  registerAccelerator: false,
});

const installApplicationMenu = (): void => {
  const mac = process.platform === "darwin";
  const settingsItem: MenuItemConstructorOptions = {
    label: mac ? "Settings…" : "Settings",
    ...rendererShortcut("CommandOrControl+,"),
    click: () => sendCommand("open-settings"),
  };
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{
      label: "Polyth",
      submenu: [
        { role: "about" as const },
        { label: "Check for Updates…", click: () => void checkForUpdates() },
        { type: "separator" as const },
        settingsItem,
        { type: "separator" as const },
        { role: "services" as const },
        { type: "separator" as const },
        { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const },
        { type: "separator" as const }, { role: "quit" as const },
      ],
    }] : []),
    { label: "File", submenu: [
      { label: "New Chat", ...rendererShortcut("CommandOrControl+N"), click: () => sendCommand("new-session") },
      { label: "Search Chats…", ...rendererShortcut("CommandOrControl+Shift+O"), click: () => sendCommand("search-sessions") },
      { label: "Command Palette…", ...rendererShortcut("CommandOrControl+K"), click: () => sendCommand("command-palette") },
      { type: "separator" },
      { label: "Show Polyth", accelerator: "CommandOrControl+Shift+P", click: showWindow },
      {
        label: servers.runLocalServer ? "Join a Server…" : "Switch Server…",
        visible: !workstation,
        click: () => void (servers.runLocalServer ? joinServer() : popupServerMenu()),
      },
      { label: "Open Data Folder", click: () => void shell.openPath(dataDir) },
      { label: "Install Command-Line Tool…", enabled: app.isPackaged, click: () => void installCommandLineTool() },
      ...(mac ? [] : [{ type: "separator" as const }, settingsItem]),
      { type: "separator" }, mac ? { role: "close" as const } : { role: "quit" as const },
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [
      { role: "reload" }, ...(isE2e || !app.isPackaged ? [{ role: "toggleDevTools" as const }] : []),
      { type: "separator" }, { role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" },
      // Ctrl+= and the numeric keypad's +/-/0 on Windows and Linux.
      ...extraZoomShortcuts(process.platform),
      { type: "separator" }, { role: "togglefullscreen" },
    ] },
    { role: "windowMenu" },
    // The feedback sheet belongs to the page, which owns ⌘⇧B / Ctrl+Shift+B
    // through its remappable keymap (`reportBug`).
    ...(reportOrigin ? [{ role: "help" as const, submenu: [
      { label: "Send Feedback…", ...rendererShortcut("CommandOrControl+Shift+B"), click: () => sendCommand("report-bug") },
    ] }] : []),
  ]));
};

/** Electron renders no context menu of its own. Pages that draw a custom
 *  menu call preventDefault(), which suppresses this event; everywhere else
 *  text fields, selections, links, pictures, and spelling get the native menu. */
interface ContextMenuTarget {
  /** The page the menu is for: the window's own, or a browser page it shows. */
  contents: WebContents;
  /** Where that page sits in the window (its params are page coordinates). */
  origin: { x: number; y: number };
  /** A browser page: offer Back, Forward and Reload as a browser does. */
  page: boolean;
}

const showContextMenu = (window: BrowserWindow, params: ContextMenuParams, target?: ContextMenuTarget): void => {
  const items: MenuItemConstructorOptions[] = [];
  const { editFlags } = params;
  const contents = target?.contents ?? window.webContents;
  if (params.isEditable && params.misspelledWord) {
    const suggestions = params.dictionarySuggestions.slice(0, 5);
    for (const suggestion of suggestions) {
      items.push({ label: suggestion, click: () => contents.replaceMisspelling(suggestion) });
    }
    if (suggestions.length === 0) items.push({ label: "No spelling suggestions", enabled: false });
    items.push({
      label: "Add to Dictionary",
      click: () => contents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
    });
    items.push({ type: "separator" });
  }
  if (params.linkURL && safeExternalUrl(params.linkURL)) {
    items.push(
      { label: "Open Link in Browser", click: () => void shell.openExternal(params.linkURL) },
      { label: "Copy Link Address", click: () => clipboard.writeText(params.linkURL) },
      { type: "separator" },
    );
  }
  const picture = imageMenuItems(params, contents);
  if (picture.length > 0) items.push(...picture, { type: "separator" });
  if (params.isEditable) {
    items.push(
      { role: "undo", enabled: editFlags.canUndo },
      { role: "redo", enabled: editFlags.canRedo },
      { type: "separator" },
      { role: "cut", enabled: editFlags.canCut },
      { role: "copy", enabled: editFlags.canCopy },
      { role: "paste", enabled: editFlags.canPaste },
      { role: "pasteAndMatchStyle", enabled: editFlags.canPaste, visible: process.platform === "darwin" },
      { type: "separator" },
      { role: "selectAll", enabled: editFlags.canSelectAll },
    );
  } else if (params.selectionText.trim()) {
    items.push({ role: "copy", enabled: editFlags.canCopy });
  }
  if (target?.page && !params.isEditable) {
    const history = contents.navigationHistory;
    if (items.length > 0) items.push({ type: "separator" });
    items.push(
      { label: "Back", enabled: history.canGoBack(), click: () => history.goBack() },
      { label: "Forward", enabled: history.canGoForward(), click: () => history.goForward() },
      { label: "Reload", click: () => contents.reload() },
    );
  }
  while (items.at(-1)?.type === "separator") items.pop();
  if (items.length === 0) return;
  const origin = target?.origin ?? { x: 0, y: 0 };
  Menu.buildFromTemplate(items).popup({ window, x: origin.x + params.x, y: origin.y + params.y });
};

const safeExternalUrl = (raw: string): boolean => {
  // A phone number and nothing else: it opens the system's dialler, which asks before it calls.
  if (/^tel:/i.test(raw)) return /^tel:\+?\d{2,15}$/i.test(raw);
  try { return ["https:", "http:", "mailto:"].includes(new URL(raw).protocol); }
  catch { return false; }
};

/** Where a new window opens: the server the person was last on. */
const firstWindowUrl = (): string => {
  const plan = startupPlan(servers);
  if (plan.open === "local" && baseUrl) return baseUrl;
  const active = servers.active;
  if (plan.open === "address" && active.kind === "address") {
    remoteOrigins.set(active.url, active);
    return active.url;
  }
  return hubUrl(plan.connect ? { open: plan.connect } : {});
};

// A chat or a workspace window in a window of its own (apps/web
// secondWindow.ts). It is the web client in the main window's chrome (hidden
// title bar, caption controls in the page header) with its own small bridge:
// the caption controls of that window and nothing else
// (secondWindowPreload.ts); every other desktop channel answers only the main
// window. The same session and cookies, the same navigation rule. One window
// per chat and one pane window; asking again brings it forward. The map
// (`secondWindows`) is declared with the window state helpers above.
const isSecondWindowContents = (contents: WebContents): boolean => {
  for (const window of secondWindows.values()) {
    if (!window.isDestroyed() && window.webContents === contents) return true;
  }
  return false;
};
const openSecondWindow = (parent: BrowserWindow, request: SecondWindowRequest): void => {
  const existing = secondWindows.get(request.key);
  if (existing && !existing.isDestroyed()) {
    if (existing.webContents.getURL() !== request.url) void existing.loadURL(request.url).catch(() => {});
    existing.show();
    existing.focus();
    return;
  }
  const bounds = parent.getBounds();
  const child = new BrowserWindow({
    width: 1200,
    height: 860,
    ...visibleSecondWindowPosition(bounds),
    minWidth: 480,
    minHeight: 360,
    // The main window's chrome (windowChrome.ts): no system title bar; the
    // page's header carries the caption controls, through a bridge that
    // reaches only this window's own controls (secondWindowPreload.ts).
    ...desktopChromeOptions(process.platform, nativeTheme.shouldUseDarkColors, process.getSystemVersion()),
    roundedCorners: true,
    show: false,
    title: "Polyth",
    icon: appIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(import.meta.dirname, "second-window-preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: !startupLowResourceMode,
      backgroundThrottling: true,
    },
  });
  child.webContents.setUserAgent(parent.webContents.getUserAgent());
  if (process.platform !== "darwin") child.setMenuBarVisibility(false);
  child.webContents.on("context-menu", (_event, params) => showContextMenu(child, params));
  child.webContents.setWindowOpenHandler(({ url }) => {
    const next = secondWindowRequest(child.webContents.getURL(), url);
    if (next) openSecondWindow(child, next);
    else if (safeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  child.webContents.on("will-navigate", (event, url) => {
    if (navigationAllowed(child.webContents.getURL(), url, windowOrigins())) return;
    event.preventDefault();
    if (safeExternalUrl(url)) void shell.openExternal(url);
  });
  child.once("ready-to-show", () => child.show());
  const sendState = () => sendSecondWindowState(child);
  for (const event of ["maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "blur"] as const) child.on(event as "maximize", sendState);
  child.on("focus", () => { sendState(); void refreshSystemControls(); });
  child.on("closed", () => { if (secondWindows.get(request.key) === child) secondWindows.delete(request.key); });
  secondWindows.set(request.key, child);
  void child.loadURL(request.url).catch((error: unknown) => log(`Could not open a second window: ${String(error)}`));
};

/** Just below and beside the window it came from, on that window's screen. */
const visibleSecondWindowPosition = (from: { x: number; y: number; width: number; height: number }): { x: number; y: number } => {
  const area = screen.getDisplayMatching(from).workArea;
  const x = Math.min(from.x + 48, area.x + Math.max(0, area.width - 1200));
  const y = Math.min(from.y + 48, area.y + Math.max(0, area.height - 860));
  return { x: Math.max(area.x, x), y: Math.max(area.y, y) };
};

const createWindow = async (startUrl = firstWindowUrl()): Promise<void> => {
  const saved = readSavedWindowState();
  const bounds = visibleBounds(saved.bounds);
  const chrome = desktopChromeOptions(process.platform, nativeTheme.shouldUseDarkColors, process.getSystemVersion());
  const window = new BrowserWindow({
    width: bounds?.width ?? (startupLowResourceMode ? 1100 : 1360),
    height: bounds?.height ?? (startupLowResourceMode ? 720 : 860),
    ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
    minWidth: 760,
    minHeight: 520,
    // Platform chrome lives in windowChrome.ts: native traffic lights on
    // macOS, the native caption overlay (Snap Layouts) on Windows, and a
    // transparent frameless sheet with renderer controls on Linux.
    ...chrome,
    roundedCorners: true,
    show: false,
    title: "Polyth",
    icon: appIconPath(),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: !startupLowResourceMode,
      backgroundThrottling: true,
    },
  });
  // The account's device list is built from the sign-in request's user agent,
  // and an Electron window otherwise reports a plain Chrome UA: our own app
  // would sign in as "Chrome on macOS", exactly like a browser tab.
  window.webContents.setUserAgent(desktopUserAgent(window.webContents.getUserAgent(), {
    version: app.getVersion(),
    workstation,
  }));
  mainWindow = window;
  void refreshSystemControls();
  pendingMaximize = saved.maximized === true;
  // The application menu still owns accelerators, but a frameless or
  // hidden-title-bar window must never grow an in-window menu bar.
  if (process.platform !== "darwin") window.setMenuBarVisibility(false);
  window.webContents.on("context-menu", (_event, params) => showContextMenu(window, params));
  // With the stall log above this tells a frozen server from a frozen page.
  window.on("unresponsive", () => log("Window page stopped responding"));
  window.on("responsive", () => log("Window page is responding again"));
  window.webContents.setWindowOpenHandler(({ url }) => {
    const second = secondWindowRequest(window.webContents.getURL(), url);
    if (second) openSecondWindow(window, second);
    else if (safeExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (navigationAllowed(window.webContents.getURL(), url, windowOrigins())) return;
    event.preventDefault();
    if (safeExternalUrl(url)) void shell.openExternal(url);
  });
  // A new page in the window knows nothing of the browser pages the old one
  // placed: they wait parked until it places them again.
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) nativeWebViews?.parkFrom(window);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    nativeWebViews?.parkFrom(window);
    log(`Renderer stopped: ${details.reason} (${details.exitCode})`);
    resetAgentActivity();
  });
  window.webContents.on("did-navigate", (_event, url) => {
    resetAgentActivity();
    noteWindowServer(url);
  });
  // A server that stopped answering must not leave an error page with no way back.
  window.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || surfaceOf(url) !== "remote") return;
    if (surfaceOf(window.webContents.getURL()) === "hub") return;
    log(`Could not open a server page: ${description} (${code})`);
    void openServerList({ error: "server-unreachable" });
  });
  // Which Polyth this window is on, where the system shows window names.
  window.on("page-title-updated", (event, title) => {
    if (surfaceOf(window.webContents.getURL()) !== "remote") return;
    event.preventDefault();
    window.setTitle(`${title} — ${activeServerInfo().label}`);
  });
  window.on("resize", scheduleWindowStateSave);
  window.on("move", scheduleWindowStateSave);
  window.on("maximize", () => { broadcastWindowState(); scheduleWindowStateSave(); });
  window.on("unmaximize", () => { broadcastWindowState(); scheduleWindowStateSave(); });
  window.on("enter-full-screen", broadcastWindowState);
  window.on("leave-full-screen", broadcastWindowState);
  window.on("show", () => { broadcastWindowState(); rebuildTrayMenu(); });
  window.on("hide", () => { broadcastWindowState(); rebuildTrayMenu(); });
  window.on("focus", () => { broadcastWindowState(); nudgeActiveLink(); void refreshSystemControls(); });
  window.on("blur", broadcastWindowState);
  window.on("close", (event) => {
    if (!quitting && settings.closeToTray) { event.preventDefault(); window.hide(); broadcastWindowState(); log("Window hidden to tray"); }
  });
  window.on("close", () => nativeWebViews?.parkFrom(window));
  window.on("closed", () => { if (mainWindow === window) mainWindow = null; rebuildTrayMenu(); });
  window.once("ready-to-show", () => {
    if (!settings.startMinimized && !backgroundStart) revealWindow(window);
    else log(backgroundStart ? "Started in background from login item" : "Started hidden in system tray");
    log("Desktop renderer ready");
  });
  const maxRendererNavigationAttempts = 8;
  for (let attempt = 1; ; attempt += 1) {
    try { await window.loadURL(startUrl); break; }
    catch (error) {
      // A page that replaced itself while loading (the Link bootstrap does) is fine.
      if ((error as { code?: unknown } | null)?.code === "ERR_ABORTED") break;
      // Only this computer's server is worth waiting for: it is starting. A
      // server elsewhere is answered by the list, which says what went wrong.
      if (surfaceOf(startUrl) !== "local") {
        log("Could not open the server", error);
        if (surfaceOf(startUrl) === "remote") await window.loadURL(hubUrl({ error: "server-unreachable" })).catch(() => undefined);
        break;
      }
      if (attempt >= maxRendererNavigationAttempts || window.isDestroyed()) throw error;
      log(`Renderer navigation attempt ${attempt} failed; retrying`, error);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, Math.min(1_000, attempt * 500)));
    }
  }
};

const senderSurface = (event: IpcMainInvokeEvent) => surfaceOf(event.senderFrame?.url ?? "");

/** What may ask depends on what the window shows, read from the sender's own frame. */
const ensureTrustedSender = (event: IpcMainInvokeEvent, channel: string): void => {
  if (!mainWindow || event.sender !== mainWindow.webContents) throw new Error("Untrusted desktop IPC sender");
  if (!channelAllowed(senderSurface(event), channel)) throw new Error("Untrusted desktop IPC sender");
};

const trustedHandle = <Args extends unknown[], Result>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>): void => {
  ipcMain.handle(channel, (event, ...args: Args) => { ensureTrustedSender(event, channel); return handler(event, ...args); });
};

const isUpdateWindowPage = (url: string): boolean => {
  try {
    const expected = resolve(import.meta.dirname, "update-window.html");
    const actual = resolve(fileURLToPath(url));
    return process.platform === "win32" ? actual.toLowerCase() === expected.toLowerCase() : actual === expected;
  } catch {
    return false;
  }
};

/** Channels of the small update window accept only that window's own page. */
const updateWindowHandle = <Args extends unknown[], Result>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: Args) => Result | Promise<Result>): void => {
  ipcMain.handle(channel, (event, ...args: Args) => {
    if (!updateWindow || event.sender !== updateWindow.webContents || !isUpdateWindowPage(event.senderFrame?.url ?? "")) {
      throw new Error("Untrusted update window IPC sender");
    }
    return handler(event, ...args);
  });
};

/**
 * The window's owner session comes only from this in-process channel; the main
 * process puts it straight into this window's cookie jar, so the page never
 * sees the token and another browser or app on this machine stays at the
 * sign-in screen. While the owner has no password that is the one way in.
 * Once they have one, a loopback-only server still opens the window as its
 * owner (whoever is signed in to this computer already holds Polyth's files),
 * unless the window holds a live session already, such as another account
 * someone signed in to here. Elevated steps keep asking for the password.
 */
let ownerCookieName: string | null = null;
const windowSessionCookie = async (lifecycle: NonNullable<typeof serverLifecycle>): Promise<{ name: string; value: string | null } | null> => {
  const name = "localSessionCookieName" in lifecycle ? lifecycle.localSessionCookieName : undefined;
  if (typeof name !== "string" || !baseUrl) return null;
  const [cookie] = await session.defaultSession.cookies.get({ url: baseUrl, name });
  return { name, value: cookie?.value ?? null };
};
const ensureDesktopOwnerSession = async (): Promise<boolean> => {
  const lifecycle = serverLifecycle;
  const issue = lifecycle && "issueDesktopOwnerSession" in lifecycle ? lifecycle.issueDesktopOwnerSession : undefined;
  if (!lifecycle || typeof issue !== "function" || !baseUrl) return false;
  const present = await windowSessionCookie(lifecycle);
  const owner = issue.call(lifecycle, present?.value ?? null);
  if (owner === "kept") return true;
  if (!owner) return false;
  // No expiry: a memory-only cookie. Every launch opens a new session, so the
  // token never needs to rest in the profile's cookie database.
  await session.defaultSession.cookies.set({
    url: baseUrl,
    name: owner.cookieName,
    value: owner.token,
    path: "/",
    httpOnly: true,
    secure: false,
    sameSite: "strict",
  });
  ownerCookieName = owner.cookieName;
  log("Opened the owner session for this window");
  return true;
};

/** The person at this computer, now: Touch ID where the Mac has it, otherwise
 *  a native confirmation, which no page can answer for them. */
const confirmPersonAtComputer = async (): Promise<boolean> => {
  if (process.platform === "darwin" && systemPreferences.canPromptTouchID()) {
    try {
      await systemPreferences.promptTouchID("reset the Polyth owner password");
      return true;
    } catch {
      return false;
    }
  }
  const options = {
    type: "warning" as const,
    buttons: ["Reset Password", "Cancel"],
    defaultId: 1,
    cancelId: 1,
    message: "Reset the Polyth owner password?",
    detail: "Polyth on this computer opens as its owner again. Every other sign-in ends, and other browsers and devices need the new password.",
  };
  const { response } = await (mainWindow && !mainWindow.isDestroyed()
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options));
  return response === 0;
};

/** A forgotten owner password, reset at the computer that runs Polyth. The
 *  new password crosses only this IPC and the in-process call, never a log. */
const resetDesktopOwnerPassword = async (_event: IpcMainInvokeEvent, password: unknown): Promise<DesktopOwnerPasswordResetResult> => {
  if (typeof password !== "string" || !password || password.length > 1024) return { ok: false, error: "invalid-input" };
  const lifecycle = serverLifecycle;
  const reset = lifecycle && "resetDesktopOwnerPassword" in lifecycle ? lifecycle.resetDesktopOwnerPassword : undefined;
  if (!lifecycle || typeof reset !== "function") return { ok: false, error: "unavailable" };
  const present = await windowSessionCookie(lifecycle);
  if (!present?.value) return { ok: false, error: "forbidden" };
  if (!(await confirmPersonAtComputer())) return { ok: false, error: "cancelled" };
  let login: string;
  try {
    ({ login } = await reset.call(lifecycle, present.value, password));
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "invalid-input") return { ok: false, error: "invalid-input" };
    if (code === "forbidden" || code === "invalid-transition" || code === "unauthorized" || code === "invalid-credentials") return { ok: false, error: "forbidden" };
    log("Owner password reset on this computer failed", code ?? "error");
    return { ok: false, error: "unavailable" };
  }
  log("Owner password was reset on this computer");
  // Every session ended with the change, this window's too: open it again.
  await ensureDesktopOwnerSession().catch((error: unknown) => log("Could not reopen the owner session", error));
  return { ok: true, login };
};

/** Protecting the account (choosing the owner's first password) needs this
 *  window's own session confirmed right now, by the main process: a copied
 *  cookie can never do it from elsewhere. */
const confirmDesktopOwnerSession = async (): Promise<boolean> => {
  const lifecycle = serverLifecycle;
  const confirm = lifecycle && "confirmLocalOwnerSession" in lifecycle ? lifecycle.confirmLocalOwnerSession : undefined;
  if (typeof confirm !== "function" || !baseUrl || !ownerCookieName) return false;
  const [cookie] = await session.defaultSession.cookies.get({ url: baseUrl, name: ownerCookieName });
  return cookie ? confirm.call(lifecycle, cookie.value) : false;
};

const completeLocalSetup = async (): Promise<DesktopLocalSetupResult> => {
  const lifecycle = serverLifecycle;
  const complete = lifecycle && "completeLocalSetup" in lifecycle ? lifecycle.completeLocalSetup : undefined;
  if (typeof complete !== "function") return { ok: false, error: "unavailable" };
  const name = await osDisplayName();
  try {
    try {
      complete.call(lifecycle, { name });
    } catch (error) {
      // A name the account rules refuse never blocks the first run; it can
      // be renamed in Settings.
      if ((error as { code?: unknown } | null)?.code !== "invalid-input") throw error;
      complete.call(lifecycle, { name: "Owner" });
    }
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    log("First run without a password failed", error);
    return { ok: false, error: code === "setup-completed" || code === "recovery-required" ? code : "unavailable" };
  }
  desktopSetupClaims.reset();
  log("First run finished for an owner without a password");
  return { ok: true };
};

const requireDesktopSetupLifecycle = () => {
  const lifecycle = serverLifecycle;
  const issueSetupClaim = lifecycle && "issueSetupClaim" in lifecycle ? lifecycle.issueSetupClaim : undefined;
  if (typeof issueSetupClaim !== "function") {
    throw Object.assign(new Error("Desktop setup is not active"), { code: "setup-not-active" });
  }
  return { issueSetupClaim: () => issueSetupClaim.call(lifecycle) };
};

const writePendingUpdate = (version: string): void => {
  if (!updatePendingPath) return;
  try {
    mkdirSync(dirname(updatePendingPath), { recursive: true });
    writeFileSync(updatePendingPath, `${JSON.stringify({ version, from: app.getVersion() })}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    log("Could not record the pending update", error);
  }
};

/**
 * Restart and install. The small window says what is happening while Polyth
 * closes; the installer then runs silently (NSIS `/S`, no wizard windows) and
 * starts Polyth again, whose next start reports the outcome (`reportPendingUpdate`).
 */
const installUpdate = async (): Promise<void> => {
  if (updateState.phase !== "downloaded") return;
  const updater = autoUpdater;
  if (!updater) throw new Error("Updater is not configured");
  const version = updateState.version;
  setUpdateState({ phase: "installing", message: `Installing Polyth ${version ?? "update"}…`, ...(version ? { version } : {}) });
  let progressShown = false;
  try {
    await showUpdateWindow();
    progressShown = updateWindowOpen();
  } catch (error) {
    log("Could not open the update window", error);
  }
  // Keep the main window (and its installing notice) if the progress window
  // could not be created; otherwise the handover would hide the only sign
  // that work is still in progress.
  if (progressShown && mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  if (version) writePendingUpdate(version);
  quitting = true;
  await shutdownServer();
  updater.quitAndInstall(true, true);
};

/** First start after an install this app handed over: say how it went. */
const reportPendingUpdate = (): void => {
  if (!updatePendingPath || !existsSync(updatePendingPath)) return;
  let raw = "";
  try {
    raw = readFileSync(updatePendingPath, "utf8");
    rmSync(updatePendingPath, { force: true });
  } catch (error) {
    log("Could not read the pending update", error);
    return;
  }
  const outcome = pendingUpdateOutcome(parsePendingUpdate(raw), app.getVersion());
  if (!outcome) return;
  setUpdateState(outcome);
  void showUpdateWindow();
  if (outcome.phase === "installed") closeUpdateWindowLater(8_000);
};

/** Desktop settings a bug report carries: choices and window facts only,
 *  never a path, a server address or a name. */
const bugReportDesktopSettings = (): Record<string, string | number | boolean> => {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const server = servers.active.kind;
  return {
    "desktop.closeToTray": settings.closeToTray,
    "desktop.startMinimized": settings.startMinimized,
    "desktop.launchAtLogin": settings.launchAtLogin,
    "desktop.keepAwake": settings.keepAwake,
    "desktop.keepAwakeMode": settings.keepAwakeMode ?? "always",
    "desktop.automaticUpdates": settings.automaticUpdates,
    "desktop.updateChannel": settings.updateChannel,
    "desktop.lowResourceMode": settings.lowResourceMode,
    "desktop.softwareRendering": settings.softwareRendering,
    "desktop.reduceAnimations": settings.reduceAnimations,
    "desktop.controlsPosition": settings.controlsPosition,
    "desktop.controlsFollowSystem": settings.controlsFollowSystem ?? false,
    "desktop.controlsTheme": settings.controlsTheme,
    "desktop.surface": window ? surfaceOf(window.webContents.getURL()) ?? "none" : "none",
    "desktop.server": server,
    "desktop.maximized": window?.isMaximized() ?? false,
    "desktop.fullscreen": window?.isFullScreen() ?? false,
    "desktop.zoom": window ? Math.round(window.webContents.getZoomFactor() * 100) / 100 : 1,
    "desktop.tray": tray !== null,
  };
};

const createDesktopBugReports = (desktopDir: string): BugReportClient => createBugReportClient({
  dir: desktopDir,
  origin: reportOrigin,
  app: {
    version: app.getVersion(),
    edition,
    platform: process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux",
    arch: process.arch,
    osVersion: process.getSystemVersion().slice(0, 64),
    electron: process.versions.electron ?? "0",
    chromium: process.versions.chrome ?? "0",
    packaged: app.isPackaged,
  },
  locale: () => app.getLocale(),
  desktopSettings: bugReportDesktopSettings,
  fetch: (input, init) => net.fetch(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url, init),
  log,
});

/** This window only, captured before the report sheet covers it. */
const captureForBugReport = async () => {
  const window = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!window) return null;
  try {
    return encodeScreenshot(await window.webContents.capturePage());
  } catch (error) {
    log("Could not capture the window for a bug report", error);
    return null;
  }
};

const installIpc = (): void => {
  // Sent while a page loads, before it has a surface to reason about.
  ipcMain.on("desktop:surface", (event) => {
    const url = event.senderFrame?.url ?? "";
    const surface = mainWindow && event.sender === mainWindow.webContents ? surfaceOf(url) : null;
    let linkProxy = false;
    if (surface === "remote") {
      try { linkProxy = remoteOrigins.get(new URL(url).origin)?.kind === "link"; } catch { /* no origin, no proxy */ }
    }
    event.returnValue = { surface, linkProxy, joinsServers: !workstation && servers.runLocalServer } satisfies DesktopWindowPlacement;
  });
  trustedHandle("desktop:info", (event): DesktopInfo => {
    // A profile path names the person; another server has no use for it.
    const remote = senderSurface(event) === "remote";
    return {
      appVersion: app.getVersion(), opencodeVersion: __POLYTH_OPENCODE_VERSION__, platform: process.platform, arch: process.arch,
      dataDir: remote ? "" : dataDir, logPath: remote ? "" : logPath, packaged: app.isPackaged, trayAvailable: tray !== null,
      canLaunchAtLogin: !remote && app.isPackaged && ["darwin", "linux", "win32"].includes(process.platform),
      keepAwakeActive: keepAwakeActive(), lowResourceMode: startupLowResourceMode,
      softwareRendering: startupSoftwareRendering, macLegacyUpdates,
      stableOnlyUpdates: pinnedUpdates !== null, edition,
      server: activeServerInfo(),
    };
  });
  trustedHandle("desktop:servers:menu", (_event, anchor: unknown) => popupServerMenu(anchor));
  trustedHandle("desktop:servers:list", (_event, options: unknown) => {
    const add = (options as { add?: unknown } | null)?.add === true;
    // With a server of its own, adding one means joining it as a Space.
    return add && servers.runLocalServer && !workstation ? joinServer() : openServerList({ add });
  });
  // Another server's page (foreign code) may ask to go back and join, but
  // never chooses what to join: an address it supplied would be prefilled in
  // this computer's own dialog.
  trustedHandle("desktop:servers:join", (event, input: unknown) => joinServer(senderSurface(event) === "remote" ? undefined : input));
  trustedHandle("desktop:servers:join:take", (): DesktopJoinRequest | null => {
    const request = pendingJoin;
    pendingJoin = null;
    return request;
  });
  trustedHandle("desktop:servers:migration", async (): Promise<DesktopServerMigrationEntry[]> => {
    await refreshLinkConnections();
    return migrationEntries();
  });
  trustedHandle("desktop:servers:migration:resolve", async (_event, request: unknown): Promise<DesktopServerMigrationEntry[]> => {
    const wanted = request as { key?: unknown; action?: unknown } | null;
    const entry = migrationEntries().find((item) => item.key === wanted?.key);
    const action = MIGRATION_ACTIONS.find((item) => item === wanted?.action);
    if (!entry || !action) return migrationEntries();
    await resolveMigration(entry, action);
    return migrationEntries();
  });
  trustedHandle("desktop:servers:resume", async (_event, path: unknown) => {
    if (servers.active.kind !== "link") return;
    const next = safeNextPath(path);
    await openServerList({ open: servers.active.id, resume: true, ...(next ? { next } : {}) });
  });
  trustedHandle("desktop:servers:state", serversView);
  trustedHandle("desktop:webviews:place", (event, id: unknown, rect: unknown): void => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || !nativeWebViews) throw new Error("no browser pages here");
    nativeWebViews.place(window, id, rect);
  });
  trustedHandle("desktop:report:state", () => bugReports?.state() ?? { available: false, queued: 0 });
  trustedHandle("desktop:report:capture", async () => {
    if (!bugReports?.state().available) throw new Error("Feedback is off on this build");
    return bugReports.capture(await captureForBugReport());
  });
  // The sheet's marked-up screenshot: decoded here and re-encoded to the
  // wire's limits, so the renderer cannot put anything but a sized JPEG in a report.
  trustedHandle("desktop:report:annotate", (_event, captureId: unknown, jpeg: unknown) => {
    if (!bugReports || typeof captureId !== "string" || !(jpeg instanceof Uint8Array)) return null;
    if (jpeg.byteLength === 0 || jpeg.byteLength > MARKED_SCREENSHOT_MAX_BYTES) return null;
    try {
      const image = nativeImage.createFromBuffer(Buffer.from(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength));
      return image.isEmpty() ? null : bugReports.annotate(captureId, encodeScreenshot(image));
    } catch (error) {
      log("Could not read the marked-up bug report screenshot", error);
      return null;
    }
  });
  trustedHandle("desktop:report:send", async (_event, draft: unknown) =>
    bugReports ? bugReports.send(draft) : { result: "unavailable" as const });
  trustedHandle("desktop:report:forget", async () =>
    bugReports ? bugReports.forget() : { result: "unavailable" as const });
  trustedHandle("desktop:servers:open", async (_event, target: unknown): Promise<DesktopServersResult<void>> => {
    const wanted = target as { kind?: unknown; url?: unknown; path?: unknown } | null;
    try {
      if (wanted?.kind === "local") await openServer({ kind: "local", ...(typeof wanted.path === "string" ? { path: wanted.path } : {}) });
      else if (wanted?.kind === "address" && typeof wanted.url === "string") await openServer({ kind: "address", url: wanted.url });
      else return { ok: false, code: "invalid-request" };
      return { ok: true, result: undefined };
    } catch (error) {
      log("Could not open the server", error);
      return { ok: false, code: failureCode(error) };
    }
  });
  trustedHandle("desktop:link", (_event, method: unknown, params: unknown) => linkCall(method, params));
  trustedHandle("desktop:servers:forget-address", (_event, url: unknown): DesktopServersView => {
    if (typeof url !== "string") return serversView();
    const active = servers.active.kind === "address" && servers.active.url === url ? { kind: "local" as const } : servers.active;
    persistServers(forgetServerKey({
      ...servers,
      active,
      addresses: servers.addresses.filter((address) => address.url !== url),
    }, `address:${url}`));
    const { [`address:${url}`]: _zone, ...zones } = zoneSnapshots;
    persistZoneSnapshots(zones);
    rebuildTrayMenu();
    return serversView();
  });
  trustedHandle("desktop:servers:zones", zonesFor);
  trustedHandle("desktop:servers:zones:report", (event, projects: unknown): void => {
    const sender = senderServer(event);
    if (workstation || !sender) return;
    persistZoneSnapshots(recordZoneReport(zoneSnapshots, serverKey(sender), projects, Date.now()));
  });
  trustedHandle("desktop:servers:zones:allow", async (event): Promise<DesktopServerZonesView> => {
    const url = event.senderFrame?.url ?? "";
    // Only the top page asks, as with the clipboard: never a frame inside it.
    if (!workstation && event.senderFrame === event.sender.mainFrame && senderServer(event)?.kind !== "local") {
      try { await allowRemote(new URL(url).origin, "zones"); } catch { /* no origin, no question */ }
    }
    return zonesFor(event);
  });
  trustedHandle("desktop:servers:zones:open", openZone);
  trustedHandle("desktop:servers:zones:fold", async (event, request: unknown): Promise<DesktopServerZonesView> => {
    const sender = senderServer(event);
    if (!workstation && sender) {
      const next = foldZone(sender, zoneSources(), request as { key?: unknown; folded?: unknown } | null);
      if (next !== servers) persistServers(next);
    }
    return zonesFor(event);
  });
  trustedHandle("desktop:servers:run-local", async (_event, run: unknown): Promise<DesktopServersView> => {
    persistServers({ ...servers, runLocalServer: run === true });
    // Turning it off never stops work in progress: it only stays off from the next launch.
    if (run === true && !serverLifecycle) await startServer().catch((error: unknown) => log("Could not start this computer's server", error));
    rebuildTrayMenu();
    return serversView();
  });
  trustedHandle("desktop:setup:claim", (_event, request: unknown) => desktopSetupClaims.request(request));
  trustedHandle("desktop:setup:restart", async () => { await restartDesktopSetupServer(); });
  trustedHandle("desktop:setup:local", completeLocalSetup);
  trustedHandle("desktop:session:renew", ensureDesktopOwnerSession);
  trustedHandle("desktop:owner:reset-password", resetDesktopOwnerPassword);
  trustedHandle("desktop:session:confirm", confirmDesktopOwnerSession);
  trustedHandle("desktop:settings:get", () => settings);
  trustedHandle("desktop:settings:set", (event, patch: unknown) => persistSettings(settingsPatchFor(senderSurface(event), patch)));
  trustedHandle("desktop:window:get", async () => {
    // The first paint waits briefly for the system layout so the buttons do
    // not land on one side and jump; a slow reader arrives as a state event.
    await Promise.race([refreshSystemControls(), new Promise((resolve) => setTimeout(resolve, 400).unref?.())]);
    return windowState();
  });
  trustedHandle("desktop:window:caption", (_event, band: unknown) => {
    if (process.platform !== "darwin" || !mainWindow || mainWindow.isDestroyed()) return null;
    const zoom = mainWindow.webContents.getZoomFactor();
    // The size this macOS draws its lights at: it moves both the centre line
    // and the width the header keeps clear.
    const group = macTrafficLightGroup(process.getSystemVersion());
    mainWindow.setWindowButtonPosition(macTrafficLightPosition(band, zoom, group));
    // Report what the window applied, not what was asked for.
    return macCaptionGeometry(mainWindow.getWindowButtonPosition(), zoom, group);
  });
  trustedHandle("desktop:window:titlebar", (_event, appearance: unknown) => {
    if (process.platform !== "win32" || !mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setTitleBarOverlay(normalizeTitleBarAppearance(appearance, mainWindow.webContents.getZoomFactor()));
  });
  trustedHandle("desktop:window", (_event, action: DesktopWindowAction) => {
    if (!mainWindow) return windowState();
    if (action === "minimize") mainWindow.minimize();
    else if (action === "toggle-maximize") { if (mainWindow.isMaximized()) mainWindow.unmaximize(); else mainWindow.maximize(); }
    else if (action === "close") mainWindow.close();
    else throw new Error("Unknown window action");
    return windowState();
  });
  // A second window's own caption controls (secondWindowChrome.ts): asked by
  // that window's top frame, acting on that window and never another one.
  const secondWindowHandle = <Args extends unknown[], Result>(channel: string, handler: (window: BrowserWindow, ...args: Args) => Result | Promise<Result>): void => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      const window = BrowserWindow.fromWebContents(event.sender);
      if (!window || window === mainWindow || !isSecondWindowContents(event.sender) || event.senderFrame !== event.sender.mainFrame) {
        throw new Error("Untrusted second window IPC sender");
      }
      return handler(window, ...args);
    });
  };
  secondWindowHandle(SECOND_WINDOW_CHANNELS.get, async (window) => {
    await Promise.race([refreshSystemControls(), new Promise((resolve) => setTimeout(resolve, 400).unref?.())]);
    return { platform: process.platform, settings: secondWindowSettings(settings), state: windowStateOf(window) };
  });
  secondWindowHandle(SECOND_WINDOW_CHANNELS.action, (window, action: unknown) => {
    if (action === "minimize") window.minimize();
    else if (action === "toggle-maximize") { if (window.isMaximized()) window.unmaximize(); else window.maximize(); }
    else if (action === "close") window.close();
    else throw new Error("Unknown window action");
    return windowStateOf(window);
  });
  secondWindowHandle(SECOND_WINDOW_CHANNELS.caption, (window, band: unknown) => {
    if (process.platform !== "darwin") return null;
    const zoom = window.webContents.getZoomFactor();
    const group = macTrafficLightGroup(process.getSystemVersion());
    window.setWindowButtonPosition(macTrafficLightPosition(band, zoom, group));
    return macCaptionGeometry(window.getWindowButtonPosition(), zoom, group);
  });
  secondWindowHandle(SECOND_WINDOW_CHANNELS.titlebar, (window, appearance: unknown) => {
    if (process.platform !== "win32") return;
    window.setTitleBarOverlay(normalizeTitleBarAppearance(appearance, window.webContents.getZoomFactor()));
  });
  trustedHandle("desktop:path:reveal", async (_event, path: unknown) => {
    const target = await validateAbsoluteLocalPath(path);
    if (target.directory) { const error = await shell.openPath(target.path); if (error) throw new Error(error); }
    else shell.showItemInFolder(target.path);
    log(`Revealed path in native file manager: ${target.path}`);
  });
  trustedHandle("desktop:path:open", async (_event, path: unknown) => {
    const target = await validateAbsoluteLocalPath(path);
    const error = await shell.openPath(target.path);
    if (error) throw new Error(error);
  });
  trustedHandle("desktop:data:open", async () => { const error = await shell.openPath(dataDir); if (error) throw new Error(error); });
  trustedHandle("desktop:quit", () => { setImmediate(quitApp); });
  trustedHandle("desktop:update:get", () => publishedUpdateState());
  trustedHandle("desktop:update:check", checkForUpdates);
  trustedHandle("desktop:update:download", () => downloadUpdate({ showProgress: true }));
  trustedHandle("desktop:update:install", installUpdate);
  trustedHandle("desktop:update:show", showUpdateProgress);
  updateWindowHandle("desktop:update-window:get", () => publishedUpdateState());
  updateWindowHandle("desktop:update-window:act", (_event, action: unknown) => {
    if (!UPDATE_WINDOW_ACTIONS.includes(action as UpdateWindowAction)) throw new Error("Unknown update window action");
    return runUpdateWindowAction(action as UpdateWindowAction);
  });
  trustedHandle("desktop:keep-awake:get", keepAwakeState);
  trustedHandle("desktop:keep-awake:activity", (event, working: unknown) => {
    // Agents on another computer do not need this one awake.
    const next = working === true && senderSurface(event) !== "remote";
    if (next !== agentsWorking) {
      agentsWorking = next;
      applyKeepAwakeSetting();
    }
    return keepAwakeState();
  });
};

/**
 * Points the updater at the chosen release channel. Switching to a channel
 * whose newest build is older never downgrades: the update arrives with that
 * channel's next release.
 */
function applyUpdateChannel(): void {
  const updater = autoUpdater;
  if (!updater) return;
  const config = resolveUpdaterConfig(settings.updateChannel, process.platform, process.arch, pinnedUpdates);
  updater.allowPrerelease = config.allowPrerelease;
  updater.channel = config.channel;
  // Setting a channel turns downgrades on; a database never migrates backwards.
  updater.allowDowngrade = false;
  log(pinnedUpdates
    ? `Updater follows the ${workstation ? "workstation" : "macOS 12"} feed (${config.channel}, stable releases only)`
    : `Updater follows the ${settings.updateChannel} channel (${config.channel}, prereleases ${config.allowPrerelease ? "on" : "off"})`);
  if (updateState.phase === "available" || updateState.phase === "up-to-date" || updateState.phase === "error") {
    setUpdateState({ phase: "idle", message: `Following the ${settings.updateChannel} channel. Check for updates to look for its newest build.` });
  }
}

/** An ad-hoc signed macOS build cannot install in place; send the user to the release. */
const openUpdateReleasePage = async (): Promise<DesktopUpdateState> => {
  const version = updateState.version ?? "";
  let url: string | null = null;
  try { url = releasePageUrl(readFileSync(join(process.resourcesPath, "app-update.yml"), "utf8"), version); } catch {}
  if (!url) return setUpdateState({ phase: "error", message: "The update download page is unknown for this build." });
  await shell.openExternal(url);
  return setUpdateState({ ...updateState, message: `Opened the Polyth ${version} download page. Install it over this copy.` });
};

const readCodesignDetails = (): Promise<string | null> => new Promise((resolveDetails) => {
  if (process.platform !== "darwin" || !app.isPackaged) { resolveDetails(null); return; }
  execFile("codesign", ["-dv", app.getPath("exe")], { timeout: 10_000 }, (error, _stdout, stderr) =>
    resolveDetails(error ? null : String(stderr)));
});

const configureUpdater = async (): Promise<void> => {
  const updaterModule = await import("electron-updater") as typeof import("electron-updater") & {
    default?: { autoUpdater?: DesktopAutoUpdater } | DesktopAutoUpdater;
  };
  const defaultExport = updaterModule.default;
  const updater = updaterModule.autoUpdater
    ?? (defaultExport && typeof defaultExport === "object" && "autoUpdater" in defaultExport
      ? defaultExport.autoUpdater
      : defaultExport);
  if (!updater) throw new Error("electron-updater did not expose autoUpdater");
  autoUpdater = updater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = true;
  updateInstallMode = resolveUpdateInstallMode(process.platform, await readCodesignDetails());
  if (updateInstallMode === "manual") updater.autoInstallOnAppQuit = false;
  applyUpdateChannel();
  updater.logger = {
    info: (message?: unknown) => log(`updater ${String(message ?? "")}`),
    warn: (message?: unknown) => log(`updater warning ${String(message ?? "")}`),
    error: (message?: unknown) => log(`updater error ${String(message ?? "")}`),
    debug: (message?: unknown) => log(`updater debug ${String(message ?? "")}`),
  };
  log(`Updater configured (${updateInstallMode} install)`);
  updater.on("checking-for-update", () => setUpdateState({ phase: "checking", message: "Checking GitHub Releases…" }));
  updater.on("update-available", (info) => {
    if (updateInstallMode === "manual") {
      setUpdateState({
        phase: "available", version: info.version,
        message: `Polyth ${info.version} is available. This build installs updates by hand: download it from the release page.`,
      });
      return;
    }
    setUpdateState({ phase: "available", message: `Polyth ${info.version} is available.`, version: info.version });
    const retried = downloadWhenFound;
    downloadWhenFound = false;
    if (retried || settings.automaticUpdates) void downloadUpdate({ showProgress: retried });
  });
  updater.on("update-not-available", (info) => {
    downloadWhenFound = false;
    setUpdateState({ phase: "up-to-date", message: `Polyth ${info.version} is current.`, version: info.version });
  });
  updater.on("download-progress", (progress) => setUpdateState({
    phase: "downloading", message: `Downloading Polyth ${updateState.version ?? "update"}…`,
    ...(updateState.version ? { version: updateState.version } : {}),
    percent: progress.percent, transferred: progress.transferred, total: progress.total, bytesPerSecond: progress.bytesPerSecond,
  }));
  updater.on("update-downloaded", (info) => {
    setUpdateState({ phase: "downloaded", message: "Update ready. Restart Polyth to install it.", version: info.version });
    // The restart prompt comes back even if the progress was hidden.
    if (downloadWatched) void showUpdateWindow();
    downloadWatched = false;
  });
  updater.on("error", (error) => {
    downloadWhenFound = false;
    const handingOver = updateState.phase === "installing";
    setUpdateState({ phase: "error", message: error.message });
    // The installer never started and the server is already down: start this
    // copy again, whose next start reports that the update did not install.
    if (handingOver && !quitStarted) {
      app.relaunch();
      app.exit(0);
      return;
    }
    if (downloadWatched) void showUpdateWindow();
    downloadWatched = false;
  });
  refreshAutomaticUpdateSchedule();
};

const nativeWebViewHost = (): DesktopNativeWebViews => {
  nativeWebViews ??= createDesktopNativeWebViews({
    dataDir,
    log,
    onContextMenu: (window, contents, params, bounds) => {
      if (!mainWindow || window !== mainWindow) return;
      showContextMenu(window, params, { contents, origin: bounds, page: true });
    },
  });
  return nativeWebViews;
};

const startServer = async (preferredPort?: number): Promise<void> => {
  serverStopped = false;
  const binary = opencodePath();
  const webDist = webDistPath();
  const bundledOpenCode = existsSync(binary);
  if (app.isPackaged && !bundledOpenCode) {
    throw new Error(`Packaged OpenCode ${__POLYTH_OPENCODE_VERSION__} is missing at ${binary}`);
  }
  if (!bundledOpenCode) log(`Bundled OpenCode ${__POLYTH_OPENCODE_VERSION__} is missing at ${binary}; looking for an installed OpenCode instead`);
  // The availability probe resolves OpenCode without boot options; publish the
  // bundle so a machine with no OpenCode installed still reports it runnable
  // (backend-opencode POLYTH_OPENCODE_BUNDLED_BIN_ENV).
  if (bundledOpenCode) process.env.POLYTH_OPENCODE_BUNDLED_BIN = binary;
  else delete process.env.POLYTH_OPENCODE_BUNDLED_BIN;
  if (!existsSync(join(webDist, "index.html"))) throw new Error(`Polyth web bundle is missing at ${webDist}`);
  // The port is part of the window's origin: keeping it keeps the shell's
  // origin storage from one launch to the next (serverPort.ts).
  const savedPort = readSavedServerPort(serverPortPath);
  const port = preferredPort ?? await reserveServerPort(savedPort);
  baseUrl = `http://127.0.0.1:${port}`;
  process.env.POLYTH_DESKTOP = "1";
  // Read by the server and its packages (@polyth/contracts/edition). Always
  // written, so an inherited value cannot turn a standard build into a
  // workstation one or the other way round.
  process.env.POLYTH_EDITION = edition;
  // The workstation edition has no phone pairing, so nothing may reach the
  // push relay either (packages/server/src/nativePush.ts).
  if (workstation) process.env.POLYTH_NATIVE_PUSH_RELAY_ORIGIN = "off";
  const linkHost = linkHostPath();
  if (linkHost && existsSync(linkHost)) process.env.POLYTH_LINK_HOST = linkHost;
  else delete process.env.POLYTH_LINK_HOST;
  if (app.isPackaged) process.env.POLYTH_RESOURCES_DIR ??= process.resourcesPath;
  const bundledChromium = stagedChromiumExecutable(process.resourcesPath, process.platform, process.arch);
  if (app.isPackaged) {
    if (!bundledChromium) {
      throw new Error(`Packaged Chromium is missing for ${process.platform}-${process.arch}`);
    }
    process.env.POLYTH_REQUIRE_BUNDLED_CHROMIUM = "1";
    process.env.POLYTH_CHROMIUM_PATH = bundledChromium;
  }
  desktopSetupClaims.reset();
  serverLifecycle = await boot({
    port, hostname: "127.0.0.1", dataDir, webDist, webPackagesDir: webPackagesPath(), serverPackages: desktopServerPackages,
    version: app.getVersion(),
    desktopOwnerChannel: true,
    nativeWebViews: nativeWebViewHost(),
    onEventLoopStall: (stall) => {
      log(`Event loop blocked for ${(stall.blockedMs / 1000).toFixed(1)}s (rss ${Math.round(process.memoryUsage().rss / 1_048_576)} MB)`);
    },
    ...(bundledOpenCode ? { opencode: { bin: binary, binarySource: "bundled" as const } } : {}),
  });
  log(`Polyth server started at ${baseUrl}`);
  await ensureDesktopOwnerSession().catch((error: unknown) => log("Could not open the owner session", error));
  if (savedPort !== null && port !== savedPort) log(`Port ${savedPort} was taken; the window opens on a new origin`);
  if (port !== savedPort) {
    await saveServerPort(serverPortPath, port).catch((error: unknown) => log("Could not save the server port", error));
  }
  if (bundledOpenCode) log(`Bundled OpenCode ${__POLYTH_OPENCODE_VERSION__}: ${binary}`);
};

async function restartDesktopSetupServer(): Promise<void> {
  const lifecycle = serverLifecycle;
  if (!lifecycle || !("setup" in lifecycle) || lifecycle.setup !== true) return;
  const port = Number(new URL(baseUrl).port);
  await lifecycle.shutdown();
  if (serverLifecycle === lifecycle) serverLifecycle = null;
  desktopSetupClaims.reset();
  await startServer(port);
  if (serverLifecycle && "setup" in serverLifecycle && serverLifecycle.setup === true) {
    throw new Error("Polyth setup did not reach the ready state");
  }
  log("Polyth server restarted automatically after desktop setup");
}

const showFatalStartupError = (error: unknown): void => {
  log("Desktop startup failed", error);
  dialog.showErrorBox("Polyth could not start", `${error instanceof Error ? error.message : String(error)}\n\nSee ${logPath}`);
};

async function start(): Promise<void> {
  bootstrapTrace("start() entered");
  dataDir = resolve(process.env.POLYTH_DATA_DIR ?? join(app.getPath("userData"), "data"));
  const desktopDir = join(app.getPath("userData"), "desktop");
  logPath = join(desktopDir, "polyth-desktop.log");
  desktopLog = createDesktopLog({
    path: logPath,
    appendFile: (path, data) => appendFileSync(path, data, { encoding: "utf8", mode: 0o600 }),
    mkdir: (dir) => mkdirSync(dir, { recursive: true }),
    warn: (message, error) => console.error(`[desktop] ${message}`, error),
  });
  log("Desktop start begin");
  settingsPath = join(desktopDir, "settings.json");
  windowStatePath = join(desktopDir, "window-state.json");
  serverPortPath = join(desktopDir, "server-port.json");
  serversPath = join(desktopDir, "servers.json");
  linkClientDir = join(desktopDir, "link-client");
  servers = workstation ? workstationServersState(readServersStateSync(serversPath)) : readServersStateSync(serversPath);
  zoneSnapshotsPath = join(desktopDir, "server-zones.json");
  zoneSnapshots = workstation ? {} : readZoneSnapshotsSync(zoneSnapshotsPath);
  updatePendingPath = join(desktopDir, "update-pending.json");
  settings = await readDesktopSettings(settingsPath, desktopSettingsDefaults);
  bugReports = createDesktopBugReports(desktopDir);
  if (startupLowResourceMode) log("Low-resource mode active");
  if (startupSoftwareRendering) log("Software rendering active (GPU acceleration disabled)");
  await applyLoginSetting();
  applyKeepAwakeSetting();
  protocol.handle(HUB_SCHEME, (request) => hubResponse(webDistPath(), request));
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const url = webContents.getURL();
    const surface = surfaceOf(url);
    if (surface !== "local" && surface !== "remote") { callback(false); return; }
    const mediaTypes = "mediaTypes" in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    const microphone = permission === "media" && mediaTypes.length > 0 && mediaTypes.every((type) => type === "audio");
    if (surface === "remote" && microphone) {
      void allowRemote(new URL(url).origin, "microphone").then(callback, () => callback(false));
      return;
    }
    if (permission === "clipboard-read") {
      const access = clipboardReadAccess(url, details.requestingUrl, details.isMainFrame, windowOrigins());
      if (access === "ask") void allowRemote(new URL(url).origin, "clipboard").then(callback, () => callback(false));
      else callback(access === "allow");
      return;
    }
    if (permission === "clipboard-sanitized-write") {
      callback(clipboardWriteAllowed(url, details.requestingUrl, details.isMainFrame, windowOrigins()));
      return;
    }
    // The workstation edition ships no dictation or voice package: no microphone.
    callback(permission === "notifications" || (microphone && !workstation));
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    const url = webContents?.getURL() ?? "";
    const surface = webContents ? surfaceOf(url) : null;
    if (permission === "clipboard-read") {
      const access = clipboardReadAccess(url, details.requestingUrl, details.isMainFrame, windowOrigins());
      return access === "allow" || (access === "ask" && remoteConsented(new URL(url).origin, "clipboard"));
    }
    if (permission === "clipboard-sanitized-write") {
      return clipboardWriteAllowed(url, details.requestingUrl, details.isMainFrame, windowOrigins());
    }
    return (surface === "local" || surface === "remote")
      && (permission === "notifications" || (!workstation && permission === "media" && details.mediaType === "audio"));
  });
  if (workstation && process.platform !== "darwin") {
    // Chromium fetches Hunspell dictionaries from Google's CDN on Linux (and
    // on Windows when the OS checker is unavailable). Point it at a folder
    // inside the app: spelling uses what the OS provides, nothing downloads.
    session.defaultSession.setSpellCheckerDictionaryDownloadURL(pathToFileURL(join(process.resourcesPath, "dictionaries") + "/").href);
  }
  // Only this computer's own page may call this computer's server.
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    // A second window (a chat or pane window) is held to the main window's rule.
    const contents = details.webContents !== undefined && (details.webContents === mainWindow?.webContents || isSecondWindowContents(details.webContents))
      ? details.webContents
      : undefined;
    const fromWindow = contents !== undefined;
    callback({ cancel: fromWindow && (
      blockedFromLocalServer(details, details.frame?.url ?? contents.getURL(), windowOrigins())
      // The workstation window talks to this computer's server only: no
      // remote images, scripts or sockets, whatever a page or message holds.
      || (workstation && !workstationWindowRequestAllowed(details.url, baseUrl))
    ) });
  });
  // Cookies ignore ports: Polyth's session never leaves for another local port.
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    const name = Object.keys(headers).find((key) => key.toLowerCase() === "cookie");
    const lifecycle = serverLifecycle;
    const next = name
      ? withoutForeignSessionCookies(headers[name] ?? "", details.url, {
          local: baseUrl ? { url: baseUrl, cookieName: lifecycle && "localSessionCookieName" in lifecycle ? lifecycle.localSessionCookieName : null } : null,
          addresses: [...remoteOrigins].flatMap(([origin, target]) => target.kind === "address" ? [origin] : []),
        })
      : null;
    if (name && next !== null) {
      if (next) headers[name] = next;
      else delete headers[name];
    }
    callback({ requestHeaders: headers });
  });
  const plan = startupSmoke ? { bootLocal: true, open: "local" as const } : startupPlan(servers);
  if (plan.bootLocal) {
    log("Starting Polyth server");
    try {
      await startServer();
    } catch (error) {
      // The window was going to another server anyway: that one still works.
      if (plan.open === "local") throw error;
      log("Could not start this computer's server", error);
    }
  } else {
    log("This app only connects to other servers; no local server this launch");
  }
  if (startupSmoke) {
    log("Desktop startup smoke passed");
    quitting = true;
    await shutdownServer();
    app.exit(0);
    return;
  }
  installIpc();
  await configureUpdater();
  await refreshLinkConnections();
  createTray();
  // The Dock icon (macOS) is not set from a window, and a mono icon needs the
  // OS theme at the time the app started.
  if (settings.appIcon !== "original") applyAppIcon();
  // The mono icon follows the OS light/dark theme while Polyth runs.
  nativeTheme.on("updated", () => { if (settings.appIcon === "mono") applyAppIcon(); });
  installApplicationMenu();
  powerMonitor.on("resume", nudgeActiveLink);
  powerMonitor.on("unlock-screen", nudgeActiveLink);
  await createWindow();
  if (app.isPackaged) reportPendingUpdate();
  // Reports that could not go last time (no network, relay busy).
  void bugReports?.flushOutbox();
}

bootstrapTrace("before requestSingleInstanceLock");
const instanceLock = app.requestSingleInstanceLock();
bootstrapTrace(`after requestSingleInstanceLock: ${instanceLock}`);
if (!instanceLock) app.quit();
else {
  app.on("ready", () => {
    bootstrapTrace("ready event");
    void start().catch(async (error) => {
      showFatalStartupError(error);
      quitting = true;
      await shutdownServer();
      app.exit(1);
    });
  });
  app.on("second-instance", (_event, argv) => openFromSecondInstance(argv));
  app.on("activate", showWindow);
  app.on("before-quit", (event) => {
    quitting = true;
    quitStarted = true;
    bugReports?.dispose();
    if (serverStopped) return;
    event.preventDefault();
    void shutdownServer().finally(() => app.quit());
  });
  app.on("window-all-closed", () => { if (!settings?.closeToTray && process.platform !== "darwin") quitApp(); });
}
