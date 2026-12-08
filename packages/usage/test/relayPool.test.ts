import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./tsxHooks.mjs", import.meta.url);
const { createElement } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { RelayPoolCard, relayPoolSentence } = await import("../widgets/usage/RelayPoolCard.tsx");
const { placeRelayBlocks, relayBlockId } = await import("../widgets/usage/limitsModel.ts");
const { relayBadgeFor, nextRefill, includedMembers, relayMemberHarnesses, withDefaultName } = await import("../widgets/usage/relayClient.ts");

const now = new Date(2026, 10, 25, 12, 0).getTime();
const relay = {
  id: "claude-relay", family: "claude", label: "Claude Code",
  members: [
    { harnessId: "claude-max", name: "Claude Code · Max", included: true, position: 3, state: "exhausted", reason: "limit", refillsAt: now + 7 * 3_600_000, tightest: { label: "5h", remaining: 0, resetsAt: now + 7 * 3_600_000 } },
    { harnessId: "claude", name: "Claude Code", included: true, position: 1, state: "now", tightest: { label: "5h", remaining: 0.62 } },
    { harnessId: "claude-iryna", name: "Claude Code · Iryna", included: true, position: 2, state: "next" },
    { harnessId: "claude-team", name: "Claude Code · Team", included: false, state: "skipped" },
  ],
} as never;

test("pool members sort by plan position and the sentence names now, next and the refill with no percentage", () => {
  assert.deepEqual(includedMembers(relay).map((member) => member.harnessId), ["claude", "claude-iryna", "claude-max"]);
  const sentence = relayPoolSentence(relay, now);
  assert.match(sentence, /^Claude Code runs now · then Iryna · Max refills /);
  assert.doesNotMatch(sentence, /%/);
  assert.equal(nextRefill(relay)?.member.harnessId, "claude-max");
});

test("pool card lists included members as a queue in plan order, marks unknown readings and renders nothing without members", () => {
  const html = renderToStaticMarkup(createElement(RelayPoolCard, { relay, now }));
  assert.match(html, /Claude Code · Relay/);
  assert.match(html, /3 accounts, in turn/);
  assert.deepEqual([...html.matchAll(/data-member="([^"]+)"/g)].map((match) => match[1]), ["claude", "claude-iryna", "claude-max"]);
  assert.match(html, /data-state="now"/);
  assert.match(html, /no reading/);
  assert.match(html, /62% left/);
  assert.match(html, /refills /);
  // The meter fills as the account is spent, like every limit bar on the page;
  // an exhausted account reads full.
  assert.match(html, /data-member="claude"[\s\S]*?inline-size:38%/);
  assert.match(html, /data-member="claude-max"[\s\S]*?inline-size:100%/);
  // Rows say who runs and who follows; the sentence speaks only when nobody can.
  assert.doesNotMatch(html, /usage-relay-sentence/);
  // Without the members' own readings there is nothing to open.
  assert.doesNotMatch(html, /aria-expanded/);
  assert.equal(renderToStaticMarkup(createElement(RelayPoolCard, { relay: { ...(relay as object), members: [] } as never, now })), "");
});

test("with every account out the card says so and names the next refill", () => {
  const out = { ...(relay as object), members: (relay as { members: object[] }).members.map((member) => ({ ...member, state: "exhausted" })) } as never;
  const html = renderToStaticMarkup(createElement(RelayPoolCard, { relay: out, now }));
  assert.match(html, /usage-relay-sentence ui-meta">Every account is out of limit · Max refills /);
});

test("only the included members of a rotating Relay fold into its card", () => {
  assert.deepEqual([...relayMemberHarnesses([relay])].sort(), ["claude", "claude-iryna", "claude-max"]);
  const lone = { ...(relay as object), members: [{ harnessId: "codex", name: "Codex", included: true, position: 1, state: "now" }] } as never;
  assert.equal(relayMemberHarnesses([lone]).size, 0);
});

test("per-account cards get a Relay badge only for included members", () => {
  assert.deepEqual(relayBadgeFor([relay], "claude-iryna"), { n: 2, state: "next" });
  assert.equal(relayBadgeFor([relay], "claude-team"), undefined);
});

test("the family's own login reads Default in the pool", () => {
  const input = relay as Parameters<typeof withDefaultName>[0];
  const named = withDefaultName(input);
  assert.equal(named.members.find((member) => member.harnessId === "claude")?.name, "Default");
  assert.equal(named.members.find((member) => member.harnessId === "claude-iryna")?.name, input.members.find((member) => member.harnessId === "claude-iryna")?.name);
});

test("a Relay's card sits above its first account until it is moved, then at its saved place", () => {
  const sources = ["codex", "claude", "claude-iryna", "gemini"];
  const relays = [{ id: relayBlockId("Claude-Relay"), members: ["claude-iryna", "claude"] }];
  assert.equal(relays[0]!.id, "relay:claude-relay");
  assert.deepEqual(placeRelayBlocks(sources, relays), ["codex", "relay:claude-relay", "claude", "claude-iryna", "gemini"]);
  // No account reported yet: the card leads the list.
  assert.deepEqual(placeRelayBlocks(sources, [{ id: "relay:x", members: [] }]), ["relay:x", ...sources]);
  // Saved below every source.
  assert.deepEqual(
    placeRelayBlocks(sources, relays, [...sources, "relay:claude-relay"]),
    [...sources, "relay:claude-relay"],
  );
  // Saved between two sources.
  assert.deepEqual(
    placeRelayBlocks(sources, relays, ["codex", "claude", "relay:claude-relay", "claude-iryna", "gemini"]),
    ["codex", "claude", "relay:claude-relay", "claude-iryna", "gemini"],
  );
});

test("several Relays each start beside their own accounts and each can be saved anywhere", () => {
  const sources = ["codex", "codex-work", "claude", "claude-max", "gemini"];
  const relays = [
    { id: relayBlockId("claude-relay"), members: ["claude", "claude-max"] },
    { id: relayBlockId("codex-relay"), members: ["codex-work", "codex"] },
  ];
  assert.deepEqual(
    placeRelayBlocks(sources, relays),
    ["relay:codex-relay", "codex", "codex-work", "relay:claude-relay", "claude", "claude-max", "gemini"],
  );
  // One Relay moved to the end, the other above it: both read back from the saved order.
  const saved = ["codex", "codex-work", "claude", "claude-max", "gemini", "relay:claude-relay", "relay:codex-relay"];
  assert.deepEqual(placeRelayBlocks(sources, relays, saved), saved);
});

test("a signed-out account says so and draws no fill", () => {
  const signedOut = {
    ...(relay as object),
    members: [
      { harnessId: "claude", name: "Claude Code", included: true, position: 1, state: "now", tightest: { label: "5h", remaining: 0.5 } },
      { harnessId: "claude-iryna", name: "Claude Code · Iryna", included: true, position: 2, state: "skipped", reason: "signed-out", tightest: { label: "5h", remaining: 0.9 } },
    ],
  } as never;
  const html = renderToStaticMarkup(createElement(RelayPoolCard, { relay: signedOut, now }));
  const row = html.slice(html.indexOf('data-member="claude-iryna"'));
  assert.match(row, /signed out/);
  assert.doesNotMatch(row, /90% left|inline-size/);
  assert.doesNotMatch(row, /data-unknown/);
});
