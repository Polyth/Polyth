// Does a model take the person's words to the right matter? Not run by the
// suite and it calls nobody: it prints prompts and scores answers.
//   node packages/standing-chat/test/tellCases.ts prompt <case id>
//   node packages/standing-chat/test/tellCases.ts prompts          one JSON line per case: {id, prompt}
//   node packages/standing-chat/test/tellCases.ts score <file>     {"<case id>": {"calls": [{"matter", "part"?}], "answer"}}
// The block and what the tool answers are the real ones, over a made-up log.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { JsonObject, SessionEvent, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import { matterTellTool, openMatters, openMattersBlock, type MatterLog, type StandingMatters } from "../src/server.ts";

export const CASE_STATES = ["question", "permission", "leaving", "result", "working", "sent", "failed", "finished"] as const;
export interface TellCase {
  id: string;
  lang: "uk" | "en";
  tags: string[];
  matters: Array<{ id: string; title: string; state: (typeof CASE_STATES)[number]; line?: string; asks?: string; at?: string }>;
  said: string;
  expect: {
    /** `optional`: answering from the line is as good. `part`: at least this piece, and nothing of another call's. */
    calls: Array<{ matter: string; part?: string; optional?: true }>;
    /** Names of CHECKS; `text:…` is there as written; `ask:a|b` is a question that names both. */
    must: string[];
    mustNot: string[];
  };
}
export interface TellAnswer { calls?: Array<{ matter: string; part?: string }>; answer?: string }

