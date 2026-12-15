import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  DesktopBugReportCapture,
  DesktopBugReportOutcome,
  DesktopBugReportState,
  DesktopCommand,
  DesktopInfo,
  DesktopServersResult,
  DesktopServersView,
  DesktopServerZonesView,
  DesktopWindowPlacement,
  DesktopJoinRequest,
  DesktopServerMigrationEntry,
  DesktopKeepAwakeState,
  DesktopLocalSetupResult,
  DesktopOwnerPasswordResetResult,
  DesktopSettings,
  DesktopSetupClaim,
  DesktopCaptionGeometry,
  DesktopTitleBarAppearance,
  DesktopUpdateState,
  DesktopWebViewRect,
  DesktopWindowAction,
  DesktopWindowState,
  PolythDesktopApi,
  PolythDesktopBugReportApi,
  PolythDesktopServersApi,
} from "./types.ts";

declare const __POLYTH_DESKTOP_FLAVOR__: string;

const subscribe = <T>(channel: string, listener: (value: T) => void): (() => void) => {
  const handler = (_event: Electron.IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
};

const placement = (): DesktopWindowPlacement => {
  try {
    return ipcRenderer.sendSync("desktop:surface") as DesktopWindowPlacement;
  } catch {
    return { surface: null, linkProxy: false, joinsServers: false };
  }
};

const servers: PolythDesktopServersApi = {
  menu: (anchor) => ipcRenderer.invoke("desktop:servers:menu", anchor) as Promise<void>,
  list: (options) => ipcRenderer.invoke("desktop:servers:list", { add: options?.add === true }) as Promise<void>,
  resume: (path) => ipcRenderer.invoke("desktop:servers:resume", path) as Promise<void>,
  state: () => ipcRenderer.invoke("desktop:servers:state") as Promise<DesktopServersView>,
  open: (target) => ipcRenderer.invoke("desktop:servers:open", target) as Promise<DesktopServersResult<void>>,
  link: (method, params) => ipcRenderer.invoke("desktop:link", method, params) as Promise<DesktopServersResult<unknown>>,
  forgetAddress: (url) => ipcRenderer.invoke("desktop:servers:forget-address", url) as Promise<DesktopServersView>,
  setRunLocalServer: (run) => ipcRenderer.invoke("desktop:servers:run-local", run === true) as Promise<DesktopServersView>,
  join: (input) => ipcRenderer.invoke("desktop:servers:join", typeof input === "string" ? input : undefined) as Promise<void>,
  takeJoinRequest: () => ipcRenderer.invoke("desktop:servers:join:take") as Promise<DesktopJoinRequest | null>,
  migration: () => ipcRenderer.invoke("desktop:servers:migration") as Promise<DesktopServerMigrationEntry[]>,
  resolveMigration: (key, action) =>
    ipcRenderer.invoke("desktop:servers:migration:resolve", { key, action }) as Promise<DesktopServerMigrationEntry[]>,
  zones: () => ipcRenderer.invoke("desktop:servers:zones") as Promise<DesktopServerZonesView>,
  reportZoneProjects: (projects) => ipcRenderer.invoke("desktop:servers:zones:report", projects) as Promise<void>,
  allowZones: () => ipcRenderer.invoke("desktop:servers:zones:allow") as Promise<DesktopServerZonesView>,
  openZone: (key, projectId) =>
    ipcRenderer.invoke("desktop:servers:zones:open", { key, ...(projectId ? { projectId } : {}) }) as Promise<DesktopServersResult<void>>,
  foldZone: (key, folded) =>
    ipcRenderer.invoke("desktop:servers:zones:fold", { key, folded: folded === true }) as Promise<DesktopServerZonesView>,
};

const bugReport: PolythDesktopBugReportApi = {
  state: () => ipcRenderer.invoke("desktop:report:state") as Promise<DesktopBugReportState>,
  capture: () => ipcRenderer.invoke("desktop:report:capture") as Promise<DesktopBugReportCapture>,
  send: (draft) => ipcRenderer.invoke("desktop:report:send", draft) as Promise<DesktopBugReportOutcome>,
  annotate: (captureId, jpeg) =>
    ipcRenderer.invoke("desktop:report:annotate", captureId, jpeg) as Promise<DesktopBugReportCapture["screenshot"]>,
  forget: () => ipcRenderer.invoke("desktop:report:forget") as ReturnType<PolythDesktopBugReportApi["forget"]>,
};

const place = placement();

const api: PolythDesktopApi = {
  surface: place.surface,
  linkProxy: place.linkProxy,
  joinsServers: place.joinsServers,
  // The workstation edition has no other servers (src/edition.ts): without the
  // API the page shows no server switcher, and main refuses the channels anyway.
  ...(__POLYTH_DESKTOP_FLAVOR__ === "workstation" ? {} : { servers: Object.freeze(servers) }),
  getInfo: () => ipcRenderer.invoke("desktop:info") as Promise<DesktopInfo>,
  requestSetupClaim: (request) =>
    ipcRenderer.invoke("desktop:setup:claim", { fresh: request?.fresh === true }) as Promise<DesktopSetupClaim>,
  restartAfterSetup: () => ipcRenderer.invoke("desktop:setup:restart") as Promise<void>,
  completeLocalSetup: () => ipcRenderer.invoke("desktop:setup:local") as Promise<DesktopLocalSetupResult>,
  renewOwnerSession: () => ipcRenderer.invoke("desktop:session:renew") as Promise<boolean>,
  resetOwnerPassword: (password: string) =>
    ipcRenderer.invoke("desktop:owner:reset-password", password) as Promise<DesktopOwnerPasswordResetResult>,
  confirmOwnerSession: () => ipcRenderer.invoke("desktop:session:confirm") as Promise<boolean>,
  getSettings: () => ipcRenderer.invoke("desktop:settings:get") as Promise<DesktopSettings>,
  setSettings: (patch) =>
    ipcRenderer.invoke("desktop:settings:set", patch) as Promise<DesktopSettings>,
  windowAction: (action: DesktopWindowAction) =>
    ipcRenderer.invoke("desktop:window", action) as Promise<DesktopWindowState>,
  getWindowState: () => ipcRenderer.invoke("desktop:window:get") as Promise<DesktopWindowState>,
  setTitleBarAppearance: (appearance: DesktopTitleBarAppearance) =>
    ipcRenderer.invoke("desktop:window:titlebar", appearance) as Promise<void>,
  syncCaptionControls: (band: number) =>
    ipcRenderer.invoke("desktop:window:caption", band) as Promise<DesktopCaptionGeometry | null>,
  revealPath: (path) => ipcRenderer.invoke("desktop:path:reveal", path) as Promise<void>,
  openPath: (path) => ipcRenderer.invoke("desktop:path:open", path) as Promise<void>,
  pathForFile: (file) => {
    if (place.surface !== "local") return "";
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  openDataFolder: () => ipcRenderer.invoke("desktop:data:open") as Promise<void>,
  quit: () => ipcRenderer.invoke("desktop:quit") as Promise<void>,
  getUpdateState: () =>
    ipcRenderer.invoke("desktop:update:get") as Promise<DesktopUpdateState>,
  checkForUpdates: () =>
    ipcRenderer.invoke("desktop:update:check") as Promise<DesktopUpdateState>,
  downloadUpdate: () =>
    ipcRenderer.invoke("desktop:update:download") as Promise<DesktopUpdateState>,
  installUpdate: () => ipcRenderer.invoke("desktop:update:install") as Promise<void>,
  showUpdateProgress: () => ipcRenderer.invoke("desktop:update:show") as Promise<void>,
  getKeepAwakeState: () =>
    ipcRenderer.invoke("desktop:keep-awake:get") as Promise<DesktopKeepAwakeState>,
  setAgentActivity: (working) =>
    ipcRenderer.invoke("desktop:keep-awake:activity", working === true) as Promise<DesktopKeepAwakeState>,
  onKeepAwakeState: (listener) => subscribe("desktop:keep-awake:state", listener),
  onSettingsChanged: (listener) => subscribe("desktop:settings:changed", listener),
  onWindowState: (listener) => subscribe("desktop:window:state", listener),
  onCommand: (listener) => subscribe<DesktopCommand>("desktop:command", listener),
  onUpdateState: (listener) => subscribe("desktop:update:state", listener),
  bugReport: Object.freeze(bugReport),
  webViews: Object.freeze({
    place: (id: string, rect: DesktopWebViewRect | null) =>
      ipcRenderer.invoke("desktop:webviews:place", id, rect) as Promise<void>,
  }),
};

contextBridge.exposeInMainWorld("polythDesktop", Object.freeze(api));
