#!/usr/bin/env node
// Release notes for the external builder's GitHub Releases (see
// docs/operations/releases.md, "Release channels"). The builder's publish job
// runs, inside a source checkout with full commit history:
//
//   node scripts/ci/release-notes.mjs --channel <stable|nightly> \
//     --version <X.Y.N[-id]> --releases <releases.json> --out <notes.md> [--head <rev>]
//
// releases.json is the builder repository's `GET /releases` response. The
// previous release of the channel is the newest older version the channel
// would update from; its hidden source marker gives the exact commit range.
// Commits are grouped into New / Improvements / Fixes / Under the hood, and
// every human contributor (authors and Co-authored-by trailers) is credited;
// bot and AI-agent identities are skipped. Writes `title=` to $GITHUB_OUTPUT
// when set.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { channelOfVersion, resolveReleaseChannel } from "./update-feed.mjs";
import { identityKind, parseCoAuthors } from "./commit-identities.mjs";

/** Releases whose changes a channel's notes are measured from. */
const BASE_CHANNELS = { stable: ["stable"], nightly: ["nightly"] };
const CHANNEL_LABELS = { stable: "Stable", nightly: "Nightly" };
const CHANNEL_BLURBS = {
  stable: "The recommended build for everyone, promoted by hand once it has been tested.",
  nightly: "Built automatically every morning from the newest code. Expect rough edges.",
};
const SOURCE_MARKER = /<!--\s*polyth-release:[^>]*\bsource=([0-9a-f]{40})\b[^>]*-->/;
/** Without a usable previous release, look back this far. */
const FALLBACK_COMMITS = 50;
const SECTION_LIMIT = 80;
const SUMMARY_LIMIT = 220;

export const SECTIONS = [
  { key: "features", title: "✨ New" },
  { key: "improvements", title: "🚀 Improvements" },
  { key: "fixes", title: "🐛 Fixes" },
  { key: "maintenance", title: "🧰 Under the hood", collapsed: true },
];

const CONVENTIONAL = /^(\w+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/;
const CONVENTIONAL_SECTIONS = {
  feat: "features", feature: "features",
  fix: "fixes", hotfix: "fixes",
  perf: "improvements", i18n: "improvements", ux: "improvements", ui: "improvements", style: "improvements",
  docs: "maintenance", doc: "maintenance", test: "maintenance", tests: "maintenance", ci: "maintenance",
  build: "maintenance", chore: "maintenance", refactor: "maintenance", revert: "maintenance", deps: "maintenance",
  security: "fixes",
};
/** The repository's own title style: `[Fix] Subject`, `[Feature] Subject`, `[Improvement] Subject`. */
const BRACKET = /^\[([^\]]{1,20})\]\s*(.+)$/;
const BRACKET_SECTIONS = {
  feature: "features", feat: "features", new: "features", add: "features",
  fix: "fixes", fixes: "fixes", bugfix: "fixes", hotfix: "fixes", bug: "fixes", security: "fixes", vuln: "fixes",
  improvement: "improvements", improve: "improvements", enhancement: "improvements", polish: "improvements",
  perf: "improvements", performance: "improvements", ux: "improvements", ui: "improvements", style: "improvements",
  docs: "maintenance", doc: "maintenance", test: "maintenance", tests: "maintenance", ci: "maintenance",
  build: "maintenance", chore: "maintenance", refactor: "maintenance", deps: "maintenance",
  infra: "maintenance", maintenance: "maintenance", release: "maintenance",
  // A removal deletes something rather than shipping it: it reads as work, not
  // as a new behaviour, so it belongs under "Under the hood".
  remove: "maintenance", removed: "maintenance",
  // `[Session]` titles come from the workbench's own session actions ("New
  // session <id>"), not from a change a reader can act on.
  session: "maintenance", sessions: "maintenance",
  // Investigation tags name work, not a shipped change: they belong under
  // "Under the hood", and `[Debug]` is a fix. A tag nobody listed here keeps
  // its brackets in the title and falls back to the verb/path rules.
  debug: "fixes", investigate: "maintenance", investigation: "maintenance",
  verify: "maintenance", verification: "maintenance",
  analysis: "maintenance", analyse: "maintenance", analyze: "maintenance",
  research: "maintenance", question: "maintenance", idea: "maintenance",
  // A reported problem and a design write-up name a change, not a tool: an
  // issue is a bug, a design note ships as an improvement.
  issue: "fixes", bugreport: "fixes", design: "improvements", mockup: "improvements",
};
/**
 * A commit made from a session link can carry the link itself as its title
 * (`[@New session](polyth://session/…)`), sometimes truncated before the
 * closing parenthesis. The link is navigation, never a public title: keep its
 * label and file the work under "Under the hood" with the other session tags.
 */
