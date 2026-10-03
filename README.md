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
conversion finished: 2 converted, 0 unreadable, 0 errors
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
| `--checkpoint-every <n>` | `25` | Write the database to disk every N processed items. |
| `--help`, `-h` | — | Show help and exit. |
| `--version` | — | Print the version and exit. |

Every numeric option is validated. It must be written as plain digits, and
`--timeout` and `--per-host-delay` can be at most `2147483647`, the longest delay
Node's timers can hold. An invalid value is a usage error naming the offending
flag, rather than being silently replaced by a default.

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
- **An unreadable `robots.txt` means the host is not crawled.** A `5xx`, a
  `429`, a timeout or an implausibly large file all count as unreadable. Its
  URLs are recorded as `failed` with error `RobotsUnavailable`, and are tried
  again on the next run, since an outage says nothing about what the site
  permits. Any other `4xx`, such as `404`, is different: it means no
  restrictions were published, so crawling proceeds.
- **One request at a time per host**, with at least `--per-host-delay` between
  them, or longer if `robots.txt` specifies a larger `Crawl-delay`.
  `--concurrency` is the total across all hosts, so many hosts make progress in
  parallel while no single host is hit hard.
  A host whose `Crawl-delay` is over 60 seconds is not crawled at all, since
  going faster than asked is not an option; its URLs are recorded as `skipped`.
- **`--user-agent` must carry a contact URL or email.** A crawler nobody can
  reach can only be blocked, not asked to slow down. The tool refuses to start
  without one.
- **Redirects are scheduled like any other request.** Each hop is checked
  against the `robots.txt` of the host it points to and waits for that host's
  rate limit, so redirects cannot reach a host the crawler would otherwise
  refuse or hit harder. Chains longer than 10 hops are recorded as failures.
- **Retries are conservative.** Timeouts, `429`, `5xx` and responses cut off
  partway through the body are retried with exponential backoff and jitter,
  honouring `Retry-After` when the server sends it. A retry never comes sooner
  than the host's own rate limit, `--per-host-delay` or `Crawl-delay`, would
  allow. Any other `4xx` is a settled answer and is never retried.
- **`Retry-After` is never cut short.** A wait of up to 30 seconds is honoured
  by retrying after it. A longer one ends the retries for that URL, which is
  recorded as failed, and holds back the rest of that host's URLs for the
  requested time, up to an hour.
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
  links-db.json                  index of every URL, its status and metadata
  saved/<key>.html               the fetched HTML, re-encoded as UTF-8
  headers/<key>.json             response headers, credential headers removed
  markdowned/<key>.md            the readable article as Markdown
  extracted/<key>.json           the readable article as structured JSON
```

Each page is decoded using the encoding it was sent in: a byte order mark first,
then the `charset` in `Content-Type`, then a `<meta charset>` near the top of the
document, and UTF-8 if none of them name one. The saved HTML is that text written
as UTF-8, so a `<meta charset>` inside it may name the original encoding rather
than the file's.

`extracted/<key>.json` is Readability's output: `title`, `byline`, `dir`, `lang`,
`content`, `textContent`, `length`, `excerpt`, `siteName`, `publishedTime`.

### The database

`links-db.json` is the index. One entry per URL, keyed by its hash:

```json
{
  "version": 2,
  "entries": {
    "2936180835e275dfd91c7ef51e2f3722": {
      "url": "https://en.wikipedia.org/wiki/Web_crawler",
      "sourceUrl": "https://en.wikipedia.org/wiki/Web_crawler",
      "redirectUrl": null,
      "status": "saved",
      "httpStatus": 200,
      "contentType": "text/html; charset=UTF-8",
      "etag": null,
      "lastModified": "Thu, 23 Jul 2026 11:48:07 GMT",
      "fetchedAt": "2026-08-06T19:34:16.659Z",
      "error": null,
      "processed": true,
      "unreadable": false
    }
  }
}
```

| `status` | Meaning |
| -------- | ------- |
| `saved` | Fetched successfully; the HTML is on disk. |
| `failed` | The fetch did not succeed. `error` and `httpStatus` say why. |
| `skipped` | `robots.txt` did not permit the fetch. Nothing went wrong. |

`url` is the normalized form and is the entry's identity. `sourceUrl` is what you
supplied, kept for traceability. Normalization lowercases the scheme and host,
drops the default port and the fragment, and resolves dot segments. A URL
carrying credentials (`https://user:pass@host/`) is reported as unusable, since
it would otherwise be written in plain text to the database. It
deliberately does **not** strip trailing slashes or reorder query parameters,
since both can identify genuinely different pages.

Writes are atomic: the database is written to a temporary file and renamed, so an
interrupted run cannot leave a half-written index. Progress is checkpointed every
`--checkpoint-every` items, so an interrupted long crawl resumes without redoing
everything. If a checkpoint cannot be written, for example because the disk is
full, the run stops with exit code `1` rather than carrying on with work it can no
longer save.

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
The one exception is a URL that failed with `RobotsUnavailable`: nothing was
requested from that host, so the next run tries it again. To retry anything
else, remove its entry from `links-db.json`.

Conversion is not repeated either. A page Readability finds no article in is
marked `"unreadable": true` and is not converted again, since the result would
not change. A conversion that failed for another reason, such as a missing
`saved/` file, is counted under `errors` and is tried again on the next run.

## Older workspaces are not upgraded

There is no migration path. If `links-db.json` is not the current format, the tool
refuses to touch it rather than risk corrupting it:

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
   article and write `markdowned/<key>.md` and `extracted/<key>.json`.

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
| `links-db.mjs` | Loads, queries and atomically saves the index. Refuses unknown formats. |
| `headers.mjs` | Flattens response headers and strips credential-bearing ones. |
| `robots.mjs` | Fetches, caches and applies `robots.txt`. Fails closed. |
| `retry.mjs` | Decides what is retryable and how long to wait. |
| `scheduler.mjs` | Host-aware bounded scheduling for the crawl stage. |
| `pool.mjs` | Plain bounded worker pool for the convert stage. |
| `crawl.mjs` | One HTTP request, with timeout and size and type guards. No persistence. |
| `crawl-stage.mjs` | Drives the crawl: robots, scheduling, retries, persistence, checkpoints. |
| `convert-to-markdown.mjs` | HTML to article plus Markdown. |
| `convert-stage.mjs` | Drives the conversion and checkpoints progress. |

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
Both platforms are covered deliberately: the workspace layout and the atomic
database replacement both behave differently on Windows. The workflow has not run yet, since this repository has no remote.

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
