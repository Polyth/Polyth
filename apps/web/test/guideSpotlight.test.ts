// Package guides over the live shell: announcement tours ("news" mode keeps
// no package-seen flag and reports how it closed), "Show me" handing the
// current step to a spotlight, the spotlight's step model, and "New" marks.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./tsxHooks.mjs", import.meta.url);

const stored = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => { stored.set(key, value); },
    removeItem: (key: string) => { stored.delete(key); },
  },
});

const guide = await import("../src/guideSpotlight.ts");
const controller = await import("../src/packages/onboarding/controller.ts");
const registry = await import("../src/packages/onboarding/registry.ts");
const prefs = await import("../src/packages/onboarding/prefs.ts");

const step = (title: string) => ({ anchors: [`[data-guide="${title}"]`], title, body: `${title} body` });

test("a spotlight walks its steps and closes after the last", () => {
  guide.resetGuideForTest();
  assert.equal(guide.openGuideSpotlight([]), false, "nothing to show");
  assert.equal(guide.openGuideSpotlight([step("a"), step("b")]), true);
  assert.equal(guide.openGuideSpotlight([step("c")]), false, "one guide at a time");
  assert.equal(guide.getGuideSpotlight()?.step, 0);
  guide.setGuideSpotlightStep(9);
  assert.equal(guide.getGuideSpotlight()?.step, 1, "clamped to the last step");
  guide.nextGuideSpotlightStep();
  assert.equal(guide.getGuideSpotlight(), null);
});

test("a news tour reports how it closed and never marks its package seen", () => {
  guide.resetGuideForTest();
  const closes: Array<[string, number]> = [];
  const off = registry.registerPackageOnboarding({
    packageId: "start.news",
    title: "Polyth",
    steps: [
      { id: "one", title: "One", body: "b" },
      { id: "two", title: "Two", body: "b", spotlight: [step("x")] },
    ],
  });
  assert.equal(controller.openPackageTour("start.news", "news", (reason, at) => { closes.push([reason, at]); }), true);
  controller.closePackageTour("dismiss");
  assert.deepEqual(closes, [["dismiss", 0]]);
  assert.equal(prefs.isPackageTourAutoShow("start.news"), true, "a dismissed announcement comes back");

  controller.openPackageTour("start.news", "news", (reason, at) => { closes.push([reason, at]); });
  controller.nextPackageTourStep();
  controller.showPackageTourSpotlight();
  assert.deepEqual(closes.at(-1), ["show", 1]);
  assert.equal(controller.getPackageTourState(), null);
  assert.equal(guide.getGuideSpotlight()?.steps[0]?.title, "x", "Show me opens the step's spotlight");
  guide.closeGuideSpotlight();

  controller.openPackageTour("start.news", "news", (reason, at) => { closes.push([reason, at]); });
  controller.nextPackageTourStep();
  controller.nextPackageTourStep();
  assert.deepEqual(closes.at(-1), ["done", 1]);
  assert.equal(prefs.isPackageTourAutoShow("start.news"), true, "news keeps no package-seen flag");
  off();
});

test("Show me does nothing on a step without a spotlight", () => {
  guide.resetGuideForTest();
  const off = registry.registerPackageOnboarding({ packageId: "plain", title: "Plain", steps: [{ id: "s", title: "S", body: "b" }] });
  controller.openPackageTour("plain", "preview");
  controller.showPackageTourSpotlight();
  assert.ok(controller.getPackageTourState(), "the tour stays open");
  controller.closePackageTour("dismiss");
  off();
});

test("New marks replace by id, and meeting one tells its owner once", () => {
  guide.resetGuideForTest();
  let seen = 0;
  const first = guide.registerGuideBadge({ id: "pkg.a", anchors: ["#a"], onSeen: () => { seen += 1; } });
  const second = guide.registerGuideBadge({ id: "pkg.a", anchors: ["#a2"], onSeen: () => { seen += 10; } });
  assert.equal(guide.getGuideBadges().length, 1);
  assert.deepEqual(guide.getGuideBadges()[0]!.anchors, ["#a2"]);
  first();
  assert.equal(guide.getGuideBadges().length, 1, "a superseded unregister is a no-op");
  guide.seeGuideBadge("pkg.a");
  guide.seeGuideBadge("pkg.a");
  assert.equal(seen, 10);
  assert.equal(guide.getGuideBadges().length, 0);
  second();
  assert.equal(guide.registerGuideBadge({ id: "pkg.none", anchors: [] })(), undefined, "a mark with no anchors is refused");
  assert.equal(guide.getGuideBadges().length, 0);
});

test("a package's activation passes the guide primitives through and takes its marks with it", async () => {
  guide.resetGuideForTest();
  const { createPackageActivation } = await import("../src/packages/activation.ts");
  const { webPackageHost } = await import("../src/packages/webHost.ts");
  const activation = createPackageActivation("sample", webPackageHost);
  const onboarding = activation.host.onboarding!;
  assert.equal(typeof onboarding.openTour, "function");
  assert.equal(typeof onboarding.spotlight, "function");
  onboarding.badge!({ id: "sample.new", anchors: ["#x"] });
  assert.equal(guide.getGuideBadges().length, 1);
  activation.dispose();
  assert.equal(guide.getGuideBadges().length, 0, "disabling the package removes its marks");
  assert.equal(onboarding.spotlight!([step("late")]), false, "a disabled package opens nothing");
});

