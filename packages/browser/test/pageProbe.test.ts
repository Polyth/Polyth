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
<select id="pick" size="3"><option>choice one</option><option selected>choice two</option></select>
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

const CONTROLS = `<!doctype html><html><head><title>Controls</title></head><body style="margin:0;font:14px sans-serif">
<input id="full" aria-label="Full" value="typed-private" required>
<input id="blank" aria-label="Blank" aria-invalid="true">
<input id="number" type="number" aria-label="Number" value="4242">
<textarea id="area" aria-label="Area">typed-private area</textarea>
<div id="rich" role="textbox" contenteditable="true" aria-label="Rich">typed-private rich</div>
<div id="bare" contenteditable="true"><h2>typed-private heading</h2><p>typed-private paragraph</p></div>
<input id="pw" type="password" aria-label="Password" value="hunter2-pw" required aria-invalid="true">
<input id="pw-empty" type="password" aria-label="Repeat">
<input id="otp" autocomplete="one-time-code" aria-label="Code" value="918273" required>
<input id="card" autocomplete="billing cc-number" aria-label="Card" value="4111111111111111" disabled>
<select id="exp" autocomplete="cc-exp-month" aria-label="Month"><option>January</option><option selected>Card-Month-Seven</option></select>
<select id="years" autocomplete="cc-exp-year" size="3" aria-label="Year"><option>2027</option><option selected>Card-Year-Nine</option></select>
<table><tr><td id="cell">Login <input id="in-cell" value="cell-private" aria-label="Login"></td>
<td>PIN <input type="password" value="twelve-chars" aria-label="Cell PIN"></td></tr></table>
<label id="lab"><input id="remind" type="checkbox"> Remind me in <input id="days" value="label-private" aria-label="Days"> days</label>
<input id="on" type="checkbox" aria-label="On" checked>
<input id="off" type="checkbox" aria-label="Off" disabled>
<input id="half" type="checkbox" aria-label="Half">
<input id="yes" type="radio" aria-label="Yes" checked>
<div id="toggle" role="switch" aria-checked="true" tabindex="0" aria-label="Toggle">.</div>
<select id="country" aria-label="Country"><option>Poland</option><option selected>Ukraine</option></select>
<select id="many" multiple size="3" aria-label="Many"><option selected>One</option><option>Two</option><option selected>Three</option></select>
<button id="menu" aria-expanded="false">Menu</button><button id="open" aria-expanded="true">Open</button>
<a id="docs" href="/docs/start?token=link-private">Docs</a>
<script>document.getElementById("half").indeterminate = true</script>
</body></html>`;

const COVERED = `<!doctype html><html><head><title>Covered</title></head><body style="margin:0;font:14px sans-serif">
<button id="buy" style="position:absolute;left:300px;top:200px;width:100px;height:40px">Buy</button>
<div id="consent" class="modal" role="dialog" aria-label="Cookie consent, session closed" style="position:fixed;inset:0;background:#0008">
<p class="copy big" style="margin:0;width:100%;height:100%">We value
your "privacy" ${"and we say so at length ".repeat(20)}</p></div></body></html>`;

const VEIL = `<!doctype html><html><body style="margin:0"><button id="buy" style="position:absolute;left:300px;top:200px;width:100px;height:40px">Buy</button>
<div class="veil" style="position:fixed;inset:0"><div contenteditable="true" style="width:100%;height:100%">typed-private note</div></div></body></html>`;

/** Long prose with controls between it, as an article or a docs page. */
const PROSE = `<!doctype html><html><head><title>Prose</title></head><body><main>${Array.from({ length: 30 }, (_, i) =>
  `<h2>Section ${i}</h2><p>Paragraph ${i} ${`of plain words number ${i} that go on `.repeat(8)}</p>
<button>Action ${i}</button> <a href="/page/${i}">Link ${i}</a>`).join("\n")}<input aria-label="Search the docs"></main></body></html>`;

