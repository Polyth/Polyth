import assert from "node:assert/strict";
import test from "node:test";
import type { SpaceContext } from "@polyth/contracts";
import type { ImageModelOption } from "../src/models.ts";
import { imageGenerationRoutes } from "../src/routes.ts";
import { DEFAULT_IMAGE_SETTINGS, type ImageSettings } from "../src/settings.ts";
import { imageError } from "../src/errors.ts";

const base = { spaceSlug: "s", userId: "u", deployment: "local-trusted", storageDir: "/unused" } as const;
const model: ImageModelOption = { harnessId: "h", providerID: "p", modelID: "m", name: "M", providerName: "P" };
const other = { harnessId: "h", providerID: "p", modelID: "gone" };

function harness(models: ImageModelOption[] = [model]) {
  const states = new Map<string, { revision: number; settings: ImageSettings }>();
  const read = (space: SpaceContext) => states.get(space.spaceId) ?? { revision: 0, settings: { ...DEFAULT_IMAGE_SETTINGS } };
  const routes = imageGenerationRoutes({
    settings: {
      read,
      save(space, settings, expected) {
        const current = read(space);
        if (current.revision !== expected) throw imageError("conflict", "changed elsewhere");
        const next = { revision: current.revision + 1, settings };
        states.set(space.spaceId, next);
        return next;
      },
    },
    models: async () => models,
  });
  const call = async (method: string, spaceId: string, role: string, input?: unknown) => {
    const response: { status?: number; body?: any } = {};
    const handled = await routes({
      path: "/api/image-generation/settings", method,
      url: new URL("http://polyth.test/api/image-generation/settings"),
      space: { ...base, spaceId, role } as SpaceContext,
      body: async () => input ?? {},
      json: (status: number, body: unknown) => { response.status = status; response.body = body; },
    } as never);
    return { handled, ...response };
  };
  return { call, states };
}

test("member reads, member cannot write, admin writes", async () => {
  const { call } = harness();
  const read = await call("GET", "a", "member");
  assert.equal(read.status, 200);
  assert.equal(read.body.canEdit, false);
  assert.deepEqual(read.body.models, [model]);
  assert.equal(read.body.settings.enabled, false);
  const body = { settings: { enabled: true, model: { harnessId: "h", providerID: "p", modelID: "m" } }, expectedRevision: 0 };
  assert.equal((await call("PUT", "a", "member", body)).status, 403);
  const ok = await call("PUT", "a", "admin", body);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.revision, 1);
  assert.equal(ok.body.canEdit, true);
  assert.equal(ok.body.modelUnavailable, undefined);
});

test("stale revision is 409, enabled without a model is allowed", async () => {
  const { call } = harness();
  assert.equal((await call("PUT", "a", "owner", { settings: { enabled: true }, expectedRevision: 0 })).status, 200);
  const stale = await call("PUT", "a", "owner", { settings: { enabled: false }, expectedRevision: 0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.error, "conflict");
});

test("a model that is not eligible is rejected; bad input is 400", async () => {
  const { call } = harness();
  const refused = await call("PUT", "a", "admin", { settings: { enabled: true, model: other }, expectedRevision: 0 });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, "invalid-input");
  assert.equal((await call("PUT", "a", "admin", { settings: { enabled: "x" }, expectedRevision: 0 })).status, 400);
  assert.equal((await call("PUT", "a", "admin", { settings: { enabled: true }, expectedRevision: "0" })).status, 400);
});

test("a saved model that went away stays saved and is flagged; it can be kept when turning off", async () => {
  const { call, states } = harness();
  states.set("a", { revision: 4, settings: { enabled: true, model: other } });
  const read = await call("GET", "a", "member");
  assert.deepEqual(read.body.settings.model, other);
  assert.equal(read.body.modelUnavailable, true);
  const off = await call("PUT", "a", "admin", { settings: { enabled: false, model: other }, expectedRevision: 4 });
  assert.equal(off.status, 200);
});

test("a second Space never sees the first Space's settings", async () => {
  const { call } = harness();
  await call("PUT", "a", "admin", { settings: { enabled: true, model: { harnessId: "h", providerID: "p", modelID: "m" } }, expectedRevision: 0 });
  const read = await call("GET", "b", "admin");
  assert.deepEqual(read.body.settings, { enabled: false });
  assert.equal(read.body.revision, 0);
});

test("other paths and methods are not handled", async () => {
  const { call } = harness();
  assert.equal((await call("DELETE", "a", "admin")).handled, false);
});
