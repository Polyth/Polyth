// Settings → Appearance → Window layout: the preference record, the resolver
// that decides where each former top-bar group lives, and the CSS contract
// that keeps the full-height geometry out of the classic shell.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parseUiSettings, UI_DEFAULTS, SHELL_LAYOUTS } from "../src/uiPrefs.ts";
import { HOST_CSS_LAYERS } from "../src/cssLayers.ts";
import { bareBarShown, resolveShellLayout, shellBarReserves, shellColumnGroups } from "../src/shellLayout.ts";
import { offsetInLayer } from "./appearanceLayer.ts";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

test("a fresh window is bare with floating columns; saved profiles keep theirs; parsing is defensive", () => {
  const fresh = parseUiSettings(null);
  // No top bar: the chat between two floating columns, the tools in the
  // launcher strip, search, notifications, Settings and the account at the
  // foot of the navigator's column.
  assert.equal(fresh.shellLayout, "bare");
  assert.equal(UI_DEFAULTS.shellLayout, "bare");
  assert.equal(fresh.shellBarStyle, "spread");
  // Flush columns: a fresh install is the Polyth theme. A record saved while
  // islands were the default keeps them.
  assert.equal(fresh.floatingColumns, false);
  assert.equal(parseUiSettings(JSON.stringify({ shellLayout: "bare" })).floatingColumns, true);
  assert.equal(fresh.shellToolsDock, "end");
  assert.equal(fresh.shellActionsDock, "start");
  // No top bar and no title line over the chat either: the active chat is
  // named by its navigator row.
  assert.equal(fresh.shellTitle, "hidden");
  // An existing profile without the fields keeps the window it was built
  // with: the classic shell, and the actions in the strip if it goes bare.
  const saved = parseUiSettings("{}");
  assert.equal(saved.shellLayout, "classic", "nobody's window changes until they pick a layout");
  assert.equal(saved.shellActionsDock, "end");
  assert.equal(saved.shellTitle, "chat", "a saved profile keeps the title line it had");
  for (const layout of SHELL_LAYOUTS) assert.equal(parseUiSettings(JSON.stringify({ shellLayout: layout })).shellLayout, layout);
  const bogus = parseUiSettings(JSON.stringify({
    shellLayout: "sideways", shellBarStyle: 3, floatingColumns: "yes", shellToolsDock: "top", shellActionsDock: null, shellTitle: "both",
  }));
  assert.equal(bogus.shellLayout, "classic");
  assert.equal(bogus.shellBarStyle, "spread");
  assert.equal(bogus.floatingColumns, true);
  assert.equal(bogus.shellToolsDock, "end");
  assert.equal(bogus.shellActionsDock, "end", "an unreadable field falls back like a missing one");
  assert.equal(bogus.shellTitle, "chat");
  const kept = parseUiSettings(JSON.stringify({
    shellLayout: "bare", shellBarStyle: "island", floatingColumns: false, shellToolsDock: "start", shellActionsDock: "hidden", shellTitle: "hidden",
  }));
  assert.deepEqual(
    [kept.shellLayout, kept.shellBarStyle, kept.floatingColumns, kept.shellToolsDock, kept.shellActionsDock, kept.shellTitle],
    ["bare", "island", false, "start", "hidden", "hidden"],
  );
});

