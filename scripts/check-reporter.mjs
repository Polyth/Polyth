// node:test reporter of scripts/check.mjs. It writes one JSON object per line:
// {"done": file} when a test file ended, {"fail": …} for each failure with its
// reason cut to a few lines, and {"pass", "skip", "files"} at the end. A run
// that is stopped leaves what it had found so far.
import { tmpdir } from "node:os";
import { relative, resolve } from "node:path";
import { inspect } from "node:util";

const cwd = process.cwd();
const relativePath = (file) => (file ? relative(cwd, resolve(file.replace(/^file:\/\//, ""))) : "?");
const plain = (value) => String(value ?? "").replace(/\u001b\[[0-9;]*m/g, "").replaceAll(`${cwd}/`, "");
const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const inline = (value) => inspect(value, { breakLength: Infinity, depth: 3, maxStringLength: 2000 });
/** The text without the names of temporary files, which differ in every run. */
const stable = (text) => text.split(tmpdir()).map((part, i) => (i ? part.replace(/^[^\s'"`),]*/, "") : part)).join("<tmp>");

/** The runner reports a file in which no test ran as a test named after it. */
const isFile = (data) => data.nesting === 0 && data.file && relativePath(data.file) === relativePath(data.name);

/** The reason, the changed lines of an assertion diff and the first frames in
 *  our own code. `key` is all the failure said, to recognise it on the base. */
function describe(error) {
  const cause = error?.cause && typeof error.cause === "object" ? error.cause : error;
  const text = plain(cause?.message ?? (typeof error?.cause === "string" ? error.cause : (error?.message ?? error)));
  const lines = text.split("\n").map((line) => line.trimEnd()).filter((line) => line.trim());
  const out = [cut(lines[0] ?? "failed", 300)];
  const diff = lines.slice(1).filter((line) => /^\s*[+-] /.test(line) && !/^\s*\+ actual/.test(line));
  for (const line of (diff.length ? diff : lines.slice(1)).slice(0, 6)) out.push(cut(line, 160));
  const compared = cause && typeof cause === "object" && "expected" in cause && "actual" in cause;
  // Node's own messages show the values, a message given to the assert may not.
  if (compared && lines.length === 1 && cause.operator !== "==") {
    out.push(`expected ${cut(inline(cause.expected), 160)}`, `actual   ${cut(inline(cause.actual), 160)}`);
  }
  const frames = plain(cause?.stack).split("\n")
    .filter((line) => /^\s+at /.test(line) && !/node:|node_modules/.test(line))
    .map((line) => /\(?(?:file:\/\/)?([^\s()]+:\d+):\d+\)?$/.exec(line)?.[1])
    .filter(Boolean);
  if (frames.length) out.push(`at ${[...new Set(frames)].slice(0, 3).join(" < ")}`);
  return { lines: out, key: stable(compared ? `${text}\n${inline(cause.actual)}\n${inline(cause.expected)}` : text) };
}

/** Why a file did not run at all: what it wrote before it died. */
function describeFile(error, output) {
  const at = output.findIndex((line) => /(^|\s)(\w*Error|ERR_\w+|Cannot find)/.test(line));
  const place = output.slice(Math.max(0, at - 5), Math.max(0, at)).reverse().find((line) => /:\d+$/.test(line));
  const lines = (at >= 0 ? [place, ...output.slice(at, at + 3)] : output.slice(-4))
    .filter((line) => line && !/node:internal/.test(line))
    .map((line) => cut(line.replace("file://", ""), 220));
  return lines.length ? { lines, key: stable(lines.join("\n")) } : describe(error);
}

const line = (event) => `${JSON.stringify(event)}\n`;

export default async function* checkReporter(source) {
  const files = new Set();
  const output = new Map();
  let pass = 0;
  let skip = 0;
  for await (const { type, data } of source) {
    if (data?.file) files.add(relativePath(data.file));
    if (type === "test:stderr" || type === "test:stdout") {
      const file = relativePath(data.file);
      const kept = [...(output.get(file) ?? []), ...plain(data.message).split("\n").filter((text) => text.trim())];
      output.set(file, kept.slice(-60));
    } else if (type === "test:complete") {
      if (isFile(data)) yield line({ done: relativePath(data.file) });
    } else if (type === "test:pass") {
      // With a name filter, a file without a match still "passes" as a file.
      if (data.details?.type === "suite" || isFile(data)) continue;
      if (data.skip !== undefined || data.todo !== undefined) skip++;
      else pass++;
    } else if (type === "test:fail") {
      const error = data.details?.error;
      if (data.todo !== undefined || error?.failureType === "subtestsFailed") continue;
      const file = relativePath(data.file);
      yield line({
        fail: isFile(data)
          ? { file, name: "(the file did not run)", ...describeFile(error, output.get(file) ?? []) }
          : { file, line: data.line, name: data.name, ...describe(error) },
      });
    }
  }
  yield line({ pass, skip, files: files.size });
}
