// Settings → Notifications → Voice on phone. For each notification kind the
// person picks a sound (built-in or one they uploaded), writes a phrase, or
// both (the sound plays first, as an intro), listens to the result and
// approves it. Only approved clips reach the server, mixed into one WAV here
// (notificationCueAudio.ts); the phone installs them as its notification
// sounds (notificationSoundSync.ts). Drafts live in this component only.
import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { NOTIFICATION_SOUND_NAME, type NotificationKind, type NotificationSoundCue, type NotificationSoundUpload } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { getLocale, tr, type TranslationKey } from "../../i18n/index.ts";
import {
  BUILTIN_SOUND_IDS,
  builtinIntro,
  builtinSoundOf,
  builtinSoundSamples,
  bytesToBase64,
  composeCueSamples,
  cueClipFromSamples,
  decodeToCueSamples,
  playCuePreview,
  stopCuePreview,
  trimSilence,
  CUE_SAMPLE_RATE,
  type BuiltinSoundId,
  type CueClip,
} from "../../notificationCueAudio.ts";
import { syncNotificationSounds } from "../../notificationSoundSync.ts";
import { Button, IconButton, Select, TextInput } from "../ui/index.ts";
import { PlayIcon, StopIcon, UploadIcon, DeleteIcon } from "../ui/icons.ts";
import { ErrorState, Row, Section, settingsErrorText } from "./parts.tsx";

const CUE_KINDS: ReadonlyArray<{ kind: NotificationKind; label: TranslationKey; phrase: TranslationKey }> = [
  // The order of the trigger list above.
  { kind: "completed", label: "settings.pages.turnCompleted", phrase: "settings.voiceCues.phraseCompleted" },
  { kind: "failed", label: "settings.pages.turnFailed", phrase: "settings.voiceCues.phraseFailed" },
  { kind: "question", label: "settings.pages.agentQuestion", phrase: "settings.voiceCues.phraseQuestion" },
  { kind: "permission", label: "settings.pages.permissionRequest", phrase: "settings.voiceCues.phrasePermission" },
];
const BUILTIN_LABELS: Record<BuiltinSoundId, TranslationKey> = {
  chime: "settings.voiceCues.soundChime",
  rise: "settings.voiceCues.soundRise",
  marimba: "settings.voiceCues.soundMarimba",
  bell: "settings.voiceCues.soundBell",
  drop: "settings.voiceCues.soundDrop",
  alert: "settings.voiceCues.soundAlert",
  polyth: "settings.voiceCues.soundPolyth",
};
const MAX_PHRASE = 200;
const MAX_LABEL = 80;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** The select's value for "no sound before the phrase". */
const NO_INTRO = "none";
/** The select item that opens the file picker instead of choosing. */
const UPLOAD_ITEM = "upload";
/** A new row's suggestion: a short chime, then the phrase. */
const DEFAULT_INTRO = builtinIntro("chime");

type Busy = "listen" | "approve" | "remove" | null;

/** Decoded parts shared by every row: built-in and uploaded intros by their
 *  intro value, spoken phrases by their text. */
function useSampleCache() {
  const cache = useRef(new Map<string, Promise<Float32Array>>());
  const get = (key: string, load: () => Promise<Float32Array>) => {
    let entry = cache.current.get(key);
    if (!entry) {
      entry = load();
      cache.current.set(key, entry);
      entry.catch(() => cache.current.delete(key));
    }
    return entry;
  };
  return {
    intro: (intro: string) => {
      const builtin = builtinSoundOf(intro);
      return get(`intro\n${intro}`, async () => builtin ? builtinSoundSamples(builtin) : decodeToCueSamples(await api.notificationSoundAudio(intro)));
    },
    phrase: (text: string) => get(`phrase\n${text}`, async () => decodeToCueSamples(await api.ttsSpeak(text, { lang: getLocale() }))),
    forget: (intro: string) => cache.current.delete(`intro\n${intro}`),
  };
}
type SampleCache = ReturnType<typeof useSampleCache>;

/** A hidden file input for audio and the function that opens it. */
function useAudioFilePicker(onFile: (file: File) => void) {
  const input = useRef<HTMLInputElement>(null);
  const element = (
    <input
      ref={input}
      type="file"
      accept="audio/*"
      hidden
      onChange={(event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (file) onFile(file);
      }}
    />
  );
  return { element, open: () => input.current?.click() };
}