test("the resolver gives every top-bar group one home per layout", () => {
  // Islands are a choice now (a fresh install has flush columns), so the
  // resolver is exercised with them on.
  const prefs = { ...UI_DEFAULTS, floatingColumns: true, shellLayout: "classic" as const };
  // Tablets and phones always keep their own headers.
  for (const mode of ["compact", "phone"] as const) {
    assert.equal(resolveShellLayout({ ...prefs, shellLayout: "bare" }, mode).layout, "classic");
  }
  const classic = resolveShellLayout(prefs, "wide");
  assert.deepEqual(
    [classic.layout, classic.tools, classic.actions, classic.account, classic.title, classic.floating],
    ["classic", "bar", "bar", "bar", true, false],
  );
  const columns = resolveShellLayout({ ...prefs, shellLayout: "columns", shellBarStyle: "island" }, "wide");
  assert.deepEqual(
    [columns.layout, columns.barStyle, columns.tools, columns.actions, columns.account, columns.floating],
    ["columns", "island", "bar", "bar", "bar", true],
  );
  const bare = resolveShellLayout({
    ...prefs, shellLayout: "bare", shellToolsDock: "start", shellActionsDock: "hidden", shellTitle: "hidden", floatingColumns: false,
  }, "wide");
  assert.deepEqual(
    [bare.layout, bare.tools, bare.actions, bare.account, bare.title, bare.floating],
    ["bare", "start", "hidden", "start", false, false],
  );
  // Hidden actions leave the account at the navigator's foot, still reachable.
  assert.deepEqual(shellColumnGroups(bare, "start"), { tools: true, actions: false, account: true });
  assert.deepEqual(shellColumnGroups(bare, "end"), { tools: false, actions: false, account: false });
  // The account menu travels with search and notifications.
  for (const side of ["start", "end"] as const) {
    const docked = resolveShellLayout({ ...prefs, shellLayout: "bare", shellActionsDock: side }, "wide");
    assert.equal(docked.account, side);
    const other = side === "start" ? "end" : "start";
    assert.deepEqual(shellColumnGroups(docked, side), { tools: docked.tools === side, actions: true, account: true });
    assert.equal(shellColumnGroups(docked, other).account, false);
  }
  // In the bar layouts no column hosts a group.
  assert.deepEqual(shellColumnGroups(columns, "end"), { tools: false, actions: false, account: false });
  // Between the columns, search, notifications and the account may leave the
  // bar for either column's foot, together; the tools stay in the bar, and
  // the No-bar choice does not leak in.
  for (const side of ["start", "end"] as const) {
    const docked = resolveShellLayout({
      ...prefs, shellLayout: "columns", shellBarActionsDock: side, shellActionsDock: "hidden", shellToolsDock: "start",
    }, "wide");
    assert.deepEqual([docked.layout, docked.tools, docked.actions, docked.account], ["columns", "bar", side, side]);
    assert.deepEqual(shellColumnGroups(docked, side), { tools: false, actions: true, account: true });
  }
  assert.equal(UI_DEFAULTS.shellBarActionsDock, "bar", "the bar keeps them until the person moves them");
  assert.equal(parseUiSettings(JSON.stringify({ shellBarActionsDock: "nowhere" })).shellBarActionsDock, "bar");
  assert.equal(parseUiSettings(JSON.stringify({ shellBarActionsDock: "end" })).shellBarActionsDock, "end");
  // Tablets keep their header whatever the wide window chose.
  assert.equal(resolveShellLayout({ ...prefs, shellLayout: "columns", shellBarActionsDock: "end" }, "compact").account, "bar");
  // The full-height navigators start with their own controls: the Polyth mark
  // has no home outside the classic bar, in Columns as well as No bar.
  assert.equal(Object.hasOwn(columns, "brand"), false);
  assert.equal(Object.hasOwn(bare, "brand"), false);
});

