// `<space>/runtime/<harnessId>/` belongs to harness-runtime: it holds the
// process-authority state and release receipts of every harness runtime a
// Space launched. Adapters ask for a file there instead of naming a Space-root
// directory themselves, so a removable adapter never writes outside its own
// package directory by name, and the layout keeps its one owner.

/** One path segment: whatever an id may hold, but never a separator or a dot
 *  segment (the Space storage also refuses anything that leaves the Space). */
const isSegment = (part: string): boolean =>
  part.length > 0 && part !== "." && part !== ".." && !/[\\/\0]/.test(part);

/** The process-authority state file of one harness runtime in a Space. The
 *  path is stable across releases: recovery reads release evidence there. */
export function harnessRuntimeStateFile(
  storage: { path(relative: string): string },
  harnessId: string,
  key: string,
): string {
  for (const part of [harnessId, key]) {
    if (!isSegment(part)) {
      throw Object.assign(new Error("harness runtime state path segment is invalid"), { code: "invalid-input" });
    }
  }
  return storage.path(`runtime/${harnessId}/${key}.json`);
}
