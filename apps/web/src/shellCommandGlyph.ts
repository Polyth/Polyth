// The glyph of a shell command, read from what it runs. A step an agent ran
// through its shell (Claude's Bash, Codex's shell, ACP's `execute`) is drawn
// by the operation inside, so `ls` shows a folder, `curl` the web and `rm` a
// bin, instead of every command wearing the same terminal. Only the picture
// changes: the row still reads and expands as the command it ran, and a
// command this file does not know keeps the terminal.
import type { JsonObject } from "@polyth/contracts";
import { describeMcpCall, type ActionGlyph } from "./toolCallView.ts";

interface Command {
  words: string[];
  /** The command's standard output goes to a file (`> notes.md`). */
  writes: boolean;
}

/** A redirect target that is not a file: a descriptor or a device. */
const NOT_A_FILE = /^(?:\/dev\/(?:null|stdout|stderr|tty)|-|\d+-?)$/;

/** Index of the bracket closing the one at `open`, quotes skipped. */
function closing(text: string, open: number): number {
  const opener = text[open];
  const closer = opener === "(" ? ")" : "}";
  let depth = 0;
  let quote = "";
  for (let index = open; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === "\\" && quote === '"') index++;
      else if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === opener) depth++;
    else if (char === closer && --depth === 0) return index;
  }
  return text.length - 1;
}

