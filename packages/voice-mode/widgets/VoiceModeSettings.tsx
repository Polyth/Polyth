// Conversation settings, drawn as one turn on the shared Voice thread: waiting,
// you speak, while the agent works, spoken commands, on screen. Only
// conversation behavior lives here; listening and voice are chosen on the Voice
// page, and Replies (spoken or silent) is switched in the voice window itself.
// Every row is one line, the name left and the value right. A hint stays under
// a row only where it states a consequence; the other explanations sit behind
// the page's help toggle.
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  BotIcon, Button, CaptionsIcon, ChevronLeftIcon, ChevronRightIcon, ClockIcon, CommandIcon, HelpIcon, Icon,
  IconButton, MicIcon, Select, TextInput,
} from "@polyth/web/ui";
import { isImeComposing } from "@polyth/web-sdk";
import { Station, Thread } from "@polyth/dictation/voice-runtime";
import { Toggle } from "../../../apps/web/src/components/settings/parts.tsx";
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

/** Whether the page's help toggle is on: the hidden explanations show. */
const ExplainContext = createContext(false);

/** One line: the name (and its hints) left, the control right. `hint` is a
 *  consequence and always shows; `help` shows only while the toggle is on. */
function Line({ itemId, label, hint, help, dim = false, children }: {
  itemId: string;
  label: string;
  hint?: ReactNode;
  help?: string;
  /** No effect right now: quiet words, the control disabled by the caller. */
  dim?: boolean;
  children: ReactNode;
}) {
  const explain = useContext(ExplainContext) && !!help;
  return (
    <div className={`voice-cv-row${dim ? " is-off" : ""}${hint || explain ? " is-stack" : ""}`} data-settings-item={itemId}>
      <span className="voice-cv-label">
        {label}
        {hint && <span className="voice-cv-hint">{hint}</span>}
        {explain && <span className="voice-cv-hint">{help}</span>}
      </span>
      {children}
    </div>
  );
}

/** A quiet in-text action, as in “Your small model decides · Change”. */
function HintLink({ onClick, children }: { onClick(): void; children: ReactNode }) {
  return <button type="button" className="voice-cv-link" onClick={onClick}>{children}</button>;
}

/** One setting chosen from a short list: the value is the Select's trigger. */
function Choice<T extends string>({ itemId, label, hint, help, value, options, disabled = false, onChange }: {
  itemId: string;
  label: string;
  hint?: ReactNode;
  help?: string;
  value: T;
  options: ReadonlyArray<[T, string]>;
  disabled?: boolean;
  onChange(value: T): void;
}) {
  return (
    <Line itemId={itemId} label={label} dim={disabled} {...(hint ? { hint } : {})} {...(help ? { help } : {})}>
      <Select
        className="voice-cv-select"
        label={label}
        ariaLabel={`${label}: ${options.find(([id]) => id === value)?.[1] ?? value}`}
        value={value}
        disabled={disabled}
        searchable={false}
        align="end"
        options={options.map(([id, text]) => ({ value: id, label: text }))}
        onChange={(next) => onChange(next as T)}
      />
    </Line>
  );
}

function Switch({ itemId, label, help, on, disabled = false, onChange }: {
  itemId: string;
  label: string;
  help?: string;
  on: boolean;
  disabled?: boolean;
  onChange(on: boolean): void;
}) {
  return (
    <Line itemId={itemId} label={label} dim={disabled} {...(help ? { help } : {})}>
      <Toggle on={on} disabled={disabled} onChange={onChange} label={label} />
    </Line>
  );
}

/** The first phrases of a list, as many as fit on a line. */
const preview = (list: readonly string[]): string => list.length > 2 ? `${list.slice(0, 2).join(", ")}, …` : list.join(", ");

/** A line whose value opens an editor: the phrases it holds, then a chevron. */
function OpenLine({ itemId, label, help, value, disabled = false, onOpen }: {
  itemId: string;
  label: string;
  help?: string;
  value: string;
  disabled?: boolean;
  onOpen(): void;
}) {
  return (
    <Line itemId={itemId} label={label} dim={disabled} {...(help ? { help } : {})}>
      <button type="button" className="voice-cv-value" aria-label={`${label}: ${value}`} disabled={disabled} onClick={onOpen}>
        <bdi className="voice-cv-phrase">{value}</bdi>
        <Icon icon={ChevronRightIcon} size="sm" />
      </button>
    </Line>
  );
}

/** Whether standby may run with the current listening engine, and why not.
 *  `engine` names the engine that sends the audio, when it can be told. */
export type StandbyCheck = { place: StandbyPlace } | { place: null; reason: "online" | "unknown"; engine?: string };