export function VoiceCuesSection() {
  const [cues, setCues] = useState<Map<NotificationKind, NotificationSoundCue> | undefined>();
  const [uploads, setUploads] = useState<NotificationSoundUpload[]>([]);
  const [loadError, setLoadError] = useState<unknown>();
  const [playing, setPlaying] = useState<string | null>(null);
  const samples = useSampleCache();
  const load = () => {
    setLoadError(undefined);
    void api.notificationSounds()
      .then((next) => {
        setCues(new Map(next.cues.map((cue) => [cue.kind, cue])));
        setUploads(next.uploads ?? []);
      })
      .catch((error: unknown) => setLoadError(error));
  };
  useEffect(() => {
    load();
    return () => stopCuePreview();
  }, []);
  const changed = (kind: NotificationKind, cue: NotificationSoundCue | undefined) => {
    setCues((current) => {
      const next = new Map(current);
      if (cue) next.set(kind, cue);
      else next.delete(kind);
      return next;
    });
    // The phone picks the change up now if this is the phone, else on its next open.
    void syncNotificationSounds();
  };
  /** Converts a chosen file to the cue format and keeps it on the server. */
  const upload = async (file: File): Promise<NotificationSoundUpload> => {
    if (file.size > MAX_FILE_BYTES) throw new Error(tr("settings.voiceCues.fileTooLarge"));
    let clip: CueClip;
    try {
      clip = cueClipFromSamples(trimSilence(await decodeToCueSamples(await file.arrayBuffer()), CUE_SAMPLE_RATE));
    } catch {
      throw new Error(tr("settings.voiceCues.fileUnreadable"));
    }
    const label = file.name.replace(/\.[^.]{1,8}$/, "").trim().slice(0, MAX_LABEL) || tr("settings.voiceCues.mySound");
    const { upload: saved } = await api.uploadNotificationSound({ label, audio: bytesToBase64(clip.wav) });
    setUploads((current) => [saved, ...current.filter((item) => item.sound !== saved.sound)]);
    return saved;
  };
  const removeUpload = async (sound: string) => {
    await api.deleteNotificationSoundUpload(sound);
    samples.forget(sound);
    setUploads((current) => current.filter((item) => item.sound !== sound));
  };
  const onPlaying = (key: string) => (on: boolean) => setPlaying((current) => on ? key : current === key ? null : current);
  return (
    <Section title={tr("settings.voiceCues.title")} hint={tr("settings.voiceCues.hint")} itemId="notifications.voiceCues">
      {loadError !== undefined
        ? <ErrorState compact title={tr("settings.voiceCues.loadFailed")} error={loadError} onRetry={load} />
        : <>
          {CUE_KINDS.map(({ kind, label, phrase }) => (
            <VoiceCueRow
              key={kind}
              kind={kind}
              label={tr(label)}
              suggested={tr(phrase)}
              cue={cues?.get(kind)}
              uploads={uploads}
              loading={cues === undefined}
              playing={playing === kind}
              onPlaying={onPlaying(kind)}
              onChanged={(cue) => changed(kind, cue)}
              samples={samples}
              onUpload={upload}
            />
          ))}
          <UploadsRow
            uploads={uploads}
            loading={cues === undefined}
            playing={playing}
            onPlaying={onPlaying}
            onUpload={upload}
            onRemove={removeUpload}
          />
        </>}
    </Section>
  );
}

