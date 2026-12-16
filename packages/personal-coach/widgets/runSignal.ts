// The end-of-step signal and the screen wake lock. Every browser API is
// feature-detected: a missing one is silence, never an error.

interface AudioWindow { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }

let audio: AudioContext | null = null;

/** Create or resume the audio context; call it from the ▶ gesture so the later tone may play. */
export function primeAudio(): void {
  try {
    const Ctor = (globalThis as unknown as AudioWindow).AudioContext ?? (globalThis as unknown as AudioWindow).webkitAudioContext;
    if (!Ctor) return;
    audio ??= new Ctor();
    if (audio.state === "suspended") void audio.resume().catch(() => {});
  } catch { audio = null; }
}

/** Two short tones, 880 then 660 Hz, quiet, and the vibration pattern. */
export function signal(): void {
  try { globalThis.navigator?.vibrate?.([80, 60, 80]); } catch { /* unsupported */ }
  try {
    if (!audio) return;
    const start = audio.currentTime;
    [880, 660].forEach((frequency, index) => {
      const osc = audio!.createOscillator();
      const gain = audio!.createGain();
      const at = start + index * 0.18;
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(0.12, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
      osc.connect(gain).connect(audio!.destination);
      osc.start(at);
      osc.stop(at + 0.14);
    });
  } catch { /* a blocked or closed context stays silent */ }
}

interface Lock { release(): Promise<void> }
/** Keeps the screen on; returns the release. */
export async function holdAwake(): Promise<() => void> {
  try {
    const lock = await (globalThis.navigator as unknown as { wakeLock?: { request(type: "screen"): Promise<Lock> } }).wakeLock?.request("screen");
    return () => { void lock?.release().catch(() => {}); };
  } catch { return () => {}; }
}
