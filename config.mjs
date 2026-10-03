import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const COMMANDS = new Set(["crawl"]);

/**
 * The longest delay Node's timers can hold. A larger value does not wait
 * longer: Node clamps it to 1ms, so a huge --timeout would abort every request
 * at once.
 */
const TIMER_MAX = 2 ** 31 - 1;
const DEFAULT_COMMAND = "crawl";

/**
 * Single source of truth for the CLI surface. `helpText` is generated from this,
 * and a test asserts every key here appears in the help output, so an option
 * cannot be added without being documented.
 */
const OPTIONS = {
  file: {
    type: "string",
    describe: "File containing one URL per line. Required.",
    placeholder: "<path>",
  },
  out: {
    type: "string",
    default: "pages",
    describe: "Workspace directory for the database and all artifacts.",
    placeholder: "<dir>",
  },
  concurrency: {
    type: "string",
    default: "8",
    numeric: true,
    describe: "Maximum requests in flight.",
    placeholder: "<n>",
  },
  timeout: {
    type: "string",
    default: "30000",
    numeric: true,
    max: TIMER_MAX,
    describe: "Per-request timeout in milliseconds.",
    placeholder: "<ms>",
  },
  "max-bytes": {
    type: "string",
    default: "10485760",
    numeric: true,
    describe: "Reject a response body larger than this.",
    placeholder: "<n>",
  },
  "user-agent": {
    type: "string",
    default: `${pkg.name}/${pkg.version}`,
    describe: "User-Agent header. Must include a contact url or email.",
    placeholder: "<string>",
  },
  "per-host-delay": {
    type: "string",
    default: "1000",
    numeric: true,
    allowZero: true,
    max: TIMER_MAX,
    describe: "Minimum gap between requests to the same host, unless robots.txt asks for more.",
    placeholder: "<ms>",
  },
  "max-retries": {
    type: "string",
    default: "3",
    numeric: true,
    allowZero: true,
    describe: "Retry attempts for timeouts, 429 and 5xx responses.",
    placeholder: "<n>",
  },
  "checkpoint-every": {
    type: "string",
    default: "25",
    numeric: true,
    describe: "Write the database to disk every N processed items.",
    placeholder: "<n>",
  },
  help: {
    type: "boolean",
    short: "h",
    default: false,
    describe: "Show this help and exit.",
    placeholder: "",
  },
  version: {
    type: "boolean",
    default: false,
    describe: "Print the version and exit.",
    placeholder: "",
  },
};

export const OPTION_KEYS = Object.keys(OPTIONS);

/** A problem with how the command was invoked. Exits 2, prints help. */
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
    this.exitCode = 2;
  }
}

/**
 * Parses and validates argv into a Config.
 *
 * Every numeric option must be a positive integer. Rejecting these loudly
 * matters: the previous `Number(value) || 8` silently swallowed garbage, and a
 * negative concurrency produced zero workers, so the run reported success
 * having processed nothing.
 *
 * @param {string[]} argv arguments after the script name
 * @returns {{command: string, file: string|undefined, out: string, concurrency: number,
 *   timeout: number, maxBytes: number, userAgent: string, perHostDelay: number,
 *   maxRetries: number, checkpointEvery: number, help: boolean, version: boolean}}
 * @throws {UsageError}
 */
export function parseConfig(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: Object.fromEntries(
        Object.entries(OPTIONS).map(([key, spec]) => [
          key,
          spec.short ? { type: spec.type, short: spec.short } : { type: spec.type },
        ]),
      ),
    });
  } catch (error) {
    throw new UsageError(error.message);
  }

  const { values, positionals } = parsed;

  if (positionals.length > 1) {
    throw new UsageError(`expected at most one command, got: ${positionals.join(", ")}`);
  }

  const command = positionals[0] ?? DEFAULT_COMMAND;
  if (!COMMANDS.has(command)) {
    throw new UsageError(
      `unknown command "${command}". Expected one of: ${[...COMMANDS].join(", ")}`,
    );
  }

  const help = values.help ?? false;
  const version = values.version ?? false;

  // --help and --version must answer whatever else is on the line, so a bad
  // value for an option they will never use is not an error; it reads as the
  // default instead.
  const raw = (key) => (help || version ? undefined : values[key]);

  const config = {
    command,
    file: values.file ? resolve(values.file) : undefined,
    out: resolve(values.out ?? OPTIONS.out.default),
    concurrency: positiveInteger("concurrency", raw("concurrency")),
    timeout: positiveInteger("timeout", raw("timeout")),
    maxBytes: positiveInteger("max-bytes", raw("max-bytes")),
    userAgent: values["user-agent"] ?? OPTIONS["user-agent"].default,
    perHostDelay: nonNegativeInteger("per-host-delay", raw("per-host-delay")),
    maxRetries: nonNegativeInteger("max-retries", raw("max-retries")),
    checkpointEvery: positiveInteger("checkpoint-every", raw("checkpoint-every")),
    help,
    version,
  };

  if (!help && !version && command === "crawl") {
    if (!config.file) {
      throw new UsageError("the crawl command requires --file <path>");
    }
    requireContact(config.userAgent);
  }

  return config;
}

