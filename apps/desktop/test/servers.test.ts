import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SERVERS_STATE,
  isThisComputersServer,
  joinInput,
  markMigrated,
  normalizeServerAddress,
  forgetServerKey,
  normalizeServersState,
  readServersStateSync,
  pendingMigrations,
  rememberAddress,
  sameTarget,
  startupPlan,
  writeServersState,
} from "../src/servers.ts";

test("an install with no choice yet runs its own server, as it always did", () => {
  assert.deepEqual(startupPlan(DEFAULT_SERVERS_STATE), { bootLocal: true, open: "local" });
  assert.deepEqual(normalizeServersState(undefined), DEFAULT_SERVERS_STATE);
  assert.deepEqual(normalizeServersState("nonsense"), DEFAULT_SERVERS_STATE);
  assert.deepEqual(readServersStateSync("/nonexistent/servers.json"), DEFAULT_SERVERS_STATE);
});

test("someone who only connects boots no server of their own", () => {
  const plan = startupPlan({ ...DEFAULT_SERVERS_STATE, active: { kind: "link", id: "abc" }, runLocalServer: false });
  assert.deepEqual(plan, { bootLocal: false, open: "server-list", connect: "abc" });
  assert.deepEqual(
    startupPlan({ ...DEFAULT_SERVERS_STATE, active: { kind: "address", url: "https://a.example" }, runLocalServer: false }),
    { bootLocal: false, open: "address" },
  );
});

test("a window on another server leaves this computer's agents running", () => {
  assert.equal(startupPlan({ ...DEFAULT_SERVERS_STATE, active: { kind: "link", id: "abc" } }).bootLocal, true);
});

test("a computer that runs its own server opens it, even when the window last sat on another one", () => {
  assert.deepEqual(startupPlan({ ...DEFAULT_SERVERS_STATE, active: { kind: "link", id: "abc" } }), { bootLocal: true, open: "local" });
  assert.deepEqual(
    startupPlan({ ...DEFAULT_SERVERS_STATE, active: { kind: "address", url: "https://a.example" } }),
    { bootLocal: true, open: "local" },
  );
});

test("the local server turned off while on screen waits for a choice", () => {
  assert.deepEqual(startupPlan({ ...DEFAULT_SERVERS_STATE, runLocalServer: false }), { bootLocal: false, open: "server-list" });
});