const PAGES: Record<string, string> = { "/controls": CONTROLS, "/covered": COVERED, "/veil": VEIL, "/prose": PROSE };

let server: Server;
let origin = "";
let fixture: Fixture;
let playwright: BrowserDriver;

before(async () => {
  if (skip) return;
  server = createServer((req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(PAGES[req.url ?? ""] ?? PAGE); });
  origin = await new Promise<string>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`));
  });
  fixture = await createFixtureHost(executable!);
  playwright = createChromiumDriver(executable!, { clickTimeoutMs: 1_500 });
});

after(async () => {
  if (skip) return;
  await playwright.close();
  await fixture.dispose();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Listed { selector: string; tag: string; role?: string; name?: string; text?: string; state?: Record<string, unknown>; bounds: { x: number; y: number; width: number; height: number } }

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
    // The chosen option is page content; the list of them is not repeated.
    assert.equal(wire.split("choice").length, 2);
    assert.deepEqual(by("#pick")!.state, { selected: "choice two" });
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

const withPage = async <T>(driver: BrowserDriver, path: string, use: (page: DriverPage) => Promise<T>): Promise<T> => {
  const page = await driver.open({ width: 800, height: 600, deviceScaleFactor: 1, colorScheme: "light", guardNavigation: async () => {} });
  try {
    await page.goto(`${origin}${path}`);
    return await use(page);
  } finally {
    await page.close();
  }
};

const ENGINES: Array<[string, () => BrowserDriver]> = [
  ["Playwright engine", () => playwright],
  ["native Desktop driver", () => createNativeDriver(fixture.host)],
];
const TYPED = /typed-private|hunter2|918273|4111|4242|Card-Month|Card-Year|cell-private|twelve-chars|label-private|link-private|[•●]{2}/;

for (const [name, engine] of ENGINES) {
  test(`${name}: the outline shows the state of each control and no typed text`, { skip }, async () => {
    const digest = await withPage(engine(), "/controls", async (page) => (await page.observe()).accessibilityDigest);
    assert.doesNotMatch(digest, TYPED, digest);
    const lines = digest.split("\n").map((line) => line.trim());
    const has = (line: string) => assert.ok(lines.includes(line), `${line}\n--\n${digest}`);
    has('- textbox "Full" [required] [filled]');
    has('- textbox "Blank" [invalid] [empty]');
    has('- spinbutton "Number" [filled]');
    has('- textbox "Area" [filled]');
    has('- textbox "Rich" [filled]');
    has("- textbox [filled]");
    // Nothing but filled or empty, whatever else the page says of them.
    has('- textbox "Password" [filled]');
    has('- textbox "Repeat" [empty]');
    has('- textbox "Code" [filled]');
    has('- textbox "Card" [filled]');
    has('- combobox "Month"');
    has('- listbox "Year"');
    has('- checkbox "On" [checked]');
    has('- checkbox "Off" [unchecked] [disabled]');
    has('- checkbox "Half" [mixed]');
    has('- radio "Yes" [checked]');
    has('- switch "Toggle" [checked]');
    has('- combobox "Country" [selected: "Ukraine"]');
    has('- option "One" [selected]');
    has('- option "Two"');
    has('- button "Menu" [collapsed]');
    has('- button "Open" [expanded]');
    has('- link "Docs" [url=/docs/start?…]');
  });

  test(`${name}: a password's snapshot is the same whatever its length`, { skip }, async () => {
    await withPage(engine(), "/controls", async (page) => {
      const read = async () => JSON.stringify([(await page.observe()).accessibilityDigest, (await page.elements!(400)).elements]);
      await page.type({ selector: "#pw" }, "ab");
      const short = await read();
      await page.type({ selector: "#pw" }, "a-much-longer-password-value");
      assert.equal(await read(), short);
      assert.doesNotMatch(short, /a-much|"ab"/);
    });
  });

  test(`${name}: listed elements carry the same state`, { skip }, async () => {
    const elements = await withPage(engine(), "/controls", async (page) => (await page.elements!(400)).elements as Array<Record<string, any>>);
    assert.doesNotMatch(JSON.stringify(elements), TYPED);
    const state = (id: string) => elements.find((element) => element.selector === `#${id}`)?.state;
    assert.deepEqual(state("full"), { required: true, value: "filled" });
    assert.deepEqual(state("pw"), { value: "filled" });
    assert.deepEqual(state("pw-empty"), { value: "empty" });
    assert.deepEqual(state("otp"), { value: "filled" });
    assert.deepEqual(state("card"), { value: "filled" });
    assert.equal(state("exp"), undefined);
    assert.deepEqual(state("half"), { checked: "mixed" });
    assert.deepEqual(state("off"), { checked: false, disabled: true });
    assert.deepEqual(state("country"), { selected: "Ukraine" });
    assert.deepEqual(state("many"), { selected: "One, Three" });
    assert.deepEqual(state("menu"), { expanded: false });
    assert.equal(state("lab"), undefined);
  });

  test(`${name}: a covered click names what covers it, in one short quoted line`, { skip }, async () => {
    await withPage(engine(), "/covered", (page) => assert.rejects(page.click({ selector: "#buy" }), (error: Error & { code?: string }) => {
      // The page's own words ("session closed") are not an engine failure.
      assert.equal(error.code, undefined, error.message);
      assert.match(error.message, /element is covered by another element: <p> \.copy\.big "We value your \\"privacy\\" and [^"]*…"/);
      assert.match(error.message, /, inside dialog <div> #consent role=dialog "Cookie consent, session closed", at point \(350, 220\)/);
      assert.equal(error.message.includes("\n"), false);
      assert.ok(error.message.length < 400, String(error.message.length));
      return true;
    }));
  });

  test(`${name}: the cover's typed text stays out, its overlay is named`, { skip }, async () => {
    await withPage(engine(), "/veil", (page) => assert.rejects(page.click({ selector: "#buy" }), (error: Error) => {
      assert.match(error.message, /covered by another element: <div>, inside overlay <div> \.veil, at point/);
      assert.doesNotMatch(error.message, /typed-private/);
      return true;
    }));
  });

  test(`${name}: a text-heavy page keeps every control in a small outline`, { skip }, async () => {
    await withPage(engine(), "/prose", async (page) => {
      const seen = await page.observe();
      for (let i = 0; i < 30; i++) {
        assert.ok(seen.accessibilityDigest.includes(`- button "Action ${i}"`), `Action ${i}`);
        assert.ok(seen.accessibilityDigest.includes(`- link "Link ${i}" [url=/page/${i}]`), `Link ${i}`);
        assert.ok(seen.accessibilityDigest.includes(`- heading "Section ${i}" [level=2]`), `Section ${i}`);
      }
      assert.match(seen.accessibilityDigest, /- textbox "Search the docs" \[empty\]/);
      assert.doesNotMatch(seen.accessibilityDigest, /plain words/);
      assert.match(seen.text, /plain words/);
      const part = await page.observe("button");
      assert.equal(part.accessibilityDigest, '- button "Action 0"');
      const cut = (await page.observe(undefined, { maxAccessibilityChars: 400 })).accessibilityDigest;
      assert.ok(cut.length <= 400);
      const [, left] = /\n…\[(\d+) more lines left out\]$/.exec(cut)!;
      assert.equal(cut.split("\n").length - 1 + Number(left), seen.accessibilityDigest.split("\n").length);
    });
  });
}

test("both engines give one page the same outline", { skip }, async () => {
  for (const path of ["/controls", "/prose", "/"]) {
    const [first, second] = await Promise.all(ENGINES.map(([, engine]) =>
      withPage(engine(), path, async (page) => (await page.observe()).accessibilityDigest)));
    assert.equal(first, second, path);
  }
});
