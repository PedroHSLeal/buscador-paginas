import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { parseConfig, helpText, versionText, UsageError, OPTION_KEYS } from "./config.mjs";

test("parseConfig defaults to the crawl command", () => {
  const config = parseConfig(["--file", "urls.txt"]);

  assert.equal(config.command, "crawl");
});

test("parseConfig accepts an explicit command positional", () => {
  assert.equal(parseConfig(["crawl", "--file", "urls.txt"]).command, "crawl");
  assert.equal(parseConfig(["migrate"]).command, "migrate");
});

test("parseConfig rejects an unknown command", () => {
  assert.throws(() => parseConfig(["frobnicate"]), UsageError);
  assert.throws(() => parseConfig(["frobnicate"]), /frobnicate/);
});

test("parseConfig rejects more than one positional", () => {
  assert.throws(() => parseConfig(["crawl", "migrate"]), UsageError);
});

test("parseConfig applies documented defaults", () => {
  const config = parseConfig(["--file", "urls.txt"]);

  assert.equal(config.out, resolve("pages"));
  assert.equal(config.concurrency, 8);
  assert.equal(config.timeout, 30000);
  assert.equal(config.maxBytes, 10485760);
  assert.equal(config.checkpointEvery, 25);
  assert.equal(config.dryRun, false);
  assert.match(config.userAgent, /^buscador-paginas\/\d+\.\d+\.\d+$/);
});

test("parseConfig resolves file and out against the current directory", () => {
  const config = parseConfig(["--file", "lists/urls.txt", "--out", "workspace"]);

  assert.equal(config.file, resolve("lists/urls.txt"));
  assert.equal(config.out, resolve("workspace"));
});

test("parseConfig reads every numeric option", () => {
  const config = parseConfig([
    "--file", "urls.txt",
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
  assert.throws(() => parseConfig(["--file", "u.txt", "--concurrency", "abc"]), UsageError);
  assert.throws(() => parseConfig(["--file", "u.txt", "--concurrency", "abc"]), /--concurrency/);
});

test("parseConfig rejects zero and negative values for numeric options", () => {
  for (const flag of ["--concurrency", "--timeout", "--max-bytes", "--checkpoint-every"]) {
    for (const value of ["0", "-5"]) {
      assert.throws(
        () => parseConfig(["--file", "u.txt", flag, value]),
        UsageError,
        `${flag} ${value} must be rejected`,
      );
      assert.throws(
        () => parseConfig(["--file", "u.txt", flag, value]),
        new RegExp(flag),
        `${flag} ${value} must name the flag`,
      );
    }
  }
});

test("parseConfig rejects a fractional value for a numeric option", () => {
  assert.throws(() => parseConfig(["--file", "u.txt", "--concurrency", "2.5"]), /--concurrency/);
});

test("parseConfig rejects an unknown flag", () => {
  assert.throws(() => parseConfig(["--file", "u.txt", "--nope"]), UsageError);
  assert.throws(() => parseConfig(["--file", "u.txt", "--nope"]), /--nope/);
});

test("parseConfig requires --file for crawl", () => {
  assert.throws(() => parseConfig([]), UsageError);
  assert.throws(() => parseConfig([]), /--file/);
});

test("parseConfig does not require --file for migrate", () => {
  assert.doesNotThrow(() => parseConfig(["migrate"]));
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

test("parseConfig reads --dry-run", () => {
  assert.equal(parseConfig(["migrate", "--dry-run"]).dryRun, true);
});

test("helpText documents every option the parser accepts", () => {
  const help = helpText();

  for (const key of OPTION_KEYS) {
    assert.ok(help.includes(`--${key}`), `helpText must document --${key}`);
  }
});

test("helpText documents both commands and where artifacts are written", () => {
  const help = helpText();

  assert.match(help, /crawl/);
  assert.match(help, /migrate/);
  assert.match(help, /saved/);
  assert.match(help, /markdowned/);
  assert.match(help, /extracted/);
});

test("helpText advises a contact address in the user agent", () => {
  assert.match(helpText(), /contact/i);
});

test("helpText states that robots.txt and rate limiting are not implemented", () => {
  const help = helpText();

  assert.match(help, /robots\.txt/);
  assert.match(help, /not.*implement/i);
});

test("versionText is the package version", () => {
  assert.match(versionText(), /^\d+\.\d+\.\d+$/);
});

test("UsageError carries exit code 2", () => {
  assert.equal(new UsageError("x").exitCode, 2);
});
