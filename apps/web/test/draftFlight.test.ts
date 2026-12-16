// A held Send's draft is shown where it went (composer/draftFlight.ts): a chip
// flies from the composer to the chat's row, or to the navigator control when
// no row is on screen, and the spot answers for one beat. With motion reduced
// nothing travels and the spot is marked in place.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Window } from "happy-dom";
import {
  DRAFT_LANDED_ATTR,
  captureDraftTakeoff,
  draftFirstLine,
  draftFlightKeyframes,
  findDraftLanding,
  flyDraft,
} from "../src/composer/draftFlight.ts";

const read = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

type Rect = { left: number; top: number; width: number; height: number };

function page() {
  const window = new Window({ url: "http://127.0.0.1:4400/", width: 1000, height: 700 });
  const document = window.document as unknown as Document;
  const covered = new Set<Element>();
  const placed = (element: Element, rect: Rect) => {
    (element as HTMLElement).getBoundingClientRect = () => ({
      ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON: () => rect,
    }) as DOMRect;
  };
  // Hit-testing returns whatever stands at the point: the element itself, or
  // the layer covering it.
  const cover = document.createElement("div");
  document.elementFromPoint = (x: number, y: number) => {
    for (const element of document.querySelectorAll("[data-draft-landing]")) {
      const rect = element.getBoundingClientRect();
      if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return covered.has(element) ? cover : element;
    }
    return document.body;
  };
  const spot = (value: string, rect: Rect) => {
    const element = document.createElement("div");
    element.setAttribute("data-draft-landing", value);
    document.body.append(element);
    placed(element, rect);
    return element;
  };
  return { window, document, spot, placed, covered };
}

test("the chip carries the message's first line, shortened", () => {
  assert.equal(draftFirstLine("\n\n  Check the migration  \nand the tests"), "Check the migration");
  assert.equal(draftFirstLine("   \n "), "");
  const long = draftFirstLine("x".repeat(200));
  assert.ok(long.length <= 80 && long.endsWith("…"), "a long line ends in an ellipsis");
});

test("the takeoff is the start edge of the text, inside the field's padding", () => {
  const { document, placed } = page();
  const field = document.createElement("textarea");
  field.style.paddingLeft = "12px";
  field.style.paddingTop = "6px";
  document.body.append(field);
  placed(field, { left: 100, top: 500, width: 600, height: 80 });
  const takeoff = captureDraftTakeoff(field, "Check the migration\nmore");
  assert.deepEqual(takeoff, { x: 112, y: 506, rtl: false, line: "Check the migration" });
  assert.equal(captureDraftTakeoff(field, "   "), null, "nothing to carry, no chip");
  assert.equal(captureDraftTakeoff(null, "text"), null);
});

