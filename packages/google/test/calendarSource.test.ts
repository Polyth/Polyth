import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import {
  bindPackageServices,
  createServerServiceRegistry,
  serverServiceKey,
  SERVER_CALENDAR_SOURCES,
  SPACE_SECURE_SAFE,
  type CalendarSource,
  type ServerPackageHost,
} from "@polyth/plugins";
import type { GoogleAccountDto, GoogleConnector } from "../src/accounts.ts";
import { createGoogleCalendarSource } from "../src/calendarSource.ts";
import { createGoogleClient, GoogleError } from "../src/http.ts";
import registerPackage from "../src/serverEntry.ts";
import { people, spaces } from "./fakeGoogle.ts";

const ME = { userId: "usr_1", spaceId: "spc_a" };
const MIN = "2026-10-06T00:00:00Z";
const MAX = "2026-10-08T00:00:00Z";

const dto = (id: string, extra: Partial<GoogleAccountDto> = {}): GoogleAccountDto => ({
  id, email: `${id}@example.com`, status: "connected", capabilities: ["calendar.read"], scopes: [], connectedAt: 0, updatedAt: 0, enabled: true, ...extra,
});

type Routes = Record<string, (url: URL) => { status?: number; body?: unknown } | Error>;

/** A connector whose personal accounts are `own` and whose Google answers by URL. */
function setup(own: GoogleAccountDto[], routes: Routes = {}, extra: { clientError?: Error } = {}) {
  const urls: URL[] = [];
  const fetch = async (input: string): Promise<Response> => {
    const url = new URL(input);
    urls.push(url);
    const key = url.pathname.endsWith("/calendarList") ? "list" : decodeURIComponent(url.pathname.split("/")[4] ?? "");
    const out = routes[key]?.(url) ?? { status: 404, body: {} };
    if (out instanceof Error) throw out;
    return new Response(JSON.stringify(out.body ?? {}), { status: out.status ?? 200 });
  };
  const connector = {
    listAccounts: (spaceId: string, owner: { kind: string; userId?: string }) => {
      if (owner.kind !== "person" || owner.userId !== "usr_1" || spaceId !== "spc_a") return [];
      return own;
    },
    client: () => {
      if (extra.clientError) throw extra.clientError;
      return createGoogleClient({ tokens: { accessToken: async () => "tok" }, fetch: fetch as never, sleep: async () => {} });
    },
  } as unknown as GoogleConnector;
  return { source: createGoogleCalendarSource(connector), urls };
}

const calendars = (...items: Array<Record<string, unknown>>) => () => ({ body: { items } });
const timed = (id: string, start: string, extra: Record<string, unknown> = {}) => ({
  id, status: "confirmed", summary: id, start: { dateTime: start }, end: { dateTime: "2026-10-07T23:00:00Z" }, ...extra,
});
const rejectsWith = (promise: Promise<unknown>, code: string) => assert.rejects(promise, (error: { code?: string; message: string }) => {
  assert.equal(error.code, code);
  assert.doesNotMatch(error.message, /@|example\.com|tok/);
  return true;
});

test("accounts: only the person's own enabled accounts with calendar.read", async () => {
  const { source } = setup([
    dto("gA"),
    dto("gOff", { enabled: false }),
    dto("gMail", { capabilities: ["gmail.read"] }),
  ]);
  assert.deepEqual(await source.accounts(ME), [{ id: "gA", label: "gA@example.com" }]);
  assert.deepEqual(await source.accounts({ userId: "usr_9", spaceId: "spc_a" }), []);
  assert.deepEqual(await source.accounts({ userId: "usr_1", spaceId: "spc_z" }), []);
});

test("accounts never asks for a Space service account", async () => {
  const kinds: string[] = [];
  const connector = { listAccounts: (_s: string, owner: { kind: string }) => { kinds.push(owner.kind); return owner.kind === "space" ? [dto("svc")] : []; } } as unknown as GoogleConnector;
  assert.deepEqual(await createGoogleCalendarSource(connector).accounts(ME), []);
  assert.deepEqual(kinds, ["person"]);
});

