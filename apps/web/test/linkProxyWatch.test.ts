// A page served by a local Link proxy leaves for the connection hub only when
// that proxy is gone, never because the tunnel behind it is reconnecting.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createLinkProxyWatch,
  PROXY_DOWN_MS,
  PROXY_RECHECK_MS,
  PROXY_SILENT_MS,
  type ProxyProbeResult,
} from "../src/linkProxyWatch.ts";

const T0 = 1_797_700_000_000;

function fixture(first: ProxyProbeResult = "ok") {
  let now = T0;
  let nextId = 1;
  let answer = first;
  let probes = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const lost: string[] = [];
  const watch = createLinkProxyWatch({
    visible: true,
    now: () => now,
    setTimer: (run, ms) => { timers.set(nextId, { at: now + ms, run }); return nextId++; },
    clearTimer: (handle) => { if (typeof handle === "number") timers.delete(handle); },
    probe: async () => { probes += 1; return answer; },
    lost: (cause) => { lost.push(cause); },
  });
  const settle = async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); };
  /** Run the timers that fall due in the next `ms`, each at its own time. */
  const advance = async (ms: number) => {
    const until = now + ms;
    await settle();
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      // A timer that fell due while the page was frozen runs late, not in the past.
      now = Math.max(now, due[1].at);
      due[1].run();
      await settle();
    }
    now = until;
  };
  /** The page did not run for `ms`: the clock moves, due timers run only after. */
  const freeze = (ms: number) => { now += ms; };
  return {
    watch, lost, advance, freeze, settle,
    answers: (next: ProxyProbeResult) => { answer = next; },
    probes: () => probes,
    pending: () => timers.size,
  };
}

test("a proxy that refuses on the return and answers a moment later keeps the page", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_RECHECK_MS - 1);
  assert.equal(page.probes(), 1);
  page.answers("ok");
  await page.advance(PROXY_SILENT_MS * 2);
  assert.deepEqual(page.lost, []);
  // An answer ends the checking until the connection reports trouble again.
  assert.equal(page.probes(), 2);
  assert.equal(page.pending(), 0);
});

test("a proxy that stays refused is lost once the native recovery had its time", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_DOWN_MS - 1);
  assert.deepEqual(page.lost, []);
  await page.advance(PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, ["proxy-down"]);
  // The page is leaving: nothing is checked or reported twice.
  const probes = page.probes();
  page.watch.status("reconnecting");
  await page.advance(PROXY_SILENT_MS);
  assert.equal(page.probes(), probes);
  assert.deepEqual(page.lost, ["proxy-down"]);
});

test("a failure from before the page left the screen does not count after the return", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_RECHECK_MS * 2);
  page.watch.visibility(false);
  page.freeze(60 * 60_000);
  page.watch.visibility(true);
  // The listener iOS reclaimed is still being rebound: one more refusal.
  await page.advance(PROXY_RECHECK_MS - 1);
  assert.deepEqual(page.lost, []);
  page.answers("ok");
  await page.advance(PROXY_SILENT_MS);
  assert.deepEqual(page.lost, []);
});

test("a page frozen without a visibility change starts its count again", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_RECHECK_MS * 2);
  // The timers did not run for an hour; the next failure is the first of a
  // new run, not the end of an hour-long one.
  page.freeze(60 * 60_000);
  await page.advance(PROXY_DOWN_MS - PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, []);
  await page.advance(PROXY_RECHECK_MS * 3);
  assert.deepEqual(page.lost, ["proxy-down"]);
});

test("requests that wait behind a reconnecting tunnel are not a dead proxy", async () => {
  const page = fixture("timeout");
  page.watch.status("reconnecting");
  // Longer than the proxy holds a request for its tunnel.
  await page.advance(PROXY_SILENT_MS - PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, []);
  assert.ok(page.probes() > 5);
  page.answers("ok");
  await page.advance(PROXY_SILENT_MS);
  assert.deepEqual(page.lost, []);
});

test("a proxy silent for longer than it can hold a request is lost", async () => {
  const page = fixture("timeout");
  page.watch.status("reconnecting");
  await page.advance(PROXY_SILENT_MS + PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, ["proxy-silent"]);
});

test("a timeout between refusals starts the refused span again", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_DOWN_MS - PROXY_RECHECK_MS);
  page.answers("timeout");
  await page.advance(PROXY_RECHECK_MS);
  page.answers("down");
  await page.advance(PROXY_DOWN_MS - PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, []);
  await page.advance(PROXY_RECHECK_MS * 2);
  assert.deepEqual(page.lost, ["proxy-down"]);
});

test("a connection that came back clears what was counted", async () => {
  const page = fixture("down");
  page.watch.status("reconnecting");
  await page.advance(PROXY_DOWN_MS - PROXY_RECHECK_MS);
  page.watch.status("connected");
  assert.equal(page.pending(), 0);
  page.watch.status("reconnecting");
  await page.advance(PROXY_DOWN_MS - PROXY_RECHECK_MS);
  assert.deepEqual(page.lost, []);
});

test("a page off screen or not reconnecting is never checked", async () => {
  const page = fixture("down");
  page.watch.status("connecting");
  await page.advance(PROXY_SILENT_MS);
  assert.equal(page.probes(), 0);
  page.watch.visibility(false);
  page.watch.status("reconnecting");
  await page.advance(PROXY_SILENT_MS * 2);
  assert.equal(page.probes(), 0);
  assert.deepEqual(page.lost, []);
});
