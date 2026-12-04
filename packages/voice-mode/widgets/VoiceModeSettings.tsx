// Conversation settings. Only conversation behavior lives here; listening and
// voice are chosen on the Voice page. Replies (spoken or silent) is switched in
// the voice window itself. Choices are Select rows, so the accent stays with
// the switches.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button, Select, TextInput } from "@polyth/web/ui";
import { isImeComposing } from "@polyth/web-sdk";
import { PageHead, Row, Section, Toggle } from "../../../apps/web/src/components/settings/parts.tsx";
import { parsePhraseList, type VoiceCommandId, type VoiceCommandPhrases } from "../src/commands.ts";
import { parseApprovalPhraseList, type ApprovalPhraseId, type ApprovalPhrases } from "../src/approvals.ts";
import { WAKE_TEACH_COUNT, addWakeVariant, type StandbyPlace } from "../src/standby.ts";
import { averageLatency, type VoiceTurnLatency } from "../src/latency.ts";
import type { NarrationStatus } from "../src/narrateRoutes.ts";
import type {
  VoiceApprovals,
  VoiceBargeIn,
  VoiceCorrections,
  VoiceNarrationCadence,
  VoiceNarrator,
  VoicePause,
  VoicePresentation,
  VoiceRecognitionChoice,
  VoiceStandby,
  VoiceStandbyAfter,
  VoiceThoughts,
  VoiceTurnTaking,
} from "../src/prefs.ts";
import { formatVoiceString, type VoiceModeStrings } from "../src/strings.ts";
import { getVoiceModePrefs, setVoiceModePrefs, useVoiceModePrefs } from "./prefsStore.ts";

/** Phrases edited as a comma list and saved on blur. */
function PhraseListField({ itemId, label, hint, phrases, disabled, parse, onSave }: {
  itemId: string;
  label: string;
  hint: string;
  phrases: readonly string[];
  disabled: boolean;
  parse(text: string): string[];
  onSave(next: string[]): void;
}) {
  const joined = phrases.join(", ");
  const [draft, setDraft] = useState(joined);
  useEffect(() => { setDraft(joined); }, [joined]);
  const save = () => {
    const next = parse(draft);
    if (next.join(", ") === joined) {
      setDraft(joined);
      return;
    }
    onSave(next);
  };
  return (
    <Row label={label} hint={hint} itemId={itemId} layout="stacked" disabled={disabled}>
      <TextInput
        className="voice-command-phrases"
        value={draft}
        disabled={disabled}
        aria-label={label}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => { if (isImeComposing(event)) return; if (event.key === "Enter") event.currentTarget.blur(); }}
      />
    </Row>
  );
}

/** One command's phrases. */
function PhraseField({ id, label, hint, phrases, disabled }: {
  id: VoiceCommandId;
  label: string;
  hint: string;
  phrases: readonly string[];
  disabled: boolean;
}) {
  return (
    <PhraseListField itemId={`voice-mode.command.${id}`} label={label} hint={hint} phrases={phrases} disabled={disabled}
      parse={parsePhraseList}
      onSave={(next) => setVoiceModePrefs({ commandPhrases: { ...getVoiceModePrefs().commandPhrases, [id]: next } })} />
  );
}

/** Whether standby may run with the current listening engine, and why not. */
export type StandbyCheck = { place: StandbyPlace } | { place: null; reason: "online" | "unknown" };

/** Start by voice: Off or a wake phrase, taught through the conversation's
 *  own recognizer on a private route, and shown as it was heard. */
