// Voice mode turn-taking. The microphone stays open for the whole
// conversation — while the agent thinks and works too — so the user can always
// talk: an utterance while the agent is idle is sent; one while it works
// joins the running turn when it corrects that work and is otherwise queued
// behind it (the account's small model decides, and every doubt queues); and
// spoken commands ("stop", "send now") act at once instead of being sent.
// Only the agent's own spoken reply closes the microphone (it would hear
// itself); talking over it interrupts.
//
// Voice mode is pinned to the conversation it started in. When that
// conversation's composer is on screen, idle turns stream into its draft and
// are sent through its own Send path, so the canonical user message, model
// and new-session creation are exactly what typing would produce. Otherwise
// (another conversation is open, or the agent is busy) the words are sent
// straight to the pinned conversation.
//
// Nothing here gives up on its own: a failing recognizer falls back to the
// next route and then retries with backoff, a hidden tab recovers when it is
// shown again, and a message that did not go through is a notice, not the
// end of the conversation.
//
// While the agent works it may also narrate, if the person turned that on:
// short asides about its steps and thoughts (`src/narration.ts`). An aside
// never waits in front of the reply or the user — either one drops what is
// still queued — and one that waited too long is skipped unheard.
//
// Two things keep the wait from feeling like a hang. The pause that ends a
// turn follows what was said (`src/endpoint.ts`), and once the agent's turn
// has really started a short "Got it" is said if no reply has begun — never
// before, so it cannot promise work that was not accepted. Each turn's wait is
// measured step by step (`src/latency.ts`).
//
// Where talking over a reply is on, streaming recognizers share one
// microphone capture for the whole conversation (`sharedCapture.ts`): the
// microphone itself never closes, so a turn does not wait for it to open and
// words spoken over a reply are replayed to the recognizer instead of lost.
//
// With standby on, a conversation that stays idle for a while stops listening
// for messages and only waits for the person's own wake phrase, on a route
// that keeps the audio on their computer or device (`src/standby.ts`). What
// standby hears is compared and dropped: never shown, sent or kept.
//
// A pending permission request or question is read aloud from the event
// (`src/approvals.ts`). With approvals by voice, an ordinary permission request
// read in full may be answered by a whole-utterance "allow" (once) or "deny";
// every guard for that lives in `answerApproval`.
//
// Audio, recognition and the host are injected so the state machine is tested
// without a microphone.
import type { DictationError } from "@polyth/dictation";
import type { SpeechOutput, SpeechOutputEvents, SpeechOutputSettings } from "@polyth/dictation/voice-runtime";
import { matchVoiceCommand, type VoiceCommandId, type VoiceCommandPhrases } from "../src/commands.ts";
import { classifyRequest, cutForReading, matchApprovalPhrase, type ApprovalPhrases, type VoiceRequest } from "../src/approvals.ts";
import { matchWakePhrase, standbyPlace, type StandbyPlace } from "../src/standby.ts";
import {
  actionPhrase,
  createNarrationTracker,
  fallbackDescribe,
  type DescribeTool,
  type NarrationCue,
} from "../src/narration.ts";
import type { NarrationPhrases } from "../src/narrationPhrases.ts";
import { createReplyTracker, sameUtterance, type ReplyActivity, type TrackedEvent } from "../src/replyTracker.ts";
import { endpointPauseMs } from "../src/endpoint.ts";
import { createLatencyTracker, type VoiceTurnLatency } from "../src/latency.ts";
import { PAUSE_MS, type VoiceModePrefs, type VoiceRecognitionChoice } from "../src/prefs.ts";
import { formatVoiceString, type VoiceModeStrings } from "../src/strings.ts";
import type { BriefOutcome, BriefRequest } from "./briefClient.ts";
import type { Listener, ListenerEvents, ListenerOptions, RecognitionRoute } from "./listener.ts";
import type { MicMonitor, MicMonitorEvents } from "./micMonitor.ts";
import type { Earcon } from "./earcons.ts";
import type { NarrateOutcome } from "./narrateClient.ts";
import type { NarrateRequest } from "../src/narrateRoutes.ts";
import type { CorrectionOutcome } from "./correctionClient.ts";
import {
  CORRECTION_MAX_UTTERANCE_CHARS,
  CORRECTION_SESSION_INTERVAL_MS,
  type CorrectionDelivery,
  type CorrectionRequest,
} from "../src/correctionRoutes.ts";
import type { RouteResolution } from "./route.ts";
import type { SharedCapture } from "./sharedCapture.ts";

/** What the microphone side is doing. */
export type VoicePhase =
  | "off"
  | "starting"
  | "listening"
  | "hearing"
  | "sending"
  | "speaking"
  | "paused"
  | "error"
  /** Idle: listening only for the wake phrase, on a private route. */
  | "standby";

/** What the pinned conversation's agent is doing. */
type VoiceAgentState = "idle" | "working" | "needs-input";

export interface VoiceModeSnapshot {
  phase: VoicePhase;
  agent: VoiceAgentState;
  /** The user's words this turn (live while speaking). */
  userText: string;
  /** The sentence being spoken now. */
  assistantText: string;
  /** Tool the agent is running, while it works. */
  tool: string | null;
  /** That step in words ("Reading config.ts"), when the host can describe it. */
  action: string | null;
  error: string | null;
  /** A short-lived outcome: queued, stopped, not sent… */
  notice: string | null;
  /** Words spoken while the agent works are waiting to be routed. */
  deciding?: boolean;
  /** This conversation can still ask where such words belong. */
  routing?: boolean;
  muted: boolean;
  /** Explicit layout for this conversation; null follows the preference. */
  immersive: boolean | null;
  /** The browser recognizer is in use (no audio-level meter is available). */
  route: RecognitionRoute["kind"] | null;
  /** That browser route asked the recognizer to stay on this device. */
  routeOnDevice?: boolean;
  /** The conversation voice mode talks to (null until a New chat is sent). */
  sessionId: string | null;
  /** In standby: where the audio stays and the phrase that wakes it. */
  standby?: { place: StandbyPlace; phrase: string } | null;
}

interface VoiceLevels {
  input: number;
  output: number;
}

export interface VoiceHost {
  store: { getSnapshot(): { activeSessionId: string | null } };
  sessions: {
    subscribeEvents(listener: (event: TrackedEvent) => void): () => void;
    get?(sessionId: string): { status?: string } | undefined;
  };
  conversation: {
    dictate?(update: { runId: string; text: string; final: boolean; discard?: boolean }): boolean;
    submitDraft?(options?: { delivery?: "queue" | "steer" | "interrupt" }): boolean;
    send?(sessionId: string, text: string, options?: { delivery?: "normal" | "queue" | "interrupt" | "steer" }): Promise<boolean>;
  };
  navigation: { setActiveView(view: string): void };
  execution?: { describe: DescribeTool };
}

export interface VoiceModeDeps {
  host: VoiceHost;
  owner: string;
  strings(): VoiceModeStrings;
  prefs(): VoiceModePrefs;
  /** Narration in the spoken language, and in the UI language for status. */
  spokenPhrases(): NarrationPhrases;
  shownPhrases(): NarrationPhrases;
  /** BCP-47 language narration is spoken in (the small model's too). */
  spokenLang(): string;
  /** Ask the account's small model to word a remark. Optional: without it
   *  every remark uses the phrases. */
  narrate?(request: NarrateRequest, signal: AbortSignal): Promise<NarrateOutcome>;
  /** Ask whether words spoken while the agent works correct that work.
   *  Optional: without it they always wait for it to finish. */
  routeUtterance?(request: CorrectionRequest, signal: AbortSignal): Promise<CorrectionOutcome>;
  /** How long an answer is waited for, and the pause between two questions. */
  routeWaitMs?: number;
  routeGapMs?: number;
  /** Resolved command phrases (custom or the language defaults). */
  commandPhrases(): VoiceCommandPhrases;
  outputSettings(): SpeechOutputSettings;
  resolveRoutes(choice: VoiceRecognitionChoice, sessionId: string | null): Promise<RouteResolution>;
  startListener(route: RecognitionRoute, events: ListenerEvents, options: ListenerOptions): Promise<Listener>;
  createOutput(settings: () => SpeechOutputSettings, events: SpeechOutputEvents): SpeechOutput;
  primeOutput(): void;
  startMicMonitor(events: MicMonitorEvents): Promise<MicMonitor>;
  /** Open the conversation-long microphone capture streaming recognizers
   *  share. Absent: every turn opens the microphone itself. */
  startSharedCapture?(): Promise<SharedCapture>;
  bargeIn(): boolean;
  earcon(kind: Earcon): void;
  claimMicrophone(owner: string): void;
  claimSpeaker(owner: string): void;
  onMicrophoneClaimed(listener: (owner: string) => void): () => void;
  /** Stop the conversation's running turn. */
  stopTurn(sessionId: string): Promise<void>;
  /** Deliver the conversation's queued messages now; resolves how many. */
  sendQueuedNow(sessionId: string): Promise<number>;
  /** Voice mode runs in one browser tab: announce this one, hear the others. */
  claimTab?(): void;
  onTabClaimed?(listener: () => void): () => void;
  /** Called with true when the page becomes visible again. */
  onVisibilityChange?(listener: (visible: boolean) => void): () => void;
  wakeLock?(): Promise<(() => void) | null>;
  haptic?(): void;
  /** Tell the server whether this person hears the conversation's replies
   *  (null: a New chat not sent yet). Renewed while it holds. */
  announceLive?(state: { sessionId: string | null; live: boolean }): void;
  /** How often the announcement is renewed. */
  liveRenewMs?: number;
  /** Allow, deny and repeat phrases for spoken approvals. Absent: no
   *  request is answered by voice. */
  approvalPhrases?(): ApprovalPhrases;
  /** Answer a permission request. Voice only ever allows once or denies. */
  replyPermission?(sessionId: string, requestId: string, reply: "once" | "reject"): Promise<unknown>;
  /** The server's brief of the conversation, for the spoken "status". */
  requestBrief?(request: BriefRequest, signal: AbortSignal): Promise<BriefOutcome>;
  /** Quiet before standby; absent: the preference's seconds. */
  standbyAfterMs?(): number;
  /** Measured turns kept on this device (times only, no words). */
  latencyStore?: { load(): readonly VoiceTurnLatency[]; save(list: readonly VoiceTurnLatency[]): void };
  now(): number;
}

