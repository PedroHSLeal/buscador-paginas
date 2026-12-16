import { test } from "node:test";
import assert from "node:assert/strict";

import { sanitizeHeaders, indexedHeaderFields } from "./headers.mjs";

test("sanitizeHeaders flattens a Headers instance with lowercased names", () => {
  const headers = new Headers([["Content-Type", "text/html"], ["ETag", "W/\"a\""], ["Set-Cookie", "a=1"]]);

  assert.deepEqual(sanitizeHeaders(headers), {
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

test("sanitizeHeaders removes vendor-prefixed cookie headers that carry real cookie data", () => {
  // Observed in the wild: a middleware header forwarding the request cookie under
  // a non-standard name, so an exact-name denylist lets the value through.
  const result = sanitizeHeaders({
    "content-type": "text/html",
    "x-middleware-request-cookie": "cursor_anonymous_id=d2a564fc-b9a4-4c56-9",
    "x-original-set-cookie": "sid=leak",
    "worker-missing-cookies": "1",
  });

  assert.deepEqual(result, { "content-type": "text/html" });
});

test("sanitizeHeaders removes vendor-prefixed authorization headers", () => {
  const result = sanitizeHeaders({
    "content-type": "text/html",
    "x-rebelmouse-authorization": "disabled",
    "x-amz-authorization": "AWS4-HMAC-SHA256 Credential=SECRET",
  });

  assert.deepEqual(result, { "content-type": "text/html" });
});

test("sanitizeHeaders keeps headers that merely mention cookies in their value", () => {
  const result = sanitizeHeaders({
    "access-control-expose-headers": "x-dd-b, x-set-cookie",
    vary: "Cookie",
  });

  assert.deepEqual(result, {
    "access-control-expose-headers": "x-dd-b, x-set-cookie",
    vary: "Cookie",
  });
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
