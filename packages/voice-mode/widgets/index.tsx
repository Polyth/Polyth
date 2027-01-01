import "./styles.css";
import { defineWebPackage } from "@polyth/web-sdk";
import { MICROPHONE_CLAIM_EVENT, claimMicrophone, speechChoiceFor } from "@polyth/dictation";
import {
  SPEECH_CLAIM_EVENT,
  applyVoiceOffer,
  canConfigureVoice,
  createSpeechOutput,
  loadVoiceGuide,
  primeSpeechOutput,
  readDeviceFacts,
  startPcm16Capture,
  suggestedNeeds,
  type SpeechOutputSettings,
} from "@polyth/dictation/voice-runtime";
import { api } from "@polyth/session/web-api";
import { tapFeedback } from "../../../apps/web/src/haptics.ts";
import { resolveCommandPhrases } from "../src/commands.ts";
import { resolveApprovalPhrases } from "../src/approvals.ts";
import { narrationLocale, narrationPhrases } from "../src/narrationPhrases.ts";
import { parseLatencyList } from "../src/latency.ts";
import { PAUSE_MS, bargeInEnabled } from "../src/prefs.ts";
import { standbyAvailability, standbyPlace } from "../src/standby.ts";
import { voiceModeStrings } from "../src/strings.ts";
import { createVoiceModeController } from "./controller.ts";
import { VOICE_ENGINE_CHANGED_EVENT, type VoiceEngineSource } from "./engine.ts";
import { announceVoiceLive } from "./liveClient.ts";
import { requestCorrection } from "./correctionClient.ts";
import { requestBrief } from "./briefClient.ts";
import { loadNarrationStatus, requestNarration } from "./narrateClient.ts";
import { playEarcon } from "./earcons.ts";
import { startListener, type Listener } from "./listener.ts";
import { startMicMonitor } from "./micMonitor.ts";
import { getVoiceModePrefs, replaceVoiceModePrefs, setVoiceModePrefs, subscribeVoiceModePrefs } from "./prefsStore.ts";
import { readVoicePrefs, resolveRecognitionRoutes } from "./route.ts";
import { sendQueuedNow, stopTurn } from "./sessionActions.ts";
import { startSharedCapture } from "./sharedCapture.ts";
import { createTabClaim } from "./tabClaim.ts";
import VoiceModeSettings, { type StandbyCheck } from "./VoiceModeSettings.tsx";
import { CONVERSATION_SECTION_ID, renderConversationSection } from "./ConversationSection.tsx";
import { VoiceModeButton, VoiceModeHost } from "./VoiceModeLayer.tsx";

/** Read-aloud voice settings (Settings → Voice), read per spoken chunk so a
 *  change applies from the next sentence. */
const outputSettings = (text?: string): SpeechOutputSettings => {
  const prefs = readVoicePrefs();
  return {
    // A reply is read by the voice for the language it is written in.
    ...speechChoiceFor(prefs, text),
    rate: prefs.rate,
    pitch: prefs.pitch,
    volume: prefs.volume,
  };
};

type WakeLockNavigator = Navigator & {
  wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> };
};

const LATENCY_KEY = "polyth.voice-mode.latency";

/** The voice's language; "auto" is the browser's. */
const spokenLang = (): string => {
  const lang = readVoicePrefs().lang;
  return !lang || lang === "auto" ? (typeof navigator !== "undefined" ? navigator.language : "en") : lang;
};

/** Where standby could listen with the current engine, from the voice guide
 *  (the conversation checks its actual route again). Unreadable: never. */
