// Short values: saved like any other, redacted only where they stand alone, and
// marked for the people who can replace them. Values are synthetic.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RouteHandler, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import { createSecureSafeService } from "../src/index.ts";
import { createCredentialVaultListAgentTool } from "../src/agentTool.ts";
import { secureSafeRoutes } from "../src/serverEntry.ts";

/** A store that already holds two short values and a long one. */
function shortVault(t: test.TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "polyth-vault-short-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  mkdirSync(dataDir, { recursive: true });
  const row = (id: string, handle: string) => ({
    id, handle, label: handle, purpose: "", kind: "token", scope: "global", revision: 1, createdAt: 1, updatedAt: 1,
  });
  writeFileSync(join(dataDir, "secure-safe.json"), JSON.stringify([row("old", "OLD"), row("pin", "PIN"), row("long", "LONG")]));
  writeFileSync(join(dataDir, "secure-safe-secrets.json"), JSON.stringify({ old: "42", pin: "7391", long: "long-value" }));
  return { dataDir, vault: createSecureSafeService({ dataDir, localOnly: true }) };
}

async function get(handler: RouteHandler, path: string, role: string) {
  let payload: unknown;
  await handler({
    path, method: "GET", body: async () => ({}), json: (_status: number, value: unknown) => { payload = value; },
    space: { spaceId: "spc_x", userId: "alice", role } as SpaceContext,
  } as unknown as Parameters<RouteHandler>[0]);
  return payload as Array<{ id: string; valueTooShort?: boolean }>;
}

test("the Vault redacts a short value only where it stands alone", (t) => {
  const { vault } = shortVault(t);
  assert.equal(vault.redact!("1420 рядків"), "1420 рядків");
  assert.equal(vault.redact!("код 42."), "код [redacted].");
  assert.equal(vault.redact!("xlong-valuey"), "x[redacted]y");
});

test("a value of any length is saved; a blank one is not", async (t) => {
  const { vault } = shortVault(t);
  const value = (ref: string) => vault.resolveExecutionEnv!({ projectId: "p", envRefs: [`POLYTH_SAFE_${ref}`] }).env[`POLYTH_SAFE_${ref}`];
  // One character: from the page, from a chat request, and in place of another.
  await vault.create({ handle: "NEW", label: "New", value: "7" });
  assert.equal(value("NEW"), "7");
  assert.equal(vault.redact!("кімната 7, поверх 17"), "кімната [redacted], поверх 17");
  await vault.upsertByHandle({ handle: "ASKED", label: "Asked", value: "8" });
  assert.equal(value("ASKED"), "8");
  await vault.update("long", { value: "9" });
  assert.equal(value("LONG"), "9");

  const blank = (error: Error & { code?: string }) => error.code === "invalid-input" && error.message === "value is required";
  for (const empty of ["", "  "]) {
    await assert.rejects(vault.create({ handle: "EMPTY", label: "Empty", value: empty }), blank);
    await assert.rejects(vault.upsertByHandle({ handle: "EMPTY", label: "Empty", value: empty }), blank);
    // An edit without a new value keeps the saved one.
    await vault.update("long", { label: "Renamed", value: empty });
    assert.equal(value("LONG"), "9");
  }
  assert.equal(vault.list().some((entry) => entry.handle === "EMPTY"), false);
});

test("only people who can replace a short value see the mark, and agents never do", async (t) => {
  const { vault, dataDir } = shortVault(t);
  const routes = secureSafeRoutes(vault, () => vault);
  const marked = (rows: Array<{ id: string; valueTooShort?: boolean }>) => rows.filter((row) => "valueTooShort" in row).map((row) => row.id);
  assert.deepEqual(marked(await get(routes, "/api/secure-safe", "admin")), ["old"]);
  assert.deepEqual(marked(await get(routes, "/api/secure-safe/personal", "member")), ["old"]);
  assert.deepEqual(marked(await get(routes, "/api/secure-safe", "member")), []);
  assert.doesNotMatch(JSON.stringify(await get(routes, "/api/secure-safe", "admin")), /42|7391|long-value/);

  const tool = createCredentialVaultListAgentTool(() => vault, () => vault);
  const result = await tool.execute!({}, { sessionId: "s", projectId: "p", spaceId: "spc_x", actorUserId: "alice" } as ToolExecutionContext);
  assert.doesNotMatch(JSON.stringify(result), /short/i);
  assert.doesNotMatch(JSON.stringify([vault.list(), vault.manifest()]), /short/i);

  await vault.update("old", { value: "replaced-value" });
  assert.deepEqual(marked(await get(routes, "/api/secure-safe", "admin")), []);
  // A short value saved now is marked like an old one.
  const { id } = await vault.create({ handle: "NEW", label: "New", value: "7" });
  assert.deepEqual(marked(await get(routes, "/api/secure-safe", "admin")), [id]);
  assert.doesNotMatch(readFileSync(join(dataDir, "secure-safe.json"), "utf8"), /short/i, "the mark is never stored");
});
