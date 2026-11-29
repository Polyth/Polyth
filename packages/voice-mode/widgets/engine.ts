// Who hears the conversation and where the audio goes: the voice window's one
// quiet line, and the menu of listening choices that are ready now. Both come
// from the voice guide and the route in use; what cannot be read is not shown.

import { DEFAULT_VOICE_NEEDS, type VoiceGuideView, type VoiceNeeds, type VoiceOffer } from "@polyth/dictation";
import { planVoice, type VoiceDeviceFacts } from "@polyth/dictation/voice-runtime";
import { formatVoiceString, type VoiceModeStrings } from "../src/strings.ts";
import type { VoiceRecognitionChoice } from "../src/prefs.ts";
import type { RecognitionRoute } from "./listener.ts";

export { VOICE_ENGINE_CHANGED_EVENT } from "@polyth/dictation";

export type EnginePlace = "computer" | "device" | "online";

export interface EngineInUse {
  /** The offer it corresponds to, for the menu's check mark. */
  offer: string | null;
  name: string;
  /** Null for a hand-made setup, whose whereabouts the guide does not say. */
  where: string | null;
  place: EnginePlace | null;
}

export interface EngineFacts {
  view: VoiceGuideView;
  /** This device may change the server's voice settings. */
  canConfigure: boolean;
  device: VoiceDeviceFacts;
  /** Voice mode's own preference: the dictation engine or always the browser. */
  recognition: VoiceRecognitionChoice;
  /** The route the open microphone uses; null before one opened. */
  route: RecognitionRoute["kind"] | null;
  /** That browser route asked the recognizer to stay on this device. */
  routeOnDevice: boolean;
  /** The person lets the browser recognizer stay on this device. */
  onDeviceSpeech: boolean;
}

const isDeviceRecognizer = (offer: VoiceOffer): boolean =>
  offer.apply.kind === "listen" && offer.apply.provider === "web-speech";

export function engineInUse(facts: EngineFacts, strings: VoiceModeStrings): EngineInUse | null {
  const { view, route, device } = facts;
  const selected = view.catalog.offers.find((offer) => offer.id === view.selection.listen);
  const browser = facts.recognition === "browser" || route === "browser"
    || (route === null && !!selected && isDeviceRecognizer(selected));
  if (browser) {
    // Before a microphone opened, a device without a recognizer has nothing
    // true to say.
    if (route === null && device.deviceListening === "none") return null;
    const stays = route === "browser"
      ? facts.routeOnDevice
      : facts.onDeviceSpeech && device.deviceListening === "device";
    return {
      offer: view.catalog.offers.find(isDeviceRecognizer)?.id ?? null,
      name: strings.engineDevice,
      where: stays ? strings.whereDevice : formatVoiceString(strings.whereOnline, { vendor: strings.browserVendor }),
      place: stays ? "device" : "online",
    };
  }
  // A server route while the selected engine cannot hear means something else
  // is listening (a fallback the guide does not name).
  if (!view.selection.listenReady || !view.selection.listenLabel) return null;
  const name = view.selection.listenLabel;
  if (!selected) return { offer: null, name, where: null, place: null };
  if (selected.placement === "cloud") {
    return {
      offer: selected.id,
      name,
      where: formatVoiceString(strings.whereOnline, { vendor: selected.vendor }),
      place: "online",
    };
  }
  if (selected.placement !== "computer") return { offer: selected.id, name, where: null, place: null };
  return {
    offer: selected.id,
    name,
    // On a paired phone "this computer" would read as the phone.
    where: facts.canConfigure ? strings.whereComputer : strings.whereYourComputer,
    place: "computer",
  };
}

export const engineLineText = (engine: EngineInUse, strings: VoiceModeStrings): string =>
  engine.where === null ? engine.name : formatVoiceString(strings.engineLine, { engine: engine.name, where: engine.where });

export interface EngineChoice {
  offer: string;
  label: string;
  /** Where the audio goes. */
  detail: string;
  checked: boolean;
}

/** The listening choices usable right now, in the guide's own order. */
export function engineChoices(
  facts: EngineFacts,
  needs: VoiceNeeds,
  inUse: string | null,
  strings: VoiceModeStrings,
): EngineChoice[] {
  return planVoice(facts.view, needs ?? DEFAULT_VOICE_NEEDS, facts.device).listen
    .filter((pick) => pick.ready)
    .map(({ offer }) => {
      const device = isDeviceRecognizer(offer);
      const detail = device
        ? facts.onDeviceSpeech && facts.device.deviceListening === "device"
          ? strings.menuDevice
          : formatVoiceString(strings.menuOnline, { vendor: strings.browserVendor })
        : offer.placement === "cloud"
          ? formatVoiceString(strings.menuOnline, { vendor: offer.vendor })
          : strings.menuComputer;
      return {
        offer: offer.id,
        label: device ? strings.engineDevice : offer.label,
        detail,
        checked: offer.id === inUse,
      };
    });
}

/** What the voice window needs to read and switch the engine. */
export interface VoiceEngineSource {
  load(): Promise<VoiceGuideView>;
  canConfigure(): Promise<boolean>;
  device(): Promise<VoiceDeviceFacts>;
  needs(): VoiceNeeds;
  onDeviceSpeech(): boolean;
  recognition(): VoiceRecognitionChoice;
  /** Apply an offer and make the next utterance use it. */
  apply(offer: string, languages: readonly string[]): Promise<VoiceGuideView>;
  /** Called after a successful switch, before the guide is shown again. */
  switched(): void;
  openSettings(): void;
}