test("a spotlight tells its opener how it ended", () => {
  guide.resetGuideForTest();
  const ends: Array<[string, number]> = [];
  assert.equal(guide.openGuideSpotlight([step("a"), step("b")], (reason, at) => { ends.push([reason, at]); }), true);
  guide.nextGuideSpotlightStep();
  guide.nextGuideSpotlightStep();
  assert.deepEqual(ends, [["done", 1]]);
  assert.equal(guide.openGuideSpotlight([step("a")], (reason, at) => { ends.push([reason, at]); }), true);
  guide.closeGuideSpotlight();
  assert.deepEqual(ends.at(-1), ["skip", 0]);
  guide.closeGuideSpotlight();
  assert.equal(ends.length, 2, "closing nothing reports nothing");
});

test("polyth://guide/<id> links open only a registered guide", () => {
  guide.resetGuideForTest();
  assert.equal(guide.GUIDE_LINK_RE.exec("polyth://guide/start/meet-start")?.[1], "start/meet-start");
  for (const bad of ["polyth://guide/", "polyth://guide/../x", "polyth://guide/A", "polyth://guide/a/b/c", "https://guide/a"]) {
    assert.equal(guide.GUIDE_LINK_RE.test(bad), false, bad);
  }
  let opened = 0;
  const before = guide.getGuideLinkVersion();
  const off = guide.registerGuideLink("start/meet-start", () => { opened += 1; return true; });
  assert.ok(guide.getGuideLinkVersion() > before, "readers re-render");
  assert.equal(guide.hasGuideLink("start/meet-start"), true);
  assert.equal(guide.openGuideLink("start/meet-start"), true);
  assert.equal(opened, 1);
  assert.equal(guide.openGuideLink("other/thing"), false);
  // A newer handler for the same id survives the older one's removal.
  const newer = () => true;
  const offNewer = guide.registerGuideLink("start/meet-start", newer);
  off();
  assert.equal(guide.hasGuideLink("start/meet-start"), true);
  offNewer();
  assert.equal(guide.hasGuideLink("start/meet-start"), false);
  assert.equal(guide.registerGuideLink("Bad Id", () => true)(), undefined, "an invalid id registers nothing");
  assert.equal(guide.hasGuideLink("Bad Id"), false);
  const throwing = guide.registerGuideLink("x", () => { throw new Error("boom"); });
  assert.equal(guide.openGuideLink("x"), false, "a failing handler is a refusal");
  throwing();
});

test("a step opens its place first, and the guide counts what it opened", () => {
  guide.resetGuideForTest();
  const opened: string[] = [];
  const off = guide.registerGuidePlace("agents/plan", () => { opened.push(`plan@${guide.getGuideSpotlight()?.step}`); return true; });
  guide.registerGuidePlace("agents/broken", () => { throw new Error("no"); });
  assert.equal(guide.openGuideSpotlight([
    { ...step("a"), place: "agents/plan" }, step("b"), { ...step("c"), place: "agents/broken" }, { ...step("d"), place: "agents/nobody" },
  ]), true);
  assert.deepEqual(opened, ["plan@0"], "opened with its step already current");
  assert.equal(guide.getGuideSpotlight()?.opened, 1);
  guide.nextGuideSpotlightStep();
  assert.equal(guide.getGuideSpotlight()?.opened, 1, "a step without a place opens nothing");
  guide.nextGuideSpotlightStep();
  assert.equal(guide.getGuideSpotlight()?.step, 2, "a place that throws never stops the guide");
  guide.nextGuideSpotlightStep();
  assert.equal(guide.getGuideSpotlight()?.opened, 2, "a place nobody registered is skipped");
  guide.setGuideSpotlightStep(0);
  assert.deepEqual(opened, ["plan@0", "plan@0"], "going back opens it again");
  guide.resetGuideForTest();
  off();
});

test("every named drawing exists, and all of them carry one thread edge to edge", async () => {
  const { readFile } = await import("node:fs/promises");
  const { TOUR_ART_NAMES } = await import("../src/components/tourIcons.ts");
  const source = await readFile(new URL("../src/components/tourArt.tsx", import.meta.url), "utf8");
  const drawings = [...source.matchAll(/^ {2}"([a-z-]+)": \($([\s\S]*?)^ {2}\),$/gm)];
  assert.deepEqual(drawings.map(([, name]) => name).sort(), [...TOUR_ART_NAMES].sort());
  for (const [, name, body] of drawings) {
    assert.match(body!, /d="M0 84 /, `${name}: the thread enters at the shared height`);
    assert.match(body!, /(460 84|84 H460)/, `${name}: and leaves at it`);
  }
});
