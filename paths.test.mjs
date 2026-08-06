import { test } from "node:test";
import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { workspacePaths, ensureWorkspace } from "./paths.mjs";
import { withTempDir } from "./fixtures.mjs";

test("workspacePaths derives every location from the workspace root", () => {
  const paths = workspacePaths("/tmp/ws");

  assert.equal(paths.root, join("/tmp/ws"));
  assert.equal(paths.db, join("/tmp/ws", "links-db.json"));
  assert.equal(paths.saved, join("/tmp/ws", "saved"));
  assert.equal(paths.headers, join("/tmp/ws", "headers"));
  assert.equal(paths.markdowned, join("/tmp/ws", "markdowned"));
  assert.equal(paths.extracted, join("/tmp/ws", "extracted"));
});

test("workspacePaths builds per-key artifact paths", () => {
  const paths = workspacePaths("/tmp/ws");

  assert.equal(paths.savedFile("abc"), join("/tmp/ws", "saved", "abc.html"));
  assert.equal(paths.headersFile("abc"), join("/tmp/ws", "headers", "abc.json"));
  assert.equal(paths.markdownFile("abc"), join("/tmp/ws", "markdowned", "abc.md"));
  assert.equal(paths.extractedFile("abc"), join("/tmp/ws", "extracted", "abc.json"));
});

test("backupFile embeds a filesystem-safe timestamp", () => {
  const paths = workspacePaths("/tmp/ws");
  const backup = paths.backupFile(new Date("2026-08-06T16:22:38.000Z"));

  assert.equal(backup, join("/tmp/ws", "links-db.backup-2026-08-06T16-22-38-000Z.json"));
  assert.doesNotMatch(backup.replace(/^[A-Za-z]:/, ""), /:/);
});

test("ensureWorkspace creates every directory", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));

    await ensureWorkspace(paths);

    for (const key of ["root", "saved", "headers", "markdowned", "extracted"]) {
      const info = await stat(paths[key]);
      assert.ok(info.isDirectory(), `${key} must be a directory`);
    }
  });
});

test("ensureWorkspace is idempotent and preserves existing files", async () => {
  await withTempDir(async (dir) => {
    const paths = workspacePaths(join(dir, "ws"));
    await ensureWorkspace(paths);
    await writeFile(paths.savedFile("keep"), "<p>keep</p>");

    await ensureWorkspace(paths);

    const info = await stat(paths.savedFile("keep"));
    assert.ok(info.isFile());
  });
});