async function standbyCheck(lang: string): Promise<StandbyCheck> {
  try {
    const [view, device] = await Promise.all([loadVoiceGuide(), readDeviceFacts(window, lang)]);
    const offer = view.catalog.offers.find((candidate) => candidate.id === view.selection.listen);
    const provider = offer && offer.apply.kind === "listen" ? (offer.apply as { provider?: string }).provider ?? null : null;
    const recognition = getVoiceModePrefs().recognition;
    const facts = {
      recognition,
      selected: offer ? { provider, placement: offer.placement, ready: view.selection.listenReady } : null,
      deviceRecognizerLocal: readVoicePrefs().onDeviceSpeech && device.deviceListening === "device",
    };
    const place = standbyAvailability(facts);
    if (place) return { place };
    // Name the engine that sends the audio, unless it is the browser's own.
    const named = offer && recognition !== "browser" && provider !== "web-speech" ? view.selection.listenLabel : "";
    return { place: null, reason: offer || recognition === "browser" ? "online" : "unknown", ...(named ? { engine: named } : {}) };
  } catch {
    return { place: null, reason: "unknown" };
  }
}

/** Hear one short utterance through the conversation's own recognizer, on a
 *  route that keeps the audio private (teaching the wake phrase). */
const TEACH_LISTEN_MS = 8_000;
async function hearPhrase(signal: AbortSignal): Promise<string> {
  const { routes } = await resolveRecognitionRoutes(getVoiceModePrefs().recognition, null);
  const route = routes.find((candidate) => standbyPlace(candidate) !== null);
  if (!route || signal.aborted) throw new Error("no private route");
  // A running conversation pauses while the phrase is taught.
  claimMicrophone("voice-mode.teach");
  return await new Promise<string>((resolve, reject) => {
    let listener: Listener | null = null;
    let done = false;
    const settle = (finish: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      finish();
    };
    const end = () => {
      const current = listener;
      listener = null;
      if (!current) {
        settle(() => reject(new Error("not heard")));
        return;
      }
      void current.stop().then((text) => settle(() => resolve(text.trim())), (error: unknown) => settle(() => reject(error)));
    };
    const aborted = () => {
      listener?.cancel();
      listener = null;
      settle(() => reject(new Error("aborted")));
    };
    const timer = setTimeout(end, TEACH_LISTEN_MS);
    signal.addEventListener("abort", aborted, { once: true });
    startListener(route, {
      onPartial: () => {},
      onLevel: () => {},
      onSpeechStart: () => {},
      onEndOfTurn: end,
      onError: (error) => settle(() => reject(error)),
    }, { pauseMs: PAUSE_MS.quick, autoEndpoint: true }).then((started) => {
      if (done) started.cancel();
      else listener = started;
    }, (error: unknown) => settle(() => reject(error)));
  });
}

