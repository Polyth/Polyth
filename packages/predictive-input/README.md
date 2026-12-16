# Predictive Input

Offers the rest of a phrase inline while the person types in the composer,
learned from the prompts they sent before. Off by default (Settings →
Packages); turning it on first shows its `enableNotice` (the history reads
below, on every send) and waits for the person to accept. No model and no
network beyond Polyth's own history route.

- **What it reads.** `GET /api/prompt-history?scope=space&limit=200`: the
  signed-in person's own prompts in the current Space, as the server scopes
  them (never another member's, never a chat the person cannot open). Read
  when a composer mounts, when the project changes and after each send.
- **What it keeps.** Nothing on the server and nothing in browser storage: a
  next-word table in memory (`src/completionIndex.ts`), rebuilt from that read.
- **What it offers.** For the last one to three words of the draft's last
  line, the word that most often came next, weighted by recency (30-day
  half-life), continued word by word for at most eight words or to the end of
  the sentence. A continuation is offered only if the person wrote it at least
  twice and it has at least half of what followed the same words. Commands
  (`/`), quotes (`>`), headings, tables, code fences and words longer than 32
  characters (keys, hashes, links) are neither learned nor completed.
- **How it shows.** Through the host's inline completion,
  `ComposerDraftContext.offerCompletion`, from a headless `composer.completion`
  slot contribution (`widgets/CompletionSource.tsx`) after a 150 ms pause in
  typing. Keys, trimming and the rules for when nothing is drawn are the
  host's: see [the composer draft context](../../docs/dev/ui.md).
- **How it improves.** An accepted continuation is sent, so it is in the
  history the next table is built from. One dismissed with Esc is not offered
  again until the page reloads.

Known limits: the table sees at most the 200 newest prompts; dismissals are
not persisted; phrases are not weighted by project.

Tests: `test/completionIndex.test.ts`; the host side is
`apps/web/test/composerGhostCompletion.test.ts`.
