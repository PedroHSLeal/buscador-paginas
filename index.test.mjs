import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { loadDatabase } from "./links-db.mjs";
import { workspacePaths } from "./paths.mjs";
import { urlKey } from "./url.mjs";
import { withTempDir, withServer, readableHtml } from "./fixtures.mjs";

const run = promisify(execFile);
const ENTRY = new URL("./index.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

/** Runs the CLI, resolving with { code, stdout, stderr } instead of throwing. */
async function cli(args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [ENTRY, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

test("--help prints usage and exits 0", async () => {
  const { code, stdout } = await cli(["--help"]);

  assert.equal(code, 0);
  assert.match(stdout, /USAGE/);
  assert.match(stdout, /--concurrency/);
});

test("--version prints the version and exits 0", async () => {
  const { code, stdout } = await cli(["--version"]);

  assert.equal(code, 0);
  assert.match(stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test("a missing --file is a usage error on stderr with exit code 2", async () => {
  const { code, stderr } = await cli([]);

  assert.equal(code, 2);
  assert.match(stderr, /--file/);
});

test("an unknown flag is a usage error with exit code 2", async () => {
  const { code, stderr } = await cli(["--file", "x.txt", "--bogus"]);

  assert.equal(code, 2);
  assert.match(stderr, /bogus/);
});

test("an invalid concurrency is a usage error naming the flag", async () => {
  const { code, stderr } = await cli(["--file", "x.txt", "--concurrency", "0"]);

  assert.equal(code, 2);
  assert.match(stderr, /--concurrency/);
});

test("a usage error prints help so the user is not left guessing", async () => {
  const { stderr } = await cli(["--concurrency", "-1", "--file", "x.txt"]);

  assert.match(stderr, /USAGE/);
});

test("a missing url list exits 1 with a clean message and no stack trace", async () => {
  await withTempDir(async (dir) => {
    const { code, stderr } = await cli([
      "--file", join(dir, "nope.txt"),
      "--out", join(dir, "ws"),
    ]);

    assert.equal(code, 1);
    assert.match(stderr, /nope\.txt/);
    assert.ok(!stderr.includes("at async"), `expected no stack trace, got: ${stderr}`);
  });
});

test("crawl creates the workspace and runs both stages end to end", async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, "ws");

    await withServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readableHtml("End To End"));
    }, async (base) => {
      const listFile = join(dir, "urls.txt");
      await writeFile(listFile, `${base}/a\n${base}/b\n`);

      const { code, stdout } = await cli([
        "--file", listFile,
        "--out", out,
        "--concurrency", "2",
        "--user-agent", "e2e-test/1.0",
      ]);

      assert.equal(code, 0, `expected success, got: ${stdout}`);

      const paths = workspacePaths(out);
      const db = await loadDatabase(paths.db);
      const keyA = urlKey(`${base}/a`);

      assert.equal(Object.keys(db.entries).length, 2);
      assert.equal(db.entries[keyA].status, "saved");
      assert.equal(db.entries[keyA].processed, true);

      assert.match(await readFile(paths.savedFile(keyA), "utf8"), /End To End/);
      assert.match(await readFile(paths.markdownFile(keyA), "utf8"), /meaningful content/);
      assert.ok(JSON.parse(await readFile(paths.extractedFile(keyA), "utf8")).title);
    });
  });
});

test("crawl is idempotent: a second run over the same list adds no files", async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, "ws");

    await withServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(readableHtml("Idempotent"));
    }, async (base) => {
      const listFile = join(dir, "urls.txt");
      await writeFile(listFile, `${base}/a\n`);
      const args = ["--file", listFile, "--out", out];

      await cli(args);
      const paths = workspacePaths(out);
      const first = await readdir(paths.saved);

      const { code, stdout } = await cli(args);

      assert.equal(code, 0);
      assert.deepEqual(await readdir(paths.saved), first);
      assert.match(stdout, /0 new/i);
    });
  });
});

test("crawl reports urls that could not be used", async () => {
  await withTempDir(async (dir) => {
    const listFile = join(dir, "urls.txt");
    await writeFile(listFile, "not a url\nftp://example.com/x\n");

    const { code, stdout } = await cli(["--file", listFile, "--out", join(dir, "ws")]);

    assert.equal(code, 0);
    assert.match(stdout, /2 unusable/i);
  });
});

test("crawl refuses a version 1 database and points at the migrate command", async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, "ws");
    const paths = workspacePaths(out);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(paths.root, { recursive: true });
    await writeFile(paths.db, JSON.stringify({ saved: {}, failed: [] }));

    const listFile = join(dir, "urls.txt");
    await writeFile(listFile, "https://example.com/a\n");

    const { code, stderr } = await cli(["--file", listFile, "--out", out]);

    assert.equal(code, 1);
    assert.match(stderr, /migrate/);
  });
});

test("migrate --dry-run reports without modifying the workspace", async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, "ws");
    const paths = workspacePaths(out);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(paths.saved, { recursive: true });
    await writeFile(paths.db, JSON.stringify({
      saved: { "uuid-1": { sourceUrl: "https://example.com/a" } },
      failed: [],
    }));
    await writeFile(join(paths.saved, "uuid-1.html"), "<p>a</p>");
    const before = await readFile(paths.db, "utf8");

    const { code, stdout } = await cli(["migrate", "--out", out, "--dry-run"]);

    assert.equal(code, 0);
    assert.match(stdout, /dry run/i);
    assert.equal(await readFile(paths.db, "utf8"), before);
  });
});

test("migrate upgrades the workspace and a following crawl works", async () => {
  await withTempDir(async (dir) => {
    const out = join(dir, "ws");
    const paths = workspacePaths(out);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(paths.saved, { recursive: true });
    await writeFile(paths.db, JSON.stringify({
      saved: { "uuid-1": { sourceUrl: "https://example.com/a", processed: true } },
      failed: ["https://example.com/b"],
    }));
    await writeFile(join(paths.saved, "uuid-1.html"), "<p>a</p>");

    const migrated = await cli(["migrate", "--out", out]);
    assert.equal(migrated.code, 0, migrated.stderr);
    assert.match(migrated.stdout, /delete/i);

    const db = await loadDatabase(paths.db);
    assert.equal(db.version, 2);
    assert.equal(Object.keys(db.entries).length, 2);

    const listFile = join(dir, "urls.txt");
    await writeFile(listFile, "https://example.com/a\n");
    const crawled = await cli(["--file", listFile, "--out", out]);

    assert.equal(crawled.code, 0);
    assert.match(crawled.stdout, /0 new/i);
  });
});