const SESSION_LINK = /^\[@?([^\]]+)\]\(polyth:\/\/session\/[^\s)]*\)?/;
/**
 * A session's own commit title often starts with who wrote it —
 * `Iryna — designer: the top bar island reads the same`. That prefix names a
 * person and a role, not the change, so it never reaches the public notes.
 * Only a short name followed by a known role word (designer, developer,
 * agent…) is stripped, so prose that happens to contain an em dash stays.
 */
const SESSION_PREFIX = /^[\p{Lu}][\p{L}'’.-]*(?:\s+[\p{Lu}][\p{L}'’.-]*)?\s+—\s+(?:design|designer|dev|developer|engineer|agent|captain|reviewer|tester|researcher|writer|analyst)s?\s*:\s+(?=\S)/u;
const VERB_SECTIONS = [
  ["features", /^(add|adds|added|introduce|introduces|support|supports|implement|implements|create|creates|enable|enables|offer|offers|ship|ships|launch|new|дода\S*|додай)$/i],
  ["fixes", /^(fix|fixes|fixed|stop|stops|prevent|prevents|repair|restore|restores|resolve|resolves|correct|avoid|recover|unblock|guard|keep|keeps|don't|never|handle|виправ\S*)$/i],
  ["maintenance", /^(document|documents|docs|test|tests|type|types|refactor|rename|move|extract|bump|pin|upgrade|lint|format|tidy|revert|clean|cleanup|перевір\S*|ci|chore)$/i],
];
/** A commit touching only these paths is maintenance whatever its subject says. */
const MAINTENANCE_PATH = /(^|\/)(docs?|tests?|__tests__|\.agents|\.github|\.claude|\.pi)\/|\.(test|spec)\.[cm]?[jt]sx?$|\.md$|^AGENTS\.md$|^scripts\/|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|Cargo\.lock)$/;
// "Merge X into Y" is a squashed local merge, not a change a reader can act on.
const NOISE_SUBJECT = /^(wip\b|fixup!|squash!|amend!|merge (branch|remote-tracking|pull request|origin)\b|merge\b.*\binto\b)/i;

const NOREPLY_LOGIN = /^(?:\d+\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))@users\.noreply\.github\.com$/i;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!key?.startsWith("--") || argv[i + 1] === undefined) throw new Error(`Bad argument near ${JSON.stringify(key)}`);
    args[key.slice(2)] = argv[i + 1];
  }
  return args;
}

function versionParts(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  return match ? match.slice(1, 4).map(Number) : null;
}

/** Numeric X.Y.N order. Run numbers are unique across channels, so the prerelease id never decides. */
export function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  if (!left || !right) throw new Error(`Cannot compare ${a} and ${b}`);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

/**
 * The newest published release older than `version` that `channel` measures
 * its changes from; the first release of a channel counts from the newest
 * older release of any channel.
 */
