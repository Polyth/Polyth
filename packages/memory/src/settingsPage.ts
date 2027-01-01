// Memory's settings page for agents: the Space's tidying rules, a project's delivery policy and tidying, and own notes.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Memory",
  about: "Project memory: what agents recall and record, and how notes are tidied.",
  documents: [
    {
      get: "/api/memory/policy?projectId={project}",
      put: "PUT /api/memory/policy",
      into: "patch",
      with: { projectId: "{project}" },
      revision: ["settingsRevision", "expectedSettingsRevision"],
      fields: {
        mode: {
          type: "choice", title: "Mode",
          options: { auto: "Automatic", "read-only": "Read-only", off: "Off" }, default: "auto",
        },
        maxRecords: { type: "number", title: "Max records", at: "contextBudget/maxRecords", min: 0, max: 8, default: 6 },
        maxBytes: { type: "number", title: "Max bytes", at: "contextBudget/maxBytes", min: 0, max: 6144, default: 6144 },
        crossProjectRecall: {
          type: "choice", title: "Other projects",
          options: { ask: "Ask before searching them", allow: "Search them without asking", off: "Never search them" }, default: "ask",
          about: "Lets agents here search the memory of other projects the person can open and whose memory is on.",
        },
        crossProjectScope: {
          type: "choice", title: "Which projects",
          options: { all: "All my projects", selected: "Only the ones I choose" }, default: "all",
        },
        crossProjectIds: {
          type: "list", title: "Chosen projects", max: 200, example: "other-project",
          about: "Project ids searched when crossProjectScope is selected.",
        },
        blockWithoutMemory: { type: "switch", title: "Block when memory is unavailable", default: false },
        reviewPolicy: {
          type: "choice", title: "Harvest review",
          options: { "low-risk-auto-active": "Activate automatically", manual: "Manual review" }, default: "manual",
        },
        utilityModel: {
          type: "model", title: "Utility model",
          risks: ["sends", "spends"],
        },
        utilityBudget: {
          type: "number", title: "Utility call budget", at: "utilityBudget/maxCalls", min: 0, max: 10000, default: 0,
          about: "Most model calls harvesting may make.",
        },
        utilityModelAllowed: {
          type: "switch", title: "Allow utility model for harvesting (explicit consent)", default: false,
          risks: ["sends"],
        },
        exclusions: {
          type: "json", title: "Never remembered",
          example: { sessions: [], sources: [], paths: [] },
          about: "Objects { sessions, sources, paths } listing what memory never records or recalls.",
        },
      },
    },
    {
      get: "/api/memory/upkeep?projectId={project}",
      put: "PUT /api/memory/upkeep",
      into: "patch",
      with: { projectId: "{project}" },
      fields: {
        ownRules: {
          type: "switch", title: "Own rules for this project", default: false,
          about: "When on, this project's rules replace the Space's general rules.",
        },
      },
    },
    {
      get: "/api/memory/upkeep?projectId={project}",
      at: "settings",
      put: "PUT /api/memory/upkeep",
      into: "patch",
      with: { projectId: "{project}" },
      fields: {
        modelConsolidation: { type: "switch", title: "Merge look-alike notes with the model", default: false, risks: ["sends", "spends"] },
        modelReview: { type: "switch", title: "Review notes with the model", default: false, risks: ["sends", "spends"] },
        modelCallsPerRun: { type: "number", title: "Model calls per run", min: 1, max: 20, default: 5 },
      },
    },
    {
      get: "/api/memory/upkeep/defaults",
      at: "settings",
      put: "PUT /api/memory/upkeep/defaults",
      into: "patch",
      fields: {
        enabled: { type: "switch", title: "Tidying", default: true },
        mergeDuplicates: { type: "switch", title: "Merge duplicate notes", default: true },
        archiveUnusedDays: { type: "number", title: "Archive notes agents haven’t used for", unit: "days", min: 0, max: 3650, default: 90 },
        expireCandidatesDays: { type: "number", title: "Archive suggested notes nobody reviewed after", unit: "days", min: 0, max: 3650, default: 30 },
        archiveLogsDays: { type: "number", title: "Archive dated work logs after", unit: "days", min: 0, max: 3650, default: 30 },
        checkFileReferences: { type: "switch", title: "Mark notes whose files are gone", default: true },
        howOften: {
          type: "choice", title: "How often", default: "24h",
          options: {
            "1h": "Every hour", "3h": "Every 3 hours", "6h": "Every 6 hours", "12h": "Every 12 hours", "24h": "Every 24 hours",
            "48h": "Every 2 days", "168h": "Every 7 days", daily: "Every day at a set time", weekly: "Once a week",
          },
          sets: {
            ...Object.fromEntries([1, 3, 6, 12, 24, 48, 168].map((everyHours) => [`${everyHours}h`, { cadence: "interval", everyHours }])),
            daily: { cadence: "daily" }, weekly: { cadence: "weekly" },
          },
        },
        hour: { type: "number", title: "Time", min: 0, max: 23, default: 3, about: "Local to timeZone; used by daily and weekly." },
        weekday: { type: "number", title: "Day", min: 0, max: 6, default: 1, about: "0 = Sunday … 6 = Saturday; local to timeZone." },
        timeZone: { type: "text", title: "Time zone", example: "UTC", max: 64, about: "IANA zone for hour and weekday; empty uses the server's zone." },
        maxNotes: { type: "number", title: "Also tidy when there are more notes than", min: 0, max: 100000, default: 0 },
        maxKib: { type: "number", title: "…or when they take up more than", unit: "KiB", min: 0, max: 1048576, default: 0 },
      },
    },
    {
      get: "/api/memory/upkeep/personal",
      put: "PUT /api/memory/upkeep/personal",
      into: "patch",
      fields: {
        included: { type: "switch", title: "My personal notes", about: "No model reads personal notes and their files are not checked." },
      },
    },
    {
      get: "/api/memory/reflect?projectId={project}",
      put: "PUT /api/memory/reflect/settings",
      with: { projectId: "{project}" },
      fields: {
        enabled: { type: "switch", title: "Detect corrections in your messages", default: true, about: "Notices corrections and rules in chats and proposes them for review." },
      },
    },
  ],
};
