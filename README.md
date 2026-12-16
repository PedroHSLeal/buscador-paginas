# buscador-paginas

Fetches a list of web pages for offline reading and converts each one to Markdown
plus structured JSON, keeping the original HTML.

Give it a file of URLs. It fetches each page (obeying `robots.txt`), saves the
HTML, then extracts the readable article — dropping navigation, sidebars and
boilerplate — and writes it as Markdown and as JSON.

## Requirements

- Node.js 22 or newer.

Node 22 is the tested floor. The code may run on Node 20, but that is not
verified, so it is not claimed.

## Install

There is no published package; this is a local tool. Clone it, then:

```sh
cd buscador-paginas
npm install
```

`npm ci` is preferred if you want the exact locked dependency versions.

## Quickstart

```sh
# One URL per line.
printf 'https://en.wikipedia.org/wiki/Web_crawler\nhttps://en.wikipedia.org/wiki/Robots.txt\n' > urls.txt

node index.mjs --file urls.txt --user-agent "mybot/1.0 (+https://example.com/contact)"
```

Output:

```
2 new urls to fetch (0 already known, 0 duplicates, 0 unusable, concurrency 8)
crawl finished: 2 saved, 0 failed, 0 skipped by robots.txt
conversion finished: 2 converted, 0 unreadable
workspace totals: 2 urls, 2 saved, 0 failed, 0 skipped, 2 converted
```

