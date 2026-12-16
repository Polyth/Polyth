// New folder on a project: a compact icon button on the desktop row, and on the
// phone an entry of the project's ⋯ menu, so the phone header keeps the same
// two actions as its pinned card at every scroll position.
import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import type { ReactElement } from "react";

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { NewFolderButton } = await import("../widgets/NewFolderRow.tsx");
const { getFolderCreation, resetFolderCreation } = await import("../widgets/creating.ts");

test("the menu placement is one text-only menu item that closes the menu and starts naming", () => {
  resetFolderCreation();
  const calls: string[] = [];
  const props = {
    projectId: "p1",
    placement: "menu" as const,
    closeMenu: () => calls.push("close"),
    openList: () => calls.push("open"),
  };
  const html = renderToStaticMarkup(createElement(NewFolderButton, props));
  assert.match(html, /^<button[^>]*role="menuitem"/);
  assert.match(html, /class="ui-menu-item[ "]/);
  assert.doesNotMatch(html, /<svg/, "phone ⋯ entries are text only");
  assert.doesNotMatch(html, /session-folders-create"/);

  const item = NewFolderButton(props) as ReactElement<{ onClick: () => void }>;
  item.props.onClick();
  assert.deepEqual(calls, ["close", "open"]);
  assert.deepEqual(getFolderCreation(), { projectId: "p1" });
  resetFolderCreation();
});

test("the row placement stays the compact icon button", () => {
  const html = renderToStaticMarkup(createElement(NewFolderButton, { projectId: "p1", openList: () => {} }));
  assert.match(html, /session-folders-create/);
  assert.doesNotMatch(html, /role="menuitem"/);
});
