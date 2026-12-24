// The production sampler against real processes under a real process authority:
// it finds what this runtime's call started, and nothing for any other runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRuntime } from "@polyth/contracts";
import { createHarnessProcessAuthority } from "@polyth/harness-runtime/process-authority";
import { processActivityVerdict } from "@polyth/harness-runtime/process-activity";
import { sampleRuntimeActivity } from "../src/toolActivity.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const runtimeOf = (authorityId: string, generation: number) =>
  ({ endpoint: async () => ({ authorityId, generation }) }) as unknown as AgentRuntime;

test("a runtime's sample holds only what its call started; another runtime, or a closed one, has none",
  { skip: process.platform !== "linux" }, async (t) => {
    const authority = await createHarnessProcessAuthority(join(mkdtempSync(join(tmpdir(), "polyth-activity-")), "authority.json"));
    let closed = false;
    t.after(async () => { if (!closed) await authority.close(); });
    // The harness: idle by itself, it starts each command it is told to.
    const harness = authority.spawn("sh", ["-c", "while read -r line; do sh -c \"$line\" & done"]);
    const runtime = runtimeOf(authority.authorityId, authority.generation);
    harness.stdin!.write("sleep 61\n");
    await wait(1_600);
    const since = Date.now();
    assert.deepEqual((await sampleRuntimeActivity(runtime, since + 1_000))?.processes, [], "an earlier call's process is not this call's");
    harness.stdin!.write(`exec "${process.execPath}" -e "for(;;);"\n`);
    await wait(500);
    const before = (await sampleRuntimeActivity(runtime, since))!;
    await wait(1_000);
    const activity = processActivityVerdict(before, (await sampleRuntimeActivity(runtime, since))!);
    assert.deepEqual([activity.verdict, activity.processes], ["working", 1]);
    assert.equal(await sampleRuntimeActivity(runtimeOf("someone-else", authority.generation), since), undefined);
    assert.equal(await sampleRuntimeActivity({} as AgentRuntime, since), undefined);
    await authority.close();
    closed = true;
    assert.equal(await sampleRuntimeActivity(runtime, since), undefined);
  });
