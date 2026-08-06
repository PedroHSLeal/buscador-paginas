import { test } from "node:test";
import assert from "node:assert/strict";

import { headersToObject, sanitizeHeaders, indexedHeaderFields } from "./headers.mjs";

test("headersToObject lowercases keys and flattens a Headers instance", () => {
  const headers = new Headers([["Content-Type", "text/html"], ["ETag", "W/\"a\""]]);

  assert.deepEqual(headersToObject(headers), {
    "content-type": "text/html",
    etag: "W/\"a\"",
  });
});

test("sanitizeHeaders removes set-cookie", () => {
  const result = sanitizeHeaders({
    "content-type": "text/html",
    "set-cookie": "__cf_bm=secrettoken; HttpOnly",
  });

  assert.deepEqual(result, { "content-type": "text/html" });
});

test("sanitizeHeaders removes every credential-bearing header", () => {
  const dirty = {
    "content-type": "text/html",
    "set-cookie": "a=1",
    "set-cookie2": "b=2",
    cookie: "c=3",
    authorization: "Bearer token",
    "proxy-authorization": "Basic abc",
    "www-authenticate": "Basic realm=x",
    "proxy-authenticate": "Basic realm=y",
  };

  assert.deepEqual(sanitizeHeaders(dirty), { "content-type": "text/html" });
});

test("sanitizeHeaders is case-insensitive about header names", () => {
  const result = sanitizeHeaders({ "Set-Cookie": "a=1", "Content-Type": "text/html" });

  assert.deepEqual(result, { "content-type": "text/html" });
});

test("sanitizeHeaders does not mutate its input", () => {
  const input = { "set-cookie": "a=1" };

  sanitizeHeaders(input);

  assert.deepEqual(input, { "set-cookie": "a=1" });
});

test("sanitizeHeaders tolerates missing input", () => {
  assert.deepEqual(sanitizeHeaders(undefined), {});
  assert.deepEqual(sanitizeHeaders(null), {});
});

test("indexedHeaderFields lifts the fields the database index keeps", () => {
  const fields = indexedHeaderFields({
    "content-type": "text/html; charset=utf-8",
    etag: "W/\"abc\"",
    "last-modified": "Tue, 22 Jul 2025 18:25:59 GMT",
    server: "cloudflare",
  });

  assert.deepEqual(fields, {
    contentType: "text/html; charset=utf-8",
    etag: "W/\"abc\"",
    lastModified: "Tue, 22 Jul 2025 18:25:59 GMT",
  });
});

test("indexedHeaderFields yields nulls when the headers are absent", () => {
  assert.deepEqual(indexedHeaderFields({}), {
    contentType: null,
    etag: null,
    lastModified: null,
  });
  assert.deepEqual(indexedHeaderFields(undefined), {
    contentType: null,
    etag: null,
    lastModified: null,
  });
});
