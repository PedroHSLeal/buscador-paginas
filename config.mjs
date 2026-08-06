import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const COMMANDS = new Set(["crawl", "migrate"]);
const DEFAULT_COMMAND = "crawl";

/**
 * Single source of truth for the CLI surface. `helpText` is generated from this,
 * and a test asserts every key here appears in the help output, so an option
 * cannot be added without being documented.
 */
const OPTIONS = {
  file: {
    type: "string",
    describe: "File containing one URL per line. Required for `crawl`.",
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
    describe: "User-Agent header. Include a contact address.",
    placeholder: "<string>",
  },
  "checkpoint-every": {
    type: "string",
    default: "25",
    numeric: true,
    describe: "Write the database to disk every N processed items.",
    placeholder: "<n>",
  },
  "dry-run": {
    type: "boolean",
    default: false,
    describe: "For `migrate`: report what would change and write nothing.",
    placeholder: "",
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
 *   timeout: number, maxBytes: number, userAgent: string, checkpointEvery: number,
 *   dryRun: boolean, help: boolean, version: boolean}}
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

  const config = {
    command,
    file: values.file ? resolve(values.file) : undefined,
    out: resolve(values.out ?? OPTIONS.out.default),
    concurrency: positiveInteger("concurrency", values.concurrency),
    timeout: positiveInteger("timeout", values.timeout),
    maxBytes: positiveInteger("max-bytes", values["max-bytes"]),
    userAgent: values["user-agent"] ?? OPTIONS["user-agent"].default,
    checkpointEvery: positiveInteger("checkpoint-every", values["checkpoint-every"]),
    dryRun: values["dry-run"] ?? false,
    help,
    version,
  };

  if (!help && !version && command === "crawl" && !config.file) {
    throw new UsageError("the crawl command requires --file <path>");
  }

  return config;
}

function positiveInteger(key, raw) {
  const value = Number(raw ?? OPTIONS[key].default);

  if (!Number.isInteger(value) || value < 1) {
    throw new UsageError(
      `--${key} must be a positive integer, got ${JSON.stringify(raw)}`,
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
 * documentation the tool ships, so it states what the tool does, both commands,
 * every option, where artifacts go, and what politeness is missing.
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
  node index.mjs [command] [options]

COMMANDS
  crawl     Fetch every URL in --file, save the HTML, then convert each saved
            page to Markdown and extracted-article JSON. This is the default.
  migrate   Upgrade a version 1 workspace to the current format. Run this once
            before crawling if the database predates the current version.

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
  robots.txt is NOT yet implemented, and there is NO per-host rate limiting:
  --concurrency applies globally, so several requests may hit one host at once.
  Until that is implemented, crawl only hosts you are permitted to crawl, keep
  --concurrency low for small sites, and pass --user-agent with a contact
  address so operators can reach you. For example:

    --user-agent "mybot/1.0 (+https://example.com/bot)"

EXIT CODES
  0  success
  1  unexpected failure
  2  usage error
`;
}
