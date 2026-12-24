import type {
  WebPackageEntry,
  WebPackageHost,
  WebPackageInstaller,
} from "@polyth/web-sdk";
import { takeEarlyRead } from "@polyth/contracts/early-reads";
import { CSS_LAYER_ORDER, layerStylesheet } from "../cssLayers.ts";

export interface WebPackageAsset {
  id: string;
  module: string;
  styles: string[];
}

interface WebPackageManifest {
  packages: WebPackageAsset[];
}

export interface WebEntryLoaderOptions {
  fetch?: typeof fetch;
  /** Merge the host's `/api/package-assets` mirror into the catalog.
   *  Default: only on a Polyth Link loopback origin. */
  viaHostApi?: boolean;
  importModule?: (url: string) => Promise<unknown>;
  document?: Document;
}

interface PackageActivationHandle {
  dispose(): void;
}

interface ActivateWebPackageOptions extends WebEntryLoaderOptions {
  createActivation: (ownerPackageId: string) => {
    host: WebPackageHost;
    dispose(): void;
  };
  isCurrent: () => boolean;
  /** Decides when factory and installer run once the module has loaded, so a
   *  caller can run several in one task. `install` never throws: a failure
   *  rejects this activation. Default: as soon as the import resolves. */
  scheduleInstall?: (install: () => void) => void;
}

const validAsset = (value: unknown): value is WebPackageAsset => {
  const asset = value as Partial<WebPackageAsset> | null;
  const packageRoot = typeof asset?.id === "string"
    ? `/packages/${asset.id}/`
    : "";
  return !!asset
    && typeof asset === "object"
    && typeof asset.id === "string"
    && /^[a-z0-9][a-z0-9-]*$/.test(asset.id)
    && typeof asset.module === "string"
    && asset.module.startsWith(packageRoot)
    && Array.isArray(asset.styles)
    && asset.styles.every((style) =>
      typeof style === "string" && style.startsWith(packageRoot));
};

/** The native app's WebView sits on the Link proxy's loopback origin
 *  (`http://127.0.0.1:<port>`), whose non-/api paths are answered from the
 *  bundle inside the app. The mobile sync step copies the web build's packages
 *  next to the shell (`apps/mobile/scripts/bundle-package-assets.mjs`), so the
 *  bundled `/packages-manifest.json` and `/packages/*` are one build with the
 *  bundled `/shell-api/*` they import. Packages only the host has (installed
 *  after the app was built, or newer) are read through the authenticated
 *  `/api/package-assets` mirror, which is the only path the proxy forwards. */
const onLinkLoopbackOrigin = (): boolean => {
  const location = (globalThis as { location?: { protocol?: string; hostname?: string } }).location;
  return location?.protocol === "http:" && location.hostname === "127.0.0.1";
};

const HOST_API_ASSETS = "/api/package-assets/";
const viaHostApi = (options: WebEntryLoaderOptions): boolean =>
  options.viaHostApi ?? onLinkLoopbackOrigin();
