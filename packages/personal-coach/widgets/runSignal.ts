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

/** A step is over: two short quiet tones, 880 then 660 Hz, and a vibration. */
export function signal(): void {
  try { globalThis.navigator?.vibrate?.([80, 60, 80]); } catch { /* unsupported */ }
  sound([880, 660], 0.12);
}

/** One of the last three seconds. */
export const softTick = (): void => sound([740], 0.05);

function sound(tones: readonly number[], volume: number): void {
  try {
    if (!audio) return;
    const start = audio.currentTime;
    tones.forEach((frequency, index) => {
      const osc = audio!.createOscillator();
      const gain = audio!.createGain();
      const at = start + index * 0.18;
      osc.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(volume, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
      osc.connect(gain).connect(audio!.destination);
      osc.start(at);
      osc.stop(at + 0.14);
    });
  } catch { /* a blocked or closed context stays silent */ }
}

const speech = (): SpeechSynthesis | undefined => { try { return globalThis.speechSynthesis; } catch { return undefined; } };

/** Browsers load their voices when first asked. */
export function primeVoice(): void { try { speech()?.getVoices(); } catch { /* no voice */ } }

/** Says it in the page's language. A device without such a voice stays silent: a wrong accent is worse than none. */
export function say(text: string, locale: string): void {
  try {
    const synth = speech();
    const language = locale.toLowerCase().split(/[-_]/)[0]!;
    const voices = (synth?.getVoices() ?? []).filter(({ lang }) => lang.toLowerCase().split(/[-_]/)[0] === language);
    const voice = voices.find(({ localService }) => localService) ?? voices[0];
    if (!synth || !voice) return;
    synth.cancel();
    const words = new SpeechSynthesisUtterance(text);
    words.voice = voice;
    words.lang = voice.lang;
    words.rate = 0.95;
    synth.speak(words);
  } catch { /* no voice */ }
}

export function hush(): void { try { speech()?.cancel(); } catch { /* no voice */ } }

interface Lock { release(): Promise<void> }
/** Keeps the screen on; returns the release. */
export async function holdAwake(): Promise<() => void> {
  try {
    const lock = await (globalThis.navigator as unknown as { wakeLock?: { request(type: "screen"): Promise<Lock> } }).wakeLock?.request("screen");
    return () => { void lock?.release().catch(() => {}); };
  } catch { return () => {}; }
}
