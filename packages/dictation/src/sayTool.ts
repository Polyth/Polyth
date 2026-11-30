// Polyth-owned `polyth_say` agent tool: "tell me at 18:30 that …". The phrase
// is spoken in the server voice right away; at the time, the person the calling
// turn acts for gets a notice that plays it. Nobody else can be addressed.
import { randomUUID } from "node:crypto";
import type { AgentCapabilityContribution, JsonObject, ToolExecutionContext } from "@polyth/contracts";
import type { ServerVoiceNotices } from "@polyth/plugins";
import { SAY_LATE_LIMIT_MS, systemClock, type SayJob, type SayScheduler } from "./sayScheduler.ts";
import { SAY_MAX_AHEAD_MINUTES, isZone, isoWithOffset, resolveDeliverAt, serverZone, wallTime } from "./sayTime.ts";
import type { SaySpeech } from "./saySpeech.ts";

export const SAY_TOOL_ID = "dictation.say-tool";
export const SAY_TOOL_NAME = "polyth_say";
/** Pending reminders one person may hold in a Space; a looping agent cannot pile them up. */
export const SAY_MAX_PENDING = 20;
const TEXT_LIMIT = 300;
const TITLE_LIMIT = 60;
const DEFAULT_TITLE = "Polyth";

export interface SayToolDeps {
  scheduler: SayScheduler;
  /** The host's voice notices, resolved when needed. */
  notices(): ServerVoiceNotices | undefined;
  speak(text: string, lang?: string): Promise<SaySpeech>;
  /** The session's project in `spaceId`; must reject a foreign session. */
  sessionProject(spaceId: string, sessionId: string): Promise<string | undefined>;
  /** False once the package is disabled. */
  enabled?(): boolean;
  now?: () => number;
  /** IANA zone for wall-clock times given without one (the server's zone). */
  defaultTimeZone?: () => string;
}

const err = (message: string, code = "invalid-input"): Error => Object.assign(new Error(message), { code });

/** Hands one reminder to the host, which files it and alerts the person's devices. */
export async function deliverSayJob(notices: ServerVoiceNotices | undefined, job: SayJob): Promise<void> {
  if (!notices) throw err("spoken notices are not available on this server", "unavailable");
  await notices.deliver({ userId: job.userId, spaceId: job.spaceId }, {
    key: `say:${job.id}`,
    title: job.title || DEFAULT_TITLE,
    body: job.text,
    ...(job.sound ? { sound: job.sound } : {}),
    ...(job.sessionId ? { sessionId: job.sessionId } : {}),
    ...(job.projectId ? { projectId: job.projectId } : {}),
  });
}

const inputSchema: JsonObject = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: ["create", "list", "cancel"] },
    text: {
      type: "string",
      description: `create: the exact sentence to speak (1-${TEXT_LIMIT} characters), in the person's language and as direct speech.`,
    },
    inMinutes: { type: "number", description: `create: say it this many minutes from now (above 0, at most ${SAY_MAX_AHEAD_MINUTES}). Leave out inMinutes and at to say it now.` },
    at: { type: "string", description: "create: HH:MM (next occurrence), YYYY-MM-DDTHH:MM (wall clock in timeZone) or RFC 3339 with an offset; at most 7 days ahead." },
    timeZone: { type: "string", description: "IANA zone for at and for displayed times, e.g. Europe/Kyiv. Defaults to the server's zone." },
    lang: { type: "string", description: "create: BCP-47 language of text, e.g. uk-UA. Picks a voice that can read it." },
    title: { type: "string", description: `create: short notice title (at most ${TITLE_LIMIT} characters).` },
    id: { type: "string", description: "cancel: the reminder id from create or list." },
  },
};

const optionalText = (value: unknown, field: string): string => {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw err(`${field} must be a string`);
  return value.trim();
};

