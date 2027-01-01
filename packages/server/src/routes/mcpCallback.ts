// Where a service sends the browser back after a person signed in to an MCP
// server there.
//
// Public, because that browser may carry no Polyth session: cookies here are
// SameSite=Strict, so the redirect never brings them, and the phone app opens
// the service in a browser of its own. The page itself is inert: opening it
// changes nothing. Its script posts the address back from this origin, where
// a session cookie does come along, and `mcpSignIn.ts` decides with that.
import { randomBytes } from "node:crypto";
import type { RouteHandler } from "@polyth/contracts";
import { harnessRuntimeLocales, type HarnessRuntimeMessageKey } from "@polyth/harness-runtime/i18n";
import type { McpConfigService } from "../mcp.ts";
import { MCP_CALLBACK_PATH, type McpCallbackResult } from "../mcpSignIn.ts";

type CallbackText = HarnessRuntimeMessageKey extends infer Key
  ? Key extends `harnessruntime.mcp.callback.${infer Name}` ? Name : never : never;

const localeOf = (requested: string | undefined): keyof typeof harnessRuntimeLocales => {
  const known = Object.keys(harnessRuntimeLocales) as Array<keyof typeof harnessRuntimeLocales>;
  for (const part of (requested ?? "").split(",").slice(0, 12)) {
    const tag = part.split(";")[0]!.trim().toLowerCase();
    const match = known.find((locale) => locale.toLowerCase() === tag)
      ?? known.find((locale) => locale.toLowerCase().split("-")[0] === tag.split("-")[0]);
    if (tag && match) return match;
  }
  return "en";
};

const say = (locale: string | undefined, name: CallbackText, values: Record<string, string> = {}): string =>
  harnessRuntimeLocales[localeOf(locale)][`harnessruntime.mcp.callback.${name}`]
    .replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);

const escape = (value: string): string => value
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f6f7;--card:#fff;--text:#1b1c1f;--dim:#63666d;--line:#0000001a;--accent:#1b1c1f;--on:#fff}
@media(prefers-color-scheme:dark){:root{--bg:#131416;--card:#1c1d20;--text:#ececee;--dim:#9b9ea6;--line:#ffffff1a;--accent:#ececee;--on:#131416}}
*{box-sizing:border-box}
body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif}
main{width:100%;max-width:400px;padding:28px 24px;border-radius:16px;background:var(--card);box-shadow:inset 0 0 0 1px var(--line);text-align:center}
h1{margin:0;font-size:19px;line-height:1.3;font-weight:600;text-wrap:balance}
p{margin:8px 0 0;color:var(--dim);overflow-wrap:anywhere;text-wrap:pretty}
small{display:block;margin-top:12px;color:var(--dim);font-size:13px;overflow-wrap:anywhere}
button{width:100%;min-height:46px;margin-top:20px;padding:0 20px;border:0;border-radius:10px;background:var(--accent);color:var(--on);font:600 16px/1 inherit;font-family:inherit;cursor:pointer}
button:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
button:disabled{opacity:.6;cursor:default}
.spin{width:22px;height:22px;margin:0 auto 16px;border-radius:50%;border:2.5px solid var(--line);border-top-color:var(--text);animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(1turn)}}
@media(prefers-reduced-motion:reduce){.spin{animation-duration:3s}}
[hidden]{display:none}`;

// Everything the server answers is set as text, never as markup.
const SCRIPT = `
const at=(id)=>document.getElementById(id),search=location.search;
history.replaceState(null,"",location.pathname);
let next=false;
const show=(answer)=>{
  document.title=at("title").textContent=answer.title;
  for(const name of ["detail","note"]){at(name).textContent=answer[name]||"";at(name).hidden=!answer[name];}
  at("spin").hidden=true;
  at("go").hidden=!answer.button;at("go").disabled=false;
  if(answer.button)at("go").textContent=answer.button;
};
const send=async()=>{
  at("go").disabled=true;
  try{
    const response=await fetch(location.pathname,{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify({search,confirm:next})});
    if(!response.ok)throw new Error(String(response.status));
    const answer=await response.json();
    next=answer.state==="confirm";
    show(answer);
    if(answer.state==="done")setTimeout(()=>window.close(),1500);
  }catch{show(JSON.parse(at("offline").textContent));}
};
at("go").addEventListener("click",send);
send();`;

const page = (language: string | undefined, nonce: string): string => {
  const locale = localeOf(language);
  const offline = { title: say(locale, "offlineTitle"), detail: say(locale, "offlineDetail"), button: say(locale, "retry") };
  return `<!doctype html><html lang="${locale}" dir="${locale === "ar" ? "rtl" : "ltr"}"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Polyth</title>`
    + `<style nonce="${nonce}">${STYLE}</style></head><body><main aria-live="polite"><div class="spin" id="spin"></div>`
    + `<h1 id="title">${escape(say(locale, "working"))}</h1><p id="detail" hidden></p><small id="note" hidden></small>`
    + `<button id="go" type="button" hidden></button></main>`
    + `<script type="application/json" id="offline">${JSON.stringify(offline).replace(/</g, "\\u003c")}</script>`
    + `<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
};

interface CallbackAnswer { state: McpCallbackResult["state"]; title: string; detail: string; note?: string; button?: string }

const answerFor = (result: McpCallbackResult, language: string | undefined, person: string | undefined): CallbackAnswer => {
  const text = (name: CallbackText): string => say(result.locale ?? language, name, {
    server: result.server ?? "", service: result.service ?? "", person: person ?? "",
  });
  switch (result.state) {
    case "done": return { state: "done", title: text("doneTitle"), detail: text("doneDetail") };
    case "confirm": return {
      state: "confirm", title: text("confirmTitle"), detail: text(person ? "confirmPerson" : "confirmDetail"), button: text("confirm"),
    };
    case "declined": return { state: "declined", title: text("declinedTitle"), detail: text("closeDetail") };
    case "other-account": return { state: "other-account", title: text("otherTitle"), detail: text("otherDetail") };
    case "unknown": return { state: "unknown", title: text("unknownTitle"), detail: text("againDetail") };
    default: return { state: "failed", title: text("failedTitle"), detail: text("againDetail"), ...(result.message ? { note: result.message } : {}) };
  }
};

export function mcpCallbackRoutes(deps: {
  mcp: Pick<McpConfigService, "signInCallback">;
  /** The name a person goes by here, for a browser that is not signed in. */
  personName?(userId: string): string | undefined;
}): RouteHandler {
  return async (rc) => {
    if (rc.path !== MCP_CALLBACK_PATH) return false;
    rc.res.setHeader("cache-control", "no-store");
    rc.res.setHeader("referrer-policy", "no-referrer");
    const language = rc.req.headers["accept-language"];
    if (rc.method === "GET") {
      const nonce = randomBytes(16).toString("base64");
      rc.res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "x-content-type-options": "nosniff",
        "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      rc.res.end(page(language, nonce));
      return true;
    }
    if (rc.method !== "POST") return false;
    const site = rc.req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") {
      rc.json(403, { error: "forbidden", message: "not allowed" });
      return true;
    }
    const body = await rc.body();
    // Nobody signed in to this Polyth in that browser is a normal answer here.
    let viewer: string | undefined;
    try { viewer = rc.space.userId || undefined; } catch { viewer = undefined; }
    const result = await deps.mcp.signInCallback(viewer, typeof body.search === "string" ? body.search : "", body.confirm === true);
    rc.json(200, answerFor(result, language, result.userId ? deps.personName?.(result.userId) : undefined));
    return true;
  };
}
