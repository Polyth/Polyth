import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEvent } from "@polyth/contracts";
import {
  ARTIFACTS_PER_REPORT,
  RUN_ARTIFACT_LIMIT,
  mergeArtifacts,
  parseAgentReport,
  safeArtifactLink,
  safeArtifactPath,
  settleScheduledRun,
  unwrapArtifactRef,
  type AgentRunArtifact,
} from "../src/index.ts";

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): SessionEvent =>
  ({ id: `e${seq}`, seq, type, data, sessionId: "s1", time: 1_000 + seq } as unknown as SessionEvent);

test("an Artifact line carries a project file and an optional title", () => {
  const report = parseAgentReport([
    "Done.",
    "Artifact: docs/draft.md — Nightly draft",
    "Artifact: https://github.com/Polyth/Polyth/pull/42",
    "Artifact: `.\\reports\\audit.md` — **Audit**",
    "Report: update — Draft ready",
  ].join("\n"));
  assert.deepEqual(report.artifacts, [
    { kind: "file", ref: "docs/draft.md", title: "Nightly draft", source: "agent" },
    { kind: "link", ref: "https://github.com/Polyth/Polyth/pull/42", source: "agent" },
    { kind: "file", ref: "reports/audit.md", title: "Audit", source: "agent" },
  ]);
  assert.equal(report.body, "Done.");
});

test("an Artifact path keeps its own leading underscore; Markdown around it goes", () => {
  const report = parseAgentReport([
    "Artifact: _out/security-patch.md — report",
    "**Artifact:** `_out/plain.md`",
    "- **Artifact:** **_out/bold.md**",
    "Artifact: _out/italic.md_ — wrapped",
    "Artifact: notes_",
    "> Artifact: *docs/star.md*",
  ].join("\n"));
  assert.deepEqual(report.artifacts.map((artifact) => artifact.ref), [
    "_out/security-patch.md", "_out/plain.md", "_out/bold.md", "out/italic.md", "notes_", "docs/star.md",
  ]);
  assert.equal(report.artifacts[0]!.title, "report");
});

test("an Artifact line inside a code fence is content, not a listing", () => {
  const report = parseAgentReport("```\nArtifact: docs/draft.md\n```\nReport: quiet");
  assert.deepEqual(report.artifacts, []);
});

test("unsafe refs are dropped silently", () => {
  const report = parseAgentReport([
    "Artifact: ../etc/passwd",
    "Artifact: docs/../../secret.md",
    "Artifact: /etc/passwd",
    "Artifact: ftp://example.com/file.txt",
    "Artifact: javascript:alert(1)",
    "Artifact: mailto:someone@example.com",
    "Artifact: polyth://session/79fe0324-6787-4b1e-9c55-1d2e3f4a5b6c",
    "Artifact: [@Fix - rounding](polyth://session/79fe0324-6787-4b1e-9c55-1d2e3f4a5b6c) — the chat that fixed it",
    "Artifact: docs/missing-title.md",
  ].join("\n"));
  assert.deepEqual(report.artifacts, [{ kind: "file", ref: "docs/missing-title.md", source: "agent" }]);
});

test("an absolute path is kept only inside the known project root", () => {
  assert.equal(safeArtifactPath("/work/proj/docs/a.md", "/work/proj"), "docs/a.md");
  assert.equal(safeArtifactPath("/work/other/docs/a.md", "/work/proj"), undefined);
  assert.equal(safeArtifactPath("/work/proj/docs/a.md"), undefined);
  const report = parseAgentReport("Artifact: /work/proj/docs/a.md — A", { projectRoot: "/work/proj/" });
  assert.deepEqual(report.artifacts, [{ kind: "file", ref: "docs/a.md", title: "A", source: "agent" }]);
  const unknown = parseAgentReport("Artifact: /work/proj/docs/a.md — A");
  assert.deepEqual(unknown.artifacts, []);
});

test("artifact listings are deduped by ref and bounded", () => {
  const lines = Array.from({ length: ARTIFACTS_PER_REPORT + 4 }, (_, index) => `Artifact: docs/file-${index}.md`);
  lines.push("Artifact: docs/file-0.md — repeated");
  const report = parseAgentReport(lines.join("\n"));
  assert.equal(report.artifacts.length, ARTIFACTS_PER_REPORT);
  assert.equal(new Set(report.artifacts.map((artifact) => artifact.ref)).size, ARTIFACTS_PER_REPORT);
});

const opts = (events: SessionEvent[]) => ({
  events: async (_sessionId: string, afterSeq: number) => events.filter((event) => event.seq > afterSeq),
  signal: new AbortController().signal,
  sleep: async () => {},
});

const run = { sessionId: "s1", markerSeq: 10, startedAt: 0 };

