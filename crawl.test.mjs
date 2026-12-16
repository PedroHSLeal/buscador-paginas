import { test } from "node:test";
import assert from "node:assert/strict";

import { decodeHtml, fetchPage } from "./crawl.mjs";
import { withServer } from "./fixtures.mjs";

const OPTIONS = { timeout: 2000, maxBytes: 4096, userAgent: "test-agent/1.0" };

test("fetchPage returns the html for a successful html response", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: 'W/"abc"' });
    res.end("<p>hello</p>");
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, true);
    assert.equal(result.html, "<p>hello</p>");
    assert.equal(result.httpStatus, 200);
    assert.equal(result.contentType, "text/html; charset=utf-8");
    assert.equal(result.error, null);
  });
});

test("fetchPage sends the configured user agent", async () => {
  let seen;

  await withServer((req, res) => {
    seen = req.headers["user-agent"];
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<p>x</p>");
  }, async (base) => {
    await fetchPage(base, OPTIONS);
  });

  assert.equal(seen, "test-agent/1.0");
});

test("fetchPage records response headers with credentials removed", async () => {
  await withServer((req, res) => {
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "session=secret; HttpOnly",
      server: "test-server",
    });
    res.end("<p>x</p>");
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.headers.server, "test-server");
    assert.ok(!("set-cookie" in result.headers), "set-cookie must never be retained");
    assert.ok(!JSON.stringify(result.headers).includes("secret"));
  });
});

test("fetchPage reports an http error status without treating it as success", async () => {
  await withServer((req, res) => {
    res.writeHead(404, { "content-type": "text/html" });
    res.end("<p>gone</p>");
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 404);
    assert.equal(result.error.name, "HttpError");
    assert.equal(result.html, null);
  });
});

test("fetchPage times out instead of pinning a worker forever", async () => {
  await withServer((req, res) => {
    // Never responds.
  }, async (base) => {
    const started = Date.now();
    const result = await fetchPage(base, { ...OPTIONS, timeout: 300 });

    assert.equal(result.ok, false);
    assert.equal(result.error.name, "TimeoutError");
    assert.ok(Date.now() - started < 2000, "must abort at the timeout, not hang");
  });
});

test("fetchPage rejects a non-html content type before reading the body", async () => {
  let bytesSent = 0;

  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "application/pdf" });
    const body = "%PDF-".repeat(1000);
    bytesSent = body.length;
    res.end(body);
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, false);
    assert.equal(result.error.name, "UnsupportedContentType");
    assert.match(result.error.message, /application\/pdf/);
    assert.equal(result.html, null);
  });

  assert.ok(bytesSent > 0);
});

test("fetchPage accepts application/xhtml+xml", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "application/xhtml+xml" });
    res.end("<p>x</p>");
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).ok, true);
  });
});

test("fetchPage accepts a response with no content type", async () => {
  await withServer((req, res) => {
    res.writeHead(200, {});
    res.end("<p>x</p>");
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, true, "a missing content-type must not drop the page");
  });
});

test("fetchPage rejects a body larger than maxBytes when content-length declares it", async () => {
  const body = "x".repeat(9000);

  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "content-length": String(body.length) });
    res.end(body);
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, false);
    assert.equal(result.error.name, "ResponseTooLarge");
    assert.equal(result.html, null);
  });
});

test("fetchPage rejects an oversized chunked body with no content-length", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    let sent = 0;
    const timer = setInterval(() => {
      res.write("x".repeat(1024));
      if ((sent += 1024) > 20480) {
        clearInterval(timer);
        res.end();
      }
    }, 1);
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, false);
    assert.equal(result.error.name, "ResponseTooLarge");
  });
});

test("fetchPage accepts a body exactly at the limit", async () => {
  const body = "x".repeat(4096);

  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "content-length": String(body.length) });
    res.end(body);
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.ok, true);
    assert.equal(result.html.length, 4096);
  });
});

test("fetchPage records the redirect target", async () => {
  await withServer((req, res) => {
    if (req.url === "/final") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>final</p>");
      return;
    }
    res.writeHead(302, { location: "/final" });
    res.end();
  }, async (base) => {
    const result = await fetchPage(`${base}/start`, OPTIONS);

    assert.equal(result.ok, true);
    assert.equal(result.redirectUrl, `${base}/final`);
    assert.equal(result.html, "<p>final</p>");
  });
});

