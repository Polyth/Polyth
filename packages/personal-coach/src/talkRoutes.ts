import type { RouteHandler } from "@polyth/contracts";
import { isAboutTopic } from "./about.ts";
import { isCoachTimeZone, localDateAt } from "./home.ts";
import type { CoachLine, CoachStore } from "./index.ts";
import { answerLine, beginLines, hurtsLine, planFailedLine, releaseLine, topicLine, type LineContext, type LineSaid } from "./lines.ts";
import { resolveCoachLocale } from "./outreachCopy.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";
import type { CoachLaunch } from "./sessionRoute.ts";

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
const PREFIX = "/api/personal-coach/talk/";
const WHAT = ["begin", "answer", "hurts", "ask", "release"] as const;

const required = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) throw invalid(`${name} must be text between 1 and ${max} characters`);
  return value.trim();
};

/** The language of the page that asks; what the coach says later by itself is said in it too. */
export function localeOf(store: CoachStore, given: unknown): string {
  if (given === undefined) return resolveCoachLocale(store.locale());
  const locale = resolveCoachLocale(required(given, "locale", 35));
  if (resolveCoachLocale(store.locale()) !== locale || !store.locale()) store.setLocale(locale);
  return locale;
}

/** Where the reader is to be brought. Without a single line there is only the day. */
export function lineSaidDto(store: CoachStore, line: CoachLine | undefined, now: number): { id: string; day: string } {
  const zone = store.profile().timeZone;
  return { id: line ? `line:${line.id}` : "", day: localDateAt(line?.createdAt ?? now, isCoachTimeZone(zone) ? zone : "UTC").key };
}

/** `POST /api/personal-coach/talk/{begin,answer,hurts,ask,release}`: what the coach says in set words. */
export function personalCoachTalkRoutes(
  service: CoachStoreResolver, launch: Pick<CoachLaunch, "planInThread">, now: () => number = Date.now,
): RouteHandler {
  /** Plan requests on their way now, so that a page opened meanwhile does not take them for lost. */
  const sending = new Set<string>();
  return async (request) => {
    if (request.method !== "POST" || !request.path.startsWith(PREFIX)) return false;
    const what = request.path.slice(PREFIX.length) as (typeof WHAT)[number];
    if (!WHAT.includes(what)) return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);
    const body = await request.body();
    const ctx: LineContext = { store, locale: localeOf(store, body.locale), now: now() };

    let said: LineSaid;
    let again = false;
    if (what === "begin") {
      const timeZone = typeof body.timeZone === "string" && isCoachTimeZone(body.timeZone) ? body.timeZone : undefined;
      said = beginLines(ctx, { sending: sending.has(projectId), ...(timeZone ? { timeZone } : {}) });
    } else if (what === "answer") {
      const line = required(body.line, "line", 200).replace(/^line:/, "");
      again = store.getLine(line)?.step === "plan-failed";
      said = answerLine(ctx, {
        line, clientId: required(body.clientId, "clientId", 200),
        ...(body.reply !== undefined ? { reply: body.reply } : {}), ...(body.text !== undefined ? { text: body.text } : {}),
      });
    } else if (what === "hurts") {
      if (body.itemKind !== "routine" && body.itemKind !== "commitment") throw invalid('itemKind must be "routine" or "commitment"');
      const itemId = required(body.itemId, "itemId", 200);
      // The name of the step is only a help to the coach: a long one never stands in the way.
      const step = typeof body.step === "string" && body.step.trim() ? body.step.trim().slice(0, 80) : undefined;
      said = hurtsLine(ctx, { itemKind: body.itemKind, itemId, ...(step ? { step } : {}) });
    } else if (what === "ask") {
      if (!isAboutTopic(body.topic)) throw invalid("topic is not one of the known topics");
      said = topicLine(ctx, body.topic);
    } else {
      try {
        said = releaseLine(ctx, required(body.itemId, "itemId", 200));
      } catch (cause) {
        if ((cause as { code?: string }).code !== "not-held") throw cause;
        request.json(409, { error: "not-held" });
        return true;
      }
    }

    if (said.planLine) {
      sending.add(projectId);
      try {
        await launch.planInThread(request.space, projectId, { line: said.planLine, again });
        store.noteLine(said.planLine, { sent: true });
      } catch {
        said = planFailedLine({ ...ctx, now: now() });
      } finally {
        sending.delete(projectId);
      }
    }
    request.json(200, lineSaidDto(store, said.line, now()));
    return true;
  };
}