test("full-height geometry is a token-only layer that never touches the classic shell", async () => {
  const [css, main, app] = await Promise.all([
    read("../src/shellLayout.css"),
    read("../src/main.tsx"),
    read("../src/App.tsx"),
  ]);
  // Loaded after the theme style recipes, so it composes with all of them.
  assert.ok(main.indexOf('import "./shellLayout.css"') > main.indexOf('import "./liquidGlassTheme.css"'));
  // App owns the one attribute CSS reads, for the shell mode it rendered.
  assert.match(app, /usePublishShellLayout\(resolveShellLayout\(ui, shellMode\)\)/);
  // Colours and materials stay with the theme: no literal colours here.
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, "no hex colours");
  assert.doesNotMatch(css.replace(/color-mix\([^;]*\)/g, ""), /\brgba?\(/, "no literal rgb colours");
  // Every shell rule is gated on a full-height layout; classic is untouched.
  const shellRules = css.match(/^[^\n{}@/]*(?:\.app\b|\.app-shell|\.railbar|\.sidebar\b)[^\n{]*\{/gm) ?? [];
  assert.ok(shellRules.length > 0);
  for (const rule of shellRules) {
    // The island capsule exists only while the island bar renders.
    assert.match(rule, /body(?:\.desktop-app)?[^ ]*\[data-shell-(?:layout|floating)|\.sidebar-project-rail:has|\.sidebar-collapsed-rail|> \.shell-island/, `scoped: ${rule.trim()}`);
  }
  assert.doesNotMatch(css, /data-shell-layout="classic"/, "classic has no rules of its own");
});

test("in the full-height layouts the layout's column geometry outranks every look", async () => {
  const [css, looks] = await Promise.all([read("../src/shellLayout.css"), read("../src/shellLooks.css")]);
  // A look once shaped the classic columns with its own margins (the
  // Monoliths' workspace margins once let the bar cover the chat), so the
  // geometry the layout depends on restates itself above them, in the looks
  // layer where the two meet by specificity.
  const strong = (selector: string, declaration: string) => {
    let at = css.indexOf(`${selector} {`);
    while (at >= 0 && !offsetInLayer(css, at, "looks")) at = css.indexOf(`${selector} {`, at + 1);
    assert.ok(at >= 0, `no rule ${selector} in the looks layer`);
    assert.ok(css.slice(at, css.indexOf("}", at)).includes(declaration), `${selector} lacks ${declaration}`);
  };
  const full = 'body:is([data-shell-layout="columns"], [data-shell-layout="bare"]) .app-shell';
  strong(`${full} > .workspace`, "margin-block-start: var(--shell-bar-block);");
  strong(`${full} > .sidebar`, "margin-block: var(--shell-edge);");
  strong(`${full} > .sidebar`, "height: auto;");
  // A leaving window keeps the open box until it is gone.
  strong(`${full} > .railbar:is(.railbar-open, [data-rail-motion="exiting"]):not(:has(> .rail-fullscreen))`, "margin-block: var(--shell-edge);");
  // Air and Obsidian start-align their classic strip; the full-height strip
  // stretches whatever the look says.
  strong(`${full} > .railbar:not(.railbar-open):not([data-rail-motion="exiting"])`, "align-self: stretch;");
  strong(
    'body[data-shell-floating="true"]:is([data-shell-layout="columns"], [data-shell-layout="bare"]) .app-shell > .sidebar',
    "border-radius: var(--look-column-radius, var(--radius-surface));",
  );
  // Under a look the island takes the look's own bar material (shellLooks.css
  // 3c), never a colour from this geometry layer.
  assert.match(looks, /\.app > \.header > \.shell-island \{\n  background: var\(--look-bar\);/);
  // The rest of the file stays in base: only the restated geometry joins the looks.
  assert.equal(HOST_CSS_LAYERS["shellLooks.css"], "looks");
  assert.equal(HOST_CSS_LAYERS["shellLayout.css"], undefined, "the file is base; the restated geometry is an explicit looks block");
  assert.doesNotMatch(css, /--look-bar/, "the bar's material stays with the looks");
});

test("the bar between full-height columns stops a column gap before the strip and a floating window", () => {
  // Workspace lane 340–1440, column gap 8: the idle strip overlays 1397–1440.
  const lane = { left: 340, right: 1440 };
  assert.deepEqual(shellBarReserves(lane, [{ left: 1397, right: 1440 }], 8), { left: 0, right: 51 });
  // A floating window (960–1397) beside the strip pushes the bar's end in
  // front of the window, so the title and header actions stay uncovered.
  assert.deepEqual(shellBarReserves(lane, [{ left: 1397, right: 1440 }, { left: 960, right: 1397 }], 8), { left: 0, right: 488 });
  // Mirrored shell: the strip overlays the lane's start.
  assert.deepEqual(shellBarReserves({ left: 0, right: 1100 }, [{ left: 0, right: 43 }], 8), { left: 51, right: 0 });
  // A pinned window takes its own lane and a closed one has no box.
  assert.deepEqual(shellBarReserves(lane, [{ left: 1440, right: 1880 }, { left: 0, right: 0 }], 8), { left: 0, right: 0 });
});

test("a docked group with nothing on it is not a bar, but is one while a launcher is dragged", async () => {
  const css = await read("../src/shellLayout.css");
  const scope = '[data-shell-layout="columns"], [data-shell-layout="bare"]';
  const docked = {
    // The tools rail renders itself in edit mode, so it needs no exception;
    // the actions rail's pencil must survive, so it has one.
    tools: { selector: `.shell-dock:empty`, editMode: true, duringDrag: false },
    actions: { selector: `.shell-dock--actions:not(:has([data-rail-item], [data-rail-slot]))`, editMode: false, duringDrag: true },
    head: { selector: `.shell-column-head:not(:has(.view-switcher, [data-rail-item], [data-rail-slot]))`, editMode: false, duringDrag: false },
    foot: { selector: `.shell-column-foot:not(:has([data-rail-item], [data-rail-slot], .shell-column-account))`, editMode: false, duringDrag: true },
  };
  // Read the declarations of the rule a selector belongs to (its selector
  // list ends at the rule's opening brace).
  const block = (selector: string) => {
    const at = css.indexOf(selector);
    assert.ok(at >= 0, `missing rule ${selector}`);
    const open = css.indexOf("{", at);
    const close = css.indexOf("}", open);
    assert.ok(open >= 0 && close > open, `unterminated rule ${selector}`);
    return css.slice(open, close);
  };
  for (const [name, { selector, editMode, duringDrag }] of Object.entries(docked)) {
    // An empty group reserves no space in a window layout...
    const hidden = `${editMode ? "body:is" : "body:not([data-ui-editing]):is"}(${scope}) ${selector}`;
    assert.ok(block(hidden).includes("display: none"), `${name} is hidden while empty`);
    // ...but the actions bar and its row come back as the landing strip while
    // a drag is in the air, so the first launcher dropped there has somewhere
    // to land. The tools bar needs no rule: its rail renders itself while a
    // drag offers it an icon (`receiving`), which un-empties the dock.
    const restoreSelector = `body[data-rail-dragging]:is(${scope}) ${selector}`;
    if (duringDrag) assert.ok(block(restoreSelector).includes("display: flex"), `${name} returns for a drag`);
    else assert.ok(!css.includes(restoreSelector), `${name} stays hidden for a drag, keeping unrelated drags still`);
  }
  // Edit mode keeps the rows and the actions dock: the pencil in a group
  // emptied of its last item is the way to add one back.
  assert.ok(!css.includes(`body:is(${scope}) .shell-column-head`), "the head is not collapsed for edit mode");
  assert.ok(!css.includes(`body:is(${scope}) .shell-dock--actions`), "the actions dock is not collapsed for edit mode");
  // The rows are hidden, never unmounted: rail drag reaches them by zone, and
  // railDrag.ts measures a rail again once it has layout.
  const drag = await read("../src/railDrag.ts");
  assert.match(drag, /if \(box\.width === 0 && box\.height === 0\) return null;/);
});

test("without a title the bare line stands only for a way back, and takes its room only then", async () => {
  const css = (await read("../src/shellLayout.css")).replace(/\/\*[^]*?\*\//g, "").replace(/\s+/g, " ");
  const bare = 'body[data-shell-layout="bare"] .app';
  // A package may own Back, so the header cannot tell an empty line itself.
  assert.ok(css.includes(`${bare} > .header[data-shell-bar="back"]:not(:has(.session-back)) { display: none; }`));
  assert.ok(css.includes(`${bare}:is(:has(> .header[data-shell-bar="title"]), :has(> .header[data-shell-bar="back"] .session-back)) { --shell-bar-block: calc(var(--shell-bar-top) + var(--shell-bar-h)); }`));
  assert.ok(css.includes(`${bare} { --shell-bar-h: var(--control-h); --shell-bar-block: 0px; }`), "any other chat reaches the top");
});

test("two chats side by side leave no empty bare line above their titles", async () => {
  const base = { title: true, splitPresented: false, remote: false };
  assert.equal(bareBarShown(base), true, "a single chat's title draws the line");
  assert.equal(bareBarShown({ ...base, splitPresented: true }), false, "the panes name their chats; nothing is left to reserve room for");
  assert.equal(bareBarShown({ ...base, splitPresented: true, remote: true }), true, "another computer's Polyth still says so");
  assert.equal(bareBarShown({ ...base, title: false }), false, "a hidden title draws nothing");
  // Without the line the panes' titles take its place, from the bar tokens;
  // the overview stays mounted for the focused pane's title.
  const css = await read("../src/components/workspace/SessionSplitView.css");
  const rule = css.slice(css.indexOf('body:not(.desktop-app)[data-shell-layout="bare"] .app:not(:has(> .header[data-shell-bar="title"])) .session-split-header'));
  const body = rule.slice(rule.indexOf("{"), rule.indexOf("}"));
  assert.match(body, /margin-block-start: var\(--shell-bar-top\);/);
  assert.match(body, /block-size: max\(var\(--split-header-h\), var\(--shell-bar-h\)\);/);
  const header = await read("../src/components/Header.tsx");
  assert.match(header, /splitPresented && session && <DesktopSessionStatus showTrigger=\{false\} \/>/);
});
