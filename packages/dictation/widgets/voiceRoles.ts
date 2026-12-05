// What each role uses now, in the words a role line shows.

import {
  languageFit,
  type VoiceGuideView,
  type VoiceNeeds,
  type VoiceOffer,
  type VoicePrefs,
  type VoiceStep,
} from "../src/browser.ts";
import { needsRegion, setupSteps } from "./voiceDetails.ts";
import { speakOfferInUse, type VoiceDeviceFacts } from "./voiceGuideClient.ts";
import {
  costFact, downloadProgress, findOffer, gapText, joinFacts, languageName, languagesFact,
  needsKey, offerDownloads, placeFact,
} from "./voiceFacts.ts";
import { healthOf, issueSentence, type VoiceIssue } from "./voiceHealth.ts";
import { tr } from "../../../apps/web/src/i18n/index.ts";

export interface RoleSummary {
  offer: VoiceOffer | undefined;
  title: string;
  facts: string;
  calm: string[];
  progress: { fraction: number | null; label: string } | undefined;
  /** Chosen, but it cannot work until a key is typed. */
  wantsKey: boolean;
  /** Chosen, but it cannot work until its region is chosen. */
  wantsRegion: boolean;
  /** What the choice still needs, for its glyph row. */
  steps: VoiceStep[];
  /** What the choice cannot do yet, as a sentence; null while it can run. */
  state: string | null;
  /** What the server found when it tried the engine. */
  issue: VoiceIssue | null;
  /** The facts without what is missing: where, cost, languages. */
  ok: string;
  /** The words the glyph row does not say: languages, other voices, what is
   *  not ready. */
  rest: string;
}

const uncovered = (offer: VoiceOffer, language: string): string[] =>
  languageFit(offer, language) === 0 ? [gapText({ kind: "language", language })] : [];

export function listeningSummary(view: VoiceGuideView, needs: VoiceNeeds, device: VoiceDeviceFacts): RoleSummary {
  const offer = findOffer(view.catalog, view.selection.listen);
  const progress = offer ? downloadProgress(offerDownloads(offer, view.downloads)) : null;
  const issue = healthOf(view).listenIssue;
  const ready = view.selection.listenReady && !issue;
  const wantsKey = offer !== undefined && !ready && (issue === "needs-key" || issue === "key-rejected" || (!issue && needsKey(offer, view)));
  const wantsRegion = offer !== undefined && !ready && (issue === "needs-region" || (!issue && needsRegion(offer, view)));
  const missing = !ready && tr(wantsKey ? "voicepage.fact.needsKey" : wantsRegion ? "voicepage.fact.needsRegion" : "voicepage.fact.notReady");
  const facts = progress ? progress.text
    : offer ? joinFacts([
      placeFact(offer, device.deviceListening),
      costFact(offer),
      languagesFact(offer, needs.languages),
      offer.autoLanguage && offer.languages.length > 1 && tr("voicepage.fact.detects"),
      missing,
    ])
      : joinFacts([tr("voicepage.fact.custom"), missing]);
  const state = offer === undefined || ready ? null
    : issueSentence(issue, offer.vendor) ?? tr(wantsKey ? "voicepage.state.key" : wantsRegion ? "voicepage.state.region" : "voicepage.state.notReady");
  const ok = offer ? joinFacts([
    placeFact(offer, device.deviceListening),
    costFact(offer),
    languagesFact(offer, needs.languages),
    offer.autoLanguage && offer.languages.length > 1 && tr("voicepage.fact.detects"),
  ]) : facts;
  const calm = offer
    ? [
      ...(healthOf(view).listenLive === false ? [tr("voicepage.fact.afterStop")] : []),
      ...needs.languages.flatMap((language) => uncovered(offer, language)),
      ...(needs.mixed && !offer.mixed ? [gapText({ kind: "no-mixing" })] : []),
    ]
    : [];
  return {
    offer,
    title: offer?.label ?? view.selection.listenLabel,
    facts,
    calm,
    progress: progress && progress.failed === null ? { fraction: progress.fraction, label: progress.text } : undefined,
    wantsKey,
    wantsRegion,
    state,
    issue: issue ?? null,
    ok,
    steps: offer && !ready ? setupSteps(offer, view) : [],
    rest: progress ? progress.text : offer ? joinFacts([
      languagesFact(offer, needs.languages),
      offer.autoLanguage && offer.languages.length > 1 && tr("voicepage.fact.detects"),
      !ready && !wantsKey && !wantsRegion && tr("voicepage.fact.notReady"),
    ]) : facts,
  };
}

const engineName = (engine: VoicePrefs["ttsEngine"]): string =>
  tr(engine === "local" ? "settings.voicepage.engineLocal"
    : engine === "server" ? "voicepage.keys.customServer"
      : "voicepage.fact.deviceVoices");

export function speakingSummary(view: VoiceGuideView, needs: VoiceNeeds, prefs: VoicePrefs): RoleSummary {
  const main = needs.languages[0];
  const id = speakOfferInUse(view, prefs, main);
  const offer = findOffer(view.catalog, id);
  const progress = offer ? downloadProgress(offerDownloads(offer, view.downloads)) : null;
  const others: string[] = [];
  const calm: string[] = [];
  for (const language of needs.languages.slice(1)) {
    const other = findOffer(view.catalog, speakOfferInUse(view, prefs, language));
    if (other && other.id !== id) {
      others.push(tr("voicepage.fact.otherVoice", { language: languageName(language), voice: other.label }));
    } else if (offer) calm.push(...uncovered(offer, language));
  }
  if (offer && main) calm.unshift(...uncovered(offer, main));
  const issue = healthOf(view).speakIssue;
  const wantsKey = offer !== undefined && (issue === "needs-key" || issue === "key-rejected" || (!issue && needsKey(offer, view)));
  const wantsRegion = offer !== undefined && (issue === "needs-region" || (!issue && needsRegion(offer, view)));
  const engine = main ? prefs.voiceByLanguage?.[main]?.engine ?? prefs.ttsEngine : prefs.ttsEngine;
  const facts = progress ? progress.text
    : offer ? joinFacts([
      placeFact(offer),
      costFact(offer),
      wantsKey && tr("voicepage.fact.needsKey"),
      wantsRegion && tr("voicepage.fact.needsRegion"),
      languagesFact(offer, needs.languages),
      ...others,
    ])
      : joinFacts([tr("voicepage.fact.custom"), ...others]);
  const state = offer && issueSentence(issue, offer.vendor)
    || (wantsKey ? tr("voicepage.state.key") : wantsRegion ? tr("voicepage.state.region") : null);
  const ok = offer ? joinFacts([placeFact(offer), costFact(offer), languagesFact(offer, needs.languages), ...others]) : facts;
  return {
    offer,
    title: offer?.label ?? engineName(engine),
    facts,
    calm,
    progress: progress && progress.failed === null ? { fraction: progress.fraction, label: progress.text } : undefined,
    wantsKey,
    wantsRegion,
    state,
    issue: issue ?? null,
    ok,
    steps: offer ? setupSteps(offer, view) : [],
    rest: progress ? progress.text : offer ? joinFacts([languagesFact(offer, needs.languages), ...others]) : facts,
  };
}
