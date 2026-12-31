// Settings → Credential Vault: the per-key approval level for agent runs.
// A new key offers the four levels with "Full access only" preselected, the
// create body carries it, an edit sends it only when it changed, and the list
// marks the keys whose level is not that default.
import test from "node:test";
import assert from "node:assert/strict";
import { act, entry, mount, server } from "./vaultPage.ts";

const LISTS = {
  personal: [],
  space: [
    entry("e1", "CF_TOKEN", "Cloudflare token", { purpose: "DNS updates" }),
    entry("e2", "PAYMENTS_KEY", "Payments key", { approval: "always" }),
  ],
};

const trigger = (page: Awaited<ReturnType<typeof mount>>): HTMLButtonElement => {
  const found = page.form()?.querySelector<HTMLButtonElement>(".picker-select .picker-chip");
  assert.ok(found, "the form uses the shared Select for the approval level");
  return found;
};

async function levels(page: Awaited<ReturnType<typeof mount>>) {
  await act(async () => { trigger(page).click(); await Promise.resolve(); });
  return [...document.querySelectorAll<HTMLElement>(".picker-item")];
}

async function chooseLevel(page: Awaited<ReturnType<typeof mount>>, label: string) {
  const option = (await levels(page)).find((item) => item.textContent?.includes(label));
  assert.ok(option, `the picker lists ${label}`);
  await act(async () => { option.click(); await Promise.resolve(); });
}

test("a new key offers the four levels with Full access only preselected", async () => {
  const page = await mount(LISTS);
  try {
    await page.press("Add credential");
    assert.match(trigger(page).textContent ?? "", /Full access only/);
    const options = (await levels(page)).map((item) => item.textContent ?? "");
    for (const label of ["Fully safe", "Safe with Auto-approve", "Full access only", "Always ask"]) {
      assert.ok(options.some((text) => text.includes(label)), `the picker lists ${label}: ${options.join(" | ")}`);
    }
    // The one-line description of each level is shown with it.
    assert.ok(options.some((text) => text.includes("Every use asks, even under Full access.")), "levels carry their description");
  } finally {
    await page.unmount();
  }
});

test("saving a new key sends the chosen approval level", async () => {
  const page = await mount(LISTS);
  try {
    await page.press("Add credential");
    await page.type(page.field("Name"), "Stripe key");
    await page.type(page.field("Short name"), "STRIPE_KEY");
    await page.type(page.field("Secret value"), "value-1");
    await chooseLevel(page, "Safe with Auto-approve");
    assert.match(page.form()!.textContent ?? "", /Runs unasked when the chat uses Auto-approve or Full access\./, "the choice explains itself");
    await page.submit();

    assert.equal(server.writes.length, 1);
    assert.equal(server.writes[0]!.body.approval, "auto");
    assert.equal(server.writes[0]!.body.handle, "STRIPE_KEY");
    assert.equal("value" in server.writes[0]!.body, true);
  } finally {
    await page.unmount();
  }
});

test("the list marks a level only where it is not the default", async () => {
  const page = await mount(LISTS);
  try {
    const mark = (handle: string) => page.row(handle)?.querySelector(".ui-badge")?.textContent;
    assert.equal(mark("CF_TOKEN"), undefined);
    assert.equal(mark("PAYMENTS_KEY"), "Always ask");
  } finally {
    await page.unmount();
  }
});

test("an edit sends approval only when the level changed", async () => {
  const page = await mount(LISTS);
  try {
    // Saving without touching the level keeps the patch free of approval.
    await page.open("CF_TOKEN");
    await page.submit();
    assert.equal(server.writes.length, 1);
    assert.equal("approval" in server.writes[0]!.body, false, "unchanged level is not sent");

    await page.open("CF_TOKEN");
    await chooseLevel(page, "Always ask");
    await page.submit();
    assert.equal(server.writes.length, 2);
    assert.equal(server.writes[1]!.path, "/api/secure-safe/e1");
    assert.deepEqual(server.writes[1]!.body, { handle: "CF_TOKEN", label: "Cloudflare token", purpose: "DNS updates", approval: "always" });
  } finally {
    await page.unmount();
  }
});
