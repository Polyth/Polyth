import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

test("chat motion replaces positional timeline animation with event-driven entrances", () => {
  const controller = source("../src/chatMotion.ts");
  const css = source("../src/motion.css");

  assert.match(controller, /MutationObserver/);
  assert.match(controller, /\.composer-chat button\.send/);
  assert.match(controller, /pendingUserSendUntil/);
  assert.match(controller, /nearTimelineTail/);
  assert.match(controller, /element\.animate\(/);
  assert.match(css, /\.timeline > \.timeline-row-enter[^}]*animation: none !important/s);
});

test("chat motion is compositor-friendly and shorter on touch", () => {
  const controller = source("../src/chatMotion.ts");
  const css = source("../src/motion.css");

  assert.match(controller, /DESKTOP_DURATION_MS = 300/);
  assert.match(controller, /TOUCH_DURATION_MS = 260/);
  assert.match(controller, /translate3d/);
  assert.match(css, /@media \(max-width: 620px\), \(pointer: coarse\)/);
  assert.match(css, /--chat-motion-distance: 6px/);
  assert.doesNotMatch(css, /filter\s*:/);
  assert.doesNotMatch(css, /scale\s*\(/);
});

test("one spring moves the transcript and the sent prompt; one place positions the view", () => {
  // How they move is played in timelineLift.test.ts and chatMotionSend.test.ts,
  // where the view rests in timelineFollow.test.ts and timelineMotion.test.ts.
  const controller = source("../src/chatMotion.ts");
  const timeline = source("../src/components/Timeline.tsx");
  const css = source("../src/styles.css");

  assert.match(controller, /playTimelineLift\(\[\{ element, top \}\], undefined, \{ fadeFrom: SEND_FADE_FROM \}\)/);
  assert.doesNotMatch(controller, /SEND_LIFT_|playTransform/, "a send has no curve or length of its own");
  // Turn status reaches the engine through refs, so a status change never
  // re-subscribes the timeline's Resize/Mutation observers.
  assert.match(timeline, /const settleView = useCallback\(/);
  assert.match(timeline, /\}, \[sessionId, settleView, holdUnderTouch\]\);/);
  assert.doesNotMatch(timeline, /behavior: "smooth"/, "no native smooth scroll runs against the reader's own");
  assert.doesNotMatch(css, /\.timeline\.idle-tail/);
});