test("fetchPage leaves redirectUrl null when there was no redirect", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<p>x</p>");
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).redirectUrl, null);
  });
});

test("fetchPage captures a network error instead of discarding it", async () => {
  const result = await fetchPage("http://127.0.0.1:1/nothing", OPTIONS);

  assert.equal(result.ok, false);
  assert.ok(result.error, "the error must be recorded, not swallowed");
  assert.ok(result.error.name);
  assert.ok(result.error.message);
  assert.equal(result.httpStatus, null);
});

test("fetchPage always returns the same set of fields", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<p>x</p>");
  }, async (base) => {
    const success = await fetchPage(base, OPTIONS);
    const failure = await fetchPage("http://127.0.0.1:1/nothing", OPTIONS);

    assert.deepEqual(Object.keys(success).sort(), Object.keys(failure).sort());
    assert.deepEqual(Object.keys(success).sort(), [
      "contentType", "error", "headers", "html", "httpStatus", "ok", "redirectUrl",
    ]);
  });
});

test("fetchPage decodes multi-byte characters split across chunks", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const bytes = Buffer.from("<p>café — ação</p>", "utf8");
    res.write(bytes.subarray(0, 6));
    res.write(bytes.subarray(6));
    res.end();
  }, async (base) => {
    const result = await fetchPage(base, OPTIONS);

    assert.equal(result.html, "<p>café — ação</p>");
  });
});

test("fetchPage decodes a latin-1 page using the content-type charset", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=ISO-8859-1" });
    res.end(Buffer.from("<p>Ação, coração e pão</p>", "latin1"));
  }, async (baseUrl) => {
    const result = await fetchPage(baseUrl, { userAgent: "test" });

    assert.equal(result.html, "<p>Ação, coração e pão</p>");
  });
});

test("fetchPage keeps multi-byte utf-8 characters split across chunks", async () => {
  const text = "<p>ç</p>".repeat(5000);
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const bytes = Buffer.from(text);
    // Split inside a two-byte character.
    res.write(bytes.subarray(0, 4));
    res.end(bytes.subarray(4));
  }, async (baseUrl) => {
    const result = await fetchPage(baseUrl, { userAgent: "test" });

    assert.equal(result.html, text);
  });
});

test("decodeHtml prefers the byte order mark over every declaration", () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<p>é</p>")]);

  assert.equal(decodeHtml(bytes, "text/html; charset=windows-1252"), "<p>é</p>");
});

test("decodeHtml reads a meta charset when the header has none", () => {
  const bytes = Buffer.from(`<html><head><meta charset="windows-1252"></head><body>Opção</body></html>`, "latin1");

  assert.match(decodeHtml(bytes, "text/html"), /Opção/);
});

test("decodeHtml reads the http-equiv form of the meta declaration", () => {
  const bytes = Buffer.from(`<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>pão</p>`, "latin1");

  assert.match(decodeHtml(bytes, null), /pão/);
});

test("decodeHtml ignores an unknown label and falls through to the next source", () => {
  const bytes = Buffer.from(`<meta charset="windows-1252"><p>Opção</p>`, "latin1");

  assert.match(decodeHtml(bytes, "text/html; charset=nonsense"), /Opção/);
});

test("decodeHtml treats an in-document utf-16 label as utf-8", () => {
  const bytes = Buffer.from(`<meta charset="utf-16"><p>ação</p>`);

  assert.match(decodeHtml(bytes, null), /ação/);
});

test("decodeHtml reads undeclared invalid utf-8 as windows-1252", () => {
  assert.equal(decodeHtml(Buffer.from("<p>coração</p>", "latin1"), "text/html"), "<p>coração</p>");
  assert.equal(decodeHtml(Buffer.from("<p>coração</p>"), "text/html"), "<p>coração</p>");
});

test("fetchPage reads a chunked body larger than its initial buffer", async () => {
  const text = `<p>${"conteúdo ".repeat(30_000)}</p>`;
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += 7_000) res.write(bytes.subarray(i, i + 7_000));
    res.end();
  }, async (baseUrl) => {
    const result = await fetchPage(baseUrl, { userAgent: "test", maxBytes: 1_000_000 });

    assert.equal(result.html, text);
  });
});
