# Work progress

A page for the work a chat hands out: who is at it, what came of each part, what
the person decided on the way, what it cost, and one limit in dollars on all of
it. How it looks and behaves: [`docs/dev/ui.md`](../../docs/dev/ui.md#the-page-of-a-big-work).
What the limit does to an agent: [`docs/agents/orchestration.md`](../../docs/agents/orchestration.md).

A **work** is a main chat and every chat opened under it, however deep. Forks are
chats of their own. No model is asked: all of it is read from the chats.

| File | Holds |
| --- | --- |
| `src/tree.ts` | which chats belong to a work |
| `src/work.ts` | the facts of a work from its chats and their logs (pure, browser-safe) |
| `src/result.ts` | the `Result:` line of a report, or its first sentence |
| `src/limit.ts` | the limit's state from the main chat's log, and its words to the agent |
| `src/serverEntry.ts` | `/api/sessions/:id/work`, the gate on new helpers, the question |
| `widgets/workStore.ts` | what the browser knows of a work, and when it asks again |
| `widgets/WorkSign.tsx`, `LimitQuestion.tsx`, `WorkPage.tsx` | the sign in the chat's corner, the question above the composer, the page |

- The limit lives in the main chat's log (`work/limit-set`, `work/limit-held`,
  `ask/opened`, `ask/closed`), so a restart forgets nothing and removing the
  package leaves no file behind.
- Switched off, the package takes an open question back, since nobody could
  answer it, and asks again once it is on.
- It works on a local-trusted server only: looking after a chat while nobody asks
  needs that.
- A chat whose price is unknown is counted apart, never as free, and its spending
  does not reach the limit.
