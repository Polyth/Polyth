import { createReadStream, existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { claudeConfigDir } from "./preferences.ts";
import type { SourceRecord, SourceSession } from "@polyth/contracts";

/** Claude Code writes one JSONL transcript per session under a project
 * directory derived from the working directory. Polyth reads that native
 * transcript directly; the Agent SDK is not started for an import listing. */
const MAX_LISTED = 100;

/** Where a Claude Code process Polyth launches now keeps its transcripts: under
 * the account's directory, else the `CLAUDE_CONFIG_DIR` it inherits from the
 * server, else `~/.claude`. Read on each use, as each launch does. */
export const claudeProjectsDir = (accountDir?: string): string =>
    (accountDir ? undefined : process.env.POLYTH_CLAUDE_PROJECTS_DIR?.trim()) || join(claudeConfigDir(accountDir), "projects");

/** Claude Code replaces every non-alphanumeric cwd character with `-`. */
export function claudeProjectDir(cwd: string, projectsDir = claudeProjectsDir()): string {
    const encoded = resolve(cwd).replace(/[^a-zA-Z0-9]/g, "-");
    return join(projectsDir, encoded);
}

/** A native session id that is safe to look up as a file name. */
const NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

/** The transcript of native session `id` in whichever project folder holds
 * it. Claude Code names the file after the session, so one directory listing
 * finds it without knowing the cwd it ran in. */
export async function findClaudeTranscript(id: string, projectsDir = claudeProjectsDir()): Promise<string | undefined> {
    if (!NATIVE_ID.test(id)) return undefined;
    const folders = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    for (const folder of folders) {
        if (!folder.isDirectory()) continue;
        const file = join(projectsDir, folder.name, `${id}.jsonl`);
        if (await stat(file).then((info) => info.isFile(), () => false)) return file;
    }
    return undefined;
}

/** Entries Claude Code writes for itself, mostly when a process ends or
 *  opens a session: titles, the last prompt for its picker, cost and
 *  ownership state. None of them is conversation the model sees, so they may
 *  follow the last turn Polyth recorded (an unknown type never does). */
const CLAUDE_BOOKKEEPING_TYPES: ReadonlySet<string> = new Set([
    "last-prompt",
    "ai-title",
    "custom-title",
    "summary",
    "cost-state",
    "session-owner",
    "atis-latch",
    "api-request-route",
    "tools-used",
    "pr-link",
    "mode",
    "permission-mode",
]);

/** Whether one transcript line is Claude Code's own bookkeeping
 *  (HarnessProvider.nativeTranscriptBookkeeping). */
export function isClaudeBookkeepingLine(line: string): boolean {
    try {
        const entry = JSON.parse(line) as { type?: unknown };
        return typeof entry.type === "string" && CLAUDE_BOOKKEEPING_TYPES.has(entry.type);
    }
    catch {
        return false;
    }
}

const notFound = () => Object.assign(new Error("native session not found"), { code: "not-found" });

type ContentBlock = { type?: string; text?: unknown };

const textFromContent = (content: unknown): string => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter((block): block is ContentBlock => Boolean(block) && typeof block === "object")
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text as string)
        .filter(Boolean)
        .join("\n");
};

const parseLine = (line: string): Record<string, unknown> | undefined => {
    if (!line) return undefined;
    try {
        const parsed: unknown = JSON.parse(line);
        return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
    }
    catch {
        return undefined;
    }
};

const dialogueRole = (entry: Record<string, unknown>): "user" | "assistant" | undefined => {
    if (entry.type !== "user" && entry.type !== "assistant") return undefined;
    // Sidechains are subagent/tool transcripts, not the parent conversation.
    if (entry.isSidechain === true) return undefined;
    return entry.type;
};

const messageContent = (entry: Record<string, unknown>): unknown => {
    const message = entry.message;
    return message && typeof message === "object" ? (message as { content?: unknown }).content : undefined;
};

async function* readClaudeFile(file: string): AsyncIterable<SourceRecord> {
    const reader = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    try {
        for await (const line of reader) {
            const entry = parseLine(line);
            if (!entry) continue;
            const role = dialogueRole(entry);
            if (!role) continue;
            const text = textFromContent(messageContent(entry));
            if (!text.trim()) continue;
            const raw = entry.timestamp;
            const time = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
            yield { role, text, ...(Number.isFinite(time) ? { time } : {}) };
        }
    }
    finally {
        reader.close();
    }
}

export async function* readClaudeSession(
    context: { cwd: string },
    ref: string,
    projectsDir = claudeProjectsDir(),
): AsyncIterable<SourceRecord> {
    const root = resolve(claudeProjectDir(context.cwd, projectsDir));
    const file = resolve(ref);
    if (file !== root && !file.startsWith(root + sep)) throw notFound();
    if (!existsSync(file)) throw notFound();
    yield* readClaudeFile(file);
}