test("a server address is reduced to an origin", () => {
  assert.equal(normalizeServerAddress("polyth.example.com"), "https://polyth.example.com");
  assert.equal(normalizeServerAddress(" https://polyth.example.com/p/a?x=1#y "), "https://polyth.example.com");
  assert.equal(normalizeServerAddress("http://192.168.1.10:4400/"), "http://192.168.1.10:4400");
  for (const bad of ["", "   ", "ftp://a.example", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@a.example", 7, null, `https://${"a".repeat(3000)}`]) {
    assert.throws(() => normalizeServerAddress(bad), { code: "invalid-address" }, String(bad));
  }
});

test("a damaged file keeps what is still good", () => {
  const state = normalizeServersState({
    active: { kind: "link", id: "../../etc" },
    runLocalServer: "yes",
    linkPorts: { abc: 41234, "../x": 1, def: 99_999, ghi: "1" },
    addresses: [
      { url: "https://a.example/p", lastUsedAt: 5 },
      { url: "https://a.example", lastUsedAt: 6 },
      { url: "ftp://b.example" },
      "nonsense",
      { url: "b.example" },
    ],
    microphoneServers: ["link:abc", "other:x", 7],
    clipboardServers: ["address:https://a.example", "../x", null],
    zoneServers: ["link:abc", "local", "link:abc", {}],
    foldedZones: ["local", "address:https://a.example", "elsewhere"],
    spaceMigrated: ["address:https://a.example", "link:abc", "bogus", 4],
  });
  assert.deepEqual(state, {
    active: { kind: "local" },
    runLocalServer: true,
    linkPorts: { abc: 41234 },
    addresses: [{ url: "https://a.example", lastUsedAt: 5 }, { url: "https://b.example", lastUsedAt: 0 }],
    microphoneServers: ["link:abc"],
    clipboardServers: ["address:https://a.example"],
    zoneServers: ["link:abc"],
    foldedZones: ["local", "address:https://a.example"],
    spaceMigrated: ["address:https://a.example", "link:abc"],
  });
});

test("an older servers.json without the migration field still loads, with nothing handled", () => {
  const state = normalizeServersState({ active: { kind: "local" }, runLocalServer: true, addresses: [{ url: "https://a.example", lastUsedAt: 1 }] });
  assert.deepEqual(state.spaceMigrated, []);
  assert.deepEqual(state.addresses, [{ url: "https://a.example", lastUsedAt: 1 }]);
});

test("saved servers still to migrate are listed by name, kind and address only, until each is handled", () => {
  const links = [{ id: "abc", label: "Studio Mac" }, { id: "def", label: "" }];
  const state = {
    ...DEFAULT_SERVERS_STATE,
    linkPorts: { abc: 41234 },
    addresses: [{ url: "https://a.example", lastUsedAt: 1 }],
  };
  const pending = pendingMigrations(state, links);
  assert.deepEqual(pending, [
    { key: "link:abc", kind: "link", label: "Studio Mac" },
    { key: "link:def", kind: "link", label: "Polyth" },
    { key: "address:https://a.example", kind: "address", label: "a.example", url: "https://a.example" },
  ]);
  assert.doesNotMatch(JSON.stringify(pending), /41234|linkPorts/, "no proxy port leaves the main process");
  let next = markMigrated(state, "link:abc");
  next = markMigrated(markMigrated(next, "link:def"), "address:https://a.example");
  assert.deepEqual(pendingMigrations(next, links), [], "the notice is gone once every entry is handled");
  assert.equal(markMigrated(next, "link:abc"), next);
  assert.deepEqual(pendingMigrations({ ...state, runLocalServer: false }, links), [], "connect-only computers keep window mode: nothing to migrate");
});

test("an address opened on purpose counts as handled, and forgetting clears the mark", () => {
  const opened = rememberAddress(DEFAULT_SERVERS_STATE, "https://a.example", 5);
  assert.deepEqual(pendingMigrations(opened, []), []);
  assert.deepEqual(opened.spaceMigrated, ["address:https://a.example"]);
  assert.deepEqual(forgetServerKey(opened, "address:https://a.example").spaceMigrated, []);
});

test("the join dialog is prefilled only with an https address or a pairing link", () => {
  assert.equal(joinInput("https://team.example.com/p/x?y=1"), "https://team.example.com");
  assert.equal(joinInput("  https://team.example.com:8443  "), "https://team.example.com:8443");
  assert.equal(joinInput("polyth://pair?v=1&t=abc_DEF-123"), "polyth://pair?v=1&t=abc_DEF-123");
  for (const bad of ["http://team.example.com", "team.example.com", "javascript:alert(1)", "file:///etc/passwd",
    "https://user:pw@team.example.com", "polyth://pair?v=1&t=a b", "", "x".repeat(3000), 7, null, undefined]) {
    assert.equal(joinInput(bad), null, String(bad));
  }
});

test("the list keeps the newest addresses first, without duplicates", () => {
  let state = DEFAULT_SERVERS_STATE;
  for (let index = 0; index < 12; index += 1) state = rememberAddress(state, `https://s${index}.example`, index);
  state = rememberAddress(state, "https://s10.example", 100);
  assert.equal(state.addresses[0]?.url, "https://s10.example");
  // Every saved server is a zone in the navigator, so a dozen all stay.
  assert.equal(state.addresses.length, 12);
  assert.equal(new Set(state.addresses.map((address) => address.url)).size, 12);
  // The file is still bounded, far above what anyone saves by hand.
  for (let index = 12; index < 90; index += 1) state = rememberAddress(state, `https://s${index}.example`, index);
  assert.equal(state.addresses.length, 64);
  assert.equal(state.addresses[0]?.url, "https://s89.example");
});

test("targets compare by which server they are", () => {
  assert.equal(sameTarget({ kind: "local" }, { kind: "local" }), true);
  assert.equal(sameTarget({ kind: "link", id: "a" }, { kind: "link", id: "a" }), true);
  assert.equal(sameTarget({ kind: "link", id: "a" }, { kind: "link", id: "b" }), false);
  assert.equal(sameTarget({ kind: "address", url: "https://a" }, { kind: "address", url: "https://b" }), false);
  assert.equal(sameTarget({ kind: "local" }, { kind: "link", id: "a" }), false);
});

test("the file round-trips, private to this user, and an older build's missing file is fine", async () => {
  const dir = await mkdtemp(join(tmpdir(), "polyth-servers-"));
  try {
    const path = join(dir, "nested", "servers.json");
    const state = { ...DEFAULT_SERVERS_STATE, active: { kind: "link" as const, id: "abc" }, runLocalServer: false, linkPorts: { abc: 41234 } };
    await writeServersState(path, state);
    assert.deepEqual(readServersStateSync(path), state);
    if (process.platform !== "win32") assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).linkPorts, { abc: 41234 });
    await writeFile(path, "{ broken");
    assert.deepEqual(readServersStateSync(path), DEFAULT_SERVERS_STATE);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("this computer's own server is recognised under any loopback name", () => {
  const local = "http://127.0.0.1:4400";
  assert.equal(isThisComputersServer("http://localhost:4400", local), true);
  assert.equal(isThisComputersServer("http://127.0.0.1:4400", local), true);
  assert.equal(isThisComputersServer("http://[::1]:4400", local), true);
  assert.equal(isThisComputersServer("http://localhost:8080", local), false);
  assert.equal(isThisComputersServer("https://localhost:4400", local), false);
  assert.equal(isThisComputersServer("http://polyth.example.com:4400", local), false);
  assert.equal(isThisComputersServer("http://localhost:4400", ""), false);
});
