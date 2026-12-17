import type { AgentRuntime, ModelDescriptor } from "@polyth/contracts";
import { SERVER_RUNTIME_CATALOG, type ServerPackageHost } from "@polyth/plugins";

export interface ImageModelOption {
  harnessId: string;
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
}

export interface ImageModelSource {
  catalog(): Promise<readonly ModelDescriptor[] | undefined>;
  /** Undefined when the harness's runtime cannot be obtained right now. */
  runtime(harnessId: string): Promise<Pick<AgentRuntime, "canGenerateImage"> | undefined>;
}

export function imageModelSource(host: ServerPackageHost): ImageModelSource {
  return {
    async catalog() {
      try {
        return await host.services.get(SERVER_RUNTIME_CATALOG)?.models({ maxAgeMs: 60_000 });
      } catch {
        return undefined;
      }
    },
    async runtime(harnessId) {
      try {
        return await host.runtimes.forProject("__default__", undefined, harnessId);
      } catch {
        return undefined;
      }
    },
  };
}

const collator = new Intl.Collator("en", { sensitivity: "base", numeric: true });

/** Connected catalog rows that declare image output AND that their harness can
 *  address for generation now. A harness with no `output:image` row is never
 *  asked for a runtime. */
export async function eligibleImageModels(source: ImageModelSource): Promise<ImageModelOption[]> {
  const rows = (await source.catalog()) ?? [];
  const candidates = rows.filter((row): row is ModelDescriptor & { harnessId: string } =>
    Boolean(row.harnessId) && row.connected !== false && Boolean(row.capabilities?.includes("output:image")));
  const runtimes = new Map<string, Awaited<ReturnType<ImageModelSource["runtime"]>>>();
  for (const harnessId of new Set(candidates.map((row) => row.harnessId))) {
    runtimes.set(harnessId, await source.runtime(harnessId));
  }
  const seen = new Set<string>();
  const result: ImageModelOption[] = [];
  for (const row of candidates) {
    const runtime = runtimes.get(row.harnessId);
    if (!runtime) continue;
    let can = false;
    try { can = runtime.canGenerateImage?.({ providerID: row.providerID, modelID: row.modelID }) === true; } catch { can = false; }
    if (!can) continue;
    const key = JSON.stringify([row.harnessId, row.providerID, row.modelID]);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      harnessId: row.harnessId,
      providerID: row.providerID,
      modelID: row.modelID,
      name: row.name,
      ...(row.providerName ? { providerName: row.providerName } : {}),
    });
  }
  return result.sort((a, b) =>
    collator.compare(a.providerName ?? a.providerID, b.providerName ?? b.providerID) || collator.compare(a.name, b.name));
}
