/** A watch recording is capped by the body limit (2 MiB, about 65 s of 16 kHz
 *  PCM16); the dictation service's own cap is far larger, and each push stays
 *  within its upload piece size (`DICTATION_RECORDING_LIMITS.chunkBytes`,
 *  mirrored here because a package imports no other package's source). */
export const DICTATION_WAV_LIMITS = {
  maxPcmBytes: 2 * 1024 * 1024,
  chunkBytes: 512 * 1024,
} as const;
