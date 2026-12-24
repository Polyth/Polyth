import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import type {
  SettingsPageDefinition,
  WebPackageHost,
  WidgetDefinition,
  WidgetPlugin,
} from "@polyth/web-sdk";
import { createPackageActivation } from "../src/packages/activation.ts";
import {
  activateWebPackage,
  attachPackageStyles,
  loadWebPackageCatalog,
  type WebPackageAsset,
} from "../src/packages/webEntries.ts";
import { CSS_LAYER_ORDER } from "../src/cssLayers.ts";

const sampleAsset = (over: Partial<WebPackageAsset> = {}): WebPackageAsset => ({
  id: "sample",
  module: "/packages/sample/entry.js",
  styles: [],
  ...over,
});

type RecordingHost = WebPackageHost & {
  widgetsList: Array<{ pluginId: string; id: string; ownerPackageId?: string }>;
  plugins: Array<{ id: string; ownerPackageId?: string }>;
  settingsPages: Array<{ id: string; packageId?: string }>;
  capabilityIds: string[];
  surfaceIds: string[];
  slotIds: string[];
  items: string[];
};

const createHost = (): RecordingHost => {
  const widgetsList: RecordingHost["widgetsList"] = [];
  const plugins: RecordingHost["plugins"] = [];
  const settingsPages: RecordingHost["settingsPages"] = [];
  const capabilityIds: string[] = [];
  const surfaceIds: string[] = [];
  const slotIds: string[] = [];
  const items: string[] = [];
  const host = {
    widgetsList,
    plugins,
    settingsPages,
    capabilityIds,
    surfaceIds,
    slotIds,
    items,
    slots: {
      register: (registration: { id: string }) => {
        slotIds.push(registration.id);
        return () => {
          const index = slotIds.indexOf(registration.id);
          if (index >= 0) slotIds.splice(index, 1);
        };
      },
    },
    widgets: {
      register: (pluginId: string, definition: WidgetDefinition) => {
        const row = { pluginId, id: definition.id, ownerPackageId: definition.ownerPackageId };
        widgetsList.push(row);
        return () => {
          const index = widgetsList.indexOf(row);
          if (index >= 0) widgetsList.splice(index, 1);
        };
      },
      registerPlugin: (plugin: WidgetPlugin) => {
        const row = { id: plugin.id, ownerPackageId: plugin.ownerPackageId };
        plugins.push(row);
        return () => {
          const index = plugins.indexOf(row);
          if (index >= 0) plugins.splice(index, 1);
        };
      },
    },
    surfaces: {
      register: (definition: { id: string }) => {
        surfaceIds.push(definition.id);
        return () => {
          const index = surfaceIds.indexOf(definition.id);
          if (index >= 0) surfaceIds.splice(index, 1);
        };
      },
    },
    capabilities: {
      register: (definition: { id: string }) => {
        capabilityIds.push(definition.id);
        return () => {
          const index = capabilityIds.indexOf(definition.id);
          if (index >= 0) capabilityIds.splice(index, 1);
        };
      },
    },
    settings: {
      registerPage: (definition: SettingsPageDefinition) => {
        const row = { id: definition.id, packageId: definition.packageId };
        settingsPages.push(row);
        return () => {
          const index = settingsPages.indexOf(row);
          if (index >= 0) settingsPages.splice(index, 1);
        };
      },
      registerItems: (list: Array<{ id: string }>) => {
        for (const item of list) items.push(item.id);
        return () => {
          for (const item of list) {
            const index = items.indexOf(item.id);
            if (index >= 0) items.splice(index, 1);
          }
        };
      },
    },
    projectSettings: {
      register: () => () => {},
      list: () => [],
      subscribe: () => () => {},
    },
    projectContext: { register: () => () => {} },
    reducers: { register: () => () => {} },
    store: {
      getSnapshot: () => ({
        activeProjectId: null,
        activeSessionId: null,
        activeView: "session",
        overlay: null,
        railPlugin: null,
        workbenchProfile: "conversation",
        settings: {},
      }),
      subscribe: () => () => {},
      select: <T>(selector: (snapshot: never) => T) => selector({} as never),
    },
    navigation: {
      setActiveView: () => {},
      openSettingsPage: () => {},
      openWorkspacePane: () => false,
      closeWorkspacePane: () => {},
      openRailSurface: () => {},
      setOverlay: () => {},
      openResource: () => {},
      revealResource: () => {},
    },
    workbench: {
      profiles: { register: () => () => {}, list: () => [] },
      activateProfile: () => false,
      getActiveProfile: () => ({
        id: "conversation",
        label: "Conversation",
        description: "",
        order: 0,
        available: true,
        presentation: {},
      }),
      getSnapshot: () => ({
        activeProfile: "conversation",
        profiles: [],
        regions: {
          start: { surfaces: [], active: null, collapsed: false },
          primary: { surfaces: [], active: null, collapsed: false },
          end: { surfaces: [], active: null, collapsed: false },
          bottom: { surfaces: [], active: null, collapsed: false },
        },
        floating: [],
        fullscreen: null,
      }),
      subscribe: () => () => {},
      openSurface: () => false,
      closeSurface: () => {},
      moveSurface: () => false,
      swapSurfaces: () => false,
      setPresentation: () => false,
      resetProfileLayout: () => {},
    },
    resources: {
      registerProvider: () => () => {},
      getProvider: () => undefined,
      describe: () => null,
      key: () => "",
      notifyMoved: () => {},
      notifyRemoved: () => {},
      documents: {
        open: () => { throw new Error("documents.open unused in webEntries tests"); },
        isDirty: () => false,
        subscribe: () => () => {},
      },
    },
    ui: { icons: {}, Dialog: () => null },
    errors: { friendly: () => "" },
  };
  return host as unknown as RecordingHost;
};

