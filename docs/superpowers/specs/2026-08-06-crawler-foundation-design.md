# Slice 1 — Crawler Foundation

Date: 2026-08-06
Status: **partly superseded — kept as a historical record**

> **This document no longer describes the shipped code.** Two things changed after
> it was approved:
>
> 1. **The migration was removed.** Everything below about `migrate`, the version 1
>    to version 2 conversion, artifact renaming, collision resolution and the
>    timestamped backup describes code that has been deleted. There is no migration
>    path: a database in an older format is rejected, and the workspace is recreated
>    from scratch. See "Older workspaces are not upgraded" in `README.md`.
> 2. **Politeness shipped.** The "Out of scope" section defers `robots.txt`,
>    per-host rate limiting and retry with backoff to a later slice. All of those
>    are now implemented in `robots.mjs`, `scheduler.mjs` and `retry.mjs`.
>
> `README.md` is the accurate description of current behaviour. This file is kept
> only to record why the data model and module boundaries are shaped the way they
> are.

## Context

`buscador-paginas` fetches a list of URLs, saves the HTML, and converts each page
to Markdown plus extracted-article JSON for offline reading. The working tree
holds an uncommitted v2 refactor that split the original monolith into
`crawl.mjs`, `links-db.mjs`, `pool.mjs` and `convert-to-markdown.mjs` with 12
passing tests; git still tracks the v1 files.

The goal is a well-behaved public crawler. That is too much for one spec, so the
work is split into three sequential slices:

- **Slice 1 (this spec) — Foundation.** Correctness bugs, data model, CLI
  validation, error visibility, migration of the existing dataset.
- **Slice 2 — Politeness.** Per-host scheduling and rate limiting, `robots.txt`
  fetch/cache/obey, retry with backoff honouring `Retry-After`, mandatory
  contact information in the User-Agent.
- **Slice 3 — Distribution.** `bin` entrypoint, cross-platform replacement for
  `buscar.cmd`, CI, semver and release process, and the user-facing `README.md`.

Slice 2 depends on Slice 1's URL normalization and on `crawl.mjs` returning an
outcome record that a retry wrapper can sit in front of. Slice 3 is largely
independent.

The `README.md` is deliberately written last, in Slice 3. Documenting the CLI in
Slice 1 would mean describing a crawler that ignores `robots.txt` and hammers
single hosts, then rewriting that document twice as Slices 2 and 3 change the
option set and the invocation. Writing it once, against the finished surface,
costs less and never ships a misleading description. Slice 1 therefore leaves the
existing placeholder `README.md` untouched.

## Problems being solved

Observed in the current code:

1. `index.mjs` writes to `pages/saved`, `pages/markdowned` and `pages/extracted`
   but nothing in JavaScript creates them — only `buscar.cmd` does. `npm start`
   run directly crashes.
2. `--cwd` affects only where the input file is read from, not where pages are
   written. Misleading.
3. `crawl.mjs` discards the caught error entirely, so failures carry no
   diagnostics.
4. No fetch timeout: a hung request pins a pool lane for the lifetime of the run.
5. Any response is read into a string regardless of `content-type` or size.
6. `convert-stage`'s `onResult` ignores `result.error`, unlike `crawlStage` which
   logs it. `db.saved[uuid].processed = ...` assumes the entry exists.
7. No URL normalization, so `http://X/a` and `http://x/a` are crawled twice.
8. `db.failed` entries are polymorphic (`string | object`), papered over by
   `entryUrl()`.
9. `addFailed` scans the whole `failed` array per insert — O(n^2) over a run.
10. `Number(args.concurrency) || 8` hides two bugs: `--concurrency abc` silently
    becomes 8, and `--concurrency -5` reaches
    `Array.from({ length: Math.min(-5, n) })`, producing **zero lanes** — the
    pool resolves immediately having processed nothing, and reports success.
11. `pool.mjs` passes `run` to `Array.from`'s mapper, so lanes receive stray
    `(element, index)` arguments; the `results` array retains every result even
    though both callers only use `onResult`.
