// Preloaded (`--import`) into test processes by scripts/run-tests.mjs and
// scripts/run-bounded-check.mjs. A process `node --test` started for one test
// file waits here for a host-wide slot before its file loads and frees it when
// it exits (scripts/test-slots.mjs). Everything else that loads this module
// (the runner itself, tsc, a worker a test forks) passes straight through.
// A slot problem never fails a test: without a usable slot directory the file
// runs ungated.
import { relative } from "node:path";
import { HELD_ENV, RUN_ID_ENV, acquireSlot, listHolders, prepareSlotDir, slotCount, slotDir } from "./test-slots.mjs";

/** First notice after this long, then one a minute. */
const NOTICE_AFTER_MS = 10_000;

if (process.env.NODE_TEST_CONTEXT?.startsWith("child") && !process.env[HELD_ENV]) {
  const slots = slotCount();
  const dir = slotDir();
  if (slots > 0 && prepareSlotDir(dir)) {
    const file = process.argv[1] ? relative(process.cwd(), process.argv[1]) : "?";
    let nextNotice = NOTICE_AFTER_MS;
    try {
      const slot = await acquireSlot({
        dir,
        slots,
        record: { run: process.env[RUN_ID_ENV], cwd: process.cwd(), file },
        onWait(waited) {
          // scripts/run-tests.mjs reports sharing for the whole run.
          if (process.env[RUN_ID_ENV] || waited < nextNotice) return;
          nextNotice = waited + 60_000;
          const others = new Set(listHolders(dir).filter((holder) => holder.run !== process.env[RUN_ID_ENV]).map((holder) => holder.cwd));
          const by = others.size ? ` (also used by ${[...others].join(", ")})` : "";
          process.stderr.write(`[test-slots] ${file}: waited ${Math.round(waited / 1000)} s for one of the host's ${slots} test slots${by}; POLYTH_TEST_SLOTS sets the count.\n`);
        },
      });
      process.env[HELD_ENV] = slot.path;
      process.on("exit", slot.release);
    } catch (error) {
      process.stderr.write(`[test-slots] ${file}: running without a slot (${String(error?.message ?? error)}).\n`);
    }
  }
}
