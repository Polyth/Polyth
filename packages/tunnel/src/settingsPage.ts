import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "Polyth Link",
  about: "Names of this server and of paired phones and computers. Pairing stays with the person.",
  words: "mobile iphone android app link remote",
  documents: [{
    get: "/api/tunnel/server-name",
    who: "owner",
    fields: {
      serverName: { type: "text", title: "Name on other devices", at: "name", max: 80, default: "", about: "Empty: the computer's own name" },
    },
  }],
  rows: {
    devices: {
      title: "Paired devices",
      get: "/api/tunnel/devices",
      name: "label",
      put: "PATCH /api/tunnel/devices/{id}",
      fields: { label: { type: "text", title: "Name", min: 1, max: 80 } },
    },
  },
};