function StartByVoice({ strings, check, hearPhrase }: {
  strings: VoiceModeStrings;
  /** Undefined while it is being read. */
  check: StandbyCheck | undefined;
  hearPhrase(signal: AbortSignal): Promise<string>;
}) {
  const prefs = useVoiceModePrefs();
  const [teaching, setTeaching] = useState<{ step: number; total: number; error: string | null } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
  const place = check?.place ?? null;
  const listening = !!teaching && !teaching.error;

  /** Hear the phrase `count` times; each heard variant is kept and shown. */
  const teach = async (count: number, turnOn: boolean) => {
    abortRef.current?.abort();
    const abort = new AbortController();
    abortRef.current = abort;
    for (let step = 1; step <= count; step++) {
      setTeaching({ step, total: count, error: null });
      let heard = "";
      try {
        heard = await hearPhrase(abort.signal);
      } catch {
        heard = "";
      }
      if (abort.signal.aborted) return;
      const next = addWakeVariant(getVoiceModePrefs().wakePhrases, heard);
      if (!next) {
        setTeaching({ step, total: count, error: strings.wakeTeachFailed });
        return;
      }
      setVoiceModePrefs({ wakePhrases: next });
    }
    abortRef.current = null;
    setTeaching(null);
    if (turnOn && getVoiceModePrefs().wakePhrases.length) setVoiceModePrefs({ standby: "wake" });
  };
  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setTeaching(null);
  };
  const remove = (phrase: string) => {
    const next = prefs.wakePhrases.filter((item) => item !== phrase);
    // Standby cannot stay on without a phrase to wake it.
    setVoiceModePrefs({ wakePhrases: next, ...(next.length ? {} : { standby: "off" as const }) });
  };
  const unavailable = check && !check.place
    ? check.reason === "online" ? strings.standbyUnavailable : strings.standbyUnknown
    : "";
  const status = teaching
    ? teaching.error ?? formatVoiceString(strings.wakeTeachPrompt, { n: String(teaching.step), total: String(teaching.total) })
    : "";
  return (
    <Section title={strings.startTitle} hint={strings.startHint}>
      <Choice<VoiceStandby>
        itemId="voice-mode.standby"
        label={strings.standbyLabel}
        hint={unavailable || strings.standbyHint}
        value={place ? prefs.standby : "off"}
        disabled={!place || listening}
        options={[["off", strings.standbyOff], ["wake", strings.standbyWake]]}
        onChange={(standby) => {
          if (standby === "off") {
            cancel();
            setVoiceModePrefs({ standby });
          } else if (prefs.wakePhrases.length) {
            setVoiceModePrefs({ standby });
          } else {
            void teach(WAKE_TEACH_COUNT, true);
          }
        }}
      />
      {place && (prefs.wakePhrases.length > 0 || teaching) && (
        <Row label={strings.wakePhrasesLabel} hint={teaching ? strings.wakeTeachIntro : strings.wakePhrasesHint}
          itemId="voice-mode.wake-phrases" layout="stacked">
          <div className="voice-wake">
            {prefs.wakePhrases.length > 0 && (
              <ul className="voice-wake-list">
                {prefs.wakePhrases.map((phrase) => (
                  <li key={phrase} className="voice-wake-item">
                    <bdi className="voice-wake-phrase">{phrase}</bdi>
                    <Button size="sm" variant="ghost" aria-label={formatVoiceString(strings.wakeRemoveLabel, { phrase })}
                      disabled={listening} onClick={() => remove(phrase)}>
                      {strings.wakeRemove}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className="voice-wake-actions">
              {status && (
                <span className="voice-wake-status" role="status" data-error={teaching?.error ? "true" : undefined}>
                  {listening ? `${status} · ${strings.wakeTeachListening}` : status}
                </span>
              )}
              {listening
                ? <Button size="sm" variant="ghost" onClick={cancel}>{strings.wakeCancel}</Button>
                : <Button size="sm" variant="ghost" onClick={() => void teach(1, prefs.standby === "wake" || !prefs.wakePhrases.length)}>
                    {prefs.wakePhrases.length ? strings.wakeSayAgain : strings.wakeTeachStart}
                  </Button>}
            </div>
          </div>
        </Row>
      )}
      <Choice<`${VoiceStandbyAfter}`>
        itemId="voice-mode.standby-after"
        label={strings.standbyAfterLabel}
        hint={strings.standbyAfterHint}
        value={`${prefs.standbyAfter}`}
        disabled={!place || prefs.standby !== "wake"}
        options={[["10", strings.standbyAfter10], ["20", strings.standbyAfter20], ["60", strings.standbyAfter60]]}
        onChange={(value) => setVoiceModePrefs({ standbyAfter: Number(value) as VoiceStandbyAfter })}
      />
    </Section>
  );
}

/** One setting chosen from a short list. */
function Choice<T extends string>({ itemId, label, hint, value, options, disabled = false, onChange }: {
  itemId: string;
  label: string;
  hint: string;
  value: T;
  options: ReadonlyArray<[T, string]>;
  disabled?: boolean;
  onChange(value: T): void;
}) {
  return (
    <Row label={label} hint={hint} itemId={itemId} disabled={disabled}>
      <Select
        label={label}
        ariaLabel={`${label}: ${options.find(([id]) => id === value)?.[1] ?? value}`}
        value={value}
        disabled={disabled}
        searchable={false}
        align="end"
        options={options.map(([id, text]) => ({ value: id, label: text }))}
        onChange={(next) => onChange(next as T)}
      />
    </Row>
  );
}

/** Milliseconds as seconds with one decimal ("1.4"), in the page's locale. */
const seconds = (ms: number, strings: VoiceModeStrings): string =>
  formatVoiceString(strings.latencySeconds, { value: (Math.max(0, ms) / 1000).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });

/** The steps of one turn, offered on hover. */
const breakdown = (entry: Pick<VoiceTurnLatency, "pause" | "recognition" | "sending" | "agent" | "voice">, strings: VoiceModeStrings): string =>
  formatVoiceString(strings.latencyBreakdown, {
    pause: seconds(entry.pause, strings),
    recognition: seconds(entry.recognition, strings),
    sending: seconds(entry.sending, strings),
    agent: seconds(entry.agent, strings),
    voice: seconds(entry.voice, strings),
  });

/** Where the engines come from, and end of speech → first reply sound for the
 *  last measured turn and the recent mean. Measured in this browser only. */
function Footer({ strings, latency }: { strings: VoiceModeStrings; latency: LatencySource }) {
  const list = useSyncExternalStore(latency.subscribe, latency.get, latency.get);
  const last = list.at(-1);
  const average = averageLatency(list);
  return (
    <footer className="voice-settings-footer ui-meta" data-settings-item="voice-mode.latency">
      <span>{strings.footerChoices}</span>
      {last && average && (
        <span className="voice-settings-latency" title={breakdown(list.length > 1 ? average : last, strings)}>
          {list.length > 1
            ? formatVoiceString(strings.latencyFooter, { last: seconds(last.total, strings), average: seconds(average.total, strings) })
            : formatVoiceString(strings.latencyFooterLast, { last: seconds(last.total, strings) })}
        </span>
      )}
    </footer>
  );
}

interface LatencySource {
  get(): readonly VoiceTurnLatency[];
  subscribe(listener: () => void): () => void;
}

export default function VoiceModeSettings({
  strings, openSmallModelSettings, loadNarrationStatus, commandPhrases, latency,
  standbyCheck, hearPhrase, approvalPhrases,
}: {
  strings: VoiceModeStrings;
  /** Settings → Sessions → Small model. */
  openSmallModelSettings(): void;
  /** Whether the account has a small model; null when it cannot be read. */
  loadNarrationStatus(): Promise<NarrationStatus | null>;
  /** The phrases in effect (custom or the language defaults). */
  commandPhrases(): VoiceCommandPhrases;
  /** This device's measured turns. */
  latency: LatencySource;
  /** Where standby could listen with the current engine; absent: never. */
  standbyCheck?(): Promise<StandbyCheck>;
  /** Hear one utterance through the conversation's private route. */
  hearPhrase?(signal: AbortSignal): Promise<string>;
  /** The allow/deny/repeat phrases in effect. */
  approvalPhrases?(): ApprovalPhrases;
}) {
  const prefs = useVoiceModePrefs();
  const phrases = commandPhrases();
  const commandsOff = !prefs.commands;
  // Full thoughts are read as they stream; the cadence paces steps and brief thoughts.
  const narrationOff = !prefs.actions && prefs.thoughts !== "brief";
  const [status, setStatus] = useState<NarrationStatus | null>(null);
  const wantsModel = prefs.narrator === "model";
  const routes = prefs.corrections === "auto";
  const asksModel = wantsModel || routes;
  useEffect(() => {
    if (!asksModel) return;
    let live = true;
    void loadNarrationStatus().then((value) => { if (live) setStatus(value); });
    return () => { live = false; };
  }, [asksModel, loadNarrationStatus]);
  const [standby, setStandby] = useState<StandbyCheck | undefined>(standbyCheck ? undefined : { place: null, reason: "unknown" });
  useEffect(() => {
    if (!standbyCheck) return;
    let live = true;
    void standbyCheck().then((value) => { if (live) setStandby(value); }, () => { if (live) setStandby({ place: null, reason: "unknown" }); });
    return () => { live = false; };
  }, [standbyCheck]);
  const answers = approvalPhrases?.();
  const commandRows: Array<[VoiceCommandId, string, string]> = [
    ["stop", strings.commandStop, ""],
    ["sendNow", strings.commandSendNow, strings.commandSendNowHint],
    ["send", strings.commandSend, strings.commandSendHint],
    ["cancel", strings.commandCancel, strings.commandCancelHint],
    ["status", strings.commandStatus, strings.commandStatusHint],
  ];
  const answerRows: Array<[ApprovalPhraseId, string]> = [
    ["allow", strings.approvalAllowLabel],
    ["deny", strings.approvalDenyLabel],
    ["repeat", strings.approvalRepeatLabel],
  ];
  return (
    <div className="pkg-voice-mode">
      <PageHead blurb={strings.settingsBlurb} />
      <Section title={strings.turnsTitle}>
        <Choice<VoiceTurnTaking>
          itemId="voice-mode.turn-taking"
          label={strings.turnTaking}
          hint={strings.turnTakingHint}
          value={prefs.turnTaking}
          options={[["auto", strings.turnAuto], ["manual", strings.turnManual]]}
          onChange={(turnTaking) => setVoiceModePrefs({ turnTaking })}
        />
        <Choice<VoicePause>
          itemId="voice-mode.pause"
          label={strings.pause}
          hint={strings.pauseHint}
          value={prefs.pause}
          disabled={prefs.turnTaking === "manual"}
          options={[["quick", strings.pauseQuick], ["normal", strings.pauseNormal], ["patient", strings.pausePatient]]}
          onChange={(pause) => setVoiceModePrefs({ pause })}
        />
        <Choice<VoiceBargeIn>
          itemId="voice-mode.barge-in"
          label={strings.bargeIn}
          hint={strings.bargeInHint}
          value={prefs.bargeIn}
          disabled={prefs.feedback === "silent"}
          options={[["auto", strings.bargeInAuto], ["on", strings.bargeInOn], ["off", strings.bargeInOff]]}
          onChange={(bargeIn) => setVoiceModePrefs({ bargeIn })}
        />
        <Choice<VoiceRecognitionChoice>
          itemId="voice-mode.recognition"
          label={strings.recognition}
          hint={strings.recognitionHint}
          value={prefs.recognition}
          options={[["dictation", strings.recognitionDictation], ["browser", strings.recognitionBrowser]]}
          onChange={(recognition) => setVoiceModePrefs({ recognition })}
        />
        <Choice<VoicePresentation>
          itemId="voice-mode.presentation"
          label={strings.presentation}
          hint={strings.presentationHint}
          value={prefs.presentation}
          options={[["compact", strings.presentationCompact], ["immersive", strings.presentationImmersive]]}
          onChange={(presentation) => setVoiceModePrefs({ presentation })}
        />
        <Row label={strings.captions} hint={strings.captionsHint} itemId="voice-mode.captions">
          <Toggle on={prefs.captions} onChange={(captions) => setVoiceModePrefs({ captions })} label={strings.captions} />
        </Row>
        <Row label={strings.sounds} hint={strings.soundsHint} itemId="voice-mode.sounds" disabled={prefs.feedback === "silent"}>
          <Toggle on={prefs.sounds && prefs.feedback !== "silent"} disabled={prefs.feedback === "silent"}
            onChange={(sounds) => setVoiceModePrefs({ sounds })} label={strings.sounds} />
        </Row>
      </Section>
      <StartByVoice strings={strings} check={standby} hearPhrase={hearPhrase ?? (async () => "")} />
      <Section title={strings.whileWorking} hint={strings.whileWorkingHint}>
        <Row label={strings.acknowledge} hint={strings.acknowledgeHint} itemId="voice-mode.acknowledge" disabled={prefs.feedback === "silent"}>
          <Toggle on={prefs.acknowledge && prefs.feedback !== "silent"} disabled={prefs.feedback === "silent"}
            onChange={(acknowledge) => setVoiceModePrefs({ acknowledge })} label={strings.acknowledge} />
        </Row>
        <Choice<VoiceThoughts>
          itemId="voice-mode.thoughts"
          label={strings.thoughts}
          hint={strings.thoughtsHint}
          value={prefs.thoughts}
          options={[["off", strings.thoughtsOff], ["brief", strings.thoughtsBrief], ["full", strings.thoughtsFull]]}
          onChange={(thoughts) => setVoiceModePrefs({ thoughts })}
        />
        <Row label={strings.actions} hint={strings.actionsHint} itemId="voice-mode.actions">
          <Toggle on={prefs.actions} onChange={(actions) => setVoiceModePrefs({ actions })} label={strings.actions} />
        </Row>
        <Choice<VoiceNarrationCadence>
          itemId="voice-mode.cadence"
          label={strings.cadence}
          hint={strings.cadenceHint}
          value={prefs.narrationCadence}
          disabled={narrationOff}
          options={[["key", strings.cadenceKey], ["every", strings.cadenceEvery]]}
          onChange={(narrationCadence) => setVoiceModePrefs({ narrationCadence })}
        />
        <Choice<VoiceNarrator>
          itemId="voice-mode.narrator"
          label={strings.narrator}
          hint={strings.narratorHint}
          value={prefs.narrator}
          disabled={narrationOff}
          options={[["templates", strings.narratorTemplates], ["model", strings.narratorModel]]}
          onChange={(narrator) => setVoiceModePrefs({ narrator })}
        />
        {wantsModel && status && (
          <Row
            label={status.configured ? formatVoiceString(strings.narratorModelReady, { model: status.label ?? "" }) : strings.narratorModelMissing}
            itemId="voice-mode.narrator-model"
            disabled={narrationOff}
          >
            <Button size="sm" variant="ghost" onClick={openSmallModelSettings}>
              {status.configured ? strings.narratorChange : strings.narratorSetUp}
            </Button>
          </Row>
        )}
        <Choice<VoiceCorrections>
          itemId="voice-mode.corrections"
          label={strings.corrections}
          hint={strings.correctionsHint}
          value={prefs.corrections}
          options={[["auto", strings.correctionsAuto], ["off", strings.correctionsOff]]}
          onChange={(corrections) => setVoiceModePrefs({ corrections })}
        />
        {routes && status && !status.configured && (
          <Row label={strings.correctionsModelMissing} itemId="voice-mode.corrections-model">
            <Button size="sm" variant="ghost" onClick={openSmallModelSettings}>{strings.narratorSetUp}</Button>
          </Row>
        )}
        <Choice<VoiceApprovals>
          itemId="voice-mode.approvals"
          label={strings.approvals}
          hint={strings.approvalsHint}
          value={prefs.approvals}
          options={[["screen", strings.approvalsScreen], ["voice", strings.approvalsVoice]]}
          onChange={(approvals) => setVoiceModePrefs({ approvals })}
        />
        {prefs.approvals === "voice" && answers && answerRows.map(([id, label]) => (
          <PhraseListField key={id} itemId={`voice-mode.approval.${id}`} label={label} hint={strings.approvalPhrasesHint}
            phrases={answers[id]} disabled={prefs.feedback === "silent"} parse={parseApprovalPhraseList}
            onSave={(next) => setVoiceModePrefs({ approvalPhrases: { ...getVoiceModePrefs().approvalPhrases, [id]: next } })} />
        ))}
      </Section>
      <Section
        title={strings.commandsTitle}
        hint={strings.commandPhrasesHint}
        action={Object.keys(prefs.commandPhrases).length
          ? <Button size="sm" variant="ghost" onClick={() => setVoiceModePrefs({ commandPhrases: {} })}>{strings.resetCommands}</Button>
          : undefined}
      >
        <Row label={strings.commands} hint={strings.commandsHint} itemId="voice-mode.commands">
          <Toggle on={prefs.commands} onChange={(commands) => setVoiceModePrefs({ commands })} label={strings.commands} />
        </Row>
        {commandRows.map(([id, label, hint]) => (
          <PhraseField key={id} id={id} label={label} hint={hint} phrases={phrases[id]} disabled={commandsOff} />
        ))}
      </Section>
      <Footer strings={strings} latency={latency} />
    </div>
  );
}
