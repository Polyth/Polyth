// A private Claude Code chat that Polyth keeps (docs/architecture/multi-harness.md#private-sessions).
// `--resume <absolute path>` makes the CLI append to that very file, and it
// writes no transcript of its own. A new chat starts from a file with one
// harmless line, because the CLI refuses an absent or empty one.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { SessionProjection } from "@polyth/contracts";

const NATIVE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** What the CLI says when it does not take the file or the path. Broad: for a
 *  new chat a wrong match only means that this chat is not kept. */
const REFUSED_RE = /No conversation found|--resume\b|--no-session-persistence|session ID/i;
const PROBE_TIMEOUT_MS = 15_000;

export const privateClaudeFile = (dir: string, id: string): string => join(dir, `${id}.jsonl`);
export const refusedPrivateFile = (text: string): boolean => REFUSED_RE.test(text);
/** Claude Code's own two answers for a saved conversation it does not open: it
 *  is missing, empty, unreadable or without a valid line; or this CLI takes no
 *  path. Strict: a wrong match would cost a chat its native context. */
export const refusedClaudeResume = (text: string): boolean =>
    /\bNo conversation found with session ID\b|--resume requires a valid session\b/.test(text);

/** The first line of a new private chat: the CLI's own kind of note, which it
 *  accepts as a conversation and does not treat as a message. */
const startLine = (id: string, cwd: string, version: string): string => `${JSON.stringify({
    parentUuid: null, isSidechain: false, type: "system", subtype: "informational", content: "Conversation started", isMeta: true, level: "info",
    timestamp: new Date().toISOString(), uuid: randomUUID(), userType: "external", cwd, sessionId: id, version,
})}\n`;

export async function startPrivateClaudeFile(dir: string, id: string, cwd: string, version = "2.1.358"): Promise<string> {
    const file = privateClaudeFile(dir, id);
    // Also marks the id as one Polyth keeps, and later holds its side files.
    await mkdir(join(dir, id), { recursive: true, mode: 0o700 });
    const handle = await open(file, "wx", 0o600);
    try {
        await handle.writeFile(startLine(id, cwd, version));
        await handle.sync();
    }
    catch (error) {
        await handle.close().catch(() => undefined);
        await dropPrivateClaudeFile(dir, id);
        throw error;
    }
    await handle.close();
    return file;
}
/** Forget a file no turn has used. */
export async function dropPrivateClaudeFile(dir: string, id: string): Promise<void> {
    await rm(privateClaudeFile(dir, id), { force: true });
    await rm(join(dir, id), { recursive: true, force: true });
}

const accepted = new Map<string, Promise<boolean>>();
/** Whether this CLI takes such a file: one start without a prompt (no model
 *  turn), once per executable version. Asked before the runtime promises
 *  anything, so a CLI that refuses leads to the ordinary retelling. Only a
 *  clear refusal counts; a slow or failed start decides nothing. */