const activate = (
  asset: WebPackageAsset,
  over: Partial<Parameters<typeof activateWebPackage>[1]> & {
    current?: { value: boolean };
  } = {},
) => {
  const host = createHost();
  const current = over.current ?? { value: true };
  return activateWebPackage(asset, {
    createActivation: (ownerPackageId) => createPackageActivation(ownerPackageId, host),
    isCurrent: () => current.value,
    ...over,
  }).then((handle) => ({ handle, host, current }));
};

test("catalog loading does not import modules or attach styles", async () => {
  const dom = new Window({ url: "http://localhost/" });
  let imported = 0;
  const catalog = await loadWebPackageCatalog({
    fetch: (async () => new Response(JSON.stringify({
      packages: [{
        id: "sample",
        module: "/packages/sample/entry.js",
        styles: ["/packages/sample/entry.css"],
      }],
    }))) as typeof fetch,
    importModule: async () => {
      imported++;
      return { default: () => () => () => {} };
    },
    document: dom.document as unknown as Document,
  });
  assert.deepEqual(catalog.map((item) => item.id), ["sample"]);
  assert.equal(imported, 0);
  assert.equal(dom.document.querySelectorAll("style[data-polyth-web-package-style]").length, 0);
});

const manifestOf = (...ids: string[]) => JSON.stringify({
  packages: ids.map((id) => ({ id, module: `/packages/${id}/entry.js`, styles: [`/packages/${id}/entry.css?b=1`] })),
});

const loopbackCatalog = (bundled: string | null, mirror: string | null) => {
  const requested: string[] = [];
  const result = loadWebPackageCatalog({
    viaHostApi: true,
    fetch: (async (url: string) => {
      requested.push(url);
      const body = url === "/packages-manifest.json" ? bundled : mirror;
      return body === null ? new Response("nope", { status: 404 }) : new Response(body);
    }) as unknown as typeof fetch,
  });
  return { requested, result };
};