/** Matches an http(s) url or an email address anywhere in the string. */
const CONTACT_PATTERN = /https?:\/\/\S+|[^\s@()<>]+@[^\s@()<>]+\.[^\s@()<>]+/;

/**
 * Site operators need a way to reach whoever is crawling them. Enforcing this
 * before a single request goes out is the difference between a crawler that can
 * be asked to stop and one that can only be blocked.
 */
function requireContact(userAgent) {
  if (CONTACT_PATTERN.test(userAgent)) return;

  throw new UsageError(
    `--user-agent must include a contact url or email so site operators can reach you, `
    + `for example: --user-agent "mybot/1.0 (+https://example.com/bot)". Got ${JSON.stringify(userAgent)}`,
  );
}

function positiveInteger(key, raw) {
  return boundedInteger(key, raw, 1);
}

function nonNegativeInteger(key, raw) {
  return boundedInteger(key, raw, 0);
}

/**
 * Accepts plain decimal digits only. `Number` alone would also accept "1e3",
 * "0x10" and " 8 ", none of which anyone means as a count of milliseconds.
 */
function boundedInteger(key, raw, minimum) {
  const text = raw ?? OPTIONS[key].default;
  const maximum = OPTIONS[key].max ?? Number.MAX_SAFE_INTEGER;
  const value = Number(text);

  if (!/^\d+$/.test(text) || value < minimum || value > maximum) {
    throw new UsageError(
      `--${key} must be a whole number from ${minimum} to ${maximum}, got ${JSON.stringify(raw)}`,
    );
  }

  return value;
}

/** @returns {string} the package version */
export function versionText() {
  return pkg.version;
}

/**
 * Self-sufficient help. Until the README lands, this is the only user-facing
 * documentation the tool ships, so it states what the tool does, every option,
 * where artifacts go, and what politeness is applied.
 *
 * @returns {string}
 */
export function helpText() {
  const width = Math.max(
    ...OPTION_KEYS.map((key) => `--${key} ${OPTIONS[key].placeholder}`.trimEnd().length),
  );

  const optionLines = OPTION_KEYS.map((key) => {
    const spec = OPTIONS[key];
    const flag = `--${key}${spec.short ? `, -${spec.short}` : ""} ${spec.placeholder}`.trimEnd();
    const shown = spec.default !== undefined && spec.default !== false
      ? ` (default: ${spec.default})`
      : "";
    return `  ${flag.padEnd(width + 6)}${spec.describe}${shown}`;
  }).join("\n");

  return `${pkg.name} ${pkg.version} - ${pkg.description}

USAGE
  node index.mjs [options]

WHAT IT DOES
  Fetches every URL in --file, saves the HTML, then converts each saved page to
  Markdown and extracted-article JSON.

OPTIONS
${optionLines}

OUTPUT
  Everything is written under --out (default: pages), keyed by a hash of the
  normalized URL, so re-running never duplicates a page:

    links-db.json          index of every URL, its status and its metadata
    saved/<key>.html       the fetched HTML
    headers/<key>.json     response headers, credential headers removed
    markdowned/<key>.md    the readable article as Markdown
    extracted/<key>.json   the readable article as structured JSON

CRAWLING RESPONSIBLY
  This crawler obeys robots.txt and fetches one request at a time per host,
  waiting --per-host-delay between requests to the same host, or longer if
  robots.txt specifies a larger Crawl-delay. --concurrency is the total across
  all hosts, so many hosts progress in parallel while no single host is hit hard.

  If robots.txt cannot be fetched, that host is not crawled; its urls are
  recorded as failed and tried again on the next run.

  --user-agent must carry a contact url or email so operators can reach you:

    --user-agent "mybot/1.0 (+https://example.com/bot)"

EXIT CODES
  0  success
  1  unexpected failure
  2  usage error
`;
}
