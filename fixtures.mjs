// Shared test infrastructure. Deliberately NOT named `test-*.mjs` or `*.test.mjs`
// so Node's default test runner does not treat it as a test file.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";

/**
 * Runs `fn` with a fresh temporary directory, removed afterwards even on failure.
 *
 * @template T
 * @param {(dir: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "buscador-test-"));

  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Runs `fn` with a real HTTP server on an ephemeral port. Using real sockets
 * instead of mocking fetch means the tests exercise timeouts, streaming and
 * redirects the way production will.
 *
 * @template T
 * @param {http.RequestListener} handler
 * @param {(baseUrl: string) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const { port } = server.address();

  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    // Undici keeps connections alive, which would make close() hang.
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

/** Builds an HTML document long enough for Readability to treat it as an article. */
export function readableHtml(title = "Test Article") {
  const paragraph = "Some long paragraph of meaningful content. ".repeat(50);

  return `<html><head><title>${title}</title></head><body>`
    + `<article><h1>${title}</h1><p>${paragraph}</p></article>`
    + `</body></html>`;
}

/**
 * Wraps a request handler so `/robots.txt` is answered explicitly, since the
 * crawler now refuses any host whose robots.txt it cannot read.
 *
 * @param {http.RequestListener} handler handles everything except /robots.txt
 * @param {string} [robotsBody] defaults to permitting everything
 */
export function withRobots(handler, robotsBody = "User-agent: *\n") {
  return (req, res) => {
    if (req.url === "/robots.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(robotsBody);
      return;
    }

    handler(req, res);
  };
}

/** A user agent carrying contact details, as the crawler now requires. */
export const TEST_USER_AGENT = "test-agent/1.0 (+https://example.com/bot)";
