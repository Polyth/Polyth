import test from "node:test";
import assert from "node:assert/strict";
import {
  askForPrestartedLaunch,
  EARLY_OPEN_STALL_MS,
  openLastServerEarly,
  opensLastServerUnasked,
} from "../src/earlyOpen.ts";
import type { ProxyLaunch } from "../src/polythLink.ts";
import type { MobileLaunch } from "../src/runtime.ts";

const plain: MobileLaunch = { kind: "connect", recent: [] };
const session: ProxyLaunch = {
  origin: "http://127.0.0.1:43117",
  bootstrapUrl: "http://127.0.0.1:43117/__polyth/bootstrap?nonce=abc",
  connectionId: "host-a",
};

function deps(prestarted: ProxyLaunch | undefined) {
  const navigated: string[] = [];
  const waited: number[] = [];
  return {
    navigated,
    waited,
    deps: {
      prestarted: Promise.resolve(prestarted),
      navigate: (url: string) => { navigated.push(url); },
      wait: async (ms: number) => { waited.push(ms); },
    },
  };
}

test("only a launch that asks for nothing opens the last server unasked", () => {
  assert.equal(opensLastServerUnasked(plain), true);
  const asked: MobileLaunch[] = [
    { kind: "navigating" },
    { ...plain, error: "offline" },
    { ...plain, selectServer: true },
    { ...plain, addServer: true },
    { ...plain, resume: true },
    { ...plain, switchTo: "host-b" },
    { ...plain, pendingPair: "polyth://pair?v=1&t=abc" },
    { ...plain, deepLinkPath: "/s/abc" },
    { ...plain, pendingPushOpen: { connectionId: "host-a", notificationId: "n1" } },
    { ...plain, preferred: { url: "http://192.168.0.2:4319", label: "LAN" } },
    { ...plain, recent: [{ url: "http://192.168.0.2:4319", label: "LAN" }] },
  ] as MobileLaunch[];
  for (const launch of asked) assert.equal(opensLastServerUnasked(launch), false, JSON.stringify(launch));
});

test("a plain launch goes straight to the session the native app opened", async () => {
  const run = deps(session);
  // The promise settles only when the navigation did not replace the page.
  assert.equal(await openLastServerEarly(plain, run.deps), false);
  assert.deepEqual(run.navigated, [session.bootstrapUrl]);
  assert.deepEqual(run.waited, [EARLY_OPEN_STALL_MS]);
});

test("without a native session the connection screen takes the launch at once", async () => {
  const run = deps(undefined);
  assert.equal(await openLastServerEarly(plain, run.deps), false);
  assert.deepEqual(run.navigated, []);
  assert.deepEqual(run.waited, []);
});

test("a launch that asks for something never leaves the connection screen early", async () => {
  const run = deps(session);
  assert.equal(await openLastServerEarly({ ...plain, selectServer: true }, run.deps), false);
  assert.deepEqual(run.navigated, []);
});

test("the early open only ever navigates to the app's own local proxy", async () => {
  const foreign: ProxyLaunch[] = [
    { ...session, bootstrapUrl: "https://example.com/__polyth/bootstrap?nonce=abc" },
    { ...session, bootstrapUrl: "http://127.0.0.1:9/__polyth/bootstrap?nonce=abc" },
    { ...session, origin: "https://example.com", bootstrapUrl: "https://example.com/__polyth/bootstrap" },
    { ...session, bootstrapUrl: "not a url" },
  ];
  for (const launch of foreign) {
    const run = deps(launch);
    assert.equal(await openLastServerEarly(plain, run.deps), false);
    assert.deepEqual(run.navigated, [], launch.bootstrapUrl);
  }
});

test("a server's own page does not ask for the launch session", async () => {
  assert.equal(await askForPrestartedLaunch("http://127.0.0.1:43117"), undefined);
  // Nor does anything that is not the native app.
  assert.equal(await askForPrestartedLaunch("capacitor://localhost"), undefined);
});
