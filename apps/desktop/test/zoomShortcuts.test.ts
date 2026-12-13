import assert from "node:assert/strict";
import test from "node:test";
import { extraZoomShortcuts } from "../src/zoomShortcuts.ts";

test("Windows and Linux get Ctrl+= and the numeric keypad for page zoom", () => {
  for (const platform of ["win32", "linux"] as const) {
    const byAccelerator = new Map(extraZoomShortcuts(platform).map((item) => [item.accelerator, item]));
    assert.equal(byAccelerator.get("CommandOrControl+=")?.role, "zoomIn", `${platform}: Ctrl+= zooms in`);
    assert.equal(byAccelerator.get("CommandOrControl+numadd")?.role, "zoomIn", `${platform}: Ctrl+Numpad+ zooms in`);
    assert.equal(byAccelerator.get("CommandOrControl+numsub")?.role, "zoomOut", `${platform}: Ctrl+Numpad- zooms out`);
    assert.equal(byAccelerator.get("CommandOrControl+num0")?.role, "resetZoom", `${platform}: Ctrl+Numpad0 resets`);
    for (const item of byAccelerator.values()) assert.equal(item.visible, false, "the menu shows each action once");
  }
});

test("macOS adds nothing to its own zoom key equivalents", () => {
  assert.deepEqual(extraZoomShortcuts("darwin"), []);
});
