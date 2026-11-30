/**
 * Preloaded (`node --import`) into the server that `scripts/agent-beta.ts`
 * starts. The launcher keeps the write end of this process's stdin open and
 * never writes to it. When the launcher dies by any means — SIGKILL, OOM, a
 * hang-up, a runtime teardown — the kernel closes that end, stdin ends, and
 * the server shuts itself down and removes its temporary root instead of
 * running on as an orphan.
 */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const PREFIX = "polyth-agent-beta-";
const tempRoot = resolve(process.env.POLYTH_AGENT_BETA_TEMP_ROOT ?? "");

/** Only ever the launcher's own `<tmpdir>/polyth-agent-beta-*` root. */
const removable = (): boolean =>
  !!process.env.POLYTH_AGENT_BETA_TEMP_ROOT
  && dirname(tempRoot) === resolve(tmpdir())
  && basename(tempRoot).startsWith(PREFIX)
  && resolve(process.env.POLYTH_DATA_DIR ?? "") === join(tempRoot, "data");

let orphaned = false;

const launcherGone = (): void => {
  if (orphaned) return;
  orphaned = true;
  console.error("[agent-beta] launcher is gone; stopping the beta server");
  // A server still booting has no SIGTERM handler yet: exit at once.
  if (process.listenerCount("SIGTERM") === 0) process.exit(1);
  const force = setTimeout(() => process.exit(1), 20_000);
  force.unref();
  process.kill(process.pid, "SIGTERM");
};

process.stdin.once("end", launcherGone);
process.stdin.once("close", launcherGone);
process.stdin.once("error", launcherGone);
process.stdin.resume();

process.once("exit", () => {
  if (!orphaned || !removable()) return;
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // The next launch sweeps what is left (scripts/agentBetaLifecycle.ts).
  }
});
