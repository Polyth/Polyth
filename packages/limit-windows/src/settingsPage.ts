// Limit windows' settings page for agents: each account's window plan.
import type { SettingsArea } from "@polyth/plugins";
import { MAX_LEAD, MAX_TIMES } from "./plan.ts";

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export const settingsPage: SettingsArea = {
  title: "Limit windows",
  about: "When each account starts a new limit window.",
  words: "limit windows usage quota account reset schedule plan",
  documents: [
    {
      each: { title: "account", get: "/api/limit-windows/state", at: "sources", id: "id", name: "title" },
      get: "/api/limit-windows/state",
      at: "sources/id={item}/plan",
      put: "PUT /api/limit-windows/plans/{item}",
      into: "",
      revision: ["sources/id={item}/revision", "expectedRevision"],
      fields: {
        mode: {
          type: "choice", title: "Start windows",
          options: { off: "Off", hour: "At an hour", reset: "After reset" }, default: "off",
        },
        times: {
          type: "list", title: "New window at", max: MAX_TIMES, example: "09:00",
          pattern: CLOCK, default: ["09:00"],
          about: "Local HH:MM times a new window starts; at least one when mode is hour.",
        },
        days: {
          type: "list", title: "Days", max: 7, example: 0, default: [],
          options: { 0: "Sun", 1: "Mon", 2: "Tue", 3: "Wed", 4: "Thu", 5: "Fri", 6: "Sat" },
          about: "Empty means every day.",
        },
        lead: {
          type: "number", title: "Prepare ahead", min: 0, max: MAX_LEAD, default: 1,
          about: "Also start this many windows before the hour, so a window ends right on it.",
        },
        rolling: {
          type: "switch", title: "Keep restarting", default: false,
          about: "After each reset start the next window at once, as long as it ends by the next chosen hour.",
        },
        activeFrom: {
          type: "text", title: "Only during these hours: From", example: "08:00", default: null, pattern: CLOCK,
          about: "For mode reset; set activeFrom and activeUntil together with one object.",
        },
        activeUntil: { type: "text", title: "Only during these hours: Until", example: "23:00", default: null, pattern: CLOCK },
        timeZone: {
          type: "text", title: "Time zone", example: "UTC", default: "UTC",
          about: "An IANA time zone; the page saves the device's own.",
        },
        model: {
          type: "model", title: "Model", default: null,
          about: "Absent uses the account's cheapest model.",
        },
        skipMeters: {
          type: "list", title: "Which windows", max: 8, example: "claude", default: [],
          pattern: /^[a-z][a-z-]{0,39}$/,
          about: "Meter ids this plan leaves alone; read the account's meters to see them.",
        },
      },
    },
  ],
};