export interface VoiceModeController {
  getSnapshot(): VoiceModeSnapshot;
  subscribe(listener: () => void): () => void;
  getLevels(): VoiceLevels;
  subscribeLevels(listener: (levels: VoiceLevels) => void): () => void;
  /** End of speech → first reply sound, per measured turn (oldest first). */
  getLatency(): readonly VoiceTurnLatency[];
  subscribeLatency(listener: () => void): () => void;
  start(): void;
  stop(): void;
  toggle(): void;
  /** The one obvious action: send now, interrupt, resume or retry. */
  primary(): void;
  /** Stop the agent's running turn (the spoken "stop"). */
  stopAgent(): void;
  toggleMute(): void;
  setImmersive(immersive: boolean): void;
  /** Apply a Replies change (spoken ↔ silent) to the running conversation. */
  applyFeedback(): void;
  /** The recognition engine changed: the next utterance is heard by the new
   *  one. Words already being spoken finish on the old one. */
  refreshRoutes(): void;
  /** Show a short-lived outcome in the voice window. */
  notice(text: string): void;
  dispose(): void;
}

const OFF: VoiceModeSnapshot = {
  phase: "off",
  agent: "idle",
  userText: "",
  assistantText: "",
  tool: null,
  action: null,
  error: null,
  notice: null,
  deciding: false,
  routing: false,
  muted: false,
  immersive: null,
  route: null,
  routeOnDevice: false,
  sessionId: null,
  standby: null,
};

/** A composer send that never shows up as a canonical message or queue entry
 *  within this window was refused by the composer (its error is on screen). */
const SEND_CONFIRM_MS = 25_000;
/** A command said on its own acts after this much stillness, not the pause. */
const COMMAND_SETTLE_MS = 450;
/** Speech that ran dry mid-reply (tool work) reopens the microphone after this. */
const SPEECH_IDLE_MS = 700;
const NOTICE_MS = 3_500;
/** An aside still waiting after this long describes work that is over. */
const ASIDE_FRESH_MS = 6_000;
/** Failed small-model remarks in a row before the conversation keeps to phrases. */
const NARRATOR_FAILURES = 2;
/** A routing answer later than this is not waited for: the words queue. The
 *  server gives its model less, so its own answer normally arrives first. */
const ROUTE_WAIT_MS = 5_500;
/** Between two questions: the server's minimum, and room for network jitter. */
const ROUTE_GAP_MS = CORRECTION_SESSION_INTERVAL_MS + 100;
/** Failed routing answers in a row before the conversation just queues. */
const ROUTER_FAILURES = 2;
/** A turn that starts this long after the words were sent is not answered
 *  with an acknowledgement: it would come out of nowhere. */
const ACK_WINDOW_MS = 8_000;
/** How long a started turn may stay silent before it is acknowledged; a reply
 *  that begins sooner needs no "Got it". */
const ACK_DELAY_MS = 300;
/** An acknowledgement that could not be said by then is not worth saying. */
const ACK_FRESH_MS = 2_500;
/** Audio replayed to the recognizer that starts after a barge-in: the onset
 *  that was needed to notice it, and the breath before. */
const BARGE_PREROLL_MS = 700;
/** An utterance standby hears that runs longer than this is not a wake
 *  phrase: it is dropped unheard and standby listens again. */
const STANDBY_UTTERANCE_MS = 8_000;
/** A spoken answer must begin at least this long after the request was read:
 *  the reading's own tail can never answer it. */
const ANSWER_GUARD_MS = 250;
/** The action named in a request read aloud; the target gets the rest. */
const READ_ACTION_CHARS = 80;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 15_000;

const LISTEN_PHASES = new Set<VoicePhase>(["listening", "hearing"]);
const BUSY_STATUSES = new Set(["working", "waiting", "reconciling"]);
const REQUEST_SETTLED = new Set([
  "permission/resolved", "permission/expired", "question/answered", "question/expired",
]);

