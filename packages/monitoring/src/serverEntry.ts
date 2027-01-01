import type { AgentCapabilityContributionRegistry, Disposable } from "@polyth/contracts";
import { localOnlyRemoteAccess, serverServiceKey, SESSION_PURPOSES, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { SYSTEM_ADMIN_RULES } from "./contracts.ts";
import { createMonitoringService, monitoringRoutes } from "./service.ts";
import { createMonitoringAlerts } from "./alerts.ts";
import { localMetrics } from "./collect.ts";
import { createHistorySampler } from "./history.ts";
import { createResponders } from "./agent.ts";
import { settingsPage } from "./settingsPage.ts";

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const responders = createResponders(host);
  const service = createMonitoringService(host, responders);
  const alerts = createMonitoringAlerts(host, service, undefined, undefined, undefined, responders);
  const sampler = createHistorySampler(host, (spaceId, metrics) => service.recordLocal(spaceId, metrics), localMetrics);
  let registrations: Disposable[] = [];
  const dispose = () => {
    sampler.stop();
    alerts.stop();
    service.disable();
    registrations.toReversed().forEach((item) => item.dispose());
    registrations = [];
  };
  return {
    remoteAccess: localOnlyRemoteAccess(["monitoring"]),
    routes: monitoringRoutes(service, alerts),
    settings: settingsPage,
    onEnable() {
      dispose();
      try {
        const purposes = host.services.get(SESSION_PURPOSES);
        if (purposes) registrations.push(purposes.register("sysadmin", () => SYSTEM_ADMIN_RULES.join("\n")));
        const registry = host.services.get(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
        if (registry) {
          registrations.push(registry.register("monitoring", {
            descriptor: {
              id: "monitoring.monitoring_read", kind: "tool", owner: "monitoring", scope: "project", revision: "3",
              name: "monitoring_read", description: "Read a machine's Monitoring policy, host metrics (memory, load, disk, pressure), their recent history, process names with CPU and memory, approved service health, approved log tails (project/host files, system or kernel journal, service journals) or its address checks (sites, APIs, ports). Read-only; each diagnostic operation requires that machine's own policy grant; history and address checks need the metrics grant. Without `machine` it reads the current project; pass the id of an SSH server this project watches (`srv-…`) to read that server, and the Space's Monitoring agent may pass the id of any machine that hands it its incidents (action `machines` lists them).",
              inputSchema: { type: "object", additionalProperties: false, required: ["action"], properties: {
                action: { type: "string", enum: ["policy", "machines", "metrics", "history", "processes", "services", "logs", "endpoints"] },
                machine: { type: "string", maxLength: 200, description: "A machine id from action machines: a server this project watches, or (the Space's Monitoring agent only) another machine that hands it incidents." },
                range: { type: "string", enum: ["1h", "24h", "7d"], description: "Time range for history. Defaults to 1h." },
                source: { type: "string", maxLength: 240, description: "An approved log source for logs: project .log path, absolute host file, journal, kernel or journal:<unit>.service. See policy.logPaths/serviceUnits." },
              } }, trust: "workspace", mutating: false,
            },
            execute: async (input, ctx) => ({ output: JSON.stringify(await service.agentRead(input, ctx)) }),
          }));
          registrations.push(registry.register("monitoring", {
            descriptor: { id: "monitoring.skill.system-administrator", kind: "skill", owner: "monitoring", scope: "project", revision: "1",
              name: "system-administrator", title: "System administrator", description: "Bounded host diagnostics with explicit project permissions.",
              instructions: SYSTEM_ADMIN_RULES.join("\n") },
          }));
        }
        service.enable();
        if (host.deployment !== "multi-tenant-sandboxed") { alerts.start(); sampler.start(); }
      } catch (error) { dispose(); throw error; }
    },
    onDisable: dispose,
  };
}
