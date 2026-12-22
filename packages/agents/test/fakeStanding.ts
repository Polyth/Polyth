// The standing routes an agent's page reads, answered by the real book and the
// real standing server helper for the current task list of a test.
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import { createAgentBook } from "../src/book.ts";
import { standingContents, standingDay, standingSearch } from "@polyth/standing-chat/server";
import type { RunArchive } from "../src/runArchive.ts";

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export async function answerStanding(tasks: readonly ScheduleTaskDto[], input: RequestInfo | URL, now = Date.now(), archives: Readonly<Record<string, RunArchive>> = {}): Promise<Response | null> {
  const url = new URL(String(input), "http://127.0.0.1");
  if (!url.pathname.startsWith("/api/agent-standing/")) return null;
  const id = url.searchParams.get("agent") ?? "";
  const task = tasks.find((item) => item.id === id) ?? tasks[0];
  if (!task) return json({ error: "not-found" }, 404);
  const archive = archives[task.id];
  const book = createAgentBook(task as never, archive ? { archive } : {});
  const sessions = {} as never;
  const what = url.pathname.slice("/api/agent-standing/".length);
  if (what === "contents") return json(await standingContents(book, sessions, now, url.searchParams.get("before")));
  if (what === "day") return json({ days: await Promise.all(url.searchParams.getAll("day").map((day) => standingDay(book, sessions, day))) });
  if (what === "search") {
    const q = url.searchParams.get("q") ?? "";
    const kinds = url.searchParams.getAll("kind");
    const from = url.searchParams.get("from") ?? undefined;
    const to = url.searchParams.get("to") ?? undefined;
    const before = url.searchParams.get("before") ?? undefined;
    return json(await standingSearch(book, sessions, now, { q, ...(kinds.length ? { kinds } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}), ...(before ? { before } : {}) }));
  }
  return json({}, 404);
}
