// Voice cues: the clips one person approved as their phone's notification
// sound (an intro sound and/or a spoken phrase, one WAV per notification kind),
// the sounds they uploaded to use in them, and one-shots: clips prepared for
// one scheduled reminder, kept until they expire. Drafts are never stored. Files
// live per Space and person:
// `<space>/notification-sounds/<hash of userId>/{cues.json,<sound>.wav}`.
// A push names a clip by its opaque content-derived file name and nothing else
// (docs/mobile/native-push-content.md); the phone downloads the bytes here.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync } from "@polyth/plugins";
import {
  NOTIFICATION_SOUND_INTRO, NOTIFICATION_SOUND_NAME,
  type NotificationKind, type NotificationSoundCue, type NotificationSoundOneShot, type NotificationSoundUpload,
  type SpaceContext, type SpaceDto,
} from "@polyth/contracts";
import { spaceStorageDir } from "@polyth/tenancy";
import type { RouteHandler } from "./http.ts";

/** A record, so a new `NotificationKind` does not compile until it is listed. */
const KINDS: Record<NotificationKind, true> = {
  completed: true, failed: true, question: true, permission: true, subagent: true, mention: true, message: true,
  reminder: true,
};
const ALL_KINDS = Object.keys(KINDS) as NotificationKind[];
const isKind = (value: string): value is NotificationKind => Object.hasOwn(KINDS, value);

const MAX_WAV_BYTES = 2 * 1024 * 1024;
const MAX_WAV_BASE64_CHARS = Math.ceil(MAX_WAV_BYTES / 3) * 4;
/** iOS plays the default sound instead of a clip of 30 s or more. */
const MAX_SECONDS = 29.5;
const MAX_TEXT_CHARS = 200;
const MAX_LABEL_CHARS = 80;
/** Uploads one person keeps in one Space at most. */
const MAX_UPLOADS = 24;
/** Unexpired one-shots one person keeps in one Space at most. */
const MAX_ONE_SHOTS = 50;
/** How far ahead a one-shot may expire. */
const MAX_ONE_SHOT_MS = 8 * 24 * 60 * 60 * 1_000;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** People whose cues the push path keeps in memory at most. */
const MAX_CACHED_PEOPLE = 500;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid" });

/** Accepts only what both phone platforms play as a notification sound:
 *  16-bit PCM WAV, mono or stereo, 8–48 kHz, at most 29.5 s and 2 MiB. */