12. `package.json`: `"main": "index.js"` names a file that does not exist, no
    `type`, no `engines`, an unused `yoctocolors` dependency, and `zx` used only
    for `minimist` and its `fs-extra` re-export.
13. `README.md` is a broken two-line table with no description. Recorded here for
    completeness, but fixed in Slice 3, not this slice.
14. Stale v1 files (`buscar-paginas.mjs`, `seila.js`,
    `converter-pagina-para-markdown.mjs`) are still tracked.
15. The live dataset is 3997 HTML files with an 8.68 MB `links-db.json`, bloated
    because every entry stores its full response header set — including
    `set-cookie` session tokens and Cloudflare `__cf_bm` cookies in plaintext.

## Decisions

- Drop `zx` and `yoctocolors`. Use `util.parseArgs` and `node:fs/promises`.
  Remaining runtime dependencies: `@mozilla/readability`, `turndown`, `jsdom`.
- A single `--out` workspace directory replaces `--cwd` and the hardcoded
  `pages/` paths.
- Normalize URLs and content-address artifacts by a hash of the normalized URL.
- Replace the `saved`/`failed` split with one `entries` map.
- Keep a small header allowlist in the index; write the sanitized full header set
  to a per-entry file.
- Migrate the existing dataset with a dedicated, idempotent `migrate` subcommand.
- All identifiers, comments, messages and docs in English.
- Flat module layout with the pipeline stages extracted out of `index.mjs`.

## Architecture

```
index.mjs                 CLI entry. Parses argv, dispatches to `crawl` (default)
                          or `migrate`. Thin wiring only.
config.mjs                argv -> validated Config. Defaults, numeric coercion,
                          path resolution.
url.mjs                   normalizeUrl(raw) -> string | null
                          urlKey(normalizedUrl) -> hex string
paths.mjs                 Derives all workspace paths from config.out; creates them.
links-db.mjs              Load/save the v2 entries map. Pure mutators, version guard.
crawl.mjs                 fetchPage(url, config) -> outcome record. One request,
                          no orchestration.
crawl-stage.mjs           Drives pool over pending URLs; writes html and headers;
                          checkpoints the db.
convert-to-markdown.mjs   HTML -> { article, markdown, processed }. Unchanged.
convert-stage.mjs         Drives pool over unprocessed entries; writes md and json;
                          checkpoints.
pool.mjs                  Bounded-concurrency runner. Cleaned up, same contract.
migrate.mjs               v1 -> v2 migration.
```

Dependency direction is strictly one-way:

```
index -> { config, crawl-stage, convert-stage, migrate }
      -> { crawl, convert-to-markdown, links-db, url, paths, pool }
```

No module imports a stage. `url.mjs`, `pool.mjs`, `config.mjs` and the
`links-db.mjs` mutators are pure and directly unit-testable. The two stages are
the only code that touches both the filesystem and the database.

The key boundary change: `crawl.mjs` currently returns a `{ success, data, html }`
shape that only `index.mjs` understands, and `index.mjs` translates it into
database writes inline. After this change `crawl.mjs` returns a plain outcome
record and `crawl-stage.mjs` owns the translation, giving Slice 2's retry logic
one obvious home. `crawlUrl` is renamed to `fetchPage` to reflect that it performs
one request and makes no decisions about persistence.

`convert-stage.mjs` keeps the existing behaviour of using `redirectUrl ?? url` as
the JSDOM base URL, so relative links in redirected pages still resolve
correctly.

## Data model

### `links-db.json` v2

```jsonc
{
  "version": 2,
  "entries": {
    "<urlKey>": {
      "url":          "https://example.com/a",    // normalized
      "sourceUrl":    "https://example.com/A",    // as supplied, for traceability
      "redirectUrl":  null,
      "status":       "saved",                    // "saved" | "failed"
      "httpStatus":   200,
      "contentType":  "text/html; charset=utf-8",
      "etag":         "W/\"abc\"",
      "lastModified": "Tue, 22 Jul 2025 18:25:59 GMT",
      "fetchedAt":    "2026-08-06T16:22:38.000Z",
      "error":        null,                       // { name, message } on failure
      "processed":    false
    }
  }
}
```

