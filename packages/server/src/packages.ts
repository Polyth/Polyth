import { mkdirSync, readFileSync } from "node:fs";
import { atomicWriteSync } from "@polyth/plugins";
import { dirname } from "node:path";
import type { PackageDescriptorDto } from "@polyth/contracts";

export interface PackageRegistry {
  list(): PackageDescriptorDto[];
  get(id: string): PackageDescriptorDto | null;
  setEnabled(id: string, enabled: boolean): Promise<PackageDescriptorDto>;
  isEnabled(id: string): boolean;
}

/** Shell-owned package descriptors only. Feature descriptors are discovered
 * from each package's polyth.descriptor manifest block at boot. */
export const BUILTIN_PACKAGES = [
  { id: "session", name: "Session Runtime", description: "Durable session events and projections.", core: true, enabled: true, icon: "history", hasSettings: false },
  { id: "projects", name: "Projects", description: "Project and workspace management.", core: true, enabled: true, settingsGroup: "Engineering", icon: "files", hasSettings: true },
  { id: "behavior", name: "Behavior", description: "Agent behavior instructions.", core: true, enabled: true, settingsGroup: "Engineering", icon: "brain", hasSettings: true },
  { id: "notifications", name: "Notifications", description: "Session alerts and notification preferences.", core: true, enabled: true, settingsGroup: "Workspace", icon: "bell", hasSettings: true },
  { id: "appearance", name: "Appearance", description: "Theme and display preferences.", core: true, enabled: true, settingsGroup: "Workspace", icon: "palette", hasSettings: true },
  { id: "general", name: "General", description: "General application preferences.", core: true, enabled: true, settingsGroup: "Workspace", icon: "settings", hasSettings: true },
  { id: "chat", name: "Chat", description: "Conversation and composer preferences.", core: true, enabled: true, settingsGroup: "Workspace", icon: "chat", hasSettings: true },
  { id: "sessions", name: "Sessions", description: "Session defaults and retention preferences.", core: true, enabled: true, settingsGroup: "Workspace", icon: "layers", hasSettings: true },
  { id: "about", name: "About", description: "Application version and system information.", core: true, enabled: true, settingsGroup: "System", icon: "info", hasSettings: true },
  { id: "mcp", name: "MCP", description: "Model Context Protocol server configuration.", core: false, enabled: true, settingsGroup: "Engineering", icon: "server", hasSettings: false },
] as const satisfies readonly PackageDescriptorDto[];

type EnabledState = Record<string, boolean>;
/** Key in packages.json beside the on/off choices: the `resetChoice` each
 *  package's saved choice was last returned to its default for. No package id
 *  starts with `$`. A version that predates it drops the key on its next write,
 *  so going back to that version and forward again applies the reset once more. */
const CHOICE_RESETS_KEY = "$choiceResets";

