// Orchestration's settings page for agents: the same per-person policy document and validation as the page.
import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Orchestration",
  about: "Which models do subagents' work, and how many at once.",
  documents: [{
    get: "/api/orchestration/policy",
    at: "policy",
    put: "PUT /api/orchestration/policy",
    into: "policy",
    revision: ["policy/revision", "expectedRevision"],
    fields: {
      mode: { type: "choice", title: "How to choose", options: { auto: "Auto", roles: "By role" } },
      roles: {
        type: "json", title: "Roles", example: [
          { id: "explore", enabled: true, models: [{ harnessId: "opencode", providerID: "deepseek", modelID: "chat" }] },
          { id: "implement", enabled: true, models: [] },
          { id: "verify", enabled: true, models: [] },
          { id: "review", enabled: true, models: [] },
          { id: "vision", enabled: true, models: [] },
          { id: "write", enabled: true, models: [] },
          { id: "custom-translations", label: "Translations", when: "Translate docs and UI copy", enabled: true, models: [] },
        ],
        about: "The six built-in roles in order, then up to 4 custom roles (id custom-<slug>, label, when): enabled, and models as an ordered priority chain of { harnessId, providerID, modelID, maxConcurrent? }.",
      },
      overPaceCeiling: { type: "number", title: "Earlier when spending runs ahead", unit: "percent", min: 30, max: 100, default: null, about: "At most quotaCeiling; none switches it off" },
      quotaCeiling: { type: "number", title: "Quota threshold", unit: "percent", min: 50, max: 100 },
      whenExhausted: { type: "choice", title: "When nothing fits",
        options: { shortlist: "Use the ranked list", direct: "Do it itself" } },
      maxChildren: { type: "number", title: "Subagents at once", min: 1, max: 6 },
      excluded: { type: "list", title: "Never delegate to", max: 24, example: "opencode::example/never",
        about: "harness::provider/model keys agents never delegate to." },
      pinned: { type: "list", title: "Pin to top", max: 12, example: "opencode::example/pinned",
        about: "harness::provider/model keys the ranked list shows first, in this order." },
      demoted: { type: "list", title: "Push to bottom", max: 24, example: "opencode::example/demoted",
        about: "harness::provider/model keys the ranked list shows last, in this order." },
      harnesses: { type: "json", title: "Harnesses", example: { opencode: "prefer" },
        about: "Harness id to prefer, avoid or never; never hides all its models from agents." },
    },
  }],
};
