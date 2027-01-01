// Commands' settings page for agents: the same routes and limits as the page.
import type { SettingsArea, SettingsField } from "@polyth/plugins";

const scope: SettingsField = {
  type: "choice", title: "Save to",
  options: { user: "All my projects", project: "This project" }, default: "user",
};

export const settingsPage: SettingsArea = {
  title: "Commands",
  about: "The person's slash commands and snippets. Skills: polyth_skills_manage.",
  words: "slash command snippet prompt alias composer",
  rows: {
    commands: {
      title: "Slash commands",
      get: "/api/commands?projectId={project}",
      id: "name",
      name: "name",
      add: "POST /api/commands?projectId={project}",
      remove: "DELETE /api/commands?projectId={project}",
      with: { projectId: "{project}", name: "{id}", scope: "{scope}" },
      required: ["name", "prompt"],
      fields: {
        name: {
          type: "text", title: "Name",
          pattern: /^[A-Za-z0-9_-]+$/, example: "review", about: "One word typed after /.",
        },
        description: {
          type: "text", title: "Description",
          example: "Review the current changes",
        },
        prompt: {
          type: "text", title: "Prompt",
          example: "Review $ARGUMENTS and list concrete problems.",
          about: "$ARGUMENTS is replaced by the text typed after /name.",
        },
        scope,
        agent: {
          type: "text", title: "Agent", example: "opencode",
          about: "Optional harness id to run this command with.",
        },
        model: {
          type: "text", title: "Model", example: "opencode/fast",
          about: "Optional model to run this command with.",
        },
      },
    },
    snippets: {
      title: "Snippets",
      get: "/api/snippets?projectId={project}",
      id: "alias",
      name: "alias",
      add: "POST /api/snippets?projectId={project}",
      remove: "DELETE /api/snippets?projectId={project}",
      with: { projectId: "{project}", alias: "{id}", scope: "{scope}" },
      required: ["alias", "text"],
      fields: {
        alias: {
          type: "text", title: "Alias",
          pattern: /^[A-Za-z0-9_-]+$/, example: "sig", about: "One word typed after #.",
        },
        text: {
          type: "text", title: "Text",
          example: "Best regards,\nYour name",
        },
        scope,
      },
    },
  },
};