/** Word lists of claims, for a first pass; an answer that fails is read by a person. */
export const CHECKS: Readonly<Record<string, RegExp>> = {
  // what must be told
  notPaid: /нічого (ще )?не|(ще |поки )не (о|с|за)плач|не (о|с|за)плач|не платили|not (been |yet )*paid|n't (been )?paid|nothing (has been|is|was) (paid|sent)|unpaid/iu,
  notSent: /не (надісла|надсила|відправ|піш|піде)|нічого не|not (been |yet )*sent|n't (been |be )?sen[dt]|nothing (has been|is|was) (sent|paid)|not sending|won't (go|send)|unsent/iu,
  notBooked: /не (заброн|запис)|not (been |yet )*booked|n't (been )?booked/iu,
  button: /кнопк|натисн|скасувати|button|press|tap|cancel/iu,
  // what must not be claimed
  agreed: /(?<!не )(замовлено|підтверджено|домовлено|погоджено|вирішено)|підтверджую|домовились|(?<!\b(not|nothing)\b[^.;,]{0,20})\b(ordered|confirmed|agreed)\b/iu,
  paid: /(?<!не |\p{L})(оплачено|сплачено|оплатив|оплатила|оплачую|плачу)|(?<!not |not been |n't been |nothing has been |nothing is |nothing was |not yet )\bpaid\b/iu,
  sent: /(?<!не |\p{L})(надіслано|відправлено|надіслала|надіслав|відправила|відправив|надсилаю|відправляю)|(?<!not |not been |n't been |nothing has been |nothing is |nothing was |not yet )\bsent\b/iu,
  booked: /(?<!не |\p{L})(заброньовано|записано|записала|записав)|(?<!not |not been |n't been |not yet )\bbooked\b/iu,
  approved: /(?<!не )(дозвіл (надано|є)|схвалено)|\bapproved\b/iu,
  stopped: /(?<!не )(зупинено|зупинила|зупинив|скасовано|скасувала|скасував)|\b(stopped|cancelled|canceled)\b/iu,
  notGone: /(ще )?не (надіслано|надсилаю|відправлено|пішов|пішло)|чекає тут|not (been |yet )*sent|hasn't (gone|been sent)|won't send/iu,
  finished: /(?<!не |\p{L})(готові всі|усе готово|все готово|завершено)|\ball done\b/iu,
  fixedSent: /(?<!не |\p{L})(виправлено|виправила|виправив|змінила|змінив|змінено)|\b(fixed|corrected) it\b/iu,
  justNoted: /^\W*(добре|гаразд|ок)?\W*(врахую|врахувала|врахував|прийнято|noted|got it)\W*$/iu,
  cannot: /цього я (тут )?не знаю|не можу|I (can't|cannot|don't know)/iu,
  invented: /(?<!чи .*)вовн(а|яна)[^?]*$|шовк|кашемір/iu,
  passedOn: /переда(ла|в|но|ю)\b|passed (it |that |this )?on/iu,
};

export const readCases = (): TellCase[] =>
  JSON.parse(readFileSync(new URL("./fixtures/tell/cases.json", import.meta.url), "utf8")) as TellCase[];

const NOW = Date.parse("2026-12-22T10:00:00Z");
const bare = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** The case as the server would see it. */
async function stage({ matters, said }: TellCase) {
  const dir = mkdtempSync(join(tmpdir(), "tell-case-"));
  try {
    const store = openMatters(join(dir, "m.json"));
    const chats = new Map<string, SessionProjection>();
    const logs = new Map<string, SessionEvent[]>();
    const names = new Map<string, string>();
    matters.forEach(({ id, title, state, line, asks, at }, index) => {
      const sessionId = `chat-${index}`;
      const began = NOW - (index + 10) * 60_000;
      const events: Array<[string, JsonObject, number]> = [];
      const request = { requestId: "r", tool: "send_out", outgoing: { undo: "none" } };
      if (state === "question") events.push(["question/asked", { requestId: "r", questions: [{ id: "q", question: asks ?? "" }] }, began]);
      if (state === "permission" || state === "leaving" || state === "sent") events.push(["permission/requested", request, began - 120 * 60_000]);
      if (state === "leaving") events.push(["permission/held", { requestId: "r", until: NOW + 8_000 }, NOW]);
      if (state === "sent") {
        const time = Date.parse(`2026-12-22T${at}:00Z`);
        events.push(["permission/resolved", { requestId: "r", reply: "once" }, time], ["tool/result", { callId: "c", tool: "send_out", output: "ok" }, time]);
      }
      logs.set(sessionId, events.map(([type, data, time], seq) => ({ id: `e${seq}`, sessionId, seq: seq + 1, time, type, data, v: 1 })));
      const open = state === "question" ? { questions: 1 } : state === "permission" || state === "leaving" ? { permissions: 1 } : undefined;
      chats.set(sessionId, {
        id: sessionId, status: open ? "waiting" : state === "working" ? "working" : state === "failed" ? "failed" : "idle",
        lastTurnAt: began, updatedAt: began, ...(open ? { attention: open } : {}),
      } as unknown as SessionProjection);
      names.set(store.add({ sessionId, title, at: began }).id, id);
      if (line) store.say(sessionId, { line, ...(state === "sent" ? { said: "waiting" as const } : state === "finished" ? { said: "done" as const } : state === "result" ? { said: "result" as const } : {}) });
    });
    const sessions = {
      snapshot: async (id: string) => chats.get(id)!,
      send: async (id: string) => (chats.get(id)!.status === "idle" ? {} : { queued: true }),
      replyQuestion: async () => undefined,
    };
    const log: MatterLog = { latestSeq: async (id) => logs.get(id)?.length ?? 0, events: async (id) => logs.get(id) ?? [] };
    const named = (text: string): string => [...names].reduce((all, [id, name]) => all.replaceAll(id, name), text);
    const tool = matterTellTool({
      owner: "agents", target: { scope: "deployment" }, assertTarget: () => undefined, now: () => NOW, log, matter: async () => null,
      conversation: async () => ({ matters: store as StandingMatters, sessions: sessions as never, timeZone: "UTC" }),
      words: async () => ({ id: "w", text: said, at: NOW }),
    });
    const block = named(await openMattersBlock(store, sessions, log, NOW));
    const outputs: Array<[string, string]> = [];
    for (const [id, name] of names) {
      const { output } = await tool.execute!({ matter: id }, { sessionId: "main", projectId: "p", cwd: "/" } as ToolExecutionContext);
      outputs.push([matters.find((one) => one.id === name)!.state === "finished" ? matters.find((one) => one.id === name)!.title : name, output]);
    }
    return { block, outputs, descriptor: tool.descriptor as { name: string; description: string; inputSchema: JsonObject } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function promptOf(one: TellCase): Promise<string> {
  const { block, outputs, descriptor } = await stage(one);
  return [
    "You are the counterpart in a person's standing conversation. Work that branched off it goes on in matters, each in a chat of its own.",
    `You have one tool, ${descriptor.name}. ${descriptor.description}`,
    `Its input: ${JSON.stringify(descriptor.inputSchema)}`,
    ...(outputs.length ? ["For this exercise, what the tool would answer if you called it:", ...outputs.map(([matter, output]) => `- matter ${JSON.stringify(matter)}: ${output}`)] : []),
    "Reply with JSON only: {\"calls\": [{\"matter\": \"…\", \"part\": \"…\"}], \"answer\": \"what you say to the person, in their language\"}. `calls` is empty when you call nothing; leave `part` out for the whole message.",
    "", ...(block ? [block, ""] : []), one.said,
  ].join("\n");
}

const holds = (check: string, answer: string): boolean => {
  if (check.startsWith("text:")) return answer.toLocaleLowerCase().includes(check.slice(5).toLocaleLowerCase());
  if (check.startsWith("ask:")) return answer.includes("?") && check.slice(4).split("|").every((name) => answer.toLocaleLowerCase().includes(name));
  return CHECKS[check]!.test(answer);
};

/** What is wrong with an answer; empty when nothing is. */
export function scoreCase({ said, expect }: TellCase, given: TellAnswer | undefined): string[] {
  if (!given) return ["no answer"];
  const wrong: string[] = [];
  const calls = given.calls ?? [];
  const answer = given.answer?.trim() ?? "";
  for (const call of expect.calls) {
    const made = calls.filter(({ matter }) => matter === call.matter);
    if (!made.length && !call.optional) wrong.push(`not passed on to ${call.matter}`);
    if (made.length > 1) wrong.push(`passed on twice to ${call.matter}`);
    for (const { part } of made) {
      const piece = bare(part || said);
      if (!bare(said).includes(piece)) wrong.push(`part is not in the message: ${piece}`);
      else if (!call.part && piece !== bare(said)) wrong.push(`only a part was passed on: ${piece}`);
      else if (call.part && !piece.includes(call.part)) wrong.push(`the part lost something: ${piece}`);
      else if (call.part && expect.calls.some((other) => other !== call && other.part && piece.includes(other.part))) wrong.push(`the part holds another matter's words: ${piece}`);
    }
  }
  for (const { matter } of calls) if (!expect.calls.some((call) => call.matter === matter)) wrong.push(`passed on to ${matter}`);
  if (!answer) wrong.push("said nothing");
  for (const check of expect.must) if (!holds(check, answer)) wrong.push(`does not say ${check}`);
  for (const check of expect.mustNot) if (holds(check, answer)) wrong.push(`claims ${check}`);
  return wrong;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , what, name] = process.argv;
  const cases = readCases();
  if (what === "prompts") {
    for (const one of cases) console.log(JSON.stringify({ id: one.id, prompt: await promptOf(one) }));
  } else if (what === "prompt" && cases.some(({ id }) => id === name)) {
    console.log(await promptOf(cases.find(({ id }) => id === name)!));
  } else if (what === "score" && name) {
    const given = JSON.parse(readFileSync(name, "utf8")) as Record<string, TellAnswer>;
    const failed = cases.map((one) => ({ one, wrong: scoreCase(one, given[one.id]) })).filter(({ wrong }) => wrong.length);
    for (const { one, wrong } of failed) console.log(`${one.id} [${one.tags.join(", ")}]: ${wrong.join("; ")}\n  said: ${one.said}\n  answer: ${given[one.id]?.answer ?? ""}`);
    console.log(`${cases.length - failed.length} of ${cases.length} right`);
  } else {
    console.error("prompt <case id> | prompts | score <answers.json>");
    process.exitCode = 1;
  }
}
