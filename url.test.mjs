import { test } from "node:test";
import assert from "node:assert/strict";

import { normalizeUrl, urlKey } from "./url.mjs";

test("normalizeUrl lowercases the scheme and host", () => {
  assert.equal(normalizeUrl("HTTP://Example.COM/a"), "http://example.com/a");
});

test("normalizeUrl drops the default port for each scheme", () => {
  assert.equal(normalizeUrl("http://example.com:80/a"), "http://example.com/a");
  assert.equal(normalizeUrl("https://example.com:443/a"), "https://example.com/a");
});

test("normalizeUrl keeps a non-default port", () => {
  assert.equal(normalizeUrl("http://example.com:8080/a"), "http://example.com:8080/a");
});

test("normalizeUrl refuses a url carrying credentials", () => {
  assert.equal(normalizeUrl("https://user:secret@example.com/a"), null);
  assert.equal(normalizeUrl("https://user@example.com/a"), null);
});

test("normalizeUrl drops the fragment", () => {
  assert.equal(normalizeUrl("https://example.com/a#section"), "https://example.com/a");
});

test("normalizeUrl turns an empty path into /", () => {
  assert.equal(normalizeUrl("https://example.com"), "https://example.com/");
});

test("normalizeUrl preserves a trailing slash on a non-empty path", () => {
  assert.equal(normalizeUrl("https://example.com/a/"), "https://example.com/a/");
  assert.notEqual(normalizeUrl("https://example.com/a/"), normalizeUrl("https://example.com/a"));
});

test("normalizeUrl preserves query parameter order", () => {
  assert.equal(normalizeUrl("https://example.com/a?b=1&a=2"), "https://example.com/a?b=1&a=2");
});

test("normalizeUrl resolves dot segments", () => {
  assert.equal(normalizeUrl("https://example.com/./x/../a"), "https://example.com/a");
});

test("normalizeUrl trims surrounding whitespace", () => {
  assert.equal(normalizeUrl("  https://example.com/a\t"), "https://example.com/a");
});

test("normalizeUrl returns null for non-http schemes", () => {
  assert.equal(normalizeUrl("ftp://example.com/a"), null);
  assert.equal(normalizeUrl("file:///etc/passwd"), null);
  assert.equal(normalizeUrl("javascript:alert(1)"), null);
});

test("normalizeUrl returns null for unusable input", () => {
  assert.equal(normalizeUrl("not a url"), null);
  assert.equal(normalizeUrl(""), null);
  assert.equal(normalizeUrl("   "), null);
  assert.equal(normalizeUrl(undefined), null);
  assert.equal(normalizeUrl(null), null);
  assert.equal(normalizeUrl(42), null);
});

test("urlKey is a stable 32-character lowercase hex string", () => {
  const key = urlKey("https://example.com/a");

  assert.equal(key.length, 32);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(key, urlKey("https://example.com/a"));
});

test("urlKey differs for different urls", () => {
  assert.notEqual(urlKey("https://example.com/a"), urlKey("https://example.com/b"));
});

test("urlKey is safe to use as a filename", () => {
  assert.doesNotMatch(urlKey("https://example.com/a?b=1/2"), /[^0-9a-f]/);
});
