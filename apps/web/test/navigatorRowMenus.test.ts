import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

/** The source of one entry-list literal, from its opening `[` to the match. */
function entryList(source: string, start: RegExp): string {
  const match = start.exec(source);
  assert.ok(match, `entry list ${start} not found`);
  const open = source.indexOf("[", match.index + match[0].length);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "[") depth += 1;
    else if (char === "]" && --depth === 0) return source.slice(open, index + 1);
  }
  throw new Error(`entry list ${start} is not closed`);
}

/** Rows whose fields before `onSelect` name no icon. */
function rowsWithoutIcon(list: string): string[] {
  return [...list.matchAll(/id: "([^"]+)",([\s\S]*?)\bonSelect:/g)]
    .filter(([, , fields]) => !/\bicon: /.test(fields ?? ""))
    .map(([, id]) => id ?? "");
}

test("the navigator's project menu is compact, draws an icon on every row and copies the project's path", async () => {
  const source = await read("../src/components/Sidebar.tsx");
  const list = entryList(source, /const projectMenuEntries = \(p: Project\): MenuEntry\[\] =>/);
  assert.deepEqual(rowsWithoutIcon(list), []);
  assert.match(list, /id: "copy-path",\s*label: tr\("sidebar\.copyProjectPath"\),\s*icon: CopyIcon,/);
  assert.match(source, /copyText\(p\.path\)\) announce\(tr\("sidebar\.projectPathCopied"\)\)/);
  // A people room keeps a file as its path: nothing to copy there.
  assert.match(list, /\.\.\.\(p\.people \? \[\] : \[\{\s*id: "copy-path"/);
  // Both the tree card's menu and the rail's.
  assert.equal(source.match(/returnFocusRef=\{projectMenuReturnRef\}\s*compact\s*entries=\{projectMenuEntries\(/g)?.length, 2);
});

test("the navigator's chat menu is compact and draws an icon on every row", async () => {
  const source = await read("../src/components/sidebar/SessionList.tsx");
  const list = entryList(source, /const menuEntries: MenuEntry\[\] =/);
  for (const id of ["rename", "fork", "continue-private", "split", "new-window", "copy", "export-markdown", "pin", "share"]) {
    assert.match(list, new RegExp(`id: "${id}",[^}]*?icon: `), `${id} has an icon`);
  }
  assert.match(source, /useSessionMoveEntry\(\{[\s\S]*?icon: true,\s*\}\)/);
  assert.match(list, /chatMuteEntry\(s, \(\) => void toggleMute\(\), \{ icon: true \}\)/);
  assert.match(list, /chatExitEntries\(s, \{ manage, canArchive: verbs\.archive, canDelete: verbs\.delete, icons: true \}/);
  // Pointer shortcuts are the row's tooltip, not a second line.
  assert.match(list, /hint: tr\("split\.altClickHint"\)/);
  assert.match(list, /hint: tr\("window\.shiftClickHint"\)/);
  assert.doesNotMatch(list, /detail: tr\("(?:split\.altClickHint|window\.shiftClickHint)"\)/);
  assert.match(source, /<Menu[\s\S]*?flat\s*compact\s*entries=\{menuEntries\}/);
});

test("drill-in exits carry icons too, and Menu draws compact rows and row hints", async () => {
  const [exits, menu, css] = await Promise.all([
    read("../src/chatExits.ts"),
    read("../src/components/ui/Menu.tsx"),
    read("../src/styles.css"),
  ]);
  for (const id of ["archive-everyone", "archive-me", "ask-archive", "ask-delete"]) {
    assert.match(exits, new RegExp(`id: "${id}",[^}]*?\\.\\.\\.icon\\(`), `${id} has an icon`);
  }
  assert.match(menu, /\$\{compact \? " ui-menu--compact" : ""\}/);
  assert.match(menu, /title=\{entry\.hint\}/);
  // Outranks an interface style's own menu rules (html[data-theme-style] .ui-menu…).
  assert.match(css, /\.ui-popover\.ui-menu\.ui-menu--compact \{ min-width: 160px; --menu-row-gap: 0px; \}/);
  assert.match(css, /\.ui-menu\.ui-menu--compact \.ui-menu-item \{[^}]*min-height: max\(26px, var\(--hit-min\)\)/);
});
