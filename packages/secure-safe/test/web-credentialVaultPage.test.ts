// Settings → Credential Vault as a page: adding, finding, and moving several
// credentials at once between the person's own and the Space's.
import test from "node:test";
import assert from "node:assert/strict";
import { MEMBER, entry, mount, server } from "./vaultPage.ts";

test("adding opens above the lists and closes on the new row", async () => {
  const page = await mount();
  try {
    assert.equal(page.form() === null, true, "no form until it is asked for");
    await page.press("Add credential");
    assert.deepEqual(page.outline()[0], ["Add credential"]);
    await page.type(page.field("Name"), "Stripe key");
    await page.type(page.field("Short name"), "STRIPE_KEY");
    await page.type(page.field("Purpose"), "  Payments  ");
    await page.type(page.field("Secret value"), "value-1");
    await page.press("Everyone in this Space");
    await page.submit();

    assert.deepEqual(server.writes, [{
      method: "POST", path: "/api/secure-safe",
      body: { handle: "STRIPE_KEY", label: "Stripe key", purpose: "Payments", approval: "full", value: "value-1" },
    }]);
    assert.equal(page.form() === null, true);
    assert.deepEqual(page.outline()[1], ["Space credentials 2", "SHARED_KEY", "STRIPE_KEY"]);
    assert.equal(page.focused(), "STRIPE_KEY");

    await page.press("Add credential");
    await page.press("Cancel");
    assert.equal(document.activeElement?.textContent, "Add credential", "the button gets the focus back");
  } finally {
    await page.unmount();
  }
});

// For example saved earlier from a chat request: say so, not "could not save".
test("a taken short name explains the conflict and shows the existing entry", async () => {
  const page = await mount({
    refuse: () => {
      server.personal = [...server.personal, entry("p9", "CF_TOKEN", "Cloudflare token")];
      return "conflict";
    },
  });
  try {
    await page.press("Add credential");
    await page.type(page.field("Name"), "Cloudflare");
    await page.type(page.field("Short name"), "CF_TOKEN");
    await page.type(page.field("Secret value"), "value-1");
    await page.submit();
    assert.deepEqual(page.alerts(), [
      "You already have a credential named “CF_TOKEN”. Change the short name, or open that one to replace its value.",
      "The value was cleared. Enter it again.",
    ]);
    assert.equal(page.field("Secret value").value, "", "the value is still cleared");
    assert.equal(page.outline()[1]!.includes("CF_TOKEN"), true, "existing entry is listed after the conflict");
  } finally {
    await page.unmount();
  }
});

test("an empty Vault offers to add the first credential", async () => {
  const page = await mount({ personal: [], space: [] });
  try {
    assert.deepEqual(page.outline(), []);
    assert.match(page.host.textContent ?? "", /No saved credentials/);
    await page.press("Add credential");
    assert.deepEqual(page.outline(), [["Add credential"]]);
  } finally {
    await page.unmount();
  }
});

test("several credentials move in one step, after saying what it changes", async () => {
  const page = await mount();
  try {
    await page.press("Move to Space…");
    await page.pick("FIRST_KEY");
    await page.pick("THIRD_KEY");
    await page.pick("SECOND_KEY");
    await page.pick("SECOND_KEY");
    await page.press("Move to Space (2)");
    assert.match(page.asked()?.message ?? "", /Everyone in this Space and agents without an owner will be able to use them/);
    await page.answer(false);
    assert.deepEqual(server.writes, []);

    await page.press("Move to Space (2)");
    await page.answer(true);
    assert.deepEqual(server.writes.map(({ method, path, body }) => [method, path, body]), [
      ["PATCH", "/api/secure-safe/personal/p1", { partition: "space" }],
      ["PATCH", "/api/secure-safe/personal/p3", { partition: "space" }],
    ]);
    assert.deepEqual(page.outline(), [
      ["Your credentials 1", "SECOND_KEY"],
      ["Space credentials 3", "SHARED_KEY", "FIRST_KEY", "THIRD_KEY"],
    ]);
    assert.equal(page.host.querySelectorAll("input[type=checkbox]").length, 0, "picking is over");
    assert.equal(page.focused(), "FIRST_KEY");
  } finally {
    await page.unmount();
  }
});

