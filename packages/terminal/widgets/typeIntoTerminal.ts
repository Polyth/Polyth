// "Run in terminal" on a shell code fence. The package only ever TYPES the
// block into the session's terminal; the person presses Enter. A single
// command is typed as is. Several lines go in as one bracketed paste, which a
// line editor (bash/zsh 5.1+, fish, …) keeps in its buffer until Enter. A shell
// that is not in bracketed-paste mode would run each newline, so there the
// block is typed as ONE line joined with `&&` when that is the same script, and
// refused otherwise. Nothing here ever sends a bare newline.

const SHELL_LANGS = new Set([
  "sh", "bash", "zsh", "fish", "shell", "shellscript", "console", "shell-session", "sh-session", "terminal",
  "powershell", "ps1", "pwsh",
]);
const POWERSHELL_LANGS = new Set(["powershell", "ps1", "pwsh"]);
const PROMPT_LANGS = new Set(["console", "shell-session", "sh-session", "terminal"]);

export const SHELL_FENCE_LANGUAGES: readonly string[] = [...SHELL_LANGS];

/** Longest block offered (characters / lines); longer ones are scripts to save, not type. */
const MAX_CHARS = 16_000;
const MAX_LINES = 200;

export interface ShellBlock {
  /** The block to type: one command, or several lines joined by `\n`. */
  script: string;
  /** True when the block holds more than one command line. */
  multiline: boolean;
  /** The same commands on one line (`&&`, PowerShell `;`) for a shell that is
   *  not in bracketed-paste mode; null when joining would change the script. */
  oneLine: string | null;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0a-\x1f\x7f]/;

/** Lines that join a logical command with the next, or open a compound one. */
const OPENS_BLOCK = /(?:\|\||&&|[|&({]|\bdo|\bthen|\belse|\bin)$/;
const COMPOUND_WORD = /^(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|\}|\))(?:\s|$|;)/;

function joinContinuations(lines: readonly string[]): string[] {
  const logical: string[] = [];
  let carry = "";
  for (const line of lines) {
    if (line.endsWith("\\")) { carry += `${line.slice(0, -1).trimEnd()} `; continue; }
    const joined = (carry + (carry ? line.trimStart() : line)).trim();
    carry = "";
    if (joined !== "") logical.push(joined);
  }
  if (carry.trim() !== "") logical.push(carry.trim());
  return logical;
}

/** Quotes, a heredoc or an inline comment make a line unsafe to chain. */
function plainCommand(line: string): string | null {
  if (line.includes("<<") || line.includes("`")) return null;
  let single = false;
  let double = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\" && !single) { i += 1; continue; }
    if (ch === "'" && !double) single = !single;
    else if (ch === "\"" && !single) double = !double;
    else if (ch === "#" && !single && !double && (i === 0 || /\s/.test(line[i - 1]!))) return null;
  }
  if (single || double) return null;
  const command = line.replace(/;+$/, "").trimEnd();
  if (command === "" || COMPOUND_WORD.test(command) || OPENS_BLOCK.test(command)) return null;
  return command;
}

function oneLineOf(logical: readonly string[], powershell: boolean): string | null {
  const commands: string[] = [];
  for (const line of logical) {
    if (/^#/.test(line)) continue; // a comment line adds nothing to the chain
    const command = plainCommand(line);
    if (command === null) return null;
    commands.push(command);
  }
  if (commands.length === 0) return null;
  return commands.join(powershell ? "; " : " && ");
}

/** What a shell block would type; null when the block is not a shell fence,
 *  holds no command, has control characters or is too long to type. `console`
 *  transcripts keep only their `$ ` / `> ` prompt lines, without the prompt. */
export function shellBlockFromFence(lang: string, text: string): ShellBlock | null {
  const language = lang.trim().toLowerCase();
  if (!SHELL_LANGS.has(language) || text.length > MAX_CHARS) return null;
  let lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/\s+$/, ""));
  if (PROMPT_LANGS.has(language)) {
    const prompted = lines.filter((line) => /^\s*[$>](?: |$)/.test(line));
    // Output lines follow the prompt lines in a transcript: keep the commands.
    if (prompted.length > 0) lines = prompted.map((line) => line.replace(/^\s*[$>] ?/, ""));
  }
  while (lines.length > 0 && lines[0]!.trim() === "") lines.shift();
  while (lines.length > 0 && lines.at(-1)!.trim() === "") lines.pop();
  if (lines.length === 0 || lines.length > MAX_LINES) return null;
  // A control character could end the line or move the cursor when typed.
  if (lines.some((line) => CONTROL.test(line))) return null;
  const logical = joinContinuations(lines);
  if (logical.length === 0) return null;
  if (logical.length === 1) return { script: logical[0]!, multiline: false, oneLine: logical[0]! };
  return { script: lines.join("\n"), multiline: true, oneLine: oneLineOf(logical, POWERSHELL_LANGS.has(language)) };
}

/** The one command a single-command shell block holds; null otherwise. */
export function shellCommandFromBlock(lang: string, text: string): string | null {
  const block = shellBlockFromFence(lang, text);
  return block && !block.multiline ? block.script : null;
}

export interface TypeRequest {
  id: number;
  sessionId: string;
  block: ShellBlock;
  /** Called when the open shell cannot take this block without running it. */
  onRefused?: () => void;
}

let nextId = 1;
let pending: TypeRequest[] = [];
let version = 0;
const listeners = new Set<() => void>();

function changed(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

/** Queue a block for the session's terminal view, which types it as soon as
 *  a shell is attached (the pane may not be mounted yet). */
export function requestTypeIntoTerminal(sessionId: string, block: ShellBlock, onRefused?: () => void): void {
  if (!sessionId || !block.script) return;
  // A single command must never carry Enter; several lines only go in pasted.
  if (!block.multiline && /[\r\n]/.test(block.script)) return;
  if (block.oneLine !== null && /[\r\n]/.test(block.oneLine)) return;
  pending = [
    ...pending.filter((entry) => entry.sessionId !== sessionId),
    { id: nextId++, sessionId, block, ...(onRefused ? { onRefused } : {}) },
  ];
  changed();
}

export function peekTypeRequest(sessionId: string): TypeRequest | undefined {
  return pending.find((entry) => entry.sessionId === sessionId);
}

export function takeTypeRequest(sessionId: string): TypeRequest | undefined {
  const request = peekTypeRequest(sessionId);
  if (request) pending = pending.filter((entry) => entry !== request);
  return request;
}

export function hasTypeRequest(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId) && pending.some((entry) => entry.sessionId === sessionId);
}

/** The bytes to send for a request, or null when this shell cannot take it
 *  without running it. `bracketedPaste` is the shell's current mode. */
export function typedBytes(block: ShellBlock, bracketedPaste: boolean, encodePaste: (text: string, bracketed: boolean) => string): string | null {
  if (!block.multiline) return block.script;
  if (bracketedPaste) return encodePaste(block.script, true);
  return block.oneLine;
}

export function subscribeTypeRequests(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function typeRequestVersion(): number {
  return version;
}
