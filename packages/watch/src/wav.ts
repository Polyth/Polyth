import { DICTATION_WAV_LIMITS } from "./limits.ts";

export interface WatchWav { pcm: Uint8Array }

/** Parse a RIFF/WAVE file the watch recorded: PCM, 16-bit little-endian, mono,
 *  16 kHz. Extra chunks are skipped; a data chunk longer than the file is
 *  truncated audio and refused. Throws `audio-invalid` on anything else. */
export function parseWatchWav(bytes: Uint8Array): WatchWav {
  const bad = (why: string): never => { throw Object.assign(new Error(why), { code: "audio-invalid" }); };
  if (bytes.byteLength < 44) bad("too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") bad("not a RIFF/WAVE file");
  let formatSeen = false;
  let at = 12;
  while (at + 8 <= bytes.byteLength) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.byteLength) bad("bad fmt chunk");
      const { format, channels, rate, bits } = {
        format: view.getUint16(body, true), channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true),
      };
      if (format !== 1 || channels !== 1 || rate !== 16000 || bits !== 16) bad("need PCM 16-bit mono 16 kHz");
      formatSeen = true;
    } else if (id === "data") {
      if (!formatSeen) bad("data before fmt");
      if (body + size > bytes.byteLength) bad("truncated data chunk");
      if (size === 0 || size % 2 !== 0) bad("empty or odd data chunk");
      if (size > DICTATION_WAV_LIMITS.maxPcmBytes) bad("recording too long");
      return { pcm: bytes.subarray(body, body + size) };
    }
    at = body + size + (size % 2); // chunks are word aligned
  }
  return bad("no data chunk");
}
