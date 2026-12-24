import { useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { authBootstrapPhase, claimLinkSessionBounce, claimOwnerSessionRenewal } from "./authBootstrap.ts";
import { localDesktopBridge } from "./desktopBridge.ts";
import { fetchAuthStatus } from "./authClient.ts";
import { Button } from "./components/ui/index.ts";
import { POLYTH_MARK_SRC } from "./brandAsset.ts";
import { tr } from "./i18n/index.ts";
import { consumeAuthPrefetch } from "./authPrefetch.ts";
import { firstScreenRestored, init, navigateBackInApp, openNativeAppPath, readLaunchRecords, setSyncForeground } from "./init.ts";
import { flushClientPersistence } from "./clientPersistence.ts";
import { clientAccountPersistenceScope, initializeClientReliabilityContext } from "./reliabilityContext.ts";
import { hydrateNavigatorState } from "./navigatorState.ts";
import { exposeSlots } from "./slots.ts";
import { exposeSurfaces } from "./surfaces.ts";
import { exposeCapabilities } from "./capabilities.ts";
import { installShell } from "./shell.ts";
import { installCommandSlotBridge } from "./commandBridge.ts";
import { installNativeConnectionCommands, isLinkClientPage, returnToConnectionHub } from "./nativeConnections.ts";
import { applySettingsToDom } from "./settings.ts";
import { applyUiSettings } from "./uiPrefs.ts";
import { setNativeKeyboardInset, setNativeKeyboardMotion, setNativeKeyboardOverlay, setNativeWebViewGrowth, startMobileViewport } from "./mobileViewport.ts";
import { setNativeLowPowerMode } from "./lowPowerMode.ts";
import { applyDeviceTier } from "./deviceTier.ts";
import { applyLegacyEngine, offerEngineUpdate } from "./legacyEngine.ts";
import { startViewportProbe } from "./viewportProbe.ts";
import {
  closePackageWindow,
  closeWorkspacePane,
  getState,
  setOverlay,
  setRailPlugin,
  setSidebarOpen,
  subscribeStore,
} from "./store.ts";
import { installMobileServerZones } from "./serverZones.ts";
import { getShellMode } from "./responsiveShell.ts";
import {
  getMobileWorkspaceNavigationSnapshot,
  hideMobileWorkspaceHome,
  showMobileWorkspaceHome,
} from "./mobileWorkspaceNavigation.ts";
import { packageLayerPresented, phoneBackTarget } from "./mobileLayerStack.ts";
import { installBuiltinMiniWidgets } from "./widgets/builtinMiniWidgets.tsx";
import { installSystemWidgets } from "./widgets/systemWidgets.tsx";
import { installStatusbarWidgets } from "./widgets/statusbarWidgets.tsx";
import { exposeAreas } from "./widgets/areas.ts";
import { installBuiltinAreas } from "./widgets/builtinAreas.ts";
import { installCapabilityWidgets } from "./widgets/capabilityWidgets.tsx";
import { installNotificationCentre } from "./components/NotificationCentre.tsx";
import { installAccountRailWidget } from "./components/ShellDock.tsx";
import { installRuntimeEpochBanner } from "./components/RuntimeEpochBanner.tsx";
import { installDesktopIntegration, installDesktopWindowChrome } from "./desktop.tsx";
import { exposeWidgets } from "./widgets/catalog.ts";
import { bootPackages } from "./packages/registry.ts";
import { ensureLocale, getLocale, getLocaleSnapshot, subscribeLocale } from "./i18n/index.ts";
import App from "./App.tsx";
import LockScreen from "./components/LockScreen.tsx";
import PasswordChangeScreen from "./components/PasswordChangeScreen.tsx";
import InvitationScreen from "./components/InvitationScreen.tsx";
import { forgetInvitationCode, takeInvitationCode } from "./invitationLink.ts";
import { DesktopServerExit } from "./components/DesktopServerSwitcher.tsx";
import SetupScreen from "./components/SetupScreen.tsx";
import { dismissTopEscapeLayer } from "./useEscape.ts";
import { stepSettingsBack } from "./settingsPresentation.ts";
import { isWorkspaceSurface, listSurfaces } from "./surfaces.ts";
import { installNativeMobileIntegration } from "@polyth/mobile/native";
import { isNativeMobile, isPolythLinkLoopbackOrigin } from "@polyth/mobile/runtime";
import { markLaunch } from "./launchTimeline.ts";
import { handleNativeBack } from "./nativeMobile.ts";
import { applyBackgroundToDom } from "./backgrounds.ts";
import { restoreCustomWallpaper } from "./customWallpaperMemory.ts";
import {
  autoEnableNativePush,
  claimNativePushOpenAtBoot,
  nativePushOpenLanded,
  openPendingNativePushAfterHydration,
  headStartNativePushOpen,
  reconcileNativePushForeground,
  startNativePushOpen,
} from "./nativePush.ts";
import { startAppIcon } from "./appIcon.ts";
import { installLiveActivity } from "./nativeLiveActivity.ts";
import { isClientSettingsSettled, restoreRememberedLook, subscribeClientSettingsSettled } from "./settingsSync.ts";
import { launchVeil, reloadBehindVeil } from "./launchVeil.ts";
import { askForFirstScreenFonts } from "./launchFonts.ts";
import { installClientDiagnostics } from "./clientDiagnostics/sources.ts";
import {
  noteLaunchHydrated,
  noteLaunchLookRestored,
  noteLaunchPackagesSettled,
  noteLaunchPhase,
  noteLaunchSettingsSettled,
  startLaunchReveal,
} from "./launchReveal.ts";

// On phones and in the native app the launch veil stays up until
// the workspace below it has settled (launchReveal.ts), then lifts once.
startLaunchReveal({ veil: launchVeil, waitingStatus: () => tr("launch.openingWorkspace") });
if (isClientSettingsSettled()) noteLaunchSettingsSettled();
else {
  const stopSettledWatch = subscribeClientSettingsSettled(() => {
    stopSettledWatch();
    noteLaunchSettingsSettled();
  });
}

applySettingsToDom(getState().settings);
applyDeviceTier();
// An engine too old for the styles (legacyEngine.ts) is marked before the
// first paint and offered its update once the shell has settled.
if (applyLegacyEngine()) {
  window.setTimeout(() => {
    void ensureLocale(getLocale()).then(() => offerEngineUpdate());
  }, 4000);
}
applyUiSettings();
applyBackgroundToDom();
// The native app's WebView ends at the keyboard, so its frame can be the
// WebView's own dynamic viewport (docs/dev/mobile-viewport.md).
startMobileViewport({ nativeFrame: isNativeMobile() });
// Local, redacted diagnostics ring behind `host.diagnostics`; sends nothing.
installClientDiagnostics();
// TEMPORARY: three-finger tap shows the layer geometry (viewportProbe.ts).
if (isNativeMobile()) startViewportProbe();
exposeSlots();
exposeSurfaces();
exposeCapabilities();
exposeWidgets();
exposeAreas();
installBuiltinAreas();
installBuiltinMiniWidgets();
installStatusbarWidgets();
installSystemWidgets();
installCapabilityWidgets();
installNotificationCentre();
installAccountRailWidget();
installRuntimeEpochBanner();
installDesktopIntegration();
// A Desktop second window has only its own caption-control bridge.
installDesktopWindowChrome();
// The phone apps list the other paired servers in the navigator, as Polyth
// Desktop does; nothing installs anywhere else.
installMobileServerZones({ get: () => getState().projectRegistry, subscribe: subscribeStore });
installNativeMobileIntegration({
  handleBack: () => {
    const current = getState();
    const activeRail = current.railPlugin === null
      ? undefined
      : listSurfaces().find((surface) => surface.id === current.railPlugin);
    const workspacePaneOpen = activeRail !== undefined && isWorkspaceSurface(activeRail);
    const phoneLayer = phoneBackTarget({
      phone: getShellMode() === "phone",
      homeOpen: getMobileWorkspaceNavigationSnapshot().homeOpen,
      packagePresented: packageLayerPresented(current),
    });
    return handleNativeBack(
      {
        overlayOpen: current.overlay !== null,
        drawerOpen: current.sidebarOpen,
        workspacePaneOpen,
        railOpen: current.railPlugin !== null && !workspacePaneOpen,
        phoneLayer,
      },
      {
        dismissEscapeLayer: dismissTopEscapeLayer,
        // Settings steps a phone page back to its list first.
        closeOverlay: () => { if (!stepSettingsBack()) setOverlay(null); },
        closeDrawer: () => setSidebarOpen(false),
        closeWorkspacePane,
        closeRail: () => setRailPlugin(null),
        // The same pop the on-screen Back control performs: name the layer
        // that becomes the foreground first, then retire the one on top.
        popPhoneLayer: (layer) => {
          if (layer === "workspace") {
            hideMobileWorkspaceHome();
            return;
          }
          showMobileWorkspaceHome();
          closePackageWindow();
        },
        navigateBack: navigateBackInApp,
      },
    );
  },
  openDeepLink: openNativeAppPath,
  setForeground: (active) => {
    setSyncForeground(active);
    void reconcileNativePushForeground(active).catch(() => undefined);
  },
  setKeyboardInset: setNativeKeyboardInset,
  setKeyboardMotion: setNativeKeyboardMotion,
  setWebViewGrowth: setNativeWebViewGrowth,
  setKeyboardOverlay: setNativeKeyboardOverlay,
  setLowPowerMode: setNativeLowPowerMode,
});
installShell();
installNativeConnectionCommands();
installCommandSlotBridge();

// No package runs, no private answer is used and no WebSocket is adopted until
// the server proves both canonical identity and a fully started application
// runtime. What the launch asked for ahead of that (main.tsx `headStart`) waits
// unread until here.
let hydration: Promise<void> | null = null;
const startOnce = (): Promise<void> => {
  if (hydration) return hydration;
  startAppIcon();
  // A tapped notification's chat is looked up while the launch loads, so the
  // launch lands on it instead of the remembered one.
  startNativePushOpen();
  const hydrated = init();
  return hydration = hydrated;
};
/** The restored screen is a chat and nothing else, as on a phone. */
const chatFillsTheScreen = (): boolean => {
  const current = getState();
  return getShellMode() === "phone"
    && current.activeSessionId !== null
    && current.activePage === null
    && !getMobileWorkspaceNavigationSnapshot().homeOpen
    && !packageLayerPresented(current);
};
const noteRestored = (): void => noteLaunchHydrated({ chat: chatFillsTheScreen() });
let booted = false;
const bootOnce = (): void => {
  if (booted) return;
  booted = true;
  void bootPackages().catch((error: unknown) =>
    console.error("[polyth] web package boot failed", error)).finally(noteLaunchPackagesSettled);
  const hydrated = startOnce();
  // The veil lifts on the first restored screen, the remembered navigator's
  // included; what follows waits for the server's own answer.
  void firstScreenRestored().catch(() => undefined).finally(noteRestored);
  void hydrated.then(openPendingNativePushAfterHydration).catch(() => undefined).finally(() => {
    noteRestored();
    // After hydration, so the first Live Activity snapshot sees real
    // projections instead of ending one a previous process left for the same work.
    void installLiveActivity().catch(() => undefined);
    void autoEnableNativePush().catch(() => undefined);
  });
};

/** How long the first render behind the launch veil waits for the remembered
 *  chat. Its records are read and, on a link that is up, its answers are in, so
 *  it takes a few milliseconds; past this the chat follows on its own. */
const FIRST_SCREEN_WAIT_MS = 150;
/** The records are local. A store that hangs must not hold the launch. */
const LAUNCH_RECORDS_WAIT_MS = 1_500;
/** Waits for `work` to end, whichever way, at most `ms`. */
const atMost = (ms: number, work: Promise<unknown>): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.catch(() => undefined),
    new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
  ]).finally(() => clearTimeout(timer));
};