export function createSayAgentTool(deps: SayToolDeps): AgentCapabilityContribution {
  const now = deps.now ?? systemClock.now;
  const defaultZone = deps.defaultTimeZone ?? serverZone;

  const run = async (input: JsonObject, ctx: ToolExecutionContext): Promise<{ output: string; metadata?: JsonObject }> => {
    if (!ctx.sessionId || !ctx.spaceId) throw err(`${SAY_TOOL_NAME} needs a Polyth session`, "unavailable");
    // The only possible recipient; taken from the server's record of the turn.
    const userId = ctx.actorUserId;
    if (!userId || userId.startsWith("system:")) {
      throw err("spoken reminders go to the person a turn acts for; this turn acts for no one", "forbidden");
    }
    if (deps.enabled && !deps.enabled()) throw err("Voice & Dictation is turned off", "unavailable");
    const spaceId = ctx.spaceId;
    const projectId = await deps.sessionProject(spaceId, ctx.sessionId);
    if (!projectId || projectId !== ctx.projectId) throw err("this session is not available for spoken reminders", "not-found");
    const zoneInput = optionalText(input.timeZone, "timeZone");
    if (zoneInput && !isZone(zoneInput)) throw err(`timeZone: unknown IANA zone ${zoneInput}`);
    const zone = zoneInput || defaultZone();
    const t0 = now();
    const clock = `Now: ${wallTime(t0, zone)}.`;
    const describe = (job: SayJob) =>
      `${job.id}: ${isoWithOffset(job.deliverAt, zone)} (${wallTime(job.deliverAt, zone)}), ${job.sound ? "spoken" : "text-only"}${job.title ? `, title: ${job.title}` : ""}\n  text: ${job.text}`;

    // Only the reminders set from this chat: a chat may be shared, and the
    // words of a reminder set in another (private) chat must not reach its
    // other readers through this tool's output.
    const here = (job: { sessionId?: string }) => job.sessionId === ctx.sessionId;

    if (input.action === "list") {
      const jobs = deps.scheduler.list(spaceId, userId).filter(here);
      if (jobs.length === 0) return { output: `${clock}\nNo spoken reminders set from this chat are pending for this person.`, metadata: { count: 0 } };
      return {
        output: [clock, `Pending spoken reminders this person set from this chat (${jobs.length}):`, ...jobs.map(describe)].join("\n"),
        metadata: { count: jobs.length },
      };
    }

    if (input.action === "cancel") {
      const id = optionalText(input.id, "id");
      if (!id) throw err("id is required to cancel");
      // Another person's, Space's or chat's reminder reads as absent, never as forbidden.
      if (!deps.scheduler.list(spaceId, userId).some((job) => job.id === id && here(job))) throw err(`no pending spoken reminder ${id}`, "not-found");
      const job = deps.scheduler.cancel(spaceId, userId, id);
      if (!job) throw err(`no pending spoken reminder ${id}`, "not-found");
      return { output: `Cancelled ${describe(job)}`, metadata: { id: job.id, status: "cancelled" } };
    }

    if (input.action !== "create") throw err("action must be create, list or cancel");
    const text = optionalText(input.text, "text");
    if (!text) throw err("text is required");
    if ([...text].length > TEXT_LIMIT) throw err(`text must be at most ${TEXT_LIMIT} characters`);
    const title = optionalText(input.title, "title");
    if ([...title].length > TITLE_LIMIT) throw err(`title must be at most ${TITLE_LIMIT} characters`);
    const lang = optionalText(input.lang, "lang");
    if (lang && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(lang)) throw err("lang must be a BCP-47 tag such as uk-UA");
    const { deliverAt, immediate } = resolveDeliverAt(input, zone, t0);
    const notices = deps.notices();
    if (!notices) throw err("spoken notices are not available on this server", "unavailable");
    const assertRoom = () => {
      if (!immediate && deps.scheduler.list(spaceId, userId).length >= SAY_MAX_PENDING) {
        throw err(`this person already has ${SAY_MAX_PENDING} pending spoken reminders; cancel one first`, "conflict");
      }
    };
    assertRoom();

    const speech = await deps.speak(text, lang || undefined);
    // A stopped call or a disabled package must not leave a reminder behind.
    ctx.signal?.throwIfAborted();
    if (deps.enabled && !deps.enabled()) throw err("Voice & Dictation is turned off", "unavailable");
    let sound: string | undefined;
    let reason = "";
    if ("wav" in speech) {
      try {
        sound = notices.prepare({ userId, spaceId }, { wav: speech.wav, expiresAt: deliverAt + SAY_LATE_LIMIT_MS });
      } catch {
        reason = "the server could not keep the voice clip";
      }
    } else reason = speech.reason;

    const job: SayJob = {
      id: randomUUID(), spaceId, userId, sessionId: ctx.sessionId, projectId, text, title, deliverAt,
      ...(sound ? { sound } : {}),
      createdAt: t0,
    };
    if (immediate) await deliverSayJob(notices, job);
    else {
      assertRoom();
      deps.scheduler.add(job);
    }

    const iso = isoWithOffset(deliverAt, zone);
    const local = wallTime(deliverAt, zone);
    const voice = sound ? "spoken" : "text-only";
    return {
      output: [
        clock,
        immediate ? `Sent to the person now. id: ${job.id}` : `Spoken reminder scheduled. id: ${job.id}`,
        `Time: ${iso} (${local})`,
        `Voice: ${voice}${reason ? ` (${reason})` : ""}`,
        ...(sound ? ["A phone plays the clip only if the app installed it before the push (open Polyth now); otherwise it uses its usual sound."] : []),
        immediate
          ? "Confirm to the person that it was sent."
          : `Confirm the time (${local}) to the person. Cancel with action "cancel", id "${job.id}".`,
      ].join("\n"),
      metadata: {
        id: job.id, deliverAt: iso, localTime: local, timeZone: zone, voice,
        ...(reason ? { reason } : {}),
        status: immediate ? "sent" : "scheduled",
      },
    };
  };

  return {
    descriptor: {
      id: SAY_TOOL_ID,
      kind: "tool",
      owner: "dictation",
      scope: "deployment",
      revision: "1",
      name: SAY_TOOL_NAME,
      description: "Say something to the person by voice, now or at a time. Use it whenever the person asks to be told or reminded something by voice (\"tell me in 10 minutes that …\", \"remind me at 18:30 that …\", \"нагадай голосом …\"). Pass in text the exact sentence to speak, in the person's language, rewritten as direct speech: \"that today will be a wonderful day\" becomes \"Сьогодні буде прекрасний день.\" It is synthesized now and delivered to this person's devices as a notice that speaks it. If something has to be worked out at that time (\"in an hour tell me the weather\"), schedule a prompt with polyth_planner and call polyth_say from that turn. Actions: create (text + at most one of inMinutes or at, neither means now; optional timeZone, lang, title), list (this person's pending reminders set from this chat), cancel (id of one of them). Times without an offset use timeZone (default: the server's zone; the result shows the current time). Confirm the resolved time to the person.",
      inputSchema,
      trust: "workspace",
      mutating: true,
    },
    // Reaches only the person the turn acts for; counts and horizon are capped.
    autoApprove: () => true,
    execute: run,
  };
}