test("on the native Link loopback origin bundled packages keep bundled URLs and host-only packages load through /api", async () => {
  const { requested, result } = loopbackCatalog(manifestOf("alpha"), manifestOf("alpha", "beta"));
  const catalog = await result;
  assert.deepEqual([...requested].sort(), ["/api/package-assets/manifest", "/packages-manifest.json"]);
  assert.deepEqual(catalog.map((item) => item.id), ["alpha", "beta"]);
  assert.equal(catalog[0]!.module, "/packages/alpha/entry.js", "the bundled build matches the bundled shell-api");
  assert.equal(catalog[1]!.module, "/api/package-assets/beta/entry.js");
  assert.deepEqual(catalog[1]!.styles, ["/api/package-assets/beta/entry.css?b=1"]);
});

test("a missing mirror (older host) never empties the bundled catalog; a missing bundled manifest falls back to the mirror", async () => {
  assert.deepEqual((await loopbackCatalog(manifestOf("alpha"), null).result).map((i) => i.id), ["alpha"]);
  const mirrorOnly = await loopbackCatalog(null, manifestOf("beta")).result;
  assert.equal(mirrorOnly[0]!.module, "/api/package-assets/beta/entry.js");
  await assert.rejects(loopbackCatalog(null, null).result, /manifest failed: HTTP 404/);
});

test("off the loopback origin only the public manifest is read", async () => {
  const requested: string[] = [];
  const catalog = await loadWebPackageCatalog({
    viaHostApi: false,
    fetch: (async (url: string) => {
      requested.push(url);
      return new Response(manifestOf("alpha"));
    }) as unknown as typeof fetch,
  });
  assert.deepEqual(requested, ["/packages-manifest.json"]);
  assert.equal(catalog[0]!.module, "/packages/alpha/entry.js");
});

test("catalog loading rejects executable URLs outside the generated package root", async () => {
  await assert.rejects(
    () => loadWebPackageCatalog({
      fetch: (async () => new Response(JSON.stringify({
        packages: [{ id: "bad", module: "https://evil.test/plugin.js", styles: [] }],
      }))) as typeof fetch,
    }),
    /manifest is invalid/,
  );
});

test("enabled activation imports once, runs factory and installer, and binds owner not semantic ids", async () => {
  const imported: string[] = [];
  let factories = 0;
  let installers = 0;
  const { handle, host } = await activate(sampleAsset(), {
    importModule: async (url) => {
      imported.push(url);
      return {
        default: (received: WebPackageHost) => {
          factories++;
          received.widgets.register("voice", {
            id: "voice.mic",
            title: "Mic",
            description: "Mic",
            render: () => null,
          });
          received.widgets.registerPlugin({
            id: "voice",
            name: "Voice",
            widgets: [],
          });
          received.settings.registerPage({
            id: "voice",
            packageId: "spoofed",
            label: "Voice",
            group: "Workspace",
            component: () => null,
          });
          received.capabilities.register({
            id: "voice",
            label: "Voice",
            plainDescription: "Talk",
            keywords: ["voice"],
            standardTier: "more",
            standardRank: 1,
            open: () => {},
            available: () => true,
          });
          return () => {
            installers++;
            return () => {};
          };
        },
      };
    },
  });
  assert.deepEqual(imported, ["/packages/sample/entry.js"]);
  assert.equal(factories, 1);
  assert.equal(installers, 1);
  assert.deepEqual(host.widgetsList, [{ pluginId: "voice", id: "voice.mic", ownerPackageId: "sample" }]);
  assert.deepEqual(host.plugins, [{ id: "voice", ownerPackageId: "sample" }]);
  assert.deepEqual(host.settingsPages, [{ id: "voice", packageId: "sample" }]);
  assert.deepEqual(host.capabilityIds, ["voice"]);
  handle.dispose();
  assert.equal(host.widgetsList.length, 0);
  assert.equal(host.settingsPages.length, 0);
  assert.equal(host.capabilityIds.length, 0);
});