`status` replaces the `saved`/`failed` split, so:

- "already seen" becomes an O(1) `has` check on `entries`, replacing the O(n)
  scan per insert in `addFailed`.
- `readLinksForConvert` becomes `status === "saved" && !processed`.
- The polymorphic failed entry disappears, and `entryUrl()` goes with it.

`version` is a hard gate. Absent means v1. `2` is current. Anything else is an
error — never guess.

### Header handling

Two tiers:

- The index keeps only `contentType`, `etag`, `lastModified`, `httpStatus`,
  `redirectUrl` and `fetchedAt` — what scheduling and future conditional
  revalidation need.
- The complete header set, minus the credential denylist `set-cookie`,
  `set-cookie2`, `cookie`, `authorization`, `www-authenticate` and
  `proxy-authenticate`, is written to `headers/<urlKey>.json`.

Nothing is lost for debugging, no session tokens land on disk, and the index
shrinks from roughly 8.68 MB to roughly 1 MB.

### URL normalization

`normalizeUrl(raw)` returns `null` when the input is unusable — unparseable, or a
scheme other than `http`/`https`. Otherwise it applies only safe, syntax-level
(RFC 3986) normalization:

- lowercase the scheme and host
- drop `:80` for `http` and `:443` for `https`
- drop the fragment
- let `URL` normalize percent-encoding
- set an empty path to `/`

Deliberately **not** applied: stripping trailing slashes from non-empty paths, and
sorting or pruning query parameters. Both can identify genuinely distinct
resources, and false deduplication silently loses pages.

Returning `null` rather than throwing lets the input reader report unusable lines
and continue.

`urlKey(normalizedUrl)` is the first 32 hex characters of
`sha256(normalizedUrl)`. 128 bits makes collisions negligible at any realistic
corpus size while keeping filenames short.

### Workspace layout

All paths derive from `--out` (default `./pages`):

```
links-db.json
links-db.backup-<ISO>.json     (written by `migrate`)
saved/<urlKey>.html
headers/<urlKey>.json
markdowned/<urlKey>.md
extracted/<urlKey>.json
```

`paths.mjs` creates every directory with `mkdir({ recursive: true })` at startup,
so the tool no longer depends on `buscar.cmd` having run first.

Because the key derives from the URL, re-running is idempotent: a URL always
overwrites its own four artifacts instead of orphaning a uuid-named set.

## CLI and configuration

`index.mjs` uses `util.parseArgs` with `strict: true`, so unknown flags are a
usage error rather than being silently ignored. One optional positional selects
the command: `crawl` (default) or `migrate`.

| Option                   | Default                          | Notes                                     |
| ------------------------ | -------------------------------- | ----------------------------------------- |
| `--file <path>`          | —                                | required for `crawl`; one URL per line    |
| `--out <dir>`            | `./pages`                        | workspace root                            |
| `--concurrency <n>`      | `8`                              | positive integer                          |
| `--timeout <ms>`         | `30000`                          | per request, via `AbortSignal.timeout`    |
| `--max-bytes <n>`        | `10485760`                       | response body size cap                    |
| `--user-agent <s>`       | `buscador-paginas/<pkg.version>` | see note below                            |
| `--checkpoint-every <n>` | `25`                             | positive integer                          |
| `--dry-run`              | `false`                          | `migrate` only                            |
| `--help`, `--version`    | —                                | see below                                 |

`--cwd` is removed. `--file` resolves against `process.cwd()`.

`config.mjs` rejects any numeric option that is not a positive integer, with a
usage error naming the offending flag. This closes problem 10 above.

Exit codes: `0` success, `1` unexpected failure, `2` usage error. `main()` is
wrapped so a thrown error prints one clean line to stderr and sets the exit code
instead of producing Node's unhandled-rejection dump.

### `--help` carries the documentation burden

