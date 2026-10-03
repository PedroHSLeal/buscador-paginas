import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { parseConfig, helpText, versionText, UsageError, OPTION_KEYS } from "./config.mjs";

const UA = "test/1.0 (+https://example.com/bot)";

test("parseConfig defaults to the crawl command", () => {
  const config = parseConfig(["--file", "urls.txt", "--user-agent", UA]);

  assert.equal(config.command, "crawl");
});

test("parseConfig accepts an explicit command positional", () => {
  assert.equal(parseConfig(["crawl", "--file", "urls.txt", "--user-agent", UA]).command, "crawl");
});


test("parseConfig rejects an unknown command", () => {
  assert.throws(() => parseConfig(["frobnicate"]), UsageError);
  assert.throws(() => parseConfig(["frobnicate"]), /frobnicate/);
});

test("parseConfig rejects more than one positional", () => {
  assert.throws(() => parseConfig(["crawl", "crawl"]), UsageError);
});

test("parseConfig applies documented defaults", () => {
  const config = parseConfig(["--file", "urls.txt", "--user-agent", UA]);

  assert.equal(config.out, resolve("pages"));
  assert.equal(config.concurrency, 8);
  assert.equal(config.timeout, 30000);
  assert.equal(config.maxBytes, 10485760);
  assert.equal(config.checkpointEvery, 25);
  assert.equal(config.perHostDelay, 1000);
  assert.equal(config.maxRetries, 3);
});


test("parseConfig resolves file and out against the current directory", () => {
  const config = parseConfig(["--file", "lists/urls.txt", "--out", "workspace", "--user-agent", UA]);

  assert.equal(config.file, resolve("lists/urls.txt"));
  assert.equal(config.out, resolve("workspace"));
});

test("parseConfig reads every numeric option", () => {
  const config = parseConfig([
    "--file", "urls.txt",
    "--user-agent", UA,
    "--concurrency", "3",

    "--timeout", "5000",
    "--max-bytes", "1024",
    "--checkpoint-every", "7",
  ]);

  assert.equal(config.concurrency, 3);
  assert.equal(config.timeout, 5000);
  assert.equal(config.maxBytes, 1024);
  assert.equal(config.checkpointEvery, 7);
});

test("parseConfig rejects a non-numeric value for a numeric option", () => {
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", UA, "--concurrency", "abc"]), UsageError);
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", UA, "--concurrency", "abc"]), /--concurrency/);
});

test("parseConfig rejects zero and negative values for numeric options", () => {
  for (const flag of ["--concurrency", "--timeout", "--max-bytes", "--checkpoint-every"]) {
    for (const value of ["0", "-5"]) {
      assert.throws(
        () => parseConfig(["--file", "u.txt", "--user-agent", UA, flag, value]),
        UsageError,
        `${flag} ${value} must be rejected`,
      );
      assert.throws(
        () => parseConfig(["--file", "u.txt", "--user-agent", UA, flag, value]),
        new RegExp(flag),
        `${flag} ${value} must name the flag`,
      );
    }
  }
});

test("parseConfig rejects a fractional value for a numeric option", () => {
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", UA, "--concurrency", "2.5"]), /--concurrency/);
});

test("parseConfig rejects numbers written as anything but plain digits", () => {
  for (const value of ["1e3", "0x10", " 8", "+8", ""]) {
    assert.throws(
      () => parseConfig(["--file", "u.txt", "--user-agent", UA, "--concurrency", value]),
      /--concurrency/,
      `${JSON.stringify(value)} must be rejected`,
    );
  }
});

test("parseConfig rejects a timer value Node cannot hold", () => {
  for (const flag of ["--timeout", "--per-host-delay"]) {
    assert.throws(
      () => parseConfig(["--file", "u.txt", "--user-agent", UA, flag, "10000000000"]),
      new RegExp(`${flag}.*2147483647`),
    );
    assert.doesNotThrow(() => parseConfig(["--file", "u.txt", "--user-agent", UA, flag, "2147483647"]));
  }
});

test("parseConfig answers --help and --version despite an invalid numeric option", () => {
  for (const flag of ["--help", "--version"]) {
    const config = parseConfig([flag, "--concurrency", "x"]);

    assert.equal(config[flag.slice(2)], true);
    assert.equal(config.concurrency, 8);
  }
});

test("parseConfig rejects an unknown flag", () => {
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", UA, "--nope"]), UsageError);
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", UA, "--nope"]), /--nope/);
});

