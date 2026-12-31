// Settings → Credential Vault: a row opens its form where it stands. It used to
// fill the form at the end of the page, so with a few keys saved the button
// looked dead on a phone. The form also says who can use the key and moves it
// between the person's own and the Space's.
import test from "node:test";
import assert from "node:assert/strict";
import { MEMBER, entry, mount, server, settle, shown } from "./vaultPage.ts";

const LIST = [
  ["Your credentials 3", "FIRST_KEY", "SECOND_KEY", "THIRD_KEY"],
  ["Space credentials 1", "SHARED_KEY"],
];

test("a row opens its form in its own place and Cancel gives the row back", async () => {
  const page = await mount();
  try {
    assert.deepEqual(page.outline(), LIST);

    await page.open("SECOND_KEY");
    assert.deepEqual(page.outline(), [
      ["Your credentials 3", "FIRST_KEY", "form: Edit “Second key”", "THIRD_KEY"],
      ["Space credentials 1", "SHARED_KEY"],
    ]);
    assert.ok(shown.includes("credential-vault-panel"), "the whole form is brought into view");
    assert.equal((document.activeElement as HTMLInputElement).value, "Second key", "the caret is in the first field");

    // Another row takes the form over.
    await page.open("SHARED_KEY");
    assert.deepEqual(page.outline(), [
      ["Your credentials 3", "FIRST_KEY", "SECOND_KEY", "THIRD_KEY"],
      ["Space credentials 1", "form: Edit “Shared key”"],
    ]);

    shown.length = 0;
    await page.press("Cancel");
    assert.deepEqual(page.outline(), LIST);
    assert.equal(page.focused(), "SHARED_KEY");
    assert.deepEqual(shown, ["settings-list-row is-actionable"], "the row is brought back into view");
    assert.deepEqual(server.writes, []);
  } finally {
    await page.unmount();
  }
});

test("on touch the title takes the focus, so no keyboard covers the form", async () => {
  const page = await mount({ touch: true });
  try {
    await page.open("FIRST_KEY");
    assert.equal(document.activeElement?.tagName, "H4");
    assert.equal(document.activeElement?.textContent, "Edit “First key”");
  } finally {
    await page.unmount();
  }
});

test("a saved row comes back with its new text, never the old one", async () => {
  const page = await mount();
  try {
    await page.open("SECOND_KEY");
    await page.type(page.field("Name"), "Renamed key");
    await page.type(page.field("Short name"), "RENAMED_KEY");
    let release = () => {};
    server.hold = new Promise((resolve) => { release = resolve; });
    await page.submit();
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”", "the form stays until the list is reloaded");

    release();
    server.hold = null;
    await settle();
    assert.deepEqual(page.outline(), [["Your credentials 3", "FIRST_KEY", "RENAMED_KEY", "THIRD_KEY"], LIST[1]]);
    assert.equal(page.host.textContent?.includes("Renamed key"), true);
    assert.equal(page.focused(), "RENAMED_KEY");
    assert.deepEqual(server.writes, [{
      method: "PATCH", path: "/api/secure-safe/personal/p2", body: { handle: "RENAMED_KEY", label: "Renamed key", purpose: "" },
    }], "nothing is sent about who can use it");
  } finally {
    await page.unmount();
  }
});

test("a failed save keeps the form in place, says the value is gone, and leaves with it", async () => {
  const page = await mount({ refuse: () => "internal" });
  try {
    await page.open("SECOND_KEY");
    await page.type(page.field("Secret value"), "value-1");
    await page.submit();
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”");
    assert.equal(page.field("Secret value").value, "", "a submitted value does not stay on the page");
    assert.deepEqual(page.alerts(), ["The value was cleared. Enter it again.", "Could not save this credential. Try again."]);
    assert.equal(document.activeElement === page.field("Secret value"), true, "the focus is where the work is");

    await page.type(page.field("Secret value"), "value-1");
    assert.deepEqual(page.alerts(), ["Could not save this credential. Try again."]);

    await page.press("Cancel");
    assert.deepEqual(page.outline(), LIST);
    assert.deepEqual(page.alerts(), []);
  } finally {
    await page.unmount();
  }
});

test("a personal credential becomes the Space's from its own form, without its value", async () => {
  const page = await mount();
  try {
    await page.open("SECOND_KEY");
    const hint = () => page.form()!.querySelector("[role=status]")?.textContent ?? "";
    assert.match(hint(), /^Works for you and your agents/);
    await page.press("Everyone in this Space");
    assert.match(hint(), /everyone in this Space and agents without an owner can use it\. It stops working in your other Spaces/);

    await page.submit();
    assert.deepEqual(server.writes, [{
      method: "PATCH", path: "/api/secure-safe/personal/p2",
      body: { handle: "SECOND_KEY", label: "Second key", purpose: "", partition: "space" },
    }]);
    assert.deepEqual(page.outline(), [
      ["Your credentials 2", "FIRST_KEY", "THIRD_KEY"],
      ["Space credentials 2", "SHARED_KEY", "SECOND_KEY"],
    ]);
    assert.equal(page.focused(), "SECOND_KEY", "view and focus follow it to its new list");
    assert.equal(page.row("SECOND_KEY")?.classList.contains("flash"), true);
  } finally {
    await page.unmount();
  }
});

