// One role's page: what is in use, the other choices that fit the person's
// answers with what each does and does not do, and the role's own settings.

import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  installOnDeviceSpeech,
  onDeviceSpeechAvailability,
  recognitionCtor,
  speechSupport,
  type OnDeviceSpeechAvailability,
  type VoiceOffer,
  type VoicePick,
} from "../src/browser.ts";
import { api } from "@polyth/session/web-api";
import { planVoice, speakOfferInUse } from "./voiceGuideClient.ts";
import { takeOffer } from "./voiceGuideState.ts";
import {
  downloadProgress, findOffer, gapText, joinFacts, languageName, listNames, needsKey, offerDownloads,
  offerFacts, placeFact, reasonLine,
} from "./voiceFacts.ts";
import { leaves, needsSetup, regionStepOf, vendorOf } from "./voiceDetails.ts";
import { OfferHead } from "./voiceGlyphs.tsx";
import { ServiceForm } from "./voiceService.tsx";
import { Freshness, type VoiceViewProps } from "./VoiceLanding.tsx";
import {
  BackLink, LongRepliesRow, MoreLink, ReadyMark, RoleLine, SpeedRow, ViewHeading,
} from "./voiceParts.tsx";
import { ReadAloudChoices } from "./VoiceEngines.tsx";
import { setVoicePrefs, speak, stopSpeaking, useSpeechPlayback, useVoicePrefs } from "./voice.tsx";
import {
  DisclosureRow, EmptyState, ErrorState, ItemList, Row, Toggle,
} from "../../../apps/web/src/components/settings/parts.tsx";
import { formatNumber, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button, MicIcon, MonitorIcon, Select, SpeakerIcon, StopIcon, StorageIcon, TextInput,
} from "../../../apps/web/src/components/ui/index.ts";

/** A choice waiting for its key or region before it can be taken. */
interface SetupAsk {
  offer: string;
  languages: readonly string[];
  /** Where the form sits: under a choice, or under a language's voice. */
  at: string;
}

/** How the list of choices is narrowed: the recommended order, or only what
 *  is free, what stays here, what reads all the person's languages. */
export type ChoiceNarrow = "recommended" | "free" | "local" | "languages";
const NARROWS: readonly ChoiceNarrow[] = ["recommended", "free", "local", "languages"];
const NARROW_LABEL = {
  recommended: "voicepage.narrow.recommended",
  free: "voicepage.narrow.free",
  local: "voicepage.narrow.local",
  languages: "voicepage.narrow.languages",
} as const;
/** The list gets a narrowing line past this many choices, a text filter past the second. */
export const NARROW_FROM = 4;
export const FILTER_FROM = 7;

export function narrowPicks(picks: readonly VoicePick[], narrow: ChoiceNarrow, query: string, deviceListening?: "device" | "cloud" | "none"): VoicePick[] {
  const words = query.trim().toLocaleLowerCase();
  return picks.filter((pick) => {
    const offer = pick.offer;
    if (narrow === "free" && offer.cost.kind !== "free" && offer.cost.kind !== "free-tier") return false;
    if (narrow === "local" && leaves(offer, deviceListening)) return false;
    if (narrow === "languages" && pick.gaps.some((gap) => gap.kind === "language" || gap.kind === "weak-language")) return false;
    return !words || `${offer.label} ${offer.vendor}`.toLocaleLowerCase().includes(words);
  });
}

function NarrowLine({ value, onChange, query, onQuery, filter }: {
  value: ChoiceNarrow;
  onChange: (value: ChoiceNarrow) => void;
  query: string;
  onQuery: (value: string) => void;
  filter: boolean;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + NARROWS.length) % NARROWS.length;
    onChange(NARROWS[next]!);
    refs.current[next]?.focus();
  };
  return (
    <div className="vp-narrow-line">
      <div className="vp-narrow" role="radiogroup" aria-label={tr("voicepage.narrow.label")}>
        {NARROWS.map((narrow, index) => (
          <button
            key={narrow}
            ref={(element) => { refs.current[index] = element; }}
            type="button"
            role="radio"
            className="vp-narrow-option"
            aria-checked={value === narrow}
            tabIndex={value === narrow ? 0 : -1}
            onKeyDown={(event) => move(event, index)}
            onClick={() => onChange(narrow)}
          >{tr(NARROW_LABEL[narrow])}</button>
        ))}
      </div>
      {filter && (
        <TextInput
          type="search"
          className="vp-filter"
          value={query}
          placeholder={tr("voicepage.narrow.filter")}
          aria-label={tr("voicepage.narrow.filter")}
          onChange={(event) => onQuery(event.target.value)}
        />
      )}
    </div>
  );
}

