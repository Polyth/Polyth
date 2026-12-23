import test from "node:test";
import assert from "node:assert/strict";
import { imageMenuItems } from "../src/imageMenu.ts";

test("a right-click on a picture offers Copy Image for the picture under the pointer", () => {
  const copied: Array<[number, number]> = [];
  const contents = { copyImageAt: (x: number, y: number) => { copied.push([x, y]); } };
  const items = imageMenuItems({ mediaType: "image", hasImageContents: true, x: 12, y: 34 }, contents);
  assert.deepEqual(items.map((item) => item.label), ["Copy Image"]);
  items[0]!.click();
  assert.deepEqual(copied, [[12, 34]]);
});

test("text, a video and a picture that did not load offer nothing to copy", () => {
  const contents = { copyImageAt: () => assert.fail("nothing to copy") };
  for (const params of [
    { mediaType: "none", hasImageContents: false },
    { mediaType: "video", hasImageContents: false },
    { mediaType: "image", hasImageContents: false },
  ]) assert.deepEqual(imageMenuItems({ ...params, x: 0, y: 0 }, contents), []);
});
