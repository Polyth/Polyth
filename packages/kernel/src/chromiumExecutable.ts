// Where an already-installed Chromium lives. Shared by the browser package's
// driver and by layout tests of any package, so none of them reaches into the
// browser package for it. Never downloads a browser.
import { constants } from "node:fs";
import { access } from "node:fs/promises";

export const CHROMIUM_CANDIDATE_PATHS = [
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/local/bin/chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/local/bin/google-chrome",
  "/opt/google/chrome/google-chrome",
  "/snap/bin/chromium",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
];

const executable = async (path: string): Promise<string | null> => {
  try {
    await access(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
};

/** Configured or well-known Chromium executable, or null (fallback mode).
 *  `bundled` names a browser the caller's own tooling already installed (for
 *  playwright-core, `chromium.executablePath()`); it is used only when that
 *  file is on disk. With POLYTH_REQUIRE_CHROMIUM=1 a missing browser
 *  throws instead of returning null, so a layout-test job fails loudly rather
 *  than skipping. */
export async function findChromiumExecutable(
  env: NodeJS.ProcessEnv = process.env,
  bundled: () => Promise<string | undefined> = async () => undefined,
): Promise<string | null> {
  const located = await locateChromiumExecutable(env, bundled);
  if (located === null && env.POLYTH_REQUIRE_CHROMIUM === "1") {
    throw new Error(
      "POLYTH_REQUIRE_CHROMIUM=1 but no Chromium executable was found. "
      + `Set POLYTH_CHROMIUM_PATH or install Chromium at one of: ${CHROMIUM_CANDIDATE_PATHS.join(", ")}.`,
    );
  }
  return located;
}

async function locateChromiumExecutable(env: NodeJS.ProcessEnv, bundled: () => Promise<string | undefined>): Promise<string | null> {
  const configured = env.POLYTH_CHROMIUM_PATH?.trim();
  if (configured) return executable(configured);
  if (env.POLYTH_REQUIRE_BUNDLED_CHROMIUM === "1") return null;
  for (const path of CHROMIUM_CANDIDATE_PATHS) {
    const found = await executable(path);
    if (found) return found;
  }
  try {
    const path = await bundled();
    if (path) return executable(path);
  } catch {
    // no such tooling, or no local browser install
  }
  return null;
}