/** What it takes to teach the wake phrase: the conversation's own recognizer
 *  hears it on a private route and each variant is kept as it was heard. */
function useWakeTeaching(strings: VoiceModeStrings, hearPhrase: (signal: AbortSignal) => Promise<string>) {
  const [teaching, setTeaching] = useState<{ step: number; total: number; error: string | null } | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);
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
    const next = getVoiceModePrefs().wakePhrases.filter((item) => item !== phrase);
    // Standby cannot stay on without a phrase to wake it.
    setVoiceModePrefs({ wakePhrases: next, ...(next.length ? {} : { standby: "off" as const }) });
  };
  const status = teaching
    ? teaching.error ?? formatVoiceString(strings.wakeTeachPrompt, { n: String(teaching.step), total: String(teaching.total) })
    : "";
  return { teaching, listening, teach, cancel, remove, status };
}

type Editor =
  | { kind: "command"; id: VoiceCommandId }
  | { kind: "approval"; id: ApprovalPhraseId }
  | { kind: "wake" };

/** The way back from an editor, to the page it was opened from. */
function EditorHead({ title, strings, onBack }: { title: string; strings: VoiceModeStrings; onBack(): void }) {
  return (
    <>
      <button type="button" className="voice-cv-back" onClick={onBack}>
        <Icon icon={ChevronLeftIcon} size="sm" />
        <span>{strings.conversation}</span>
      </button>
      <h3 className="voice-cv-heading">{title}</h3>
    </>
  );
}

/** One list of phrases, edited as a comma list and saved on blur. */
function PhraseEditor({ itemId, title, hint, phrases, disabled, parse, strings, onSave, onReset, onBack }: {
  itemId: string;
  title: string;
  hint: string;
  phrases: readonly string[];
  disabled: boolean;
  parse(text: string): string[];
  strings: VoiceModeStrings;
  onSave(next: string[]): void;
  /** Present while the list is custom: back to the language defaults. */
  onReset?(): void;
  onBack(): void;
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
    <div className="voice-cv-editor" data-settings-item={itemId}>
      <EditorHead title={title} strings={strings} onBack={onBack} />
      <p className="voice-cv-facts">{hint}</p>
      <TextInput
        value={draft}
        disabled={disabled}
        aria-label={title}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => { if (isImeComposing(event)) return; if (event.key === "Enter") event.currentTarget.blur(); }}
      />
      {onReset && <Button size="sm" variant="ghost" className="voice-cv-reset" onClick={onReset}>{strings.resetCommands}</Button>}
    </div>
  );
}

