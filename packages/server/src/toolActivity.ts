// The processes behind a silent tool call (`SessionDeps.toolActivity`): those
// under exactly this runtime's own local process. A runtime on another machine,
// or one this server did not start, has none and stays unknown.
import type { AgentRuntime } from "@polyth/contracts";
import { runtimeProcessRoot, sampleProcessTree, type ProcessActivitySample } from "@polyth/harness-runtime/process-activity";

export async function sampleRuntimeActivity(runtime: AgentRuntime, since: number): Promise<ProcessActivitySample | undefined> {
  const endpoint = await runtime.endpoint?.();
  const root = endpoint && runtimeProcessRoot(endpoint.authorityId, endpoint.generation);
  return root === undefined ? undefined : sampleProcessTree(root, since);
}