test("what cannot move stays picked with its reason; the rest moves", async () => {
  const page = await mount({ refuse: ({ path }) => path.endsWith("/p1") ? "conflict" : path.endsWith("/p2") ? "internal" : undefined });
  try {
    await page.press("Move to Space…");
    await page.pick("FIRST_KEY");
    await page.pick("SECOND_KEY");
    await page.pick("THIRD_KEY");
    await page.press("Move to Space (3)");
    await page.answer(true);
    assert.deepEqual(page.outline(), [
      ["Your credentials 2", "FIRST_KEY", "SECOND_KEY"],
      ["Space credentials 2", "SHARED_KEY", "THIRD_KEY"],
    ]);
    assert.match(page.row("FIRST_KEY")?.querySelector("[role=alert]")?.textContent ?? "", /This Space already has a credential named “FIRST_KEY”/);
    assert.match(page.row("SECOND_KEY")?.querySelector("[role=alert]")?.textContent ?? "", /Could not move it/);
    assert.equal(page.has("Move to Space (2)"), true);
    assert.equal(page.focused(), "FIRST_KEY");

    await page.press("Cancel");
    assert.deepEqual(page.alerts(), []);
  } finally {
    await page.unmount();
  }
});

test("moving is offered only where the server can do it", async () => {
  // A server from before moving: the choice exists only for a new credential.
  const older = await mount({ access: { canManageSpace: true, personal: true } });
  try {
    assert.equal(older.has("Move to Space…"), false);
    await older.open("FIRST_KEY");
    assert.equal(older.has("Everyone in this Space"), false);
    await older.press("Add credential");
    assert.equal(older.has("Everyone in this Space"), true);
  } finally {
    await older.unmount();
  }
  const member = await mount({ access: MEMBER });
  try {
    assert.equal(member.has("Move to Space…"), false);
    await member.press("Add credential");
    assert.equal(member.has("Everyone in this Space"), false);
  } finally {
    await member.unmount();
  }
});

test("search finds by name, short name or purpose and never hides an open form or a pick", async () => {
  const personal = Array.from({ length: 8 }, (_, i) => entry(`p${i}`, `KEY_${i}`, `Key ${i}`, i === 3 ? { purpose: "Nightly deploys" } : {}));
  const page = await mount({ personal });
  const search = () => page.host.querySelector("input[type=search]")!;
  const rows = () => page.outline().map(([, ...entries]) => entries);
  try {
    await page.type(search(), "deploys NIGHT");
    assert.deepEqual(rows(), [["KEY_3"]], "a list without a match steps aside");

    await page.type(search(), "nothing like this");
    assert.deepEqual(rows(), []);
    assert.match(page.host.textContent ?? "", /Nothing matches “nothing like this”/);
    await page.press("Clear search");
    assert.equal(rows()[0]!.length, 8);

    await page.press("Move to Space…");
    await page.pick("KEY_0");
    await page.type(search(), "key_5");
    assert.deepEqual(rows(), [["KEY_0", "KEY_5"]], "what will move stays in sight");
    await page.press("Cancel");

    await page.open("KEY_5");
    await page.type(search(), "key_6");
    assert.deepEqual(rows(), [["form: Edit “Key 5”", "KEY_6"]]);
    await page.type(page.field("Name"), "Sixth");
    await page.submit();
    assert.equal(page.focused(), "KEY_5", "the saved row is in view even if the search would hide it");
  } finally {
    await page.unmount();
  }
});

