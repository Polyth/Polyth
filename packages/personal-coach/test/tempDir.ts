import { mkdtempSync, rmSync } from "node:fs";
import { after } from "node:test";

const made: string[] = [];

/** `mkdtempSync` whose directory is removed when the test file finishes. */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(prefix);
  made.push(dir);
  return dir;
}

after(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
