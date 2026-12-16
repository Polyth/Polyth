# Web Search

`@polyth/web-search` is the first-party owner of agent web discovery and page
reading. Package enablement contributes one deployment skill and two network
tools (`web_search`, `web_fetch`); disablement removes them and cancels
package-owned in-flight work. Like every package tool they reach every shipped
harness through the generic `polyth-agent-tools` MCP projection.

The package is direction-universal (`projectAffinity` has no `directions`):
project relevance also narrows agent tools (`capabilityProvisioning.ts`), so
any direction list would hide `web_search`/`web_fetch` from agents in every
project outside it. Only a project's explicit `exclude` override removes them;
`projectCompositionMetadata.test.ts` guards this.

## Agent surface

- `web_search` accepts a query, an optional result count (`1..10`), and an
  optional day/week/month/year freshness filter.
- `web_fetch` reads one public page by URL and returns its main content as
  Markdown with absolute links, plus title, description and main image URL (`og:image`; body pictures stay as `![caption](url)`, at most 30). `web_search` results may carry an `image` URL and the response an `images` list (Tavily, Exa); nothing fetches an image. It is a plain
  bounded HTTP read with no browser engine, JavaScript or cookies, so it costs
  milliseconds. Input: `url`, optional `offset` and `maxChars` (1,000–15,000,
  default 12,000, which keeps one window under the bridge's 16k inline-output
  limit). Long pages come in windows that end on paragraph breaks; the header
  names the next `offset`, and continuation windows reuse a five-minute
  per-Space read cache so offsets stay stable.
- The `polyth-web-search` skill routes agents to the lightest tool: search to
  find sources, `web_fetch` to read them, `polyth_browser` (controlled
  Chromium, `@polyth/browser`) only for pages that need JavaScript, sign-in or
  interaction. It also covers query refinement, verification and citation.
- Network tools use Polyth's canonical package-tool permission flow. Search
  queries are not auto-approved merely because the package is enabled.
- Search output is bounded structured JSON; `web_fetch` output is plain text
  (a short `Key: value` header, then the page). Titles, snippets, URLs, and
  fetched page content are explicitly treated as untrusted discovery data.

## Providers

- The **free chain** needs no key and is the default: **Exa**, then
  **Parallel**, **Firecrawl**, **Tavily** in keyless mode, and **Bing** last.
  A service that is rate limited, unreachable or answers something unreadable
  hands over to the next; a cancelled search does not. The response names the
  service that answered in `provider` and the first one that failed in
  `fallbackFrom`. When every service fails the error lists each reason, and
  is `rate-limited` only if all of them were.
  - **Exa** (`mcp.exa.ai/mcp`, tool `web_search_advanced_exa`), **Parallel**
    (`search.parallel.ai/mcp`, tool `web_search`) and **Firecrawl**
    (`mcp.firecrawl.dev/mcp`, tool `firecrawl_search`) are the vendors' hosted
    MCP endpoints, which they document as usable without a key at a free
    limit that none of them publishes. Each search is one stateless
    `tools/call` POST with no account, session id, conversation id or model
    name attached. Snippets are capped at 600 characters.
    - Exa receives the region as a country, safe search and a
      publication-date floor.
    - Parallel has no such filters, so freshness is stated in words in its
      objective and is a preference, not a guarantee.
    - Firecrawl receives the region as a country name and freshness as a time
      filter, and has no safe-search control. Its tool requires an
      `objective` that must not carry user words, so a fixed sentence is sent.
  - **Tavily** without a key calls the same `api.tavily.com/search` endpoint
    with `X-Tavily-Access-Mode: keyless`: same response, a small daily limit
    shared per network address (a `429` hands over to the next service).
  - **Bing** is the last resort: its ordinary results page, parsed from
    markup that is not a contract. Bing answers clients it distrusts
    (datacenter addresses in particular) with a normal-looking page about
    something else, so a page where fewer than a third of the results mention
    a significant query word is rejected as `provider-invalid-response`
    rather than returned.
  - TinyFish is not in the chain: its search is free but its REST API
    requires an account key and its MCP endpoint an OAuth sign-in.
