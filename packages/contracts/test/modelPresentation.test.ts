import test from "node:test";
import assert from "node:assert/strict";
import type { ModelDescriptor } from "../src/index.ts";
import {
  displayModelName,
  friendlyModelId,
  presentModelDescriptor,
  resolveModelPresentation,
} from "../src/modelPresentation.ts";

test("technical runtime model ids become concise human labels", () => {
  assert.equal(friendlyModelId("gpt-5-6-luna"), "GPT-5.6 Luna");
  assert.equal(friendlyModelId("openai/gpt-5-6-codex-max"), "GPT-5.6 Codex Max");
  assert.equal(friendlyModelId("claude-opus-4-1-20250805"), "Claude Opus 4.1");
  assert.equal(friendlyModelId("claude-sonnet-4-5-20250929"), "Claude Sonnet 4.5");
  assert.equal(friendlyModelId("gemini-2-5-pro"), "Gemini 2.5 Pro");
  assert.equal(friendlyModelId("gemini-2-5-flash"), "Gemini 2.5 Flash");
  assert.equal(friendlyModelId("deepseek-v3-2"), "DeepSeek V3.2");
  assert.equal(friendlyModelId("qwen3-coder"), "Qwen3 Coder");
  assert.equal(friendlyModelId("kimi-k2-5"), "Kimi K2.5");
  assert.equal(friendlyModelId("glm-4-7"), "GLM 4.7");
  assert.equal(friendlyModelId("auto"), "Auto");
  assert.equal(friendlyModelId("default"), "Auto");
});

test("presentation preserves genuine provider-authored names", () => {
  const named = {
    providerID: "anthropic",
    modelID: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5 · 1M",
  } as ModelDescriptor;
  assert.equal(displayModelName(named), "Claude Sonnet 4.5 · 1M");
  assert.equal(presentModelDescriptor(named), named);

  const technical = {
    providerID: "anthropic",
    modelID: "claude-sonnet-4-5",
    name: "anthropic/claude-sonnet-4-5",
  } as ModelDescriptor;
  assert.equal(presentModelDescriptor(technical).name, "Claude Sonnet 4.5");
});

test("runtime model presentation is harness-qualified and never echoes technical ids", () => {
  const catalog = [
    { harnessId: "codex", providerID: "openai", modelID: "shared", name: "GPT Codex" },
    { harnessId: "opencode", providerID: "openai", modelID: "shared", name: "OpenRouter Friendly" },
    { harnessId: "claude", providerID: "anthropic", modelID: "claude-sonnet-4-5", name: "claude-sonnet-4-5" },
  ] as ModelDescriptor[];

  assert.equal(resolveModelPresentation({ providerID: "openai", modelID: "shared" }, catalog, "opencode").name, "OpenRouter Friendly");
  assert.equal(resolveModelPresentation({ providerID: "anthropic", modelID: "claude-sonnet-4-5" }, catalog, "claude").name, "Claude Sonnet 4.5");
  assert.equal(resolveModelPresentation({ providerID: "x-ai", modelID: "grok-4-fast" }, catalog, "opencode").name, "Grok 4 Fast");
});

test("a concrete model a Claude Code account ran never takes another harness's row", () => {
  // Claude Code lists aliases that run a concrete model; Pi lists the
  // concrete id itself. Turn telemetry records the concrete id.
  const pi = { harnessId: "pi", providerID: "anthropic", modelID: "claude-opus-5-5", name: "Claude Opus 5.5", context: 1_000_000 };
  const claudeDefault = { harnessId: "claude", providerID: "anthropic", modelID: "default", resolvedModelID: "claude-opus-5-5", name: "Default (recommended)" };
  const claudeOpus = { harnessId: "claude", providerID: "anthropic", modelID: "opus", resolvedModelID: "claude-opus-5-5", name: "Opus" };
  const ran = { providerID: "anthropic", modelID: "claude-opus-5-5" };

  // The account harness's own catalog is not loaded: its family's row answers.
  const family = resolveModelPresentation(ran, [pi, claudeDefault, claudeOpus] as ModelDescriptor[], "claude-iryna");
  assert.equal(family.descriptor?.harnessId, "claude");
  assert.equal(family.name, "Claude Opus 5.5");

  // The account's own row wins over the family's.
  const own = { ...claudeOpus, harnessId: "claude-iryna" };
  assert.equal(resolveModelPresentation(ran, [pi, claudeOpus, own] as ModelDescriptor[], "claude-iryna").descriptor?.harnessId, "claude-iryna");

  // Only Pi lists the id: its name may label the answer, its identity may not.
  const foreign = resolveModelPresentation(ran, [pi] as ModelDescriptor[], "claude-iryna");
  assert.equal(foreign.descriptor, undefined);
  assert.equal(foreign.name, "Claude Opus 5.5");

  // A sibling that merely shares a prefix is not the same family.
  const sibling = { ...claudeOpus, harnessId: "claude-relay" };
  assert.equal(resolveModelPresentation(ran, [sibling] as ModelDescriptor[], "claude-iryna").descriptor, undefined);

  // Pi's own turn keeps Pi's row, and an exact id beats an alias that runs it.
  assert.equal(resolveModelPresentation(ran, [claudeOpus, pi] as ModelDescriptor[], "pi").descriptor?.harnessId, "pi");
  assert.equal(resolveModelPresentation(ran, [claudeOpus, pi] as ModelDescriptor[]).descriptor?.harnessId, "pi");

  // A selection saved under an alias the harness resolves keeps the row's name.
  const vibe = { harnessId: "vibe", providerID: "mistral", modelID: "mistral-medium-3.5", aliases: ["mistral-medium-latest"], name: "Mistral Medium 3.5" };
  assert.equal(resolveModelPresentation({ providerID: "mistral", modelID: "mistral-medium-latest" }, [vibe] as ModelDescriptor[], "vibe").name, "Mistral Medium 3.5");
});