export function claudeAcceptsPrivateFile(executable: string, version: string, env: NodeJS.ProcessEnv, run = probe): Promise<boolean> {
    const key = `${executable}\0${version}`;
    const known = accepted.get(key);
    if (known) return known;
    const answer = run(executable, version, env).then((verdict) => {
        if (verdict === undefined) accepted.delete(key);
        return verdict !== false;
    }, () => { accepted.delete(key); return true; });
    accepted.set(key, answer);
    return answer;
}
async function probe(executable: string, version: string, env: NodeJS.ProcessEnv): Promise<boolean | undefined> {
    const dir = await mkdtemp(join(tmpdir(), "polyth-claude-probe-"));
    try {
        const file = await startPrivateClaudeFile(dir, randomUUID(), dir, version);
        return await new Promise<boolean | undefined>((resolve) => {
            const child = spawn(executable, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--setting-sources", "", "--strict-mcp-config", "--resume", file],
                { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
            let text = "";
            let verdict: boolean | undefined;
            const timer = setTimeout(() => child.kill(), PROBE_TIMEOUT_MS);
            const read = (chunk: Buffer) => {
                text = (text + chunk.toString("utf8")).slice(-65_536);
                if (verdict === undefined && text.includes('"control_response"')) { verdict = true; child.stdin.end(); }
            };
            child.stdout.on("data", read);
            child.stderr.on("data", read);
            child.stdin.on("error", () => undefined);
            child.on("error", () => { clearTimeout(timer); resolve(undefined); });
            child.on("close", () => { clearTimeout(timer); resolve(verdict ?? (refusedClaudeResume(text) ? false : undefined)); });
            child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: "probe", request: { subtype: "initialize" } })}\n`);
        });
    }
    finally {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
}

/** Native session ids Polyth keeps in `dir`: a folder or a file named by one. */
async function keptIds(dir: string): Promise<string[]> {
    const names = await readdir(dir).catch(() => [] as string[]);
    return [...new Set(names.map((name) => name.replace(/\.jsonl$/, "")).filter((name) => NATIVE_ID.test(name)))];
}
const isDir = (path: string) => lstat(path).then((info) => info.isDirectory(), () => false);
/** `projects/<folder>/<id>` for each wanted id. Links are never followed. */
async function sessionFolders(projectsDir: string, ids: ReadonlySet<string>): Promise<Array<{ id: string; folder: string; path: string }>> {
    const found: Array<{ id: string; folder: string; path: string }> = [];
    if (ids.size === 0) return found;
    for (const project of await readdir(projectsDir, { withFileTypes: true }).catch(() => [])) {
        if (!project.isDirectory()) continue;
        for (const entry of await readdir(join(projectsDir, project.name), { withFileTypes: true }).catch(() => []))
            if (entry.isDirectory() && ids.has(entry.name)) found.push({ id: entry.name, folder: project.name, path: join(projectsDir, project.name, entry.name) });
    }
    return found;
}
const digest = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
/** Copy, compare, then delete: the two folders are often on different disks.
 *  `replace`: which copy wins when both exist and differ. */
async function moveFile(from: string, to: string, replace: boolean): Promise<void> {
    const wanted = await digest(from);
    const present = await lstat(to).then((info) => info.isFile() ? digest(to) : "other", () => undefined);
    if (present !== wanted) {
        if (present !== undefined && !replace) return;
        const temp = `${to}.polyth-${process.pid}.tmp`;
        try {
            await copyFile(from, temp);
            await chmod(temp, 0o600);
            const handle = await open(temp, "r+");
            try { await handle.sync(); } finally { await handle.close(); }
            if (await digest(temp) !== wanted) throw Object.assign(new Error("a copied file does not match"), { code: "EIO" });
            await rename(temp, to);
        }
        catch (error) {
            await rm(temp, { force: true }).catch(() => undefined);
            throw error;
        }
    }
    await unlink(from);
}
async function moveTree(from: string, to: string, replace: boolean): Promise<void> {
    await mkdir(to, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(from, { withFileTypes: true })) {
        const source = join(from, entry.name);
        if (entry.isDirectory()) await moveTree(source, join(to, entry.name), replace);
        else if (entry.isFile()) await moveFile(source, join(to, entry.name), replace);
        // A link is dropped, never followed; nothing else belongs here.
        else await unlink(source);
    }
    await rmdir(from).catch(() => undefined);
}
const removeEmpty = (path: string) => rmdir(path).catch(() => undefined);

/** Take in what the CLI left under its projects folder (large tool outputs)
 *  for the sessions kept in `dirs` (or just `only`). Only for sessions no
 *  process runs. */
export async function takeClaudeSideFiles(dirs: readonly string[], configDir: string, only?: string): Promise<void> {
    const homes = new Map<string, string>();
    for (const dir of dirs) for (const id of await keptIds(dir)) if (!only || id === only) homes.set(id, dir);
    const projectsDir = join(configDir, "projects");
    for (const { id, folder, path } of await sessionFolders(projectsDir, new Set(homes.keys()))) {
        await moveTree(path, join(homes.get(id)!, id, folder), true);
        await removeEmpty(join(projectsDir, folder));
    }
    for (const id of homes.keys()) await removeEmpty(join(configDir, "session-env", id));
}
/** Put them back where the conversation names them, for the life of the next
 *  process: the transcript holds only a preview and the absolute path. */
export async function returnClaudeSideFiles(dir: string, id: string, configDir: string): Promise<void> {
    const kept = join(dir, id);
    for (const folder of await readdir(kept, { withFileTypes: true }).catch(() => [])) {
        if (!folder.isDirectory()) continue;
        const target = join(configDir, "projects", folder.name, id);
        await mkdir(dirname(target), { recursive: true });
        if (!(await isDir(dirname(target)))) continue;
        await moveTree(join(kept, folder.name), target, false);
    }
}
/** Delete everything the CLI left for the sessions kept in `dirs`. */
export async function forgetClaudeSideFiles(dirs: readonly string[], configDir: string, tempRoot = claudeTempRoot()): Promise<void> {
    const ids = new Set((await Promise.all(dirs.map(keptIds))).flat());
    const roots = [join(configDir, "projects"), ...(tempRoot ? [tempRoot] : [])];
    for (const root of roots) {
        for (const { folder, path } of await sessionFolders(root, ids)) {
            await rm(path, { recursive: true, force: true });
            await removeEmpty(join(root, folder));
        }
    }
    for (const id of ids) await rm(join(configDir, "session-env", id), { recursive: true, force: true });
}
/** Where the CLI keeps a session's scratch and background-task files. */
function claudeTempRoot(): string | undefined {
    const uid = process.getuid?.();
    return uid === undefined ? undefined : join(process.env.CLAUDE_TMPDIR?.trim() || "/tmp", `claude-${uid}`);
}

/** Every native session id known for private Claude chats: the current one and
 *  each earlier one, from the receipts of the operations that created them.
 *  Read-only. */
export async function privateClaudeSessionIds(
    projections: readonly SessionProjection[],
    operations: (sessionId: string) => Promise<ReadonlyArray<{ receipt?: string }>>,
): Promise<Set<string>> {
    const ids = new Set<string>();
    const add = (id: unknown) => { if (typeof id === "string" && NATIVE_ID.test(id)) ids.add(id); };
    for (const projection of projections) {
        if (!projection.privateSession || !(projection.runtimeLeg?.harnessId ?? projection.resolvedHarnessId ?? "").startsWith("claude")) continue;
        add(projection.backendSessionId);
        add(projection.runtimeLeg?.nativeSessionId);
        for (const operation of await operations(projection.id)) add(operation.receipt);
    }
    return ids;
}
/** How much earlier private chats left in the CLI's projects folder. It counts
 *  sizes only: nothing is opened, changed or deleted. A session with a
 *  transcript beside it was a saved one and is left out. */
export async function countClaudeSideFiles(ids: ReadonlySet<string>, configDir: string): Promise<{ sessions: number; files: number; bytes: number }> {
    const report = { sessions: 0, files: 0, bytes: 0 };
    const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
            const path = join(dir, entry.name);
            if (entry.isDirectory()) await walk(path);
            else if (entry.isFile()) {
                report.files += 1;
                report.bytes += await lstat(path).then((info) => info.size, () => 0);
            }
        }
    };
    for (const { path } of await sessionFolders(join(configDir, "projects"), ids)) {
        if (await lstat(`${path}.jsonl`).then(() => true, () => false)) continue;
        report.sessions += 1;
        await walk(path);
    }
    return report;
}
