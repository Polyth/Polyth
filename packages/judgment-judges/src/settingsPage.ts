// Judges' settings page for agents: the same routes and validation as the page.
import type { SettingsArea } from "@polyth/plugins";
import { DEFAULT_DAILY_CAP, DESCRIPTION_MAX, MAX_DAILY_CAP, ROUNDS } from "./types.ts";

export const settingsPage: SettingsArea = {
  title: "Judges",
  about: "Checks of the person's own: what each asks, when, and what it then does.",
  words: "judge judges judgment checks rules second opinion permissions continue",
  rows: {
    judges: {
      title: "Judges",
      get: "/api/judges?projectId={project}",
      at: "judges",
      id: "id",
      name: "name",
      add: "POST /api/judges?projectId={project}",
      put: "PUT /api/judges/{id}?projectId={project}",
      remove: "DELETE /api/judges/{id}?projectId={project}&revision={revision}",
      into: "judge",
      revision: ["revision", "revision"],
      required: ["name", "enabled", "trigger", "evidence", "question", "fire", "effects"],
      fields: {
        name: { type: "text", title: "Name", max: 80, example: "Check unfinished work" },
        description: {
          type: "text", title: "Description", max: DESCRIPTION_MAX,
          example: "Asks after a turn whether the work it started is finished.",
        },
        enabled: { type: "switch", title: "On", default: true },
        trigger: {
          type: "choice", title: "When",
          options: { "turn-completed": "After a turn", "permission-requested": "Permission request", "limit-reached": "Usage limit" },
          default: "turn-completed",
        },
        filters: {
          type: "json", title: "Filters", example: {},
          about: "Optional { projectId } to narrow a judge to one project.",
        },
        evidence: {
          type: "list", title: "Evidence", min: 1, max: 6,
          example: { pick: "last-answer", maxChars: 1200 },
          about: "Entries { pick, maxChars }: pick is last-request, last-answer, commands-run, changed-files, open-todos or permission-request; maxChars is 100 to 4000. A permission judge must read permission-request.",
        },
        question: {
          type: "json", title: "Question",
          example: { type: "noul", text: "Is the work finished?" },
          about: "Object with type noul, choice, score or route, text, and labels (choice) or rubric (score); a limit judge uses type route.",
        },
        fire: {
          type: "json", title: "Fire condition", example: { threshold: 0.5, margin: 0.1 },
          about: "Object { threshold, margin } from 0 to 1; choice judges may also give label, the answer that fires them. Threshold and margin are not used by score or route.",
        },
        effects: {
          type: "list", title: "Act", min: 1, example: { kind: "timeline-marker" },
          about: "Entries { kind }: timeline-marker, needs-attention, suggest-follow-up (text), send-message (text), merge-isolated, approve-request, deny-request, set-approval (level on, all or off), switch-route; choice judges may add when with an answer name. Actions run as the person who saves the judge.",
        },
        routes: {
          type: "list", title: "Models it may switch to", max: 8,
          example: "claude::anthropic/opus",
          about: "Only for a limit judge: 1 to 8 route keys harness::provider/model.",
        },
        maxRounds: {
          type: "number", title: "Messages in a row",
          min: ROUNDS.min, max: ROUNDS.max, example: ROUNDS.default,
        },
        model: {
          type: "text", title: "Model", max: 200, example: "claude::anthropic/opus",
          about: "Optional harness::provider/model; absent uses the owner's Small Model.",
        },
        dailyCap: {
          type: "number", title: "Daily limit",
          min: 1, max: MAX_DAILY_CAP, default: DEFAULT_DAILY_CAP,
        },
      },
    },
  },
};
