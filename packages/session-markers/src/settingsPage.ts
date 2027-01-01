import type { SettingsArea } from "@polyth/plugins";
import { MARKER_COLORS, MARKER_DESCRIPTION_MAX, MARKER_LABEL_MAX } from "./markers.ts";

export const settingsPage: SettingsArea = {
  title: "Chat markers",
  about: "The marks that can be put on chats.",
  rows: {
    definitions: {
      title: "Custom markers",
      get: "/api/session-markers",
      at: "definitions",
      id: "id",
      name: "label",
      add: "POST /api/session-markers/definitions",
      put: "POST /api/session-markers/definitions/update",
      remove: "POST /api/session-markers/definitions/delete",
      with: { id: "{id}" },
      required: ["label"],
      fields: {
        label: { type: "text", title: "Name", max: MARKER_LABEL_MAX, example: "Waiting for client" },
        description: {
          type: "text", title: "Description", max: MARKER_DESCRIPTION_MAX,
          example: "Waiting for the client to reply.",
        },
        color: { type: "choice", title: "Color", options: MARKER_COLORS },
        icon: {
          type: "choice", title: "Icon",
          options: {
            eye: "Eye", clock: "Clock", flag: "Flag", tag: "Tag", star: "Star",
            bolt: "Lightning", bug: "Bug", question: "Question", check: "Check", heart: "Heart",
          },
        },
      },
    },
  },
};
