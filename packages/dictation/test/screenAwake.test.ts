// Dictation keeps the screen on: a phone that locks mid-sentence hides the
// page, and a hidden page stops hearing.
import test from "node:test";
import assert from "node:assert/strict";
import { keepScreenAwake } from "../widgets/screenAwake.ts";

class FakeDoc {
  visibilityState: DocumentVisibilityState = "visible";
  listeners = new Set<() => void>();
  addEventListener(_type: string, listener: () => void) { this.listeners.add(listener); }
  removeEventListener(_type: string, listener: () => void) { this.listeners.delete(listener); }
  show(state: DocumentVisibilityState) {
    this.visibilityState = state;
    for (const listener of [...this.listeners]) listener();
  }
}

function fakeLock(options: { refuse?: boolean } = {}) {
  const held: Array<{ released: boolean; release(): Promise<void> }> = [];
  let requests = 0;
  return {
    held,
    requests: () => requests,
    wakeLock: {
      request(type: "screen") {
        assert.equal(type, "screen");
        requests += 1;
        if (options.refuse) return Promise.reject(new Error("NotAllowedError"));
        const sentinel = {
          released: false,
          async release() { sentinel.released = true; },
        };
        held.push(sentinel);
        return Promise.resolve(sentinel);
      },
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("holds the screen while dictating and lets go when it ends", async () => {
  const doc = new FakeDoc();
  const lock = fakeLock();
  const release = keepScreenAwake({ wakeLock: lock.wakeLock }, doc as unknown as Document);
  await settle();
  assert.equal(lock.held.length, 1);
  assert.equal(lock.held[0]!.released, false);
  release();
  assert.equal(lock.held[0]!.released, true);
  assert.equal(doc.listeners.size, 0, "no listener outlives the dictation");
  release();
});

test("asks again when the page comes back, since the browser dropped the lock", async () => {
  const doc = new FakeDoc();
  const lock = fakeLock();
  const release = keepScreenAwake({ wakeLock: lock.wakeLock }, doc as unknown as Document);
  await settle();
  lock.held[0]!.released = true; // the platform released it while hidden
  doc.show("hidden");
  await settle();
  assert.equal(lock.requests(), 1, "a hidden page is not granted a lock");
  doc.show("visible");
  await settle();
  assert.equal(lock.requests(), 2);
  assert.equal(lock.held[1]!.released, false);
  // Visible again while the lock still holds: no second request.
  doc.show("visible");
  await settle();
  assert.equal(lock.requests(), 2);
  release();
  assert.equal(lock.held[1]!.released, true);
});

test("a lock granted after the dictation ended is released at once", async () => {
  const doc = new FakeDoc();
  const lock = fakeLock();
  const release = keepScreenAwake({ wakeLock: lock.wakeLock }, doc as unknown as Document);
  release();
  await settle();
  assert.equal(lock.held.length, 1);
  assert.equal(lock.held[0]!.released, true);
});

test("without Screen Wake Lock, or when it is refused, dictation runs as before", async () => {
  const doc = new FakeDoc();
  assert.doesNotThrow(() => keepScreenAwake({}, doc as unknown as Document)());
  const refused = fakeLock({ refuse: true });
  const release = keepScreenAwake({ wakeLock: refused.wakeLock }, doc as unknown as Document);
  await settle();
  assert.equal(refused.requests(), 1);
  release();
});
