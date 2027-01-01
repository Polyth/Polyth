import type { AgentCapabilityContributionRegistry, Disposable } from "@polyth/contracts";
import {
  localOnlyRemoteAccess,
  serverServiceKey,
  type ServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import { imageSkill } from "./agentSkill.ts";
import { createImageAgentTool } from "./agentTool.ts";
import { eligibleImageModels, imageModelSource } from "./models.ts";
import { imageGenerationRoutes } from "./routes.ts";
import { ImageGenerationRuntime } from "./runtime.ts";
import { IMAGE_GENERATION_PACKAGE_ID } from "./settings.ts";
import { createImageSettingsStore } from "./settingsStore.ts";
import { settingsPage } from "./settingsPage.ts";

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const settings = createImageSettingsStore((space) => host.spaceStorage(space));
  const source = imageModelSource(host);
  const runtime = new ImageGenerationRuntime({
    settings,
    spaceForId: (spaceId) => host.systemSpaceContext(spaceId),
    project: (space, projectId) => host.forSpace(space).projects.get(projectId),
    models: source,
    runtimeFor: (projectId, cwd, harnessId) => host.runtimes.forProject(projectId, cwd, harnessId),
  });
  let registrations: Disposable[] | undefined;

  return {
    settings: settingsPage,
    routes: imageGenerationRoutes({ settings, models: () => eligibleImageModels(source) }),
    remoteAccess: localOnlyRemoteAccess([IMAGE_GENERATION_PACKAGE_ID]),
    onEnable() {
      if (registrations) return;
      const registered: Disposable[] = [];
      try {
        const capabilities = host.services.require(
          serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
        );
        registered.push(capabilities.register(IMAGE_GENERATION_PACKAGE_ID, imageSkill));
        registered.push(capabilities.register(IMAGE_GENERATION_PACKAGE_ID, createImageAgentTool(() => runtime)));
        registrations = registered;
      } catch (cause) {
        for (const registration of registered.toReversed()) registration.dispose();
        throw cause;
      }
    },
    async onDisable() {
      for (const registration of registrations?.toReversed() ?? []) await registration.dispose();
      registrations = undefined;
    },
  };
}
