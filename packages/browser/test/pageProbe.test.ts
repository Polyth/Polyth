// The snapshot page script against real markup, through both engines.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createChromiumDriver, createNativeDriver, findChromiumExecutable, type BrowserDriver, type DriverPage } from "../src/index.ts";
import { createFixtureHost, type Fixture } from "./support/nativeHostFixture.ts";

const executable = await findChromiumExecutable();
const skip = executable ? false : "no Chromium executable found (set POLYTH_CHROMIUM_PATH)";

const PAGE = `<!doctype html><html><head><title>Snapshot fixture</title></head><body style="margin:0;font:14px sans-serif">
<main id="wrap" style="width:700px;height:520px">
<h1>Snapshot   fixture</h1>
<input id="name" value="hunter2" placeholder="Your name">
<input id="pw" type="password" value="hunter2-pw">
<input id="send" type="submit" value="hunter2-submit">
<textarea id="notes" aria-label="Notes">hunter2 notes</textarea>
<label id="wrapping">Comment <textarea id="inner">hunter2 inner</textarea></label>
<div id="editor" contenteditable="true" style="min-height:20px">hunter2 draft<p id="para" data-testid="typed">hunter2 paragraph</p></div>
<select id="pick" size="3"><option>hunter2 one</option><option selected>hunter2 two</option></select>
<div role="textbox" id="custom">hunter2 custom</div>
<span id="ref" aria-labelledby="editor notes">referrer</span>
<ul><li id="mixed">Item <div contenteditable="true">hunter2 in item</div></li></ul>
<div><span></span><span><button><b>Save</b> now</button></span></div>
<button style="display:none">gone-display</button>
<button style="visibility:hidden">gone-visibility</button>
<div style="opacity:0"><button>gone-opacity</button></div>
<button style="width:2px;height:2px;padding:0;border:0;overflow:hidden">gone-tiny</button>
<button style="position:absolute;top:5000px">gone-offscreen</button>
<div>plain wrapper<div></div></div>
</main>
<div style="height:2000px"></div>
</body></html>`;

let server: Server;
let origin = "";
let fixture: Fixture;
let playwright: BrowserDriver;

before(async () => {
  if (skip) return;
  server = createServer((_req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGE); });
  origin = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
  });
  fixture = await createFixtureHost(executable!);
  playwright = createChromiumDriver(executable!);
});

after(async () => {
  if (skip) return;
  await playwright.close();
  await fixture.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Listed { selector: string; tag: string; role?: string; name?: string; text?: string; bounds: { x: number; y: number; width: number; height: number } }

const check = async (driver: BrowserDriver) => {
  const page: DriverPage = await driver.open({
    width: 800, height: 600, deviceScaleFactor: 1, colorScheme: "light", guardNavigation: async () => {},
  });
  try {
    await page.goto(origin);
    const all = await page.elements!(400);
    const elements = all.elements as unknown as Listed[];
    const wire = JSON.stringify(elements);
    assert.equal(wire.includes("hunter2"), false, wire.match(/.{0,80}hunter2.{0,40}/)?.[0]);
    assert.equal(wire.includes("gone-"), false, wire.match(/.{0,80}gone-.{0,20}/)?.[0]);
    assert.deepEqual(all.scroll, { x: 0, y: 0 });

    const by = (selector: string) => elements.find((element) => element.selector === selector);
    assert.equal(by("#name")?.name, "Your name");
    assert.equal(by("#notes")?.name, "Notes");
    assert.equal(by("#inner")?.name, "Comment");
    assert.equal(by("#wrapping")?.text, "Comment");
    for (const field of ["#name", "#pw", "#send", "#notes", "#inner", "#editor", "#pick", "#custom"]) {
      assert.ok(by(field), `${field} is listed`);
      assert.equal(by(field)!.text, undefined, `${field} has no text`);
    }
    assert.equal(elements.some((element) => element.tag === "option" || element.selector.includes("typed")), false);
    assert.equal(by("#mixed")?.name, "Item");
    assert.equal(elements.find((element) => element.tag === "h1")?.text, "Snapshot fixture");

    const save = elements.find((element) => element.tag === "button")!;
    assert.equal(save.name, "Save now");
    assert.equal(save.role, "button");
    assert.equal(save.text, "now", "only the element's own text");
    // The selector finds that button again, by the rule the hit test uses.
    const found = await page.targetRect!({ selector: save.selector });
    assert.deepEqual(found, save.bounds);
    const hit = await page.point({ x: save.bounds.x + save.bounds.width - 3, y: save.bounds.y + 3 });
    assert.equal(hit.selector, save.selector);

    // Over the cap the largest boxes go first; the rest keep document order.
    assert.equal(elements[0]!.selector, "#wrap");
    const capped = (await page.elements!(elements.length - 1)).elements as unknown as Listed[];
    assert.deepEqual(capped.map((element) => element.selector), elements.slice(1).map((element) => element.selector));
    assert.deepEqual((await page.elements!(0)).elements, []);

    await page.scroll(0, 120);
    // A wheel scroll lands a moment after the call returns.
    let scrolled = await page.elements!(400);
    for (let tries = 0; tries < 100 && scrolled.scroll.y === 0; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      scrolled = await page.elements!(400);
    }
    assert.equal(scrolled.scroll.y > 0, true);
    for (const element of scrolled.elements as unknown as Listed[]) {
      const { x, y, width, height } = element.bounds;
      assert.equal(x >= 0 && y >= 0 && x + width <= 800 && y + height <= 600, true, element.selector);
    }
  } finally {
    await page.close();
  }
};

test("Playwright engine: typed text never leaves, hidden elements are absent", { skip }, async () => {
  await check(playwright);
});

test("native Desktop driver evaluates the same script", { skip }, async () => {
  await check(createNativeDriver(fixture.host));
});
