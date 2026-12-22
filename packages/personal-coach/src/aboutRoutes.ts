import type { RouteHandler } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

const decodePart = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
};

const ROUTE = "/api/personal-coach/about";

/**
 * `/api/personal-coach/about`: what the coach knows about the person, in their
 * own words. Facts, closed topics and the one question waiting for an answer.
 * Project-scoped like the rest; unknown or foreign ids are the same not-found.
 */
export function personalCoachAboutRoutes(service: CoachStoreResolver): RouteHandler {
  return async (request) => {
    if (request.path !== ROUTE && !request.path.startsWith(`${ROUTE}/`)) return false;
    const { path, method, json } = request;
    const store = await service.forProject(request.space, await coachProjectIdOf(request, service));

    if (path === ROUTE) {
      if (method === "GET") {
        json(200, { topics: store.aboutTopics(), ask: store.openAsk() ?? null, keepSensitive: store.profile().keepSensitive });
        return true;
      }
      if (method === "POST") {
        const input = await request.body();
        if (input.source !== undefined && input.source !== "start" && input.source !== "person") {
          throw invalid('source must be "start" or "person"');
        }
        const fact = store.rememberAbout({
          ...(input.id !== undefined ? { id: input.id } : {}),
          topic: input.topic,
          text: input.text,
          ...(input.avoid !== undefined ? { avoid: input.avoid } : {}),
          ...(input.since !== undefined ? { since: input.since } : {}),
          ...(input.state !== undefined ? { state: input.state } : {}),
          ...(input.source !== undefined ? { source: input.source } : {}),
        });
        json(201, fact);
        return true;
      }
      return false;
    }

    if (path === "/api/personal-coach/about/choice") {
      if (method !== "PUT") return false;
      const input = await request.body();
      if (input.keepSensitive !== "ask" && input.keepSensitive !== "always") {
        throw invalid('keepSensitive must be "ask" or "always"');
      }
      const profile = store.updateProfile({ keepSensitive: input.keepSensitive });
      json(200, { keepSensitive: profile.keepSensitive });
      return true;
    }

    if (path === "/api/personal-coach/about/restore") {
      if (method !== "POST") return false;
      json(201, store.restoreAbout(await request.body()));
      return true;
    }

    const answerMatch = /^\/api\/personal-coach\/about\/([^/]+)\/answer$/.exec(path);
    if (answerMatch) {
      if (method !== "POST") return false;
      const input = await request.body();
      if (typeof input.keep !== "boolean") throw invalid("keep must be true or false");
      if (input.always !== undefined && typeof input.always !== "boolean") throw invalid("always must be true or false");
      const answered = store.answerAbout(decodePart(answerMatch[1]!), {
        keep: input.keep,
        ...(input.always !== undefined ? { always: input.always } : {}),
      });
      json(200, answered ?? { forgotten: decodePart(answerMatch[1]!) });
      return true;
    }

    const topicMatch = /^\/api\/personal-coach\/about\/topics\/([^/]+)$/.exec(path);
    if (topicMatch) {
      if (method !== "PUT") return false;
      const input = await request.body();
      json(200, store.setAboutTopic(decodePart(topicMatch[1]!), input.state));
      return true;
    }

    const askMatch = /^\/api\/personal-coach\/about\/asks\/([^/]+)$/.exec(path);
    if (askMatch) {
      if (method !== "POST") return false;
      const input = await request.body();
      json(200, store.closeAsk(decodePart(askMatch[1]!), input.state));
      return true;
    }

    const factMatch = /^\/api\/personal-coach\/about\/([^/]+)$/.exec(path);
    if (factMatch) {
      const id = decodePart(factMatch[1]!);
      if (method === "PATCH") {
        const input = await request.body();
        const patch: Parameters<typeof store.editAbout>[1] = {};
        if (input.topic !== undefined) patch.topic = input.topic;
        if (input.text !== undefined) patch.text = input.text;
        if (input.avoid !== undefined) patch.avoid = input.avoid;
        if (input.since !== undefined) patch.since = input.since;
        if (input.state !== undefined) patch.state = input.state;
        json(200, store.editAbout(id, patch));
        return true;
      }
      if (method === "DELETE") {
        store.forgetAbout(id);
        json(204, {});
        return true;
      }
      return false;
    }

    return false;
  };
}