test("a foreign or unknown account id is the same not-found", async () => {
  const { source } = setup([dto("gA")]);
  for (const accountId of ["gForeign", "nope"]) {
    await assert.rejects(source.listEvents(ME, { accountId, timeMin: MIN, timeMax: MAX }), (error: { code?: string; message: string }) => {
      assert.equal(error.code, "not-found");
      assert.equal(error.message, "That calendar account is not available.");
      return true;
    });
  }
});

test("window validation", async () => {
  const { source } = setup([dto("gA")]);
  const bad = (timeMin: string, timeMax: string) => rejectsWith(source.listEvents(ME, { accountId: "gA", timeMin, timeMax }), "invalid-input");
  await bad("yesterday", MAX);
  await bad("2026-10-06", MAX);
  await bad("2026-10-06T00:00:00", MAX);
  await bad(MAX, MIN);
  await bad(MIN, MIN);
  await bad("2026-10-01T00:00:00Z", "2026-12-03T00:00:01Z");
});

test("maps timed, all-day, transparent, tentative; leaves out cancelled and declined", async () => {
  const { source } = setup([dto("gA")], {
    list: calendars({ id: "primary-id", primary: true, selected: true, timeZone: "Europe/Kyiv" }),
    "primary-id": () => ({ body: { items: [
      timed("timed", "2026-10-06T09:00:00+03:00"),
      { id: "day", summary: "Holiday", start: { date: "2026-10-07" }, end: { date: "2026-10-08" } },
      timed("free", "2026-10-06T10:00:00Z", { transparency: "transparent" }),
      timed("maybe", "2026-10-06T11:00:00Z", { status: "tentative" }),
      timed("pending", "2026-10-06T12:00:00Z", { attendees: [{ email: "x@y.z", self: true, responseStatus: "needsAction" }] }),
      timed("accepted", "2026-10-06T13:00:00Z", { attendees: [{ email: "x@y.z", self: true, responseStatus: "accepted" }] }),
      timed("declined", "2026-10-06T14:00:00Z", { attendees: [{ email: "x@y.z", self: true, responseStatus: "declined" }] }),
      timed("gone", "2026-10-06T15:00:00Z", { status: "cancelled" }),
      { id: "secret", start: { dateTime: "2026-10-06T16:00:00Z" }, end: { dateTime: "2026-10-06T17:00:00Z" } },
    ] } }),
  });
  const out = await source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX });
  assert.equal(out.timeZone, "Europe/Kyiv");
  assert.equal(out.complete, true);
  assert.deepEqual(out.events.map((e) => e.id), ["timed", "free", "maybe", "pending", "accepted", "secret", "day"]);
  const byId = Object.fromEntries(out.events.map((e) => [e.id, e]));
  assert.deepEqual(byId.timed, { id: "timed", calendarId: "primary-id", title: "timed", start: "2026-10-06T06:00:00.000Z", end: "2026-10-07T23:00:00.000Z", allDay: false, status: "confirmed", busy: true });
  assert.deepEqual(byId.day, { id: "day", calendarId: "primary-id", title: "Holiday", start: "2026-10-07", end: "2026-10-08", allDay: true, status: "confirmed", busy: true });
  assert.equal(byId.free!.busy, false);
  assert.equal(byId.maybe!.status, "tentative");
  assert.equal(byId.pending!.status, "tentative");
  assert.equal(byId.accepted!.status, "confirmed");
  assert.equal(byId.secret!.title, "");
});

test("merges calendars by start then id; hidden calendars are skipped, primary read first", async () => {
  const { source, urls } = setup([dto("gA")], {
    list: calendars(
      { id: "work", selected: true },
      { id: "hidden", selected: false },
      { id: "me", primary: true, selected: true },
    ),
    me: () => ({ body: { items: [timed("b", "2026-10-06T09:00:00Z"), timed("z", "2026-10-06T08:00:00Z")] } }),
    work: () => ({ body: { items: [timed("a", "2026-10-06T09:00:00Z"), timed("c", "2026-10-06T07:00:00Z")] } }),
  });
  const out = await source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX });
  assert.deepEqual(out.events.map((e) => e.id), ["c", "z", "a", "b"]);
  const read = urls.filter((u) => u.pathname.includes("/events")).map((u) => decodeURIComponent(u.pathname.split("/")[4]!));
  assert.deepEqual(read, ["me", "work"]);
  assert.equal(urls.find((u) => u.pathname.includes("/events"))!.searchParams.get("maxResults"), "250");
});