test("Escape undoes one step on the page before it closes Settings", async () => {
  const page = await mount({ personal: Array.from({ length: 8 }, (_, i) => entry(`p${i}`, `KEY_${i}`, `Key ${i}`)) });
  const search = page.host.querySelector<HTMLInputElement>("input[type=search]")!;
  try {
    search.focus();
    await page.type(search, "key_5");
    await page.escape({ isComposing: true });
    assert.equal(search.value, "key_5", "an input method keeps its own Escape");
    assert.equal(await page.escape(), false);
    assert.equal(search.value, "");
    assert.equal(await page.escape(), true);

    await page.open("KEY_2");
    assert.equal(await page.escape(), false);
    assert.equal(page.form() === null, true);
    assert.equal(page.focused(), "KEY_2");

    await page.open("KEY_2");
    await page.type(page.field("Secret value"), "typed");
    assert.equal(await page.escape(), false);
    await page.answer(false);
    assert.equal(page.field("Secret value").value, "typed", "typed text is not dropped without asking");
    await page.escape();
    await page.answer(true);
    assert.equal(page.form() === null, true);
    assert.equal(await page.escape(), true);

    await page.press("Move to Space…");
    await page.pick("KEY_1");
    page.host.querySelector<HTMLInputElement>("input[type=checkbox]")!.focus();
    assert.equal(await page.escape(), false);
    assert.equal(page.host.querySelectorAll("input[type=checkbox]").length, 0);
    assert.equal(document.activeElement?.textContent, "Move to Space…");
    assert.equal(await page.escape(), true);
  } finally {
    await page.unmount();
  }
});

test("a short list has no search", async () => {
  const page = await mount();
  try {
    assert.equal(page.host.querySelector("input[type=search]") === null, true);
  } finally {
    await page.unmount();
  }
});

test("a Space credential the person's own one stands in for says so", async () => {
  const page = await mount({
    personal: [entry("p1", "shared-key", "Mine")],
    space: [entry("s1", "SHARED_KEY", "Shared key"), entry("s2", "OTHER_KEY", "Other key")],
  });
  try {
    assert.match(page.row("SHARED_KEY")?.textContent ?? "", /your agents use that one/);
    assert.doesNotMatch(page.row("OTHER_KEY")?.textContent ?? "", /your agents use that one/);
  } finally {
    await page.unmount();
  }
});

test("a value of one character is saved, a blank one is not, and a short one is marked without its value", async () => {
  const page = await mount({
    personal: [entry("p1", "CF_TOKEN", "Cloudflare token", { valueTooShort: true }), entry("p2", "OTHER", "Other key")],
    space: [],
  });
  const marks = () => [...page.host.querySelectorAll(".credential-vault-short")];
  try {
    assert.equal(marks().length, 1);
    assert.equal(page.row("CF_TOKEN")?.contains(marks()[0]!), true);
    assert.match(marks()[0]!.textContent ?? "", /too short.*Replace it/);
    assert.doesNotMatch(marks()[0]!.textContent ?? "", /[0-9]/, "the length is not shown");

    await page.press("Add credential");
    const submit = page.host.querySelector<HTMLButtonElement>("form.credential-vault-form button[type=submit]")!;
    await page.type(page.field("Name"), "New");
    await page.type(page.field("Short name"), "NEW");
    for (const blank of ["", "   "]) {
      await page.type(page.field("Secret value"), blank);
      assert.equal(submit.disabled, true);
      await page.submit();
    }
    assert.equal(server.writes.length, 0, "Enter does not send a blank one either");
    await page.type(page.field("Secret value"), "7");
    assert.equal(submit.disabled, false);
    assert.deepEqual(page.alerts(), []);
    await page.submit();
    assert.equal(server.writes[0]?.body.value, "7");
    assert.equal(page.row("NEW")?.contains(marks().at(-1)!), true, "advice, after it is saved");
  } finally {
    await page.unmount();
  }
});

test("a row can say both that its value is short and that another one is used", async () => {
  const page = await mount({
    personal: [entry("p1", "shared-key", "Mine")],
    space: [entry("s1", "SHARED_KEY", "Shared key", { valueTooShort: true })],
  });
  try {
    assert.match(page.row("SHARED_KEY")?.textContent ?? "", /too short.*your agents use that one/);
  } finally {
    await page.unmount();
  }
});
