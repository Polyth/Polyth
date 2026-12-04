// A real recognition run outside the composer (the page draws it on the
// thread; this holds the run): the same route the mic would
// take (the server's engine, a direct provider, or this device's recognizer),
// with the words shown here and kept nowhere. Nothing is faked: a route that
// cannot run says why.

import { useEffect, useRef, useState, type RefObject } from "react";
import {
  claimMicrophone,
  MICROPHONE_CLAIM_EVENT,
  mergeTranscript,
  providerCapabilities,
  recognitionCtor,
  type DictationProcessingPolicy,
  type DictationProviderId,
  type DictationTransport,
  type SpeechRecognitionLike,
} from "../src/browser.ts";
import { api } from "@polyth/session/web-api";
import { startStreamingDictation, type StreamingDictation } from "./dictationClient.ts";
import { canStartDirectProvider, startDirectProvider } from "./directProviders.ts";
import { useWaveMotion, WaveHistory, waveLevel } from "./recordingWave.tsx";
import { getVoicePrefs, speak, stopSpeaking, useSpeechPlayback } from "./voice.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

export type Phase = "idle" | "starting" | "listening" | "finishing";

interface Selection {
  provider?: DictationProviderId;
  transport?: DictationTransport;
  model?: string;
  language?: string;
  processingPolicy?: DictationProcessingPolicy;
}

const OWNER = "dictation-try";

export const TRY_KEY = "voice.try";

export interface VoiceTry {
  phase: Phase;
  /** Recognition is running (or starting): the one button stops it. */
  listening: boolean;
  /** Something was tried on this page: the stations show its trace. */
  started: boolean;
  text: string;
  /** How long the run lasted, in whole seconds (live while it runs). */
  seconds: number;
  /** The recognizer that actually took this run. */
  heardBy: string;
  /** Which station failed, and in plain words. */
  error: { at: "listening" | "voice"; text: string } | null;
  /** The heard text is being read back with the current voice. */
  reading: boolean;
  motion: boolean;
  wave: WaveHistory;
  /** Whether the stream (not the device recognizer) feeds the wave. */
  waving: boolean;
  region: RefObject<HTMLDivElement | null>;
  start(): void;
  stop(): void;
  /** Leave the trace: the stations show their usual lines again. */
  reset(): void;
}