/** Where the text after these heredoc bodies starts. */
function afterHeredocs(text: string, start: number, docs: readonly { delimiter: string; tabs: boolean }[]): number {
  let position = start;
  for (const doc of docs) {
    while (position < text.length) {
      const end = text.indexOf("\n", position);
      const line = text.slice(position, end < 0 ? text.length : end).replace(/\r$/, "");
      position = end < 0 ? text.length : end + 1;
      if ((doc.tabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
    }
  }
  return position;
}

/** The command's pipelines in order, each a list of commands. Quotes are
 *  removed, comments, heredoc bodies and substitutions are skipped, and a
 *  redirect is kept only as whether standard output went to a file. */
function pipelinesOf(text: string): Command[][] {
  const pipelines: Command[][] = [];
  let pipeline: Command[] = [];
  let command: Command = { words: [], writes: false };
  let word = "";
  let inWord = false;
  let quote = "";
  let redirect = "";
  let heredocs: { delimiter: string; tabs: boolean }[] = [];

  const endWord = () => {
    if (!inWord) return;
    if (redirect.includes("<<") && !redirect.includes("<<<")) heredocs.push({ delimiter: word, tabs: redirect.endsWith("-") });
    else if (redirect.includes(">") && !/^\d/.test(redirect.replace(/^1/, "")) && !NOT_A_FILE.test(word)) command.writes = true;
    else if (!redirect) command.words.push(word);
    redirect = "";
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    redirect = "";
    if (command.words.length > 0) pipeline.push(command);
    command = { words: [], writes: false };
  };
  const endPipeline = () => {
    endCommand();
    if (pipeline.length > 0) pipelines.push(pipeline);
    pipeline = [];
  };

  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    const next = text[index + 1];
    if (quote) {
      if (char === quote) quote = "";
      else if (char === "\\" && quote === '"' && next !== undefined) word += text[++index];
      else if (char === "$" && next === "(" && quote === '"') {
        const end = closing(text, index + 1);
        word += text.slice(index, end + 1);
        index = end;
      } else word += char;
      continue;
    }
    if (char === "\\") {
      if (next === "\n") index++;
      else if (next !== undefined) {
        word += next;
        inWord = true;
        index++;
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if ((char === "$" && (next === "(" || next === "{")) || ((char === "<" || char === ">") && next === "(")) {
      const end = closing(text, index + 1);
      word += text.slice(index, end + 1);
      inWord = true;
      index = end;
      continue;
    }
    if (char === "`") {
      const end = text.indexOf("`", index + 1);
      const stop = end < 0 ? text.length - 1 : end;
      word += text.slice(index, stop + 1);
      inWord = true;
      index = stop;
      continue;
    }
    if (char === "#" && !inWord) {
      const end = text.indexOf("\n", index);
      if (end < 0) break;
      index = end - 1;
      continue;
    }
    if (char === "\n") {
      endPipeline();
      if (heredocs.length > 0) {
        index = afterHeredocs(text, index + 1, heredocs) - 1;
        heredocs = [];
      }
      continue;
    }
    if (char === " " || char === "\t" || char === "\r") {
      endWord();
      continue;
    }
    if (char === ";" || char === "(" || char === ")") {
      endPipeline();
      continue;
    }
    if (char === "&" && next !== ">") {
      // `&&`, or a background job: either way the next command stands alone.
      endPipeline();
      if (next === "&") index++;
      continue;
    }
    if (char === "|") {
      if (next === "|") {
        endPipeline();
        index++;
      } else {
        endCommand();
        if (next === "&") index++;
      }
      continue;
    }
    if (char === ">" || char === "<" || char === "&") {
      // A descriptor written against the operator (`2>`) belongs to it.
      let operator = inWord && /^\d+$/.test(word) ? word : "";
      if (operator) {
        word = "";
        inWord = false;
      } else endWord();
      operator += char;
      while (/[<>]/.test(text[index + 1] ?? "")) operator += text[++index];
      if (text[index + 1] === "|" && operator.endsWith(">")) operator += text[++index];
      if (operator.endsWith("<<") && text[index + 1] === "-") operator += text[++index];
      if (text[index + 1] === "&") operator += text[++index];
      redirect = operator;
      continue;
    }
    word += char;
    inWord = true;
  }
  endPipeline();
  return pipelines;
}

/** Programs whose name alone says what they do. */
const PROGRAM_GLYPHS: ReadonlyMap<string, ActionGlyph> = new Map(Object.entries({
  search: "grep egrep fgrep zgrep rg ripgrep ag ack ugrep",
  find: "fd fdfind locate mlocate plocate which whereis whence type hash",
  read: "head tail less more bat batcat nl wc jq yq gojq stat file xxd hexdump od strings readlink realpath "
    + "tac cut sort uniq column diff cmp comm md5sum sha1sum sha256sum shasum zcat zless bzcat xzcat",
  list: "ls ll la tree eza exa lsd pwd dir du",
  monitoring: "df free uptime ps top htop btop atop vmstat iostat mpstat sar lsof ss netstat nproc lscpu lsblk "
    + "lsusb lspci sensors nvidia-smi pgrep pidof pstree journalctl dmesg w who last glances",
  stopTask: "kill pkill killall xkill",
  system: "systemctl service launchctl ssh mosh uname hostname hostnamectl whoami id groups timedatectl sysctl "
    + "ulimit crontab reboot shutdown poweroff mount umount ip ifconfig iptables nft ufw useradd usermod userdel "
    + "passwd loginctl swapon swapoff modprobe localectl",
  permission: "chmod chown chgrp setfacl getfacl umask chattr lsattr",
  delete: "rm rmdir unlink shred trash trash-put",
  move: "mv rename",
  copy: "cp rsync scp sftp ditto",
  link: "ln",
  create: "mkdir touch mktemp",
  edit: "patch truncate vim vi nvim nano emacs micro ed subl code",
  web: "curl wget http https xh httpie aria2c ping ping6 dig nslookup host traceroute tracepath mtr nc ncat "
    + "netcat telnet whois websocat grpcurl",
  test: "vitest jest mocha ava tap pytest py.test tox nox cypress karma phpunit rspec tsc vue-tsc svelte-check "
    + "eslint prettier biome oxlint ruff black isort flake8 pylint mypy pyright shellcheck stylelint markdownlint "
    + "hadolint actionlint golangci-lint swiftlint rubocop knip c8 nyc",
  build: "cmake ninja meson gradle gradlew mvn mvnw ant bazel bazelisk buck xcodebuild webpack rollup esbuild "
    + "tsup parcel swc babel electron-builder rustc gcc g++ clang clang++ cc javac swiftc",
  package: "pip pip3 pipx conda mamba micromamba gem bundle composer apt apt-get apt-cache dpkg brew port yum dnf "
    + "rpm pacman apk snap flatpak nix-env rustup nvm volta corepack fnm asdf mise tar zip unzip gzip gunzip xz "
    + "unxz 7z zstd bzip2 bunzip2",
  container: "docker podman docker-compose nerdctl kubectl k9s helm minikube kind colima lxc incus crictl",
  database: "sqlite3 sqlite psql mysql mariadb mongosh mongo redis-cli duckdb clickhouse-client pg_dump "
    + "pg_restore pg_dumpall mysqldump",
  image: "convert magick identify mogrify ffmpeg ffprobe sips pngquant optipng cwebp dwebp exiftool rsvg-convert "
    + "inkscape vips",
  subagent: "claude codex opencode gemini aider cursor-agent copilot",
  github: "hub",
  git: "glab svn hg tig lazygit",
  voice: "say espeak spd-say",
  mail: "sendmail mutt",
  wait: "sleep",
  help: "man tldr apropos",
} satisfies Partial<Record<ActionGlyph, string>>).flatMap(([glyph, names]) =>
  names.split(" ").map((name) => [name, glyph as ActionGlyph] as const)));

/** Words that start, end or steer a construct and run nothing themselves. */
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "fi", "done", "esac", "time"]);
const LOOP_HEADERS = new Set(["for", "case", "select", "function"]);
/** Builtins that change the shell but do no work of their own. */
const QUIET = new Set([
  "cd", "pushd", "popd", "export", "unset", "set", "shopt", "trap", "read", "local", "declare", "typeset",
  "readonly", "source", ".", "alias", "unalias", "clear", "history", "true", "false", ":", "exit", "return",
  "wait", "test", "[", "[[",
]);

/** Programs that run the command after their own options. Each value names the
 *  options that take a separate value. */
const WRAPPERS: ReadonlyMap<string, RegExp> = new Map([
  ["sudo", /^(?:-[ugpChrtUD]|--(?:user|group|prompt|chdir|host|role|type|close-from))$/],
  ["doas", /^-[uC]$/],
  ["timeout", /^(?:-[sk]|--(?:signal|kill-after))$/],
  ["nice", /^(?:-n|--adjustment)$/],
  ["ionice", /^-[cnpt]$/],
  ["env", /^(?:-[uSC]|--(?:unset|chdir|split-string))$/],
  ["xargs", /^(?:-[IiEdeLlnPsa]|--(?:delimiter|arg-file|max-args|max-procs|replace|max-lines|max-chars|eof))$/],
  ["stdbuf", /^-[ioe]$/],
  ["systemd-run", /^(?:-[pEuMH]|--(?:property|setenv|unit|slice|machine|host|description|working-directory|uid|gid|nice))$/],
  ["prlimit", /^(?:-p|--pid)$/],
  ["watch", /^(?:-[nd]|--(?:interval|differences))$/],
  ["npx", /^(?:-[pc]|--(?:package|call))$/],
  ["bunx", /^(?:-p|--package)$/],
  ["pnpx", /^(?:-p|--package)$/],
  ["uvx", /^(?:--from|--with|-p|--python)$/],
  ["nohup", /^$/],
  ["exec", /^-a$/],
  ["builtin", /^$/],
  ["command", /^$/],
  ["caffeinate", /^-[tw]$/],
  ["unbuffer", /^$/],
  ["chronic", /^$/],
]);

/** A program by its bare name: no folder, `.exe`, npm scope or version
 *  (`./node_modules/.bin/tsc`, `@biomejs/biome@1`). */
const programName = (word: string): string =>
  (word.replace(/(?!^)@[^/]*$/, "").split(/[\\/]/).at(-1) ?? word).toLowerCase().replace(/\.exe$/, "");

/** The words after a wrapper's own options (and a `timeout`'s duration). */
function wrapped(program: string, rest: readonly string[]): string[] {
  const takesValue = WRAPPERS.get(program)!;
  let index = 0;
  while (index < rest.length) {
    const word = rest[index]!;
    if (word === "--") {
      index++;
      break;
    }
    if (program === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index++;
      continue;
    }
    if (!word.startsWith("-") || word === "-") break;
    index += takesValue.test(word) ? 2 : 1;
  }
  if (program === "timeout" && /^\d/.test(rest[index] ?? "")) index++;
  return rest.slice(index);
}

/** The words that are not options; `valued` names options that take a value. */
function operands(words: readonly string[], valued: RegExp = /^$/): string[] {
  const found: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === "--") return [...found, ...words.slice(index + 1)];
    if (word.startsWith("-") && word !== "-") {
      if (!word.includes("=") && valued.test(word)) index++;
      continue;
    }
    found.push(word);
  }
  return found;
}

