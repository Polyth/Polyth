import type { SettingsArea, SettingsDocument, SettingsField } from "@polyth/plugins";
import { COACH_PRACTICE_LEAD_MINUTES, COACH_TASK_LEAD_MINUTES } from "./index.ts";

const coachProject = { title: "project", get: "/api/projects" } as const;
const ofProject = (get: string, rest: Omit<SettingsDocument, "get">): SettingsDocument =>
  ({ each: coachProject, get: `${get}?projectId={item}`, with: { projectId: "{item}" }, into: "", ...rest });

const lead = (title: string, options: readonly number[]): SettingsField =>
  ({ type: "choice", title, options, default: null, about: "Minutes before; none is no reminder" });
const checkIn = (name: string, at: string, title: string): Record<string, SettingsField> => ({
  [name]: { type: "switch", title, at: `${at}/enabled` },
  [`${name}Time`]: { type: "time", title: `${title}: Time`, at: `${at}/minuteOfDay` },
});

export const settingsPage: SettingsArea = {
  title: "Personal Coach",
  about: "How the person's coach talks and when it writes. Name the coach's project in the path.",
  words: "reminder check-in tone habit",
  documents: [
    ofProject("/api/personal-coach/settings", {
      at: "profile",
      put: "PUT /api/personal-coach/settings",
      fields: {
        tone: { type: "choice", title: "Style", options: ["supportive", "balanced", "direct"], default: "balanced" },
        initiative: {
          type: "choice", title: "Initiative",
          options: { reactive: "When I ask", balanced: "When it helps", proactive: "Often" }, default: "balanced",
        },
        challengeAssumptions: { type: "switch", title: "You may argue with me", default: true },
        timeZone: { type: "text", title: "Time zone", max: 100, example: "Europe/Kyiv", about: "Days and hours are counted by it" },
        rhythm: {
          type: "choice", title: "How often may the coach write by itself?", default: "active",
          options: { active: "Actively", moderate: "Moderately", off: "On schedule" },
        },
      },
    }),
    ofProject("/api/personal-coach/reminders", {
      at: "settings",
      put: "PUT /api/personal-coach/reminders",
      fields: {
        ...checkIn("morning", "dailyCheckIn", "Morning plan"),
        ...checkIn("evening", "eveningWrapUp", "Evening wrap-up"),
        ...checkIn("weekly", "weeklyReview", "Weekly review"),
        weeklyDay: { type: "number", title: "Weekly review: Day", at: "weeklyReview/day", min: 0, max: 6, about: "0 is Sunday" },
      },
    }),
    ofProject("/api/personal-coach/reminders", {
      at: "prefs",
      put: "PUT /api/personal-coach/reminders/prefs",
      fields: {
        enabled: { type: "switch", title: "When to write", default: true },
        taskLeadMinutes: lead("Before a task", COACH_TASK_LEAD_MINUTES),
        practiceLeadMinutes: lead("Before a practice", COACH_PRACTICE_LEAD_MINUTES),
        quietHours: {
          type: "json", title: "Quiet hours", default: null, example: { startMinute: 1320, endMinute: 480 },
          about: "Minutes after midnight: this is 22:00 to 8:00",
        },
      },
    }),
  ],
};