export function useVoiceTry({ engine, engineWhere }: {
  /** The engine in use, as the page names it. */
  engine?: string;
  /** Where it runs, in the page's words. */
  engineWhere?: string;
}): VoiceTry {
  const [phase, setPhase] = useState<Phase>("idle");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  /** The recognizer that actually took this run. */
  const [heardBy, setHeardBy] = useState("");
  const [started, setStarted] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [failedAt, setFailedAt] = useState<"listening" | "voice">("listening");
  const textRef = useRef("");
  const startedAt = useRef(0);
  const motion = useWaveMotion();
  const wave = useRef(new WaveHistory());
  const stream = useRef<StreamingDictation | null>(null);
  const recognition = useRef<SpeechRecognitionLike | null>(null);
  const generation = useRef(0);
  const region = useRef<HTMLDivElement | null>(null);
  const playback = useSpeechPlayback();
  const speaking = playback.phase === "loading" || playback.phase === "playing";
  const reading = speaking && playback.key === TRY_KEY;
  const playbackError = playback.phase === "error" && playback.key === TRY_KEY ? playback.error : "";

  const cancel = () => {
    generation.current++;
    const active = recognition.current;
    recognition.current = null;
    try { active?.abort(); } catch { /* already ended */ }
    stream.current?.cancel();
    stream.current = null;
  };

  const setHeard = (next: string) => { textRef.current = next; setText(next); };

  /** The run ended by itself or by Stop: read what was heard with the voice. */
  const finish = () => {
    setSeconds(Math.max(0, Math.round((Date.now() - startedAt.current) / 1000)));
    setPhase("idle");
    if (textRef.current.trim()) speak(textRef.current, TRY_KEY);
  };

  const fail = (cause: unknown) => {
    cancel();
    setFailedAt("listening");
    const message = cause instanceof Error ? cause.message : String(cause);
    setError(message.length > 160 ? `${message.slice(0, 157)}…` : message);
    setPhase("idle");
  };

  const startBrowser = (run: number, language: string) => {
    const Ctor = recognitionCtor(window);
    if (!Ctor) {
      fail(tr("voicepage.try.noRecognizer"));
      return;
    }
    const rec = new Ctor();
    rec.lang = language === "auto" ? navigator.language : language;
    rec.continuous = true;
    rec.interimResults = true;
    let settled = "";
    rec.onresult = (event) => {
      if (generation.current !== run) return;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]!;
        if (result.isFinal) settled = mergeTranscript(settled, result[0].transcript);
        else interim = mergeTranscript(interim, result[0].transcript);
      }
      setHeard(mergeTranscript(settled, interim));
    };
    rec.onerror = (event) => { if (generation.current === run) fail(event.error ?? tr("voicepage.try.noRecognizer")); };
    rec.onend = () => {
      if (generation.current !== run) return;
      recognition.current = null;
      finish();
    };
    recognition.current = rec;
    setHeardBy(tr("voicepage.try.heardByDevice"));
    try {
      rec.start();
      setPhase("listening");
    } catch (cause) {
      fail(cause);
    }
  };

  const start = async () => {
    claimMicrophone(OWNER);
    stopSpeaking();
    cancel();
    const run = ++generation.current;
    wave.current = new WaveHistory();
    startedAt.current = Date.now();
    setStarted(true);
    setSeconds(0);
    setHeard("");
    setError("");
    setHeardBy("");
    setPhase("starting");
    try {
      // The server's own choice decides the route, as it does for the mic.
      const capability = await api.dictationCapability().catch(() => null) as { selection?: Selection } | null;
      if (generation.current !== run) return;
      const prefs = getVoicePrefs();
      const selection = capability?.selection;
      const provider = selection?.provider ?? prefs.dictationProvider;
      const language = selection?.language || prefs.lang || "auto";
      if (provider === "web-speech") {
        startBrowser(run, language);
        return;
      }
      const policy = selection?.processingPolicy ?? prefs.processingPolicy;
      const transport = selection?.transport ?? prefs.dictationTransport;
      const info = providerCapabilities(provider);
      const direct = (policy === "prefer-cloud" || policy === "browser-fallback")
        && info?.ephemeralClientAuth === true
        && info.transports.includes("direct-browser")
        && canStartDirectProvider(provider)
        && (transport === "auto" || transport === "direct-browser");
      const options = {
        language,
        onPartial: (next: string) => { if (generation.current === run) setHeard(next); },
        onLevel: (rms: number) => { if (generation.current === run) wave.current.push(waveLevel(rms)); },
        onError: (cause: unknown) => { if (generation.current === run) fail(cause); },
      };
      let opened: StreamingDictation;
      if (direct) {
        try {
          opened = await startDirectProvider({ provider, model: selection?.model || prefs.dictationModel, ...options });
        } catch (cause) {
          if (transport !== "auto") throw cause;
          opened = await startStreamingDictation(options);
        }
      } else {
        opened = await startStreamingDictation(options);
      }
      if (generation.current !== run) {
        opened.cancel();
        return;
      }
      stream.current = opened;
      setHeardBy(engine ? tr("voicepage.try.heardBy", { engine, where: engineWhere ?? "" }).trim() : "");
      setPhase("listening");
    } catch (cause) {
      if (generation.current === run) fail(cause);
    }
  };

  const stop = async () => {
    if (recognition.current) {
      recognition.current.stop();
      return;
    }
    const active = stream.current;
    if (!active) {
      cancel();
      setPhase("idle");
      return;
    }
    const run = generation.current;
    setPhase("finishing");
    try {
      const final = await active.stop();
      if (generation.current !== run) return;
      stream.current = null;
      if (final) setHeard(final);
      finish();
    } catch (cause) {
      if (generation.current === run) fail(cause);
    }
  };

  const live = useRef({ stop, cancel });
  live.current = { stop, cancel };
  useEffect(() => () => live.current.cancel(), []);

  // The composer's mic or voice mode took the microphone.
  useEffect(() => {
    const claimed = (event: Event) => {
      if ((event as CustomEvent<{ owner?: string }>).detail?.owner === OWNER) return;
      if (recognition.current || stream.current) void live.current.stop();
    };
    window.addEventListener(MICROPHONE_CLAIM_EVENT, claimed);
    return () => window.removeEventListener(MICROPHONE_CLAIM_EVENT, claimed);
  }, []);

  // Escape ends the run before it can close Settings.
  const listening = phase === "listening" || phase === "starting";
  useEffect(() => {
    const element = region.current;
    if (!element || !listening) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      void live.current.stop();
    };
    element.addEventListener("keydown", escape);
    return () => element.removeEventListener("keydown", escape);
  }, [listening]);

  const [, tick] = useState(0);
  useEffect(() => {
    if (!listening) return undefined;
    const timer = setInterval(() => tick((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [listening]);
  const elapsed = listening ? Math.max(0, Math.round((Date.now() - startedAt.current) / 1000)) : seconds;

  return {
    phase, listening, started, text, seconds: elapsed, heardBy,
    error: error ? { at: failedAt, text: error } : playbackError ? { at: "voice", text: playbackError } : null,
    reading, motion, wave: wave.current, waving: phase === "listening" && !recognition.current,
    region,
    start: () => { void start(); },
    stop: () => { void stop(); },
    reset: () => { cancel(); stopSpeaking(); setHeard(""); setError(""); setStarted(false); setPhase("idle"); },
  };
}
