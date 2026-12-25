import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openControlPlane, type ControlPlane } from "../src/index.ts";
import { createResourceRegistry } from "../src/resources.ts";

// A chat list reads every canonical row twice and every request reads a few.
// The registry may answer from memory only what the database still says.

function open(t: test.TestContext): { control: ControlPlane; file: string } {
  const directory = mkdtempSync(join(tmpdir(), "polyth-resource-memory-"));
  const control = openControlPlane({ directory });
  t.after(() => { control.close(); rmSync(directory, { recursive: true, force: true }); });
  control.transaction(() => {
    control.run("INSERT INTO principals(id,kind,status) VALUES('usr_ann','user','active')");
    control.run("INSERT INTO organizations(id,name,slug) VALUES('org_a','A','a')");
    control.run("INSERT INTO spaces(id,org_id,name,storage_identity,kind,created_at_ms,updated_at_ms) VALUES('spc_a','org_a','A','spc_a','shared',0,0)");
    for (const id of ["ses_one", "ses_two", "ses_three"]) {
      control.run(
        `INSERT INTO resources(id,kind,org_id,space_id,owner_principal_id,created_by,visibility,lifecycle,created_at_ms,updated_at_ms)
         VALUES(?,'session','org_a','spc_a','usr_ann','usr_ann','private','active',0,0)`, id,
      );
    }
  });
  return { control, file: control.file };
}

/** The same authority, counting how often the registry goes to the database. */
function counting(control: ControlPlane): { control: ControlPlane; reads: () => number } {
  let reads = 0;
  const count = <A extends unknown[], R>(read: (...args: A) => R) => (...args: A): R => { reads += 1; return read(...args); };
  return {
    control: { ...control, get: count(control.get) as ControlPlane["get"], all: count(control.all) as ControlPlane["all"] },
    reads: () => reads,
  };
}

const setVisibility = "UPDATE resources SET visibility=?,revision=revision+1 WHERE id=?";

test("canonical rows are read from the database once while nothing is committed", (t) => {
  const counted = counting(open(t).control);
  const resources = createResourceRegistry(counted.control);
  const ids = ["ses_one", "ses_two", "ses_three"];
  const first = resources.resourcesByIds([...ids, "ses_absent", "../bad", "ses_one"]);
  assert.deepEqual([...first.keys()].sort(), [...ids].sort());
  const reads = counted.reads();
  assert.deepEqual(resources.resourcesByIds(ids), first);
  assert.equal(resources.resource("ses_two"), first.get("ses_two"));
  assert.equal(counted.reads(), reads);
  // An id without a row is asked for again: it may be created at any time.
  assert.equal(resources.resource("ses_absent"), undefined);
  assert.equal(counted.reads(), reads + 1);
  assert.throws(() => resources.resource("../bad"), { code: "invalid-input" });
});

test("a commit is seen by the very next read, whoever made it", (t) => {
  const { control, file } = open(t);
  const resources = createResourceRegistry(control);
  const seen = () => [resources.resource("ses_one")?.visibility, resources.resourcesByIds(["ses_one"]).get("ses_one")?.visibility];
  assert.deepEqual(seen(), ["private", "private"]);
  control.transaction(() => { control.run(setVisibility, "space", "ses_one"); });
  assert.deepEqual(seen(), ["space", "space"]);
  // Another process (the CLI, a second host) writes through its own connection.
  const other = new DatabaseSync(file);
  try {
    other.prepare(setVisibility).run("restricted", "ses_one");
    assert.deepEqual(seen(), ["restricted", "restricted"]);
    other.exec("DELETE FROM resources WHERE id='ses_one'");
    assert.deepEqual(seen(), [undefined, undefined]);
  } finally { other.close(); }
});

test("nothing read inside a transaction outlives a rollback", (t) => {
  const { control } = open(t);
  const resources = createResourceRegistry(control);
  assert.equal(resources.resource("ses_one")?.visibility, "private");
  assert.throws(() => control.transaction(() => {
    control.run(setVisibility, "space", "ses_one");
    // The writer sees its own change, directly and in a nested transaction.
    assert.equal(resources.resource("ses_one")?.visibility, "space");
    control.transaction(() => assert.equal(resources.resourcesByIds(["ses_one", "ses_two"]).get("ses_one")?.visibility, "space"));
    throw new Error("undo");
  }), /undo/);
  assert.equal(resources.resource("ses_one")?.visibility, "private");
  assert.equal(resources.resourcesByIds(["ses_one"]).get("ses_one")?.visibility, "private");
  // The same number of commits later the row must still be the committed one.
  control.transaction(() => { control.run(setVisibility, "restricted", "ses_two"); });
  assert.equal(resources.resource("ses_one")?.visibility, "private");
  assert.equal(resources.resource("ses_two")?.visibility, "restricted");
});

test("a shared row cannot be changed by one of its readers", (t) => {
  const resources = createResourceRegistry(open(t).control);
  const row = resources.resource("ses_one")!;
  assert.throws(() => { row.visibility = "space"; }, TypeError);
  assert.equal(resources.resource("ses_one")?.visibility, "private");
});

test("the version names the committed contents and is withheld inside a transaction", (t) => {
  const { control, file } = open(t);
  const start = control.version();
  assert.equal(typeof start, "string");
  assert.equal(control.version(), start);
  control.transaction(() => {
    assert.equal(control.version(), undefined);
    control.transaction(() => assert.equal(control.version(), undefined));
    assert.equal(control.version(), undefined);
    control.run(setVisibility, "space", "ses_one");
  });
  const committed = control.version();
  assert.notEqual(committed, start);
  control.transaction(() => control.all("SELECT id FROM resources"));
  assert.equal(control.version(), committed, "a transaction that only read changed nothing");
  const other = new DatabaseSync(file);
  try { other.prepare(setVisibility).run("private", "ses_one"); } finally { other.close(); }
  assert.notEqual(control.version(), committed);
});
