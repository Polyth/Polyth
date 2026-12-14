// The first screen of Settings → Voice: who hears the person, who answers, the
// person's own preferences under each, and a way to try it. Before anything
// works it offers setup instead.

import { useId, useState, type ComponentType, type ReactNode } from "react";
import type { UiSlot } from "@polyth/contracts";
import type { VoiceGuideView, VoiceNeeds } from "../src/browser.ts";
import { usageText, vendorOf } from "./voiceDetails.ts";
import { healthOf } from "./voiceHealth.ts";
import { checkVoiceRole } from "./voiceGuideClient.ts";
import { OfferHead, useVoiceUsage } from "./voiceGlyphs.tsx";
import { betterChoice, planVoice } from "./voiceGuideClient.ts";
import { takeOffer, type VoiceGuideState } from "./voiceGuideState.ts";
import { findOffer, joinFacts, languageName, relativeDay, sentence } from "./voiceFacts.ts";
import { listeningSummary, speakingSummary, type RoleSummary } from "./voiceRoles.ts";
import {
  LongRepliesRow, MoreLink, RoleLine, SpeedRow, ValueButton, ViewHeading, WhileTalkingRow,
} from "./voiceParts.tsx";
import type { VoiceRoute, VoiceSection } from "./voiceRoute.ts";
import { useVoiceTry } from "./VoiceTryOut.tsx";
import { RecordingWave } from "./recordingWave.tsx";
import { Thread } from "./voiceStation.tsx";
import { setVoicePrefs, stopSpeaking, useVoicePrefs } from "./voice.tsx";
import { ErrorState, Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, MicIcon, Progress, SpeakerIcon, StopIcon } from "../../../apps/web/src/components/ui/index.ts";

export const VOICE_SECTIONS_SLOT = "settings.voice.sections" satisfies UiSlot;

export type SlotComponent = ComponentType<{ slot: UiSlot; context?: Record<string, unknown> }>;

export interface VoiceViewProps {
  guide: VoiceGuideState;
  needs: VoiceNeeds;
  go: (route: VoiceRoute) => void;
  sections: readonly VoiceSection[];
  Slot: SlotComponent | undefined;
  focus: boolean;
  /** The server's engine is browser recognition. */
  browserEngine: boolean;
}

/** Another package's line for each of its parts of this destination. */
export function SectionLines({ sections, Slot, go }: Pick<VoiceViewProps, "sections" | "Slot" | "go">) {
  if (!Slot || sections.length === 0) return null;
  return (
    <>
      {sections.map((section) => (
        <div className="vp-contributed" key={section.id}>
          <Slot slot={VOICE_SECTIONS_SLOT} context={{ part: "line", sectionId: section.id, open: () => go({ view: "section", id: section.id }) }} />
        </div>
      ))}
    </>
  );
}

function languagesValue(needs: VoiceNeeds): string {
  return [...needs.languages.map(languageName), ...(needs.mixed ? [tr("voicepage.line.mixed")] : [])].join(", ");
}

/** The settings that are the person's own, editable on every device: one line
 *  each, the name left and the value right. */
function PersonalLines({ needs, go, browserEngine, part, afterStop = false }: Pick<VoiceViewProps, "needs" | "go" | "browserEngine"> & { part: "listening" | "voice"; afterStop?: boolean }) {
  if (part === "voice") {
    return (
      <div className="vp-rows">
        <SpeedRow />
        <LongRepliesRow />
      </div>
    );
  }
  const label = tr("voicepage.line.languages");
  return (
    <div className="vp-rows">
      <Row label={label} itemId="voice.languages">
        <ValueButton label={label} value={languagesValue(needs)} onClick={() => go({ view: "languages" })} />
      </Row>
      <WhileTalkingRow browserEngine={browserEngine} afterStop={afterStop} />
    </div>
  );
}

export function Freshness({ guide }: { guide: VoiceGuideState }) {
  const view = guide.view;
  if (!view) return null;
  // Revision 0 is the server's empty stand-in (no list shipped or fetched):
  // its 1970 date is not a real update.
  const when = view.catalog.revision > 0 ? relativeDay(view.catalog.updated) : null;
  return (
    <span className="vp-fresh">
      {when && <span className="vp-meta">{tr("voicepage.fresh.updated", { when })}</span>}
      {guide.configurable && (
        <Button variant="ghost" size="sm" busy={guide.refreshing} onClick={() => void guide.refresh()}>{tr("voicepage.fresh.refresh")}</Button>
      )}
      {guide.refreshError && <span className="vp-role-error" role="alert">{tr("voicepage.fresh.failed")}</span>}
    </span>
  );
}