const TESTISH = /test|spec|check|lint|type|tsc|verify|e2e|vet|format|fmt|prettier|eslint|audit/i;
const BUILDISH = /build|compile|bundle|dist|pack|generate/i;
const RELEASEISH = /deploy|release|publish/i;

/** A project script by its name: `test:unit`, `build`, `dev`. */
function scriptGlyph(name: string | undefined): ActionGlyph {
  if (!name) return "code";
  if (TESTISH.test(name)) return "test";
  if (BUILDISH.test(name)) return "build";
  if (RELEASEISH.test(name)) return "publish";
  return "code";
}

/** A script file run by an interpreter or by path. */
const scriptFileGlyph = (path: string): ActionGlyph =>
  /(?:^|[\\/._-])(?:tests?|specs?)(?:[\\/._-]|$)/i.test(path) ? "test" : "code";

const PACKAGE_COMMANDS = new Set([
  "install", "i", "in", "ci", "add", "remove", "rm", "uninstall", "un", "r", "update", "up", "upgrade", "outdated",
  "ls", "list", "ll", "la", "view", "v", "info", "show", "why", "explain", "audit", "dedupe", "prune", "link",
  "unlink", "pack", "init", "create", "patch",
]);
const NODE_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun", "cnpm"]);
const NODE_PACKAGE_VALUED = /^(?:--prefix|-C|--dir|--filter|-F|--workspace|-w|--cwd|--registry|--loglevel)$/;
const FRAMEWORK_CLIS = new Set(["vite", "next", "nuxt", "nuxi", "astro", "remix", "expo", "ng", "vue-cli-service", "react-native", "tauri"]);
const TASK_RUNNERS = new Set(["make", "gmake", "turbo", "nx", "lerna", "moon", "just", "task", "rake"]);

