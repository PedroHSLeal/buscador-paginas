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

test("convertToMarkdown stays silent on malformed css instead of dumping stack traces", async () => {
  // Real pages routinely carry css jsdom cannot parse. Left unconfigured, jsdom
  // forwards each failure to console.error with a full stack trace, which across
  // thousands of pages buries the errors that actually matter.
  const html = `<html><head><style>.a { color: red; } @@@ { }</style></head>`
    + `<body><article><p>${"Readable sentence for the extractor. ".repeat(40)}</p></article></body></html>`;

  const original = { error: console.error, warn: console.warn, log: console.log };
  const captured = [];
  console.error = (...args) => captured.push(args.join(" "));
  console.warn = (...args) => captured.push(args.join(" "));
  console.log = (...args) => captured.push(args.join(" "));

  try {
    await convertToMarkdown(html, "https://example.com/a");
  } finally {
    Object.assign(console, original);
  }

  assert.deepEqual(captured, [], `expected no console output, got: ${captured.join("\n")}`);
});