export function parseCueWav(buf: Buffer): { seconds: number } {
  if (buf.length > MAX_WAV_BYTES) throw invalid("the sound is larger than 2 MiB");
  if (buf.length < 12 || buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") throw invalid("the sound is not a WAV file");
  let format: { channels: number; rate: number } | undefined;
  let dataBytes: number | undefined;
  for (let at = 12; at + 8 <= buf.length && (!format || dataBytes === undefined);) {
    const id = buf.toString("latin1", at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    const start = at + 8;
    if (size > buf.length - start) throw invalid("the WAV file is cut short");
    if (id === "fmt " && !format) {
      if (size < 16) throw invalid("the WAV format block is too short");
      const channels = buf.readUInt16LE(start + 2);
      const rate = buf.readUInt32LE(start + 4);
      if (buf.readUInt16LE(start) !== 1 || buf.readUInt16LE(start + 14) !== 16) throw invalid("the sound must be 16-bit PCM");
      if (channels !== 1 && channels !== 2) throw invalid("the sound must be mono or stereo");
      if (rate < 8_000 || rate > 48_000) throw invalid("the sample rate must be 8000 to 48000 Hz");
      format = { channels, rate };
    } else if (id === "data" && dataBytes === undefined) dataBytes = size;
    // Chunks are word aligned: an odd one is followed by a pad byte.
    at = start + size + (size % 2);
  }
  if (!format || dataBytes === undefined) throw invalid("the WAV file has no sound data");
  const seconds = dataBytes / (format.channels * 2 * format.rate);
  if (!(seconds > 0 && seconds <= MAX_SECONDS)) throw invalid("the sound must be longer than 0 and at most 29.5 seconds");
  return { seconds };
}

interface StoredCue { text: string; intro?: string; sound: string; seconds: number; bytes: number; updatedAt: number }
type StoredCues = Partial<Record<NotificationKind, StoredCue>>;
interface StoredUpload { label: string; seconds: number; bytes: number; createdAt: number }
interface StoredOneShot { seconds: number; bytes: number; expiresAt: number }
/** `cues.json`; `uploads` and `oneShots` are keyed by sound name and absent in
 *  older indexes. */
interface CueIndex { cues: StoredCues; uploads: Record<string, StoredUpload>; oneShots: Record<string, StoredOneShot> }
/** The caller's own tenant scope, as the gateway resolved it. */
type CueScope = Pick<SpaceContext, "userId" | "storageDir">;

const personDir = (storageDir: string, userId: string): string =>
  join(storageDir, "notification-sounds", createHash("sha256").update(userId).digest("hex").slice(0, 32));

const isStoredCue = (value: unknown): value is StoredCue => {
  const cue = value as Partial<StoredCue> | null | undefined;
  return !!cue && typeof cue.text === "string" && typeof cue.sound === "string" && NOTIFICATION_SOUND_NAME.test(cue.sound)
    && (cue.intro === undefined || (typeof cue.intro === "string" && NOTIFICATION_SOUND_INTRO.test(cue.intro)))
    && Number.isFinite(cue.seconds) && Number.isFinite(cue.bytes) && Number.isFinite(cue.updatedAt);
};

const isStoredUpload = (value: unknown): value is StoredUpload => {
  const upload = value as Partial<StoredUpload> | null | undefined;
  return !!upload && typeof upload.label === "string"
    && Number.isFinite(upload.seconds) && Number.isFinite(upload.bytes) && Number.isFinite(upload.createdAt);
};

const isStoredOneShot = (value: unknown): value is StoredOneShot => {
  const clip = value as Partial<StoredOneShot> | null | undefined;
  return !!clip && Number.isFinite(clip.seconds) && Number.isFinite(clip.bytes) && Number.isFinite(clip.expiresAt);
};

const emptyIndex = (): CueIndex => ({ cues: {}, uploads: {}, oneShots: {} });

/** A missing or corrupt index is empty; any other read failure is thrown, so a
 *  write never replaces cues or uploads it could not see. */
const readIndex = (dir: string): CueIndex => {
  const index = emptyIndex();
  let text: string;
  try { text = readFileSync(join(dir, "cues.json"), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return index;
    throw error;
  }
  try {
    const raw = JSON.parse(text) as {
      version?: unknown; cues?: Record<string, unknown>; uploads?: Record<string, unknown>; oneShots?: Record<string, unknown>;
    };
    if (raw.version !== 1) return index;
    for (const [kind, cue] of Object.entries(raw.cues ?? {})) if (isKind(kind) && isStoredCue(cue)) index.cues[kind] = cue;
    for (const [sound, upload] of Object.entries(raw.uploads ?? {})) {
      if (NOTIFICATION_SOUND_NAME.test(sound) && isStoredUpload(upload)) index.uploads[sound] = upload;
    }
    for (const [sound, clip] of Object.entries(raw.oneShots ?? {})) {
      if (NOTIFICATION_SOUND_NAME.test(sound) && isStoredOneShot(clip)) index.oneShots[sound] = clip;
    }
  } catch { return emptyIndex(); }
  return index;
};

const clipName = (wav: Buffer): string => `polyth-cue-${createHash("sha256").update(wav).digest("hex").slice(0, 20)}.wav`;

/** Atomic; `atomicWriteSync` writes text only. */
const writeClip = (dir: string, sound: string, wav: Buffer): void => {
  const temp = join(dir, `${sound}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, wav, { flag: "wx", mode: 0o600 });
    renameSync(temp, join(dir, sound));
  } finally { rmSync(temp, { force: true }); }
};

const toDto = (kind: NotificationKind, cue: StoredCue): NotificationSoundCue =>
  ({ kind, text: cue.text, ...(cue.intro === undefined ? {} : { intro: cue.intro }), sound: cue.sound, seconds: cue.seconds, updatedAt: cue.updatedAt });

const toUploadDto = (sound: string, upload: StoredUpload): NotificationSoundUpload =>
  ({ sound, label: upload.label, seconds: upload.seconds, createdAt: upload.createdAt });

export interface NotificationSounds {
  list(ctx: CueScope): NotificationSoundCue[];
  put(ctx: CueScope, kind: NotificationKind, input: { text: string; intro?: string; wav: Buffer }): NotificationSoundCue;
  remove(ctx: CueScope, kind: NotificationKind): void;
  /** Newest first. */
  uploads(ctx: CueScope): NotificationSoundUpload[];
  /** Identical bytes keep their entry and take the new label. */
  upload(ctx: CueScope, input: { label: string; wav: Buffer }): NotificationSoundUpload;
  /** A cue that already contains the sound keeps its own clip. */
  removeUpload(ctx: CueScope, sound: string): void;
  /** Unexpired one-shots, soonest to expire first. */
  oneShots(ctx: CueScope): NotificationSoundOneShot[];
  /** Keeps a clip for a member until `expiresAt`; the same bytes keep the later
   *  of both times. Returns the sound name. */
  prepareOneShot(account: { userId: string; spaceId: string }, clip: { wav: Buffer; expiresAt: number }): string;
  /** The bytes of a sound one of THIS person's cues, uploads or unexpired
   *  one-shots references, else nothing. */
  audio(ctx: CueScope, sound: string): Buffer | undefined;
  /** Push path: the sound name for this person's kind in that Space. */
  soundFor(account: { userId: string; spaceId: string }, kind: NotificationKind): string | undefined;
}

export function createNotificationSounds(opts: {
  dataDir: string;
  /** The Space of a member; absent (or throwing) when they are not one. */
  spaceOf: (account: { userId: string; spaceId: string }) => Pick<SpaceDto, "id" | "slug"> | undefined;
  now?: () => number;
}): NotificationSounds {
  const now = opts.now ?? Date.now;
  const cache = new Map<string, StoredCues>();
  /** Writes the index, then drops every clip (and abandoned temp file) no cue,
   *  upload or one-shot references. Every caller is synchronous, so no other
   *  write runs in between. */
  const save = (dir: string, index: CueIndex) => {
    atomicWriteSync(join(dir, "cues.json"), `${JSON.stringify({ version: 1, ...index })}\n`, 0o600);
    cache.delete(dir);
    const used = new Set([
      ...Object.values(index.cues).map((cue) => cue.sound), ...Object.keys(index.uploads), ...Object.keys(index.oneShots),
    ]);
    try {
      for (const name of readdirSync(dir)) {
        if (name.endsWith(".tmp") || (name.endsWith(".wav") && !used.has(name))) rmSync(join(dir, name), { force: true });
      }
    } catch { /* the index is saved; the next write sweeps again */ }
  };
  /** The index without expired one-shots; any it still held are removed from
   *  disk, their spoken words with them. */
  const load = (dir: string): CueIndex => {
    const index = readIndex(dir);
    if (!Object.keys(index.oneShots).length) return index;
    const at = now();
    const expired = Object.keys(index.oneShots).filter((sound) => index.oneShots[sound]!.expiresAt <= at);
    if (!expired.length) return index;
    for (const sound of expired) delete index.oneShots[sound];
    try { save(dir, index); } catch { /* a read still answers; the next one tries again */ }
    return index;
  };
  /** A member's own directory in that Space. */
  const accountDir = ({ userId, spaceId }: { userId: string; spaceId: string }): string | undefined => {
    const space = opts.spaceOf({ userId, spaceId });
    return space ? personDir(spaceStorageDir(opts.dataDir, space), userId) : undefined;
  };

  return {
    list(ctx) {
      const { cues } = load(personDir(ctx.storageDir, ctx.userId));
      return ALL_KINDS.flatMap((kind) => cues[kind] ? [toDto(kind, cues[kind])] : []);
    },
    put(ctx, kind, input) {
      if (!isKind(kind)) throw invalid("unknown notification kind");
      const { intro } = input;
      if (intro !== undefined && !NOTIFICATION_SOUND_INTRO.test(intro)) throw invalid("the intro sound is not recognised");
      const text = input.text.trim();
      if ((!text && intro === undefined) || text.length > MAX_TEXT_CHARS) throw invalid("the phrase must be 1 to 200 characters");
      const { seconds } = parseCueWav(input.wav);
      const sound = clipName(input.wav);
      const dir = personDir(ctx.storageDir, ctx.userId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const index = load(dir);
      writeClip(dir, sound, input.wav);
      const cue: StoredCue = { text, intro, sound, seconds, bytes: input.wav.length, updatedAt: now() };
      save(dir, { ...index, cues: { ...index.cues, [kind]: cue } });
      return toDto(kind, cue);
    },
    remove(ctx, kind) {
      const dir = personDir(ctx.storageDir, ctx.userId);
      const index = load(dir);
      if (!index.cues[kind]) return;
      delete index.cues[kind];
      save(dir, index);
    },
    uploads(ctx) {
      const { uploads } = load(personDir(ctx.storageDir, ctx.userId));
      return Object.entries(uploads).map(([sound, upload]) => toUploadDto(sound, upload)).sort((a, b) => b.createdAt - a.createdAt);
    },
    upload(ctx, input) {
      const label = input.label.trim();
      if (!label || label.length > MAX_LABEL_CHARS) throw invalid("the sound name must be 1 to 80 characters");
      const { seconds } = parseCueWav(input.wav);
      const sound = clipName(input.wav);
      const dir = personDir(ctx.storageDir, ctx.userId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const index = load(dir);
      const known = index.uploads[sound];
      if (!known && Object.keys(index.uploads).length >= MAX_UPLOADS) {
        throw invalid(`you can keep at most ${MAX_UPLOADS} uploaded sounds; delete one first`);
      }
      writeClip(dir, sound, input.wav);
      const upload: StoredUpload = { label, seconds, bytes: input.wav.length, createdAt: known?.createdAt ?? now() };
      save(dir, { ...index, uploads: { ...index.uploads, [sound]: upload } });
      return toUploadDto(sound, upload);
    },
    removeUpload(ctx, sound) {
      const dir = personDir(ctx.storageDir, ctx.userId);
      const index = load(dir);
      if (!Object.hasOwn(index.uploads, sound)) return;
      delete index.uploads[sound];
      save(dir, index);
    },
    oneShots(ctx) {
      const { oneShots } = load(personDir(ctx.storageDir, ctx.userId));
      return Object.entries(oneShots)
        .map(([sound, { seconds, expiresAt }]) => ({ sound, seconds, expiresAt }))
        .sort((a, b) => a.expiresAt - b.expiresAt);
    },
    prepareOneShot(account, { wav, expiresAt }) {
      let dir: string | undefined;
      try { dir = accountDir(account); } catch { dir = undefined; }
      if (!dir) throw Object.assign(new Error("not a member of this Space"), { code: "forbidden" });
      const at = now();
      if (!(Number.isFinite(expiresAt) && expiresAt > at && expiresAt <= at + MAX_ONE_SHOT_MS)) {
        throw invalid("a one-off sound must expire within the next 8 days");
      }
      const { seconds } = parseCueWav(wav);
      const sound = clipName(wav);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const index = load(dir);
      const known = index.oneShots[sound];
      if (!known && Object.keys(index.oneShots).length >= MAX_ONE_SHOTS) {
        throw invalid(`at most ${MAX_ONE_SHOTS} one-off sounds can wait at once`);
      }
      writeClip(dir, sound, wav);
      const clip: StoredOneShot = { seconds, bytes: wav.length, expiresAt: Math.max(expiresAt, known?.expiresAt ?? 0) };
      save(dir, { ...index, oneShots: { ...index.oneShots, [sound]: clip } });
      return sound;
    },
    audio(ctx, sound) {
      if (!NOTIFICATION_SOUND_NAME.test(sound)) return undefined;
      const dir = personDir(ctx.storageDir, ctx.userId);
      const { cues, uploads, oneShots } = load(dir);
      if (!Object.hasOwn(uploads, sound) && !Object.hasOwn(oneShots, sound)
        && !Object.values(cues).some((cue) => cue.sound === sound)) return undefined;
      try { return readFileSync(join(dir, sound)); } catch { return undefined; }
    },
    soundFor(account, kind) {
      // A cue that cannot be read must never cost the alert itself.
      try {
        const dir = accountDir(account);
        if (!dir) return undefined;
        let cues = cache.get(dir);
        if (!cues) {
          cues = readIndex(dir).cues;
          if (cache.size >= MAX_CACHED_PEOPLE) cache.clear();
          cache.set(dir, cues);
        }
        return cues[kind]?.sound;
      } catch { return undefined; }
    },
  };
}

const refused = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const UPLOADS_PATH = "/api/notification-sounds/uploads";
const UPLOAD_PATH = /^\/api\/notification-sounds\/uploads\/([^/]+)$/;
const AUDIO_PATH = /^\/api\/notification-sounds\/audio\/([^/]+)$/;
const KIND_PATH = /^\/api\/notification-sounds\/([^/]+)$/;

const wavBody = (audio: unknown): Buffer => {
  if (typeof audio !== "string" || audio.length > MAX_WAV_BASE64_CHARS || audio.length % 4 !== 0 || !BASE64.test(audio)) {
    throw refused("audio must be a base64 WAV file of at most 2 MiB");
  }
  return Buffer.from(audio, "base64");
};

/** The service's `invalid` becomes the gateway's HTTP 400. */
const answering400 = <T>(write: () => T): T => {
  try { return write(); } catch (error) {
    if ((error as { code?: unknown }).code === "invalid") throw refused((error as Error).message);
    throw error;
  }
};

/** The signed-in person's own cues, uploads and one-shots; every path is scoped
 *  by `rc.space`. `changed` hears of each write, so that person's open apps can
 *  install it. */
export function notificationSoundRoutes(
  service: NotificationSounds,
  changed: (account: { userId: string; spaceId: string }) => void = () => {},
): RouteHandler {
  return async (rc) => {
    if (rc.path === "/api/notification-sounds" && rc.method === "GET") {
      rc.json(200, { cues: service.list(rc.space), uploads: service.uploads(rc.space), oneShots: service.oneShots(rc.space) });
      return true;
    }
    const sound = rc.method === "GET" ? AUDIO_PATH.exec(rc.path)?.[1] : undefined;
    if (sound !== undefined) {
      const wav = service.audio(rc.space, sound);
      if (!wav) { rc.json(404, { code: "not-found" }); return true; }
      // The name is a hash of the bytes, so it can be cached for good.
      rc.res.writeHead(200, { "content-type": "audio/wav", "content-length": String(wav.length), "cache-control": "private, max-age=31536000, immutable" });
      rc.res.end(wav);
      return true;
    }
    const wrote = () => changed({ userId: rc.space.userId, spaceId: rc.space.spaceId });
    // Before the `:kind` handlers: `uploads` is not a notification kind.
    if (rc.method === "POST" && rc.path === UPLOADS_PATH) {
      const { label, audio } = await rc.body();
      if (typeof label !== "string") throw refused("label must be a string");
      const wav = wavBody(audio);
      const upload = answering400(() => service.upload(rc.space, { label, wav }));
      wrote();
      rc.json(200, { upload });
      return true;
    }
    const uploaded = rc.method === "DELETE" ? UPLOAD_PATH.exec(rc.path)?.[1] : undefined;
    if (uploaded !== undefined) {
      service.removeUpload(rc.space, uploaded);
      wrote();
      rc.json(200, { ok: true });
      return true;
    }
    const kind = rc.method === "PUT" || rc.method === "DELETE" ? KIND_PATH.exec(rc.path)?.[1] : undefined;
    if (kind === undefined) return false;
    if (!isKind(kind)) throw refused("unknown notification kind");
    if (rc.method === "DELETE") {
      service.remove(rc.space, kind);
      wrote();
      rc.json(200, { ok: true });
      return true;
    }
    const { text, intro, audio } = await rc.body();
    if (typeof text !== "string") throw refused("text must be a string");
    if (intro !== undefined && typeof intro !== "string") throw refused("intro must be a string");
    const wav = wavBody(audio);
    const cue = answering400(() => service.put(rc.space, kind, { text, intro, wav }));
    wrote();
    rc.json(200, { cue });
    return true;
  };
}
