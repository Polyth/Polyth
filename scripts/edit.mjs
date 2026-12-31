#!/usr/bin/env node
// Applies many text edits in many files from one heredoc: every block fits, or
// nothing is written. It is made for coding agents: a block that does not fit
// is answered with the text that really stands there, and only that block has
// to be sent again. `node scripts/edit.mjs -h` prints the format; when to use
// it is in .agents/skills/polyth-edit-check/SKILL.md.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, normalize, resolve } from "node:path";

const HELP = `node scripts/edit.mjs <<'E'
@ path/to/file         the next blocks change this file
<<<                    replace: the old text must match exactly once
old lines              a line "..." skips any lines between two parts of it
===
new lines              none = delete; a line "..." puts the skipped lines back
>>>
<<< after              insert below the anchor ("<<< before": above it)
anchor line            do not repeat it in the new text
===
new lines
>>>
<<< all                replace every match
...
@+ path/to/new.file    the rest, up to the next "@ path" line, is a new file
E
Every block fits, or nothing is written. Then send only the corrected blocks
to "node scripts/edit.mjs -c ID" with the ID it printed. -n only checks.
Text that has a line <<<, === or >>> itself: use longer marks, <<<< ==== >>>>.`;

const MAX_ERRORS = 10;
const MAX_EXCERPTS = 5;
/** Two places this close for the text after "..." are easy to mix up. */
const NEAR_LINES = 60;
const SAVED_PREFIX = `polyth-edit-${process.getuid?.() ?? 0}-`;
const SAVED_HOURS = 24;
/** Languages in which a line of just "..." is never code. */
const NO_ELLIPSIS = /\.([cm]?[jt]sx?|css|json|rs|swift|kt|java)$/;

const quote = (lines, max = 80) => {
  const line = (lines.find((l) => l.trim()) ?? "").trim();
  return `"${line.length > max ? `${line.slice(0, max - 1)}…` : line}"`;
};
const lineAt = (text, index) => text.slice(0, index).split("\n").length;
const isSkip = (line) => line.trim() === "...";

/** The jobs a heredoc asks for: a file to create or a block to apply. */
function parse(input) {
  const lines = input.replaceAll("\r\n", "\n").split("\n");
  const jobs = [];
  let path;
  let block = 0;
  for (let i = 0; i < lines.length; i++) {
    const file = /^@(\+?)\s*(\S.*?)\s*$/.exec(lines[i]);
    if (file) {
      path = normalize(file[2]);
      if (!file[1]) continue;
      const body = [];
      while (i + 1 < lines.length && !/^@\+? \S/.test(lines[i + 1])) body.push(lines[++i]);
      jobs.push({ path, create: `${body.join("\n").replace(/\n+$/, "")}\n` });
      continue;
    }
    if (!lines[i].trim()) continue;
    // "<<<<<<< SEARCH … ======= … >>>>>>> REPLACE" is the same block in another dialect.
    const open = /^(<{3,})\s*(all|after|before|search)?\s*$/i.exec(lines[i]);
    if (!open) throw new Error(`line ${i + 1}: expected "@ path" or "<<<", got ${quote([lines[i]])}`);
    block++;
    if (!path) throw new Error(`block ${block}: no "@ path" line before it`);
    const size = open[1].length;
    const opens = new RegExp(`^<{${size}}\\s*(all|after|before|search)?\\s*$`, "i");
    const closes = new RegExp(`^>{${size}}\\s*(replace)?\\s*$`, "i");
    const divides = new RegExp(`^={${size}}\\s*$`);
    const old = [];
    let neu;
    let closed = false;
    while (!closed && ++i < lines.length) {
      if (closes.test(lines[i])) closed = true;
      else if (divides.test(lines[i]) && !neu) neu = [];
      // Without this a forgotten ">>>" would write the next block into the file.
      else if (opens.test(lines[i]) || divides.test(lines[i])) {
        throw new Error(`block ${block}: line ${i + 1} is ${quote([lines[i]])} inside the block; close the block with "${">".repeat(size)}" first, or use longer marks (<<<< ==== >>>>) if the text has such a line`);
      } else (neu ?? old).push(lines[i]);
    }
    if (!neu) throw new Error(`block ${block}: no "${"=".repeat(size)}" line between the old and the new text`);
    if (!closed) throw new Error(`block ${block}: no "${">".repeat(size)}" line at its end`);
    const mode = open[2]?.toLowerCase();
    jobs.push({ path, block, mode: mode === "search" ? undefined : mode, old, neu });
  }
  return jobs;
}

/** A file's text with "\n" line ends; bytes that are not text are refused. */
function read(path) {
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch (error) {
    throw new Error(error.code === "EISDIR" ? "is a directory" : error.syscall ? error.message : "is not UTF-8 text");
  }
  if (text.includes("\0")) throw new Error("is not UTF-8 text");
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  return { before: text, crlf, text: crlf ? text.replaceAll("\r\n", "\n") : text };
}

