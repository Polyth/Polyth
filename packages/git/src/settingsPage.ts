// Source control's settings page for agents: the same routes and limits as the page.
import { accountSettings, type SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Source control",
  about: "Commit messages, branch names, shared hosting accounts, how changes are shown.",
  words: "git commit message model style branch template conflict agent service account display diff wrap graph dates density",
  documents: [
    {
      get: "/api/git/commit-settings",
      at: "settings",
      who: "admin",
      fields: {
        mode: {
          type: "choice", title: "Commit message model",
          options: { session: "Same as the chat", small: "Small model", custom: "Another model…" }, default: "session",
          about: "Who writes commit messages; for custom, set mode and commitModel together with one object.",
        },
        commitModel: {
          type: "model", title: "Commit message model", at: "model",
          example: { providerID: "anthropic", modelID: "claude-sonnet-4-5", harnessId: "opencode" },
          about: "Used when mode is custom; needs harness::provider/model with a harness id.",
        },
        titleRule: {
          type: "text", title: "Title rule", at: "style/titleRule",
          max: 1500, default: "", example: "Start with a verb, up to 72 characters",
          about: "How the first line should look; empty uses the built-in standard style",
        },
        detailsRule: {
          type: "text", title: "Details rule", at: "style/detailsRule",
          max: 1500, default: "", example: "A few short lines on what changed and why",
        },
        details: {
          type: "choice", title: "Details", at: "style/details",
          options: { auto: "When needed", always: "Always", never: "Never" }, default: "auto",
        },
        matchHistory: {
          type: "switch", title: "Follow recent commits", at: "style/matchHistory",
          default: false, about: "Shows the model the latest commit titles on the branch so it writes in the same way",
        },
      },
    },
    {
      get: "/api/git/service-policy",
      who: "admin",
      fields: {
        agentsMayUseService: {
          type: "switch", title: "Agents may use Space accounts",
          default: false,
          risks: ["accounts"],
        },
      },
    },
    accountSettings({
      changesView: { type: "choice", title: "Show changes as", options: { tree: "Folder tree", flat: "List" }, default: "tree" },
      lineStats: { type: "choice", title: "Line counts", options: { numbers: "Numbers", bar: "Bar", hidden: "Hidden" }, default: "numbers" },
      density: { type: "choice", title: "Density", options: { compact: "Compact", comfortable: "Comfortable" }, default: "compact" },
      layout: { type: "choice", title: "Default diff layout", options: { unified: "Unified", split: "Split" }, default: "unified" },
      wrap: { type: "switch", title: "Wrap lines", default: false },
      ignoreWhitespace: { type: "switch", title: "Ignore whitespace", default: false },
      logGraph: { type: "switch", title: "Commit graph", default: true },
      dateStyle: { type: "choice", title: "Dates", options: { relative: "Relative", absolute: "Calendar date" }, default: "relative" },
    }, "preferences/package.git.preferences"),
    accountSettings({
      branchTemplate: {
        type: "text", title: "Template", at: "product/branchTemplate",
        max: 200, default: "feat/{slug}", example: "fix/{slug}",
        about: "Worktree branch name template; {slug} is the session title slug and {date} is today's date",
      },
      conflictAgentTarget: {
        type: "choice", title: "Resolve in", at: "product/conflictAgentTarget",
        options: { "new-session": "New session", "current-session": "Current session" }, default: "new-session",
      },
      conflictAgentPrompt: {
        type: "text", title: "Request", at: "product/conflictAgentPrompt",
        max: 4000, default: "Walk through the merge conflicts in this worktree and resolve them, explaining each decision.",
        example: "Resolve the merge conflicts in this worktree and explain each decision.",
      },
    }),
  ],
};