async function readClaudeMetadata(file: string): Promise<{ title: string } | undefined> {
    const reader = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    let sawDialogue = false;
    let title: string | undefined;
    let firstUser: string | undefined;
    let scanned = 0;
    try {
        for await (const line of reader) {
            const entry = parseLine(line);
            if (!entry) continue;
            if (entry.type === "ai-title" && typeof entry.aiTitle === "string" && entry.aiTitle.trim()) {
                title = entry.aiTitle.trim();
                if (firstUser) break;
                continue;
            }
            const role = dialogueRole(entry);
            if (!role) continue;
            sawDialogue = true;
            if (!firstUser && role === "user") {
                const text = textFromContent(messageContent(entry)).trim();
                if (text) firstUser = text;
                if (title) break;
            }
            // Titles are written near the start; stop before scanning a whole
            // multi-megabyte transcript just to list it.
            if (++scanned > 4_000) break;
        }
    }
    finally {
        reader.close();
    }
    if (!sawDialogue) return undefined;
    return { title: (title || firstUser || "Claude session").replace(/\s+/g, " ").slice(0, 200) };
}

export async function listClaudeSessions(cwd: string, projectsDir = claudeProjectsDir()): Promise<SourceSession[]> {
    const dir = claudeProjectDir(cwd, projectsDir);
    let names: string[];
    try {
        names = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
    }
    catch {
        return [];
    }
    const stated = await Promise.all(names.map(async (name) => {
        const file = join(dir, name);
        const info = await stat(file).catch(() => undefined);
        return info ? { file, mtime: info.mtimeMs } : undefined;
    }));
    const recent = stated
        .filter((item): item is { file: string; mtime: number } => Boolean(item))
        .sort((left, right) => right.mtime - left.mtime)
        .slice(0, MAX_LISTED);
    const sessions: SourceSession[] = [];
    for (const item of recent) {
        const meta = await readClaudeMetadata(item.file);
        if (!meta) continue;
        sessions.push({ ref: item.file, title: meta.title, updatedAt: item.mtime });
    }
    return sessions;
}

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_FORK_DEPTH = 16;

interface ChainEntry { uuid: string; parentUuid?: string; forkedFrom?: { sessionId: string; messageUuid: string } }

/** The chain entries of one transcript (sidechain entries excluded), plus the
 * session it was forked from. Streamed: a transcript can be tens of MB. */
async function readChain(file: string): Promise<{ entries: ChainEntry[]; parent?: string } | undefined> {
    if (!existsSync(file)) return undefined;
    const entries: ChainEntry[] = [];
    let parent: string | undefined;
    const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
        if (!line.includes('"uuid"')) continue;
        let row: Record<string, unknown>;
        try { row = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (!row || typeof row !== "object" || row.isSidechain === true || typeof row.uuid !== "string") continue;
        const from = row.forkedFrom as { sessionId?: unknown; messageUuid?: unknown } | undefined;
        const forkedFrom = typeof from?.sessionId === "string" && typeof from.messageUuid === "string"
            ? { sessionId: from.sessionId, messageUuid: from.messageUuid } : undefined;
        if (forkedFrom && !parent) parent = forkedFrom.sessionId;
        entries.push({ uuid: row.uuid, ...(typeof row.parentUuid === "string" ? { parentUuid: row.parentUuid } : {}), ...(forkedFrom ? { forkedFrom } : {}) });
    }
    return { entries, parent };
}

/**
 * The uuid at which a native fork must be cut so the copy holds exactly the
 * history before the turn `beforeTurnId`. The adapter sends each prompt with
 * the operation id as its uuid, so that prompt's entry carries it; its
 * `parentUuid` is the last entry of the preceding history, and
 * `forkSession({ upToMessageId })` keeps everything up to and including it.
 * A fork remaps every uuid (each copy names its source in `forkedFrom`), so a
 * turn from an earlier generation is found by walking the lineage files.
 * Undefined when the transcript, the turn or the chain cannot be proven
 * (including the session's first prompt, which has no predecessor).
 */
export async function claudeForkPoint(input: { cwd: string; sessionId: string; beforeTurnId: string; projectsDir?: string }): Promise<string | undefined> {
    const dir = claudeProjectDir(input.cwd, input.projectsDir ?? join(claudeConfigDir(), "projects"));
    const visited = new Set<string>();
    const locate = async (sessionId: string, turnId: string, depth: number): Promise<{ entries: ChainEntry[]; uuid: string } | undefined> => {
        if (depth > MAX_FORK_DEPTH || !SESSION_ID.test(sessionId) || visited.has(sessionId)) return undefined;
        visited.add(sessionId);
        const chain = await readChain(join(dir, `${sessionId}.jsonl`));
        if (!chain) return undefined;
        if (chain.entries.some(entry => entry.uuid === turnId)) return { entries: chain.entries, uuid: turnId };
        if (!chain.parent) return undefined;
        const upstream = await locate(chain.parent, turnId, depth + 1);
        if (!upstream) return undefined;
        const copy = chain.entries.find(entry => entry.forkedFrom?.sessionId === chain.parent && entry.forkedFrom?.messageUuid === upstream.uuid);
        return copy ? { entries: chain.entries, uuid: copy.uuid } : undefined;
    };
    const found = await locate(input.sessionId, input.beforeTurnId, 0);
    if (!found) return undefined;
    const target = found.entries.find(entry => entry.uuid === found.uuid);
    const cut = target?.parentUuid;
    return cut && found.entries.some(entry => entry.uuid === cut) ? cut : undefined;
}
