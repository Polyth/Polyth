// Monitoring's settings page for agents: the same routes and limits as the page.
import type { SettingsArea, SettingsField } from "@polyth/plugins";

const reads = (what: string, operation: string, more?: Partial<SettingsField>): SettingsField =>
  ({ type: "switch", title: `What agents can read: ${what}`, at: `agentAccess/${operation}`, default: false, ...more });
const watches = (what: string, signal: string): SettingsField =>
  ({ type: "switch", title: `Watch ${what}`, at: `watch/${signal}`, default: true });

export const settingsPage: SettingsArea = {
  title: "Monitoring",
  about: "What agents may read on a machine (metrics, services, logs, the system journal), warnings, watched servers.",
  words: "host server cpu memory disk load journal alert incident access",
  documents: [
    {
      each: { title: "machine", get: "/api/monitoring/hosts?projectId={project}", at: "items", id: "projectId" },
      get: "/api/monitoring/policy?projectId={item}",
      into: "policy",
      who: "admin",
      fields: {
        metrics: reads("Host metrics", "metrics", { about: "Memory, load and disk use" }),
        processes: reads("Process names", "processes", { about: "Of every project on the machine", risks: ["reads"] }),
        services: reads("Service status", "services", { about: "Of the services in serviceUnits" }),
        logs: reads("Logs", "logs", { about: "Only what logSources names", risks: ["reads"] }),
        logSources: {
          type: "list", title: "Log sources", at: "logPaths", max: 24, example: "journal",
          pattern: /^(?:journal|kernel|journal:[\w.@:-]+\.service|[^\0\r\n]+\.log|\/var\/log\/[^\0\r\n]+)$/,
          about: "journal (the system journal), kernel, journal:<unit>.service, a project .log file or a file under /var/log",
        },
        serviceUnits: {
          type: "list", title: "Services", max: 12, example: "nginx.service",
          pattern: /^[A-Za-z0-9][\w.@:-]{0,119}\.service$/,
        },
        memoryWarning: { type: "number", title: "Memory in use", unit: "percent", about: "Warns above it", at: "memoryWarningPercent", min: 1, max: 100 },
        loadWarning: { type: "number", title: "Load per CPU core", about: "Warns above it", at: "loadWarningRatio", min: 0.1, max: 10 },
        diskWarning: { type: "number", title: "Disk in use", unit: "percent", about: "Warns above it", at: "diskWarningPercent", min: 1, max: 100 },
        watchMemory: watches("memory", "memory"),
        watchLoad: watches("load", "load"),
        watchDisk: watches("disk", "disk"),
        watchServices: watches("services", "service"),
        sustainMinutes: { type: "number", title: "Wait before warning", unit: "minutes", min: 0, max: 60, default: 0 },
        repeatMinutes: { type: "number", title: "Same problem within", unit: "minutes", min: 5, max: 1440, default: 15 },
        incidentAgent: { type: "switch", title: "Hand incidents to the Monitoring agent", at: "onIncident/agent", about: "Needs metrics on" },
        addressChecks: {
          type: "list", title: "Addresses", at: "endpoints", max: 16, default: [],
          example: { id: "site", name: "Site", kind: "http", target: "https://example.com", enabled: true },
          about: "Sites, APIs and ports checked once a minute; kind is http or tcp (host:port)",
        },
      },
    },
    {
      get: "/api/monitoring/project?projectId={project}",
      who: "admin",
      fields: { hidden: { type: "switch", title: "Hide Monitoring in this project", default: false } },
    },
  ],
  rows: {
    servers: {
      title: "Servers",
      about: "SSH servers this project watches",
      get: "/api/monitoring/project?projectId={project}",
      at: "servers",
      who: "admin",
      add: "POST /api/monitoring/servers?projectId={project}",
      remove: "DELETE /api/monitoring/servers?id={id}",
      required: ["connectionId"],
      fields: {
        connectionId: { type: "text", title: "Connection", max: 200, about: "Its id in Settings, SSH" },
        name: { type: "text", title: "Name", max: 80 },
      },
    },
  },
};