export default defineWebPackage((host) => () => {
  const strings = () => voiceModeStrings(host.ui.locale.get());
  const bargeIn = () => bargeInEnabled(getVoiceModePrefs(), typeof navigator !== "undefined" ? navigator : undefined);
  // English plus the UI and recognition languages, unless the user set phrases.
  const commandPhrases = () => resolveCommandPhrases(getVoiceModePrefs().commandPhrases, [host.ui.locale.get(), readVoicePrefs().lang]);
  // Allow, deny and repeat, in the same languages as the commands.
  const approvalPhrases = () => resolveApprovalPhrases(getVoiceModePrefs().approvalPhrases, [host.ui.locale.get(), readVoicePrefs().lang]);
  const tabClaim = createTabClaim();
  const controller = createVoiceModeController({
    host,
    owner: "voice-mode",
    strings,
    prefs: getVoiceModePrefs,
    // Narration is said in the voice's language and shown in the UI's.
    spokenPhrases: () => narrationPhrases(narrationLocale(spokenLang(), host.ui.locale.get())),
    shownPhrases: () => narrationPhrases(host.ui.locale.get()),
    spokenLang,
    narrate: requestNarration,
    routeUtterance: requestCorrection,
    commandPhrases,
    approvalPhrases,
    // Voice answers only once or reject; "always" cannot be passed from here.
    replyPermission: (sessionId, requestId, reply) => api.replyPermission(sessionId, requestId, reply),
    requestBrief,
    outputSettings,
    resolveRoutes: resolveRecognitionRoutes,
    startListener,
    createOutput: createSpeechOutput,
    primeOutput: primeSpeechOutput,
    startMicMonitor,
    startSharedCapture: () => startSharedCapture({ start: startPcm16Capture }),
    bargeIn,
    earcon: (kind) => {
      if (getVoiceModePrefs().sounds) playEarcon(kind);
    },
    claimMicrophone,
    claimSpeaker: (owner) => window.dispatchEvent(new CustomEvent(SPEECH_CLAIM_EVENT, { detail: { owner } })),
    onMicrophoneClaimed: (listener) => {
      const claimed = (event: Event) => listener((event as CustomEvent<{ owner?: string }>).detail?.owner ?? "");
      window.addEventListener(MICROPHONE_CLAIM_EVENT, claimed);
      return () => window.removeEventListener(MICROPHONE_CLAIM_EVENT, claimed);
    },
    stopTurn: (sessionId) => stopTurn(api, sessionId),
    sendQueuedNow: (sessionId) => sendQueuedNow(api, sessionId),
    claimTab: () => tabClaim.claim(),
    onTabClaimed: (listener) => tabClaim.onClaimed(() => {
      if (controller.getSnapshot().phase !== "off") host.errors.show?.(strings().otherTab);
      listener();
    }),
    onVisibilityChange: (listener) => {
      if (typeof document === "undefined") return () => {};
      const changed = () => listener(document.visibilityState === "visible");
      document.addEventListener("visibilitychange", changed);
      window.addEventListener("pageshow", changed);
      return () => {
        document.removeEventListener("visibilitychange", changed);
        window.removeEventListener("pageshow", changed);
      };
    },
    // Keep a phone screen awake for a hands-free conversation.
    wakeLock: async () => {
      const lock = await (navigator as WakeLockNavigator).wakeLock?.request("screen");
      return lock ? () => { void lock.release().catch(() => {}); } : null;
    },
    haptic: tapFeedback,
    announceLive: announceVoiceLive,
    // Times only, kept on this device so Settings can show them later.
    latencyStore: {
      load: () => {
        try { return parseLatencyList(localStorage.getItem(LATENCY_KEY)); } catch { return []; }
      },
      save: (list) => {
        try { localStorage.setItem(LATENCY_KEY, JSON.stringify(list)); } catch { /* private mode */ }
      },
    },
    now: () => Date.now(),
  });
  const latency = { get: controller.getLatency, subscribe: controller.subscribeLatency };
  const activeSessionId = () => host.store.getSnapshot().activeSessionId;
  const sessionTitle = (sessionId: string | null) => {
    const id = sessionId ?? activeSessionId();
    return id ? host.sessions.get(id)?.title ?? "" : "";
  };
  const checkStandby = () => standbyCheck(spokenLang());
  const hintCommands = () => getVoiceModePrefs().commands ? commandPhrases() : null;
  const settingsPage = () => (
    <VoiceModeSettings strings={strings()}
      openSmallModelSettings={() => host.navigation.openSettingsPage("sessions", { itemId: "sessions.small-model" })}
      loadNarrationStatus={loadNarrationStatus} commandPhrases={commandPhrases} latency={latency}
      standbyCheck={checkStandby} hearPhrase={hearPhrase} approvalPhrases={approvalPhrases} />
  );
  const engine: VoiceEngineSource = {
    load: () => loadVoiceGuide(),
    canConfigure: () => canConfigureVoice(),
    device: () => readDeviceFacts(window, spokenLang()),
    needs: () => suggestedNeeds(readVoicePrefs(), navigator.languages ?? [], host.ui.locale.get()),
    onDeviceSpeech: () => readVoicePrefs().onDeviceSpeech,
    recognition: () => getVoiceModePrefs().recognition,
    apply: (offer, languages) => applyVoiceOffer({ offer, languages }),
    switched: () => {
      // An engine picked here is what voice mode should hear with, even where
      // it was set to always use the browser.
      if (getVoiceModePrefs().recognition === "browser") setVoiceModePrefs({ recognition: "dictation" });
      window.dispatchEvent(new CustomEvent(VOICE_ENGINE_CHANGED_EVENT));
    },
    openSettings: () => host.navigation.openSettingsPage("voice"),
  };

  const off = [
    // Account settings, so Replies (switched in the voice window) and the
    // rest follow the user to every device and the next conversation.
    host.preferences.register("package.voice-mode", {
      read: getVoiceModePrefs,
      write: replaceVoiceModePrefs,
      subscribe: subscribeVoiceModePrefs,
    }),
    // A Replies change — here, from another tab or another device — applies
    // to the running conversation at once.
    subscribeVoiceModePrefs(() => controller.applyFeedback()),
    // Conversation is a part of Settings → Voice; the old page id still
    // lands there for links and search.
    host.settings.registerPage({
      id: "voice-mode",
      label: strings().title,
      group: "Workspace",
      icon: "voice-mode",
      order: 60,
      nav: false,
      redirect: { pageId: "voice", target: { sectionId: CONVERSATION_SECTION_ID } },
      component: () => null,
      words: voiceModeStrings,
    }),
    host.slots.register({
      slot: "settings.voice.sections",
      id: "voice-mode.conversation",
      meta: { sectionId: CONVERSATION_SECTION_ID, label: strings().conversation },
      render: (context) => renderConversationSection(context, strings(), () => settingsPage()),
    }),
    // Directly above the composer: the compact dock sits where the user's
    // words land, and the full-screen layer portals out from here.
    host.slots.register({
      slot: "session.composer.before",
      id: "voice-mode.layer",
      order: -5,
      meta: { title: strings().title },
      render: () => (
        <VoiceModeHost controller={controller} strings={strings()} sessionTitle={sessionTitle} activeSessionId={activeSessionId}
          bargeIn={bargeIn} commands={hintCommands} engine={engine} priority={1} />
      ),
    }),
    // Screens without the area above (New chat) still have a composer; the
    // layer must never be live without anything on screen.
    host.slots.register({
      slot: "composer.pending",
      id: "voice-mode.layer-fallback",
      order: -5,
      meta: { title: strings().title },
      render: () => (
        <VoiceModeHost controller={controller} strings={strings()} sessionTitle={sessionTitle} activeSessionId={activeSessionId}
          bargeIn={bargeIn} commands={hintCommands} engine={engine} />
      ),
    }),
    host.widgets.registerPlugin({
      id: "voice-mode",
      name: strings().title,
      widgets: [{
        id: "voice-mode.start",
        title: strings().title,
        description: strings().widgetDescription,
        kind: "mini-widget",
        defaultSlot: "composer.trailing",
        // Acts on the agent's turn: hidden where the composer writes only to people.
        agentOnly: true,
        supportedSlots: ["composer.trailing", "composer.leading", "session.header.actions", "app.header.actions"],
        category: "Workspace",
        defaultVisible: true,
        defaultSize: { w: 1, h: 1 },
        resizable: false,
        audience: "simple",
        order: 6,
        render: () => <VoiceModeButton controller={controller} strings={strings()} />,
      }],
    }),
    // One capability: rail/Tools launcher, the palette command
    // (`capability.voice-mode`) and the Voice mode shortcut all toggle it.
    host.capabilities.register({
      id: "voice-mode",
      label: strings().title,
      technicalLabel: "Voice mode",
      plainDescription: strings().description,
      keywords: ["voice", "voice mode", "talk", "speak", "conversation", "hands-free", "audio"],
      standardTier: "more",
      standardRank: 18,
      launcherWidget: false,
      open: () => controller.toggle(),
      available: () => true,
    }),
    () => controller.dispose(),
    () => tabClaim.dispose(),
  ];
  return () => off.toReversed().forEach((dispose) => dispose());
});
