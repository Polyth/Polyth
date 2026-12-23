// Live-gate fixture: isolated, synthetic, disposable.
// Builds a throwaway git project, an isolated Polyth data dir with seeded
// session logs covering the layout gate's states — a rich mixed-content
// conversation (markdown, code, long URL, RTL, reasoning, tool work, usage
// footer), a >150-row session for suffix-window/anchor gates, an empty
// session — plus a bin dir whose `opencode` wrapper launches the shared
// synthetic fake. Live stream/work sessions are created through Polyth's real
// session-create path so their durable runtime binding is genuine.
// Every run gets a root of its own; the gate removes it when it is done.
//
// Usage: imported by timelineLayout.live.ts (buildTimelineLayoutFixture()),
//        or run directly: node apps/web/test/timelineLayoutFixtureSetup.mjs
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../../..");

export const RUN_ROOT = mkdtempSync(join(tmpdir(), "polyth-timeline-layout-"));
export const FIXTURE_ROOT = join(RUN_ROOT, "project");
export const FIXTURE_DATA = join(RUN_ROOT, "data");
export const FIXTURE_HOME = join(RUN_ROOT, "home");
export const FIXTURE_BIN = join(RUN_ROOT, "bin");
export const OC_SEED = join(FIXTURE_DATA, "oc-seed.json");
export const OC_STATE = join(FIXTURE_DATA, "oc-state.json");
export const PROJECT_ID = "tl01-project";

export const SESSIONS = {
  rich: "tl01-rich",
  many: "tl01-many",
  empty: "tl01-empty",
  stream: "tl01-stream",
  work: "tl01-work",
};

/** How many user/assistant turns the many-rows session seeds (2 rows each —
 *  strictly more than the 150-row suffix window). */
export const MANY_TURNS = 90;

// Deterministic synthetic conversation for the rich session. Every string is
// synthetic; the RTL pair exercises dir=auto and logical alignment.
export const TEXTS = {
  u1: "Outline the timeline layout fixture and list what it must cover.",
  a1: [
    "The synthetic fixture covers the required content states:",
    "",
    "- ordinary markdown prose with a **bold** and an *italic* span",
    "- a nested list level\n  - inner item one\n  - inner item two",
    "- a final paragraph long enough to wrap across several rendered lines so",
    "  the centered reading measure and the unboxed assistant prose are both",
    "  observable at every audited viewport width and zoom level.",
  ].join("\n"),
  u2: "Show a fenced code block wider than the reading column.",
  a2: [
    "Here is an intrinsically wide fenced block; only it may scroll:",
    "",
    "```ts",
    "export const wide = (a: number, b: number, c: number, d: number, e: number, f: number, g: number): number => a + b + c + d + e + f + g; // deliberately-long-single-line-to-force-internal-horizontal-scrolling",
    "```",
    "",
    "The page itself must never scroll horizontally.",
  ].join("\n"),
  reasoning: "Synthetic reasoning: check the wide block against the overflow contract before answering.",
  u3: "Paste a long unbroken URL so wrapping is observable.",
  a3: `The long token wraps without page overflow: https://example.invalid/synthetic/${"segment/".repeat(18)}${"x".repeat(160)}`,
  u4: "ما هو سلوك النص من اليمين إلى اليسار في هذا المخطط؟",
  a4: "النص العربي يلتف بشكل صحيح داخل عمود القراءة، ويحافظ التخطيط على المحاذاة المنطقية دون أي تمرير أفقي للصفحة.",
  u5: "Run the synthetic tool and summarize its output.",
  a5: "The synthetic tool listed two files; the work card above stays chronological and collision-free.",
  u6: "Close the conversation with a final summary.",
  a6: "Final synthetic summary: every content state rendered inside the centered measure with the reserved utilities outside the scroll root.",
};

/** Claim the installation. The control plane only bootstraps into an empty
 *  data dir, so this comes before anything is seeded. */
