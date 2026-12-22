import type { HarnessSnapshot } from "@polyth/contracts";
import { createApiTransport } from "@polyth/web-sdk";

/** Drops the server's snapshot and model caches and force-probes one harness,
 *  returning its fresh snapshot. */
export function refreshHarnessModels(harnessId: string, projectId?: string | null): Promise<HarnessSnapshot | null> {
  const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return createApiTransport().post<HarnessSnapshot | null>(`/api/harnesses/${encodeURIComponent(harnessId)}/refresh-models${query}`, {});
}
