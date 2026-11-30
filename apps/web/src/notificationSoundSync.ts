// Voice cues on the phone (docs/mobile/platform-behavior.md "Voice cues on the
// phone"): copies this person's approved clips from the server into the native
// app, so a push can name one as its sound.
import {
  NOTIFICATION_SOUND_NAME,
  type NotificationKind,
  type NotificationSoundCue,
  type NotificationSoundOneShot,
} from "@polyth/contracts";
import {
  getNativeNotificationSounds,
  nativePushLocalProjectionEnabled,
  setNativeNotificationSounds,
  type NativeNotificationSound,
  type NativeNotificationSounds,
} from "@polyth/mobile/native";
import { api } from "@polyth/session/web-api";
import { tr, type TranslationKey } from "./i18n/index.ts";

export interface NotificationSoundSyncDeps {
  /** Native push is confirmed on for this page's server and account. */
  enabled(): boolean;
  installed(): Promise<NativeNotificationSounds>;
  install(sounds: NativeNotificationSound[]): Promise<unknown>;
  cues(): Promise<{ cues: NotificationSoundCue[]; oneShots?: NotificationSoundOneShot[] }>;
  audio(sound: string): Promise<ArrayBuffer>;
  label(kind: NotificationKind): string;
  oneShotLabel(): string;
}

/** Kinds where a person is waited for (Android: the cue's channel interrupts). */
const ATTENTION: ReadonlySet<NotificationKind> = new Set(["failed", "question", "permission", "mention", "message", "reminder"]);
/** The native bridge takes at most this many sounds (both platforms). */
const MAX_NATIVE_SOUNDS = 64;

function base64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  // In chunks: one argument per byte would overflow the call stack.
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

async function syncOnce(deps: NotificationSoundSyncDeps): Promise<void> {
  if (!deps.enabled()) return;
  const native = await deps.installed();
  if (!native.supported) return;
  const { cues, oneShots } = await deps.cues();
  // One entry per clip: two kinds may say the same phrase.
  const wanted = new Map<string, NativeNotificationSound>();
  for (const cue of cues) {
    if (!NOTIFICATION_SOUND_NAME.test(cue.sound)) continue;
    const attention = ATTENTION.has(cue.kind);
    const known = wanted.get(cue.sound);
    if (known && (known.attention || !attention)) continue;
    wanted.set(cue.sound, { name: cue.sound, attention, label: deps.label(cue.kind) });
  }
  // One-off clips follow the cues, soonest to expire first: a full phone keeps
  // the cues and the nearest ones. A clip that is also a cue stays a cue.
  for (const clip of [...oneShots ?? []].sort((a, b) => a.expiresAt - b.expiresAt)) {
    if (wanted.size >= MAX_NATIVE_SOUNDS) break;
    if (!NOTIFICATION_SOUND_NAME.test(clip.sound) || wanted.has(clip.sound)) continue;
    wanted.set(clip.sound, { name: clip.sound, attention: true, label: deps.oneShotLabel(), oneShot: true });
  }
  const present = new Set(native.sounds);
  for (const sound of wanted.values()) {
    if (present.has(sound.name)) continue;
    try {
      sound.data = base64(await deps.audio(sound.name));
    } catch (error) {
      // Listed without data, it stays missing until the next sync.
      console.warn("[polyth] voice cue download failed", error);
    }
  }
  await deps.install([...wanted.values()]);
}

/** Single-flight: calls made during a run share one more run after it. Never
 *  rejects; a failed run is logged and the next call tries again. */
export function createNotificationSoundSync(deps: NotificationSoundSyncDeps): () => Promise<void> {
  let running: Promise<void> | undefined;
  let again = false;
  const run = async (): Promise<void> => {
    do {
      again = false;
      try {
        await syncOnce(deps);
      } catch (error) {
        console.warn("[polyth] voice cue sync failed", error);
      }
    } while (again);
    running = undefined;
  };
  return () => {
    if (running) again = true;
    else running = run();
    return running;
  };
}

const KIND_LABELS: Record<NotificationKind, TranslationKey> = {
  completed: "settings.pages.turnCompleted",
  failed: "settings.pages.turnFailed",
  question: "settings.pages.agentQuestion",
  permission: "settings.pages.permissionRequest",
  subagent: "settings.pages.delegatedAgentFinished",
  mention: "settings.pages.mention",
  message: "settings.pages.personMessage",
  reminder: "settings.pages.voiceReminder",
};

/** Run on app open, on every return to the foreground, after push is enabled,
 *  after a cue changes and on `notification-sounds/changed`. No-op outside the
 *  native app or with push off. */
export const syncNotificationSounds: () => Promise<void> = createNotificationSoundSync({
  enabled: nativePushLocalProjectionEnabled,
  installed: getNativeNotificationSounds,
  install: setNativeNotificationSounds,
  cues: () => api.notificationSounds(),
  audio: (sound) => api.notificationSoundAudio(sound),
  label: (kind) => tr("settings.pages.voiceCueChannel", { kind: tr(KIND_LABELS[kind]) }),
  oneShotLabel: () => tr("settings.voiceCues.reminderChannel"),
});