export function createVoiceModeController(deps: VoiceModeDeps): VoiceModeController {
  let snapshot: VoiceModeSnapshot = OFF;
  const listeners = new Set<() => void>();
  const levelListeners = new Set<(levels: VoiceLevels) => void>();
  let levels: VoiceLevels = { input: 0, output: 0 };

  let epoch = 0;
  let runs = 0;
  let runId = "";
  let routes: RecognitionRoute[] = [];
  /** Why an earlier route of this round failed. A fallback route refused
   *  afterwards (Web Speech without its permission) must not hide it behind
   *  "microphone blocked". Cleared when the round starts over. */
  let routeFailure: string | null = null;
  let routeIndex = 0;
  let listener: Listener | null = null;
  let listenerToken = 0;
  let output: SpeechOutput | null = null;
  let monitor: MicMonitor | null = null;
  let monitorToken = 0;
  let shared: SharedCapture | null = null;
  let sharedStarting: Promise<SharedCapture | null> | null = null;
  let unsubscribers: Array<() => void> = [];
  let releaseWakeLock: (() => void) | null = null;
  let pending: { text: string; at: number } | null = null;
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let commandTimer: ReturnType<typeof setTimeout> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let noticeTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelay = RETRY_MIN_MS;
  let targetSessionId: string | null = null;
  /** The agent is (or is about to be) running a turn in the pinned session. */
  let busy = false;
  /** This turn's reply may be spoken (cleared by an interruption). */
  let speakTurn = false;
  /** Reply speech that arrived while the user was talking. */
  let held: string[] = [];
  /** The current utterance streams into the composer draft. */
  let streamToComposer = false;
  /** The composer took the current utterance's last update. */
  let spanLive = false;
  /** Counts reply sentences handed to the speaker (idle detection). */
  let spoken = 0;
  /** The Replies mode this conversation runs in (silent: no audio out). */
  let silentNow = false;

  /** Reply chunks handed to the speaker that have not started playing. */
  let replyWaiting = 0;
  /** What the speaker is playing now. */
  let playing: "reply" | "aside" | null = null;
  let narrationTimer: ReturnType<typeof setTimeout> | null = null;
  /** The small-model remark being worded (a newer cue replaces it). */
  let narrating: AbortController | null = null;
  let narratorFailures = 0;
  /** The small model is out for this conversation: phrases only. */
  let narratorOff = false;
  /** Words spoken while the agent works, waiting to be routed. */
  let deciding: {
    target: string;
    text: string;
    abort: AbortController | null;
    timer: ReturnType<typeof setTimeout> | null;
  } | null = null;
  let askedAt = Number.NEGATIVE_INFINITY;
  let routerFailures = 0;
  /** Routing is out for this conversation: everything queues. */
  let routerOff = false;
  /** When this conversation's last utterance went to an agent that will
   *  answer it next (not queued behind a running turn). */
  let sentAt: number | null = null;
  let ackTimer: ReturnType<typeof setTimeout> | null = null;
  let acks = 0;
  let liveTimer: ReturnType<typeof setInterval> | null = null;
  /** The conversation last announced as spoken (undefined: none). */
  let announced: string | null | undefined;
  /** This turn's reply has reached the speaker. */
  let replyBegun = false;
  let standbyTimer: ReturnType<typeof setTimeout> | null = null;
  /** Drops a standby utterance that runs too long to be a wake phrase. */
  let standbyCap: ReturnType<typeof setTimeout> | null = null;
  /** When the person began the utterance being heard (null: not yet). */
  let utteranceAt: number | null = null;
  /** Pending requests of the pinned conversation, oldest first. */
  let requests: VoiceRequest[] = [];
  /** The request being read aloud, or read and waiting for a spoken answer.
   *  `key` is the set of pending requests when the reading began. */
  let approval: {
    sessionId: string;
    requestId: string;
    key: string;
    answerable: boolean;
    state: "reading" | "read" | "unheard";
    readEnd: number | null;
    /** "Only allow or deny is taken here" was said for it. */
    told: boolean;
  } | null = null;
  /** The "status" brief being fetched. */
  let briefing: AbortController | null = null;
  const latencyListeners = new Set<() => void>();
  const latency = createLatencyTracker({
    now: () => deps.now(),
    initial: deps.latencyStore?.load() ?? [],
    onChange: (list) => {
      deps.latencyStore?.save(list);
      for (const listener of [...latencyListeners]) listener();
    },
  });

  const tracker = createReplyTracker({
    get codePlaceholder() { return deps.strings().codeOmitted; },
    get tablePlaceholder() { return deps.strings().tableOmitted; },
  });
  const describe: DescribeTool = (tool, input) => deps.host.execution?.describe(tool, input) ?? fallbackDescribe(tool);
  const narrator = createNarrationTracker({
    describe,
    phrases: () => deps.spokenPhrases(),
    settings: () => {
      const prefs = deps.prefs();
      return { thoughts: prefs.thoughts, actions: prefs.actions, cadence: prefs.narrationCadence };
    },
    now: () => deps.now(),
  });

  const set = (patch: Partial<VoiceModeSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    syncStandbyTimer();
    for (const listener of [...listeners]) listener();
  };

  const setLevels = (patch: Partial<VoiceLevels>) => {
    const next = { ...levels, ...patch };
    if (next.input === levels.input && next.output === levels.output) return;
    levels = next;
    for (const listener of [...levelListeners]) listener(levels);
  };

  const silent = () => deps.prefs().feedback === "silent";
  const sound = (kind: Earcon) => {
    if (!silent() && deps.prefs().sounds) deps.earcon(kind);
  };

  const clear = (timer: ReturnType<typeof setTimeout> | null) => {
    if (timer) clearTimeout(timer);
    return null;
  };

  const notify = (notice: string | null) => {
    noticeTimer = clear(noticeTimer);
    set({ notice });
    if (!notice) return;
    const currentEpoch = epoch;
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      if (currentEpoch === epoch && snapshot.notice === notice) set({ notice: null });
    }, NOTICE_MS);
  };

  const clearPending = () => {
    pendingTimer = clear(pendingTimer);
    pending = null;
  };

  const stopMonitor = () => {
    monitorToken++;
    monitor?.stop();
    monitor = null;
  };

  const speaking = () => snapshot.phase === "speaking";

  const isMicDenied = (error: unknown): boolean =>
    (error as Partial<DictationError> | null)?.code === "mic_denied";

  /** Give the microphone back entirely (mute, another owner, the end). */
  const releaseShared = () => {
    sharedStarting = null;
    shared?.stop();
    shared = null;
  };

  /** The conversation-long capture for a streaming route, where talking over
   *  a reply is on. Null: the recognizer opens the microphone itself. A
   *  denied microphone throws, like a recognizer that cannot start. Answers
   *  at once unless the capture has to be opened first. */
  const openShared = (route: RecognitionRoute): SharedCapture | null | Promise<SharedCapture | null> => {
    if (route.kind === "browser" || !deps.startSharedCapture || !deps.bargeIn()) {
      // The browser recognizer captures by itself: do not hold a second one.
      releaseShared();
      return null;
    }
    if (shared && !shared.dead) return shared;
    shared = null;
    const currentEpoch = epoch;
    const starting = sharedStarting ??= deps.startSharedCapture().then((started) => {
      if (sharedStarting !== starting || currentEpoch !== epoch) {
        started.stop();
        return null;
      }
      sharedStarting = null;
      shared = started;
      return started;
    }, (error: unknown) => {
      if (sharedStarting === starting) sharedStarting = null;
      if (isMicDenied(error)) throw error;
      return null;
    });
    return starting;
  };

  /** While the agent speaks, talking over it interrupts. */
  const startMonitor = () => {
    if (monitor || snapshot.muted || !deps.bargeIn() || !speaking()) return;
    const token = ++monitorToken;
    const onSpeech = () => {
      if (token !== monitorToken) return;
      deps.haptic?.();
      interrupt(true);
    };
    // The open capture already hears the room: no second microphone.
    if (shared && !shared.dead) {
      monitor = shared.watch({ onSpeech });
      return;
    }
    void deps.startMicMonitor({
      onSpeech,
    }).then((started) => {
      if (token !== monitorToken) started.stop();
      else monitor = started;
    }).catch(() => {
      // Barge-in is a convenience; tap-to-interrupt keeps working without it.
    });
  };

  /** The conversation's composer is the one on screen. */
  const composerShowsTarget = (): boolean => {
    const active = deps.host.store.getSnapshot().activeSessionId;
    return targetSessionId === null || active === targetSessionId;
  };

  /** Stream into the draft — only while that conversation's composer is the
   *  one on screen, so switching chats mid-sentence never writes elsewhere. */
  const dictate = (text: string, final: boolean, discard = false): boolean => {
    if (!runId || !streamToComposer || !composerShowsTarget()) return false;
    return deps.host.conversation.dictate?.({ runId, text, final, ...(discard ? { discard: true } : {}) }) ?? false;
  };

  /** Release this turn's composer span without rewriting the draft. */
  const releaseSpan = () => {
    if (spanLive) dictate("", true);
    spanLive = false;
  };

  /** Take this turn's words back out of the draft (a command). */
  const discardSpan = () => {
    if (spanLive) dictate("", true, true);
    spanLive = false;
  };

  const cancelListener = () => {
    listenerToken++;
    commandTimer = clear(commandTimer);
    const current = listener;
    listener = null;
    current?.cancel();
    setLevels({ input: 0 });
  };

  /** Recognition failed on every route. Show it and try again later — a
   *  hands-free conversation must not need a tap to come back. */
  const retryLater = (message: string, denied = false) => {
    cancelListener();
    releaseSpan();
    retryTimer = clear(retryTimer);
    standbyCap = clear(standbyCap);
    if (snapshot.phase !== "error") sound("error");
    set({ phase: "error", error: message, standby: null });
    // A denied microphone needs the user; it is retried when the page is
    // shown again or on a tap, never in a prompt loop.
    if (denied) return;
    const currentEpoch = epoch;
    const delay = retryDelay;
    retryDelay = Math.min(RETRY_MAX_MS, retryDelay * 2);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (currentEpoch === epoch && snapshot.phase === "error") recover();
    }, delay);
  };

  /** Start over from the first route; re-resolve them when none are known. */
  function recover(): void {
    retryTimer = clear(retryTimer);
    routeIndex = 0;
    routeFailure = null;
    if (routes.length) {
      void listen();
      return;
    }
    const currentEpoch = epoch;
    void deps.resolveRoutes(deps.prefs().recognition, targetSessionId ?? deps.host.store.getSnapshot().activeSessionId)
      .then((resolution) => {
        if (currentEpoch !== epoch) return;
        if (!resolution.routes.length) {
          retryLater(deps.strings().unavailable);
          return;
        }
        routes = resolution.routes;
        // A reply already being spoken keeps the microphone closed; it opens
        // when the reply ends.
        if (!speaking()) void listen();
      })
      .catch(() => {
        if (currentEpoch === epoch) retryLater(deps.strings().unavailable);
      });
  }

  let routeRefresh = 0;
  function refreshRoutes(): void {
    if (snapshot.phase === "off") return;
    const currentEpoch = epoch;
    const refresh = ++routeRefresh;
    void deps.resolveRoutes(deps.prefs().recognition, targetSessionId ?? deps.host.store.getSnapshot().activeSessionId)
      .then((resolution) => {
        if (currentEpoch !== epoch || refresh !== routeRefresh || !resolution.routes.length) return;
        routes = resolution.routes;
        routeIndex = 0;
        routeFailure = null;
        // Standby follows the engine at once: on a route that is not private
        // it ends, and the conversation is simply open again.
        if (snapshot.phase === "standby") {
          if (!enterStandby()) {
            cancelListener();
            set({ standby: null });
            void listen();
          }
          return;
        }
        // Nothing has been said into the open microphone yet: reopen it now.
        const waiting = snapshot.phase === "listening" && !snapshot.userText;
        if (snapshot.phase !== "hearing" && snapshot.phase !== "sending") set({ route: null });
        if (waiting) void listen();
        else if (snapshot.phase === "error") recover();
      })
      // The routes in use keep working; the next failure resolves them again.
      .catch(() => {});
  }

  // ── Standby ─────────────────────────────────────────────────────────────

  /** Nothing is happening in the conversation: no words, no work, nothing
   *  waiting to be said, sent or answered. */
  function idleForStandby(): boolean {
    const prefs = deps.prefs();
    return prefs.standby === "wake" && prefs.wakePhrases.length > 0
      && snapshot.phase === "listening" && !snapshot.userText && !snapshot.muted
      && snapshot.agent === "idle" && !busy && !deciding && !pending && !held.length
      && !requests.length && !briefing && replyWaiting === 0 && playing === null;
  }

  /** Runs on every state change: an idle spell that lasts `standbyAfter`
   *  goes to standby; anything that happens starts the spell over. */
  function syncStandbyTimer(): void {
    if (!idleForStandby()) {
      standbyTimer = clear(standbyTimer);
      return;
    }
    if (standbyTimer) return;
    const currentEpoch = epoch;
    standbyTimer = setTimeout(() => {
      standbyTimer = null;
      if (currentEpoch === epoch && idleForStandby()) enterStandby();
    }, deps.standbyAfterMs?.() ?? deps.prefs().standbyAfter * 1_000);
  }

  /** The routes standby may use: only those that keep the audio on the
   *  person's computer or device. */
  const privateRoutes = (): RecognitionRoute[] => routes.filter((route) => standbyPlace(route) !== null);

  /** Stop listening for messages and wait for the wake phrase. Refused (the
   *  conversation stays open) when no route keeps the audio private. */
  function enterStandby(): boolean {
    const phrase = deps.prefs().wakePhrases[0];
    const route = privateRoutes()[0];
    const place = route ? standbyPlace(route) : null;
    if (!phrase || !route || !place) return false;
    stopMonitor();
    cancelListener();
    releaseSpan();
    retryTimer = clear(retryTimer);
    set({ phase: "standby", standby: { place, phrase }, userText: "", error: null });
    void standbyListen();
    return true;
  }

  /** Hear one short utterance on a private route. Nothing it hears is shown:
   *  no captions, no draft, no level meter. */
  async function standbyListen(from = 0): Promise<void> {
    if (snapshot.phase !== "standby") return;
    cancelListener();
    standbyCap = clear(standbyCap);
    const currentEpoch = epoch;
    const token = ++listenerToken;
    const stale = () => currentEpoch !== epoch || token !== listenerToken || snapshot.phase !== "standby";
    const candidates = privateRoutes();
    const cap = () => {
      if (standbyCap) return;
      standbyCap = setTimeout(() => {
        standbyCap = null;
        // Too long for a wake phrase: drop it unheard and listen again.
        if (!stale()) void standbyListen();
      }, STANDBY_UTTERANCE_MS);
    };
    const events: ListenerEvents = {
      onPartial: () => { if (!stale()) cap(); },
      onLevel: () => {},
      onSpeechStart: () => { if (!stale()) cap(); },
      onEndOfTurn: () => { if (!stale()) void hearStandby(); },
      onError: (error) => {
        if (stale()) return;
        listener = null;
        standbyCap = clear(standbyCap);
        if (isMicDenied(error)) {
          retryLater(deps.strings().micDenied, true);
          return;
        }
        if (from + 1 < candidates.length) void standbyListen(from + 1);
        else retryLater(error.message || deps.strings().unavailable);
      },
    };
    for (let index = from; index < candidates.length; index++) {
      try {
        // Not tied to the conversation: what standby hears is nobody's message.
        const original = candidates[index]!;
        const route: RecognitionRoute = original.kind === "server"
          ? { kind: "server", language: original.language, ...(original.provider ? { provider: original.provider } : {}) }
          : original;
        const opening = openShared(route);
        const capture = opening instanceof Promise ? await opening : opening;
        if (stale()) return;
        const started = await deps.startListener(route, events, {
          pauseMs: PAUSE_MS.quick,
          autoEndpoint: true,
          ...(capture ? { capture: capture.factory(0) } : {}),
        });
        if (stale()) {
          started.cancel();
          return;
        }
        listener = started;
        set({ route: route.kind, routeOnDevice: route.kind === "browser" && route.onDevice });
        return;
      } catch (error) {
        if (stale()) return;
        if (isMicDenied(error)) {
          retryLater(deps.strings().micDenied, true);
          return;
        }
      }
    }
    // No private route would start: standby does not fall back to another.
    retryLater(deps.strings().unavailable);
  }

  /** Compare what standby heard with the wake phrase, then forget it. */
  async function hearStandby(): Promise<void> {
    const current = listener;
    if (!current) return;
    listener = null;
    listenerToken++;
    standbyCap = clear(standbyCap);
    const currentEpoch = epoch;
    let heard = "";
    try {
      heard = await current.stop();
    } catch {
      heard = "";
    }
    if (currentEpoch !== epoch || snapshot.phase !== "standby") return;
    const match = matchWakePhrase(heard, deps.prefs().wakePhrases);
    heard = "";
    if (!match) {
      void standbyListen();
      return;
    }
    wake(match.rest);
  }

  /** Back to the open conversation. `rest`: words said after the phrase,
   *  delivered as the first message the normal way. `quiet`: the agent woke
   *  it (a turn started elsewhere), so no earcon. */
  function wake(rest = "", quiet = false): void {
    if (snapshot.phase !== "standby") return;
    cancelListener();
    standbyCap = clear(standbyCap);
    if (!quiet) sound("wake");
    set({ standby: null });
    if (rest) {
      runId = `${deps.owner}:${++runs}`;
      streamToComposer = !busy;
      spanLive = dictate(rest, false);
      deliver(rest, busy ? "queue" : "normal");
    }
    void listen();
  }

  // ── Requests read aloud, and answered by voice ───────────────────────────

  const requestKey = (): string => requests.map((request) => request.requestId).join("\n");

  /** Read the first pending request (and how many wait) from its event. */
  function readRequests(): void {
    const strings = deps.strings();
    const first = requests[0];
    const target = targetSessionId;
    approval = null;
    if (!first || !target) {
      speak([strings.needsInputSpoken]);
      return;
    }
    const chunks: string[] = [];
    if (requests.length > 1) chunks.push(formatVoiceString(strings.approvalMany, { count: String(requests.length) }));
    let answerable = false;
    switch (first.kind) {
      case "screen":
        // A credential, a secret or something unclassifiable: never read.
        chunks.push(strings.needsInputSpoken);
        break;
      case "question": {
        const { text, cut } = cutForReading(first.text);
        chunks.push(formatVoiceString(strings.approvalQuestion, { text }));
        if (cut) chunks.push(strings.approvalRestOnScreen);
        chunks.push(strings.needsInputSpoken);
        break;
      }
      case "permission": {
        const action = cutForReading(first.action, READ_ACTION_CHARS);
        const target = first.target ? cutForReading(first.target) : { text: "", cut: false };
        const cut = action.cut || target.cut;
        chunks.push(target.text
          ? formatVoiceString(strings.approvalPermissionTarget, { action: action.text, target: target.text })
          : formatVoiceString(strings.approvalPermission, { action: action.text }));
        if (cut) chunks.push(strings.approvalRestOnScreen);
        const phrases = deps.approvalPhrases?.();
        const allow = phrases?.allow[0];
        const deny = phrases?.deny[0];
        // Only a request heard in full, with both answers available.
        answerable = first.voiceAnswerable && !cut && deps.prefs().approvals === "voice"
          && !!deps.replyPermission && !!allow && !!deny;
        chunks.push(answerable
          ? formatVoiceString(strings.approvalSayAnswer, { allow: allow!, deny: deny! })
          : strings.needsInputSpoken);
        break;
      }
    }
    approval = {
      sessionId: target,
      requestId: first.requestId,
      key: requestKey(),
      answerable,
      state: "reading",
      readEnd: null,
      told: false,
    };
    speak(chunks);
  }

  /** An utterance while a request waits. True when it was taken as an answer
   *  or a "repeat" (and must not go anywhere else). Every guard is here:
   *  approvals by voice on, replies spoken, the pinned conversation, the
   *  request read in full, the utterance begun after the reading ended, the
   *  same set of pending requests, and the very request that was read. */
  function answerApproval(text: string, startedAt: number | null): boolean {
    const current = approval;
    if (!current || !deps.approvalPhrases || deps.prefs().approvals !== "voice" || silent()) return false;
    const answer = matchApprovalPhrase(text, deps.approvalPhrases());
    if (!answer) return false;
    latency.discard();
    discardSpan();
    void listen();
    if (answer === "repeat") {
      readRequests();
      return true;
    }
    if (!current.answerable) {
      // Read, but not one voice may answer (high risk, cut short, a
      // composer confirmation): the answer is on screen.
      speak([deps.strings().needsInputSpoken]);
      return true;
    }
    const heard = current.state === "read" && current.readEnd !== null
      && startedAt !== null && startedAt >= current.readEnd + ANSWER_GUARD_MS;
    const same = current.sessionId === targetSessionId && requestKey() === current.key
      && requests[0]?.requestId === current.requestId;
    if (!heard || !same) {
      // Said over the reading, before it was heard in full, or about a set
      // of requests that has changed since: read it again, answer nothing.
      readRequests();
      return true;
    }
    const reply = answer === "allow" ? "once" : "reject";
    approval = null;
    requests = requests.filter((request) => request.requestId !== current.requestId);
    deps.haptic?.();
    const strings = deps.strings();
    const currentEpoch = epoch;
    void deps.replyPermission!(current.sessionId, current.requestId, reply).then((answer) => {
      if (currentEpoch !== epoch || silent()) return;
      // Let out is not done: it still stands here for the ten seconds.
      const held = (answer as { state?: unknown } | null | undefined)?.state === "held";
      speak([reply !== "once" ? strings.approvalDenied : held ? strings.approvalHeld : strings.approvalAllowed]);
      // One at a time: the next one is read after this answer.
      if (requests.length) readRequests();
    }, () => {
      if (currentEpoch === epoch && !silent()) speak([strings.approvalFailed]);
    });
    return true;
  }

  /** Words that are not an answer while one is awaited: said once per request. */
  function onlyAnswersHere(): string | null {
    const current = approval;
    if (!current?.answerable || current.state !== "read" || current.told) return null;
    if (deps.prefs().approvals !== "voice" || silent()) return null;
    current.told = true;
    return deps.strings().approvalOnlyAnswers;
  }

  // ── The spoken "status" ──────────────────────────────────────────────────

  /** Ask the server for the conversation's brief and say its sentences. */
  async function readStatus(): Promise<void> {
    const strings = deps.strings();
    briefing?.abort();
    briefing = null;
    const target = targetSessionId;
    const say = (lines: string[]) => {
      if (silent()) notify(lines.join(" "));
      else speak(lines);
    };
    if (!target || !deps.requestBrief) {
      say([strings.statusFailed]);
      return;
    }
    const abort = new AbortController();
    briefing = abort;
    const currentEpoch = epoch;
    const outcome = await deps.requestBrief({ sessionId: target, lang: deps.spokenLang() }, abort.signal)
      .catch((): BriefOutcome => ({ kind: "failed" }));
    if (abort.signal.aborted || currentEpoch !== epoch) return;
    briefing = null;
    say(outcome.kind === "brief" && outcome.sentences.length ? outcome.sentences : [strings.statusFailed]);
  }

  const armCommand = (text: string) => {
    commandTimer = clear(commandTimer);
    if (!deps.prefs().commands || !matchVoiceCommand(text, deps.commandPhrases())) return;
    const token = listenerToken;
    commandTimer = setTimeout(() => {
      commandTimer = null;
      if (token === listenerToken && listener) void commit();
    }, COMMAND_SETTLE_MS);
  };

  /** Open the microphone for a turn. `prerollMs`: the user is already
   *  talking (a barge-in), so that much earlier audio belongs to the turn. */
  async function listen(prerollMs = 0): Promise<void> {
    if (snapshot.phase === "off") return;
    if (!routes.length) {
      recover();
      return;
    }
    stopMonitor();
    cancelListener();
    retryTimer = clear(retryTimer);
    idleTimer = clear(idleTimer);
    if (snapshot.muted) {
      set({ phase: "paused" });
      return;
    }
    const currentEpoch = epoch;
    const token = ++listenerToken;
    runId = `${deps.owner}:${++runs}`;
    streamToComposer = false;
    spanLive = false;
    // A barge-in's words began before this microphone opened.
    utteranceAt = prerollMs > 0 ? deps.now() - prerollMs : null;
    set({ phase: "listening", userText: "", error: null, standby: null });
    const prefs = deps.prefs();
    const stale = () => currentEpoch !== epoch || token !== listenerToken;
    const events: ListenerEvents = {
      onPartial: (text) => {
        if (stale()) return;
        retryDelay = RETRY_MIN_MS;
        // Decided when the utterance begins: an idle conversation gets the
        // words in its draft; a busy one gets them sent directly.
        if (!snapshot.userText) {
          streamToComposer = !busy;
          utteranceAt ??= deps.now();
          dropAsides();
        }
        set({ phase: "hearing", userText: text });
        // A command on its own never flashes into the draft.
        const command = deps.prefs().commands ? matchVoiceCommand(text, deps.commandPhrases()) : null;
        if (!(command && !command.rest)) spanLive = dictate(text, false) || spanLive;
        armCommand(text);
      },
      onLevel: (level) => { if (!stale()) setLevels({ input: level }); },
      onSpeechStart: () => {
        if (stale() || snapshot.phase !== "listening") return;
        utteranceAt ??= deps.now();
        dropAsides();
        set({ phase: "hearing" });
      },
      onEndOfTurn: (waitedMs) => { if (!stale()) void commit(waitedMs ?? PAUSE_MS[prefs.pause]); },
      onError: (error) => {
        if (stale()) return;
        listener = null;
        setLevels({ input: 0 });
        if (isMicDenied(error)) {
          if (routeIndex > 0 && routeFailure) retryLater(routeFailure);
          else retryLater(deps.strings().micDenied, true);
          return;
        }
        routeFailure = error.message || routeFailure;
        // The route broke mid-turn (network, provider): continue on the next.
        releaseSpan();
        if (routeIndex + 1 < routes.length) {
          routeIndex++;
          void listen();
          return;
        }
        retryLater(error.message || deps.strings().unavailable);
      },
    };
    // Fixed before anything is awaited: the turn's audio starts here, however
    // long the recognizer takes to connect.
    const open = shared && !shared.dead ? shared : null;
    const taken = open ? { capture: open.factory(prerollMs), floor: open.noiseFloor() } : null;
    for (let index = routeIndex; index < routes.length; index++) {
      try {
        const route = routes[index]!;
        const opening = openShared(route);
        const capture = opening instanceof Promise ? await opening : opening;
        if (stale()) return;
        // A capture opened just now has nothing earlier to replay.
        const source = capture && (capture === open && taken ? taken : { capture: capture.factory(0), floor: undefined });
        const started = await deps.startListener(route, events, {
          pauseMs: PAUSE_MS[prefs.pause],
          pauseFor: (text, lang) => endpointPauseMs(text, prefs.pause, lang),
          autoEndpoint: prefs.turnTaking === "auto",
          ...(source ? { capture: source.capture } : {}),
          ...(source?.floor !== undefined && prerollMs > 0 ? { noiseFloor: source.floor } : {}),
        });
        if (stale()) {
          started.cancel();
          return;
        }
        listener = started;
        routeIndex = index;
        const opened = routes[index]!;
        set({ route: opened.kind, routeOnDevice: opened.kind === "browser" && opened.onDevice });
        sound("listen");
        flushHeld();
        return;
      } catch (error) {
        if (stale()) return;
        if (isMicDenied(error)) {
          if (index > 0 && routeFailure) retryLater(routeFailure);
          else retryLater(deps.strings().micDenied, true);
          return;
        }
        routeFailure = (error instanceof Error && error.message) || routeFailure;
      }
    }
    retryLater(deps.strings().unavailable);
  }

  /** End the turn. `waitedMs` is the silence waited out before it (0: a tap
   *  or a command, which did not wait for a pause). */
  async function commit(waitedMs = 0): Promise<void> {
    const current = listener;
    if (!current) return;
    listener = null;
    listenerToken++;
    commandTimer = clear(commandTimer);
    const currentEpoch = epoch;
    const startedAt = utteranceAt;
    set({ phase: "sending" });
    setLevels({ input: 0 });
    latency.endOfTurn(waitedMs);
    let text = "";
    try {
      text = (await current.stop()).trim();
    } catch {
      text = snapshot.userText.trim();
    }
    if (currentEpoch !== epoch) return;
    latency.transcript();
    // A pending request's answer (or "repeat") goes nowhere else.
    if (answerApproval(text, startedAt)) return;
    const command = deps.prefs().commands ? matchVoiceCommand(text, deps.commandPhrases()) : null;
    if (command) {
      latency.discard();
      await runCommand(command.command, command.rest);
      return;
    }
    if (!text) {
      latency.discard();
      releaseSpan();
      void listen();
      return;
    }
    // Words that are not an answer while one is awaited: handled as always,
    // and told once that only allow or deny is taken here.
    const told = onlyAnswersHere();
    if (routable()) {
      decide(text);
    } else {
      void settle("queue");
      deliver(text, busy ? "queue" : "normal");
    }
    void listen();
    if (told) speak([told]);
  }

  /** The agent is working (not waiting for the person), and the person chose
   *  to have what they say routed by what it says. */
  function routable(): boolean {
    return busy && snapshot.agent !== "needs-input" && deps.prefs().corrections === "auto" && !routerOff
      && !!deps.routeUtterance && !!targetSessionId && !!deps.host.conversation.send;
  }

  /** Hold the words until it is known where they belong. Words that follow
   *  before the answer join them and are decided together. */
  function decide(text: string): void {
    sound("send");
    deps.haptic?.();
    latency.discard();
    sentAt = null;
    // The words leave the draft (an utterance begun while idle was in it).
    discardSpan();
    if (deciding) {
      deciding.text = `${deciding.text} ${text}`;
      // The question on its way is about the first words only: its answer is
      // dropped and the whole is asked once.
      if (deciding.text.length > CORRECTION_MAX_UTTERANCE_CHARS) void settle("queue");
      return;
    }
    deciding = { target: targetSessionId!, text, abort: null, timer: null };
    set({ deciding: true });
    ask();
  }

  function ask(): void {
    const current = deciding;
    if (!current) return;
    current.timer = clear(current.timer);
    if (current.text.length > CORRECTION_MAX_UTTERANCE_CHARS) {
      void settle("queue");
      return;
    }
    const wait = askedAt + (deps.routeGapMs ?? ROUTE_GAP_MS) - deps.now();
    if (wait > 0) {
      current.timer = setTimeout(ask, wait);
      return;
    }
    askedAt = deps.now();
    const asked = current.text;
    const abort = new AbortController();
    current.abort = abort;
    const answered = (outcome: CorrectionOutcome) => {
      if (deciding !== current || current.abort !== abort) return;
      current.abort = null;
      current.timer = clear(current.timer);
      let fellBack = false;
      if (outcome.kind === "delivery") routerFailures = 0;
      else if (outcome.kind === "unconfigured") routerOff = true;
      else if (outcome.kind === "failed" && ++routerFailures >= ROUTER_FAILURES) fellBack = routerOff = true;
      if (routerOff) set({ routing: false });
      if (current.text !== asked && !routerOff) {
        ask();
        return;
      }
      void settle(outcome.kind === "delivery" && current.text === asked ? outcome.delivery : "queue",
        fellBack ? { notice: deps.strings().routerFellBack } : {});
    };
    current.timer = setTimeout(() => {
      answered({ kind: "failed" });
      abort.abort();
    }, deps.routeWaitMs ?? ROUTE_WAIT_MS);
    void deps.routeUtterance!({ sessionId: current.target, text: asked, lang: deps.spokenLang() }, abort.signal)
      .then(answered, () => answered({ kind: "failed" }));
  }

  /** Deliver the words being decided, if any, and say on screen what happened
   *  to them (`quiet`: something else is being said there). Anything that
   *  cannot wait for the answer settles them as `queue`. Resolves once the
   *  conversation has them. */
  function settle(delivery: CorrectionDelivery, say: { notice?: string; quiet?: boolean } = {}): Promise<void> {
    const current = deciding;
    if (!current) return Promise.resolve();
    deciding = null;
    current.timer = clear(current.timer);
    current.abort?.abort();
    set({ deciding: false });
    const refused = () => notify(deps.strings().notSent);
    const send = deps.host.conversation.send;
    if (!send) {
      refused();
      return Promise.resolve();
    }
    busy = true;
    const currentEpoch = epoch;
    return send(current.target, current.text, { delivery }).then((ok) => {
      if (currentEpoch !== epoch) return;
      if (!ok) refused();
      else if (say.quiet) return;
      else if (say.notice) notify(say.notice);
      else if (delivery === "steer") notify(deps.strings().routedSteer);
      else if (snapshot.agent !== "idle") notify(deps.strings().routedQueue);
    }).catch(() => {
      if (currentEpoch === epoch) refused();
    });
  }

  /** Send one utterance: through the composer when it shows the idle
   *  conversation, straight to the pinned conversation otherwise. */
  function deliver(text: string, delivery: "normal" | "queue" | "interrupt"): void {
    sound("send");
    deps.haptic?.();
    set({ userText: text });
    // A queued message waits behind the running turn: that wait is not this
    // turn's latency, and its start much later is not acknowledged.
    if (delivery === "queue") latency.discard();
    sentAt = delivery === "queue" ? null : deps.now();
    const refused = (notice: string) => {
      latency.discard();
      sentAt = null;
      notify(notice);
    };
    // A reply still being spoken while the user talks is superseded by an
    // interrupting send; a queued message lets it finish.
    if (delivery === "interrupt") dropReply();
    // Confirm the composer still holds this run's words before closing them:
    // an unconsumed final would be queued as an insert for a later composer.
    if (streamToComposer && spanLive && dictate(text, false)) {
      dictate(text, true);
      spanLive = false;
      const submitted = deps.host.conversation.submitDraft?.(
        delivery === "normal" ? { delivery: "queue" } : { delivery: delivery === "queue" ? "queue" : "interrupt" },
      ) ?? false;
      if (submitted) {
        busy = true;
        expectConfirmation(text);
        return;
      }
      // The draft keeps the words; nothing is sent twice.
      refused(deps.strings().notSent);
      return;
    }
    releaseSpan();
    const target = targetSessionId;
    const send = deps.host.conversation.send;
    if (!target || !send) {
      refused(deps.strings().noComposer);
      return;
    }
    busy = true;
    const currentEpoch = epoch;
    void send(target, text, { delivery }).then((ok) => {
      if (currentEpoch !== epoch) return;
      if (!ok) refused(deps.strings().notSent);
      else if (delivery === "queue" && snapshot.agent !== "idle") notify(deps.strings().queued);
    }).catch(() => {
      if (currentEpoch === epoch) refused(deps.strings().notSent);
    });
  }

  function expectConfirmation(text: string): void {
    clearPending();
    pending = { text, at: deps.now() };
    const currentEpoch = epoch;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      if (currentEpoch !== epoch || !pending) return;
      pending = null;
      latency.discard();
      sentAt = null;
      notify(deps.strings().notSent);
    }, SEND_CONFIRM_MS);
  }

  async function runCommand(command: VoiceCommandId, rest: string): Promise<void> {
    const strings = deps.strings();
    deps.haptic?.();
    // Words still being decided were said first and keep their place: they
    // queue, as they would have, before the command acts.
    const earlier = deciding ? settle("queue", { quiet: true }) : null;
    // "Stop" never waits; what sends after those words waits until they left.
    if (earlier && (command === "sendNow" || (command === "send" && rest))) {
      const currentEpoch = epoch;
      await earlier;
      if (currentEpoch !== epoch) return;
    }
    switch (command) {
      case "cancel":
        discardSpan();
        notify(strings.cancelled);
        void listen();
        return;
      case "send":
        if (rest) deliver(rest, busy ? "queue" : "normal");
        else discardSpan();
        void listen();
        return;
      case "sendNow":
        if (rest) {
          deliver(rest, busy ? "interrupt" : "normal");
          void listen();
          return;
        }
        discardSpan();
        void listen();
        await sendQueued();
        return;
      case "stop":
        discardSpan();
        void listen();
        stopAgent();
        return;
      case "status":
        discardSpan();
        void listen();
        await readStatus();
        return;
    }
  }

  async function sendQueued(): Promise<void> {
    const strings = deps.strings();
    const target = targetSessionId;
    if (!target) {
      notify(strings.nothingQueued);
      return;
    }
    const currentEpoch = epoch;
    try {
      const sent = await deps.sendQueuedNow(target);
      if (currentEpoch !== epoch) return;
      if (!sent) {
        notify(strings.nothingQueued);
        return;
      }
      dropReply();
      sound("send");
      notify(strings.sentNow);
    } catch {
      if (currentEpoch === epoch) notify(strings.notSent);
    }
  }

  /** Stop the spoken reply and the rest of this turn's speech. */
  function dropReply(): void {
    // A request whose reading was cut off was not heard in full.
    if (approval?.state === "reading") approval.state = "unheard";
    speakTurn = false;
    held = [];
    idleTimer = clear(idleTimer);
    ackTimer = clear(ackTimer);
    output?.cancel();
    replyWaiting = 0;
    playing = null;
    narrator.dropPending();
    cancelNarrating();
    stopMonitor();
  }

  /** The user or the reply is about to speak: nothing waiting is said. */
  function dropAsides(): void {
    narrator.dropPending();
    cancelNarrating();
    output?.dropAsides();
  }

  function cancelNarrating(): void {
    narrating?.abort();
    narrating = null;
  }

  function stopAgent(): void {
    if (snapshot.phase === "off") return;
    const strings = deps.strings();
    // Words still being decided were said before the stop: they leave first.
    void settle("queue", { quiet: true });
    const wasSpeaking = speaking();
    dropReply();
    if (wasSpeaking) void listen();
    const target = targetSessionId;
    if (!target || (!busy && snapshot.agent === "idle")) {
      if (!wasSpeaking) notify(strings.nothingToStop);
      return;
    }
    sound("end");
    notify(strings.stopped);
    const currentEpoch = epoch;
    void deps.stopTurn(target).catch(() => {
      if (currentEpoch === epoch) notify(strings.stopFailed);
    });
  }

  /** Keep the server's "replies are heard" lease in step: held for the
   *  pinned conversation while replies are spoken, dropped otherwise. */
  function syncLive(): void {
    const on = snapshot.phase !== "off" && !silent();
    if (!on) {
      if (liveTimer) clearInterval(liveTimer);
      liveTimer = null;
      if (announced !== undefined) deps.announceLive?.({ sessionId: announced, live: false });
      announced = undefined;
      return;
    }
    // A New chat that got its conversation: the server moves the lease.
    announced = targetSessionId;
    deps.announceLive?.({ sessionId: announced, live: true });
    if (!deps.announceLive || liveTimer) return;
    liveTimer = setInterval(() => {
      if (announced !== undefined) deps.announceLive?.({ sessionId: announced, live: true });
    }, deps.liveRenewMs ?? 30_000);
  }

  /** Switching to silent drops the reply being spoken and gives the
   *  microphone back; switching to spoken takes the speaker and voices the
   *  next turn (one already running is not joined mid-sentence). */
  function applyFeedback(): void {
    if (snapshot.phase === "off" || silent() === silentNow) return;
    silentNow = silent();
    syncLive();
    if (silentNow) {
      const wasSpeaking = speaking();
      dropReply();
      if (wasSpeaking) void listen();
    } else {
      deps.claimSpeaker(deps.owner);
    }
  }

  /** Stop the speech and listen. `spoke`: the user's voice did it, so the
   *  turn has already begun. */
  function interrupt(spoke = false): void {
    if (!speaking()) return;
    if (playing === "aside" && replyWaiting === 0) {
      // Talking over a remark silences it; the reply to come is still spoken.
      idleTimer = clear(idleTimer);
      output?.cancel();
      playing = null;
      narrator.dropPending();
      stopMonitor();
    } else {
      dropReply();
    }
    void listen(spoke ? BARGE_PREROLL_MS : 0);
  }

  /** Reply words held while the user talked are spoken once they finish. */
  function flushHeld(): void {
    if (!held.length) return;
    const chunks = held;
    held = [];
    speak(chunks);
  }

  function speak(chunks: string[]): void {
    if (!chunks.length || !output) return;
    if (snapshot.phase === "hearing" || snapshot.phase === "sending") {
      // The user is mid-sentence: their words win, the reply waits.
      held.push(...chunks);
      return;
    }
    // The reply comes first: remarks still waiting are dropped.
    dropAsides();
    takeSpeaker();
    ackTimer = clear(ackTimer);
    replyBegun = true;
    latency.firstText();
    spoken += chunks.length;
    replyWaiting += chunks.length;
    for (const chunk of chunks) output.enqueue(chunk);
    if (snapshot.phase !== "paused") set({ phase: "speaking", error: null });
    startMonitor();
  }

  /** Nothing heard yet: close the microphone so it does not transcribe what
   *  is spoken. It reopens when the speech ends or pauses. */
  function takeSpeaker(): void {
    idleTimer = clear(idleTimer);
    if (LISTEN_PHASES.has(snapshot.phase) || snapshot.phase === "error") {
      cancelListener();
      releaseSpan();
      retryTimer = clear(retryTimer);
    }
  }

  /** Say the newest remark, unless the reply or the user has the floor. The
   *  one waiting before it is replaced: only fresh news is worth hearing. */
  function speakAside(cues: readonly NarrationCue[]): void {
    const cue = cues.at(-1);
    if (!cue || deps.now() - cue.at > ASIDE_FRESH_MS) return;
    sayAside(cue.text, cue.at + ASIDE_FRESH_MS);
  }

  /** One short remark beside the reply. Resolves false when it is not said. */
  function sayAside(text: string, expiresAt: number): boolean {
    if (!text || !output || !speakTurn || silent()) return false;
    if (snapshot.phase === "hearing" || snapshot.phase === "sending" || held.length) return false;
    if (replyWaiting > 0 || playing === "reply") return false;
    output.dropAsides();
    takeSpeaker();
    spoken++;
    output.enqueue(text, { kind: "aside", expiresAt });
    if (snapshot.phase !== "paused") set({ phase: "speaking", error: null });
    startMonitor();
    return true;
  }

  /** The agent's turn has started for words just spoken: if it stays silent
   *  for a moment, say so. Only ever after `turn/started` — the words were
   *  accepted — and never once the reply itself has begun. */
  function scheduleAcknowledgement(): void {
    ackTimer = clear(ackTimer);
    const at = sentAt;
    sentAt = null;
    if (at === null || deps.now() - at > ACK_WINDOW_MS) return;
    if (!deps.prefs().acknowledge || !speakTurn || silent()) return;
    const currentEpoch = epoch;
    ackTimer = setTimeout(() => {
      ackTimer = null;
      if (currentEpoch !== epoch || replyBegun || !busy) return;
      const phrases = deps.spokenPhrases().acknowledgements.split("|").map((phrase) => phrase.trim()).filter(Boolean);
      if (!phrases.length) return;
      // In turn rather than at random: the same words twice in a row sound canned.
      if (sayAside(phrases[acks % phrases.length]!, deps.now() + ACK_FRESH_MS)) acks++;
    }, ACK_DELAY_MS);
  }

  /** A remark worded by the small model when the person chose it; the
   *  phrases otherwise, and whenever the model is unavailable, limited or
   *  slow. Failures are never spoken: after two in a row the conversation
   *  keeps to phrases and says so once on screen. Urgent remarks (a failed
   *  step) and full thoughts (read as written) never wait for the model. */
  function narrate(cues: readonly NarrationCue[]): void {
    const cue = cues.at(-1);
    if (!cue || !speakTurn || silent()) return;
    const prefs = deps.prefs();
    const target = targetSessionId;
    const useModel = prefs.narrator === "model" && deps.narrate && !narratorOff && target && !cue.urgent
      && !(cue.kind === "thought" && prefs.thoughts === "full") && cue.toSeq > cue.fromSeq;
    if (!useModel) {
      speakAside([cue]);
      return;
    }
    cancelNarrating();
    const abort = new AbortController();
    narrating = abort;
    const currentEpoch = epoch;
    void deps.narrate!({
      sessionId: target,
      afterSeq: cue.fromSeq,
      uptoSeq: cue.toSeq,
      kind: cue.kind,
      lang: deps.spokenLang(),
    }, abort.signal).then((outcome) => {
      if (abort.signal.aborted || currentEpoch !== epoch) return;
      narrating = null;
      switch (outcome.kind) {
        case "text":
          narratorFailures = 0;
          speakAside([outcome.text ? { ...cue, text: outcome.text } : cue]);
          return;
        case "unconfigured":
          narratorOff = true;
          break;
        case "failed":
          if (++narratorFailures >= NARRATOR_FAILURES) {
            narratorOff = true;
            notify(deps.strings().narratorFellBack);
          }
          break;
        case "limited":
          break;
      }
      speakAside([cue]);
    });
  }

  /** Key-moment remarks are due when their grouping window closes. */
  function scheduleNarration(): void {
    narrationTimer = clear(narrationTimer);
    const at = narrator.nextDueAt();
    if (at === null) return;
    const currentEpoch = epoch;
    narrationTimer = setTimeout(() => {
      narrationTimer = null;
      if (currentEpoch !== epoch) return;
      narrate(narrator.due());
      scheduleNarration();
    }, Math.max(0, at - deps.now()));
  }

  const activity = (value: ReplyActivity) => {
    switch (value.kind) {
      case "thinking":
        busy = true;
        set({ agent: "working", tool: null, action: null });
        return;
      case "tool":
        busy = true;
        set({ agent: "working", tool: value.tool });
        return;
      case "needs-input":
        busy = true;
        set({ agent: "needs-input" });
        // Nothing is steered into a turn that waits for the person.
        void settle("queue");
        // What it asks is read from the event; nothing is read in silent mode.
        if (speakTurn && !silent()) readRequests();
        return;
      case "done":
        busy = false;
        // Requests do not outlive the turn that asked them.
        requests = [];
        approval = null;
        ackTimer = clear(ackTimer);
        set({ agent: "idle", tool: null, action: null });
        // There is no work left to correct: the words go as the next message.
        void settle("queue");
        if (value.reason === "error" && speakTurn && !silent()) speak([deps.strings().turnFailed]);
        output?.end();
        return;
    }
  };

  const onEvent = (event: TrackedEvent) => {
    if (snapshot.phase === "off") return;
    if (event.type === "user/message" || event.type === "queue/enqueued") {
      const data = event.data && typeof event.data === "object" ? event.data as { text?: unknown } : {};
      if (pending && typeof data.text === "string" && sameUtterance(pending.text, data.text)) {
        // A New chat learns its conversation from its first message.
        if (!targetSessionId) {
          targetSessionId = event.sessionId;
          set({ sessionId: targetSessionId });
          syncLive();
        }
        clearPending();
        if (event.type === "queue/enqueued" && event.sessionId === targetSessionId) notify(deps.strings().queued);
      }
      return;
    }
    if (!targetSessionId || event.sessionId !== targetSessionId) return;
    const request = classifyRequest(event.type, event.data);
    if (request && !requests.some((known) => known.requestId === request.requestId)) requests = [...requests, request];
    if (REQUEST_SETTLED.has(event.type)) {
      const data = event.data && typeof event.data === "object" ? event.data as { requestId?: unknown } : {};
      requests = requests.filter((known) => known.requestId !== data.requestId);
      if (approval?.requestId === data.requestId) approval = null;
    }
    // Work began here or elsewhere: standby gives the conversation back.
    if (snapshot.phase === "standby" && (event.type === "turn/started" || request)) wake("", true);
    if (event.type === "turn/started") {
      busy = true;
      tracker.reset();
      held = [];
      // Every turn that starts while voice mode is on is answered aloud; one
      // already running when it started is not (it would begin mid-sentence).
      speakTurn = !silent();
      replyBegun = false;
      latency.turnStarted();
      scheduleAcknowledgement();
    }
    if (REQUEST_SETTLED.has(event.type) && snapshot.agent === "needs-input" && !requests.length) set({ agent: "working" });
    const update = tracker.accept(event);
    if (speakTurn && !silent() && update.speak.length) speak(update.speak);
    if (update.activity) activity(update.activity);
    if ((event.type === "tool/call" || event.type === "tool/started") && deps.host.execution) {
      const data = event.data && typeof event.data === "object" ? event.data as { tool?: unknown; input?: unknown } : {};
      const input = data.input && typeof data.input === "object" && !Array.isArray(data.input)
        ? data.input as Record<string, unknown>
        : {};
      set({ action: actionPhrase(describe(typeof data.tool === "string" ? data.tool : "", input), deps.shownPhrases()) });
    }
    narrate(narrator.accept(event));
    scheduleNarration();
  };

  /** The reply finished or ran dry: give the microphone back. */
  const afterSpeech = () => {
    idleTimer = clear(idleTimer);
    stopMonitor();
    // The request was heard in full: an answer may begin from now on.
    if (approval?.state === "reading" && speaking()) {
      approval.state = "read";
      approval.readEnd = deps.now();
    }
    if (speaking()) void listen();
    else flushHeld();
  };

  const outputEvents: SpeechOutputEvents = {
    onSpeaking: (audible) => {
      if (audible && speaking()) startMonitor();
      if (!audible) setLevels({ output: 0 });
    },
    onClaimed: () => {
      // Someone else took the speaker (Read aloud on a message). Listening
      // now would transcribe it, so the microphone pauses until the user taps.
      if (approval?.state === "reading") approval.state = "unheard";
      speakTurn = false;
      held = [];
      replyWaiting = 0;
      playing = null;
      ackTimer = clear(ackTimer);
      narrator.dropPending();
      cancelNarrating();
      stopMonitor();
      cancelListener();
      releaseShared();
      releaseSpan();
      set({ phase: "paused", muted: true });
    },
    onLevel: (level) => setLevels({ output: level }),
    onChunk: (text, kind) => {
      playing = kind;
      if (kind === "reply") latency.audible();
      else latency.sound();
      if (kind === "reply") replyWaiting = Math.max(0, replyWaiting - 1);
      set({ assistantText: text });
      if (speaking()) startMonitor();
    },
    onIdle: () => {
      playing = null;
      // Between streamed sentences, or the agent went off to work: reopen the
      // microphone after a beat so the user can talk while it works. A new
      // sentence in the meantime keeps it closed.
      idleTimer = clear(idleTimer);
      if (!speaking()) return;
      const currentEpoch = epoch;
      const mark = spoken;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        if (currentEpoch === epoch && speaking() && spoken === mark) afterSpeech();
      }, SPEECH_IDLE_MS);
    },
    onDone: () => {
      playing = null;
      afterSpeech();
    },
  };

  const onVisible = (visible: boolean) => {
    if (!visible || snapshot.phase === "off") return;
    // Mobile browsers release the screen lock and often the recognizer while
    // hidden; take both back.
    if (!releaseWakeLock) acquireWakeLock();
    if (snapshot.phase === "error") {
      recover();
      return;
    }
    if (snapshot.phase === "standby" && !listener) void standbyListen();
    else if (LISTEN_PHASES.has(snapshot.phase) && !listener) void listen();
  };

  function acquireWakeLock(): void {
    const currentEpoch = epoch;
    void deps.wakeLock?.().then((release) => {
      if (currentEpoch !== epoch) release?.();
      else {
        releaseWakeLock?.();
        releaseWakeLock = release;
      }
    }).catch(() => {});
  }

  function start(): void {
    if (snapshot.phase !== "off") return;
    epoch++;
    // Inside the user's gesture: mobile WebKit unlocks audio only here.
    deps.primeOutput();
    deps.claimTab?.();
    deps.claimMicrophone(deps.owner);
    silentNow = silent();
    if (!silentNow) deps.claimSpeaker(deps.owner);
    routes = [];
    routeIndex = 0;
    retryDelay = RETRY_MIN_MS;
    targetSessionId = deps.host.store.getSnapshot().activeSessionId;
    const status = targetSessionId ? deps.host.sessions.get?.(targetSessionId)?.status : undefined;
    busy = !!status && BUSY_STATUSES.has(status);
    speakTurn = false;
    held = [];
    clearPending();
    tracker.reset();
    narrator.reset();
    replyWaiting = 0;
    playing = null;
    narratorFailures = 0;
    narratorOff = false;
    askedAt = Number.NEGATIVE_INFINITY;
    routerFailures = 0;
    routerOff = false;
    sentAt = null;
    replyBegun = false;
    requests = [];
    approval = null;
    utteranceAt = null;
    latency.discard();
    set({
      ...OFF,
      phase: "starting",
      immersive: snapshot.immersive,
      sessionId: targetSessionId,
      routing: !!deps.routeUtterance,
      agent: busy ? (status === "waiting" ? "needs-input" : "working") : "idle",
    });
    output = deps.createOutput(deps.outputSettings, outputEvents);
    unsubscribers = [
      deps.host.sessions.subscribeEvents(onEvent),
      // Another microphone owner (the dictation mic) taking over pauses us.
      deps.onMicrophoneClaimed((owner) => {
        if (owner === deps.owner || snapshot.phase === "off") return;
        stopMonitor();
        releaseShared();
        standbyCap = clear(standbyCap);
        if (LISTEN_PHASES.has(snapshot.phase) || snapshot.phase === "error" || snapshot.phase === "standby") {
          cancelListener();
          releaseSpan();
          retryTimer = clear(retryTimer);
          set({ phase: "paused", muted: true, error: null, standby: null });
        } else {
          set({ muted: true });
        }
      }),
      // Starting voice mode in another tab ends it here: one microphone,
      // one conversation.
      deps.onTabClaimed?.(() => {
        if (snapshot.phase !== "off") stop();
      }) ?? (() => {}),
      deps.onVisibilityChange?.(onVisible) ?? (() => {}),
    ];
    deps.host.navigation.setActiveView("session");
    syncLive();
    sound("start");
    acquireWakeLock();
    recover();
  }

  function stop(): void {
    if (snapshot.phase === "off") return;
    // Ending the conversation never loses words already said.
    void settle("queue", { quiet: true });
    epoch++;
    cancelListener();
    releaseSpan();
    runId = "";
    stopMonitor();
    releaseShared();
    output?.dispose();
    output = null;
    for (const off of unsubscribers) off();
    unsubscribers = [];
    releaseWakeLock?.();
    releaseWakeLock = null;
    clearPending();
    retryTimer = clear(retryTimer);
    idleTimer = clear(idleTimer);
    noticeTimer = clear(noticeTimer);
    narrationTimer = clear(narrationTimer);
    ackTimer = clear(ackTimer);
    standbyTimer = clear(standbyTimer);
    standbyCap = clear(standbyCap);
    briefing?.abort();
    briefing = null;
    requests = [];
    approval = null;
    sentAt = null;
    latency.discard();
    cancelNarrating();
    narrator.reset();
    replyWaiting = 0;
    playing = null;
    targetSessionId = null;
    busy = false;
    held = [];
    sound("end");
    setLevels({ input: 0, output: 0 });
    set({ ...OFF, immersive: snapshot.immersive });
    syncLive();
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getLevels: () => levels,
    subscribeLevels(listener) {
      levelListeners.add(listener);
      return () => { levelListeners.delete(listener); };
    },
    getLatency: () => latency.recent(),
    subscribeLatency(listener) {
      latencyListeners.add(listener);
      return () => { latencyListeners.delete(listener); };
    },
    start,
    stop,
    toggle() {
      if (snapshot.phase === "off") start();
      // The voice button wakes standby; End and Escape end the conversation.
      else if (snapshot.phase === "standby") wake();
      else stop();
    },
    primary() {
      switch (snapshot.phase) {
        case "off":
          start();
          return;
        case "listening":
        case "hearing":
          void commit(0);
          return;
        case "speaking":
          interrupt();
          return;
        case "paused":
          set({ muted: false });
          void listen();
          return;
        case "error":
          retryDelay = RETRY_MIN_MS;
          recover();
          return;
        case "standby":
          wake();
          return;
        case "sending":
        case "starting":
          return;
      }
    },
    stopAgent,
    toggleMute() {
      if (snapshot.phase === "off") return;
      const muted = !snapshot.muted;
      set({ muted });
      if (muted) {
        stopMonitor();
        // Muted means the microphone is closed, not merely unused.
        releaseShared();
        standbyCap = clear(standbyCap);
        if (LISTEN_PHASES.has(snapshot.phase) || snapshot.phase === "error" || snapshot.phase === "standby") {
          cancelListener();
          releaseSpan();
          retryTimer = clear(retryTimer);
          set({ phase: "paused", error: null, standby: null });
        }
        return;
      }
      if (snapshot.phase === "paused") void listen();
      else startMonitor();
    },
    setImmersive(immersive) {
      set({ immersive });
    },
    applyFeedback,
    refreshRoutes,
    notice: notify,
    dispose() {
      stop();
      listeners.clear();
      levelListeners.clear();
      latencyListeners.clear();
    },
  };
}
