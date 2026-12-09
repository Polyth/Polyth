import assert from "node:assert/strict";
import { test } from "node:test";

import { arrangeContainers, containerHolds, registerContainers } from "../src/sessionContainers.ts";

const chat = (id: string, folder?: string) => ({ id, ...(folder ? { folder } : {}) });

test("containers nest under their parents and file items; unknown keys stay loose", () => {
  const { roots, loose } = arrangeContainers(
    [
      { key: "voice", label: "Voice" },
      { key: "bugs", parentKey: "voice", label: "Bugs" },
      { key: "design", label: "Design" },
    ],
    [chat("a", "voice"), chat("b", "bugs"), chat("c"), chat("d", "gone"), chat("e", "bugs")],
    (item) => item.folder,
  );

  assert.deepEqual(roots.map((node) => node.container.key), ["voice", "design"]);
  const voice = roots[0]!;
  assert.deepEqual(voice.items.map((item) => item.id), ["a"]);
  assert.deepEqual(voice.children.map((node) => [node.container.key, node.depth]), [["bugs", 1]]);
  assert.deepEqual(voice.children[0]!.items.map((item) => item.id), ["b", "e"]);
  assert.equal(voice.total, 3);
  assert.equal(roots[1]!.total, 0);
  assert.deepEqual(loose.map((item) => item.id), ["c", "d"]);
  assert.equal(containerHolds(voice, (item) => item.id === "e"), true);
  assert.equal(containerHolds(roots[1]!, (item) => item.id === "e"), false);
});

test("a container with a missing, self or cyclic parent stands at the top", () => {
  const { roots } = arrangeContainers(
    [
      { key: "orphan", parentKey: "nowhere", label: "Orphan" },
      { key: "self", parentKey: "self", label: "Self" },
      { key: "x", parentKey: "y", label: "X" },
      { key: "y", parentKey: "x", label: "Y" },
      { key: "orphan", label: "Duplicate key is ignored" },
    ],
    [],
    () => undefined,
  );

  assert.deepEqual(roots.map((node) => node.container.label), ["Orphan", "Self", "X", "Y"]);
  assert.ok(roots.every((node) => node.depth === 0 && node.children.length === 0));
});

test("one container definition is active at a time and the next takes over", () => {
  const first = { id: "first", containersOf: () => [], containerOf: () => undefined };
  const second = { id: "second", containersOf: () => [], containerOf: () => undefined };
  const releaseFirst = registerContainers(first);
  const releaseSecond = registerContainers(second);
  assert.throws(() => registerContainers({ ...first }), /already registered/);
  releaseFirst();
  releaseSecond();
  assert.throws(() => registerContainers({ id: "", containersOf: () => [], containerOf: () => undefined }));
});