- **Tavily with a key** is optional. Only a global `token` or `env` Credential Vault handle can be selected;
  its plaintext is resolved inside the server callback that performs the
  request and never enters settings DTOs, tool arguments, events, or logs.
  A provider status row carries `keyed: true` while a stored key is in use.
- The provider setting is `auto`, `keyless` or `tavily`. `auto` prefers
  keyed Tavily when configured and falls back to the free chain for an
  invalid/expired credential, provider failure, rate limit, or exhausted
  plan; that fallback skips keyless Tavily. Explicit Tavily selection needs a
  key and fails honestly instead of changing providers.
  A stored `duckduckgo` choice, from when DuckDuckGo was the only free
  service, is read as `keyless`; DuckDuckGo was removed because it answers
  automated clients with a challenge page.
- Provider calls use HTTPS origin allowlists, DNS resolution with private and
  metadata address blocking, and a pinned socket for the validated address.
  Redirects are not followed. Timeouts, response-size limits, cancellation,
  per-Space concurrency, queue depth, and request pacing are enforced by the
  package.

## Page reading (`web_fetch`)

- Only `http`/`https` URLs without embedded credentials. Every hop, including
  each of at most five redirects, is resolved and checked with
  `@polyth/outbound` `public-only` policy (private, loopback, link-local and
  metadata addresses are refused) and then connected through a socket pinned to
  the validated address. Agents use local tools for localhost and private
  services.
- Bounds: 20 s timeout, 5 MiB on the wire, 10 MiB after gzip/deflate/brotli
  decompression, 3 M characters parsed, four concurrent reads and 16 queued per
  Space.
- Text only: HTML/XHTML become Markdown; Markdown, plain text, XML/RSS/Atom
  pass through; JSON is pretty-printed. PDFs and other binaries fail with
  `fetch-unsupported` instead of returning garbage. The charset comes from the
  header, a BOM or `<meta charset>`.
- Extraction (`src/extract.ts`, owned code, no dependency) prefers one
  dominant `<article>`, then `<main>`, then the body; it drops scripts, styles,
  forms, `nav`/`aside`, page-level footers/banners, hidden and `aria-hidden`
  nodes, cookie/consent banners, language switchers (`hreflang`) and heading
  permalinks. Code blocks keep their language; tables become Markdown tables.
  A page with almost no text but app-shell markup gets a note pointing to
  `polyth_browser`.
- HTTP 4xx/5xx fail with `fetch-http-error`. Many sites (for example npm,
  Reddit, Stack Overflow, Medium) refuse requests from data-centre addresses
  regardless of User-Agent; `web_fetch` identifies itself honestly as
  `Polyth/1.0` and reports the refusal instead of impersonating a browser.
- `web_fetch` is not gated by the **Allow web search** switch: it sends no
  query to a search provider, and the controlled browser can already read the
  same pages. It uses the same package-tool permission flow as `web_search`.

## Settings and storage

`GET /api/web-search/settings` returns revisioned Space settings, provider
availability, Vault availability, and global handle metadata only.
`PUT /api/web-search/settings` validates the complete settings document and an
`expectedRevision`; stale writes fail with `409` instead of overwriting a
newer choice.

Settings are stored at `<Space>/packages/web-search/settings.json` through the
host-provided Space storage seam and atomic replacement. The paired-device
route policy is local-only; there is no generic proxy or custom search route.

## Package UI

The package registers **Settings → Engineering → Web Search** through
`@polyth/web-sdk`. It can enable/disable search, select provider/region/safe
search/result limit, and choose a global Credential Vault handle for Tavily.
The page never accepts or displays a Tavily secret.

## Verification

Run focused tests first, then the package typecheck and web build:

```sh
node --experimental-strip-types --test packages/web-search/test/*.test.ts
node node_modules/typescript/bin/tsc --noEmit -p packages/web-search
npm run build:web
```

The tests use injected transports, resolvers and temporary Space directories.
They do not require Exa, Parallel, Firecrawl, Tavily, Bing, a live page or a paid provider turn.