Because `README.md` is deferred to Slice 3, `--help` is the only user-facing
documentation this slice ships, and it must be self-sufficient rather than a bare
flag list. It states: what the tool does in one line, the two commands, every
option with its default, where artifacts are written, and the User-Agent contact
advice below. `--help` and `--version` exit `0`; a usage error prints the same
text to stderr and exits `2`.

A test asserts `--help` mentions every option key defined in `config.mjs`, so a
future option cannot be added without being documented.

### User-Agent caveat

`buscador-paginas/<version>` is honest but carries no contact address, which is
half of what "well-behaved" means. `--help` advises passing `--user-agent` with a
contact URL, and Slice 3's README repeats it. Slice 2 makes contact information
mandatory.

## Fetch hardening

`crawl.mjs` gains, all as bug fixes rather than new behaviour:

- `AbortSignal.timeout(config.timeout)` on every request.
- A configurable `User-Agent` request header.
- Rejection of non-HTML `content-type` responses **before** reading the body.
  Accepted: `text/html` and `application/xhtml+xml`. A response with **no**
  `content-type` header is accepted, since rejecting it would drop pages that
  succeed today.
- A body size cap: reject upfront when `content-length` exceeds `--max-bytes`, and
  additionally enforce the limit while streaming the body, since `content-length`
  is absent on chunked responses. A large binary can never be read into a string.
- The caught error recorded as `{ name, message }` on the outcome record.

## Error visibility

Three swallowing sites are fixed:

- `crawl.mjs` records and returns the error instead of discarding it.
- `convert-stage`'s `onResult` logs `result.error`, matching `crawlStage`.
- The `processed` write looks the entry up first and logs a warning if it is
  missing, rather than throwing a `TypeError` inside the pool's collector chain.

## `pool.mjs` cleanup

Public contract unchanged:

- `Array.from({ length: n }, run)` becomes `() => run()`, so lanes stop receiving
  stray arguments.
- Lane count clamps to at least 1, closing the zero-lane failure.
- Result collection becomes opt-in (`collect: false`), so a 4000-page run no
  longer retains 4000 result objects it never reads.
- A missing `worker` throws immediately instead of failing once per item.

## Migration

`migrate.mjs`, resumable and idempotent:

1. Read the database. `version === 2` reports "already migrated" and exits 0. A
   `version` that is neither absent (v1) nor `2` is an error, exit 1.
2. Copy the database to `links-db.backup-<ISO>.json`. Timestamped, so it can
   never clobber a previous backup.
3. For each `saved` entry: normalize `sourceUrl` to a `urlKey`. Unusable URLs are
   counted and reported, not silently dropped. Carry `processed` forward. Lift
   `contentType`, `etag` and `lastModified` out of the stored headers into the
   index, and write the sanitized full set to `headers/<key>.json`.
4. On key collision — the same URL crawled under two uuids — keep the entry whose
   HTML file exists, breaking ties by file mtime, and delete the loser's
   artifacts. Report every collision.
5. For each `failed` entry, handling both shapes: if that key is already `saved`,
   skip, because a later success outranks an earlier failure. Otherwise record
   `status: "failed"` with `httpStatus: null`, since v1 never stored the status
   code. Where the v1 entry carried headers, write the sanitized set to
   `headers/<key>.json` as for saved entries — those headers hold the evidence of
   why the fetch failed, such as a Cloudflare challenge.
6. Rename `saved/<uuid>.html` to `saved/<key>.html`, and likewise any existing
   `markdowned/<uuid>.md` and `extracted/<uuid>.json`.
7. Write the v2 database atomically (tmp file plus rename).

Renames precede the database write, so a crash leaves files renamed with the
database still at v1. To make a re-run resume rather than fail, the rename step
treats "source missing, target already present" as already done.

`--dry-run` prints the counts, planned renames and collisions, and writes nothing.

### The backup contains secrets

The timestamped backup is a byte-faithful copy of the v1 database, so it still
contains the `set-cookie` values the migration exists to remove. Sanitizing it
would defeat its purpose as a rollback artifact. Therefore:

- The backup is the single sanctioned exception to the no-credentials rule.
- `migrate` prints, on success, an explicit reminder naming the backup file and
  advising its deletion once the migrated database has been verified.