test("a Space credential goes back to the person, saying who loses it", async () => {
  const page = await mount();
  try {
    await page.open("SHARED_KEY");
    await page.press("Only me");
    assert.match(page.form()!.textContent ?? "", /Everyone else here loses it/);
    await page.submit();
    assert.equal(server.writes[0]?.path, "/api/secure-safe/s1");
    assert.equal(server.writes[0]?.body.partition, "personal");
    assert.deepEqual(page.outline()[0], ["Your credentials 4", "FIRST_KEY", "SECOND_KEY", "THIRD_KEY", "SHARED_KEY"]);
  } finally {
    await page.unmount();
  }
});

test("a short name the Space already has is explained at its field and can be changed there", async () => {
  const page = await mount({ refuse: ({ body }) => body.handle === "SECOND_KEY" ? "conflict" : undefined });
  try {
    await page.open("SECOND_KEY");
    await page.press("Everyone in this Space");
    await page.submit();
    assert.equal(page.alerts().length, 1);
    assert.match(page.alerts()[0]!, /This Space already has a credential named “SECOND_KEY”/);
    assert.equal(page.field("Short name").getAttribute("aria-invalid"), "true");
    assert.equal(document.activeElement === page.field("Short name"), true);
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”", "the choice and the text are still there");

    await page.type(page.field("Short name"), "SECOND_KEY_TEAM");
    assert.deepEqual(page.alerts(), []);
    await page.submit();
    assert.deepEqual(page.outline()[1], ["Space credentials 2", "SHARED_KEY", "SECOND_KEY_TEAM"]);
  } finally {
    await page.unmount();
  }
});

test("who does not manage the Space edits their own and only reads the Space's", async () => {
  const page = await mount({ access: MEMBER, space: [entry("s1", "SHARED_KEY", "Shared key", { purpose: "Deploys" })] });
  try {
    assert.equal(page.row("SHARED_KEY")?.querySelector("button") === null, true, "a Space row does not open");
    assert.match(page.row("SHARED_KEY")?.textContent ?? "", /Deploys/);
    await page.open("FIRST_KEY");
    assert.equal(page.has("Everyone in this Space"), false);
    assert.equal(page.has("Move to Space…"), false);
  } finally {
    await page.unmount();
  }
});

test("a stray click on another row does not drop typed text", async () => {
  const page = await mount();
  try {
    await page.open("FIRST_KEY");
    await page.type(page.field("Purpose"), "Nightly deploys");
    await page.open("THIRD_KEY");
    assert.equal(page.asked()?.title, "Discard unsaved changes?");
    await page.answer(false);
    assert.equal(page.field("Purpose").value, "Nightly deploys");

    await page.open("THIRD_KEY");
    await page.answer(true);
    assert.equal(page.outline()[0]![3], "form: Edit “Third key”");
    assert.equal(page.field("Purpose").value, "");
  } finally {
    await page.unmount();
  }
});

test("deleting is in the form, asks first and hands the focus to the next row", async () => {
  const page = await mount();
  try {
    await page.open("SECOND_KEY");
    await page.press("Delete");
    assert.match(page.asked()?.message ?? "", /“SECOND_KEY”/);
    await page.answer(false);
    assert.equal(page.outline()[0]![2], "form: Edit “Second key”");

    await page.press("Delete");
    await page.answer(true);
    assert.deepEqual(server.writes, [{ method: "DELETE", path: "/api/secure-safe/personal/p2", body: {} }]);
    assert.deepEqual(page.outline(), [["Your credentials 2", "FIRST_KEY", "THIRD_KEY"], LIST[1]]);
    assert.equal(page.focused(), "THIRD_KEY");
  } finally {
    await page.unmount();
  }
});

test("an entry deleted elsewhere keeps its form, with everything typed into it", async () => {
  const page = await mount({ refuse: () => "conflict" });
  try {
    await page.open("SECOND_KEY");
    await page.type(page.field("Purpose"), "Nightly deploys");
    server.personal = server.personal.filter((item) => item.id !== "p2");
    await page.submit();
    assert.deepEqual(page.outline(), [["Edit “Second key”"], ["Your credentials 2", "FIRST_KEY", "THIRD_KEY"], LIST[1]]);
    assert.equal(page.field("Purpose").value, "Nightly deploys");
  } finally {
    await page.unmount();
  }
});

test("a short saved value stays usable, and its form advises a longer one", async () => {
  const page = await mount({ personal: [entry("p1", "PIN", "Door code", { valueTooShort: true })], space: [] });
  const saysWhy = () => /saved value is too short/.test(page.host.textContent ?? "");
  try {
    // The row gives way to its form, so the reason goes to the field that fixes it.
    await page.open("PIN");
    const secret = page.field("Secret value");
    const described = (secret.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent).join(" ");
    assert.match(described, /too short.*Leave blank to keep/);

    // Renaming and moving do not ask for a new value.
    await page.type(page.field("Name"), "Front door");
    await page.press("Everyone in this Space");
    await page.submit();
    assert.deepEqual(server.writes.at(-1), {
      method: "PATCH", path: "/api/secure-safe/personal/p1",
      body: { handle: "PIN", label: "Front door", purpose: "", partition: "space" },
    });
    assert.equal(saysWhy(), true, "still short where it is now");

    await page.open("PIN");
    await page.type(page.field("Secret value"), "7");
    assert.equal(saysWhy(), false, "it would read as an error of the new value");
    assert.deepEqual(page.alerts(), []);
    await page.submit();
    assert.deepEqual(server.writes.map((write) => write.body.value), [undefined, "7"], "another short value is sent too");
    assert.equal(saysWhy(), true);

    await page.open("PIN");
    await page.type(page.field("Secret value"), "synthetic-code");
    await page.submit();
    assert.equal(server.writes.length, 3);
    assert.equal(saysWhy(), false);
  } finally {
    await page.unmount();
  }
});