function Choices({ role, guide, needs }: Pick<VoiceViewProps, "guide" | "needs"> & { role: "listening" | "voice" }) {
  const view = guide.view!;
  const prefs = useVoicePrefs();
  const [every, setEvery] = useState(false);
  const [narrow, setNarrow] = useState<ChoiceNarrow>("recommended");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<{ at: string; text: string } | null>(null);
  const [asking, setAsking] = useState<SetupAsk | null>(null);
  const [saved, setSaved] = useState("");
  const listen = role === "listening";
  const main = needs.languages[0];
  const shown = every ? { ...needs, privacy: "best" as const } : needs;
  const plan = planVoice(view, shown, guide.device);
  const picks = listen ? plan.listen : plan.speak;
  const selected = listen ? view.selection.listen : speakOfferInUse(view, prefs, main);
  const hand = listen && !picks.some((pick) => pick.offer.id === selected);
  const deviceListening = guide.device.deviceListening;
  const visible = narrowPicks(picks, narrow, picks.length >= FILTER_FROM ? query : "", deviceListening);
  const usageVendor = (offer: VoiceOffer): string | undefined =>
    guide.configurable === true && vendorOf(offer, view)?.usage ? offer.vendorId : undefined;

  const take = async (offerId: string, languages: readonly string[], at: string, typed: { key?: string; region?: string } = {}) => {
    const offer = findOffer(view.catalog, offerId);
    if (!offer) return;
    setBusy(at);
    setError(null);
    setSaved("");
    try {
      const next = await takeOffer({ offer, languages, mainLanguage: main, ...typed });
      setVoicePrefs({ guideRevision: next.catalog.revision });
      guide.adopt(next);
      setAsking(null);
      if (typed.key || typed.region) setSaved(at);
    } catch (cause) {
      setError({ at, text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setBusy("");
    }
  };

  const choose = (offerId: string, languages: readonly string[], at: string) => {
    const offer = findOffer(view.catalog, offerId);
    if (!offer) return;
    setError(null);
    if (needsSetup(offer, view)) setAsking({ offer: offerId, languages, at });
    else void take(offerId, languages, at);
  };

  const serviceForm = (at: string) => {
    const offer = asking?.at === at ? findOffer(view.catalog, asking.offer) : undefined;
    if (!offer || !asking) return null;
    return (
      <ServiceForm
        key={offer.id}
        offer={offer}
        vendor={vendorOf(offer, view)}
        askKey={needsKey(offer, view)}
        region={regionStepOf(offer, view)}
        busy={busy === at}
        {...(error?.at === at ? { error: error.text } : {})}
        onSave={(typed) => void take(asking.offer, asking.languages, at, typed)}
        onSkip={() => setAsking(null)}
      />
    );
  };

  /** The languages an offer is taken for: those of the person's it reads. */
  const reads = (pick: VoicePick): string[] => needs.languages
    .filter((language) => !pick.gaps.some((gap) => gap.kind === "language" && gap.language === language));

  return (
    <>
      <Row label={tr("voicepage.show.label")} itemId="voice.show">
        <Select
          value={every ? "every" : "fits"}
          label={tr("voicepage.show.label")}
          ariaLabel={tr("voicepage.show.label")}
          searchable={false}
          align="end"
          options={[
            { value: "fits", label: tr("voicepage.show.fits") },
            { value: "every", label: tr("voicepage.show.every") },
          ]}
          onChange={(value) => setEvery(value === "every")}
        />
      </Row>
      {picks.length >= NARROW_FROM && (
        <NarrowLine value={narrow} onChange={setNarrow} query={query} onQuery={setQuery} filter={picks.length >= FILTER_FROM} />
      )}
      <div className="vp-roles">
        {hand && (
          <RoleLine role="in-use" icon={MonitorIcon} kicker={tr("voicepage.alt.inUse")} title={view.selection.listenLabel}
            facts={joinFacts([tr("voicepage.fact.custom"), !view.selection.listenReady && tr("voicepage.fact.notReady")])}
            trailing={view.selection.listenReady ? <ReadyMark label={tr("voicepage.alt.inUse")} /> : undefined} />
        )}
        {visible.map((pick) => {
          const offer = pick.offer;
          const at = offer.id;
          const ready = !needsSetup(offer, view);
          const inUse = offer.id === selected && (listen ? view.selection.listenReady : ready);
          const progress = downloadProgress(offerDownloads(offer, view.downloads));
          const failed = progress !== null && progress.failed !== null;
          const languages = reads(pick);
          const factsId = `vp-facts-${offer.id}`;
          const first = picks[0]?.offer.id === offer.id;
          return (
            <RoleLine
              key={offer.id}
              role={offer.id}
              icon={listen ? MicIcon : SpeakerIcon}
              {...(first ? { kicker: tr("voicepage.alt.recommended") } : {})}
              title={offer.label}
              head={(
                <OfferHead offer={offer} steps={pick.steps} mine={needs.languages} deviceListening={deviceListening}
                  facts={offerFacts(offer, { steps: pick.steps, mine: needs.languages, deviceListening })} factsId={factsId}
                  {...(usageVendor(offer) ? { usageVendor: usageVendor(offer)! } : {})} />
              )}
              {...(progress ? { facts: progress.text } : {})}
              why={reasonLine(pick)}
              // What it does not do, in words: a gap decides a choice.
              calm={pick.gaps.map(gapText)}
              {...(error?.at === at && asking?.at !== at ? { error: error.text } : {})}
              {...(progress && !failed ? { progress: { fraction: progress.fraction, label: progress.text } } : {})}
              trailing={asking?.at === at ? undefined : inUse && !failed
                ? <ReadyMark label={tr("voicepage.alt.inUse")} />
                : (
                  <Button variant="ghost" size="sm" busy={busy === at && asking?.at !== at}
                    aria-label={tr("voicepage.alt.useLabel", { name: offer.label })}
                    aria-describedby={factsId}
                    onClick={() => choose(offer.id, languages, at)}>
                    {tr(failed ? "voicepage.progress.retry"
                      : offer.id === selected && !ready
                        ? needsKey(offer, view) ? "voicepage.role.addKey" : "voicepage.role.addRegion"
                        : "voicepage.alt.use")}
                  </Button>
                )}
            >
              {serviceForm(at)}
              {saved === at && <span className="vp-role-facts" role="status">{tr("voicepage.key.saved")}</span>}
            </RoleLine>
          );
        })}
      </div>
      {picks.length === 0 && <p className="vp-text">{tr("voicepage.alt.none")}</p>}
      {picks.length > 0 && visible.length === 0 && (
        <p className="vp-text">
          {tr("voicepage.narrow.none")}{" "}
          <button type="button" className="vp-link vp-link--inline" onClick={() => { setNarrow("recommended"); setQuery(""); }}>{tr("voicepage.narrow.showAll")}</button>
        </p>
      )}
      {!listen && needs.languages.length > 0 && (
        <div className="vp-section">
          <h3 className="vp-h3">{tr("voicepage.voicePerLanguage")}</h3>
          {needs.languages.map((language) => {
            const options = planVoice(view, { ...shown, languages: [language], mixed: false }, guide.device).speak;
            const current = speakOfferInUse(view, prefs, language) ?? "";
            const at = `language:${language}`;
            const label = languageName(language);
            if (options.length === 0) {
              return <Row key={language} label={label} itemId={`voice.language.${language}`}><span className="vp-meta">{tr("voicepage.alt.none")}</span></Row>;
            }
            return (
              <div key={language}>
                <Row label={label} itemId={`voice.language.${language}`}>
                  <Select
                    value={current}
                    label={findOffer(view.catalog, current)?.label ?? tr("voicepage.fact.custom")}
                    ariaLabel={tr("voicepage.voiceFor", { language: label })}
                    searchable={false}
                    align="end"
                    options={[
                      ...(options.some((pick) => pick.offer.id === current) ? [] : [{ value: current, label: findOffer(view.catalog, current)?.label ?? tr("voicepage.fact.custom") }]),
                      ...options.map((pick) => ({ value: pick.offer.id, label: pick.offer.label, detail: placeFact(pick.offer, deviceListening) })),
                    ]}
                    onChange={(offerId) => { if (offerId !== current) choose(offerId, [language], at); }}
                  />
                </Row>
                {serviceForm(at)}
                {error?.at === at && asking?.at !== at && <p className="vp-role-error" role="alert">{error.text}</p>}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}

/** The way to every model the server's computer can run: how many are here
 *  and how many more could be. */
function ModelsLine({ guide, onOpen }: { guide: VoiceViewProps["guide"]; onOpen: () => void }) {
  const view = guide.view!;
  const local = new Set(view.catalog.offers
    .filter((offer) => offer.role === "listen" && offer.status !== "retired" && offer.apply.kind === "listen" && offer.apply.localModel)
    .map((offer) => (offer.apply as { localModel: string }).localModel));
  if (local.size === 0) return null;
  const here = view.environment.installedModels.filter((id) => local.has(id)).length;
  return (
    <div data-voice-line="models">
    <RoleLine
      icon={StorageIcon}
      title={tr("voicepage.models.title")}
      facts={joinFacts([
        tr("voicepage.models.countHere", { count: here }),
        tr("voicepage.models.countMore", { count: local.size - here }),
        tr("voicepage.models.lineNote"),
      ])}
      trailing={<Button variant="ghost" size="sm" onClick={onOpen}>{tr("voicepage.models.open")}</Button>}
    />
    </div>
  );
}

/** The browser's on-device recognizer for the person's language, where the
 *  browser offers one (`SpeechRecognition.available`). Downloading a language
 *  pack is the person's explicit choice. */
function OnDeviceRow({ lang, enabled }: { lang: string; enabled: boolean }) {
  const [state, setState] = useState<OnDeviceSpeechAvailability | "checking">("checking");
  const [busy, setBusy] = useState(false);
  const target = !lang || lang === "auto" ? navigator.language : lang;
  useEffect(() => {
    let cancelled = false;
    setState("checking");
    void onDeviceSpeechAvailability(window, target).then((value) => { if (!cancelled) setState(value); });
    return () => { cancelled = true; };
  }, [target]);
  const status = tr(state === "checking" ? "settings.voicepage.checking"
    : state === "available" ? "settings.voicepage.onDeviceReady"
    : state === "downloadable" ? "settings.voicepage.onDeviceDownloadable"
    : state === "downloading" ? "settings.voicepage.onDeviceDownloading"
    : "settings.voicepage.onDeviceUnavailable");
  return (
    <Row label={tr("settings.voicepage.onDevice")} hint={`${tr("settings.voicepage.onDeviceHint")} ${status}`} itemId="voice.on-device">
      {state === "downloadable" && (
        <Button size="sm" busy={busy} onClick={() => {
          setBusy(true);
          setState("downloading");
          void installOnDeviceSpeech(window, target)
            .then(() => onDeviceSpeechAvailability(window, target))
            .then(setState)
            .finally(() => setBusy(false));
        }}>{tr("settings.voicepage.download")}</Button>
      )}
      <Toggle on={enabled} onChange={(onDeviceSpeech) => setVoicePrefs({ onDeviceSpeech })} label={tr("settings.voicepage.onDevice")} />
    </Row>
  );
}

function ListeningSettings({ browserEngine }: { browserEngine: boolean }) {
  const prefs = useVoicePrefs();
  const w = typeof window !== "undefined" ? window : undefined;
  const support = speechSupport(w);
  const onDeviceApi = typeof (recognitionCtor(w) as unknown as { available?: unknown } | null)?.available === "function";
  const [streaming, setStreaming] = useState<{ available: boolean; reason?: string } | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void api.dictationCapability().then(
      (capability) => { if (live) setStreaming(capability); },
      () => { if (live) setStreaming(null); },
    );
    return () => { live = false; };
  }, []);
  return (
    <div className="vp-section">
      <h3 className="vp-h3">{tr("settings.voicepage.dictation")}</h3>
      {!support.stt && !support.tts && streaming !== undefined && !streaming?.available && (
        <EmptyState compact icon="mic" title={tr("settings.voicepage.speechIsNotSupportedInThisBrowser")} body={tr("settings.voicepage.dictationNeedsTheWebSpeechApiChrome")} />
      )}
      <Row label={tr("settings.voicepage.showMicButton")} hint={support.stt || streaming?.available ? tr("settings.voicepage.showsTheMicButtonInTheComposer") : streaming?.reason ?? tr("settings.voicepage.notSupportedInThisBrowser")} itemId="voice.dictation">
        <Toggle on={prefs.dictation} onChange={(dictation) => setVoicePrefs({ dictation })} label={tr("settings.voicepage.showMicButton")} />
      </Row>
      {/* Both only change what this browser's own recognizer does. */}
      {browserEngine && support.stt && (
        <Row label={tr("settings.voicepage.spokenPunctuation")} hint={tr("settings.voicepage.spokenPunctuationHint")} itemId="voice.spoken-punctuation">
          <Toggle on={prefs.spokenPunctuation} onChange={(spokenPunctuation) => setVoicePrefs({ spokenPunctuation })} label={tr("settings.voicepage.spokenPunctuation")} />
        </Row>
      )}
      {browserEngine && onDeviceApi && <OnDeviceRow lang={prefs.lang} enabled={prefs.onDeviceSpeech} />}
      <p className="vp-meta">{tr("settings.voicepage.micTips")}</p>
    </div>
  );
}

function RangeControl({ label, value, min, max, step, readout, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  readout: string;
  onChange: (value: number) => void;
}) {
  return (
    <span className="voice-range">
      <input type="range" min={min} max={max} step={step} value={value} aria-label={label} aria-valuetext={readout}
        onChange={(event) => onChange(Number(event.target.value))} />
      <output aria-hidden="true">{readout}</output>
    </span>
  );
}

function VoiceSettings({ openMore }: { openMore: boolean }) {
  const prefs = useVoicePrefs();
  const playback = useSpeechPlayback();
  const [open, setOpen] = useState(openMore);
  useEffect(() => { if (openMore) setOpen(true); }, [openMore]);
  const speaking = playback.phase === "loading" || playback.phase === "playing";
  const failed = playback.phase === "error" && playback.key === "voice.sample" ? playback.error : "";
  const decimal = (value: number) => formatNumber(value, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  return (
    <>
      <div className="vp-section">
        <SpeedRow />
        <LongRepliesRow />
        <div className="vp-actions">
          {speaking
            ? <Button iconStart={StopIcon} onClick={stopSpeaking}>{tr("common.stop")}</Button>
            : <Button onClick={() => speak(tr("settings.voicepage.voiceCheckSample"))}>{tr("voicepage.try.hear")}</Button>}
          {failed && <span className="vp-role-error" role="alert">{failed}</span>}
        </div>
      </div>
      <ItemList label={tr("voicepage.more.title")}>
        <DisclosureRow label={tr("voicepage.more.title")} open={open} animate={false} onToggle={() => setOpen((value) => !value)}>
          {prefs.ttsEngine === "browser" && (
            <Row label={tr("settings.voicepage.pitch")} itemId="voice.pitch">
              <RangeControl label={tr("settings.voicepage.pitch")} value={prefs.pitch} min={0.5} max={2} step={0.1}
                readout={tr("settings.voicepage.value", { value: decimal(prefs.pitch) })} onChange={(pitch) => setVoicePrefs({ pitch })} />
            </Row>
          )}
          <Row label={tr("settings.voicepage.volume")} itemId="voice.volume">
            <RangeControl label={tr("settings.voicepage.volume")} value={prefs.volume} min={0} max={1} step={0.05}
              readout={`${Math.round(prefs.volume * 100)}%`} onChange={(volume) => setVoicePrefs({ volume })} />
          </Row>
        </DisclosureRow>
      </ItemList>
    </>
  );
}

export default function VoiceRolePage({ role, itemId, ...props }: VoiceViewProps & { role: "listening" | "voice"; itemId?: string }) {
  const { guide, needs, go, focus, browserEngine } = props;
  const configurable = guide.configurable === true;
  const names = listNames(needs.languages.map(languageName));
  return (
    <div className="vp-stack" data-voice-view={role}>
      <BackLink onClick={() => go({ view: "landing" })} />
      <ViewHeading title={tr(role === "listening" ? "voicepage.role.listening" : "voicepage.role.voice")}
        note={tr("voicepage.for", { languages: names })} focus={focus} />
      {/* First on the page: every model this computer can run, in one place. */}
      {role === "listening" && configurable && guide.view && <ModelsLine guide={guide} onOpen={() => go({ view: "models" })} />}
      {guide.view
        ? configurable && <Choices role={role} guide={guide} needs={needs} />
        : guide.loading
          ? <EmptyState compact busy title={tr("settings.voicepage.loading")} />
          : <ErrorState compact title={tr("voicepage.unavailable")} error={guide.error} onRetry={guide.reload} />}
      {configurable && guide.view && <MoreLink label={tr("voicepage.changeAnswers")} onClick={() => go({ view: "setup" })} />}
      {role === "listening" ? <ListeningSettings browserEngine={browserEngine} /> : (
        <>
          <VoiceSettings openMore={itemId === "voice.pitch" || itemId === "voice.volume"} />
          {/* A device that cannot open Engines keeps the person's own voice choices here. */}
          {guide.configurable === false && <div className="vp-section"><ReadAloudChoices server={null} onSaved={() => {}} /></div>}
        </>
      )}
      <div className="vp-foot">
        {configurable
          ? <MoreLink label={tr("voicepage.engines.all")} onClick={() => go({ view: "engines", tab: role === "listening" ? "listening" : "voice" })} />
          : null}
        <Freshness guide={guide} />
      </div>
    </div>
  );
}
