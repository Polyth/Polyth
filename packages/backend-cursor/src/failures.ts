// What a failed `session/prompt` from the Cursor Agent ACP agent proves.
//
// An ACP error answer to `session/prompt` normally means the agent refused the
// prompt before a turn ran, so the failure is not admitted unless the agent's
// own words say a turn ran. The agent's sanitized reason used to be dropped
// for a profile without a classifier, leaving only "ACP rejected the prompt";
// this keeps it, bounded and with obvious credentials redacted, and
// classifies only the unmistakable refusals.
import type { AcpPromptError, AcpPromptFailure } from "@polyth/backend-acp";

const PROVIDER = "cursor";
const MAX_REASON = 400;

const AUTH = /unauthenticated|not (?:logged|signed) in|log ?in required|sign[\s-]?in required|authentication (?:required|failed)|invalid (?:api )?(?:key|token)|session (?:has )?expired|unauthori[sz]ed|\b401\b/i;
const RATE = /rate[\s_-]?limit|too many requests|\b429\b/i;
const QUOTA = /usage limit|quota|out of (?:credits?|usage)|insufficient (?:credits?|funds|balance)|spend limit|payment required|\b402\b/i;
const MODEL = /\bmodel (?:not found|is not available|does not exist|unavailable)|unknown model|invalid model|unsupported model|model .{0,80}not (?:available|supported)/i;
// The account is signed in but not entitled to the selected model, e.g.
// "Permission Denied: Grok Build isn't available for this account yet." for
// a Grok model the CLI lists before the account's rollout reaches it.
const ACCESS = /permission denied|(?:isn['’]t|is not|not) (?:yet )?(?:available|enabled) (?:for|on|to) (?:this|your) (?:account|plan|team|subscription)|no access to (?:this |the )?model/i;
const CONTEXT = /context (?:length|window)|too many tokens|prompt is too long|token limit|exceeds? (?:the )?(?:maximum|max) (?:context|input)/i;
const RAN = /\bturn (?:failed|ended|aborted)\b|stream (?:ended|disconnected|interrupted) (?:mid|during)/i;

const redact = (text: string): string => text
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\b(?:sk|key|crsr|ghp|gho|xox[bp])[-_][A-Za-z0-9_-]{12,}/gi, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/\b[0-9a-f]{32,}\b/gi, "[redacted]");

const clip = (text: string): string => text.length > MAX_REASON ? `${text.slice(0, MAX_REASON)}…` : text;

const OPAQUE = /^invalid params\.?$/i;
const MAX_DETAIL_NODES = 24;

// Zod-style `error.data` ({ prompt: { 0: { text: { _errors: [...] } } } }) as
// "prompt[0].text: message"; any other shape falls back to compact JSON.
function detailLines(data: unknown): string[] {
    const lines: string[] = [];
    const walk = (value: unknown, path: string, depth: number): void => {
        if (lines.length >= MAX_DETAIL_NODES || depth > 8 || value === null || value === undefined) return;
        if (typeof value !== "object") {
            lines.push(path ? `${path}: ${String(value)}` : String(value));
            return;
        }
        const record = value as Record<string, unknown>;
        if (Array.isArray(record._errors)) {
            for (const message of record._errors) lines.push(path ? `${path}: ${String(message)}` : String(message));
        }
        for (const [key, child] of Object.entries(record)) {
            if (key === "_errors") continue;
            walk(child, path ? (/^\d+$/.test(key) ? `${path}[${key}]` : `${path}.${key}`) : /^\d+$/.test(key) ? `[${key}]` : key, depth + 1);
        }
    };
    walk(data, "", 0);
    return lines;
}

function renderDetail(data: unknown): string {
    let lines: string[];
    try {
        lines = detailLines(data);
    } catch {
        return "";
    }
    return redact(lines.join("; ").replace(/\s+/g, " ").trim());
}

export function classifyCursorPromptFailure(error: AcpPromptError): AcpPromptFailure | undefined {
    const raw = redact(error.message.replace(/\s+/g, " ").trim());
    if (!raw) return undefined;
    const reason = clip(raw);
    const detail = error.data !== undefined && (OPAQUE.test(raw) || error.rpcCode === -32602) ? renderDetail(error.data) : "";
    const admitted = RAN.test(reason);
    if (AUTH.test(reason)) {
        return { admitted, code: "auth-expired", message: `Cursor Agent needs you to sign in again: ${reason}` };
    }
    if (RATE.test(reason)) {
        return {
            admitted,
            code: "rate-limited",
            message: `Cursor Agent rate limit: ${reason}`,
            retry: { scope: "rate", provider: PROVIDER, retryable: true },
        };
    }
    if (QUOTA.test(reason)) {
        return {
            admitted,
            code: "quota-exhausted",
            message: `Cursor Agent usage limit reached: ${reason}`,
            retry: { scope: "quota", provider: PROVIDER, retryable: false },
        };
    }
    if (ACCESS.test(reason)) {
        return { admitted, code: "model-unavailable", message: `This Cursor account has no access to the selected model; pick another model: ${reason}` };
    }
    if (MODEL.test(reason)) {
        return { admitted, code: "model-unavailable", message: `Cursor Agent cannot use this model: ${reason}` };
    }
    if (CONTEXT.test(reason)) {
        return { admitted, code: "context-full", message: `The conversation is too large for Cursor Agent: ${reason}` };
    }
    if (detail) {
        // Opaque `Invalid params`: keep the agent's field detail, bounded as a whole.
        return { admitted, message: `Cursor Agent refused the prompt: ${clip(`${reason}: ${detail}`)}` };
    }
    return { admitted, message: admitted ? `Cursor Agent turn failed: ${reason}` : `Cursor Agent refused the prompt: ${reason}` };
}
