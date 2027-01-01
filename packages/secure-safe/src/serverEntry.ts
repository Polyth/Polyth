import type {
  AgentCapabilityContributionRegistry,
  Disposable,
  RouteHandler,
  SecureSafeApproval,
  SecureSafeEntryDto,
  SecureSafeEntryView,
  SecureSafeKind,
  SecureSafePartition,
  SecureSafePatchInput,
  SecureSafeScope,
  SecureSafeService,
  SpaceContext,
  SpaceStorage,
} from "@polyth/contracts";
import {
  localOnlyRemoteAccess,
  serverServiceKey,
  SPACE_SECURE_SAFE,
  type ServerPackage,
  type ServerPackageHost,
  type SpaceSecureSafeRegistry,
} from "@polyth/plugins";
import {
  configureSecureSafePersonRouting,
  configureSecureSafeSpaceRouting,
  createSecureSafeService,
  managesSpaceVault,
  moveSecureSafeEntry,
  shortValueEntryIds,
  VAULT_RUN_SERVICE,
  type VaultRunService,
} from "./index.ts";
import { SECURE_SAFE_PACKAGE_ID, secureSafeSkill } from "./agentSkill.ts";
import { createCredentialVaultListAgentTool, createCredentialVaultRequestAgentTool, createCredentialVaultRunAgentTool } from "./agentTool.ts";
import { settingsPage } from "./settingsPage.ts";

const kind = (value: unknown): SecureSafeKind => {
  if (value === "env" || value === "token" || value === "password") return value;
  throw Object.assign(new Error("kind must be env, token, or password"), {
    code: "invalid-input",
  });
};

const approval = (value: unknown): SecureSafeApproval => {
  if (value === "safe" || value === "auto" || value === "full" || value === "always") return value;
  throw Object.assign(new Error("approval must be safe, auto, full, or always"), {
    code: "invalid-input",
  });
};

const scope = (value: unknown): SecureSafeScope => {
  if (value === "global" || value === "project") return value;
  throw Object.assign(new Error("scope must be global or project"), {
    code: "invalid-input",
  });
};

const partition = (value: unknown): SecureSafePartition => {
  if (value === "personal" || value === "space") return value;
  throw Object.assign(new Error("partition must be personal or space"), {
    code: "invalid-input",
  });
};

/** Space credentials are shared by every member, so only those who manage the
 *  Space's Vault change them. */
const requireSpaceManager = (space: SpaceContext): void => {
  if (managesSpaceVault(space)) return;
  throw Object.assign(new Error("Only Space admins can change Credential Vault entries"), {
    code: "forbidden",
    mutationOutcome: "not-started",
  });
};

/** The page's rows for someone who can replace the values: marks the ones too
 * short to hide. Never the value or its length. */
const editableRows = (safe: SecureSafeService): SecureSafeEntryView[] => {
  const short = shortValueEntryIds(safe);
  return safe.list().map((entry) => short.has(entry.id) ? { ...entry, valueTooShort: true } : entry);
};

const createInput = (input: Record<string, unknown>) => ({
  handle: String(input.handle ?? ""),
  label: String(input.label ?? ""),
  ...(input.purpose !== undefined ? { purpose: String(input.purpose) } : {}),
  ...(input.kind !== undefined ? { kind: kind(input.kind) } : {}),
  ...(input.scope !== undefined ? { scope: scope(input.scope) } : {}),
  ...(input.approval !== undefined ? { approval: approval(input.approval) } : {}),
  ...(input.projectId !== undefined
    ? { projectId: String(input.projectId) }
    : {}),
  value: typeof input.value === "string" ? input.value : "",
});

const patchInput = (input: Record<string, unknown>): SecureSafePatchInput => ({
  ...(input.handle !== undefined ? { handle: String(input.handle) } : {}),
  ...(input.label !== undefined ? { label: String(input.label) } : {}),
  ...(input.purpose !== undefined ? { purpose: String(input.purpose) } : {}),
  ...(input.kind !== undefined ? { kind: kind(input.kind) } : {}),
  ...(input.scope !== undefined ? { scope: scope(input.scope) } : {}),
  ...(input.approval !== undefined ? { approval: approval(input.approval) } : {}),
  ...(input.projectId !== undefined
    ? { projectId: input.projectId === null ? null : String(input.projectId) }
    : {}),
  ...(typeof input.value === "string" ? { value: input.value } : {}),
});

/** The stores one request reaches: its Space's, and the signed-in person's own. */
interface VaultStores {
  space(space: SpaceContext): SecureSafeService;
  personal(space: SpaceContext): SecureSafeService | undefined;
  /** Whether the person can open this project in this Space. */
  hasProject?(space: SpaceContext, projectId: string): Promise<boolean>;
}

