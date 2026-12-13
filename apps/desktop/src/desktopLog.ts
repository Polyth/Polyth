import { basename, dirname } from "node:path";

/** What the desktop log needs from the host: plain functions, so tests can fail them. */
export interface DesktopLogOptions {
  /** `polyth-desktop.log`. */
  path: string;
  /** Where lines go while `path` cannot be written. Defaults to `<path>.fallback`. */
  fallbackPath?: string;
  /** Appends `data` to the file at `path`, creating it; throws when it cannot. */
  appendFile: (path: string, data: string) => void;
  /** Creates `dir` and its parents; does nothing when it exists. */
  mkdir: (dir: string) => void;
  now?: () => Date;
  /** Told once per run of failed writes, never once per line. */
  warn: (message: string, error: unknown) => void;
}

export interface DesktopLog {
  readonly path: string;
  readonly fallbackPath: string;
  /** Writes one finished line (with its newline). Never throws. */
  write: (line: string) => void;
}

const errorLabel = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && code) return code;
  return error instanceof Error ? error.message : String(error);
};

/**
 * The desktop log file. A write that fails (a full disk, a file another
 * program holds open) does not end the log: the line goes to the fallback
 * file, `warn` is told once for the whole run of failures, and every later
 * line tries the main file again. The first line that lands there again is
 * preceded by a note of what happened meanwhile.
 */
export function createDesktopLog(options: DesktopLogOptions): DesktopLog {
  const { path, appendFile, mkdir, warn } = options;
  const fallbackPath = options.fallbackPath ?? `${path}.fallback`;
  const now = options.now ?? (() => new Date());
  let failure: { since: string; error: string; fallbackLines: number; lostLines: number } | null = null;

  const append = (target: string, data: string): void => {
    mkdir(dirname(target));
    appendFile(target, data);
  };

  const recoveryNote = (): string => {
    if (!failure) return "";
    const { since, error, fallbackLines, lostLines } = failure;
    const lost = lostLines > 0 ? `, ${lostLines} lost` : "";
    return `${now().toISOString()} Desktop log could not be written from ${since} (${error}): `
      + `${fallbackLines} line(s) in ${basename(fallbackPath)}${lost}\n`;
  };

  const write = (line: string): void => {
    try {
      append(path, `${recoveryNote()}${line}`);
      failure = null;
      return;
    } catch (error) {
      if (!failure) {
        failure = { since: now().toISOString(), error: errorLabel(error), fallbackLines: 0, lostLines: 0 };
        try {
          warn(`Could not write ${path}; writing to ${fallbackPath} until it works again`, error);
        } catch {}
      }
    }
    try {
      append(fallbackPath, line);
      failure.fallbackLines += 1;
    } catch {
      failure.lostLines += 1;
    }
  };

  return { path, fallbackPath, write };
}
