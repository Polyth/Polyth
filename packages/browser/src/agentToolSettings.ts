import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SpaceStorage } from "@polyth/contracts";

const SETTINGS_FILE = "agent-auto-approve.json";

export interface BrowserAgentAutoApproveSettings {
  enabled: boolean;
}

/** The setting plus the revision Settings saves against (0 before the first
 *  write; bumped by every write). */
export interface BrowserAgentAutoApproveState extends BrowserAgentAutoApproveSettings {
  revision: number;
}

const settingsPath = (storage: SpaceStorage): string =>
  join(storage.packageDir("browser"), SETTINGS_FILE);

/** Default ON: missing or corrupt settings allow agent browser tool use without a prompt. */
export async function readBrowserAgentAutoApproveState(storage: SpaceStorage): Promise<BrowserAgentAutoApproveState> {
  try {
    const raw = await readFile(settingsPath(storage), "utf8");
    const parsed = JSON.parse(raw) as Partial<BrowserAgentAutoApproveState>;
    const revision = Number.isSafeInteger(parsed.revision) && Number(parsed.revision) > 0 ? Number(parsed.revision) : 0;
    return { enabled: parsed.enabled !== false, revision };
  } catch {
    return { enabled: true, revision: 0 };
  }
}

export async function readBrowserAgentAutoApprove(storage: SpaceStorage): Promise<boolean> {
  return (await readBrowserAgentAutoApproveState(storage)).enabled;
}

// Writes to one file run one after another, so the revision compare and the
// write cannot interleave with another request's.
const writes = new Map<string, Promise<unknown>>();

/** Store `enabled` (disk first). With `expectedRevision`, refuse with a
 *  `conflict` code when the stored revision moved; nothing is written. */
export function writeBrowserAgentAutoApprove(
  storage: SpaceStorage,
  enabled: boolean,
  expectedRevision?: number,
): Promise<BrowserAgentAutoApproveState> {
  const file = settingsPath(storage);
  const run = (writes.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const current = await readBrowserAgentAutoApproveState(storage);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw Object.assign(new Error("Browser settings were changed elsewhere; reload them and try again"), { code: "conflict" });
    }
    await mkdir(storage.packageDir("browser"), { recursive: true });
    const payload: BrowserAgentAutoApproveState = { enabled, revision: current.revision + 1 };
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, file);
    return payload;
  });
  writes.set(file, run);
  void run.finally(() => { if (writes.get(file) === run) writes.delete(file); }).catch(() => {});
  return run;
}