export function pickBaseRelease(releases, channel, version) {
  const newest = (accepted) => {
    let best = null;
    for (const release of releases ?? []) {
      if (release?.draft || typeof release?.tag_name !== "string") continue;
      const tagVersion = release.tag_name.replace(/^v/, "");
      const tagChannel = channelOfVersion(tagVersion);
      if (!tagChannel || !accepted.includes(tagChannel) || compareVersions(tagVersion, version) >= 0) continue;
      if (!best || compareVersions(tagVersion, best.tag_name) > 0) best = release;
    }
    return best;
  };
  return newest(BASE_CHANNELS[resolveReleaseChannel(channel)]) ?? newest(Object.keys(BASE_CHANNELS));
}

export function releaseSource(body) {
  return SOURCE_MARKER.exec(body ?? "")?.[1] ?? null;
}

export function releaseMarker(channel, source) {
  return `<!-- polyth-release: channel=${channel} source=${source} -->`;
}

/**
 * A squash-merged branch starts its body with the pull request's bullet list,
 * whose items repeat the commit subjects (`* [Feature] …`). Those lines are
 * navigation, not prose, so they never become the public summary.
 */
const BODY_NAVIGATION = /^\s*(?:[-*+]\s+)?\[[A-Za-z][A-Za-z0-9 _-]{0,24}\]\s/;

/** Trailing words that leave a truncated summary dangling (`…, so…`, `… and…`). */
const DANGLING_CONNECTOR = /\s+(?:and|or|but|so|because|which|that|while|when|where|with|without|for|to|of|in|on|at|by|from|as|if|than|then|into|over|under|after|before|the|a|an|its|their|our|his|her|this|these|those|is|are|was|were|be|been|will|would|can|could|may|might|must|should|has|have|had)$/i;

/** A paragraph made only of list items reads as a table of contents, not a sentence. */
function firstProseParagraph(text) {
  const paragraphs = text.split(/\n\s*\n/);
  const prose = paragraphs.find((paragraph) =>
    paragraph.split(/\r?\n/).some((line) => line.trim() && !/^\s*(?:[-*+]|\d+[.)])\s/.test(line)),
  );
  return (prose ?? "").replace(/\s+/g, " ").trim();
}

