// The permissions page for agents. Full access is not offered here: an agent
// never asks for it, the person turns it on by themselves.
import { TOOL_SILENCE_MINUTES } from "@polyth/contracts";
import type { SettingsArea, SettingsField } from "@polyth/plugins";

const level = (title: string, more: Partial<SettingsField>): SettingsField => ({
  type: "choice", title, at: "level", words: "auto approve allow ask",
  about: "Auto-approve still asks before risky actions",
  risks: ["unasked"], ...more,
});

export const settingsPage: SettingsArea = {
  title: "Permissions",
  about: "What agents may do without asking. Full access is turned on only by the person.",
  words: "approval approve safety trust yolo timeout",
  documents: [{
    get: "/api/permissions/defaults",
    who: "owner",
    fields: {
      level: level("Default approval level", {
        options: { off: "Ask for each action", routine: "Auto-approve" }, default: "off",
      }),
    },
  }, {
    get: "/api/permissions/defaults",
    at: "projects/{project}",
    put: "PUT /api/permissions/defaults/projects/{project}",
    into: "",
    who: "owner",
    fields: {
      projectLevel: level("This project: Approval level", {
        options: { inherit: "Use the Space default", off: "Ask for each action", routine: "Auto-approve" }, default: "inherit",
      }),
    },
  }, {
    get: "/api/permissions/tool-silence",
    who: "owner",
    fields: {
      silentCommand: {
        type: "choice", title: "Stop a silent command after", unit: "minutes", at: "minutes",
        options: TOOL_SILENCE_MINUTES, words: "timeout hang stuck",
      },
    },
  }],
};