- `.gitignore` already excludes the default workspace, so the backup cannot be
  committed by accident from the default path.

## Testing

Node's built-in test runner. No new dependencies.

- `url.mjs` — normalization table: case, default ports, fragments, empty path,
  preserved trailing slash, preserved query order, rejected schemes, unparseable
  input. Plus `urlKey` stability and length.
- `config.mjs` — defaults, every rejection path, unknown-flag usage error,
  missing `--file`, and `--help` text listing every defined option.
- `links-db.mjs` — v2 readers and mutators, version guard for absent, current and
  unknown versions.
- `pool.mjs` — the 5 existing tests, plus lane clamping (proving the zero-lane
  bug is fixed), missing `worker`, and `collect: false`.
- `crawl.mjs` — a `node:http` server on port 0 covering timeout, non-HTML
  rejection, size cap, redirect capture and error recording. Real sockets, no
  mocking.
- `migrate.mjs` — a temp workspace with a v1 database and fake artifacts:
  renames, collisions, `--dry-run` writes nothing, a second run is a no-op, and
  resume after a simulated crash.
- Stage integration — local server plus temp `--out`, asserting a full
  crawl-then-convert round trip and that checkpointing leaves a valid database.
- `convert-to-markdown.mjs` — the 3 existing tests unchanged.

## Cleanup

- Delete the still-tracked v1 files `buscar-paginas.mjs`, `seila.js` and
  `converter-pagina-para-markdown.mjs`.
- `package.json`: `"main": "index.mjs"`, `"type": "module"`,
  `"engines": { "node": ">=22" }` (for `AbortSignal.timeout` and stable
  `parseArgs`), `"start": "node index.mjs"`, and remove `zx` and `yoctocolors`.
- `buscar.cmd` stays but stops creating directories, since `paths.mjs` owns that,
  and redirects stderr as well as stdout. A cross-platform entrypoint is Slice 3.
- Add `log.txt` to `.gitignore`.

## Documentation

No `README.md` work in this slice; it is written once in Slice 3 against the
finished CLI surface. See the rationale in Context.

To keep the deferral from becoming a silent gap, Slice 1 does record the
information Slice 3's README will need, in places that stay correct on their own:

- `config.mjs` carries the option table as the single source of truth for names,
  defaults and validation rules, so Slice 3 transcribes rather than rediscovers it.
- `migrate` prints what it did, including the backup-deletion reminder, so the
  procedure is discoverable without prose.
- This spec documents the v2 schema and workspace layout.

Slice 3's README must state plainly whatever politeness guarantees do not exist at
that point, and must not overclaim.

## Out of scope

Deferred to Slice 2: `robots.txt`, per-host rate limiting and scheduling, retry
with backoff, `Retry-After` handling, mandatory contact in the User-Agent,
conditional revalidation using the stored `etag`/`lastModified`.

Deferred to Slice 3: `bin` entrypoint, cross-platform launcher, CI, release
process, and `README.md`.

`--help` is **not** deferred. With the README moved to Slice 3, `--help` is the
only user-facing documentation this slice ships, so it has to stand alone.

## Success criteria

1. `npm start -- --file urls.txt` works in a clean checkout with no `pages/`
   directory and no `buscar.cmd`.
2. `npm test` passes, covering every module listed above.
3. `node index.mjs migrate --dry-run` reports the real 3997-page dataset without
   modifying it; `node index.mjs migrate` then converts it, and a second run is a
   no-op.
4. No `set-cookie` or other credential header survives anywhere under the
   workspace, with the sole exception of the timestamped migration backup, whose
   deletion `migrate` explicitly prompts for.
5. Invalid options exit 2 with a message naming the flag; no invalid option can
   silently produce a zero-work success.
6. `npm ls` shows only `@mozilla/readability`, `turndown` and `jsdom` as direct
   dependencies.
7. Re-running a crawl over the same URL list creates no new files.
8. `node index.mjs --help` documents every option `config.mjs` defines, and states
   the User-Agent contact advice. `README.md` is deliberately unchanged by this
   slice.