function VoiceCueRow({ kind, label, suggested, cue, uploads, loading, playing, onPlaying, onChanged, samples, onUpload }: {
  kind: NotificationKind;
  label: string;
  suggested: string;
  cue: NotificationSoundCue | undefined;
  uploads: readonly NotificationSoundUpload[];
  loading: boolean;
  playing: boolean;
  onPlaying: (on: boolean) => void;
  onChanged: (cue: NotificationSoundCue | undefined) => void;
  samples: SampleCache;
  onUpload: (file: File) => Promise<NotificationSoundUpload>;
}) {
  const [text, setText] = useState<string | undefined>();
  const [intro, setIntro] = useState<string | undefined>();
  const [busy, setBusy] = useState<Busy>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  // The last clip heard for a sound + phrase, so Approve sends exactly that.
  const draft = useRef<{ key: string; clip: CueClip } | null>(null);
  const approvedAudio = useRef<{ sound: string; wav: ArrayBuffer } | null>(null);
  // Approve leads once the current combination was heard.
  const [heard, setHeard] = useState<string | null>(null);
  const phrase = text ?? cue?.text ?? suggested;
  const trimmed = phrase.trim();
  const introValue = intro ?? (cue ? cue.intro ?? NO_INTRO : DEFAULT_INTRO);
  const key = `${introValue}\n${trimmed}`;
  const approved = cue !== undefined && trimmed === cue.text && introValue === (cue.intro ?? NO_INTRO);
  const empty = trimmed.length === 0 && introValue === NO_INTRO;

  const picker = useAudioFilePicker((file) => {
    setUploading(true);
    setError("");
    void onUpload(file)
      .then((saved) => setIntro(saved.sound))
      .catch((cause: unknown) => setError(settingsErrorText(cause).message))
      .finally(() => setUploading(false));
  });

  const compose = async (): Promise<CueClip> => {
    if (draft.current?.key === key) return draft.current.clip;
    const [introPart, phrasePart] = await Promise.all([
      introValue === NO_INTRO ? undefined : samples.intro(introValue),
      trimmed ? samples.phrase(trimmed) : undefined,
    ]);
    const clip = cueClipFromSamples(composeCueSamples({
      ...(introPart ? { intro: introPart } : {}),
      ...(phrasePart ? { phrase: phrasePart } : {}),
    }));
    draft.current = { key, clip };
    setHeard(key);
    return clip;
  };
  const run = (step: Exclude<Busy, null>, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(step);
    setError("");
    void work()
      .catch((cause: unknown) => setError(settingsErrorText(cause).message))
      .finally(() => setBusy(null));
  };
  const listen = () => {
    if (playing) { stopCuePreview(); return; }
    run("listen", async () => {
      let wav: ArrayBuffer | Uint8Array;
      if (approved && cue) {
        if (approvedAudio.current?.sound !== cue.sound) approvedAudio.current = { sound: cue.sound, wav: await api.notificationSoundAudio(cue.sound) };
        wav = approvedAudio.current.wav;
      } else wav = (await compose()).wav;
      onPlaying(true);
      // Playback is not "busy": Stop and editing stay available while it plays.
      void playCuePreview(wav).catch((cause: unknown) => setError(settingsErrorText(cause).message)).finally(() => onPlaying(false));
    });
  };
  const approve = () => run("approve", async () => {
    const clip = await compose();
    const saved = await api.putNotificationSound(kind, {
      text: trimmed,
      ...(introValue !== NO_INTRO ? { intro: introValue } : {}),
      audio: bytesToBase64(clip.wav),
    });
    setText(undefined);
    setIntro(undefined);
    onChanged(saved.cue);
  });
  const remove = () => run("remove", async () => {
    stopCuePreview();
    await api.deleteNotificationSound(kind);
    setText(undefined);
    setIntro(undefined);
    onChanged(undefined);
  });

  const mine = tr("settings.voiceCues.groupMine");
  // The person's own sounds and the way to add one come first, so uploading
  // never needs a scroll past the built-in list.
  const options = [
    { value: NO_INTRO, label: tr("settings.voiceCues.introNone") },
    ...uploads.map((item) => ({ value: item.sound, label: item.label, group: mine })),
    // A cue may still play an upload the person has since deleted.
    ...(NOTIFICATION_SOUND_NAME.test(introValue) && !uploads.some((item) => item.sound === introValue)
      ? [{ value: introValue, label: tr("settings.voiceCues.deletedSound"), group: mine }]
      : []),
    { value: UPLOAD_ITEM, label: tr("settings.voiceCues.uploadOwn"), group: mine },
    ...BUILTIN_SOUND_IDS.map((id) => ({ value: builtinIntro(id), label: tr(BUILTIN_LABELS[id]), group: tr("settings.voiceCues.groupBuiltin") })),
  ];
  const seconds = cue ? new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 }).format(cue.seconds) : "";
  const hint = loading ? "" : approved ? tr("settings.voiceCues.statusApproved", { seconds })
    : cue ? tr("settings.voiceCues.statusChanged") : tr("settings.voiceCues.statusDefault");
  const editing = loading || busy === "approve" || busy === "remove";
  return (
    <>
      <Row label={label} hint={hint} layout="stacked" itemId={`notifications.voiceCues.${kind}`}>
        <div className="voice-cue">
          {picker.element}
          <Select
            className="voice-cue-intro"
            label={tr("settings.voiceCues.introLabel", { kind: label })}
            value={introValue}
            options={options}
            searchable={false}
            disabled={editing || uploading}
            onChange={(value) => {
              if (value === UPLOAD_ITEM) picker.open();
              else setIntro(value);
            }}
          />
          <TextInput
            uiSize="sm"
            value={phrase}
            maxLength={MAX_PHRASE}
            placeholder={tr("settings.voiceCues.phrasePlaceholder")}
            disabled={editing}
            onChange={(event) => setText(event.target.value.slice(0, MAX_PHRASE))}
            aria-label={tr("settings.voiceCues.phraseLabel", { kind: label })}
          />
          <div className="voice-cue-actions">
            <Button
              size="sm"
              iconStart={playing ? StopIcon : PlayIcon}
              busy={busy === "listen" || uploading}
              disabled={(loading || empty) && !playing}
              onClick={listen}
            >{playing ? tr("settings.voiceCues.stop") : tr("settings.voiceCues.listen")}</Button>
            {!approved && (
              <Button size="sm" variant={heard === key ? "primary" : "quiet"} busy={busy === "approve"} disabled={loading || empty || uploading} onClick={approve}>
                {tr("settings.voiceCues.approve")}
              </Button>
            )}
            {cue && (
              <Button size="sm" variant="ghost" busy={busy === "remove"} disabled={loading} onClick={remove}>
                {tr("settings.voiceCues.remove")}
              </Button>
            )}
          </div>
        </div>
      </Row>
      {error && <div className="form-error settings-row-error" role="alert">{error}</div>}
    </>
  );
}

