import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Task trackers",
  about: "Jira, Trello and Linear: what agents may do there, when a task moves.",
  documents: [
    {
      get: "/api/task-trackers/settings",
      at: "preferences",
      put: "PATCH /api/task-trackers/settings",
      into: "",
      who: "admin",
      fields: {
        jira: { type: "switch", title: "Jira", at: "providers/jira", default: true },
        trello: { type: "switch", title: "Trello", at: "providers/trello", default: true },
        linear: { type: "switch", title: "Linear", at: "providers/linear", default: true },
        demo: { type: "switch", title: "Demo sandbox", default: true, about: "Sample boards for services not connected yet; nothing leaves Polyth" },
        agentHandoff: {
          type: "switch", title: "Agent handoff", default: true,
          risks: ["spends"],
        },
        statusUpdates: {
          type: "switch", title: "Status updates", default: true,
          risks: ["accounts"],
        },
        automationEnabled: { type: "switch", title: "Move the task when its agent stops", at: "automation/enabled", default: false, risks: ["accounts"] },
        automationColumn: {
          type: "text", title: "Column to move it to", at: "automation/column",
          max: 80, default: "Review", example: "Review",
          about: "Column name in the task's own board, matched in any letter case; blank keeps the default",
        },
        automationOn: {
          type: "list", title: "When an agent stops", at: "automation/on",
          max: 3, default: ["finished", "needs-input"],
          options: { finished: "Finishes its turn", "needs-input": "Waits for an answer", error: "Fails or is stopped" },
        },
        boardWidget: { type: "switch", title: "Task board", at: "widgets/task-trackers.board", default: true },
        linkedWidget: { type: "switch", title: "Linked task", at: "widgets/task-trackers.linked-task", default: true },
        overviewWidget: { type: "switch", title: "Tracker overview", at: "widgets/task-trackers.overview", default: true },
      },
    },
    {
      get: "/api/task-trackers/service-policy",
      who: "admin",
      fields: {
        agentsMayUseService: {
          type: "switch", title: "Agents may use the Space account", default: false,
          risks: ["accounts"],
        },
      },
    },
  ],
};