/** The glyph of a Polyth tool called from the shell (`polyth-tools call …`). */
function polythToolGlyph(rest: readonly string[]): ActionGlyph {
  const [verb, tool, json] = operands(rest);
  if (verb !== "call" || !tool) return "loadTools";
  let args: JsonObject = {};
  try {
    const parsed: unknown = json ? JSON.parse(json) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as JsonObject;
  } catch {
    // A partial or templated argument still names the tool.
  }
  return describeMcpCall({ server: "polyth-agent-tools", tool, args }, undefined).icon;
}

type Verdict = ActionGlyph | "quiet" | undefined;

function nodePackageGlyph(program: string, rest: readonly string[], depth: number): Verdict {
  const words = operands(rest, NODE_PACKAGE_VALUED);
  const [sub, ...after] = words;
  if (!sub) return "package";
  const verb = sub.toLowerCase();
  if (verb === "exec" || verb === "x" || verb === "dlx") {
    const index = rest.indexOf(sub);
    return commandGlyph(wrapped("npx", rest.slice(index + 1)), false, depth);
  }
  if (verb === "publish") return "publish";
  if (verb === "test" || verb === "t" || verb === "tst") return "test";
  if (verb === "run" || verb === "run-script" || verb === "rs") return scriptGlyph(after[0]);
  if (program === "bun" && verb === "build") return "build";
  if (program === "bun" && /[\\/]|\.[cm]?[jt]sx?$/.test(sub)) return scriptFileGlyph(sub);
  if (PACKAGE_COMMANDS.has(verb)) return "package";
  // pnpm, yarn and bun run a project script by its bare name.
  return scriptGlyph(sub);
}