test("caps set complete=false: a page cut and more than 12 calendars", async () => {
  const cut = setup([dto("gA")], {
    list: calendars({ id: "me", primary: true, selected: true }),
    me: () => ({ body: { items: [timed("a", "2026-10-06T09:00:00Z")], nextPageToken: "more" } }),
  });
  assert.equal((await cut.source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX })).complete, false);

  const ids = Array.from({ length: 13 }, (_, i) => `c${i}`);
  const many = setup([dto("gA")], {
    list: calendars(...ids.map((id) => ({ id, selected: true }))),
    ...Object.fromEntries(ids.map((id) => [id, () => ({ body: { items: [] } })])),
  });
  const out = await many.source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX });
  assert.equal(out.complete, false);
  assert.equal(many.urls.filter((u) => u.pathname.includes("/events")).length, 12);
});

test("one failing calendar among two keeps the rest, incomplete; all failing is unavailable", async () => {
  const routes: Routes = {
    list: calendars({ id: "ok", primary: true, selected: true }, { id: "bad", selected: true }),
    ok: () => ({ body: { items: [timed("a", "2026-10-06T09:00:00Z")] } }),
    bad: () => ({ status: 500, body: { error: { message: "boom ada@example.com" } } }),
  };
  const partial = await setup([dto("gA")], routes).source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX });
  assert.deepEqual(partial.events.map((e) => e.id), ["a"]);
  assert.equal(partial.complete, false);
  await rejectsWith(setup([dto("gA")], { ...routes, ok: routes.bad! }).source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX }), "unavailable");
});

test("a revoked grant, a 403 and a network failure are unavailable without the address", async () => {
  const revoked = setup([dto("gA")], {}, { clientError: new GoogleError("authorization-revoked", "Access for ada@example.com was revoked.") });
  await rejectsWith(revoked.source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX }), "unavailable");
  const denied = setup([dto("gA")], { list: () => ({ status: 403, body: { error: { message: "no ada@example.com" } } }) });
  await rejectsWith(denied.source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX }), "unavailable");
  const offline = setup([dto("gA")], { list: () => new Error("connect ECONNREFUSED ada@example.com") });
  await rejectsWith(offline.source.listEvents(ME, { accountId: "gA", timeMin: MIN, timeMax: MAX }), "unavailable");
});

function boot(registry: "present" | "absent") {
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), createCapabilityContributionRegistry());
  const tenancy = spaces();
  services.provide(SPACE_SECURE_SAFE, { forSpaceId: (id: string) => tenancy.vault(id), forSpace: () => undefined } as never);
  const registered = new Map<string, CalendarSource>();
  if (registry === "present") {
    services.provide(SERVER_CALENDAR_SOURCES, {
      register: (source: CalendarSource) => { registered.set(source.id, source); return { dispose: () => { registered.delete(source.id); } }; },
      list: () => [...registered.values()],
      get: (id: string) => registered.get(id),
    });
  }
  const host = {
    pluginId: "google",
    services: bindPackageServices(services, "google"),
    spaceStorage: (ctx: { spaceId: string }) => tenancy.storage(ctx.spaceId),
    systemSpaceContext: (spaceId: string) => ({ spaceId }),
    people: people({ spc_a: ["usr_1"] }),
  } as unknown as ServerPackageHost;
  return { value: registerPackage(host), registered };
}

test("the source is registered on enable and disposed on disable", async () => {
  const { value, registered } = boot("present");
  await value.onEnable!();
  assert.equal(registered.get("google")?.label, "Google Calendar");
  assert.deepEqual(await registered.get("google")!.accounts(ME), []);
  await value.onDisable!();
  assert.equal(registered.size, 0);
});

test("an older host without the registry still enables", async () => {
  const { value } = boot("absent");
  await value.onEnable!();
  await value.onDisable!();
});
