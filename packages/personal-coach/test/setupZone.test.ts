import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

test("the time zone the beginning sends is the current IANA name when the engine reports an old one", async () => {
  const { localTimeZone } = await import("../widgets/coachTime.ts");
  const real = Intl.DateTimeFormat;
  const fake = (zone: string) => ({ resolvedOptions: () => ({ timeZone: zone }) });
  try {
    (Intl as { DateTimeFormat: unknown }).DateTimeFormat = () => fake("Europe/Kiev");
    assert.equal(localTimeZone(), "Europe/Kyiv");
    (Intl as { DateTimeFormat: unknown }).DateTimeFormat = () => fake("America/New_York");
    assert.equal(localTimeZone(), "America/New_York");
  } finally { (Intl as { DateTimeFormat: unknown }).DateTimeFormat = real; }
});