const cssFetch = (css = ".sample { color: red }") => (async () => new Response(css)) as unknown as typeof fetch;
const stylesOf = (dom: InstanceType<typeof Window>): Array<string | undefined> =>
  ([...dom.document.querySelectorAll("style[data-polyth-web-package-style]")] as unknown as HTMLStyleElement[])
    .map((style) => style.dataset.polythWebPackageStyle);

test("activation attaches CSS before the factory publishes contributions", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const order: string[] = [];
  await activate(sampleAsset({ styles: ["/packages/sample/entry.css"] }), {
    document: dom.document as unknown as Document,
    importModule: async () => ({
      default: (host: WebPackageHost) => {
        order.push("factory");
        assert.equal(
          (dom.document.querySelector("style[data-polyth-web-package-style]") as HTMLStyleElement | null)?.textContent,
          `${CSS_LAYER_ORDER}\n@import url("/packages/sample/entry.css") layer(base);`,
        );
        host.widgets.register("sample", {
          id: "sample.panel",
          title: "Panel",
          description: "Panel",
          render: () => null,
        });
        order.push("widget");
        return () => () => {};
      },
    }),
  });
  assert.deepEqual(order, ["factory", "widget"]);
});

test("disable after CSS attach removes exactly that activation's styles", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const first = attachPackageStyles(
    sampleAsset({ styles: ["/packages/sample/entry.css"] }),
    dom.document as unknown as Document,
    cssFetch(),
  );
  const second = attachPackageStyles(
    { id: "other", module: "/packages/other/entry.js", styles: ["/packages/other/entry.css"] },
    dom.document as unknown as Document,
    cssFetch(),
  );
  await Promise.all([first.loaded, second.loaded]);
  second.show();
  assert.deepEqual(stylesOf(dom), ["sample:/packages/sample/entry.css", "other:/packages/other/entry.css"]);
  first.remove();
  assert.deepEqual(stylesOf(dom), ["other:/packages/other/entry.css"]);
  second.remove();
  assert.deepEqual(stylesOf(dom), []);
});