function interpreterGlyph(program: string, rest: readonly string[]): ActionGlyph {
  if (program.startsWith("python") || program === "py" || program.startsWith("pypy")) {
    const module = rest.indexOf("-m");
    if (module >= 0) {
      const name = rest[module + 1] ?? "";
      if (/^(?:pytest|unittest|mypy|ruff|black|flake8|pylint|tox|nose2|doctest|pyright)$/.test(name)) return "test";
      if (/^(?:pip|ensurepip|pipx|poetry|venv|virtualenv|uv)$/.test(name)) return "package";
      if (name === "build") return "build";
      if (name === "http.server") return "web";
      return "code";
    }
  }
  if (program === "deno") {
    const [sub, task] = operands(rest);
    if (sub && /^(?:test|check|lint|fmt|bench)$/.test(sub)) return "test";
    if (sub && /^(?:compile|bundle)$/.test(sub)) return "build";
    if (sub && /^(?:add|install|remove|uninstall|outdated)$/.test(sub)) return "package";
    if (sub === "task") return scriptGlyph(task);
  }
  if (program === "node" || program === "nodejs") {
    if (rest.includes("--test")) return "test";
    const run = rest.indexOf("--run");
    if (run >= 0) return scriptGlyph(rest[run + 1]);
  }
  if (rest.some((word) => /^-(?:e|c|p|E|-eval|-print)$/.test(word))) return "code";
  const script = operands(rest, /^(?:-r|--require|--import|--loader|-W|-X)$/)[0];
  return script ? scriptFileGlyph(script) : "code";
}

function subcommandGlyph(program: string, rest: readonly string[], depth: number): Verdict {
  switch (program) {
    case "git": {
      const [sub] = operands(rest, /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/);
      return sub === "push" ? "publish" : "git";
    }
    case "gh": {
      const [sub] = operands(rest, /^(?:-R|--repo)$/);
      if (sub === "pr") return "pullRequest";
      if (sub === "run" || sub === "workflow") return "workflow";
      return "github";
    }
    case "polyth-tools":
      return polythToolGlyph(rest);
    case "cat":
      return operands(rest).length > 0 ? "read" : "quiet";
    case "echo":
    case "printf":
    case "tee":
      return program === "tee" && operands(rest).length > 0 ? "edit" : "quiet";
    case "sed":
      return rest.some((word) => /^(?:-[A-Za-z]*i|--in-place)/.test(word)) ? "edit" : "read";
    case "awk":
    case "gawk":
    case "mawk":
      return rest.includes("inplace") ? "edit" : "read";
    case "perl":
      if (rest.some((word) => /^-[pnlaws0]*i/.test(word))) return "edit";
      return interpreterGlyph(program, rest);
    case "find":
      if (rest.includes("-delete")) return "delete";
      for (const flag of ["-exec", "-execdir", "-ok", "-okdir"]) {
        const at = rest.indexOf(flag);
        if (at >= 0 && /^(?:rm|rmdir|unlink|shred)$/.test(programName(rest[at + 1] ?? ""))) return "delete";
      }
      return "find";
    case "node": case "nodejs": case "deno": case "tsx": case "ts-node": case "python": case "python3":
    case "python2": case "py": case "pypy": case "pypy3": case "ruby": case "php": case "lua": case "rscript":
    case "julia": case "osascript":
      return interpreterGlyph(program, rest);
    case "go": {
      const [sub] = operands(rest);
      if (sub === "test" || sub === "vet" || sub === "fmt") return "test";
      if (sub === "build" || sub === "install" || sub === "generate") return "build";
      if (sub === "get" || sub === "mod" || sub === "work" || sub === "list") return "package";
      return "code";
    }
    case "cargo": {
      const [sub] = operands(rest, /^(?:-p|--package|--manifest-path|-Z)$/);
      if (sub && /^(?:test|t|check|c|clippy|fmt|bench|nextest|miri)$/.test(sub)) return "test";
      if (sub && /^(?:run|r)$/.test(sub)) return "code";
      if (sub && /^(?:add|install|update|remove|rm|search|tree|fetch|new|init|vendor)$/.test(sub)) return "package";
      if (sub === "publish") return "publish";
      return "build";
    }
    case "swift":
    case "dotnet": {
      const [sub] = operands(rest);
      if (sub === "test") return "test";
      if (sub === "run") return "code";
      if (sub === "package" || sub === "add" || sub === "restore" || sub === "nuget") return "package";
      return program === "swift" && sub !== "build" ? "code" : "build";
    }
    case "playwright": {
      const [sub] = operands(rest);
      if (sub === "install") return "package";
      return sub === "test" || !sub ? "test" : "browser";
    }
    default:
      break;
  }
  if (NODE_PACKAGE_MANAGERS.has(program)) return nodePackageGlyph(program, rest, depth);
  if (FRAMEWORK_CLIS.has(program)) {
    const [sub] = operands(rest);
    if (sub === "build" || sub === "export") return "build";
    if (sub === "test" || sub === "lint") return "test";
    return "code";
  }
  if (TASK_RUNNERS.has(program)) {
    const targets = operands(rest, /^(?:-C|-f|-j|--directory|--file|--filter|-p|--project)$/).join(" ");
    if (TESTISH.test(targets)) return "test";
    if (RELEASEISH.test(targets)) return "publish";
    return "build";
  }
  return undefined;
}