/** Tracked files with the same name, for a path that does not exist. */
function sameName(path) {
  try {
    const found = execFileSync("git", ["ls-files", "--", `:(glob)**/${basename(path)}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").filter(Boolean);
    return found.length ? `; did you mean ${found.slice(0, 3).join(" or ")}?` : "";
  } catch {
    return "";
  }
}

const net = (text) => (text.match(/[([{]/g)?.length ?? 0) - (text.match(/[)\]}]/g)?.length ?? 0);

/** The next place at or after `from` where PART begins a line. */
function nextLine(text, part, from) {
  for (let at = text.indexOf(part, from); at >= 0; at = text.indexOf(part, at + 1)) {
    if (!text.slice(text.lastIndexOf("\n", at - 1) + 1, at).trim()) return at;
  }
  return -1;
}

/** The place of the text after "...". When the first part opens a bracket, it
 *  is the line that closes it. Otherwise the nearest place counts, unless a
 *  second one is close enough to be the one that was meant. */
function findPart(text, part, start, from, last) {
  const nearest = nextLine(text, part, from);
  if (nearest < 0) return -1;
  let depth = net(text.slice(start, from));
  if (last && depth > 0) {
    let counted = from;
    for (let at = nearest; at >= 0 && depth > 0; at = nextLine(text, part, at + 1)) {
      const end = at + part.length;
      if (end < text.length && text[end] !== "\n") continue;
      depth += net(text.slice(counted, end));
      counted = end;
      if (depth === 0) return at;
    }
  }
  const again = nextLine(text, part, nearest + part.length);
  if (again >= 0 && lineAt(text, again) - lineAt(text, nearest) < NEAR_LINES) {
    throw new Error(`${quote(part.split("\n"), 60)} after "..." stands at lines ${lineAt(text, nearest)} and ${lineAt(text, again)}; add a line to it`);
  }
  return nearest;
}

/** Every place OLD stands, with the text its "..." lines skipped. */
function find(text, old) {
  const parts = [[]];
  for (const line of old) {
    if (isSkip(line) && old.length > 1) parts.push([]);
    else parts.at(-1).push(line);
  }
  const wanted = parts.map((part) => part.join("\n"));
  if (wanted.some((part) => !part.trim())) throw new Error('"..." needs a line of text above and below it');
  const found = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(wanted[0], from);
    if (start < 0) return found;
    let end = start + wanted[0].length;
    from = end;
    const skipped = [];
    for (let i = 1; i < wanted.length; i++) {
      const at = findPart(text, wanted[i], start, end, i === wanted.length - 1);
      if (at < 0) return found;
      skipped.push(text.slice(end, at));
      end = at + wanted[i].length;
    }
    found.push({ start, end, skipped });
  }
}

/** OLD typed with other indentation or trailing spaces: the one place whose
 *  trimmed lines agree, and the indentation the new text needs there. */
function findLoose(text, old) {
  const lines = text.split("\n");
  const wanted = old.map((line) => line.trim());
  if (wanted.includes("...") || !wanted.some((line) => line.length > 5)) return undefined;
  const at = [];
  for (let i = 0; i + wanted.length <= lines.length; i++) {
    if (wanted.every((line, k) => lines[i + k].trim() === line)) at.push(i);
  }
  if (at.length !== 1) return undefined;
  const first = wanted.findIndex(Boolean);
  const indent = (line) => /^\s*/.exec(line)[0];
  const start = lines.slice(0, at[0]).reduce((sum, line) => sum + line.length + 1, 0);
  const matched = lines.slice(at[0], at[0] + wanted.length);
  return { start, end: start + matched.join("\n").length, skipped: [], from: indent(old[first]), to: indent(matched[first]) };
}

/** The lines that look most like OLD, for the error message. */
function excerpt(text, old) {
  const lines = text.split("\n");
  const wanted = new Set(old.map((line) => line.trim()).filter((line) => line.length > 3));
  const words = new Set([...wanted].join(" ").match(/[\w$-]{3,}/g) ?? []);
  const worth = lines.map((line) => (wanted.has(line.trim()) ? 5 : (line.match(/[\w$-]{3,}/g) ?? []).filter((word) => words.has(word)).length));
  let best = 0;
  let where = -1;
  for (let i = 0; i < lines.length; i++) {
    const score = worth.slice(i, i + old.length).reduce((sum, value) => sum + value, 0);
    if (score > best) [best, where] = [score, i];
  }
  if (best / Math.sqrt(old.length + 1) < 1) return "";
  const shown = lines.slice(where, where + Math.min(8, old.length + 2));
  return `; nearest:\n${shown.map((line, k) => `    ${where + k + 1} ${line.slice(0, 170)}`).join("\n")}`;
}

/** NEW with every "..." line replaced by the text OLD skipped there. */
function fill(neu, skipped, path) {
  const holes = neu.filter(isSkip).length;
  if (!holes || (!skipped.length && !NO_ELLIPSIS.test(path))) return neu.join("\n");
  if (!skipped.length) throw new Error('the new text has a "..." line, but the old text skips nothing to put there; write the lines out');
  if (holes !== skipped.length) throw new Error(`the new text has ${holes} "..." lines, the old text ${skipped.length}`);
  const parts = [[]];
  for (const line of neu) {
    if (isSkip(line)) parts.push([]);
    else parts.at(-1).push(line);
  }
  let out = parts[0].join("\n");
  skipped.forEach((text, i) => {
    // No line above or below the skipped ones: a line break goes with it.
    let put = parts[i].length ? text : text.replace(/^\n/, "");
    if (i === skipped.length - 1 && !parts[i + 1].length) put = put.replace(/\n$/, "");
    out += put + parts[i + 1].join("\n");
  });
  return out;
}

const sameLines = (a, b) => a.length === b.length && a.every((line, i) => line.trim() === b[i].trim());

/** The edited files, and what does not fit. */
function apply(jobs) {
  const files = new Map();
  const errors = [];
  const bad = new Set();
  let excerpts = 0;
  const load = (path) => {
    // Two spellings of one path are one file, or the second write would undo the first.
    const real = existsSync(path) ? realpathSync(path) : resolve(path);
    if (!files.has(real) && existsSync(path)) files.set(real, { path, real, spans: [], added: 0, removed: 0, notes: [], ...read(path) });
    return { real, file: files.get(real) };
  };
  const applyBlock = (job) => {
    const { file } = load(job.path);
    if (!file) throw new Error(`no such file${sameName(job.path)}`);
    if (!job.old.some((line) => line.trim())) throw new Error('the old text is empty; give an anchor with "<<< after", or start a new file with "@+ path"');
    if (!job.mode && job.old.join("\n") === job.neu.join("\n")) throw new Error("the new text is the same as the old text");
    if (job.mode === "after" || job.mode === "before") {
      if (!job.neu.length) throw new Error("there is no new text to insert");
      const edge = job.mode === "after" ? job.neu.slice(0, job.old.length) : job.neu.slice(-job.old.length);
      if (sameLines(edge, job.old)) throw new Error("the new text repeats the anchor; leave it out");
    }
    if (job.mode === "all" && job.old.length > 1 && job.old.some(isSkip)) throw new Error('"..." does not work with "<<< all"');
    let hits = find(file.text, job.old);
    let neu = job.neu;
    if (!hits.length) {
      const loose = findLoose(file.text, job.old);
      if (loose) {
        hits = [loose];
        if (loose.from !== loose.to) {
          neu = neu.map((line) => (line.trim() && line.startsWith(loose.from) ? loose.to + line.slice(loose.from.length) : line));
          file.notes.push(`block ${job.block} re-indented`);
        }
      }
    }
    if (!hits.length) throw new Error(`no match for ${quote(job.old)}${excerpts++ < MAX_EXCERPTS ? excerpt(file.text, job.old) : ""}`);
    if (hits.length > 1 && job.mode !== "all") {
      throw new Error(`${hits.length} matches for ${quote(job.old)}, at lines ${hits.slice(0, 8).map((hit) => lineAt(file.text, hit.start)).join(", ")}; add a line of context or use "<<< all"`);
    }
    for (const hit of hits.reverse()) replace(file, hit, fill(neu, hit.skipped, job.path), job.mode);
  };
  for (const job of jobs) {
    const where = job.block ? `${job.path} block ${job.block}` : job.path;
    try {
      if (job.create === undefined) applyBlock(job);
      else {
        const { real, file } = load(job.path);
        if (file) throw new Error('already exists; change it with "@ path"');
        files.set(real, { path: job.path, real, text: job.create, created: true, spans: [], added: 0, removed: 0, notes: [] });
      }
    } catch (error) {
      bad.add(job);
      const text = `${/^no such file/.test(error.message) ? job.path : where}: ${error.message}`;
      if (!errors.includes(text)) errors.push(text);
    }
  }
  return { files: [...files.values()], errors, bad };
}

/** Puts NEW in place of one match and records the lines it now takes. */
function replace(file, hit, neu, mode) {
  const { text } = file;
  const insert = mode === "after" || mode === "before";
  let { start, end } = hit;
  let put = neu;
  if (mode === "after") {
    const lineEnd = text.indexOf("\n", end);
    start = end = lineEnd < 0 ? text.length : lineEnd;
    put = `\n${neu}`;
  } else if (mode === "before") {
    start = end = text.lastIndexOf("\n", start - 1) + 1;
    put = `${neu}\n`;
  }
  const added = neu || insert ? neu.split("\n").length : 0;
  const removed = insert ? 0 : text.slice(start, end).split("\n").length;
  // Whole lines replaced by nothing take their line break with them.
  if (!added && (start === 0 || text[start - 1] === "\n") && text[end] === "\n") end++;
  const at = lineAt(text, start) + (mode === "after" ? 1 : 0);
  for (const span of file.spans) {
    if (span[0] >= at) {
      span[0] += added - removed;
      span[1] += added - removed;
    }
  }
  file.text = text.slice(0, start) + put + text.slice(end);
  file.spans.push([at, at + Math.max(added, 1) - 1]);
  file.added += added;
  file.removed += removed;
}

/** Writes every file, or puts back the ones already written. */
function write(files) {
  const touched = [];
  try {
    for (const file of files) {
      mkdirSync(dirname(file.real), { recursive: true });
      touched.push(file);
      writeFileSync(file.real, file.crlf ? file.text.replaceAll("\n", "\r\n") : file.text);
    }
  } catch (error) {
    for (const file of touched) {
      try {
        if (file.created) rmSync(file.real, { force: true });
        else writeFileSync(file.real, file.before);
      } catch {
        // The write that failed is reported below.
      }
    }
    throw error;
  }
}

const savedPath = (id) => join(tmpdir(), `${SAVED_PREFIX}${id}.json`);

/** Keeps the blocks that fit, so only the wrong ones have to be sent again.
 *  Returns their ID. */
function save(jobs) {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(SAVED_PREFIX)) continue;
    try {
      const path = join(tmpdir(), name);
      if (Date.now() - lstatSync(path).mtimeMs > SAVED_HOURS * 3_600_000) rmSync(path);
    } catch {
      // Another run removed it.
    }
  }
  const id = randomBytes(3).toString("hex");
  writeFileSync(savedPath(id), JSON.stringify({ cwd: process.cwd(), jobs }), { mode: 0o600, flag: "wx" });
  return id;
}

function restore(id) {
  const path = savedPath(id);
  if (!/^[0-9a-f]{6}$/.test(id ?? "") || !existsSync(path)) throw new Error(`no saved blocks under "${id ?? ""}"; send all blocks again without -c`);
  const stat = lstatSync(path);
  if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) throw new Error(`${path} is not yours`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function report(file) {
  if (file.created) return `${file.path} new, ${file.text.split("\n").length - 1} lines`;
  const spans = file.spans.sort((a, b) => a[0] - b[0]).map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`));
  return `${file.path} ${spans.join(" ")} (+${file.added} -${file.removed})${file.notes.length ? ` ${file.notes.join(", ")}` : ""}`;
}

function main(args) {
  const stop = (text) => {
    console.log(text);
    process.exitCode = 1;
  };
  let dry = false;
  let resume;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-h" || args[i] === "--help") return console.log(HELP);
    if (args[i] === "-n") dry = true;
    else if (args[i] === "-c") resume = args[++i] ?? "";
    else return stop(`unknown argument "${args[i]}": the edits come from stdin\n${HELP}`);
  }
  let jobs = [];
  try {
    if (resume !== undefined) {
      const kept = restore(resume);
      process.chdir(kept.cwd);
      jobs = kept.jobs;
    }
    jobs = [...jobs, ...parse(process.stdin.isTTY ? "" : readFileSync(0, "utf8"))];
  } catch (error) {
    return stop(`nothing written: ${error.message}`);
  }
  if (!jobs.length) return stop(HELP);

  const { files, errors, bad } = apply(jobs);
  if (errors.length) {
    const good = jobs.filter((job) => !bad.has(job));
    const more = errors.length > MAX_ERRORS ? `\n… ${errors.length - MAX_ERRORS} more` : "";
    let hint = "";
    try {
      if (good.length) hint = `\nThe other ${good.length} fit and are kept: send only the corrected ones to "node scripts/edit.mjs -c ${save(good)}"`;
    } catch {
      // Nowhere to keep them: every block has to be sent again.
    }
    if (resume) rmSync(savedPath(resume), { force: true });
    return stop(`nothing written, ${bad.size} of ${jobs.length} did not fit:\n${errors.slice(0, MAX_ERRORS).join("\n")}${more}${hint}`);
  }
  try {
    if (!dry) write(files);
  } catch (error) {
    return stop(`nothing written: ${error.message}`);
  }
  for (const file of files) console.log(report(file));
  if (dry) console.log("-n: nothing written");
  else if (resume) rmSync(savedPath(resume), { force: true });
}

main(process.argv.slice(2));