/** Periods that end an abbreviation, not the sentence (`(e.g. OpenCode)`). */
const SENTENCE_ABBREVIATION = /(?:^|[\s(\["'“])(?:e\.g|i\.e|etc|vs|cf|approx|incl|resp|fig|no|dr|mr|mrs|ms|prof|st)\.$/i;

/** The first sentence of a paragraph, skipping abbreviations and decimals. */
function firstSentence(paragraph) {
  const enders = /[.!?](?=\s|$)/g;
  for (let match = enders.exec(paragraph); match; match = enders.exec(paragraph)) {
    const before = paragraph.slice(0, match.index + 1);
    if (SENTENCE_ABBREVIATION.test(before)) continue;
    if (/\d$/.test(before.slice(0, -1)) && /\.\d/.test(before.slice(-3))) continue;
    return before;
  }
  return paragraph;
}

/** Commit message body without trailers and with the first paragraph's first sentence as the summary. */
export function commitSummary(body) {
  const text = (body ?? "")
    .split(/\r?\n/)
    .filter((line) => !/^[A-Za-z-]+:\s+\S.*<[^>]+>\s*$/.test(line) && !/^(signed-off-by|change-id):/i.test(line))
    .filter((line) => !BODY_NAVIGATION.test(line) && !/^\s*#{1,6}\s+\S/.test(line))
    .join("\n")
    .trim();
  const paragraph = firstProseParagraph(text);
  if (!paragraph || /^started by session\b/i.test(paragraph)) return "";
  const sentence = firstSentence(paragraph);
  if (sentence.length <= SUMMARY_LIMIT) return sentence;
  const cut = sentence.slice(0, SUMMARY_LIMIT);
  let summary = cut.slice(0, Math.max(cut.lastIndexOf(" "), SUMMARY_LIMIT - 40)).replace(/[,;:\s]+$/, "");
  // A cut that lands after "so" or "and" ends in a dangling fragment; drop the connector too.
  for (let match = DANGLING_CONNECTOR.exec(summary); match; match = DANGLING_CONNECTOR.exec(summary)) {
    summary = summary.slice(0, match.index).replace(/[,;:\s]+$/, "");
  }
  // A cut inside a parenthetical leaves `(e.g.` or `(see` behind; drop the
  // unfinished aside instead of publishing half of it.
  if ((summary.match(/\(/g) ?? []).length > (summary.match(/\)/g) ?? []).length) {
    summary = summary.slice(0, summary.lastIndexOf("(")).replace(/[\s,;:]+$/, "");
  }
  return `${summary}…`;
}

/** { section, title } for a commit: conventional type, then leading verb, then the paths it touched. */
export function classifyCommit(commit) {
  let subject = commit.subject.trim().replace(SESSION_PREFIX, "");
  let section = null;
  const sessionLink = SESSION_LINK.exec(subject);
  if (sessionLink) subject = sessionLink[1].trim();
  const bracketed = BRACKET.exec(subject);
  const bracketSection = bracketed && BRACKET_SECTIONS[bracketed[1].trim().toLowerCase()];
  if (bracketSection) {
    section = bracketSection;
    subject = bracketed[2].trim();
  }
  const conventional = CONVENTIONAL.exec(subject);
  if (conventional && Object.hasOwn(CONVENTIONAL_SECTIONS, conventional[1].toLowerCase())) {
    section = CONVENTIONAL_SECTIONS[conventional[1].toLowerCase()];
    subject = conventional[4].trim();
  }
  if (!section) {
    subject = subject.trim();
    const verb = subject.split(/\s+/)[0]?.replace(/[:,]$/, "") ?? "";
    section = VERB_SECTIONS.find(([, pattern]) => pattern.test(verb))?.[0] ?? "improvements";
  }
  if (sessionLink) section = "maintenance";
  const files = commit.files ?? [];
  if (files.length > 0 && files.every((file) => MAINTENANCE_PATH.test(file))) section = "maintenance";
  // A leading word that already carries its own casing (iOS, macOS, eBay, PDF)
  // keeps it; only an ordinary lowercase or capitalised word is normalised.
  const firstWord = subject.split(/\s+/)[0] ?? "";
  const mixedCase = /^\p{Ll}[\p{Lu}]/u.test(firstWord);
  const title = (mixedCase ? subject : subject.charAt(0).toUpperCase() + subject.slice(1)).replace(/\.$/, "");
  return { section, title };
}

/**
 * Humans credited by the commits, most active first. Human identities sharing
 * an email or exact name are one person (the repository .mailmap applies to
 * authors first); a GitHub noreply address becomes an @mention. Each commit
 * counts once per contributor. Bot and AI-agent identities (including any
 * Co-authored-by trailer naming a model or harness) are never credited.
 */
export function summarizeContributors(commits) {
  const people = [];
  const byKey = new Map();
  const personFor = (identity) => {
    const keys = [`e:${identity.email.toLowerCase()}`, `n:${identity.name.trim().toLowerCase()}`];
    const found = [...new Set(keys.map((key) => byKey.get(key)).filter(Boolean))];
    let person = found[0];
    if (!person) {
      person = { names: new Map(), logins: new Set(), commits: new Set() };
      people.push(person);
    }
    for (const other of found.slice(1)) {
      for (const [name, count] of other.names) person.names.set(name, (person.names.get(name) ?? 0) + count);
      for (const login of other.logins) person.logins.add(login);
      for (const sha of other.commits) person.commits.add(sha);
      people.splice(people.indexOf(other), 1);
      for (const [key, value] of byKey) if (value === other) byKey.set(key, person);
    }
    for (const key of keys) byKey.set(key, person);
    return person;
  };
  for (const commit of commits) {
    for (const identity of [commit.author, ...(commit.coAuthors ?? [])]) {
      if (!identity?.name || !identity.email) continue;
      const kind = identityKind(identity);
      if (kind !== "human") continue;
      const person = personFor(identity);
      person.names.set(identity.name, (person.names.get(identity.name) ?? 0) + 1);
      const login = NOREPLY_LOGIN.exec(identity.email)?.[1];
      if (login) person.logins.add(login);
      person.commits.add(commit.sha);
    }
  }
  const byActivity = (a, b) => b.commits - a.commits || a.name.localeCompare(b.name);
  return people.map((person) => ({
    name: [...person.names].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
    login: [...person.logins].sort()[0] ?? null,
    commits: person.commits.size,
  })).sort(byActivity);
}

function git(cwd, args, allowFailure = false) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0 && !allowFailure) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result;
}

export function parseGitLog(output) {
  return output.split("\x1e").filter((chunk) => chunk.trim()).map((chunk) => {
    const [header, fileList = ""] = chunk.split("\x1d");
    const [sha, authorName, authorEmail, subject, body] = header.replace(/^\s+/, "").split("\x1f");
    return {
      sha, subject, body,
      author: { name: authorName, email: authorEmail },
      coAuthors: parseCoAuthors(body),
      files: fileList.split("\n").map((line) => line.trim()).filter(Boolean),
    };
  });
}

/** `git log --use-mailmap` maps authors only; map Co-authored-by identities through .mailmap too. */
function applyMailmap(repoDir, commits) {
  const identities = [...new Set(commits.flatMap((commit) => commit.coAuthors.map((person) => `${person.name} <${person.email}>`)))];
  if (identities.length === 0) return commits;
  const result = git(repoDir, ["check-mailmap", ...identities], true);
  if (result.status !== 0) return commits;
  const mapped = new Map(result.stdout.split("\n").filter(Boolean).map((line, index) => [identities[index], line]));
  for (const commit of commits) {
    commit.coAuthors = commit.coAuthors.map((person) => {
      const match = /^(.*?)\s*<([^>]+)>$/.exec(mapped.get(`${person.name} <${person.email}>`) ?? "");
      return match ? { name: match[1], email: match[2] } : person;
    });
  }
  return commits;
}

/**
 * Commits since the base release. An exact source marker gives `base..head`;
 * otherwise (first release of a channel, history rewritten) fall back to the
 * base's publication date, then to the newest FALLBACK_COMMITS.
 */
export function collectCommits(repoDir, { head = "HEAD", base = null } = {}) {
  const from = releaseSource(base?.body);
  let range;
  let basis;
  if (from && git(repoDir, ["merge-base", "--is-ancestor", from, head], true).status === 0) {
    range = [`${from}..${head}`];
    basis = "range";
  } else if (base?.published_at) {
    range = [`--since=${base.published_at}`, head];
    basis = "date";
  } else {
    range = [`--max-count=${FALLBACK_COMMITS}`, head];
    basis = "recent";
  }
  const output = git(repoDir, [
    "-c", "core.quotepath=off", "log", "--no-merges", "--no-renames", "--use-mailmap", "--name-only",
    "--format=%x1e%H%x1f%aN%x1f%aE%x1f%s%x1f%b%x1d", ...range,
  ]).stdout;
  const seen = new Set();
  const commits = applyMailmap(repoDir, parseGitLog(output)).filter((commit) => {
    if (NOISE_SUBJECT.test(commit.subject) || seen.has(commit.subject)) return false;
    seen.add(commit.subject);
    return true;
  });
  const source = git(repoDir, ["rev-parse", head]).stdout.trim();
  return { commits, basis, source };
}

function escapeMarkdown(text) {
  return text.replace(/([\\`*_<>[\]|])/g, "\\$1");
}

/**
 * The summary lives inside an HTML `<sub>`, where Markdown is not parsed: a
 * backslash escape would show up literally. Escape only what HTML reads, and
 * drop inline-code backticks so `` `memory.db` `` reads as plain text.
 */
function escapeHtml(text) {
  return text.replace(/`/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatDate(date) {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Kyiv" }).format(date);
}

function formatList(items) {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function releaseTitle(channel, version) {
  const label = CHANNEL_LABELS[resolveReleaseChannel(channel)];
  return `Polyth ${version.replace(/-.*$/, "")} · ${label}`;
}

/** The GitHub Release body. */
export function renderReleaseNotes({ channel, version, commits, base, basis, source, repository, date = new Date() }) {
  const releaseChannel = resolveReleaseChannel(channel);
  const lines = [];
  lines.push(`**${CHANNEL_LABELS[releaseChannel]}** · ${formatDate(date)} · built from \`${source.slice(0, 9)}\``, "");
  lines.push(`> ${CHANNEL_BLURBS[releaseChannel]}`, "");
  const baseLink = base
    ? (repository ? `[${base.tag_name}](https://github.com/${repository}/releases/tag/${base.tag_name})` : base.tag_name)
    : null;
  if (commits.length === 0) {
    lines.push(base ? `No code changes since ${baseLink}; this build repackages the same source.` : "No code changes found for this build.", "");
  } else {
    const since = !base
      ? "in the latest history"
      : basis === "range" ? `since ${baseLink}` : `since ${baseLink} was published`;
    lines.push(`**${plural(commits.length, "change")}** ${since}.`, "");
  }

  const grouped = new Map(SECTIONS.map((section) => [section.key, []]));
  for (const commit of commits) {
    const { section, title } = classifyCommit(commit);
    grouped.get(section).push({ title, summary: commitSummary(commit.body) });
  }
  for (const section of SECTIONS) {
    const entries = grouped.get(section.key);
    if (entries.length === 0) continue;
    const shown = entries.slice(0, SECTION_LIMIT);
    const body = shown.flatMap((entry) => entry.summary && !section.collapsed
      ? [`- **${escapeMarkdown(entry.title)}**`, `  <br><sub>${escapeHtml(entry.summary)}</sub>`]
      : [`- ${section.collapsed ? escapeMarkdown(entry.title) : `**${escapeMarkdown(entry.title)}**`}`]);
    if (entries.length > shown.length) body.push(`- …and ${entries.length - shown.length} more`);
    if (section.collapsed) {
      lines.push("<details>", `<summary><strong>${section.title}</strong> (${entries.length})</summary>`, "", ...body, "", "</details>", "");
    } else {
      lines.push(`### ${section.title}`, "", ...body, "");
    }
  }

  const people = summarizeContributors(commits);
  if (people.length > 0) {
    lines.push("### 💜 Contributors", "");
    const names = people.map((person) => `${person.login ? `@${person.login}` : `**${escapeMarkdown(person.name)}**`} (${plural(person.commits, "commit")})`);
    lines.push(`Thank you to ${formatList(names)}.`, "");
  }
  lines.push(releaseMarker(releaseChannel, source));
  return `${lines.join("\n")}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const channel = resolveReleaseChannel(args.channel);
    if (!args.version || !args.out) throw new Error("--version and --out are required");
    if (channelOfVersion(args.version) !== channel) throw new Error(`Version ${args.version} does not belong to the ${channel} channel`);
    const releases = args.releases ? JSON.parse(readFileSync(args.releases, "utf8")) : [];
    const base = pickBaseRelease(releases, channel, args.version);
    const { commits, basis, source } = collectCommits(resolve(args.repo ?? "."), { head: args.head ?? "HEAD", base });
    const notes = renderReleaseNotes({ channel, version: args.version, commits, base, basis, source, repository: process.env.GITHUB_REPOSITORY });
    writeFileSync(args.out, notes);
    const title = releaseTitle(channel, args.version);
    console.log(`release-notes: ${title}, ${commits.length} commits (${basis}${base ? ` from ${base.tag_name}` : ""})`);
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `title=${title}\n`);
  } catch (error) {
    console.error(`release-notes: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