`--user-agent` is required and must contain a contact URL or email. See
[Crawling responsibly](#crawling-responsibly).

`npm start -- --file urls.txt --user-agent "..."` works too.

## Usage

```
node index.mjs [command] [options]
```

Run `node index.mjs --help` for the authoritative list; it is generated from the
same option table the parser uses, so it cannot drift out of date.

### Options

| Option | Default | Description |
| ------ | ------- | ----------- |
| `--file <path>` | — | File with one URL per line. Required. |
| `--out <dir>` | `pages` | Workspace directory for the database and all artifacts. |
| `--concurrency <n>` | `8` | Maximum requests in flight, across all hosts. |
| `--timeout <ms>` | `30000` | Per-request timeout. |
| `--max-bytes <n>` | `10485760` | Reject a response body larger than this. |
| `--user-agent <string>` | — | Required. Must include a contact URL or email. |
| `--per-host-delay <ms>` | `1000` | Minimum gap between requests to one host. |
| `--max-retries <n>` | `3` | Retry attempts for timeouts, 429 and 5xx. |
| `--help`, `-h` | — | Show help and exit. |
| `--version` | — | Print the version and exit. |

Every numeric option is validated. An invalid value is a usage error naming the
offending flag, rather than being silently replaced by a default.

### Exit codes

| Code | Meaning |
| ---- | ------- |
| `0` | Success. |
| `1` | Unexpected failure, such as an unreadable URL list. |
| `2` | Usage error, such as an unknown flag or a missing `--user-agent` contact. |

### Logging to a file

The tool writes to stdout and stderr; redirect if you want a log. This works in
both PowerShell and bash:

```sh
node index.mjs --file urls.txt --user-agent "..." >> log.txt 2>&1
```

## Crawling responsibly

This crawler is built to be a good citizen of other people's servers.

- **`robots.txt` is obeyed.** It is fetched once per origin and cached in memory
  for the run only. It is deliberately not cached across runs, because a stale
  "allowed" could authorise a fetch that `robots.txt` now forbids.
- **An unreadable `robots.txt` means the host is skipped**, not crawled. A `5xx`,
  a timeout or an implausibly large file all count as unreadable. A `404` is
  different: it means no restrictions were published, so crawling proceeds.
- **One request at a time per host**, with at least `--per-host-delay` between
  them, or longer if `robots.txt` specifies a larger `Crawl-delay`. Every
  request counts: the `robots.txt` fetch, each page and each retry, so a host
  never sees two requests back to back.
  `--concurrency` is the total across all hosts, so many hosts make progress in
  parallel while no single host is hit hard.
- **`--user-agent` must carry a contact URL or email.** A crawler nobody can
  reach can only be blocked, not asked to slow down. The tool refuses to start
  without one.
- **Retries are conservative.** Timeouts, `429` and `5xx` are retried with
  exponential backoff and jitter, honouring `Retry-After` when the server sends
  it. Any other `4xx` is a settled answer and is never retried. A URL waiting
  to retry goes back in its host's queue instead of holding a `--concurrency`
  slot, so other hosts keep moving meanwhile.
- **Non-HTML responses are rejected before the body is read**, and bodies over
  `--max-bytes` are abandoned mid-stream, so a large binary is never buffered
  into memory.

URLs that `robots.txt` disallows are recorded with status `skipped`, so they are
not retried on later runs. If `robots.txt` later permits them, remove those
entries from the database to try again.

## Output

Everything lives under `--out` (default `pages`). Artifacts are named by a
128-bit hash of the normalized URL, so the same URL always maps to the same files
and re-running never duplicates a page:

```
pages/
  links-db.jsonl                 index of every URL, its status and metadata
  saved/<key>.html               the fetched HTML, decoded and stored as UTF-8
  headers/<key>.json             response headers, credential headers removed
  markdowned/<key>.md            the readable article as Markdown
  extracted/<key>.json           the readable article as structured JSON
```

`extracted/<key>.json` is Readability's output: `title`, `byline`, `dir`, `lang`,
`content`, `textContent`, `length`, `excerpt`, `siteName`, `publishedTime`, plus
`extraction`: `readability`; `fallback` when Readability found only a
fragment and the page's main content region held clearly more; or `json-ld`
when the page's schema.org `articleBody` was clearly longer than anything in
its markup.

The HTML is decoded the way a browser would pick the encoding (byte order mark,
then the `Content-Type` charset, then a `<meta>` declaration, then UTF-8, with
windows-1252 for undeclared bytes that are not valid UTF-8), so accented text
on Latin-1 sites survives. Pages saved by an older build that decoded
everything as UTF-8 lost those characters for good: delete their entries from
`links-db.jsonl` to fetch them again.

### The database

`links-db.jsonl` is the index, in [JSON Lines](https://jsonlines.org/): a
version line, then one entry per line, keyed by the URL's hash:

```
{"version":3}
{"key":"2936180835e275dfd91c7ef51e2f3722","url":"https://en.wikipedia.org/wiki/Web_crawler","sourceUrl":"https://en.wikipedia.org/wiki/Web_crawler","redirectUrl":null,"status":"saved","httpStatus":200,"contentType":"text/html; charset=UTF-8","etag":null,"lastModified":"Thu, 23 Jul 2026 11:48:07 GMT","fetchedAt":"2026-08-06T19:34:16.659Z","error":null,"processed":true}
```

| `status` | Meaning |
| -------- | ------- |
| `saved` | Fetched successfully; the HTML is on disk. |
| `failed` | The fetch did not succeed. `error` and `httpStatus` say why. |
| `skipped` | `robots.txt` did not permit the fetch. Nothing went wrong. |

`url` is the normalized form and is the entry's identity. `sourceUrl` is what you
supplied, kept for traceability. Normalization lowercases the scheme and host,
drops the default port and the fragment, and resolves dot segments. It
deliberately does **not** strip trailing slashes or reorder query parameters,
since both can identify genuinely different pages.

While a run is in progress, each result is appended to the file as it happens,
and a conversion adds a short `{"key":...,"processed":true}` line rather than
rewriting its entry. Recording a result therefore costs one small write however
large the database is, and an interrupted run loses at most the result being
written: a last line cut short by a crash is ignored on the next start. At the
end of each stage the file is compacted, streaming and atomically (temporary
file, then rename), back to one line per URL with the updates applied. After a
completed run, every line but the first is one whole entry.

Only what the program consults stays in memory: for each URL its status, and
for a saved page still waiting for conversion its base URL, about 100 bytes per
URL. The other fields are read back from the file only when compacting, one
line at a time, so a 100,000-URL database takes about 9 MB of memory instead of
the 50 MB it took as a single JSON object, with no spike when it is saved.

To read it, for example the URLs that failed:

```sh
jq -r 'select(.status == "failed") | .url' pages/links-db.jsonl
```

### Credentials are never stored

Response headers are kept for debugging, but any header whose name contains
`cookie` or `authoriz` is dropped before anything is written. That covers
`set-cookie` and `authorization` as well as vendor-prefixed variants such as
`x-middleware-request-cookie`, which do carry real cookie values. Headers that
merely mention cookies in their *value*, such as `vary: Cookie`, are kept.

## Re-running

Re-running with the same URL list is safe and does nothing:

```
0 new urls to fetch (2 already known, 0 duplicates, 0 unusable, concurrency 8)
```

A URL already in the database — saved, failed or skipped — is not fetched again.
To retry something, remove its lines from `links-db.jsonl` while no run is in
progress, for example every failure:

```sh
grep -v '"status":"failed"' pages/links-db.jsonl > tmp && mv tmp pages/links-db.jsonl
```

## Older workspaces

A workspace with a version 2 `links-db.json` (one JSON object) is migrated
automatically on the first run: the entries are rewritten as
`links-db.jsonl`, and the old file is kept as `links-db.json.v2.bak`, which can
be deleted once the new database is confirmed good.

Anything older is refused rather than risking corruption:

```
error: links-db.json predates the current format and cannot be read. Point --out
at a new directory, or delete the workspace to start over.
```

Point `--out` at a fresh directory, or delete the old workspace and crawl again.
Recovering the URL list from an old database before deleting it:

```sh
node -e "const d=JSON.parse(require('fs').readFileSync('pages/links-db.json','utf8'));const u=[...Object.values(d.entries??d.saved??{}).map(e=>e.sourceUrl??e.url),...(d.failed??[]).map(f=>typeof f==='string'?f:f.sourceUrl)].filter(Boolean);require('fs').writeFileSync('urls.txt',[...new Set(u)].join('\n')+'\n');console.log(new Set(u).size+' urls written to urls.txt')"
```

## How it works

Two stages, both resumable:

1. **Crawl** — for each URL: check `robots.txt`, fetch politely with retries,
   write `saved/<key>.html` and `headers/<key>.json`, record the outcome.
2. **Convert** — for each saved page not yet converted: extract the readable
   article and write `markdowned/<key>.md` and `extracted/<key>.json`. The
   Markdown opens with the title and byline, keeps lazy-loaded images with
   their captions, and
   renders tables as GFM pipe tables (as HTML when cells are merged). Inline
   "read also" links, related-story lists and follow/subscribe prompts are
   removed; sentences that merely open with those words are kept. Pages
   with almost no text are counted as unreadable rather than saved as stubs.

The two stages use different schedulers on purpose. Crawling is network-bound and
affects other people's servers, so it uses a host-aware scheduler that serializes
per host. Conversion is local CPU work with no such concern, so it uses a plain
bounded worker pool.

### Modules

| Module | Responsibility |
| ------ | -------------- |
| `index.mjs` | CLI entry. Parses argv, dispatches, maps failures to exit codes. |
| `config.mjs` | argv to a validated config. The single source of truth for the CLI surface and the help text. |
| `url.mjs` | URL normalization and the hash used to key everything. |
| `paths.mjs` | Derives every workspace path from `--out` and creates the directories. |
| `links-db.mjs` | The index: appends each update, keeps a small working set in memory, compacts atomically. Migrates version 2, refuses older formats. |
| `headers.mjs` | Flattens response headers and strips credential-bearing ones. |
| `robots.mjs` | Fetches, caches and applies `robots.txt`. Fails closed. |
| `retry.mjs` | Decides what is retryable and how long to wait. |
| `scheduler.mjs` | Host-aware bounded scheduling for the crawl stage. |
| `pool.mjs` | Plain bounded worker pool for the convert stage. |
| `crawl.mjs` | One HTTP request, with timeout and size and type guards. No persistence. |
| `crawl-stage.mjs` | Drives the crawl: robots, scheduling, retries, persistence. |
| `convert-to-markdown.mjs` | HTML to article plus Markdown. |
| `convert-stage.mjs` | Drives the conversion and records each result. |

Dependencies point one way only, from `index` through the stages to the leaves.
No module imports a stage, and `url`, `headers`, `retry`, `scheduler`, `pool`,
`paths`, `links-db`, `robots` and `config` import no local modules at all, which
is what makes them directly testable.

## Development

```sh
npm test          # the whole suite
node --test url.test.mjs                                  # one file
node --test --test-name-pattern "robots" crawl-stage.test.mjs   # one pattern
```

Tests use Node's built-in runner with no test framework. Anything involving HTTP
starts a real server on an ephemeral port rather than mocking `fetch`, so
timeouts, redirects, streaming and rate limiting are exercised as they will
behave in production. `fixtures.mjs` holds the shared helpers; it is named so
Node's runner does not mistake it for a test file.

CI is configured to run the suite on Node 22 and 24, on both Linux and Windows.
Both platforms are covered deliberately: the workspace layout, the timestamped
backup filename and the atomic database replacement all behave differently on
Windows. The workflow has not run yet, since this repository has no remote.

## Dependencies

Four runtime dependencies, each doing something genuinely hard:

| Package | Why |
| ------- | --- |
| `@mozilla/readability` | Article extraction. |
| `jsdom` | The DOM Readability needs. |
| `turndown` | HTML to Markdown. |
| `robots-parser` | `robots.txt` parsing, where subtle errors mean misbehaving. |

Argument parsing, filesystem work, hashing, HTTP and concurrency all use the Node
standard library.

## Limitations

- **No JavaScript rendering.** Pages that build their content client-side will
  extract poorly or not at all. There is no headless browser.
- **No link discovery.** It fetches the URLs you give it and does not follow links
  to find more.
- **No revalidation.** `etag` and `lastModified` are recorded but not yet used to
  re-check whether a page has changed.
- **Bot protection wins.** Hosts behind challenge pages return the challenge, and
  it is recorded as a failure.
- **No `bin` entry point.** Invoke it with `node index.mjs`. Adding
  `"bin": { "buscador-paginas": "index.mjs" }` to `package.json` and running
  `npm link` would give you a `buscador-paginas` command.

## License

ISC.
