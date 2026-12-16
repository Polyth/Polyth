// Server entry of the chat-folders package: one agent tool and its skill.
// Folders themselves are core session-organization data; this package only
// gives the agent a scoped way to read and use them.
import type { AgentCapabilityContributionRegistry, Disposable } from "@polyth/contracts";
import { serverServiceKey, type ServerPackage, type ServerPackageHost } from "@polyth/plugins";
import { createSessionFoldersTool, sessionFoldersSkill, SESSION_FOLDERS_PACKAGE_ID, type FolderStore } from "./agentTool.ts";

const REQUIRED_STORE_METHODS = ["folderList", "folderCreate", "folderUpdate", "searchMessages"] as const;

/**
 * The host exposes the canonical session store; older hosts (or a host
 * without the folder backend) may not carry every organization method. Resolve
 * them per call so the package still loads and the tool reports the exact gap
 * instead of reaching into private sessions code.
 */
function folderStore(host: ServerPackageHost): FolderStore {
  const store = (): FolderStore => {
    const candidate = host.store as unknown as Partial<Record<(typeof REQUIRED_STORE_METHODS)[number], unknown>>;
    const missing = REQUIRED_STORE_METHODS.filter((method) => typeof candidate[method] !== "function");
    if (missing.length > 0) {
      throw Object.assign(
        new Error(`the session store does not expose ${missing.join(", ")}; chat folders need a host with folder storage`),
        { code: "unsupported" },
      );
    }
    return host.store as unknown as FolderStore;
  };
  return {
    folderList: (projectId) => store().folderList(projectId),
    folderCreate: (projectId, name, parentId) => store().folderCreate(projectId, name, parentId),
    folderUpdate: (id, patch, expectedRevision) => store().folderUpdate(id, patch, expectedRevision),
    searchMessages: (opts) => store().searchMessages(opts),
  };
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const tool = createSessionFoldersTool({
    store: folderStore(host),
    personSpace: (userId, spaceId) => host.personSpaceContext?.(userId, spaceId),
    systemSpace: (spaceId) => host.systemSpaceContext(spaceId),
    forSpace: (space) => host.forSpace(space),
    ...(host.sessionPrivacy ? { sessionPrivacy: host.sessionPrivacy } : {}),
  });
  let capabilities: Disposable[] = [];

  return {
    onEnable() {
      const registry = host.services.get(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
      if (registry && capabilities.length === 0) {
        capabilities = [
          registry.register(SESSION_FOLDERS_PACKAGE_ID, sessionFoldersSkill),
          registry.register(SESSION_FOLDERS_PACKAGE_ID, tool),
        ];
      }
    },
    async onDisable() {
      for (const capability of capabilities.toReversed()) await capability.dispose();
      capabilities = [];
    },
  };
}