function SummaryLine({ onRetry, role, kicker, icon, summary, note, configurable, onOpen, view, mine, deviceListening, trace, aside, lit, rows }: {
  role: "listening" | "voice";
  view: VoiceGuideView | null;
  mine: readonly string[];
  deviceListening?: "device" | "cloud" | "none";
  kicker: string;
  icon: typeof MicIcon;
  summary: RoleSummary;
  note?: ReactNode;
  configurable: boolean;
  onOpen: () => void;
  /** While a try-out runs, what happened here replaces the usual lines. */
  trace?: ReactNode;
  aside?: ReactNode;
  lit?: boolean;
  rows: ReactNode;
  /** Runs the free check again (the engine could not be reached). */
  onRetry: () => Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  const factsId = useId();
  const offer = summary.offer;
  const vendor = offer && view ? vendorOf(offer, view) : undefined;
  const usageVendor = configurable && vendor?.usage ? offer?.vendorId : undefined;
  // What is left of the allowance of the engine in use, where its vendor tells.
  const allowance = usageText(useVoiceUsage(usageVendor, true));
  const needsMore = summary.wantsKey || summary.wantsRegion;
  const changeLabel = tr("voicepage.role.changeLabel", { role: kicker, pick: summary.title });
  const name = offer && view ? (
    <OfferHead offer={offer} steps={summary.steps} mine={mine} {...(deviceListening ? { deviceListening } : {})}
      facts={summary.facts} factsId={factsId} glyphRow={false} {...(usageVendor ? { usageVendor } : {})} />
  ) : undefined;
  const calm = [...(allowance ? [allowance] : []), ...summary.calm.slice(0, 1)];
  return (
    <RoleLine
      role={role}
      icon={icon}
      kicker={kicker}
      title={trace ? "" : summary.title}
      {...(aside ? { aside } : {})}
      {...(lit ? { lit } : {})}
      {...(trace ? {} : {
        ...(name ? { head: name } : {}),
        facts: offer ? sentence(summary.ok) : summary.facts,
        factsId: offer ? undefined : factsId,
        calm,
        ...(note ? { note } : {}),
        ...(summary.state ? { state: summary.state } : {}),
        ...(summary.progress ? { progress: summary.progress } : {}),
      })}
      trailing={configurable ? (
        <Button variant="ghost" size="sm" aria-label={changeLabel} aria-describedby={factsId} onClick={onOpen}>
          {tr("voicepage.role.change")}
        </Button>
      ) : <span className="vp-meta">{tr("voicepage.setOnComputer")}</span>}
    >
      {trace ?? (
        <>
          {configurable && summary.issue === "unreachable" && (
            <span className="vp-st-do">
              <Button variant="primary" size="sm" busy={checking}
                onClick={() => { setChecking(true); void onRetry().finally(() => setChecking(false)); }}>
                {tr("voicepage.progress.retry")}
              </Button>
            </span>
          )}
          {configurable && needsMore && (
            <span className="vp-st-do">
              <Button variant="primary" size="sm" onClick={onOpen}>
                {tr(summary.wantsKey ? "voicepage.role.addKey" : "voicepage.role.addRegion")}
              </Button>
            </span>
          )}
          {rows}
        </>
      )}
    </RoleLine>
  );
}

function FirstRun({ guide, needs, go, focus, ...rest }: VoiceViewProps) {
  const view = guide.view!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const configurable = guide.configurable === true;
  const device = planVoice(view, needs, guide.device).listen.find((pick) => pick.offer.id === "listen.browser");

  const takeDevice = async () => {
    if (!device) return;
    setBusy(true);
    setError("");
    try {
      const next = await takeOffer({ offer: device.offer, languages: needs.languages, mainLanguage: needs.languages[0] });
      setVoicePrefs({ guideRevision: view.catalog.revision });
      guide.adopt(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="vp-stack" data-voice-view="first-run">
      <ViewHeading title={tr("voicepage.setup.title")} focus={focus} />
      <p className="vp-text">{tr(configurable ? "voicepage.setup.intro" : "voicepage.setup.onComputer")}</p>
      {configurable && (
        <div className="vp-actions">
          <Button variant="primary" onClick={() => go({ view: "setup" })}>{tr("voicepage.setup.start")}</Button>
          {device && (
            <button type="button" className="vp-link" disabled={busy} aria-busy={busy || undefined} onClick={() => void takeDevice()}>
              {tr("voicepage.setup.later")}
            </button>
          )}
        </div>
      )}
      {error && <p className="vp-role-error" role="alert">{error}</p>}
      {!configurable && (
        <>
          <PersonalLines part="listening" needs={needs} go={go} browserEngine={rest.browserEngine} />
          <MoreLink label={tr("voicepage.more.listening")} onClick={() => go({ view: "listening" })} />
          <PersonalLines part="voice" needs={needs} go={go} browserEngine={rest.browserEngine} />
          <MoreLink label={tr("voicepage.more.voice")} onClick={() => go({ view: "voice" })} />
        </>
      )}
      <SectionLines sections={rest.sections} Slot={rest.Slot} go={go} />
      <div className="vp-foot">
        {configurable
          ? <MoreLink label={tr("voicepage.engines.expert")} onClick={() => go({ view: "engines", tab: "listening" })} />
          : null}
        <Freshness guide={guide} />
      </div>
    </div>
  );
}

const clock = (seconds: number): string => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;

export default function VoiceLanding(props: VoiceViewProps) {
  const { guide, needs, go, browserEngine } = props;
  const prefs = useVoicePrefs();
  const view = guide.view;
  const listening = view ? listeningSummary(view, needs, guide.device) : null;
  // One run at a time: the press on Try is the intent to speak.
  const run = useVoiceTry({
    ...(listening ? { engine: listening.title } : {}),
    ...(listening?.offer ? { engineWhere: placeShort(listening.offer.placement) } : {}),
  });

  if (!view || !listening) {
    return (
      <div className="vp-stack" data-voice-view="landing">
        <ErrorState compact title={tr("voicepage.unavailable")} error={guide.error} onRetry={guide.reload} />
        <PersonalLines part="listening" needs={needs} go={go} browserEngine={browserEngine} />
        <MoreLink label={tr("voicepage.more.listening")} onClick={() => go({ view: "listening" })} />
        <PersonalLines part="voice" needs={needs} go={go} browserEngine={browserEngine} />
        <MoreLink label={tr("voicepage.more.voice")} onClick={() => go({ view: "voice" })} />
        <SectionLines sections={props.sections} Slot={props.Slot} go={go} />
        {guide.configurable && <MoreLink label={tr("voicepage.engines.title")} onClick={() => go({ view: "engines", tab: "listening" })} />}
      </div>
    );
  }
  if (isFirstRun(view, prefs)) return <FirstRun {...props} />;

  const configurable = guide.configurable === true;
  const speaking = speakingSummary(view, needs, prefs);
  // One calm note when a newer list recommends something else.
  const better = configurable
    ? betterChoice(view, planVoice(view, needs, guide.device), prefs, needs.languages[0])
    : {};
  const betterRole = better.listen ? "listening" as const : better.speak ? "voice" as const : null;
  const betterPick = better.listen ?? better.speak;
  const note = betterRole && betterPick ? (
    <>
      {tr(betterRole === "listening" ? "voicepage.better.listen" : "voicepage.better.speak", { name: findOffer(view.catalog, betterPick.offer.id)?.label ?? betterPick.offer.label })}
      {" · "}
      <button type="button" className="vp-link vp-link--meta" onClick={() => go({ view: betterRole })}>{tr("voicepage.better.review")}</button>
    </>
  ) : null;

  const retry = (role: "listen" | "speak") => async () => {
    try { guide.adopt(await checkVoiceRole(role)); } catch { guide.reload(); }
  };
  // Never "ready" for an engine that cannot run now.
  const ready = view.selection.listenReady && !listening.state && !speaking.state;
  const tracing = run.started;
  const failed = (at: "listening" | "voice") => (run.error?.at === at ? tr("voicepage.try.failed", { error: run.error.text }) : undefined);
  const heard = tracing && (run.text || run.listening);
  const youLine = run.phase === "starting" ? tr("voice.startingMicrophone")
    : run.phase === "finishing" ? tr("voice.transcribing")
    : run.phase === "listening" ? tr("voice.listening")
    : run.text ? tr(run.reading ? "voicepage.try.heardReading" : "voicepage.try.heard", { time: clock(run.seconds) })
    : tr("voicepage.try.nothing");

  const listeningTrace = tracing ? (
    <>
      {heard ? <p className="vp-heard" aria-live="polite">{run.text ? `\u201c${run.text}\u201d` : tr("voicepage.try.placeholder")}</p> : null}
      {failed("listening") && <span className="vp-role-error" role="alert">{failed("listening")}</span>}
      {failed("listening") && listening.state && <span className="vp-role-state">{listening.state}</span>}
      {!run.listening && run.phase !== "finishing" && (
        <span className="vp-role-facts">
          {tr("voicepage.try.wrongLead")}{" "}
          <button type="button" className="vp-inline-link" onClick={() => go({ view: "listening" })}>{tr("voicepage.try.wrong")}</button>
        </span>
      )}
    </>
  ) : undefined;
  const voiceTrace = tracing ? (
    <>
      {run.reading && <Progress className="vp-role-progress" label={tr("voicepage.try.reading")} indeterminate value={0} />}
      {run.reading && <span className="vp-role-facts">{tr("voicepage.try.reading")}</span>}
      {failed("voice") && <span className="vp-role-error" role="alert">{failed("voice")}</span>}
      {failed("voice") && speaking.state && <span className="vp-role-state">{speaking.state}</span>}
    </>
  ) : undefined;
  const aside = tracing && (run.text || run.listening) ? joinFacts([listening.title, clock(run.seconds)]) : undefined;

  return (
    <div className="vp-stack" data-voice-view="landing">
      <div ref={run.region} {...(tracing ? { "data-voice-try": "" } : {})}>
        <Thread>
          <RoleLine
            role="you"
            mark="dot"
            title={tr("voicepage.you.title")}
            action
            lit={run.listening}
            trailing={run.listening || run.reading ? (
              <Button iconStart={StopIcon} onClick={run.listening ? run.stop : stopSpeaking}>{tr("voicepage.try.stopShort")}</Button>
            ) : (
              <Button iconStart={MicIcon} disabled={!ready && !view.selection.listenReady} busy={run.phase === "finishing"} onClick={run.start}>
                {tr(tracing ? "voicepage.try.again" : "voicepage.try.button")}
              </Button>
            )}
          >
            {tracing ? (
              <span className="vp-role-facts vp-you-line" role="status">
                {run.waving ? <span className="vp-wave"><RecordingWave history={run.wave} still={!run.motion} /></span> : null}
                {youLine}
              </span>
            ) : (
              <span className="vp-role-facts">{tr(ready ? "voicepage.you.ready" : "voicepage.you.notReady")}</span>
            )}
            {tracing && !run.listening && !run.reading && (
              <button type="button" className="vp-inline-link vp-you-done" onClick={run.reset}>{tr("voicepage.try.done")}</button>
            )}
          </RoleLine>
          <SummaryLine onRetry={retry("listen")} role="listening" kicker={tr("voicepage.role.listening")} icon={MicIcon} summary={listening}
            view={view} mine={needs.languages} deviceListening={guide.device.deviceListening}
            note={betterRole === "listening" ? note : null} configurable={configurable} onOpen={() => go({ view: "listening" })}
            {...(listeningTrace ? { trace: listeningTrace } : {})} {...(aside ? { aside } : {})}
            lit={run.phase === "finishing" || run.reading}
            rows={(
              <>
                <PersonalLines part="listening" needs={needs} go={go} browserEngine={browserEngine} afterStop={healthOf(view).listenLive === false} />
                {!configurable && <MoreLink label={tr("voicepage.more.listening")} onClick={() => go({ view: "listening" })} />}
              </>
            )} />
          <SummaryLine onRetry={retry("speak")} role="voice" kicker={tr("voicepage.role.voice")} icon={SpeakerIcon} summary={speaking}
            view={view} mine={needs.languages}
            note={betterRole === "voice" ? note : null} configurable={configurable} onOpen={() => go({ view: "voice" })}
            {...(voiceTrace ? { trace: voiceTrace } : {})} {...(tracing ? { aside: speaking.title } : {})}
            rows={(
              <>
                <PersonalLines part="voice" needs={needs} go={go} browserEngine={browserEngine} />
                {!configurable && <MoreLink label={tr("voicepage.more.voice")} onClick={() => go({ view: "voice" })} />}
              </>
            )} />
          <SectionLines sections={props.sections} Slot={props.Slot} go={go} />
        </Thread>
      </div>
      <div className="vp-foot">
        {configurable
          ? <MoreLink label={tr("voicepage.engines.title")} onClick={() => go({ view: "engines", tab: "listening" })} />
          : null}
        <Freshness guide={guide} />
      </div>
    </div>
  );
}

export const placeShort = (placement: "device" | "computer" | "cloud"): string =>
  tr(placement === "computer" ? "voicepage.where.computer" : placement === "device" ? "voicepage.where.device" : "voicepage.where.online");

function isFirstRun(view: { selection: { listenReady: boolean } }, prefs: { guideRevision?: number }): boolean {
  return !view.selection.listenReady && prefs.guideRevision === undefined;
}