test("a settled run reports the files its turn wrote, never the links it cites", async () => {
  const events = [
    ev(11, "user/message", { text: "Nightly check." }),
    ev(12, "turn/started"),
    ev(13, "tool/started", { callId: "c1", tool: "write", input: { file_path: "docs/draft.md", content: "x" } }),
    ev(14, "tool/call", { callId: "c2", status: "completed", tool: "StrReplace", input: { filePath: "./src/a.ts" } }),
    ev(15, "tool/call", { callId: "c3", status: "completed", tool: "read", input: { path: "src/b.ts" } }),
    ev(16, "tool/call", { callId: "c4", status: "completed", tool: "write", input: { path: "/outside/c.ts" } }),
    ev(17, "assistant/message", {
      text: "Draft is ready: [the draft](https://example.com/draft) and https://example.com/draft.\n"
        + "Artifact: docs/draft.md — Nightly draft\nArtifact: https://github.com/Polyth/Polyth/pull/42\n"
        + "Report: update — Draft ready",
    }),
    ev(18, "turn/stopped", { reason: "completed" }),
  ];
  const result = await settleScheduledRun(run, opts(events));
  assert.equal(result.status, "ok");
  assert.deepEqual(result.artifacts, [
    { kind: "file", ref: "docs/draft.md", source: "auto", at: 1_013 },
    { kind: "file", ref: "src/a.ts", source: "auto", at: 1_014 },
  ]);
});

test("a file written by absolute path counts inside the run's project folder only", async () => {
  const events = [
    ev(11, "turn/started"),
    ev(12, "tool/call", { callId: "c1", status: "completed", tool: "Write", input: { file_path: "/work/proj/notes/release.md" } }),
    ev(13, "tool/call", { callId: "c2", status: "completed", tool: "Write", input: { file_path: "/work/other/x.md" } }),
    ev(14, "assistant/message", { text: "Done.\nReport: update — Notes" }),
    ev(15, "turn/stopped", { reason: "completed" }),
  ];
  const result = await settleScheduledRun(run, { ...opts(events), projectRoot: async () => "/work/proj" });
  assert.deepEqual(result.artifacts, [{ kind: "file", ref: "notes/release.md", source: "auto", at: 1_012 }]);
});

test("a run that produced nothing leaves artifacts absent", async () => {
  const events = [
    ev(11, "turn/started"),
    ev(12, "assistant/message", { text: "Nothing to do.\nReport: quiet" }),
    ev(13, "turn/stopped", { reason: "completed" }),
  ];
  const result = await settleScheduledRun(run, opts(events));
  assert.equal(result.status, "ok");
  assert.equal("artifacts" in result, false);
});

test("the report's own entries win over auto ones, and the total is bounded", () => {
  const agent: AgentRunArtifact[] = [
    { kind: "file", ref: "docs/draft.md", title: "Nightly draft", source: "agent" },
    { kind: "link", ref: "https://example.com/pr/1", source: "agent" },
  ];
  const auto: AgentRunArtifact[] = [
    { kind: "file", ref: "docs/draft.md", source: "auto", at: 5 },
    { kind: "file", ref: "src/a.ts", source: "auto", at: 6 },
    { kind: "link", ref: "https://example.com/pr/1", source: "auto" },
    { kind: "link", ref: "https://example.com/ci", source: "auto" },
  ];
  const merged = mergeArtifacts(agent, auto);
  assert.deepEqual(merged, [
    { kind: "file", ref: "docs/draft.md", title: "Nightly draft", source: "agent" },
    { kind: "link", ref: "https://example.com/pr/1", source: "agent" },
    { kind: "file", ref: "src/a.ts", source: "auto", at: 6 },
    { kind: "link", ref: "https://example.com/ci", source: "auto" },
  ]);
  const many = Array.from({ length: RUN_ARTIFACT_LIMIT + 5 }, (_, index) => ({
    kind: "file" as const, ref: `docs/f${index}.md`, source: "auto" as const,
  }));
  assert.equal(mergeArtifacts(many).length, RUN_ARTIFACT_LIMIT);
});

test("cleaning a ref stays linear on long runs of edge characters", () => {
  assert.equal(unwrapArtifactRef("**`_out/r.md`**"), "_out/r.md");
  assert.equal(unwrapArtifactRef("__a b__"), "a b");
  assert.equal(safeArtifactLink("https://example.com/a.,;"), "https://example.com/a");
  const started = performance.now();
  for (const run of ["\t", "_", "*"]) {
    const inner = `a${run.repeat(200_000)}b`;
    assert.equal(unwrapArtifactRef(inner), inner);
  }
  assert.equal(safeArtifactLink(`a${".".repeat(200_000)}b`), undefined);
  assert.ok(performance.now() - started < 2_000);
});

test("reading a report stays linear on long runs of spaces and brackets", () => {
  const report = parseAgentReport("Needs you: test it  —  on a phone - https://example.com/a\nArtifact: docs/a.md  - The plan\nReport: quiet — done");
  assert.deepEqual(report.needs, [{ text: "test it", detail: "on a phone", url: "https://example.com/a" }]);
  assert.deepEqual(report.artifacts.map(({ ref, title }) => [ref, title]), [["docs/a.md", "The plan"]]);
  const started = performance.now();
  for (const word of ["Needs you", "Asks you", "Resolved", "Artifact", "Remember", "Next wake", "Report: quiet"]) {
    for (const run of [" ", "-", "["]) {
      const line = `${word}: a${run.repeat(200_000)}b`;
      parseAgentReport(line);
      parseAgentReport(`${word}: ${run.repeat(3_000)}a\u2028b`);
      const plain = `x${line}`;
      assert.equal(parseAgentReport(plain).body, plain, "the body keeps the whole line");
    }
  }
  assert.ok(performance.now() - started < 2_000);
});
