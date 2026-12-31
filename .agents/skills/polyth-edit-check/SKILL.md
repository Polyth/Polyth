---
name: polyth-edit-check
description: Use when changing several places or files at once, when about to script an edit with a Python, sed or perl one-off, or when running tests or tsc after a change in this repository.
---
# Edit many places and check the change

Two scripts of this repository. Both print little, so put them in one command:

```sh
node scripts/edit.mjs <<'E' && node scripts/check.mjs
@ packages/usage/src/limits.ts
<<<
export function limitOf(plan: Plan): number {
...
}
===
export const limitOf = (plan: Plan): number => LIMITS[plan];
>>>
<<< after
import type { Plan } from "./plan.ts";
===
import { LIMITS } from "./table.ts";
>>>
@+ packages/usage/src/table.ts
export const LIMITS = { free: 1, team: 5 };
E
```

## edit.mjs

| Line | Meaning |
| --- | --- |
| `@ path` | the next blocks change this file |
| `@+ path` | a new file: the lines up to the next `@ path` are its text |
| `<<<` … `===` … `>>>` | replace the old text; nothing under `===` deletes it |
| `<<< after`, `<<< before` | insert next to the anchor; the new text does not repeat the anchor |
| `<<< all` | replace every match, for example a name |
| `...` in the old text | skips the lines between its first and its last part |
| `...` in the new text | puts the skipped lines back |

- The old text must stand in the file exactly once. Send only the lines that change, or a part of one line, plus as much around them as makes it unique. For a long piece give its first line, `...` and its last line.
- When a block does not fit, nothing is written. Send only the corrected blocks to `node scripts/edit.mjs -c ID` with the printed ID; the others are kept.
- The answer names the lines each block takes now, so the file need not be read again.
- Text that has a line `<<<`, `===` or `>>>` itself takes longer marks: `<<<<`, `====`, `>>>>`.
- For one small edit your harness's own edit tool is as good.

## check.mjs

| Call | Runs |
| --- | --- |
| `check.mjs` | what the uncommitted change needs: changed tests, tests that name a changed file, the guards for that kind of file, tsc of its projects |
| `check.mjs -r devel` | the same for everything since the branch left `devel` |
| `check.mjs usage` | the tests and types of `packages/usage` |
| `check.mjs path/a.test.ts -t "name"` | one test |
| `--tests`, `--tsc`, `-n` | only tests, only types, only the plan |

Reading the answer:

- `✓` passed. `✖` failed or did not finish, which is never a pass.
- `! 2 failures not from your change, the same on HEAD: …`: they fail with the same words in a clean copy of the base. Name them in your report; do not fix them unasked.
- `! 155 more test files … did not run`: only the 60 closest ones ran. `--all` runs every one.
- `! no test names X`: nothing in this result says that X works.

It waits for the host's test slots and for the one type check that may run at a time, and ends on its own before 10 minutes. The first type check of `apps/web` takes minutes, later ones seconds unless a widely used type changed. A line `… still running` is not a hang.

It chooses by names, not by meaning: add the tests that reading the code calls for. It runs no build, browser, native app, full suite (`npm test`) or the slow guard `scripts/test/packageRemovability.test.ts`; [verification by risk](../../../docs/agents/verification.md) says when those are due.