test("parseConfig requires --file for crawl", () => {
  assert.throws(() => parseConfig([]), UsageError);
  assert.throws(() => parseConfig([]), /--file/);
});


test("parseConfig does not require --file when help or version is requested", () => {
  assert.equal(parseConfig(["--help"]).help, true);
  assert.equal(parseConfig(["--version"]).version, true);
  assert.equal(parseConfig(["-h"]).help, true);
});

test("parseConfig accepts an explicit user agent", () => {
  const config = parseConfig(["--file", "u.txt", "--user-agent", "mybot/1.0 (+me@example.com)"]);

  assert.equal(config.userAgent, "mybot/1.0 (+me@example.com)");
});


test("parseConfig rejects a user agent with no contact address", () => {
  // A crawler that cannot be contacted is not well behaved, so the default
  // product-only user agent is no longer sufficient to start a crawl.
  assert.throws(() => parseConfig(["--file", "u.txt"]), UsageError);
  assert.throws(() => parseConfig(["--file", "u.txt"]), /--user-agent/);
  assert.throws(() => parseConfig(["--file", "u.txt", "--user-agent", "mybot/1.0"]), /contact/i);
});

test("parseConfig accepts a user agent carrying a url", () => {
  const config = parseConfig([
    "--file", "u.txt",
    "--user-agent", "mybot/1.0 (+https://example.com/bot)",
  ]);

  assert.equal(config.userAgent, "mybot/1.0 (+https://example.com/bot)");
});

test("parseConfig accepts a user agent carrying an email address", () => {
  assert.doesNotThrow(
    () => parseConfig(["--file", "u.txt", "--user-agent", "mybot/1.0 (me@example.com)"]),
  );
});

test("parseConfig does not demand a contact address for help or version", () => {
  assert.doesNotThrow(() => parseConfig(["--help"]));
  assert.doesNotThrow(() => parseConfig(["--version"]));
});

test("parseConfig defaults the per-host delay to one second", () => {
  assert.equal(parseConfig(["--file", "u.txt", "--user-agent", UA]).perHostDelay, 1000);
});

test("parseConfig reads an explicit per-host delay", () => {
  const config = parseConfig(["--file", "u.txt", "--user-agent", UA, "--per-host-delay", "250"]);

  assert.equal(config.perHostDelay, 250);
});

test("parseConfig allows a zero per-host delay but rejects a negative one", () => {
  assert.equal(
    parseConfig(["--file", "u.txt", "--user-agent", UA, "--per-host-delay", "0"]).perHostDelay,
    0,
  );
  assert.throws(
    () => parseConfig(["--file", "u.txt", "--user-agent", UA, "--per-host-delay", "-1"]),
    /--per-host-delay/,
  );
});

test("parseConfig defaults max retries to three", () => {
  assert.equal(parseConfig(["--file", "u.txt", "--user-agent", UA]).maxRetries, 3);
});

test("parseConfig allows disabling retries entirely", () => {
  const config = parseConfig(["--file", "u.txt", "--user-agent", UA, "--max-retries", "0"]);

  assert.equal(config.maxRetries, 0);
});

test("helpText documents robots.txt compliance and the per-host limit", () => {
  const help = helpText();

  assert.match(help, /robots\.txt/);
  assert.match(help, /one request at a time per host/i);
});

test("helpText documents every option the parser accepts", () => {
  const help = helpText();

  for (const key of OPTION_KEYS) {
    assert.ok(help.includes(`--${key}`), `helpText must document --${key}`);
  }
});

test("helpText documents what the tool does and where artifacts are written", () => {
  const help = helpText();

  assert.match(help, /Fetches every URL/);
  assert.match(help, /saved/);

  assert.match(help, /markdowned/);
  assert.match(help, /extracted/);
});

test("helpText advises a contact address in the user agent", () => {
  assert.match(helpText(), /contact/i);
});

test("helpText states that an unreachable robots.txt means the host is not crawled", () => {
  const help = helpText();

  assert.match(help, /robots\.txt cannot be fetched, that host is not crawled/);
  assert.match(help, /tried again on the next run/i);
});

test("versionText is the package version", () => {
  assert.match(versionText(), /^\d+\.\d+\.\d+$/);
});

test("UsageError carries exit code 2", () => {
  assert.equal(new UsageError("x").exitCode, 2);
});