export function createPackageRegistry(opts: {
  file: string;
  descriptors?: readonly PackageDescriptorDto[];
  onSetEnabled?: (id: string, enabled: boolean) => void | Promise<void>;
  onChanged?: (pkg: PackageDescriptorDto) => void;
  /** Ids each package was installed under before (`polyth.formerIds`): a
   *  saved on/off choice under a former id applies to the current one. */
  formerIds?: Readonly<Record<string, readonly string[]>>;
}): PackageRegistry {
  mkdirSync(dirname(opts.file), { recursive: true });

  const packages: PackageDescriptorDto[] = [
    ...BUILTIN_PACKAGES.map((descriptor): PackageDescriptorDto => ({ ...descriptor })),
    ...(opts.descriptors ?? []).map((descriptor): PackageDescriptorDto => ({ ...descriptor })),
  ];
  const ids = new Set<string>();
  for (const descriptor of packages) {
    if (ids.has(descriptor.id)) {
      throw new Error(`duplicate package descriptor "${descriptor.id}"`);
    }
    ids.add(descriptor.id);
  }
  const byId = new Map<string, PackageDescriptorDto>(
    packages.map((descriptor) => [descriptor.id, descriptor]),
  );
  // Derived discovery metadata for agent relevance. Enablement remains owned
  // by packages.json; this catalog deliberately contains no lifecycle state.
  atomicWriteSync(
    `${dirname(opts.file)}/package-composition.json`,
    `${JSON.stringify(Object.fromEntries(packages.map((descriptor) => [descriptor.id, {
      ...(descriptor.category ? { category: descriptor.category } : {}),
      ...(descriptor.projectAffinity ? { projectAffinity: descriptor.projectAffinity } : {}),
    }])), null, 2)}\n`,
  );
  const defaults: EnabledState = Object.fromEntries(
    packages
      .filter((descriptor) => !descriptor.core)
      .map((descriptor) => [descriptor.id, descriptor.enabled]),
  );
  let enabled: EnabledState = { ...defaults };
  // The reset each package asks for (`polyth.descriptor.resetChoice`). A saved
  // choice older than it is dropped below; a fresh install records it too, so
  // the default it starts from is not reset later.
  const resets: Record<string, number> = Object.fromEntries(
    packages.flatMap((descriptor) => !descriptor.core && descriptor.resetChoice ? [[descriptor.id, descriptor.resetChoice]] : []),
  );

  try {
    const raw = JSON.parse(readFileSync(opts.file, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const saved = raw as Record<string, unknown>;
      const applied = saved[CHOICE_RESETS_KEY] && typeof saved[CHOICE_RESETS_KEY] === "object"
        ? saved[CHOICE_RESETS_KEY] as Record<string, unknown>
        : {};
      for (const id of Object.keys(defaults)) {
        const done = typeof applied[id] === "number" ? applied[id] : 0;
        if ((resets[id] ?? 0) > done) continue;
        // A choice made after a newer reset (a later build ran here) stands.
        if (id in resets) resets[id] = done;
        const value = typeof saved[id] === "boolean"
          ? saved[id]
          : (opts.formerIds?.[id] ?? []).map((former) => saved[former]).find((choice) => typeof choice === "boolean");
        if (typeof value === "boolean") enabled[id] = value;
      }
    }
  } catch {
    // Missing or malformed state is repaired from the built-in defaults.
  }

  const persist = (state: EnabledState): void => {
    const file = Object.keys(resets).length > 0 ? { ...state, [CHOICE_RESETS_KEY]: resets } : state;
    atomicWriteSync(opts.file, `${JSON.stringify(file, null, 2)}\n`);
  };
  persist(enabled);

  const descriptorFor = (descriptor: PackageDescriptorDto): PackageDescriptorDto => {
    const isEnabled = descriptor.core || enabled[descriptor.id] === true;
    return {
      ...descriptor,
      enabled: isEnabled,
      status: isEnabled ? "ready" : "disabled",
    };
  };

  const get = (id: string): PackageDescriptorDto | null => {
    const descriptor = byId.get(id);
    return descriptor ? descriptorFor(descriptor) : null;
  };

  return {
    list: () => packages.map((descriptor) => descriptorFor(descriptor)),
    get,
    async setEnabled(id, value) {
      const descriptor = byId.get(id);
      if (!descriptor) {
        throw Object.assign(new Error(`unknown package "${id}"`), { code: "not-found" });
      }
      if (descriptor.core) {
        throw Object.assign(new Error(`core package "${id}" cannot be disabled or enabled`), { code: "invalid-input" });
      }
      await opts.onSetEnabled?.(id, value);
      const next = { ...enabled, [id]: value };
      persist(next);
      enabled = next;
      const updated = descriptorFor(descriptor);
      opts.onChanged?.(updated);
      return updated;
    },
    isEnabled: (id) => get(id)?.enabled ?? false,
  };
}

/** Small route-guard helper that keeps callers decoupled from registry details. */
export function isPackageEnabled(registry: Pick<PackageRegistry, "isEnabled">, id: string): boolean {
  return registry.isEnabled(id);
}
