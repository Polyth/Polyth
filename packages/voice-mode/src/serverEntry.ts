// Voice mode is a browser experience: it records through the dictation
// package's routes, speaks through its TTS proxy and sends turns through the
// conversation's own composer. Its own routes are the small-model narrator
// (`narrateRoutes.ts`): a status read and one rate-limited remark per call;
// the small-model choice between steering and queueing words spoken while the
// agent works (`correctionRoutes.ts`); the spoken-conversation lease
// (`liveRoutes.ts`) that lets the agent know its reply will be heard, not read;
// and the session brief said from templates (`briefRoutes.ts`).
// A paired phone, the main voice device, may use them with the same
// `dictation.use` grant it already has for its voice; everything else under
// /api/voice-mode stays default-deny.
import { TURN_CONTEXT, localOnlyRemoteAccess, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { BRIEF_PATH, briefRoutes } from "./briefRoutes.ts";
import { settingsPage } from "./settingsPage.ts";
import { CORRECTION_MAX_OUTPUT_TOKENS, CORRECTION_PATH, CORRECTION_TIMEOUT_MS, correctionRoutes } from "./correctionRoutes.ts";
import { VOICE_LIVE_PATH, createVoiceLive, type VoiceLive } from "./liveRoutes.ts";
import {
  NARRATE_MAX_OUTPUT_TOKENS,
  NARRATE_PATH,
  NARRATE_TIMEOUT_MS,
  NARRATION_STATUS_PATH,
  narrateRoutes,
  type NarrateCompletion,
} from "./narrateRoutes.ts";

export const VOICE_MODE_REMOTE_ACCESS = {
  ...localOnlyRemoteAccess(["voice-mode"]),
  http: [
    { methods: ["GET"] as const, path: NARRATION_STATUS_PATH, capability: "dictation.use", mutation: false },
    // A mutation: each call spends the account's small-model budget.
    { methods: ["POST"] as const, path: NARRATE_PATH, capability: "dictation.use", mutation: true, maxBodyBytes: 512 },
    // Spends the same budget. The limit fits the longest routed utterance.
    { methods: ["POST"] as const, path: CORRECTION_PATH, capability: "dictation.use", mutation: true, maxBodyBytes: 4096 },
    // Marks one of the person's own conversations as spoken for a minute or so.
    { methods: ["POST"] as const, path: VOICE_LIVE_PATH, capability: "dictation.use", mutation: true, maxBodyBytes: 512 },
    // Reads one of the person's own conversations; a POST, so a mutation to the policy.
    { methods: ["POST"] as const, path: BRIEF_PATH, capability: "dictation.use", mutation: true, maxBodyBytes: 512 },
  ],
};

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  let routes: ReturnType<typeof narrateRoutes> | null = null;
  let corrections: ReturnType<typeof correctionRoutes> | null = null;
  let live: VoiceLive | null = null;
  let briefs: ReturnType<typeof briefRoutes> | null = null;
  let turnContext: { dispose(): void } | null = null;
  const smallModel = (userId: string) => {
    const model = host.smallModel(userId);
    return model ? { label: model.modelID } : undefined;
  };
  // Only the account's small model, and only its tool-less direct completion:
  // what it reads is untrusted session content.
  const completion = (purpose: string, maxOutputTokens: number, timeoutMs: number) =>
    async ({ userId, systemPrompt, prompt, signal }: NarrateCompletion): Promise<string> => {
      const model = host.smallModel(userId);
      if (!model) throw Object.assign(new Error("No small model is configured"), { code: "unsupported" });
      const runtime = await host.runtimes.forProject("__default__", undefined, model.harnessId);
      const result = await host.smallModelComplete(runtime, {
        cwd: process.cwd(),
        systemPrompt,
        prompt,
        model,
        maxOutputTokens,
        timeoutMs,
        signal,
        purpose,
        requireDirect: true,
      });
      return result.text;
    };
  return {
    remoteAccess: VOICE_MODE_REMOTE_ACCESS,
    settings: settingsPage,
    routes: async (request) => (live && await live.routes(request))
      || (corrections && await corrections(request))
      || (briefs && await briefs(request))
      || (routes ? routes(request) : false),
    onEnable() {
      live = createVoiceLive({ forSpace: (space) => host.forSpace(space), now: () => Date.now() });
      // Resolved lazily: the host provides the seam; absent means no hint.
      turnContext = host.services.get(TURN_CONTEXT)?.register(live.contributor) ?? null;
      routes = narrateRoutes({
        forSpace: (space) => host.forSpace(space),
        smallModel,
        complete: completion("voice-narration", NARRATE_MAX_OUTPUT_TOKENS, NARRATE_TIMEOUT_MS),
        now: () => Date.now(),
      });
      corrections = correctionRoutes({
        forSpace: (space) => host.forSpace(space),
        smallModel,
        complete: completion("voice-routing", CORRECTION_MAX_OUTPUT_TOKENS, CORRECTION_TIMEOUT_MS),
        now: () => Date.now(),
      });
      briefs = briefRoutes({ forSpace: (space) => host.forSpace(space), now: () => Date.now() });
    },
    onDisable() {
      turnContext?.dispose();
      turnContext = null;
      live?.dispose();
      live = null;
      routes?.dispose();
      routes = null;
      corrections?.dispose();
      corrections = null;
      briefs?.dispose();
      briefs = null;
    },
  };
}