/** What one command does, `quiet` for one that does nothing worth a glyph
 *  (`cd`, a bare `echo`), undefined for a program this file does not know. */
function commandGlyph(input: readonly string[], writes: boolean, depth: number): Verdict {
  let words = [...input];
  while (words.length > 0 && (KEYWORDS.has(words[0]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!))) words = words.slice(1);
  const first = words[0];
  if (!first) return "quiet";
  if (LOOP_HEADERS.has(first)) return "quiet";
  const program = programName(first);
  const rest = words.slice(1);

  if (program === "command" && rest[0] === "-v") return "find";
  if (WRAPPERS.has(program)) {
    const inner = wrapped(program, rest);
    return inner.length > 0 ? commandGlyph(inner, writes, depth) : "quiet";
  }
  if (/^(?:ba|da|z|k|fi)?sh$/.test(program)) {
    const flag = rest.findIndex((word) => /^-[A-Za-z]*c[A-Za-z]*$|^--command$/.test(word));
    if (flag >= 0) return depth < 3 ? shellGlyph(rest[flag + 1] ?? "", depth + 1) : undefined;
    const script = operands(rest, /^-o$/)[0];
    return script ? scriptFileGlyph(script) : undefined;
  }
  if (program === "eval") return depth < 3 ? shellGlyph(rest.join(" "), depth + 1) : undefined;
  if (writes && (program === "echo" || program === "printf" || program === "cat")) return "edit";
  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) return "help";
  if (QUIET.has(program)) return "quiet";

  const special = subcommandGlyph(program, rest, depth);
  if (special) return special;
  const named = PROGRAM_GLYPHS.get(program);
  if (named) return named;
  // A script run by its path: `./scripts/check.sh`, `bin/dev`.
  if (/[\\/]/.test(first) && !first.startsWith("@")) return scriptFileGlyph(first);
  return undefined;
}

/** Glyphs that name a step only when nothing else in the command does. */
const WEAK: ReadonlySet<ActionGlyph> = new Set(["wait", "help"]);

function shellGlyph(command: string, depth: number): ActionGlyph | undefined {
  let strong: ActionGlyph | undefined;
  let weak: ActionGlyph | undefined;
  for (const pipeline of pipelinesOf(command)) {
    // A pipeline does what its first working stage does: `git log | head`
    // is git, `echo '{…}' | polyth-tools call …` the tool it calls.
    let verdict: Verdict = "quiet";
    for (const stage of pipeline) {
      verdict = commandGlyph(stage.words, stage.writes, depth);
      if (verdict !== "quiet") break;
    }
    if (verdict === undefined || verdict === "quiet") continue;
    // The last thing the command does is what it is for: `npm ci && npm test`.
    if (WEAK.has(verdict)) weak = verdict;
    else strong = verdict;
  }
  return strong ?? weak;
}

/** The glyph a shell command's step is drawn with, or undefined when nothing
 *  in it says more than the terminal does. */
export function shellCommandGlyph(command: string): ActionGlyph | undefined {
  return shellGlyph(command, 0);
}
