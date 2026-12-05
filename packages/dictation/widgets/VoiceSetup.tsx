// Setting voice up: two questions, the choices that answer them, taking them
// (with downloads that go on without this page), a key where one is needed,
// and a real try. Nothing is saved before the person takes the result.

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  conversationFeel,
  languagesFromTags,
  type VoiceNeeds,
  type VoiceOffer,
  type VoicePick,
  type VoicePriority,
  type VoicePrivacyChoice,
  type VoiceStep,
} from "../src/browser.ts";
import { planVoice, planVoices } from "./voiceGuideClient.ts";
import { takeOffer, type VoiceGuideState } from "./voiceGuideState.ts";
import {
  downloadBytes, downloadProgress, findOffer, formatSize, gapText, isPending, joinFacts, languageName, listNames, needsKey,
  offerDownloads, offerFacts, placeFact, reasonLine,
} from "./voiceFacts.ts";
import { placeShort, SectionLines, type VoiceViewProps } from "./VoiceLanding.tsx";
import { BackLink, ReadyMark, RoleLine, ViewHeading } from "./voiceParts.tsx";
import { needsSetup, regionStepOf, setupSteps, vendorOf } from "./voiceDetails.ts";
import { OfferHead } from "./voiceGlyphs.tsx";
import { Thread } from "./voiceStation.tsx";
import { ServiceForm } from "./voiceService.tsx";
import { useVoiceTry } from "./VoiceTryOut.tsx";
import { stopSpeaking } from "./voice.tsx";
import { setVoicePrefs } from "./voice.tsx";
import { CheckGroup, EmptyState, ErrorState, Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  Button, CheckIcon, Checkbox, DownloadIcon, Icon, MicIcon, Select, SpeakerIcon, StopIcon,
} from "../../../apps/web/src/components/ui/index.ts";

const MAX_LANGUAGES = 8;
const SHOWN_LANGUAGES = 12;
const PRIVACY: readonly VoicePrivacyChoice[] = ["computer", "free", "best"];

type Stage = "languages" | "privacy" | "result" | "progress" | "key" | "try";

interface VoiceGroup {
  pick: VoicePick;
  languages: string[];
}

interface Applied {
  listen: VoiceOffer;
  voices: { offer: VoiceOffer; languages: string[] }[];
}

