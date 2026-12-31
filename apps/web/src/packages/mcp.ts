import { createElement } from "react";
import { HarnessMcpServers } from "../components/settings/HarnessMcpServers.tsx";
import { registerPackageOnboarding } from "./onboarding/registry.ts";
import { MCP_TOUR } from "./onboarding/tours/installed.ts";
import { combineUnregister } from "./settingsPage.ts";
import { registerSlot } from "../slots.ts";

export function installMcpPackage(): () => void {
  return combineUnregister(
    registerSlot(
      "settings.harness.detail",
      "opencode.mcp",
      (context) => context.harnessId === "opencode" && context.sectionId === "mcp"
        ? createElement(HarnessMcpServers)
        : null,
      50,
      { harnessId: "opencode", sectionId: "mcp", label: "MCP" },
      "mcp",
    ),
    registerPackageOnboarding(MCP_TOUR),
  );
}
