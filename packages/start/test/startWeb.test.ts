// Start's web entry against a fake host: an update with a guide opens that
// guide by itself (centred opener card, then the arrows), several updates open
// What's new, and `polyth://guide/<key>` links open the arrows straight away.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { PackageOnboardingSpotlightStep, Unregister, WebPackageHost } from "@polyth/web-sdk";
import type { StartNewsItemDto, StartNewsResponse } from "../src/index.ts";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { installStart } = await import("../widgets/index.tsx");

const item = (key: string, guide: boolean): StartNewsItemDto => ({
  key, packageId: key.split("/")[0]!, date: "2026-12-20", title: `${key} title`, body: `${key} body`, seen: false,
  ...(guide ? { spotlight: [{ anchors: ["[data-guide=\"capability:x\"]"], title: "Here", body: "It lives here" }] } : {}),
});

interface Opened { steps: readonly PackageOnboardingSpotlightStep[]; onClose?: (reason: "done" | "skip", step: number) => void }

function fakeHost(items: StartNewsItemDto[], onboarding: object = {}) {
  const opened: Opened[] = [];
  const tours: string[] = [];
  const steps: string[][] = [];
  const links = new Map<string, () => boolean>();
  const seenPosts: unknown[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const body = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    if (url.startsWith("/api/start/ensure")) return body({ agentId: "a1", projectId: "p1" });
    if (url.startsWith("/api/start/news/seen")) { seenPosts.push(JSON.parse(String(init?.body))); return body({ ok: true }); }
    if (url.startsWith("/api/start/news")) return body({ items, agentId: "a1", declined: false, metAt: Date.now() } satisfies StartNewsResponse);
    return new Response("", { status: 404 });
  }) as typeof fetch;
  const off: Unregister = () => {};
  const host = {
    ui: { locale: { get: () => "en" } },
    store: { getSnapshot: () => ({ activeProjectId: "p1" }), subscribe: () => off },
    navigation: { openPage: () => {} },
    capabilities: { register: () => off },
    onboarding: {
      registerTour: (tour: { packageId: string; steps: { id: string }[] }) => {
        tours.push(tour.packageId);
        steps.push(tour.steps.map(({ id }) => id));
        return off;
      },
      openTour: () => true,
      spotlight: (steps: readonly PackageOnboardingSpotlightStep[], options?: { onClose?: Opened["onClose"] }) => {
        opened.push({ steps, ...(options?.onClose ? { onClose: options.onClose } : {}) });
        return true;
      },
      badge: () => off,
      guideLink: (id: string, open: () => boolean) => { links.set(id, open); return () => { links.delete(id); }; },
      ...onboarding,
    },
  } as unknown as WebPackageHost;
  return { host, opened, tours, steps, links, seenPosts };
}

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("one update with a guide opens the guide itself, opener card first, and counts as seen", async () => {
  const fake = fakeHost([item("start/meet-start", true)]);
  const uninstall = installStart(fake.host);
  await settle(2_800);
  assert.equal(fake.tours.length, 0, "no What's new window for a single guided update");
  assert.equal(fake.opened.length, 1);
  const [opener, arrow] = fake.opened[0]!.steps;
  assert.deepEqual(opener!.anchors, [], "the opener is a centred card");
  assert.equal(opener!.title, "start/meet-start title");
  assert.deepEqual(arrow!.anchors, ["[data-guide=\"capability:x\"]"]);
  fake.opened[0]!.onClose?.("done", 1);
  await settle(20);
  assert.deepEqual(fake.seenPosts, [{ keys: ["start/meet-start"] }]);
  uninstall();
  assert.equal(fake.links.size, 0, "links leave with the package");
});

test("several updates open What's new; a guide link opens the arrows without the opener", async () => {
  const fake = fakeHost([item("start/meet-start", true), item("agents/notebook", false)]);
  const uninstall = installStart(fake.host);
  await settle(2_800);
  assert.deepEqual(fake.tours, ["start.news"]);
  assert.equal(fake.opened.length, 0);
  assert.deepEqual([...fake.links.keys()], ["start/meet-start"], "only items with a guide get a link");
  assert.equal(fake.links.get("start/meet-start")!(), true);
  assert.equal(fake.opened[0]!.steps.length, 1, "from a chat the arrows start at once");
  uninstall();
});

test("What's new waits for its drawings, and leaves out news about another kind of device", async () => {
  let drawn = () => {};
  const drawings = new Promise<void>((resolve) => { drawn = resolve; });
  const items = [item("start/a", false), { ...item("start/phone", false), device: "phone" as const }, item("start/b", false)];
  const fake = fakeHost(items, { device: () => "desktop", loadDrawings: () => drawings });
  const uninstall = installStart(fake.host);
  await settle(2_800);
  assert.deepEqual(fake.tours, [], "no window with an empty picture");
  drawn();
  await settle(20);
  assert.deepEqual(fake.steps, [["start/a", "start/b"]]);
  uninstall();
});
