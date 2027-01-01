import type { SettingsArea } from "@polyth/plugins";

export const settingsPage: SettingsArea = {
  title: "SSH servers",
  about: "Servers reached over SSH. Access lists and key upload stay with the person.",
  words: "remote host machine vps connection",
  rows: {
    servers: {
      title: "SSH servers",
      get: "/api/ssh/connections",
      at: "items",
      add: "POST /api/ssh/connections",
      put: "PATCH /api/ssh/connections/{id}",
      remove: "DELETE /api/ssh/connections/{id}",
      required: ["host"],
      fields: {
        name: { type: "text", title: "Server name", max: 120 },
        host: { type: "text", title: "Host", max: 255, pattern: /^[^\s-]\S*$/, example: "server.example.com", about: "A hostname, an IP address or an alias of ssh_config" },
        user: { type: "text", title: "User", max: 64, pattern: /^[^\s@]*$/, default: "", example: "deploy" },
        port: { type: "number", title: "Port", min: 1, max: 65535, default: null },
        authMode: {
          type: "choice", title: "Authentication", default: "agent",
          options: { agent: "SSH agent / ssh_config", "identity-file": "Private-key file path" },
          about: "A key file needs identityFile set with it",
        },
        identityFile: {
          type: "text", title: "Private key file", max: 1024, default: "", example: "~/.ssh/id_ed25519",
          about: "Its path on the Polyth server, never the key",
        },
        placement: {
          type: "json", title: "Which copy runs", at: "harnessPlacement", default: {}, example: { claude: "local" },
          about: "By harness: host is the server's copy, local the one beside Polyth",
        },
        configuration: {
          type: "json", title: "Configuration", at: "harnessConfig", default: {}, example: { opencode: "remote" },
          about: "By harness: local is Polyth's models and settings, remote the server's own",
        },
      },
    },
  },
};
