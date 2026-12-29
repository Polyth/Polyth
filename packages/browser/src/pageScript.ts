// The agent's own check of its own page: one script, run in the page, that
// answers with plain data. One implementation for both engines, over the
// DevTools Protocol. Which pages may be scripted is the service's decision.
import { Script } from "node:vm";

export type DevToolsSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

export interface PageScriptOptions {
  /** The page must still be at this origin when the script starts. */
  origin: string;
  timeoutMs: number;
}

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const syntaxError = (source: string): string | null => {
  try {
    // Compiled, never run: only the page runs it.
    new Script(source);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

// Elements would otherwise come back as `{}`.
const PLAIN = "(k,x)=>x instanceof Node?(x.outerHTML||x.textContent||\"\").slice(0,300):typeof x===\"bigint\"?String(x):x";

/** `script` is an expression, or statements that `return` their answer; both
 *  may await. */
export function pageScriptExpression(script: string, origin: string): string {
  // First and on its own: the page may have moved on since the check, and
  // nothing of the script may run anywhere else.
  const guard = `if (location.origin !== ${JSON.stringify(origin)}) throw new Error("The page moved to another address before the script ran");`;
  const wrap = (body: string): string => `${guard}\n(async () => {${body}\n})().then((v) => JSON.stringify(v, ${PLAIN}))`;
  const trimmed = script.trim();
  let end = trimmed.length;
  // Not /;+$/: that is quadratic on a long run of semicolons.
  while (trimmed[end - 1] === ";") end -= 1;
  const expression = wrap(`return (${trimmed.slice(0, end)}\n);`);
  if (syntaxError(expression) === null) return expression;
  const statements = wrap(`\n${script}`);
  const problem = syntaxError(statements);
  if (problem !== null) throw failure("invalid-input", `The script does not parse: ${problem}`);
  return statements;
}

interface EvaluateResult {
  result?: { value?: unknown };
  exceptionDetails?: { text?: string; exception?: { description?: string; value?: unknown } };
}

/** Runs the script and returns its answer as JSON text, or undefined when it
 *  answered nothing. A script that blocks the page is stopped. */
export async function runPageScript(send: DevToolsSend, script: string, options: PageScriptOptions): Promise<string | undefined> {
  const expression = pageScriptExpression(script, options.origin);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(failure("timeout", `The script did not finish in ${options.timeoutMs / 1000} s and was stopped`));
      // Reaches a page stuck in a loop too; without it the tab never answers again.
      void send("Runtime.terminateExecution").catch(() => undefined);
    }, options.timeoutMs);
  });
  try {
    const running = send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture: true });
    running.catch(() => undefined);
    const answer = await Promise.race([running, late]) as EvaluateResult;
    if (answer.exceptionDetails) {
      const { exception, text } = answer.exceptionDetails;
      const said = exception?.description ?? (exception?.value === undefined ? text : String(exception.value)) ?? "the script failed";
      // The stack below the first line is this wrapper's, not the page's.
      throw failure("script-error", said.split("\n    at ", 1)[0]!.slice(0, 1_000));
    }
    return typeof answer.result?.value === "string" ? answer.result.value : undefined;
  } finally {
    clearTimeout(timer);
  }
}