// Every stylesheet that joins a page has the browser match the whole document
// against its rules again, and one that arrives through an `@import` also resets
// the page's fonts and lays every text out anew. A launch activates dozens of
// packages: landing one by one, their styles laid a long chat out eight times.
test("the stylesheets of packages activated together join the page in one step, as text", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const documentRef = dom.document as unknown as Document;
  const answers = new Map<string, () => void>();
  const fetchCss = (async (url: string) => {
    await new Promise<void>((resolve) => { answers.set(url, resolve); });
    return new Response(`.${url.split("/")[2]} { color: red }`);
  }) as typeof fetch;
  const installs: Array<() => void> = [];
  const start = (id: string) => activate({ id, module: `/packages/${id}/entry.js`, styles: [`/packages/${id}/entry.css`] }, {
    document: documentRef,
    fetch: fetchCss,
    importModule: async () => ({ default: () => () => () => {} }),
    scheduleInstall: (run) => { installs.push(run); },
  });
  const running = [start("alpha"), start("beta"), start("gamma")];
  while (answers.size < 3) await new Promise((resolve) => setTimeout(resolve, 0));
  answers.get("/packages/beta/entry.css")!();
  while (installs.length < 1) await new Promise((resolve) => setTimeout(resolve, 0));
  answers.get("/packages/alpha/entry.css")!();
  while (installs.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(stylesOf(dom), [], "nothing joins before an install needs it");
  installs[0]!();
  assert.deepEqual(stylesOf(dom), ["alpha:/packages/alpha/entry.css", "beta:/packages/beta/entry.css"],
    "the first install takes every stylesheet that is here, in the packages' order");
  const text = (dom.document.querySelector("style[data-polyth-web-package-style]") as unknown as HTMLStyleElement).textContent ?? "";
  assert.match(text, /^\s*@layer base, appearance, looks;/);
  assert.match(text, /@layer base \{\.alpha \{ color: red \}/);
  assert.doesNotMatch(text, /@import/);
  answers.get("/packages/gamma/entry.css")!();
  while (installs.length < 3) await new Promise((resolve) => setTimeout(resolve, 0));
  for (const run of installs.slice(1)) run();
  await Promise.all(running);
  assert.equal(stylesOf(dom).at(-1), "gamma:/packages/gamma/entry.css", "a later one joins with its own package");
});

// As text it must mean what it means imported into `base`: anything that would
// not is imported by its address, as every package stylesheet used to be.
test("a stylesheet joins as text only where that means the same as its import", async () => {
  const byAddress = (url: string) => `${CSS_LAYER_ORDER}\n@import url("${url}") layer(base);`;
  const cases: Array<[css: string, inPage: boolean]> = [
    [".a { background: url(./mark.png) }", false],
    [".a { background: url('mark.png') }", false],
    [".a { background: image-set(\"mark.png\" 1x) }", false],
    ["@import \"other.css\"; .a { color: red }", false],
    ["@namespace svg url(http://www.w3.org/2000/svg); svg|a { color: red }", false],
    // A brace too many would end the layer and leave the rest above the host's rules.
    [".a { color: red } } .b { color: red }", false],
    // Its own `@layer base` is a layer inside the page's `base`, not that one.
    ["@property --a { syntax: '*'; inherits: false } @layer base { .a { color: red } }", false],
    ["@layer base, utilities; @layer base { .a { color: red } } @layer utilities { .a { color: blue } }", true],
    ["@layer looks { .a { color: red } }", true],
    [".a { background: url(data:image/png;base64,AA==) }", true],
    [".a { background: url(\"/assets/mark.png\"); mask: url(#m) }", true],
  ];
  for (const [css, inPage] of cases) {
    const dom = new Window({ url: "http://localhost/" });
    const styles = attachPackageStyles(sampleAsset({ styles: ["/packages/sample/entry.css"] }), dom.document as unknown as Document, cssFetch(css));
    await styles.loaded;
    styles.show();
    const text = (dom.document.querySelector("style") as unknown as HTMLStyleElement).textContent ?? "";
    if (inPage) assert.equal(text, `${CSS_LAYER_ORDER}\n@layer base {${css}\n}\n`, css);
    else assert.equal(text, byAddress("/packages/sample/entry.css"), css);
    styles.remove();
  }
});

test("a stylesheet that is late does not hold its package back", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const startedAt = Date.now();
  await activate(sampleAsset({ styles: ["/packages/sample/entry.css"] }), {
    document: dom.document as unknown as Document,
    fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
    importModule: async () => ({ default: () => () => () => {} }),
  });
  assert.ok(Date.now() - startedAt < 1_500);
  assert.match((dom.document.querySelector("style") as unknown as HTMLStyleElement).textContent ?? "", /@import url\("\/packages\/sample\/entry\.css"\)/);
});

test("failed activation cleans styles and does not leave contributions", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const host = createHost();
  await assert.rejects(() => activateWebPackage(
    sampleAsset({ styles: ["/packages/sample/entry.css"] }),
    {
      document: dom.document as unknown as Document,
      createActivation: (ownerPackageId) => createPackageActivation(ownerPackageId, host),
      isCurrent: () => true,
      importModule: async () => {
        throw new Error("boom");
      },
    },
  ), /boom/);
  assert.equal(dom.document.querySelectorAll("style[data-polyth-web-package-style]").length, 0);
  assert.equal(host.widgetsList.length, 0);
});

