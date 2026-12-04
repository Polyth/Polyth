// The Voice landing is a thread of stations (You → Listening → Voice): an
// engine that cannot run says so in an amber state with one primary action and
// is never shown as ready; the server's health fields refine the sentence.
import test from "node:test";
import assert from "node:assert/strict";
import { catalog, guideView, mountVoice } from "./voiceDom.ts";

const needs = { languages: ["uk", "en"], mixed: false, privacy: "computer", priority: "balanced" } as const;
const prefs = { guideRevision: catalog.revision, needs };
const keyed = (patch: object) => guideView({
  selection: { listen: "listen.elevenlabs-scribe", listenLabel: "ElevenLabs Scribe", listenReady: false, listenLive: true, speakServer: null, ...patch },
});

test("the landing is a thread: You, Listening and Voice in order, with the facts in words", async () => {
  const page = await mountVoice({ view: guideView() }, {}, prefs);
  try {
    const roles = [...page.container.querySelectorAll(".vp-thread > .vp-st")].map((element) => element.getAttribute("data-voice-role"));
    assert.deepEqual(roles.slice(0, 3), ["you", "listening", "voice"]);
    assert.equal(page.container.querySelector(".vp-glyphs"), null, "no glyph row on the landing");
    assert.match(page.text(), /My languages/);
    assert.doesNotMatch(page.text(), /Languages I speak/);
  } finally {
    await page.close();
  }
});

test("an engine without a key shows an amber state and Add key, never In use or Ready", async () => {
  const page = await mountVoice({ view: keyed({}) }, {}, prefs);
  try {
    const listening = page.container.querySelector('[data-voice-role="listening"]')!;
    assert.ok(listening.querySelector(".vp-role-state"), "the state sentence is shown");
    assert.ok(page.button(/^Add key$/, listening), "the one action sits under the sentence");
    assert.doesNotMatch(listening.textContent ?? "", /In use|Ready/);
  } finally {
    await page.close();
  }
});

test("the server's issue names the vendor: a rejected key asks for a key, an unreachable engine offers Try again", async () => {
  const rejected = await mountVoice({ view: keyed({ listenIssue: "key-rejected", listenReady: true }) }, {}, prefs);
  try {
    const listening = rejected.container.querySelector('[data-voice-role="listening"]')!;
    assert.match(listening.querySelector(".vp-role-state")?.textContent ?? "", /rejected the key/);
    assert.ok(rejected.button(/^Add key$/, listening));
  } finally {
    await rejected.close();
  }
  const unreachable = await mountVoice({ view: keyed({ listenIssue: "unreachable", listenReady: true }) }, {}, prefs);
  try {
    const listening = unreachable.container.querySelector('[data-voice-role="listening"]')!;
    assert.match(listening.querySelector(".vp-role-state")?.textContent ?? "", /Can.t reach/);
    assert.ok(unreachable.button(/^Try again$/, listening));
  } finally {
    await unreachable.close();
  }
});

test("needs-key from the server names the vendor and offers Add key; a non-live engine locks While I talk to its reason", async () => {
  const page = await mountVoice({ view: keyed({ listenIssue: "needs-key", listenLive: false }) }, {}, prefs);
  try {
    const listening = page.container.querySelector('[data-voice-role="listening"]')!;
    assert.match(listening.querySelector(".vp-role-state")?.textContent ?? "", /needs a key/);
    assert.ok(page.button(/^Add key$/, listening));
    assert.match(listening.textContent ?? "", /Text appears after you stop talking/);
    assert.match(page.text(), /returns text after you stop/);
  } finally {
    await page.close();
  }
});
