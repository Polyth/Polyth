// What the composer mic does when pressing it could not work: voice was never
// set up, or the engine in use cannot hear for a reason a person can act on.
// Both are read from the voice guide, which names no endpoint or key, so a
// paired device decides the same way this computer does.

import type { VoiceGuideView } from "../src/browser.ts";

export { VOICE_ENGINE_CHANGED_EVENT } from "../src/browser.ts";

export type MicBlocker =
  | { kind: "not-set-up" }
  | { kind: "key"; engine: string }
  /** The service runs in a region the server does not hold yet (Azure). */
  | { kind: "region"; engine: string }
  | { kind: "model"; engine: string }
  /** `percent` is null while the size of the download is still unknown. */
  | { kind: "downloading"; engine: string; percent: number | null };

export interface MicRoutes {
  /** The server (or the direct provider) says it can take this dictation. */
  engineAvailable: boolean;
  /** This device's recognizer may stand in for the engine. */
  deviceFallback: boolean;
}

/** A guide answer that can be reasoned about; an older server's is not. */
export function readableGuide(view: unknown): VoiceGuideView | null {
  const candidate = view as Partial<VoiceGuideView> | null | undefined;
  return candidate
    && typeof candidate.selection?.listenReady === "boolean"
    && Array.isArray(candidate.catalog?.offers)
    && Array.isArray(candidate.environment?.keyed)
    && Array.isArray(candidate.environment?.installedModels)
    && Array.isArray(candidate.downloads)
    ? candidate as VoiceGuideView
    : null;
}

/** Nobody chose an engine yet and the one configured cannot hear. */
export const voiceNotSetUp = (view: VoiceGuideView, guideRevision: number | undefined): boolean =>
  !view.selection.listenReady && guideRevision === undefined;

/** Why the engine in use cannot hear, where a person can do something about
 *  it. Null for a ready engine and for every other failure. */
export function listenProblem(view: VoiceGuideView): Exclude<MicBlocker, { kind: "not-set-up" }> | null {
  if (view.selection.listenReady) return null;
  const offer = view.catalog.offers.find((candidate) => candidate.id === view.selection.listen);
  if (!offer || offer.apply.kind !== "listen") return null;
  const engine = view.selection.listenLabel;
  const model = offer.apply.localModel;
  if (model) {
    if (view.environment.runtime === "unsupported") return null;
    const parts = view.downloads.filter((download) =>
      download.kind === "runtime" || (download.kind === "model" && download.id === model));
    const running = parts.filter((download) => download.state === "downloading");
    if (running.length > 0) {
      const total = running.reduce((sum, download) => sum + download.totalBytes, 0);
      const done = running.reduce((sum, download) => sum + download.downloadedBytes, 0);
      // An unknown part would make the share a guess.
      const known = total > 0 && running.every((download) => download.totalBytes > 0);
      return {
        kind: "downloading",
        engine,
        percent: known ? Math.max(0, Math.min(99, Math.floor((done / total) * 100))) : null,
      };
    }
    if (view.environment.runtime !== "ready" || !view.environment.installedModels.includes(model)) {
      return { kind: "model", engine };
    }
  }
  if (offer.needs.key && !view.environment.keyed.includes(offer.id)) return { kind: "key", engine };
  if (offer.needs.region && !view.environment.regions?.listen) return { kind: "region", engine };
  return null;
}

/** What a press on the idle mic should explain instead of capturing. Voice
 *  that was never set up always asks first. A problem with the engine only
 *  blocks where no route would work: a working fallback keeps dictating. */
export function micBlocker(
  view: VoiceGuideView | null,
  guideRevision: number | undefined,
  routes: MicRoutes,
): MicBlocker | null {
  if (!view) return null;
  if (voiceNotSetUp(view, guideRevision)) return { kind: "not-set-up" };
  if (routes.engineAvailable || routes.deviceFallback) return null;
  return listenProblem(view);
}

/** `key` opens the Listening page, where the key (or the region) is typed. */
export type MicSetupAction = "setup" | "key" | "start";

export interface MicSetupContent {
  title: string;
  body: string;
  /** The first button is the primary one. */
  actions: Array<{ id: MicSetupAction; label: string }>;
  /** Said instead of a button where this device cannot change the server. */
  note: string | null;
}

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** The popover's words and choices. `canConfigure` is false on a device that
 *  may not change the server's voice settings. */
export function micSetupContent(
  blocker: MicBlocker,
  options: { canConfigure: boolean; canStartNow: boolean },
  t: Translate,
): MicSetupContent {
  const { canConfigure, canStartNow } = options;
  if (blocker.kind === "not-set-up") {
    const actions: MicSetupContent["actions"] = [];
    if (canConfigure) actions.push({ id: "setup", label: t("dictation.mic.notSetUpSetup") });
    if (canStartNow) actions.push({ id: "start", label: t("dictation.mic.notSetUpStart") });
    return {
      title: t("dictation.mic.notSetUpTitle"),
      body: !canConfigure ? t("dictation.mic.setUpElsewhere")
        : canStartNow ? t("dictation.mic.notSetUpBody")
        : t("dictation.mic.notSetUpBodySetupOnly"),
      actions,
      note: null,
    };
  }
  const engine = blocker.engine;
  const copy = blocker.kind === "key"
    ? { title: t("dictation.mic.keyTitle"), body: t("dictation.mic.keyBody", { engine }), action: t("dictation.mic.keyAction") }
    : blocker.kind === "region"
      ? { title: t("dictation.mic.regionTitle"), body: t("dictation.mic.regionBody", { engine }), action: t("dictation.mic.regionAction") }
    : blocker.kind === "model"
      ? { title: t("dictation.mic.modelTitle"), body: t("dictation.mic.modelBody", { engine }), action: t("dictation.mic.openSetup") }
      : {
        title: blocker.percent === null
          ? t("dictation.mic.downloadingTitle")
          : t("dictation.mic.downloadingTitlePercent", { percent: blocker.percent }),
        body: t("dictation.mic.downloadingBody", { engine }),
        action: t("dictation.mic.openSetup"),
      };
  return {
    title: copy.title,
    body: copy.body,
    actions: canConfigure ? [{ id: blocker.kind === "key" || blocker.kind === "region" ? "key" : "setup", label: copy.action }] : [],
    note: canConfigure ? null : t("dictation.mic.askOwner"),
  };
}