const personalStore = (stores: VaultStores, space: SpaceContext): SecureSafeService => {
  const safe = stores.personal(space);
  if (safe) return safe;
  throw Object.assign(new Error("Personal credentials need a signed-in person"), {
    code: "unsupported",
    mutationOutcome: "not-started",
  });
};

/** Save an entry's changes; a `partition` other than the one it is in moves it
 *  there in the same step. Both places come from the request's own context, so
 *  a move reaches only the person's own entries and this Space's. */
async function saveEntry(
  stores: VaultStores,
  space: SpaceContext,
  from: SecureSafePartition,
  id: string,
  input: Record<string, unknown>,
): Promise<SecureSafeEntryDto> {
  const to = input.partition === undefined ? from : partition(input.partition);
  if (from === "space" || to === "space") requireSpaceManager(space);
  const store = (at: SecureSafePartition) => at === "space" ? stores.space(space) : personalStore(stores, space);
  const source = store(from);
  const patch = patchInput(input);
  if (to === from) return source.update(id, patch);
  const entry = source.list().find((candidate) => candidate.id === id);
  const limit = (patch.scope ?? entry?.scope) === "project" ? patch.projectId ?? entry?.projectId : undefined;
  if (limit && !await stores.hasProject?.(space, limit)) {
    throw Object.assign(new Error("This credential is limited to a project outside this Space"), {
      code: "invalid-input",
      mutationOutcome: "not-started",
    });
  }
  return moveSecureSafeEntry(source, store(to), id, patch);
}

/**
 * `/api/secure-safe/personal[/:id]`: the signed-in person's own credentials.
 * Any active member manages their own; nobody — an admin included — lists or
 * changes someone else's through this route, because the owner is always
 * `rc.space.userId`, never request input.
 */
async function personalRoute(
  { path, method, body, json, space }: Parameters<RouteHandler>[0],
  stores: VaultStores,
): Promise<boolean> {
  const match = path.match(/^\/api\/secure-safe\/personal(?:\/([^/]+))?$/);
  if (!match) return false;
  const safe = personalStore(stores, space);
  const id = match[1] === undefined ? undefined : decodeURIComponent(match[1]);
  if (id === undefined && method === "GET") {
    json(200, editableRows(safe));
    return true;
  }
  if (id === undefined && method === "POST") {
    json(200, await safe.create(createInput(await body())));
    return true;
  }
  if (id !== undefined && method === "PATCH") {
    json(200, await saveEntry(stores, space, "personal", id, await body()));
    return true;
  }
  if (id !== undefined && method === "DELETE") {
    json(200, { ok: await safe.remove(id) });
    return true;
  }
  return false;
}

function routeWith(stores: VaultStores): RouteHandler {
  return async (rc) => {
    const { path, method, body, json, space } = rc;
    if (path === "/api/secure-safe/access" && method === "GET") {
      // What the signed-in person may do here; no entry metadata.
      const canManageSpace = managesSpaceVault(space);
      const personal = stores.personal(space) !== undefined;
      json(200, { canManageSpace, personal, canMove: canManageSpace && personal });
      return true;
    }
    if (await personalRoute(rc, stores)) return true;
    const safe = stores.space(space);
    if (path === "/api/secure-safe" && method === "GET") {
      json(200, managesSpaceVault(space) ? editableRows(safe) : safe.list());
      return true;
    }
    if (path === "/api/secure-safe/forbidden-config" && method === "GET") {
      json(200, safe.manifest());
      return true;
    }
    if (path === "/api/secure-safe" && method === "POST") {
      requireSpaceManager(space);
      json(200, await safe.create(createInput(await body())));
      return true;
    }
    const match = path.match(/^\/api\/secure-safe\/([^/]+)$/);
    if (!match) return false;
    const id = decodeURIComponent(match[1]!);
    if (method === "PATCH") {
      requireSpaceManager(space);
      json(200, await saveEntry(stores, space, "space", id, await body()));
      return true;
    }
    if (method === "DELETE") {
      requireSpaceManager(space);
      json(200, { ok: await safe.remove(id) });
      return true;
    }
    return false;
  };
}

/** Legacy/test helper for a pre-resolved safe. Production uses Space routing. */
export function secureSafeRoutes(
  safe: SecureSafeService,
  personal?: (space: SpaceContext) => SecureSafeService | undefined,
): RouteHandler {
  return routeWith({ space: () => safe, personal: personal ?? (() => undefined) });
}