/** Escape leaves a flow without saving, before it can close Settings. */
function useEscape(onEscape: () => void) {
  const region = useRef<HTMLDivElement | null>(null);
  const handler = useRef(onEscape);
  handler.current = onEscape;
  useEffect(() => {
    const element = region.current;
    if (!element) return;
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      // An open list closes first.
      if ((event.target as Element | null)?.closest?.('[role="listbox"], [role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      handler.current();
    };
    element.addEventListener("keydown", keydown);
    return () => element.removeEventListener("keydown", keydown);
  });
  return region;
}

function offeredLanguages(guide: VoiceGuideState, first: readonly string[]): string[] {
  const listed = guide.view?.catalog.offers.flatMap((offer) => offer.languages) ?? [];
  const browser = typeof navigator === "undefined" ? [] : languagesFromTags(navigator.languages ?? [navigator.language]);
  const rest = [...new Set([...browser, ...listed])]
    .filter((code) => code !== "*" && !first.includes(code))
    .sort((a, b) => languageName(a).localeCompare(languageName(b)));
  return [...first, ...rest];
}

function LanguageChoices({ guide, languages, mixed, onChange }: {
  guide: VoiceGuideState;
  languages: readonly string[];
  mixed: boolean;
  onChange: (languages: string[], mixed: boolean) => void;
}) {
  // The order is fixed when the step opens, so a tick never moves its box.
  const [first] = useState(() => [...languages]);
  const [all, setAll] = useState(false);
  const options = useMemo(() => offeredLanguages(guide, first), [guide.view, first]);
  const shown = all ? options : options.slice(0, Math.max(SHOWN_LANGUAGES, first.length));
  const full = languages.length >= MAX_LANGUAGES;
  return (
    <>
      <CheckGroup
        label={tr("voicepage.q1.title")}
        columns={3}
        value={languages}
        options={shown.map((code) => ({ id: code, label: languageName(code), disabled: full && !languages.includes(code) }))}
        onChange={(next) => {
          // The first language is the main one: keep the order of choosing.
          const hidden = languages.filter((code) => !shown.includes(code));
          const kept = languages.filter((code) => next.includes(code) || hidden.includes(code));
          const added = next.filter((code) => !languages.includes(code));
          const chosen = [...kept, ...added];
          onChange(chosen, mixed && chosen.length > 1);
        }}
      />
      {options.length > shown.length && (
        <button type="button" className="vp-link vp-start" onClick={() => setAll(true)}>{tr("voicepage.q1.more")}</button>
      )}
      {languages.length > 1 && (
        <Checkbox
          checked={mixed}
          onChange={(next) => onChange([...languages], next)}
          label={tr("voicepage.q1.mixed")}
          description={tr("voicepage.q1.mixedHint")}
        />
      )}
    </>
  );
}

/** The person's languages, changed on their own from the landing. */
export function VoiceLanguages({ guide, needs, go, focus }: VoiceViewProps) {
  const [draft, setDraft] = useState({ languages: [...needs.languages], mixed: needs.mixed });
  const region = useEscape(() => go({ view: "landing" }));
  return (
    <div className="vp-stack" data-voice-view="languages" ref={region}>
      <BackLink onClick={() => go({ view: "landing" })} />
      <ViewHeading title={tr("voicepage.q1.title")} focus={focus} />
      <p className="vp-text">{tr("voicepage.languages.hint")}</p>
      <LanguageChoices guide={guide} languages={draft.languages} mixed={draft.mixed}
        onChange={(languages, mixed) => setDraft({ languages, mixed })} />
      <div className="vp-actions">
        <Button variant="primary" disabled={draft.languages.length === 0} onClick={() => {
          setVoicePrefs({ needs: { ...needs, languages: draft.languages, mixed: draft.mixed } });
          go({ view: "landing" });
        }}>{tr("voicepage.languages.save")}</Button>
        <Button variant="ghost" onClick={() => go({ view: "landing" })}>{tr("voicepage.cancel")}</Button>
      </div>
    </div>
  );
}

/** What taking these picks would download: each model and voice counted once. */
function setupDownloadBytes(listen: VoicePick | undefined, voices: readonly VoiceGroup[], installedVoices: readonly string[]): number {
  const files = new Map<string, number>();
  for (const group of voices) {
    const apply = group.pick.offer.apply;
    if (apply.kind !== "speak" || apply.engine !== "local") continue;
    for (const language of group.languages) {
      const voice = apply.localVoices?.[language];
      if (voice && !installedVoices.includes(voice)) files.set(voice, group.pick.offer.needs.downloadBytes ?? 0);
    }
  }
  return (listen ? downloadBytes(listen.steps) : 0) + [...files.values()].reduce((sum, bytes) => sum + bytes, 0);
}

/** A result line leaves the size out: its button gives the total. */
const withoutDownload = (steps: readonly VoiceStep[]): VoiceStep[] => steps.filter((step) => step.kind !== "download");

function groupVoices(entries: ReadonlyArray<{ language: string; pick: VoicePick }>): VoiceGroup[] {
  const groups = new Map<string, VoiceGroup>();
  for (const entry of entries) {
    const group = groups.get(entry.pick.offer.id);
    if (group) group.languages.push(entry.language);
    else groups.set(entry.pick.offer.id, { pick: entry.pick, languages: [entry.language] });
  }
  return [...groups.values()];
}

function Privacy({ value, onChange, localBytes }: {
  value: VoicePrivacyChoice;
  onChange: (value: VoicePrivacyChoice) => void;
  localBytes: number;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const text: Record<VoicePrivacyChoice, { title: string; desc: string }> = {
    computer: {
      title: tr("voicepage.q2.local"),
      desc: localBytes > 0 ? tr("voicepage.q2.localDownload", { size: formatSize(localBytes) }) : tr("voicepage.q2.localDesc"),
    },
    free: { title: tr("voicepage.q2.free"), desc: tr("voicepage.q2.freeDesc") },
    best: { title: tr("voicepage.q2.best"), desc: tr("voicepage.q2.bestDesc") },
  };
  const move = (event: KeyboardEvent, index: number) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1
      : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = (index + step + PRIVACY.length) % PRIVACY.length;
    onChange(PRIVACY[next]!);
    refs.current[next]?.focus();
  };
  return (
    <div className="vp-choices" role="radiogroup" aria-label={tr("voicepage.q2.title")}>
      {PRIVACY.map((choice, index) => (
        <button
          key={choice}
          ref={(element) => { refs.current[index] = element; }}
          type="button"
          role="radio"
          className="vp-choice"
          aria-checked={value === choice}
          tabIndex={value === choice ? 0 : -1}
          onClick={() => onChange(choice)}
          onKeyDown={(event) => move(event, index)}
        >
          <span>
            <span className="vp-choice-title">{text[choice].title}</span>
            <span className="vp-choice-desc">{text[choice].desc}</span>
          </span>
          {value === choice ? <Icon icon={CheckIcon} size="sm" /> : <span />}
        </button>
      ))}
    </div>
  );
}

/** The other choices for one line of the result, picked in place. */
function Alternatives({ picks, current, mine, device, onPick }: {
  picks: readonly VoicePick[];
  current: string;
  mine: readonly string[];
  device: VoiceGuideState["device"];
  onPick: (id: string) => void;
}) {
  return (
    <div className="vp-alternatives">
      {picks.filter((pick) => pick.offer.id !== current).map((pick) => (
        <button type="button" key={pick.offer.id} className="vp-alternative" data-offer={pick.offer.id} onClick={() => onPick(pick.offer.id)}>
          <span className="vp-choice-title">{pick.offer.label}</span>
          <span className="vp-choice-desc">{offerFacts(pick.offer, { steps: pick.steps, mine, deviceListening: device.deviceListening })}</span>
          {pick.gaps.map((gap) => <span key={gapText(gap)} className="vp-choice-desc">{gapText(gap)}</span>)}
        </button>
      ))}
    </div>
  );
}

export default function VoiceSetup(props: VoiceViewProps) {
  const { guide, needs, go } = props;
  const view = guide.view;
  const [stage, setStage] = useState<Stage>("languages");
  const [draft, setDraft] = useState<VoiceNeeds>(() => ({ ...needs, languages: [...needs.languages] }));
  const [listenChoice, setListenChoice] = useState<string | null>(null);
  const [voiceChoices, setVoiceChoices] = useState<Record<string, string>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [skipped, setSkipped] = useState<readonly string[]>([]);
  const [keySaved, setKeySaved] = useState(false);
  const stepId = useId();
  const region = useEscape(() => go({ view: "landing" }));
  // The first step takes focus only when the person came from inside the page.
  const [moved, setMoved] = useState(false);
  const move = (next: Stage) => { setStage(next); setMoved(true); setError(""); setOpen(null); };
  const focus = props.focus || moved;

  const plan = view ? planVoice(view, draft, guide.device) : null;
  const listen = plan?.listen.find((pick) => pick.offer.id === listenChoice) ?? plan?.listen[0];
  const entries = view
    ? planVoices(view, draft, guide.device).map((entry) => {
      const chosen = voiceChoices[entry.language];
      const pick = chosen
        ? planVoice(view, { ...draft, languages: [entry.language], mixed: false }, guide.device).speak.find((item) => item.offer.id === chosen)
        : undefined;
      return pick ? { language: entry.language, pick } : entry;
    })
    : [];
  const voices = groupVoices(entries);

  const keyOffers = applied && view
    ? [applied.listen, ...applied.voices.map((voice) => voice.offer)]
      .filter((offer) => needsSetup(offer, view) && !skipped.includes(offer.id))
    : [];
  const downloadsOf = (offer: VoiceOffer) => view ? offerDownloads(offer, view.downloads) : [];
  const appliedDownloads = applied ? [applied.listen, ...applied.voices.map((voice) => voice.offer)].flatMap(downloadsOf) : [];
  const waiting = appliedDownloads.some(isPending);
  const broken = appliedDownloads.some((item) => item.state === "failed");

  // Downloads done: on to the key, or straight to the try.
  useEffect(() => {
    if (stage === "progress" && !waiting && !broken) move(keyOffers.length > 0 ? "key" : "try");
  }, [stage, waiting, broken]);
  useEffect(() => {
    if (stage === "key" && keyOffers.length === 0) move("try");
  }, [stage, keyOffers.length]);

  if (!view) {
    return (
      <div className="vp-stack" ref={region} data-voice-view="setup">
        <BackLink onClick={() => go({ view: "landing" })} />
        {guide.loading
          ? <EmptyState compact busy title={tr("settings.voicepage.loading")} />
          : <ErrorState compact title={tr("voicepage.unavailable")} error={guide.error} onRetry={guide.reload} />}
      </div>
    );
  }
  if (guide.configurable === false) {
    return (
      <div className="vp-stack" ref={region} data-voice-view="setup">
        <BackLink onClick={() => go({ view: "landing" })} />
        <ViewHeading title={tr("voicepage.setup.title")} focus={focus} />
        <p className="vp-text">{tr("voicepage.setup.onComputer")}</p>
      </div>
    );
  }

  const apply = async () => {
    if (!listen) return;
    setBusy(true);
    setError("");
    try {
      const mainLanguage = draft.languages[0];
      let next = await takeOffer({ offer: listen.offer, languages: draft.languages, mainLanguage });
      guide.adopt(next);
      for (const group of voices) {
        next = await takeOffer({ offer: group.pick.offer, languages: group.languages, mainLanguage });
        guide.adopt(next);
      }
      setVoicePrefs({ needs: draft, guideRevision: view.catalog.revision });
      const taken: Applied = { listen: listen.offer, voices: voices.map((group) => ({ offer: group.pick.offer, languages: group.languages })) };
      setApplied(taken);
      const offers = [taken.listen, ...taken.voices.map((voice) => voice.offer)];
      const coming = offers.flatMap((offer) => offerDownloads(offer, next.downloads)).length > 0;
      move(coming ? "progress" : offers.some((offer) => needsSetup(offer, next)) ? "key" : "try");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  /** Asks the server for the same choice again, which restarts its downloads. */
  const again = async (offer: VoiceOffer, languages: readonly string[], typed: { key?: string; region?: string } = {}): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      guide.adopt(await takeOffer({ offer, languages, mainLanguage: draft.languages[0], ...typed }));
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const names = listNames(draft.languages.map(languageName));
  const heading = (title: string, step?: number) => (
    <div className="vp-setup-head">
      {step && <span className="vp-meta" id={stepId}>{tr("voicepage.setup.step", { step, total: 2 })}</span>}
      <ViewHeading key={title} title={title} focus={focus} {...(step ? { describedBy: stepId } : {})} />
    </div>
  );

  let body;
  if (stage === "languages") {
    body = (
      <form className="vp-stack" onSubmit={(event) => { event.preventDefault(); if (draft.languages.length > 0) move("privacy"); }}>
        {heading(tr("voicepage.q1.title"), 1)}
        <p className="vp-text">{tr("voicepage.q1.hint")}</p>
        <LanguageChoices guide={guide} languages={draft.languages} mixed={draft.mixed}
          onChange={(languages, mixed) => { setDraft({ ...draft, languages, mixed }); setVoiceChoices({}); setListenChoice(null); }} />
        <div className="vp-actions">
          <Button type="submit" variant="primary" disabled={draft.languages.length === 0}>{tr("voicepage.setup.continue")}</Button>
          <Button variant="ghost" onClick={() => go({ view: "landing" })}>{tr("voicepage.cancel")}</Button>
        </div>
      </form>
    );
  } else if (stage === "privacy") {
    const local = planVoice(view, { ...draft, privacy: "computer" }, guide.device);
    const localVoices = groupVoices(planVoices(view, { ...draft, privacy: "computer" }, guide.device));
    body = (
      <form className="vp-stack" onSubmit={(event) => { event.preventDefault(); move("result"); }}>
        {heading(tr("voicepage.q2.title"), 2)}
        <p className="vp-text">{tr("voicepage.q2.hint")}</p>
        <Privacy value={draft.privacy}
          localBytes={setupDownloadBytes(local.listen[0], localVoices, view.environment.installedVoices)}
          onChange={(privacy) => { setDraft({ ...draft, privacy }); setVoiceChoices({}); setListenChoice(null); }} />
        <div className="vp-actions">
          <Button type="submit" variant="primary">{tr("voicepage.setup.show")}</Button>
          <Button variant="ghost" onClick={() => move("languages")}>{tr("voicepage.setup.back")}</Button>
        </div>
      </form>
    );
  } else if (stage === "result") {
    const bytes = setupDownloadBytes(listen, voices, view.environment.installedVoices);
    const speakPicks = (language: string) => planVoice(view, { ...draft, languages: [language], mixed: false }, guide.device).speak;
    const others = (at: string) => (
      <Button variant="ghost" size="sm" aria-expanded={open === at} onClick={() => setOpen(open === at ? null : at)}>
        {tr("voicepage.result.others")}
      </Button>
    );
    body = (
      <div className="vp-stack">
        {heading(tr("voicepage.result.title"))}
        <p className="vp-text">{tr(`voicepage.result.for.${draft.privacy}`, { languages: names })}</p>
        <Thread>
          {listen ? (
            <RoleLine role="listening" icon={MicIcon} kicker={tr("voicepage.role.listening")} title={listen.offer.label}
              head={(
                <OfferHead offer={listen.offer} steps={withoutDownload(listen.steps)} mine={draft.languages} deviceListening={guide.device.deviceListening}
                  facts={offerFacts(listen.offer, { steps: listen.steps, mine: draft.languages, deviceListening: guide.device.deviceListening, download: false, languages: !listen.reasons.includes("all-languages") })}
                  factsId="vp-result-listen" />
              )}
              why={reasonLine(listen)} calm={listen.gaps.map(gapText)}
              trailing={(plan?.listen.length ?? 0) > 1 ? others("listening") : undefined}>
              {open === "listening" && plan && (
                <Alternatives picks={plan.listen} current={listen.offer.id} mine={draft.languages} device={guide.device}
                  onPick={(id) => { setListenChoice(id); setOpen(null); }} />
              )}
            </RoleLine>
          ) : (
            <RoleLine role="listening" icon={MicIcon} kicker={tr("voicepage.role.listening")} title={tr("voicepage.result.nothing")}
              facts={tr("voicepage.result.nothingHint")} />
          )}
          {voices.map((group) => {
            const at = `voice:${group.pick.offer.id}`;
            const language = group.languages[0]!;
            const alternatives = speakPicks(language);
            return (
              <RoleLine key={group.pick.offer.id} role="voice" icon={SpeakerIcon} title={group.pick.offer.label}
                // With one voice per language the kicker names the languages,
                // so two lines never both say only "Voice".
                kicker={voices.length > 1 ? joinFacts([tr("voicepage.role.voice"), listNames(group.languages.map(languageName))]) : tr("voicepage.role.voice")}
                head={(
                  <OfferHead offer={group.pick.offer} steps={withoutDownload(group.pick.steps)} mine={group.languages}
                    facts={offerFacts(group.pick.offer, { steps: group.pick.steps, mine: group.languages, download: false, languages: false })}
                    factsId={`vp-result-${group.pick.offer.id}`} />
                )}
                {...(voices.length > 1 ? {} : { why: tr("voicepage.result.reads", { languages: listNames(group.languages.map(languageName)) }) })}
                calm={group.pick.gaps.map(gapText)}
                trailing={alternatives.length > 1 ? others(at) : undefined}>
                {open === at && (
                  <Alternatives picks={alternatives} current={group.pick.offer.id} mine={group.languages} device={guide.device}
                    onPick={(id) => {
                      setVoiceChoices({ ...voiceChoices, ...Object.fromEntries(group.languages.map((code) => [code, id])) });
                      setOpen(null);
                    }} />
                )}
              </RoleLine>
            );
          })}
          <SectionLines sections={props.sections} Slot={props.Slot} go={go} />
        </Thread>
        {listen && voices[0] && conversationFeel(listen, voices[0].pick) === "turns" && (
          <p className="vp-meta">{tr("voicepage.result.turns")}</p>
        )}
        <div className="vp-rows">
          <Row label={tr("voicepage.result.prefer")} hint={tr("voicepage.result.preferHint")} itemId="voice.prefer">
            <Select value={draft.priority} label={tr("voicepage.result.prefer")} ariaLabel={tr("voicepage.result.prefer")}
              searchable={false} align="end"
              options={[
                { value: "speed", label: tr("voicepage.result.faster") },
                { value: "balanced", label: tr("voicepage.result.balanced") },
                { value: "accuracy", label: tr("voicepage.result.accurate") },
              ]}
              onChange={(priority) => { setDraft({ ...draft, priority: priority as VoicePriority }); setVoiceChoices({}); setListenChoice(null); }} />
          </Row>
        </div>
        {error && <p className="vp-role-error" role="alert">{error}</p>}
        <div className="vp-actions">
          <Button variant="primary" busy={busy} disabled={!listen} {...(bytes > 0 ? { iconStart: DownloadIcon } : {})} onClick={() => void apply()}>
            {bytes > 0 ? tr("voicepage.result.download", { size: formatSize(bytes) }) : tr("voicepage.result.apply")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => move("privacy")}>{tr("voicepage.setup.back")}</Button>
        </div>
      </div>
    );
  } else if (stage === "progress" && applied) {
    const line = (offer: VoiceOffer, languages: readonly string[], role: "listening" | "voice") => {
      const progress = downloadProgress(downloadsOf(offer));
      const wants = needsSetup(offer, view);
      const failed = progress !== null && progress.failed !== null;
      return (
        <RoleLine key={`${role}:${offer.id}`} role={role} icon={role === "listening" ? MicIcon : SpeakerIcon}
          kicker={tr(role === "listening" ? "voicepage.role.listening" : "voicepage.role.voice")} title={offer.label}
          facts={progress ? progress.text : wants ? tr(needsKey(offer, view) ? "voicepage.fact.needsKey" : "voicepage.fact.needsRegion") : placeFact(offer, guide.device.deviceListening)}
          {...(failed && progress.failed ? { error: progress.failed } : {})}
          {...(progress && !failed ? { progress: { fraction: progress.fraction, label: `${offer.label}: ${progress.text}` } } : {})}
          trailing={failed
            ? <Button variant="ghost" size="sm" busy={busy} onClick={() => void again(offer, languages)}>{tr("voicepage.progress.retry")}</Button>
            : !progress && !wants ? <ReadyMark label={tr("voicepage.progress.ready")} /> : undefined} />
      );
    };
    body = (
      <div className="vp-stack">
        {heading(tr("voicepage.progress.title"))}
        <p className="vp-text">{tr("voicepage.progress.background")}</p>
        <div role="status" aria-live="polite">
          <Thread>
            {line(applied.listen, draft.languages, "listening")}
            {applied.voices.map((voice) => line(voice.offer, voice.languages, "voice"))}
          </Thread>
        </div>
        {error && <p className="vp-role-error" role="alert">{error}</p>}
        {broken && (
          <div className="vp-actions">
            <Button variant="ghost" onClick={() => go({ view: "landing" })}>{tr("voicepage.setup.done")}</Button>
          </div>
        )}
      </div>
    );
  } else if (stage === "key" && applied && keyOffers[0]) {
    const offer = keyOffers[0];
    const languages = offer.id === applied.listen.id ? draft.languages
      : applied.voices.find((voice) => voice.offer.id === offer.id)?.languages ?? draft.languages;
    body = (
      <div className="vp-stack">
        {heading(tr("voicepage.key.title"))}
        <RoleLine role={offer.role === "listen" ? "listening" : "voice"} icon={offer.role === "listen" ? MicIcon : SpeakerIcon}
          kicker={tr(offer.role === "listen" ? "voicepage.role.listening" : "voicepage.role.voice")} title={offer.label}
          head={<OfferHead offer={offer} steps={setupSteps(offer, view)} mine={languages} deviceListening={guide.device.deviceListening} />}>
          <ServiceForm
            key={offer.id}
            offer={offer}
            vendor={vendorOf(offer, view)}
            askKey={needsKey(offer, view)}
            region={regionStepOf(offer, view)}
            busy={busy}
            {...(error ? { error } : {})}
            onSave={(typed) => void again(offer, languages, typed).then((ok) => { if (ok) setKeySaved(true); })}
            onSkip={() => { setError(""); setSkipped([...skipped, offer.id]); }}
          />
        </RoleLine>
      </div>
    );
  } else {
    const heard = applied ? findOffer(view.catalog, applied.listen.id) : undefined;
    body = (
      <div className="vp-stack">
        {heading(tr("voicepage.try.title"))}
        <p className="vp-text">{tr("voicepage.try.say")}</p>
        {keySaved && <p className="vp-meta" role="status">{tr("voicepage.key.saved")}</p>}
        {skipped.length > 0 && <p className="vp-meta">{tr("voicepage.key.later")}</p>}
        <SetupTry engine={view.selection.listenLabel} {...(heard ? { engineWhere: placeShort(heard.placement) } : {})} />
        <div className="vp-actions">
          <Button variant="primary" onClick={() => go({ view: "landing" })}>{tr("voicepage.setup.done")}</Button>
          <button type="button" className="vp-link" onClick={() => go({ view: "listening" })}>{tr("voicepage.try.wrong")}</button>
        </div>
      </div>
    );
  }

  return <div className="vp-stack" ref={region} data-voice-view="setup" data-voice-step={stage}>{body}</div>;
}

/** The last step of setup: say a sentence and hear it read back. Nothing is saved. */
function SetupTry({ engine, engineWhere }: { engine: string; engineWhere?: string }) {
  const run = useVoiceTry({ engine, ...(engineWhere ? { engineWhere } : {}) });
  return (
    <div className="vp-try" ref={run.region} data-voice-try="">
      <div className="vp-actions">
        {run.listening || run.reading ? (
          <Button iconStart={StopIcon} onClick={run.listening ? run.stop : stopSpeaking}>{tr("voicepage.try.stopShort")}</Button>
        ) : (
          <Button iconStart={MicIcon} busy={run.phase === "finishing"} onClick={run.start}>{tr(run.started ? "voicepage.try.again" : "voicepage.try.button")}</Button>
        )}
        <span className="vp-meta" role="status">
          {run.phase === "starting" ? tr("voice.startingMicrophone") : run.phase === "listening" ? tr("voice.listening")
            : run.phase === "finishing" ? tr("voice.transcribing") : run.reading ? tr("voicepage.try.reading") : ""}
        </span>
      </div>
      <p className={`vp-heard${run.text ? "" : " is-empty"}`} aria-live="polite">{run.text ? `\u201c${run.text}\u201d` : tr("voicepage.try.placeholder")}</p>
      {run.error && <p className="vp-role-error" role="alert">{tr("voicepage.try.failed", { error: run.error.text })}</p>}
    </div>
  );
}