/** The wake phrase: what was heard, said again, removed — and taught. */
function WakeEditor({ strings, place, teacher, onBack }: {
  strings: VoiceModeStrings;
  place: StandbyPlace | null;
  teacher: ReturnType<typeof useWakeTeaching>;
  onBack(): void;
}) {
  const prefs = useVoiceModePrefs();
  const { teaching, listening, teach, cancel, remove, status } = teacher;
  return (
    <div className="voice-cv-editor" data-settings-item="voice-mode.wake-phrases">
      <EditorHead title={strings.wakePhrasesLabel} strings={strings} onBack={onBack} />
      <p className="voice-cv-facts">{teaching ? strings.wakeTeachIntro : strings.wakePhrasesHint}</p>
      {prefs.wakePhrases.length > 0 && (
        <ul className="voice-cv-phrases">
          {prefs.wakePhrases.map((phrase) => (
            <li key={phrase} className="voice-cv-phrase-item">
              <bdi className="voice-cv-phrase-text">{phrase}</bdi>
              <Button size="sm" variant="ghost" aria-label={formatVoiceString(strings.wakeRemoveLabel, { phrase })}
                disabled={listening} onClick={() => remove(phrase)}>
                {strings.wakeRemove}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="voice-cv-actions">
        {status && (
          <span className="voice-cv-status" role="status" data-error={teaching?.error ? "true" : undefined}>
            {listening ? `${status} · ${strings.wakeTeachListening}` : status}
          </span>
        )}
        {listening
          ? <Button size="sm" variant="ghost" onClick={cancel}>{strings.wakeCancel}</Button>
          : <Button size="sm" variant="ghost" disabled={!place}
              onClick={() => void teach(1, prefs.standby === "wake" || !prefs.wakePhrases.length)}>
              {prefs.wakePhrases.length ? strings.wakeSayAgain : strings.wakeTeachStart}
            </Button>}
      </div>
    </div>
  );
}

/** Milliseconds as seconds with one decimal ("1.4"), in the page's locale. */
const seconds = (ms: number, strings: VoiceModeStrings): string =>
  formatVoiceString(strings.latencySeconds, { value: (Math.max(0, ms) / 1000).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });

/** The steps of one turn. */
const breakdown = (entry: Pick<VoiceTurnLatency, "pause" | "recognition" | "sending" | "agent" | "voice">, strings: VoiceModeStrings): string =>
  formatVoiceString(strings.latencyBreakdown, {
    pause: seconds(entry.pause, strings),
    recognition: seconds(entry.recognition, strings),
    sending: seconds(entry.sending, strings),
    agent: seconds(entry.agent, strings),
    voice: seconds(entry.voice, strings),
  });

/** End of speech → first reply sound for the last measured turn and the recent
 *  mean, with where the time went. Measured in this browser only; drawn only
 *  once a turn has been measured. */
function Footer({ strings, latency }: { strings: VoiceModeStrings; latency: LatencySource }) {
  const list = useSyncExternalStore(latency.subscribe, latency.get, latency.get);
  const last = list.at(-1);
  const average = averageLatency(list);
  if (!last || !average) return null;
  return (
    <footer className="voice-cv-foot" data-settings-item="voice-mode.latency">
      <span className="voice-cv-fresh">
        {list.length > 1
          ? formatVoiceString(strings.latencyFooter, { last: seconds(last.total, strings), average: seconds(average.total, strings) })
          : formatVoiceString(strings.latencyFooterLast, { last: seconds(last.total, strings) })}
      </span>
      <span className="voice-cv-facts">{breakdown(list.length > 1 ? average : last, strings)}</span>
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
  const silent = prefs.feedback === "silent";
  // Full thoughts are read as they stream; the cadence paces steps and brief thoughts.
  const narrationOff = !prefs.actions && prefs.thoughts !== "brief";
  const [explain, setExplain] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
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
  const teacher = useWakeTeaching(strings, hearPhrase ?? (async () => ""));
  const answers = approvalPhrases?.();

  const place = standby?.place ?? null;
  const unavailable = standby && !standby.place
    ? standby.reason === "online"
      ? standby.engine ? formatVoiceString(strings.standbyUnavailableEngine, { engine: standby.engine }) : strings.standbyUnavailable
      : strings.standbyUnknown
    : "";
  const waitingOff = !place;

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
  const back = () => setEditor(null);

  if (editor?.kind === "wake") {
    return (
      <div className="pkg-voice-mode voice-cv">
        <WakeEditor strings={strings} place={place} teacher={teacher} onBack={back} />
      </div>
    );
  }
  if (editor?.kind === "command") {
    const id = editor.id;
    const [, label, hint] = commandRows.find(([key]) => key === id)!;
    return (
      <div className="pkg-voice-mode voice-cv">
        <PhraseEditor itemId={`voice-mode.command.${id}`} title={label}
          hint={hint ? `${strings.commandPhrasesHint} ${hint}` : strings.commandPhrasesHint}
          phrases={phrases[id]} disabled={commandsOff} parse={parsePhraseList} strings={strings} onBack={back}
          onSave={(next) => setVoiceModePrefs({ commandPhrases: { ...getVoiceModePrefs().commandPhrases, [id]: next } })}
          {...(prefs.commandPhrases[id] !== undefined ? {
            onReset: () => {
              const { [id]: _custom, ...rest } = getVoiceModePrefs().commandPhrases;
              setVoiceModePrefs({ commandPhrases: rest });
            },
          } : {})} />
      </div>
    );
  }
  if (editor?.kind === "approval" && answers) {
    const id = editor.id;
    const label = answerRows.find(([key]) => key === id)![1];
    return (
      <div className="pkg-voice-mode voice-cv">
        <PhraseEditor itemId={`voice-mode.approval.${id}`} title={label} hint={strings.approvalPhrasesHint}
          phrases={answers[id]} disabled={silent} parse={parseApprovalPhraseList} strings={strings} onBack={back}
          onSave={(next) => setVoiceModePrefs({ approvalPhrases: { ...getVoiceModePrefs().approvalPhrases, [id]: next } })} />
      </div>
    );
  }

  const narratorNote = wantsModel && status
    ? status.configured
      ? <>{formatVoiceString(strings.narratorModelReady, { model: status.label ?? "" })} · <HintLink onClick={openSmallModelSettings}>{strings.narratorChange}</HintLink></>
      : <>{strings.narratorModelMissing} <HintLink onClick={openSmallModelSettings}>{strings.narratorSetUp}</HintLink></>
    : null;
  const correctionsNote = routes && status
    ? status.configured
      ? <>{strings.correctionsDecides} · <HintLink onClick={openSmallModelSettings}>{strings.narratorChange}</HintLink></>
      : <>{strings.correctionsModelMissing} <HintLink onClick={openSmallModelSettings}>{strings.narratorSetUp}</HintLink></>
    : null;

  return (
    <ExplainContext.Provider value={explain}>
      <div className="pkg-voice-mode voice-cv">
        <div className="voice-cv-lead">
          <p className="voice-cv-lede">{strings.settingsBlurb}</p>
          <IconButton icon={HelpIcon} label={strings.helpToggle} size="sm" pressed={explain} onClick={() => setExplain((on) => !on)} />
        </div>
        <Thread>
          <Station icon={ClockIcon} title={strings.stationWaiting} role="waiting">
            {(unavailable || explain) && (
              <span className="voice-cv-facts">{unavailable || strings.startHint}</span>
            )}
            <div className="voice-cv-rows">
              <Choice<VoiceStandby>
                itemId="voice-mode.standby"
                label={strings.standbyLabel}
                help={strings.standbyHint}
                value={place ? prefs.standby : "off"}
                disabled={waitingOff || teacher.listening}
                options={[["off", strings.standbyOff], ["wake", strings.standbyWake]]}
                onChange={(next) => {
                  if (next === "off") {
                    teacher.cancel();
                    setVoiceModePrefs({ standby: next });
                  } else if (prefs.wakePhrases.length) {
                    setVoiceModePrefs({ standby: next });
                  } else {
                    setEditor({ kind: "wake" });
                    void teacher.teach(WAKE_TEACH_COUNT, true);
                  }
                }}
              />
              <Choice<`${VoiceStandbyAfter}`>
                itemId="voice-mode.standby-after"
                label={strings.standbyAfterLabel}
                help={strings.standbyAfterHint}
                value={`${prefs.standbyAfter}`}
                disabled={waitingOff || prefs.standby !== "wake"}
                options={[["10", strings.standbyAfter10], ["20", strings.standbyAfter20], ["60", strings.standbyAfter60]]}
                onChange={(value) => setVoiceModePrefs({ standbyAfter: Number(value) as VoiceStandbyAfter })}
              />
              <OpenLine itemId="voice-mode.wake-phrases" label={strings.wakePhrasesLabel} help={strings.wakePhrasesHint}
                value={prefs.wakePhrases.length ? preview(prefs.wakePhrases) : strings.wakeTeachStart}
                disabled={waitingOff} onOpen={() => setEditor({ kind: "wake" })} />
            </div>
          </Station>

          <Station icon={MicIcon} title={strings.stationSpeak} role="speak">
            <div className="voice-cv-rows">
              <Choice<VoiceTurnTaking>
                itemId="voice-mode.turn-taking"
                label={strings.turnTaking}
                help={strings.turnTakingHint}
                value={prefs.turnTaking}
                options={[["auto", strings.turnAuto], ["manual", strings.turnManual]]}
                onChange={(turnTaking) => setVoiceModePrefs({ turnTaking })}
              />
              <Choice<VoicePause>
                itemId="voice-mode.pause"
                label={strings.pause}
                help={strings.pauseHint}
                value={prefs.pause}
                disabled={prefs.turnTaking === "manual"}
                options={[["quick", strings.pauseQuick], ["normal", strings.pauseNormal], ["patient", strings.pausePatient]]}
                onChange={(pause) => setVoiceModePrefs({ pause })}
              />
              <Choice<VoiceRecognitionChoice>
                itemId="voice-mode.recognition"
                label={strings.recognition}
                help={strings.recognitionHint}
                value={prefs.recognition}
                options={[["dictation", strings.recognitionDictation], ["browser", strings.recognitionBrowser]]}
                onChange={(recognition) => setVoiceModePrefs({ recognition })}
              />
              <Choice<VoiceBargeIn>
                itemId="voice-mode.barge-in"
                label={strings.bargeIn}
                hint={strings.bargeInHint}
                value={prefs.bargeIn}
                disabled={silent}
                options={[["auto", strings.bargeInAuto], ["on", strings.bargeInOn], ["off", strings.bargeInOff]]}
                onChange={(bargeIn) => setVoiceModePrefs({ bargeIn })}
              />
            </div>
          </Station>

          <Station icon={BotIcon} title={strings.whileWorking} role="works">
            {explain && <span className="voice-cv-facts">{strings.whileWorkingHint}</span>}
            <div className="voice-cv-rows">
              <Switch itemId="voice-mode.acknowledge" label={strings.acknowledge} help={strings.acknowledgeHint}
                on={prefs.acknowledge && !silent} disabled={silent}
                onChange={(acknowledge) => setVoiceModePrefs({ acknowledge })} />
              <Switch itemId="voice-mode.actions" label={strings.actions} help={strings.actionsHint}
                on={prefs.actions} onChange={(actions) => setVoiceModePrefs({ actions })} />
              <Choice<VoiceNarrationCadence>
                itemId="voice-mode.cadence"
                label={strings.cadence}
                help={strings.cadenceHint}
                value={prefs.narrationCadence}
                disabled={narrationOff}
                options={[["key", strings.cadenceKey], ["every", strings.cadenceEvery]]}
                onChange={(narrationCadence) => setVoiceModePrefs({ narrationCadence })}
              />
              <Choice<VoiceThoughts>
                itemId="voice-mode.thoughts"
                label={strings.thoughts}
                help={strings.thoughtsHint}
                value={prefs.thoughts}
                options={[["off", strings.thoughtsOff], ["brief", strings.thoughtsBrief], ["full", strings.thoughtsFull]]}
                onChange={(thoughts) => setVoiceModePrefs({ thoughts })}
              />
              <Choice<VoiceNarrator>
                itemId="voice-mode.narrator"
                label={strings.narrator}
                hint={<>{strings.narratorProviderHint}{narratorNote && <><br />{narratorNote}</>}</>}
                help={strings.narratorHint}
                value={prefs.narrator}
                disabled={narrationOff}
                options={[["templates", strings.narratorTemplates], ["model", strings.narratorModel]]}
                onChange={(narrator) => setVoiceModePrefs({ narrator })}
              />
              <Choice<VoiceCorrections>
                itemId="voice-mode.corrections"
                label={strings.corrections}
                {...(correctionsNote ? { hint: correctionsNote } : {})}
                help={strings.correctionsHint}
                value={prefs.corrections}
                options={[["auto", strings.correctionsAuto], ["off", strings.correctionsOff]]}
                onChange={(corrections) => setVoiceModePrefs({ corrections })}
              />
              <Choice<VoiceApprovals>
                itemId="voice-mode.approvals"
                label={strings.approvals}
                help={strings.approvalsHint}
                value={prefs.approvals}
                options={[["screen", strings.approvalsScreen], ["voice", strings.approvalsVoice]]}
                onChange={(approvals) => setVoiceModePrefs({ approvals })}
              />
              {prefs.approvals === "voice" && answers && answerRows.map(([id, label]) => (
                <OpenLine key={id} itemId={`voice-mode.approval.${id}`} label={label} help={strings.approvalPhrasesHint}
                  value={preview(answers[id]) || strings.thoughtsOff} disabled={silent}
                  onOpen={() => setEditor({ kind: "approval", id })} />
              ))}
            </div>
          </Station>

          <Station icon={CommandIcon} title={strings.commands} role="commands"
            trailing={<Toggle on={prefs.commands} onChange={(commands) => setVoiceModePrefs({ commands })} label={strings.commands} />}>
            <span className="voice-cv-facts" data-settings-item="voice-mode.commands">{strings.commandsFact}</span>
            {explain && <span className="voice-cv-facts">{strings.commandsHint}</span>}
            <div className="voice-cv-rows">
              {commandRows.map(([id, label, hint]) => (
                <OpenLine key={id} itemId={`voice-mode.command.${id}`} label={label} {...(hint ? { help: hint } : {})}
                  value={preview(phrases[id]) || strings.thoughtsOff} disabled={commandsOff}
                  onOpen={() => setEditor({ kind: "command", id })} />
              ))}
            </div>
          </Station>

          <Station icon={CaptionsIcon} title={strings.stationScreen} role="screen">
            <div className="voice-cv-rows">
              <Choice<VoicePresentation>
                itemId="voice-mode.presentation"
                label={strings.presentation}
                help={strings.presentationHint}
                value={prefs.presentation}
                options={[["compact", strings.presentationCompact], ["immersive", strings.presentationImmersive]]}
                onChange={(presentation) => setVoiceModePrefs({ presentation })}
              />
              <Switch itemId="voice-mode.captions" label={strings.captions} help={strings.captionsHint}
                on={prefs.captions} onChange={(captions) => setVoiceModePrefs({ captions })} />
              <Switch itemId="voice-mode.sounds" label={strings.sounds} help={strings.soundsHint}
                on={prefs.sounds && !silent} disabled={silent}
                onChange={(sounds) => setVoiceModePrefs({ sounds })} />
            </div>
          </Station>
        </Thread>
        <Footer strings={strings} latency={latency} />
      </div>
    </ExplainContext.Provider>
  );
}