async function claimAuthority(origin) {
  const { createCanonicalSecurity } = await import(join(REPO_ROOT, "packages/server/src/canonicalSecurity.ts"));
  const security = createCanonicalSecurity({ dataDir: FIXTURE_DATA, origin, localOnly: true });
  const claim = security.identity.setup.issueClaim();
  const binding = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  security.identity.setup.bindClaim(claim.token, binding);
  const recovery = security.identity.setup.prepareRecovery(claim.token, binding);
  const owner = await security.identity.setup.complete({
    claimToken: claim.token,
    browserBinding: binding,
    name: "Timeline Layout Gate",
    organizationName: "Timeline Layout Gate",
    login: "timeline-layout",
    password: `TimelineLayout-${randomUUID()}`,
    recoverySetId: recovery.setId,
    recoveryAcknowledged: true,
  });
  /** Register a seeded record where the Space gateway looks it up. */
  const register = (id, kind, receipt, parentId) => {
    const operationId = `fixture-${id}`;
    const { resource } = security.resources.begin({
      operationId, resourceId: id, kind, orgId: owner.organizationId, spaceId: owner.spaceId,
      ownerPrincipalId: owner.userId, createdBy: owner.userId, visibility: parentId ? "inherit" : "space",
      ...(parentId ? { parentId } : {}),
    });
    security.resources.recordDomainReady(operationId, JSON.stringify(receipt));
    security.resources.activate(operationId, resource.revision);
  };
  return { spaceId: owner.spaceId, register, close: () => security.close() };
}