const hostApiUrl = (url: string): string => url.replace(/^\/packages\//, HOST_API_ASSETS);

async function fetchManifest(fetchImpl: typeof fetch, url: string): Promise<WebPackageAsset[]> {
  // The launch may have asked for the mirror's list already (launchReads.ts).
  const response = await takeEarlyRead(url) ?? await fetchImpl(url);
  if (!response.ok) {
    throw new Error(`web package manifest failed: HTTP ${response.status}`);
  }
  const parsed = await response.json() as Partial<WebPackageManifest>;
  if (!Array.isArray(parsed.packages) || !parsed.packages.every(validAsset)) {
    throw new Error("web package manifest is invalid");
  }
  return parsed.packages;
}

/** Bundled packages keep their bundled URLs; packages only the host lists load
 *  through the mirror. A failed mirror (an older host) or a failed bundled
 *  manifest never empties the catalog while the other is available. */
function mergePackageCatalogs(
  bundled: WebPackageAsset[] | Error,
  mirrored: WebPackageAsset[] | Error,
): WebPackageAsset[] {
  const mirror = Array.isArray(mirrored)
    ? mirrored.map((asset) => ({ ...asset, module: hostApiUrl(asset.module), styles: asset.styles.map(hostApiUrl) }))
    : [];
  if (!Array.isArray(bundled)) {
    if (mirror.length === 0 && mirrored instanceof Error) throw bundled;
    return mirror;
  }
  const known = new Set(bundled.map((asset) => asset.id));
  return [...bundled, ...mirror.filter((asset) => !known.has(asset.id))];
}

/** Cheap metadata only. Does not import modules, run factories, or attach CSS. */
export async function loadWebPackageCatalog(
  options: WebEntryLoaderOptions = {},
): Promise<WebPackageAsset[]> {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (!viaHostApi(options)) return fetchManifest(fetchImpl, "/packages-manifest.json");
  const attempt = (url: string) => fetchManifest(fetchImpl, url).catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)));
  const [bundled, mirrored] = await Promise.all([
    attempt("/packages-manifest.json"),
    attempt(`${HOST_API_ASSETS}manifest`),
  ]);
  return mergePackageCatalogs(bundled, mirrored);
}

/** How long a package whose module is here waits for its own stylesheets. Both
 *  are asked for together and the stylesheet is the smaller file. */
const STYLES_GRACE_MS = 400;

/** One package stylesheet that is not on the page yet. */
interface WaitingStylesheet {
  element: HTMLStyleElement;
  css: string;
  ready: boolean;
}

/** In the order their packages were activated. */
const waitingStylesheets = new Set<WaitingStylesheet>();

interface PackageStyles {
  /** Their text is here, or is known not to come. */
  loaded: Promise<void>;
  /** Put them on the page, and with them every other package's that is here. */
  show(): void;
  /** Take exactly these off the page, never another activation's. */
  remove(): void;
}

/** Whether every block of the text ends inside it. A `}` too many, which a file
 *  of its own simply drops, would end the layer around the text and leave the
 *  rest of its rules above every host rule. */
function closesItself(css: string): boolean {
  let open = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css.charCodeAt(i);
    if (c === 0x7b) open++;
    else if (c === 0x7d && --open < 0) return false;
  }
  return open === 0;
}

/** The stylesheet as text of the `base` layer. Null when the text would not
 *  mean there what the file means imported into that layer. */
