// The first screen of Settings → Voice: who hears the person, who answers, the
// person's own preferences under each, and a way to try it. Before anything
// works it offers setup instead.

import { useId, useState, type ComponentType, type ReactNode } from "react";
import type { UiSlot } from "@polyth/contracts";
import type { VoiceGuideView, VoiceNeeds } from "../src/browser.ts";
import { usageText, vendorOf } from "./voiceDetails.ts";
import { OfferHead, useVoiceUsage } from "./voiceGlyphs.tsx";
import { betterChoice, planVoice } from "./voiceGuideClient.ts";
import { takeOffer, type VoiceGuideState } from "./voiceGuideState.ts";
import { findOffer, joinFacts, languageName, relativeDay, sentence } from "./voiceFacts.ts";
import { listeningSummary, speakingSummary, type RoleSummary } from "./voiceRoles.ts";
import {
  LongRepliesRow, MoreLink, RoleLine, SpeedRow, ValueButton, ViewHeading, WhileTalkingRow,
} from "./voiceParts.tsx";
import type { VoiceRoute, VoiceSection } from "./voiceRoute.ts";
import VoiceTryOut from "./VoiceTryOut.tsx";
import { setVoicePrefs, useVoicePrefs } from "./voice.tsx";
import { ErrorState, Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { Button, MicIcon, SpeakerIcon } from "../../../apps/web/src/components/ui/index.ts";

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

export function languagesValue(needs: VoiceNeeds): string {
  return joinFacts([needs.languages.map(languageName).join(", "), needs.mixed && tr("voicepage.line.mixed")]);
}

/** The settings that are the person's own, editable on every device. */
export function PersonalLines({ needs, go, browserEngine, part }: Pick<VoiceViewProps, "needs" | "go" | "browserEngine"> & { part: "listening" | "voice" }) {
  if (part === "voice") {
    return (
      <div className="vp-lines">
        <SpeedRow />
        <LongRepliesRow />
      </div>
    );
  }
  const label = tr("voicepage.line.languages");
  return (
    <div className="vp-lines">
      <Row label={label} itemId="voice.languages">
        <ValueButton label={label} value={languagesValue(needs)} onClick={() => go({ view: "languages" })} />
      </Row>
      <WhileTalkingRow browserEngine={browserEngine} />
    </div>
  );
}

export function Freshness({ guide }: { guide: VoiceGuideState }) {
  const view = guide.view;
  if (!view) return null;
  const when = relativeDay(view.catalog.updated);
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

function SummaryLine({ role, kicker, icon, summary, note, configurable, onOpen, view, mine, deviceListening }: {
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
}) {
  const factsId = useId();
  const offer = summary.offer;
  const vendor = offer && view ? vendorOf(offer, view) : undefined;
  const usageVendor = configurable && vendor?.usage ? offer?.vendorId : undefined;
  // What is left of the allowance of the engine in use, where its vendor tells.
  const allowance = usageText(useVoiceUsage(usageVendor, true));
  return (
    <RoleLine
      role={role}
      icon={icon}
      kicker={kicker}
      title={summary.title}
      {...(offer ? {
        head: (
          <OfferHead offer={offer} steps={summary.steps} mine={mine} {...(deviceListening ? { deviceListening } : {})}
            facts={summary.facts} factsId={factsId} {...(usageVendor ? { usageVendor } : {})} />
        ),
        facts: sentence(summary.rest),
      } : { facts: summary.facts, factsId })}
      calm={allowance ? [allowance, ...summary.calm] : summary.calm}
      {...(note ? { note } : {})}
      {...(summary.progress ? { progress: summary.progress } : {})}
      trailing={configurable ? (
        <Button
          variant="ghost"
          size="sm"
          aria-label={tr("voicepage.role.changeLabel", { role: kicker, pick: summary.title })}
          aria-describedby={factsId}
          onClick={onOpen}
        >{tr(summary.wantsKey ? "voicepage.role.addKey" : summary.wantsRegion ? "voicepage.role.addRegion" : "voicepage.role.change")}</Button>
      ) : <span className="vp-meta">{tr("voicepage.setOnComputer")}</span>}
    />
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

export default function VoiceLanding(props: VoiceViewProps) {
  const { guide, needs, go, browserEngine } = props;
  const prefs = useVoicePrefs();
  const [trying, setTrying] = useState(false);
  const view = guide.view;

  if (!view) {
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
  const listening = listeningSummary(view, needs, guide.device);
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

  return (
    <div className="vp-stack" data-voice-view="landing">
      <p className="vp-text">{tr("voicepage.blurb")}</p>
      <div className="vp-roles">
        <section className="vp-group">
          <SummaryLine role="listening" kicker={tr("voicepage.role.listening")} icon={MicIcon} summary={listening}
            view={view} mine={needs.languages} deviceListening={guide.device.deviceListening}
            note={betterRole === "listening" ? note : null} configurable={configurable} onOpen={() => go({ view: "listening" })} />
          <PersonalLines part="listening" needs={needs} go={go} browserEngine={browserEngine} />
          {!configurable && <MoreLink label={tr("voicepage.more.listening")} onClick={() => go({ view: "listening" })} />}
        </section>
        <section className="vp-group">
          <SummaryLine role="voice" kicker={tr("voicepage.role.voice")} icon={SpeakerIcon} summary={speaking}
            view={view} mine={needs.languages}
            note={betterRole === "voice" ? note : null} configurable={configurable} onOpen={() => go({ view: "voice" })} />
          <PersonalLines part="voice" needs={needs} go={go} browserEngine={browserEngine} />
          {!configurable && <MoreLink label={tr("voicepage.more.voice")} onClick={() => go({ view: "voice" })} />}
        </section>
        <SectionLines sections={props.sections} Slot={props.Slot} go={go} />
      </div>
      {trying ? (
        <VoiceTryOut engine={listening.title} {...(listening.offer ? { engineWhere: placeShort(listening.offer.placement) } : {})} />
      ) : (
        <div className="vp-actions">
          <Button variant="primary" iconStart={MicIcon} onClick={() => setTrying(true)}>{tr("voicepage.try.button")}</Button>
          <span className="vp-meta">{tr("voicepage.try.hint")}</span>
        </div>
      )}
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

export function isFirstRun(view: { selection: { listenReady: boolean } }, prefs: { guideRevision?: number }): boolean {
  return !view.selection.listenReady && prefs.guideRevision === undefined;
}
