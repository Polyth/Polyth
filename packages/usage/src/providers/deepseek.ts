// The API key of a DeepSeek Harness (dsh) login, for the DeepSeek balance
// source. dsh has no login command: Polyth's DeepSeek sign-in writes
// `DEEPSEEK_API_KEY` to `$DSH_HOME/.env`, and dsh lets the launch environment
// win over it. dsh's own credential store (its web Models page) is not read.
import { join, resolve } from "node:path";
import { stringValue, type QuotaRuntime } from "../opencodeAuth.ts";
import { readDotenvValue } from "./vibe.ts";

const KEY_ENV = "DEEPSEEK_API_KEY";
const BASE_URL_ENV = "DEEPSEEK_BASE_URL";

/** `DSH_HOME`, else `~/.dsh` — the sign-in helper's own resolution. */
const dshHome = (runtime: QuotaRuntime): string => {
  const configured = stringValue(runtime.env.DSH_HOME);
  return configured ? resolve(configured) : join(runtime.home, ".dsh");
};

const readHomeEnv = (runtime: QuotaRuntime, home: string): string => {
  try {
    return runtime.readFile(join(home, ".env"));
  } catch {
    return "";
  }
};

/** A key used with a custom `DEEPSEEK_BASE_URL` belongs to that gateway and
 *  must not be sent to DeepSeek. */
const isGateway = (baseUrl: string | null): boolean => {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).hostname !== "api.deepseek.com";
  } catch {
    return true;
  }
};

/** The last assignment wins, as in a dotenv file. */
const lastDotenvValue = (text: string, name: string): string | null => {
  let value: string | null = null;
  for (const line of text.split(/\r?\n/)) value = readDotenvValue(line, name) ?? value;
  return value;
};

/**
 * The default login reads a non-empty launch-environment `DEEPSEEK_API_KEY`,
 * then `between()` (the auth stores), then `$DSH_HOME/.env`. An added account
 * passes its `configDir` and reads only `<configDir>/.env`: the harness strips
 * the server's key from an account's child environment, so the account never
 * runs on the default key.
 */
export const loadDshDeepSeekKey = (
  runtime: QuotaRuntime,
  configDir?: string,
  between?: () => string | null,
): string | null => {
  const text = readHomeEnv(runtime, configDir ?? dshHome(runtime));
  const gateway = isGateway(stringValue(runtime.env[BASE_URL_ENV]) ?? readDotenvValue(text, BASE_URL_ENV));
  const own = (value: string | null): string | null => (gateway ? null : value);
  if (configDir) return own(lastDotenvValue(text, KEY_ENV));
  return own(stringValue(runtime.env[KEY_ENV])) ?? between?.() ?? own(lastDotenvValue(text, KEY_ENV));
};
