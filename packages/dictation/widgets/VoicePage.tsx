// Settings → Voice: one destination with in-page views. The landing shows who
// hears the person and who answers; each role has its page, setup picks a
// whole configuration, and Engines holds the server's own forms. Other
// packages add their parts through `settings.voice.sections`.

import { useEffect, useState } from "react";
import type { SettingsNavigationTarget } from "@polyth/web-sdk";
import { api } from "@polyth/session/web-api";
import { useVoiceGuide, useVoiceNeeds } from "./voiceGuideState.ts";
import { routeFromTarget, type VoiceRoute, type VoiceSection } from "./voiceRoute.ts";
import VoiceLanding, { VOICE_SECTIONS_SLOT, type SlotComponent, type VoiceViewProps } from "./VoiceLanding.tsx";
import VoiceSetup, { VoiceLanguages } from "./VoiceSetup.tsx";
import VoiceRolePage from "./VoiceRolePage.tsx";
import VoiceModels from "./VoiceModels.tsx";
import VoiceEngines from "./VoiceEngines.tsx";
import { BackLink, ViewHeading, VoiceHeaderContext } from "./voiceParts.tsx";
import { useVoicePrefs } from "./voice.tsx";
import { EmptyState, useSettingsSubpage } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";

interface VoicePageProps {
  settingsTarget?: SettingsNavigationTarget;
  /** The host's slot renderer and the contributed parts, in order. */
  Slot?: SlotComponent;
  listSections?: () => readonly VoiceSection[];
}

/** Whether the server's engine is this browser's recognizer. A paired phone
 *  cannot read the server settings; the capability names the engine instead. */
function useBrowserEngine(selected: string | null | undefined): boolean {
  const prefs = useVoicePrefs();
  const [provider, setProvider] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void api.voiceSettings()
      .then((settings) => (settings as { dictation?: { provider?: string } }).dictation?.provider)
      .catch(() => api.dictationCapability()
        .then((capability) => (capability as { selection?: { provider?: string } }).selection?.provider))
      .then((next) => { if (live) setProvider(next ?? null); }, () => {});
    return () => { live = false; };
  }, [selected, prefs.dictationProvider]);
  return provider === "web-speech";
}

export default function VoicePage({ settingsTarget, Slot, listSections }: VoicePageProps) {
  const sections = listSections?.() ?? [];
  const target = () => routeFromTarget(settingsTarget, sections.map((section) => section.id));
  const [route, setRoute] = useState<VoiceRoute>(target);
  // Moved from inside the page: the new view's heading takes the keyboard.
  const [moved, setMoved] = useState(false);
  const targetKey = `${settingsTarget?.sectionId ?? ""}|${settingsTarget?.itemId ?? ""}`;
  const [seen, setSeen] = useState(targetKey);
  if (seen !== targetKey) {
    setSeen(targetKey);
    setRoute(target());
    setMoved(false);
  }
  const go = (next: VoiceRoute) => { setRoute(next); setMoved(true); };

  const needs = useVoiceNeeds();
  const guide = useVoiceGuide(needs.languages[0] ?? "en");
  const browserEngine = useBrowserEngine(guide.view?.selection.listen);
  const props: VoiceViewProps = { guide, needs, go, sections, Slot, focus: moved, browserEngine };

  // A part can register after this page opened on its id.
  const wanted = settingsTarget?.sectionId;
  const late = !moved && route.view === "landing" && sections.some((section) => section.id === wanted);
  const current: VoiceRoute = late ? { view: "section", id: wanted! } : route;
  const section = current.view === "section" ? sections.find((entry) => entry.id === current.id) : undefined;

  // On a phone the Settings header names the sub-view and the way back.
  const subTitle = current.view === "listening" ? tr("voicepage.role.listening")
    : current.view === "voice" ? tr("voicepage.role.voice")
    : current.view === "section" ? section?.label
    : current.view === "engines" ? tr("voicepage.engines.title")
    : current.view === "models" ? tr("voicepage.models.title")
    : current.view === "languages" ? tr("voicepage.line.languages")
    : current.view === "setup" ? tr("voicepage.setup.title")
    : undefined;
  const toListening = current.view === "models";
  const inHeader = useSettingsSubpage(subTitle ? {
    title: subTitle,
    backLabel: toListening ? tr("voicepage.role.listening") : tr("voicepage.title"),
    onBack: () => go(toListening ? { view: "listening" } : { view: "landing" }),
  } : null);

  let view;
  if (current.view === "engines") {
    view = guide.configurable === false ? (
      <div className="vp-stack" data-voice-view="engines">
        <BackLink onClick={() => go({ view: "landing" })} />
        <ViewHeading title={tr("voicepage.engines.title")} focus={moved} />
        <p className="vp-text">{tr("voicepage.setOnComputer")}</p>
      </div>
    ) : (
      <VoiceEngines tab={current.tab} onTab={(tab) => setRoute({ view: "engines", tab })}
        onBack={() => go({ view: "landing" })} onChanged={guide.reload} focus={moved}
        catalog={guide.view?.catalog} />
    );
  } else if (current.view === "listening" || current.view === "voice") {
    view = <VoiceRolePage key={current.view} {...props} role={current.view} {...(settingsTarget?.itemId ? { itemId: settingsTarget.itemId } : {})} />;
  } else if (current.view === "models") {
    view = <VoiceModels guide={guide} needs={needs} go={go} focus={moved} />;
  } else if (current.view === "section" && section && Slot) {
    view = (
      <div className="vp-stack" data-voice-view="section">
        <BackLink onClick={() => go({ view: "landing" })} />
        <ViewHeading title={section.label} focus={moved} />
        <Slot slot={VOICE_SECTIONS_SLOT} context={{ part: "page", sectionId: section.id, ...(settingsTarget ? { settingsTarget } : {}) }} />
      </div>
    );
  } else if (guide.configurable === null || (guide.loading && !guide.view)) {
    view = <EmptyState compact busy title={tr("settings.voicepage.loading")} />;
  } else if (current.view === "setup") {
    view = <VoiceSetup {...props} />;
  } else if (current.view === "languages") {
    view = <VoiceLanguages {...props} />;
  } else {
    view = <VoiceLanding {...props} />;
  }

  return <div className="pkg-dictation vp-page"><VoiceHeaderContext.Provider value={inHeader}>{view}</VoiceHeaderContext.Provider></div>;
}