test("cancelled import never runs factory or installer", async () => {
  let resolveImport!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => { resolveImport = resolve; });
  let factories = 0;
  let installers = 0;
  const current = { value: true };
  const loading = activate(sampleAsset(), {
    current,
    importModule: () => pending,
  });
  current.value = false;
  resolveImport({
    default: () => {
      factories++;
      return () => {
        installers++;
        return () => {};
      };
    },
  });
  const { host } = await loading;
  assert.equal(factories, 0);
  assert.equal(installers, 0);
  assert.equal(host.widgetsList.length, 0);
});

test("factory throw after a registration leaves no contributions or styles", async () => {
  const dom = new Window({ url: "http://localhost/" });
  const host = createHost();
  await assert.rejects(() => activateWebPackage(
    sampleAsset({ styles: ["/packages/sample/entry.css"] }),
    {
      document: dom.document as unknown as Document,
      createActivation: (ownerPackageId) => createPackageActivation(ownerPackageId, host),
      isCurrent: () => true,
      importModule: async () => ({
        default: (received: WebPackageHost) => {
          received.widgets.register("sample", {
            id: "sample.leak",
            title: "Leak",
            description: "Leak",
            render: () => null,
          });
          throw new Error("factory failed");
        },
      }),
    },
  ), /factory failed/);
  assert.equal(host.widgetsList.length, 0);
  assert.equal(dom.document.querySelectorAll("style[data-polyth-web-package-style]").length, 0);
});

test("a scheduled activation runs factory and installer only when its install runs", async () => {
  let install: (() => void) | undefined;
  let factories = 0;
  let installers = 0;
  const loading = activate(sampleAsset({ styles: [] }), {
    importModule: async () => ({
      default: () => {
        factories++;
        return () => {
          installers++;
          return () => {};
        };
      },
    }),
    scheduleInstall: (run) => { install = run; },
  });
  while (!install) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(factories, 0);
  assert.equal(installers, 0);
  install();
  assert.equal(factories, 1, "install is synchronous, so a batch shares one task");
  assert.equal(installers, 1);
  const { handle, host } = await loading;
  assert.equal(host.widgetsList.length, 0);
  handle.dispose();
});

test("an activation cancelled while it waits for its install publishes nothing and drops its styles", async () => {
  const window = new Window({ url: "http://localhost/" });
  const documentRef = window.document as unknown as Document;
  const current = { value: true };
  let install: (() => void) | undefined;
  let factories = 0;
  const loading = activate(sampleAsset({ styles: ["/packages/sample/entry.css"] }), {
    current,
    document: documentRef,
    importModule: async () => ({ default: () => { factories++; return () => () => {}; } }),
    scheduleInstall: (run) => { install = run; },
  });
  while (!install) await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(documentRef.querySelectorAll("style[data-polyth-web-package-style]").length, 0, "styles join with the install");
  current.value = false;
  install();
  await loading;
  assert.equal(factories, 0);
  assert.equal(documentRef.querySelectorAll("style[data-polyth-web-package-style]").length, 0);
});

test("a factory that throws inside a scheduled install rejects only its own activation", async () => {
  const window = new Window({ url: "http://localhost/" });
  const documentRef = window.document as unknown as Document;
  const installs: Array<() => void> = [];
  const failing = activate(sampleAsset({ styles: ["/packages/sample/entry.css"] }), {
    document: documentRef,
    importModule: async () => ({ default: () => { throw new Error("boom"); } }),
    scheduleInstall: (run) => { installs.push(run); },
  });
  let installed = 0;
  const healthy = activate(sampleAsset({ id: "other", module: "/packages/other/entry.js" }), {
    importModule: async () => ({ default: () => () => { installed++; return () => {}; } }),
    scheduleInstall: (run) => { installs.push(run); },
  });
  while (installs.length < 2) await new Promise((resolve) => setTimeout(resolve, 0));
  for (const run of installs) run();
  await assert.rejects(failing, /boom/);
  await healthy;
  assert.equal(installed, 1);
  assert.equal(documentRef.querySelectorAll("style[data-polyth-web-package-style]").length, 0);
});
