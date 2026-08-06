import { test } from "node:test";
import assert from "node:assert/strict";

import { convertToMarkdown } from "./convert-to-markdown.mjs";

test("convertToMarkdown returns { processed: false } when conversion fails", async () => {
  const result = await convertToMarkdown("<p>hi</p>", "not-a-valid-url");

  assert.equal(result.processed, false);
});

test("convertToMarkdown extracts article and markdown from a readable page", async () => {
  const paragraph = "Some long paragraph of meaningful content. ".repeat(50);
  const html = `<html><head><title>My Article</title></head><body><article><h1>Title</h1><p>${paragraph}</p></article></body></html>`;

  const result = await convertToMarkdown(html, "https://example.com/a");

  assert.equal(result.processed, true);
  assert.ok(result.article);
  assert.ok(result.markdown.includes("Some long paragraph of meaningful content"));
});

test("convertToMarkdown does not retain jsdom internals in its result", async () => {
  const result = await convertToMarkdown("<html><body><p>x</p></body></html>", "https://example.com/");

  assert.deepEqual(Object.keys(result).sort(), ["article", "markdown", "processed"]);
});
