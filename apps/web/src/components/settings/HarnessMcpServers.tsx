import { useEffect, useState } from "react";
import type { McpServerDto } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { tr } from "../../i18n/index.ts";
import { openSettingsPage } from "../../store.ts";
import { Badge, Button, Icon } from "../ui/index.ts";
import { GlobeIcon, TerminalIcon } from "../ui/icons.ts";
import { EmptyState, ErrorState, ItemList, ItemRow, Section } from "./parts.tsx";

function statusOf(server: McpServerDto): { label: string; tone: "neutral" | "success" | "danger" } {
  if (!server.enabled || server.status === "disabled") return { label: tr("settings.pages.mcpStatusDisabled"), tone: "neutral" };
  if (server.status === "connected") return { label: tr("settings.pages.mcpStatusConnected"), tone: "success" };
  if (server.status === "error") return { label: tr("settings.pages.mcpStatusError"), tone: "danger" };
  return { label: tr("settings.pages.mcpStatusStarting"), tone: "neutral" };
}

/**
 * The MCP servers a harness gets, in its own details. A server is added and
 * changed in one place, Settings → MCP; every row leads there.
 */
export function HarnessMcpServers() {
  const [{ servers, error }, setList] = useState<{ servers?: McpServerDto[]; error?: unknown }>({});
  const load = () => void api.mcpList().then((found) => setList({ servers: found }), (cause: unknown) => setList({ error: cause }));
  useEffect(load, []);
  const manage = () => openSettingsPage("mcp");
  return (
    <Section
      title={tr("settings.pages.mcpHarnessServers")}
      hint={tr("settings.pages.mcpHarnessServersHint")}
      action={<Button size="sm" variant="quiet" onClick={manage}>{tr("settings.pages.mcpManage")}</Button>}
    >
      {servers?.length ? (
        <ItemList>
          {servers.map((server) => {
            const status = statusOf(server);
            return (
              <ItemRow
                key={server.id}
                icon={<Icon icon={server.transport.kind === "http" ? GlobeIcon : TerminalIcon} size="md" />}
                title={server.name}
                description={server.transport.kind === "http" ? server.transport.url : [server.transport.command, ...server.transport.args].join(" ")}
                inactive={!server.enabled}
                trailing={<Badge tone={status.tone} dot>{status.label}</Badge>}
                {...(server.enabled && server.lastError ? { error: server.lastError } : {})}
                onOpen={manage}
              />
            );
          })}
        </ItemList>
      ) : error ? (
        <ErrorState compact error={error} onRetry={load} />
      ) : (
        <EmptyState compact busy={!servers} icon="server" title={servers ? tr("settings.pages.noMcpServersConfigured") : tr("common.loading")} />
      )}
    </Section>
  );
}
