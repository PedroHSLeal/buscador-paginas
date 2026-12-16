# Plan: incremental checkpoint journal for links-db.json

Status: implemented, together with option B of the memory analysis. The
journal became the database itself: `links-db.jsonl` is appended to while the
program runs and compacted at the end of each stage, and only a small working
set (status, plus the base url of pages awaiting conversion) is kept in memory.
Measured on 100,000 urls: 8.9 MB in memory instead of 49.8 MB, and peaks of
about 20 MB instead of 90 MB on load and 130 MB on save. The rest of this
document is the original proposal.

## Problem

Every `--checkpoint-every` results (default 25), both stages serialize the
whole database with `JSON.stringify` and rewrite `links-db.json` through a
temporary file and a rename. The cost grows with the database:

| urls in the database | file size | written per checkpoint |
|---|---|---|
| 1,000 | ~400 KB | 400 KB |
| 50,000 | ~20 MB | 20 MB |
| 100,000 | ~40 MB | 40 MB |

A 100k-url run writes tens of GB in total to record ~40 MB of data, and each
serialization blocks the event loop for hundreds of milliseconds, stalling
every request in flight.

## Design

A journal file beside the database, `links-db.journal.jsonl`, gets one line
appended per change:

```
{"key":"a1b2…","entry":{"url":"https://…","status":"saved",…}}
{"key":"a1b2…","processed":true}
```

- **While running:** `putEntry` and `markProcessed` append one line (~400
  bytes). Constant cost per url, no event-loop stall.
- **On load:** read `links-db.json`, then replay the journal over it. A last
  line that does not parse (cut by a crash mid-write) is ignored.
- **Compaction:** at the end of each stage, and on load when a journal is
  present, write the full database once with the existing atomic
  `saveDatabase`, then truncate the journal.

## Consequences

- The `links-db.json` format does not change; after a normal run it is
  identical to today's.
- During a run `links-db.json` is stale; recent results live in the journal.
  Anything reading the database mid-run must replay the journal.
- A crash loses at most the url being written (today: up to 24). A power
  loss can still drop the last lines the OS had not flushed.
- `--checkpoint-every` loses its purpose: remove it, or keep it as a no-op.
- An older build opening an interrupted workspace ignores the journal and
  re-fetches the urls recorded only there. Nothing is corrupted.
- It does not reduce the database's size in memory.

## Alternative considered

Checkpoint by elapsed time (every 30–60 s): a one-line change, but each
checkpoint still rewrites the whole file and still stalls, and a crash loses
up to a minute of work.