/** The person's own sounds: upload, listen, delete. A cue keeps playing a
 *  deleted sound; it is only gone from the choices. */
function UploadsRow({ uploads, loading, playing, onPlaying, onUpload, onRemove }: {
  uploads: readonly NotificationSoundUpload[];
  loading: boolean;
  playing: string | null;
  onPlaying: (key: string) => (on: boolean) => void;
  onUpload: (file: File) => Promise<NotificationSoundUpload>;
  onRemove: (sound: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const run = (id: string, work: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    setError("");
    void work()
      .catch((cause: unknown) => setError(settingsErrorText(cause).message))
      .finally(() => setBusy(null));
  };
  const picker = useAudioFilePicker((file) => run("upload", () => onUpload(file)));
  const play = (item: NotificationSoundUpload) => {
    const key = `upload:${item.sound}`;
    if (playing === key) { stopCuePreview(); return; }
    run(key, async () => {
      const wav = await api.notificationSoundAudio(item.sound);
      onPlaying(key)(true);
      void playCuePreview(wav).catch((cause: unknown) => setError(settingsErrorText(cause).message)).finally(() => onPlaying(key)(false));
    });
  };
  const format = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 });
  return (
    <>
      <Row label={tr("settings.voiceCues.uploadsLabel")} hint={tr("settings.voiceCues.uploadsHint")} layout="stacked" itemId="notifications.voiceCues.uploads">
        <div className="voice-cue-uploads">
          {picker.element}
          {uploads.length > 0 && (
            <ul className="voice-cue-upload-list">
              {uploads.map((item) => {
                const isPlaying = playing === `upload:${item.sound}`;
                return (
                  <li key={item.sound} className="voice-cue-upload">
                    <IconButton
                      size="sm"
                      variant="quiet"
                      icon={isPlaying ? StopIcon : PlayIcon}
                      busy={busy === `upload:${item.sound}`}
                      label={isPlaying ? tr("settings.voiceCues.stop") : tr("settings.voiceCues.playSound", { name: item.label })}
                      onClick={() => play(item)}
                    />
                    <span className="voice-cue-upload-name ui-ellipsis">{item.label}</span>
                    <span className="voice-cue-upload-meta">{tr("settings.voiceCues.uploadSeconds", { seconds: format.format(item.seconds) })}</span>
                    <IconButton
                      size="sm"
                      icon={DeleteIcon}
                      busy={busy === `remove:${item.sound}`}
                      label={tr("settings.voiceCues.removeSound", { name: item.label })}
                      onClick={() => run(`remove:${item.sound}`, () => onRemove(item.sound))}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <Button size="sm" iconStart={UploadIcon} busy={busy === "upload"} disabled={loading} onClick={picker.open}>
            {tr("settings.voiceCues.uploadButton")}
          </Button>
        </div>
      </Row>
      {error && <div className="form-error settings-row-error" role="alert">{error}</div>}
    </>
  );
}
