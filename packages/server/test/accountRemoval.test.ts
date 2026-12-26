// Who hears that an account is being removed, and in which order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccountRemoval } from "../src/accountRemoval.ts";

test("what works in a person's name stops before their things are erased, and the rest hears after", async () => {
  const removal = createAccountRemoval();
  const heard: string[] = [];
  removal.bus.subscribe(({ userId }) => { heard.push(`notes of ${userId}`); });
  removal.bus.subscribe(async ({ userId }) => {
    await new Promise((resolve) => setImmediate(resolve));
    heard.push(`agents of ${userId}`);
  }, { first: true });

  const { failed } = await removal.run("u", async () => { heard.push("chats"); return { failed: 0 }; });
  assert.deepEqual(heard, ["agents of u", "chats", "notes of u"]);
  assert.equal(failed, 0);
});

test("everything that could not go is counted, and one failure keeps nobody else from hearing", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const removal = createAccountRemoval();
  const heard: string[] = [];
  removal.bus.subscribe(() => { throw new Error("no"); }, { first: true });
  removal.bus.subscribe(async () => { throw new Error("no"); });
  removal.bus.subscribe(() => { heard.push("notes"); });
  const gone = removal.bus.subscribe(() => { heard.push("disposed"); });
  gone.dispose();

  assert.deepEqual(await removal.run("u", async () => ({ failed: 3 })), { failed: 5 });
  assert.deepEqual(heard, ["notes"]);
});