export interface CredentialVaultRegistry extends SpaceSecureSafeRegistry {
  /** The person's own store, only while they are an active member of `spaceId`. */
  forPerson(spaceId: string, userId: string): SecureSafeService | undefined;
}

export function createSpaceSafeRegistry(host: ServerPackageHost): CredentialVaultRegistry {
  const safes = new Map<string, SecureSafeService>();
  const rootsBySpace = new Map<string, string>();

  // Person stores are the people host's own (person, package) Credential
  // Vault partitions (`people/<userId>/vault/secure-safe`): one physical
  // store per directory, dropped by the host when the account is deleted.
  const forPerson = (spaceId: string, userId: string): SecureSafeService | undefined => {
    const people = host.people;
    if (!people?.credentialVault || typeof userId !== "string" || !userId) return undefined;
    if (!people.isMember(userId, spaceId)) return undefined;
    try {
      return people.credentialVault(userId, SECURE_SAFE_PACKAGE_ID);
    } catch {
      // `system:*` principals and malformed ids are not people.
      return undefined;
    }
  };

  const forStorage = (spaceId: string, storage: SpaceStorage): SecureSafeService => {
    const root = storage.path("secure-safe");
    rootsBySpace.set(spaceId, root);
    let safe = safes.get(root);
    if (!safe) {
      safe = createSecureSafeService({
        dataDir: root,
        localOnly: true,
        migrateLegacyOpaque: true,
        personal: (userId) => forPerson(spaceId, userId),
      });
      safes.set(root, safe);
    }
    return safe;
  };

  return {
    forPerson,
    forSpace(space) {
      return forStorage(space.spaceId, host.spaceStorage(space));
    },
    forSpaceId(spaceId) {
      const known = rootsBySpace.get(spaceId);
      if (known) return safes.get(known);
      try {
        // Agent tools receive a server-issued Space grant but not the original
        // HTTP request. Resolve that grant through the host's trusted system
        // seam rather than depending on a prior browser/UI route.
        return forStorage(spaceId, host.spaceStorage(host.systemSpaceContext(spaceId)));
      } catch {
        // Test/minimal hosts may not expose a system context; the package
        // manager fallback keeps those callers compatible.
      }
      const view = host.packageSpaces?.().find((item) => item.spaceId === spaceId);
      return view ? forStorage(spaceId, view.storage) : undefined;
    },
  };
}

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const spaces = createSpaceSafeRegistry(host);
  host.services.provide(SPACE_SECURE_SAFE, spaces);
  configureSecureSafeSpaceRouting((space) => spaces.forSpace(space));
  configureSecureSafePersonRouting((space, userId) => spaces.forPerson(space.spaceId, userId));
  const routes = routeWith({
    space: (space) => spaces.forSpace(space),
    personal: (space) => spaces.forPerson(space.spaceId, space.userId),
    hasProject: async (space, projectId) => await host.forSpace(space).projects.get(projectId) !== undefined,
  });
  let capabilityRegistrations: Disposable[] | undefined;
  return {
    remoteAccess: localOnlyRemoteAccess(["secure-safe"]),
    settings: settingsPage,
    routes,
    onEnable() {
      if (capabilityRegistrations) return;
      const capabilities = host.services.require(
        serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"),
      );
      capabilityRegistrations = [
        // Deployment skill: available in every Space/project, not a
        // project-owned managed skill. Teaches agents the sensitive-data
        // contract and usage.
        capabilities.register(SECURE_SAFE_PACKAGE_ID, secureSafeSkill),
        // This project-scoped tool gets the active, server-authorized Space
        // from ToolExecutionContext; model input cannot select a tenant.
        capabilities.register(
          SECURE_SAFE_PACKAGE_ID,
          createCredentialVaultListAgentTool(
            (spaceId) => spaces.forSpaceId(spaceId),
            (spaceId, userId) => spaces.forPerson(spaceId, userId),
          ),
        ),
        // Opens the protected form in the session that owns the call; the
        // host stores the value, the agent gets only the handle.
        capabilities.register(SECURE_SAFE_PACKAGE_ID, createCredentialVaultRequestAgentTool()),
        // Runs one bounded local command with resolved refs after a person
        // approves its card. The execution itself stays in the host's
        // canonical session service; this package only supplies the tool.
        capabilities.register(
          SECURE_SAFE_PACKAGE_ID,
          createCredentialVaultRunAgentTool(() =>
            host.services.get(serverServiceKey<VaultRunService>(VAULT_RUN_SERVICE))),
        ),
      ];
    },
    async onDisable() {
      for (const registration of capabilityRegistrations?.toReversed() ?? []) {
        await registration.dispose();
      }
      capabilityRegistrations = undefined;
    },
  };
}
