// The pieces the Voice destination is drawn from: a role line (what does one
// job, and where), headings that take focus when a view opens, the way back,
// and the settings that sit under a role.

import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { setVoicePrefs, useVoicePrefs } from "./voice.tsx";
import { Row } from "../../../apps/web/src/components/settings/parts.tsx";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import {
  ChevronLeftIcon, ChevronRightIcon, Icon, Select,
} from "../../../apps/web/src/components/ui/index.ts";

/** True while the host's phone header shows the sub-view's title and Back
 *  (`useSettingsSubpage`): the page then draws neither. */
export const VoiceHeaderContext = createContext(false);

/** A heading inside the page; `focus` moves the keyboard there when a view
 *  opens from within the page (never on the first load, which belongs to the
 *  shell). */
export function ViewHeading({ title, note, focus = false, describedBy }: {
  title: string;
  note?: ReactNode;
  focus?: boolean;
  describedBy?: string;
}) {
  const ref = useRef<HTMLHeadingElement | null>(null);
  const inHeader = useContext(VoiceHeaderContext);
  useEffect(() => {
    if (focus && !inHeader) ref.current?.focus();
  }, [focus, title, inHeader]);
  if (inHeader) return note ? <div className="vp-head"><span className="vp-meta">{note}</span></div> : null;
  return (
    <div className="vp-head">
      <h2 ref={ref} className="vp-h2" tabIndex={-1} {...(describedBy ? { "aria-describedby": describedBy } : {})}>{title}</h2>
      {note && <span className="vp-meta">{note}</span>}
    </div>
  );
}

/** Back to the destination's landing, or to the view named by `label`. */
export function BackLink({ onClick, label }: { onClick: () => void; label?: string }) {
  if (useContext(VoiceHeaderContext)) return null;
  return (
    <button type="button" className="vp-back" aria-label={label ? tr("voicepage.backTo", { name: label }) : tr("voicepage.back")} onClick={onClick}>
      <Icon icon={ChevronLeftIcon} size="sm" />
      <span>{label ?? tr("voicepage.title")}</span>
    </button>
  );
}

/** A quiet link to another part of the page. */
export function MoreLink({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="vp-more" onClick={onClick}>
      <span>{label}</span>
      <Icon icon={ChevronRightIcon} size="sm" />
    </button>
  );
}

export { RoleLine, type RoleProgress } from "./voiceRoleLine.tsx";

export function ReadyMark({ label }: { label: string }) {
  return <span className="vp-ready">{label}</span>;
}

/** A setting whose current value opens another view to change it. */
export function ValueButton({ value, label, onClick }: { value: string; label: string; onClick: () => void }) {
  return (
    <button type="button" className="vp-value" aria-label={`${label}: ${value}`} onClick={onClick}>
      <span className="vp-value-text">{value}</span>
      <Icon icon={ChevronRightIcon} size="sm" />
    </button>
  );
}

/** Live words while speaking, or one recording transcribed after the mic
 *  stops. A recording always goes through the server's engine, so browser
 *  recognition (which hands over no audio) can only run live. */
export function WhileTalkingRow({ browserEngine, afterStop = false }: { browserEngine: boolean; /** The engine in use only hands over text after the person stops. */ afterStop?: boolean }) {
  const stored = useVoicePrefs().dictationMode;
  const mode = afterStop ? "record" : stored;
  // Only the lock needs words: the choice names itself.
  const hint = afterStop ? tr("voicepage.state.afterStopReason")
    : browserEngine ? tr("settings.voicepage.dictationModeBrowserOnly") : undefined;
  // With browser recognition only live works. The control stays usable while
  // "record" is stored (another device may have chosen it) so it can be undone.
  const locked = afterStop || (browserEngine && mode === "live");
  const label = tr("voicepage.line.whileTalking");
  return (
    <Row label={label} {...(hint ? { hint } : {})} itemId="voice.dictation-mode" disabled={locked}>
      <Select
        value={mode}
        label={label}
        ariaLabel={label}
        disabled={locked}
        searchable={false}
        align="end"
        options={[
          { value: "live", label: tr("voicepage.line.live") },
          { value: "record", label: tr("voicepage.line.record") },
        ]}
        onChange={(next) => setVoicePrefs({ dictationMode: next === "record" ? "record" : "live" })}
      />
    </Row>
  );
}

const SPEEDS: ReadonlyArray<[number, "voicepage.speed.slower" | "voicepage.speed.normal" | "voicepage.speed.faster" | "voicepage.speed.fastest"]> = [
  [0.8, "voicepage.speed.slower"],
  [1, "voicepage.speed.normal"],
  [1.2, "voicepage.speed.faster"],
  [1.5, "voicepage.speed.fastest"],
];

export function SpeedRow() {
  const rate = useVoicePrefs().rate;
  const label = tr("voicepage.line.speed");
  const options = SPEEDS.map(([value, key]) => ({ value: String(value), label: tr(key) }));
  // A speed picked with an earlier, finer control is shown as it is.
  if (!SPEEDS.some(([value]) => value === rate)) options.push({ value: String(rate), label: tr("settings.voicepage.value", { value: rate }) });
  return (
    <Row label={label} itemId="voice.speed">
      <Select value={String(rate)} label={label} ariaLabel={label} searchable={false} align="end" options={options}
        onChange={(next) => setVoicePrefs({ rate: Number(next) })} />
    </Row>
  );
}

export function LongRepliesRow() {
  const summarize = useVoicePrefs().summarize;
  const label = tr("voicepage.line.longReplies");
  return (
    <Row label={label} itemId="voice.summarize">
      <Select value={summarize ? "summarize" : "full"} label={label} ariaLabel={label} searchable={false} align="end"
        options={[
          { value: "summarize", label: tr("voicepage.line.summarize") },
          { value: "full", label: tr("voicepage.line.readFull") },
        ]}
        onChange={(next) => setVoicePrefs({ summarize: next === "summarize" })} />
    </Row>
  );
}

export { ServiceForm, HowTo } from "./voiceService.tsx";
