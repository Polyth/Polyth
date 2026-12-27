// The whole check an agent does on its own page, in a real Chromium: what a
// hand-written Playwright script did before, with nothing to install.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject } from "@polyth/contracts";
import { createBrowserAgentTool, projectPageOwner } from "../src/agentTool.ts";
import { createBrowserService, createChromiumDriver, findChromiumExecutable } from "../src/index.ts";
import { createProjectPages } from "../src/projectPages.ts";

const gated = process.env.POLYTH_REAL_CHROMIUM === "1";

/** Width and height from a JPEG's frame header. */
const jpegSize = (data: Buffer): { width: number; height: number } => {
  for (let at = 2; at < data.length;) {
    const marker = data[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xc3) return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7) };
    at += 2 + data.readUInt16BE(at + 2);
  }
  throw new Error("not a JPEG");
};

const PAGE = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><link rel="stylesheet" href="style.css">
<script type="module" src="./app.js"></script></head><body style="margin:0">
<input id="note"><select id="state"><option value="ok">ok</option><option value="bad">bad</option></select>
<div class="card">1</div><div class="card">2</div><img src="missing.png"><div id="tall" style="height:3000px"></div></body></html>`;
const SCRIPT = `const note = document.querySelector("#note"), state = document.querySelector("#state");
const { rows } = await (await fetch("./data.json")).json();
document.body.dataset.rows = rows;
note.value = polyth.storage.getItem("note") ?? ""; state.value = polyth.storage.getItem("state") ?? "ok";
note.oninput = () => polyth.storage.setItem("note", note.value);
state.onchange = () => polyth.storage.setItem("state", state.value);
document.body.dataset.ready = "1";`;

test("real Chromium: an agent checks its own page in one call", { skip: !gated }, async () => {
  const executable = await findChromiumExecutable();
  assert.ok(executable, "Chromium executable must be available");
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "polyth-agent-pages-real-")));
  const app = join(cwd, ".scratch", "app");
  await mkdir(app, { recursive: true });
  await writeFile(join(app, "page.html"), PAGE.replace("</body>", "<script>polyth.storage.keys()</script></body>"));
  await writeFile(join(app, "app.js"), SCRIPT);
  await writeFile(join(app, "style.css"), ".card { color: rgb(1, 2, 3) }");
  await writeFile(join(app, "data.json"), "{\"rows\":25}");
  const pages = createProjectPages();
  const site = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Site</title><p>secret of a signed-in site</p>"); });
  const origin = await new Promise<string>((ready) => {
    site.listen(0, "127.0.0.1", () => ready(`http://127.0.0.1:${(site.address() as AddressInfo).port}`));
  });
  const browser = createBrowserService({
    // The browser moved since the server started: found again, no restart.
    driver: createChromiumDriver("/nonexistent/chromium", { locate: async () => executable }),
    // As on a hosted server, where no other loopback address may be opened.
    privateNetwork: "explicit-only",
    exactAllowedOrigins: () => [origin, ...pages.origins()],
    scriptablePage: (candidate) => pages.origins().includes(candidate) ? "project" : undefined,
    actionTimeoutMs: 6_000,
  });
  browser.onEvent((event) => {
    if (event.kind === "closed") pages.retain((owner) => browser.list().some((tab) => projectPageOwner(tab) === owner));
  });
  const execute = createBrowserAgentTool(browser, undefined, pages).execute!;
  const call = async (action: string, parameters: JsonObject = {}): Promise<Record<string, any>> =>
    JSON.parse((await execute({ action, parameters }, { projectId: "p", sessionId: "chat", cwd })).output);
  try {
    const checked = await call("browser.run", { steps: [
      { action: "browser.open", parameters: { file: ".scratch/app/page.html", width: 390, height: 844, colorScheme: "dark" } },
      { action: "browser.wait", parameters: { selector: "body[data-ready]" } },
      { action: "browser.evaluate", parameters: { script: `({
        cards: document.querySelectorAll(".card").length, rows: document.body.dataset.rows, width: innerWidth,
        dark: matchMedia("(prefers-color-scheme: dark)").matches, color: getComputedStyle(document.querySelector(".card")).color, secure: isSecureContext })` } },
      { action: "browser.type", parameters: { selector: "#note", value: "OL" } },
      { action: "browser.select", parameters: { selector: "#state", value: "bad" } },
      { action: "browser.reload" },
      { action: "browser.wait", parameters: { selector: "body[data-ready]" } },
      { action: "browser.evaluate", parameters: { script: "const get = (id) => document.querySelector(id).value;\nreturn [get('#note'), get('#state')]" } },
      { action: "browser.capture", parameters: { fullPage: true, label: "phone" } },
      { action: "browser.capture", parameters: { selector: ".card" } },
    ] });
    assert.equal(checked.failed, undefined, JSON.stringify(checked));
    const [, , facts, , , , , kept, full, card] = checked.steps;
    assert.deepEqual(facts.value, { cards: 2, rows: "25", width: 390, dark: true, color: "rgb(1, 2, 3)", secure: true });
    assert.deepEqual(kept.value, ["OL", "bad"], "page storage survives a reload");
    assert.ok(checked.steps.some((step: JsonObject) => JSON.stringify(step.notLoaded ?? []).includes("/missing.png")), "a missing file is named");
    const whole = jpegSize(await readFile(join(cwd, full.path)));
    assert.ok(whole.width === 390 && whole.height > 3_000, JSON.stringify(whole));
    assert.ok(jpegSize(await readFile(join(cwd, card.path))).height < 60);

    // Answers a model can use: an element as its markup, an error as its text.
    assert.match((await call("browser.evaluate", { script: "document.querySelector('.card')" })).value, /^<div class="card">1<\/div>$/);
    await assert.rejects(call("browser.evaluate", { script: "nope.x" }), /ReferenceError: nope is not defined$/);
    await assert.rejects(call("browser.evaluate", { script: "const = 1" }), /does not parse/);
    assert.match((await call("browser.evaluate", { script: "setTimeout(() => { throw new Error('late one') }); await new Promise((r) => setTimeout(r, 50)); return 1" })).errors.join(), /late one/);

    // A script that never ends is stopped, before and after its first await.
    for (const script of ["while (true) {}", "await new Promise((r) => setTimeout(r, 20)); while (true) {}", "new Promise(() => {})"]) {
      await assert.rejects(call("browser.evaluate", { script }), /did not finish in 4\.5 s/, script);
      assert.equal((await call("browser.evaluate", { script: "1 + 1" })).value, 2, "and the tab still works");
    }
    await writeFile(join(app, "page.html"), `<!doctype html><title>Tall</title><div style="height:20000px"></div>`);
    await call("browser.open", { file: ".scratch/app/page.html" });
    const tall = await call("browser.capture", { fullPage: true });
    assert.match(tall.note, /20\d{3}px tall.*first 8000px/);
    assert.equal(jpegSize(await readFile(join(cwd, tall.path))).height, 8_000);

    await call("browser.open", { url: origin });
    await assert.rejects(call("browser.evaluate", { script: "document.body.innerText" }), /only on your own pages/);
    await browser.closeAll();
    assert.deepEqual(pages.origins(), [], "the files are served only while a tab is open");
  } finally {
    await browser.closeAll();
    await pages.close();
    site.closeAllConnections();
    site.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
