import { test } from "node:test";
import assert from "node:assert/strict";

import { fetchPage } from "./crawl.mjs";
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

test("fetchPage reports a redirect instead of following it", async () => {
  const requested = [];

  await withServer((req, res) => {
    requested.push(req.url);
    if (req.url === "/final") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<p>final</p>");
      return;
    }
    res.writeHead(302, { location: "/final" });
    res.end();
  }, async (base) => {
    const result = await fetchPage(`${base}/start`, OPTIONS);

    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 302);
    assert.equal(result.location, `${base}/final`);
    assert.equal(result.error.name, "Redirect");
    assert.equal(result.html, null);
  });

  assert.deepEqual(requested, ["/start"], "the redirect target must be left to the caller");
});

test("fetchPage leaves location null when there was no redirect", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<p>x</p>");
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).location, null);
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
      "contentType", "error", "headers", "html", "httpStatus", "location", "ok",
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

test("fetchPage decodes a page in the charset its content-type declares", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=iso-8859-1" });
    res.end(Buffer.from("<p>ação</p>", "latin1"));
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).html, "<p>ação</p>");
  });
});

test("fetchPage falls back to a meta charset when the header has none", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(Buffer.from('<meta charset="windows-1252"><p>coração</p>', "latin1"));
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).html, '<meta charset="windows-1252"><p>coração</p>');
  });
});

test("fetchPage reads the charset from an http-equiv meta tag", async () => {
  await withServer((req, res) => {
    res.writeHead(200, {});
    res.end(Buffer.from(
      '<meta http-equiv="Content-Type" content="text/html; charset=ISO-8859-1"><p>não</p>',
      "latin1",
    ));
  }, async (base) => {
    assert.match((await fetchPage(base, OPTIONS)).html, /<p>não<\/p>/);
  });
});

test("fetchPage prefers the content-type charset over a conflicting meta tag", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(Buffer.from('<meta charset="iso-8859-1"><p>ação</p>', "utf8"));
  }, async (base) => {
    assert.match((await fetchPage(base, OPTIONS)).html, /<p>ação<\/p>/);
  });
});

test("fetchPage ignores an unknown charset label and decodes as utf-8", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=no-such-charset" });
    res.end(Buffer.from("<p>ação</p>", "utf8"));
  }, async (base) => {
    assert.equal((await fetchPage(base, OPTIONS)).html, "<p>ação</p>");
  });
});

test("fetchPage reports a body that times out mid-transfer as incomplete", async () => {
  await withServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.write("<p>start of the page");
    // Never finishes.
  }, async (base) => {
    const result = await fetchPage(base, { ...OPTIONS, timeout: 300 });

    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.error.name, "IncompleteBody");
    assert.match(result.error.message, /TimeoutError/);
  });
});