test("the flight is an arc from the takeoff to the spot, fading in and shrinking into it about its start edge", () => {
  const frames = draftFlightKeyframes({ x: 300, y: 600 }, { x: 20, y: 40 }, { width: 200, height: 30 }, 0.2);
  assert.equal(frames.length, 17);
  assert.equal(frames[0]!.offset, 0);
  assert.equal(frames.at(-1)!.offset, 1);
  assert.equal(frames[0]!.opacity, 0, "the chip fades in off the composer");
  assert.match(String(frames[0]!.transform), /^translate\(300\.0px, 585\.0px\) scale\(0\.920\)$/, "it takes off where the text starts");
  assert.match(String(frames.at(-1)!.transform), /^translate\(20\.0px, 25\.0px\) scale\(0\.200\)$/);
  for (const frame of frames) {
    const x = Number(/translate\((-?[\d.]+)px/.exec(String(frame.transform))![1]);
    assert.ok(x >= 0, `the start edge never leaves the screen (${x})`);
  }
  const [, , y] = /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(String(frames[8]!.transform))!;
  // The arc rises before it turns: halfway it is well above the straight line.
  const straightY = (600 + 40) / 2 - 15;
  assert.ok(Number(y) < straightY, `halfway the chip has risen (${y} < ${straightY})`);
  const rtl = draftFlightKeyframes({ x: 700, y: 600 }, { x: 980, y: 40 }, { width: 200, height: 30 }, 0.2, true);
  assert.match(String(rtl[0]!.transform), /^translate\(500\.0px, 585\.0px\)/, "in RTL the chip hangs from its right edge");
});

test("a draft lands on its chat's row when it is on screen, else on the navigator control", () => {
  const { document, spot, covered } = page();
  const toggle = spot("navigator", { left: 10, top: 10, width: 40, height: 40 });
  const row = spot("ses_1", { left: 8, top: 120, width: 260, height: 36 });
  spot("ses_2", { left: 8, top: 160, width: 260, height: 36 });
  assert.equal(findDraftLanding(document, "ses_1"), row);
  assert.equal(findDraftLanding(document, "ses_9"), toggle, "a chat with no row lands on the navigator control");
  covered.add(row);
  assert.equal(findDraftLanding(document, "ses_1"), toggle, "a covered row (the phone's chat over its navigator) is not a landing");
  covered.delete(row);
  (row as HTMLElement).getBoundingClientRect = () => ({ left: 8, top: 900, right: 268, bottom: 936, width: 260, height: 36, x: 8, y: 900, toJSON: () => ({}) }) as DOMRect;
  assert.equal(findDraftLanding(document, "ses_1"), toggle, "a row scrolled out of view is not a landing");
  covered.add(toggle);
  assert.equal(findDraftLanding(document, "ses_1"), null, "nothing on screen: no landing");
});

test("with motion reduced nothing flies: the spot is marked in place for one beat", async () => {
  const { window, document, spot } = page();
  const row = spot("ses_1", { left: 8, top: 120, width: 260, height: 36 });
  document.documentElement.dataset.reduceAnimations = "true";
  const previous = globalThis.document;
  (globalThis as { document?: Document }).document = document;
  try {
    const landed = await flyDraft({ x: 400, y: 600, rtl: false, line: "Check the migration" }, "ses_1", { doc: document });
    assert.equal(landed, row);
    assert.ok(row.hasAttribute(DRAFT_LANDED_ATTR), "the row shows the lit frame at once");
    assert.equal(document.querySelector(".draft-flight"), null, "no chip is made");
  } finally {
    (globalThis as { document?: Document }).document = previous;
    await window.happyDOM.abort();
  }
});

test("the composer says a held draft was kept at once and flies it beside the save", () => {
  const composer = read("components/Composer.tsx");
  const existing = composer.slice(composer.indexOf("if (parkAsDraft && target) {"), composer.indexOf("if (queueEdit) {", composer.indexOf("if (parkAsDraft && target) {")));
  assert.match(existing, /saveDraft\(target, keptText\);\s*announceDraftKept\(keptText, false\);/, "an open chat's words come with the local save");
  assert.match(existing, /flyDraft\(captureDraftTakeoff\(inputRef\.current\?\.element\(\), keptText\), target\)[\s\S]*saveDraftToServerNow\(target\)/,
    "its copy flies before the server answers, from where the text stands");
  assert.match(existing, /if \(saved\) return;\s*withdrawDraftKept\(\);\s*setUiError\(tr\("composer\.couldNotSaveDraft"\)\)/,
    "a refused save takes the words back and says so");
  const created = composer.slice(composer.indexOf("} else if (activeProjectId && parkAsDraft) {"), composer.indexOf("} else if (activeProjectId && firstPeopleMessage) {"));
  assert.ok(created.indexOf("announceDraftKept(") < created.indexOf("await createNewChat("), "a new chat's words do not wait for the chat");
  assert.match(created, /const takeoff = takeoffHere \? captureDraftTakeoff\(inputRef\.current\?\.element\(\), keptText\) : null;\s*sentHold\.consume\(\);/,
    "a new chat's takeoff is read before the composer lets go of the text");
  assert.match(created, /void flyDraft\(takeoff, created, \{ waitForRow: true \}\)/, "and waits a few frames for the new row");
  assert.doesNotMatch(created, /await landed/, "nothing waits for the landing");
  assert.match(created, /offerDraftChat\(created\);/, "the way to the new chat joins the words once it exists");
  assert.match(created, /\.catch\(\(error\) => \{\s*withdrawDraftKept\(\);/, "a failed create takes the words back");
  assert.doesNotMatch(composer, /announce\(tr\("composer\.savedAsDraft"\)\)/, "the notification is the one announcement");
  assert.match(composer, /actions: \[\{ label: tr\("composer\.openDraft"\), primary: true, run: \(\) => focusSession\(sessionId\) \}\]/,
    "a new chat's draft can be opened from the words");
});

test("navigator rows and the controls that open the navigator are landing spots", () => {
  assert.match(read("components/sidebar/SessionList.tsx"), /data-draft-landing=\{s\.id\}/);
  assert.match(read("components/mobile/MobileNavigator.tsx"), /data-draft-landing=\{session\.id\}/);
  assert.match(read("components/Header.tsx"), /className="header-drawer-btn"\s*data-draft-landing="navigator"/);
  assert.match(read("components/mobile/MobileSessionHeader.tsx"), /label=\{tr\("mobile\.island\.openNavigation"\)\}[^>]*data-draft-landing="navigator"/);
  // The phone's menu button is its island's full height, so the landing wash
  // fills the island instead of a 36px plate with bands above and below.
  assert.match(read("styles.css"), /\.mobile-float-navigation button, \.mobile-float-actions button \{ width: var\(--tap\); height: auto; align-self: stretch;/);
});

test("the ring sweeps with a clip-path every engine animates, and reduced motion draws it whole", () => {
  const styles = read("styles.css");
  assert.doesNotMatch(styles, /@property --send-hold-turn/, "no registered custom property drives the ring");
  assert.doesNotMatch(styles, /--send-hold-turn/);
  const wind = /@keyframes send-hold-wind \{([\s\S]*?)\n\}/.exec(styles)?.[1] ?? "";
  const stops = wind.match(/clip-path: polygon\(([^)]*)\)/g) ?? [];
  assert.equal(stops.length, 6, "six stops: the start and the four corners and the close");
  for (const stop of stops) assert.equal(stop.split(",").length, 7, "every stop has the same seven points, so it interpolates");
  assert.match(styles, /@media \(prefers-reduced-motion: reduce\) \{\s*\[data-send-hold\] > \.send-hold-ring \{ animation: none; clip-path: none; \}/);
  assert.match(styles, /\[data-send-hold\] > \.send-hold-ring \{ animation: none; clip-path: none; \}\n:is\(html\[data-reduce-animations="true"\]/);
  // The landing's lit frame is the same with motion and without.
  assert.match(styles, /@keyframes draft-landed-pill \{\s*0%, 45% \{\s*opacity: 1;\s*background-color: var\(--accent-wash\);\s*box-shadow: inset 0 0 0 1px var\(--accent-line\);/);
  assert.match(styles, /\.mobile-nav-session-row\[data-draft-landed\]\)::before \{\s*opacity: 1;\s*background-image: linear-gradient\(var\(--accent-wash\), var\(--accent-wash\)\);\s*box-shadow: inset 0 0 0 1px var\(--accent-line\);/);
});
