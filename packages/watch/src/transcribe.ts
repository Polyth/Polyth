import { parseWatchWav } from "./wav.ts";
import { DICTATION_WAV_LIMITS } from "./limits.ts";
import { watchError } from "./model.ts";

/** The part of the `dictation` service this package uses; resolved lazily by
 *  key,, with a local structural type. */
export interface DictationLike {
  capability(mode?: "stream" | "batch"): { available: boolean };
  create(input: { language?: string; mode?: "batch" }): { id: string };
  push(id: string, seq: number, pcm: Uint8Array): Promise<unknown>;
  finalize(id: string): Promise<{ status: string; transcript: string }>;
  cancel(id: string): void;
}

/** Transcribe one recording in batch mode. The dictation session is cancelled
 *  on every failure; a repeat of a finished one is never kept. */
export async function transcribeWav(dictation: DictationLike | undefined, wav: Uint8Array, language?: string): Promise<string> {
  if (!dictation) throw watchError("unavailable", "dictation-unavailable");
  const { pcm } = parseWatchWav(wav);
  let available = false;
  try { available = dictation.capability("batch").available; } catch { /* treated as unavailable */ }
  if (!available) throw watchError("unavailable", "dictation-unavailable");
  const session = dictation.create({ mode: "batch", ...(language ? { language } : {}) });
  try {
    let seq = 1;
    for (let at = 0; at < pcm.byteLength; at += DICTATION_WAV_LIMITS.chunkBytes) {
      await dictation.push(session.id, seq++, pcm.subarray(at, Math.min(at + DICTATION_WAV_LIMITS.chunkBytes, pcm.byteLength)));
    }
    const done = await dictation.finalize(session.id);
    if (done.status !== "done") throw watchError("unavailable", "dictation-unavailable");
    try { dictation.cancel(session.id); } catch { /* the result was read; forget it */ }
    return done.transcript.trim();
  } catch (cause) {
    try { dictation.cancel(session.id); } catch { /* already gone */ }
    throw cause;
  }
}