test("touch WebKit momentum keeps the finger's ownership until the scroll rests", () => {
  const timeline = source("../src/components/Timeline.tsx");
  assert.match(timeline, /const TOUCH_SCROLL_REST_MS = 150;/);
  // A gesture that scrolled only arms the rest timer when the finger lifts;
  // momentum scrolls re-arm it. A tap moved nothing and releases at once, so
  // its own layout change (a card answered under the finger) is followed. A
  // flick whose touches arrive before its first scroll event is no tap: the
  // finger's own way tells it apart.
  assert.match(timeline, /if \(!touchScrolled\.current && !flicked\) \{\s*touchActive\.current = false;/);
  assert.match(timeline, /Math\.abs\(lifted\.clientY - touchFrom\.current\) >= TOUCH_SLOP_PX;/);
  assert.match(timeline, /if \(touchActive\.current\) \{\s*touchScrolled\.current = true;\s*if \(touchRestTimer\.current !== null\) armTouchRest\(\);/);
  // The touched node can unmount mid-gesture: the document hears its end too.
  assert.match(timeline, /document\.addEventListener\("touchend", end, true\);/);
  assert.match(timeline, /const releaseTouch = useCallback\(\(\) => \{\s*touchRestTimer\.current = null;\s*touchActive\.current = false;/);
});

test("the live line swaps in place and honours the motion switch", () => {
  const controller = source("../src/chatMotion.ts");
  const css = source("../src/styles.css");
  const ticker = source("../src/activityTicker.ts");

  assert.doesNotMatch(controller, /activity-live/, "no live row gets its own entrance");
  assert.doesNotMatch(controller, /playActionRise|actionRiseTimeline|composerOrigin/,
    "actions never travel across transcript content from the composer");
  assert.match(ticker, /if \(timelineLiftMotionDisabled\(\)\) \{/);
  assert.match(css, /html\[data-reduce-animations="true"\] \.activity-ticker-line/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.activity-ticker-line \{ animation: none !important; \}/);
});

test("a burst of steps keeps one dwell per line and never queues behind the agent", () => {
  const timeline = source("../src/components/Timeline.tsx");
  const controller = source("../src/chatMotion.ts");
  const ticker = source("../src/activityTicker.ts");
  const dwell = Number(/ACTIVITY_TICKER_DWELL_MS = ([\d_]+)/.exec(ticker)?.[1]?.replaceAll("_", ""));
  const entrance = Number(/DESKTOP_DURATION_MS = (\d+)/.exec(controller)?.[1]);

  // A line must outlast its own entrance, or a burst reads as flicker.
  assert.ok(dwell > entrance, `${dwell}ms dwell must exceed the ${entrance}ms entrance`);
  // No backlog: the line skips to the newest step, and no row waits for one.
  assert.doesNotMatch(timeline, /ACTION_SHOW_MS|ACTION_BACKLOG_MS|deferredRowIds|presentedActivityKey/);
  // An arriving action announces what it is; its output stays one tap away.
  assert.doesNotMatch(timeline, /defaultOpen=\{live\}/);
});

test("live activity stays inside its block: no row is added, removed or overlaid per step", () => {
  const controller = source("../src/chatMotion.ts");
  const css = source("../src/styles.css");
  const timeline = source("../src/components/Timeline.tsx");

  assert.doesNotMatch(timeline, /activity-live-stage|createPortal\(stage|activity-live-layer|onStageChange/);
  assert.match(timeline, /ticking=\{turnWorking && r\.id === renderedCurrentActivityId && r\.id === latestRowId\}/);
  assert.match(timeline, /copy=\{<ActivityTicker ticker=\{ticker\} render=\{renderLine\} \/>\}/);
  // What describes the line follows the words on screen, not the newest event.
  assert.match(timeline, /const ticker = useTickerKey\(target\?\.id \?\? "summary"\);/);
  // A block that is open on its only step still shows that step's Stop on the line (81c39b6f8).
  assert.match(timeline, /const stopCandidate = shownTool && shownTool\.status === "running" && \(!open \|\| soleTool !== undefined\)/);
  assert.match(controller, /TOP_LEVEL_TIMELINE_ROW_SELECTOR = "[^"]*\.activity-group/);
  assert.match(controller, /TOP_LEVEL_TIMELINE_ROW_SELECTOR = "[^"]*\.pkg-harnesses-switch-marker/);
  assert.doesNotMatch(controller, /activity-merge-claimed/);
  const groupRule = /\n\.activity-group \{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.doesNotMatch(groupRule, /background|box-shadow|border:/, "the block is no card");
  assert.doesNotMatch(css, /\n\.activity-live \{|\.activity-live-layer|\.activity-live-stage/);
});

test("new-chat and conversation surfaces share the same motion profile", () => {
  const css = source("../src/motion.css");
  assert.match(css, /\.stage-new \.hero-body/);
  assert.match(css, /\.stage-new \.hero-dock/);
  assert.match(css, /\.focus-conversation > \.conversation-composer-dock \{\s*animation: chat-fade-in/);
  // The transcript's arrival has one owner, the host session reveal
  // (sessionLoad.css); a mount fade here would race it on a cold open.
  assert.doesNotMatch(css, /\.focus-conversation > \.timeline-wrap,/);
});

test("rows landing with a session reveal get no per-row entrance", () => {
  const controller = source("../src/chatMotion.ts");
  assert.match(controller, /document\.documentElement\.dataset\.sessionReveal === "active"/);
  assert.match(controller, /const suppressNavigationBatch = navigationBatch \|\| sessionRevealActive\(\);/);
  assert.match(controller, /animateAddedNode\(node, suppressNavigationBatch, handover, dockHandover\)/);
});
