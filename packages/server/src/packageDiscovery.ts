// Wires discovered workspace packages (polyth.serverEntry markers) into the
// package lifecycle: routes join the route registry on enable and leave it on
// disable, exactly like the previous hand-written registrations. One broken
// package logs and is skipped — it never blocks the rest of boot.
import type { Disposable } from "@polyth/contracts";
import {
  bindPackageServices,
  discoverServerPackages,
  loadServerPackage,
  type ServerPackage,
  type DiscoveredServerPackage,
  type ServerPackageHost,
} from "@polyth/plugins";
import type { PackageLifecycle } from "./packageLifecycle.ts";
import { governPackageHost } from "./packageHostAuthority.ts";
import { governPackageRuntimeHost } from "./packageRuntimeAuthority.ts";
import type { RouteRegistry } from "./routeRegistry.ts";
import type { SettingsAreas } from "./settingsTree/areas.ts";

interface PackageDiscoveryDeps {
  /** The workspace packages/ directory to scan. */
  packagesDir: string;
  /** Pre-discovered manifests when the registry already scanned at boot. */
  discovered?: readonly DiscoveredServerPackage[];
  /** Shared host template with unbound services; each package receives it
   *  with its own pluginId and services bound to that id. */
  host: Omit<ServerPackageHost, "pluginId">;
  /** Optional per-package host factory (used to attach infrastructure-only
   *  seams); it binds the package's services itself. */
  hostFor?: (id: string) => ServerPackageHost;
  lifecycle: PackageLifecycle;
  routes: RouteRegistry;
  /** Where a package's settings page is offered to agents while it is enabled. */
  settings?: SettingsAreas;
  onError?: (id: string, error: unknown) => void;
}

export function registerServerPackage(
  deps: Pick<PackageDiscoveryDeps, "lifecycle" | "routes" | "settings">,
  id: string,
  pkg: ServerPackage,
): void {
  let route: Disposable | null = null;
  let settings: Disposable | undefined;
  deps.lifecycle.register(id, {
    async onEnable() {
      await pkg.onEnable?.();
      if (pkg.routes) route = deps.routes.add(id, pkg.routes, pkg.remoteAccess);
      if (pkg.settings) settings = deps.settings?.add(id, pkg.settings);
    },
    afterStart: () => pkg.afterStart?.(),
    async onDisable() {
      await settings?.dispose();
      settings = undefined;
      await route?.dispose();
      route = null;
      try {
        await pkg.onDisable?.();
      } catch (error) {
        // A failed disable must not leave the package enabled but routeless.
        if (pkg.routes) route = deps.routes.add(id, pkg.routes, pkg.remoteAccess);
        if (pkg.settings) settings = deps.settings?.add(id, pkg.settings);
        throw error;
      }
    },
    stopIngress: () => pkg.stopIngress?.(),
  });
}

/** The host a package actually receives: governed persistence (sessions and
 *  projects through the canonical resource authority, no raw store writes)
 *  and a governed execution plane. Every way a package is loaded goes through
 *  here, so a bundled build cannot hand packages the raw services. */
export function governedPackageHost(rawHost: ServerPackageHost): ServerPackageHost {
  return governPackageRuntimeHost(rawHost, governPackageHost(rawHost));
}

/** A package compiled into the host (Desktop, the packaged server app). */
export interface BundledServerPackage {
  id: string;
  factory: (host: ServerPackageHost) => ServerPackage | Promise<ServerPackage>;
}

/** Register packages a bundled build supplies, exactly as discovered ones
 *  are: each gets the governed host. Returns the ids that registered. */
export async function registerBundledPackages(
  deps: Pick<PackageDiscoveryDeps, "lifecycle" | "routes" | "settings" | "onError"> & {
    packages: readonly BundledServerPackage[];
    hostFor: (id: string) => ServerPackageHost;
  },
): Promise<string[]> {
  const registered: string[] = [];
  for (const source of deps.packages) {
    try {
      const pkg = await source.factory(governedPackageHost(deps.hostFor(source.id)));
      registerServerPackage(deps, source.id, pkg);
      registered.push(source.id);
    } catch (error) {
      deps.onError?.(source.id, error);
    }
  }
  return registered;
}

/** Discover, load, and register every workspace package that opts in via a
 *  polyth.serverEntry marker. Returns the ids that registered successfully. */
export async function registerDiscoveredPackages(
  deps: PackageDiscoveryDeps,
): Promise<string[]> {
  const registered: string[] = [];
  const packages = deps.discovered ?? await discoverServerPackages(deps.packagesDir);
  for (const discovered of packages) {
    try {
      const rawHost = deps.hostFor?.(discovered.id) ?? {
        ...deps.host,
        pluginId: discovered.id,
        ...(deps.host.services ? { services: bindPackageServices(deps.host.services, discovered.id) } : {}),
      };
      const pkg = await loadServerPackage(discovered, governedPackageHost(rawHost));
      registerServerPackage(deps, discovered.id, pkg);
      registered.push(discovered.id);
    } catch (error) {
      deps.onError?.(discovered.id, error);
    }
  }
  return registered;
}