// Taken before anything renders, so the code leaves the address bar at once.
let invitationCode = takeInvitationCode();

type BootstrapPhase = "checking" | "setup" | "restart" | "locked" | "password-change" | "ready" | "unavailable";

function Root() {
  const [phase, setPhase] = useState<BootstrapPhase>("checking");
  const [localOwner, setLocalOwner] = useState<boolean | undefined>(undefined);
  const locale = useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);

  useEffect(() => {
    let cancelled = false;
    let invalidated = false;
    void (consumeAuthPrefetch() ?? fetchAuthStatus())
      .then(async (status) => {
        if (cancelled || invalidated) return;
        const nextPhase = authBootstrapPhase(status);
        if (nextPhase === "locked" && status.accessMode === "local") {
          // A password-less owner's Desktop window gets its session from the
          // main process, never from a sign-in form.
          const renew = localDesktopBridge()?.renewOwnerSession;
          if (renew && claimOwnerSessionRenewal(status, sessionStorage) && await renew().catch(() => false)) {
            if (!cancelled && !invalidated) location.reload();
            return;
          }
        }
        if (cancelled || invalidated) return;
        if (nextPhase === "locked") setLocalOwner(status.accessMode === "local");
        if (nextPhase === "ready") {
          // A tap the native app kept for this page is claimed ahead of the
          // foreground reconcile's round trips: unclaimed, it goes to the hub.
          const tapClaimed = claimNativePushOpenAtBoot().catch(() => undefined);
          // The reconcile runs beside the launch's first reads below. Awaited
          // after them, its round trips held every launch of the phone app.
          const pushReconciled = reconcileNativePushForeground(true).catch(() => undefined);
          await initializeClientReliabilityContext();
          markLaunch("client-context");
          if (cancelled || invalidated) return;
          // The mobile app's shell origin starts empty on every launch: put
          // back what the navigators had open before they first read it.
          // The same goes for the look: theme and wallpaper of the last launch,
          // so the first frame is not the default one (settingsSync.ts).
          const lookRestored = restoreCustomWallpaper().then(() => restoreRememberedLook()).catch(() => false);
          const recordsRead = atMost(LAUNCH_RECORDS_WAIT_MS, readLaunchRecords().then((shown) => {
            if (launchVeil.active) askForFirstScreenFonts(shown);
          }));
          await hydrateNavigatorState(clientAccountPersistenceScope());
          markLaunch("navigator-state");
          await recordsRead;
          if (await lookRestored) noteLaunchLookRestored();
          // The claim is a call into the native app; the reconcile is round
          // trips to the server. Only a launch that landed with a tap needs
          // them before its first screen (the tapped chat is looked up with a
          // confirmed registration, never without). Every other launch renders
          // now and lets the reconcile finish beside it: on a link that is
          // still coming back it held the whole first screen.
          await tapClaimed;
          if (nativePushOpenLanded()) await pushReconciled;
          markLaunch("push-ready");
          if (cancelled || invalidated) return;
          // A tapped chat's reads go out ahead of the launch's own.
          await headStartNativePushOpen().catch(() => undefined);
          if (cancelled || invalidated) return;
          // Behind the veil the first render can wait for what it will show:
          // the workspace used to render without its chat, and again with it.
          if (launchVeil.active) {
            startOnce();
            await atMost(FIRST_SCREEN_WAIT_MS, firstScreenRestored());
          }
        }
        if (!cancelled && !invalidated) setPhase(nextPhase);
      })
      .catch(async (error: unknown) => {
        if (cancelled || invalidated) return;
        if (isLinkClientPage() && isPolythLinkLoopbackOrigin(location.origin)
          && claimLinkSessionBounce(error, sessionStorage)) {
          await returnToConnectionHub(`${location.pathname}${location.search}${location.hash}`, "link-session");
          return;
        }
        setPhase("unavailable");
      });
    const onAuthRequired = () => { invalidated = true; setLocalOwner(undefined); setPhase("locked"); };
    window.addEventListener("polyth:auth-required", onAuthRequired);
    return () => {
      cancelled = true;
      window.removeEventListener("polyth:auth-required", onAuthRequired);
    };
  }, []);

  useEffect(() => {
    const flush = () => { void flushClientPersistence().catch((error) => {
      console.warn("[polyth] client recovery metadata was not fully persisted", error);
    }); };
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  useEffect(() => { if (phase === "ready") bootOnce(); }, [phase]);
  useEffect(() => { noteLaunchPhase(phase); }, [phase]);

  if (phase === "checking") return null;
  if (invitationCode && (phase === "locked" || phase === "password-change")) {
    return <InvitationScreen key={locale} code={invitationCode} onDone={() => { invitationCode = null; reloadBehindVeil(); }} />;
  }
  // Someone already signed in here has no use for the link.
  if (invitationCode && phase === "ready") { forgetInvitationCode(); invitationCode = null; }
  if (phase === "unavailable") return (
    <div className="lock-screen">
      <div className="lock-card">
        <img className="welcome-mark" src={POLYTH_MARK_SRC} alt="" aria-hidden="true" />
        <h1>{tr("lockscreen.polythIsLocked")}</h1>
        <p className="lock-hint ui-meta" role="status">{tr("lockscreen.couldnTReachTheServer")}</p>
        <Button onClick={reloadBehindVeil}>{tr("common.retry")}</Button>
        <DesktopServerExit />
      </div>
    </div>
  );
  // Setup follows a language switch itself, keeping what was typed.
  if (phase === "setup") return <SetupScreen />;
  if (phase === "restart") return <SetupScreen restartRequired />;
  if (phase === "locked") {
    return <LockScreen key={locale} localOwner={localOwner} onUnlocked={reloadBehindVeil} />;
  }
  if (phase === "password-change") return <PasswordChangeScreen key={locale} onChanged={reloadBehindVeil} />;
  return <App key={locale} />;
}

createRoot(document.getElementById("root") as HTMLElement).render(<Root />);