function layeredText(css: string): string | null {
  if (/@(?:import|namespace)\b|image-set\(/i.test(css) || !closesItself(css)) return null;
  for (const [, target] of css.matchAll(/url\(\s*["']?([^"')\s]*)/gi)) {
    if (!/^(?:data:|https?:|\/|#)/i.test(target!)) return null;
  }
  // These stay at the top level, and few stylesheets have one. A `@layer` block
  // would stay there with them, but a package's own layers belong inside `base`.
  if (/@(?:charset|property|font-face)\b/i.test(css)) {
    return /@layer\b/i.test(css) ? null : layerStylesheet(css, "base");
  }
  return `${CSS_LAYER_ORDER}\n@layer base {${css}\n}\n`;
}

/** The stylesheets owned by one activation, in the `base` cascade layer with
 *  the host's own (src/cssLayers.ts): a package stylesheet outside the layers
 *  would beat every host rule, the looks included.
 *
 *  They join the page as text and together. For every stylesheet that joins, an
 *  engine matches the whole document against its rules again (WebKit whenever
 *  the sheet has a layer), and one that arrives through an `@import` also
 *  resets the page's fonts, which lays every text out anew. A launch activates
 *  dozens of packages: arriving one by one, their stylesheets cost it more than
 *  the chat it was drawing. */
export function attachPackageStyles(
  asset: WebPackageAsset,
  documentRef: Document | undefined,
  fetchImpl: typeof fetch = globalThis.fetch,
): PackageStyles {
  const own: WaitingStylesheet[] = [];
  const reads: Promise<void>[] = [];
  for (const href of documentRef ? asset.styles : []) {
    const element = documentRef!.createElement("style");
    element.dataset.polythWebPackageStyle = `${asset.id}:${href}`;
    // By its own address, unless its text is here in time.
    const sheet: WaitingStylesheet = {
      element,
      css: `${CSS_LAYER_ORDER}\n@import url("${href.replace(/[\\"]/g, "\\$&")}") layer(base);`,
      ready: false,
    };
    own.push(sheet);
    waitingStylesheets.add(sheet);
    reads.push((async () => {
      try {
        const response = await fetchImpl(href);
        if (response.ok) sheet.css = layeredText(await response.text()) ?? sheet.css;
      } catch {
        // The page asks for it by its address instead.
      }
      sheet.ready = true;
    })());
  }
  return {
    loaded: Promise.all(reads).then(() => undefined),
    show() {
      for (const sheet of own) sheet.ready = true;
      for (const sheet of waitingStylesheets) {
        if (!sheet.ready) continue;
        waitingStylesheets.delete(sheet);
        sheet.element.textContent = sheet.css;
        sheet.element.ownerDocument.head.appendChild(sheet.element);
      }
    },
    remove() {
      for (const sheet of own) {
        waitingStylesheets.delete(sheet);
        sheet.element.remove();
      }
    },
  };
}

/** Settles with `work`, or after `ms`. */
function within(work: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void work.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Activate one enabled package: import the module and read its CSS, then, in
 * one step, attach the CSS, create an activation scope, invoke factory then
 * installer, publish contributions.
 * Cancelled or failed attempts dispose any partial CSS and registrations.
 */
export async function activateWebPackage(
  asset: WebPackageAsset,
  options: ActivateWebPackageOptions,
): Promise<PackageActivationHandle> {
  const importModule = options.importModule
    ?? ((url: string) => import(url) as Promise<unknown>);
  const documentRef = options.document ?? globalThis.document;
  const empty: PackageActivationHandle = { dispose() {} };

  if (!options.isCurrent()) return empty;

  const styles = attachPackageStyles(asset, documentRef, options.fetch);
  let scope: { host: WebPackageHost; dispose(): void } | null = null;
  let cleanup: (() => void) | undefined;

  const dispose = (): void => {
    cleanup?.();
    cleanup = undefined;
    scope?.dispose();
    scope = null;
    styles.remove();
  };

  try {
    if (!options.isCurrent()) {
      dispose();
      return empty;
    }
    const loaded = await importModule(asset.module) as { default?: unknown };
    await within(styles.loaded, STYLES_GRACE_MS);
    const install = (): PackageActivationHandle => {
      if (!options.isCurrent()) {
        dispose();
        return empty;
      }
      if (typeof loaded.default !== "function") {
        throw new Error(`web entry for "${asset.id}" must default-export a package factory`);
      }
      styles.show();
      scope = options.createActivation(asset.id);
      const installer = (loaded.default as WebPackageEntry)(scope.host);
      if (typeof installer !== "function") {
        throw new Error(`web entry for "${asset.id}" must return an installer`);
      }
      if (!options.isCurrent()) {
        dispose();
        return empty;
      }
      const returned = installer() as WebPackageInstaller | void;
      cleanup = typeof returned === "function" ? returned : undefined;
      if (!options.isCurrent()) {
        dispose();
        return empty;
      }
      return { dispose };
    };
    const schedule = options.scheduleInstall;
    if (!schedule) return install();
    return await new Promise<PackageActivationHandle>((resolve, reject) => {
      schedule(() => {
        try {
          resolve(install());
        } catch (error) {
          reject(error);
        }
      });
    });
  } catch (error) {
    dispose();
    throw error;
  }
}