/** @param {string} origin where the gate's server will answer */
export async function buildTimelineLayoutFixture(origin) {
  for (const p of [FIXTURE_ROOT, FIXTURE_DATA, FIXTURE_HOME, FIXTURE_BIN]) mkdirSync(p, { mode: 0o700 });
  const authority = await claimAuthority(origin);
  // Start opens its "What's new" guide over the chat a few seconds after sign-in.
  writeFileSync(join(FIXTURE_DATA, "packages.json"), JSON.stringify({ start: false }));

  // --- synthetic project repository (no remote, synthetic identity) --------
  writeFileSync(join(FIXTURE_ROOT, "README.md"), "# TIMELINE-LAYOUT synthetic fixture\n\nDisposable repository for the timeline layout live gate.\n");
  const git = (...args) => execFileSync("git", ["-C", FIXTURE_ROOT, ...args], { stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.name", "Timeline Layout Fixture Bot");
  git("config", "user.email", "tl01-fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("add", "-A");
  git("commit", "-m", "chore: seed synthetic timeline-layout fixture");

  // --- fake backend binary on PATH (shared synthetic fake) -------------------
  const fake = join(here, "msgActionsFakeBackend.mjs");
  const wrapper = join(FIXTURE_BIN, "opencode");
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(wrapper, 0o755);

  // --- backend seed: sessions created by the live gate remain synthetic -------
  writeFileSync(OC_SEED, JSON.stringify({
    sessions: [],
    createdTurnBehaviors: {
      "Streaming layout session": "stream",
      "Live activity layout session": "work",
    },
  }, null, 2));

  // --- isolated Polyth data: project registry + seeded session logs --------
  const project = {
    id: PROJECT_ID,
    path: FIXTURE_ROOT,
    name: "Timeline Layout Fixture",
    createdAt: Date.now(),
    spaceId: authority.spaceId,
  };
  writeFileSync(join(FIXTURE_DATA, "projects.json"), JSON.stringify([project], null, 2));
  authority.register(PROJECT_ID, "project", project);

  const { createStore } = await import(join(REPO_ROOT, "packages/session/src/index.ts"));
  const store = createStore(join(FIXTURE_DATA, "sessions.db"));
  const now = Date.now();

  const settled = async (id, title) => {
    const projection = {
      id, projectId: PROJECT_ID, title, status: "idle", spaceId: authority.spaceId,
      createdAt: now - 7_200_000, updatedAt: now,
    };
    await store.upsertProjection(projection);
    authority.register(id, "session", projection, PROJECT_ID);
  };

  const turn = async (id, n, userText, assistantText, opts = {}) => {
    await store.append(id, "user/message", { text: userText });
    await store.append(id, "turn/started", { turnId: `${id}-t${n}` }, { ignorable: true });
    if (opts.reasoning) {
      await store.append(id, "assistant/message", { partId: `${id}-p${n}r`, text: "", reasoning: opts.reasoning });
    }
    if (opts.tool) {
      await store.append(id, "tool/call", { callId: `${id}-c${n}`, tool: "list", input: { path: "." } });
      await store.append(id, "tool/result", { callId: `${id}-c${n}`, tool: "list", output: "README.md\nfixture.txt" });
    }
    await store.append(id, "assistant/message", { partId: `${id}-p${n}`, text: assistantText });
    if (opts.usage) {
      await store.append(id, "usage/recorded", {
        model: { providerID: "synthetic", modelID: "fable-mini" },
        tokens: { input: 512, output: 128 },
        cost: 0.02,
      }, { ignorable: true });
    }
    await store.append(id, "turn/stopped", { turnId: `${id}-t${n}`, reason: "completed" }, { ignorable: true });
  };

  // Rich mixed-content session: markdown, reasoning+code, long URL, RTL,
  // tool work, and a final turn that owns the usage footer.
  await store.append(SESSIONS.rich, "session/created", { title: "Rich layout session" }, { ignorable: true });
  await turn(SESSIONS.rich, 1, TEXTS.u1, TEXTS.a1);
  await turn(SESSIONS.rich, 2, TEXTS.u2, TEXTS.a2, { reasoning: TEXTS.reasoning });
  await turn(SESSIONS.rich, 3, TEXTS.u3, TEXTS.a3);
  await turn(SESSIONS.rich, 4, TEXTS.u4, TEXTS.a4);
  await turn(SESSIONS.rich, 5, TEXTS.u5, TEXTS.a5, { tool: true });
  await turn(SESSIONS.rich, 6, TEXTS.u6, TEXTS.a6, { usage: true });
  await settled(SESSIONS.rich, "Rich layout session");

  // Many-rows session: MANY_TURNS user/assistant pairs — strictly more rows
  // than the 150-row suffix window, so earlier reveal and hidden prompt jumps
  // are exercised for real.
  await store.append(SESSIONS.many, "session/created", { title: "Many rows session" }, { ignorable: true });
  for (let i = 1; i <= MANY_TURNS; i++) {
    await turn(SESSIONS.many, i, `Synthetic prompt ${i} of ${MANY_TURNS}.`, `Synthetic answer ${i}: acknowledged.`);
  }
  await settled(SESSIONS.many, "Many rows session");

  // Empty session: created, zero messages, no phantom utilities.
  await store.append(SESSIONS.empty, "session/created", { title: "Empty layout session" }, { ignorable: true });
  await settled(SESSIONS.empty, "Empty layout session");

  await store.close();
  authority.close();

  // Deterministic, distinct event times (append stamps "now"): base two hours
  // ago, 2s apart by seq, so times and durations are stable across reloads.
  const db = new DatabaseSync(join(FIXTURE_DATA, "sessions.db"));
  const base = now - 7_200_000;
  db.prepare("UPDATE events SET time = ? + seq * 2000").run(base);
  db.close();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await buildTimelineLayoutFixture(process.env.POLYTH_LIVE_URL ?? "http://127.0.0.1:4463");
  console.log("TIMELINE-LAYOUT fixture ready.");
  console.log(`# project: ${PROJECT_ID}  data: ${FIXTURE_DATA}  home: ${FIXTURE_HOME}  bin: ${FIXTURE_BIN}`);
}
