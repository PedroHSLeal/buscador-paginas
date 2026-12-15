import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { JSDOM, VirtualConsole } from "jsdom";

/**
 * Markdown output tuned for reading and for later processing: ATX headings and
 * fenced code survive round trips through other tools far better than Turndown's
 * setext/indented defaults.
 */
const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  emDelimiter: "_",
  hr: "---",
});

/**
 * Turndown pads list markers to four columns ("-   item"), which most renderers
 * accept but which reads badly as plain text. One space after the marker, with
 * continuation lines indented to match.
 */
turndown.addRule("compactListItem", {
  filter: "li",
  replacement(content, node, options) {
    const parent = node.parentNode;
    let marker = `${options.bulletListMarker} `;

    if (parent.nodeName === "OL") {
      const start = Number(parent.getAttribute("start")) || 1;
      marker = `${start + Array.prototype.indexOf.call(parent.children, node)}. `;
    }

    const body = content
      .replace(/^\n+/, "")
      .replace(/\n+$/, "\n")
      .replace(/\n/gm, `\n${" ".repeat(marker.length)}`)
      .replace(/^ +$/gm, "");
    const next = node.nextSibling && !/\n$/.test(body) ? "\n" : "";

    return marker + body + next;
  },
});

/**
 * Turndown has no table support: each cell became a loose paragraph, so a
 * timetable or a spec sheet turned into an unreadable column of fragments.
 *
 * Simple tables become GFM pipe tables. Tables whose structure a pipe table
 * cannot express (merged cells, nested tables) are kept as HTML, which Markdown
 * allows and which loses nothing. A one-column table is almost always layout,
 * so its cells are emitted as ordinary blocks.
 */
turndown.addRule("table", {
  filter: "table",
  replacement(content, node) {
    const rows = tableRows(node);
    if (rows.length === 0) return content;

    const caption = childrenNamed(node, "CAPTION")[0]?.textContent.replace(/\s+/g, " ").trim();
    const width = Math.max(...rows.map((row) => row.cells.length));

    if (width <= 1) {
      return `\n\n${rows.map((row) => cellMarkdown(row.cells[0], true)).filter(Boolean).join("\n\n")}\n\n`;
    }

    if (isComplex(node)) {
      return `\n\n${caption ? `_${escapeCell(caption)}_\n\n` : ""}${node.outerHTML}\n\n`;
    }

    const [head, ...body] = rows[0].header || rows.length === 1
      ? rows
      : [{ cells: [], header: true }, ...rows];

    const line = (cells) => {
      const padded = Array.from({ length: width }, (_, i) => (cells[i] ? cellMarkdown(cells[i]) : ""));
      return `| ${padded.join(" | ")} |`;
    };

    const table = [
      line(head.cells),
      `| ${Array(width).fill("---").join(" | ")} |`,
      ...body.map((row) => line(row.cells)),
    ].join("\n");

    return `\n\n${caption ? `_${escapeCell(caption)}_\n\n` : ""}${table}\n\n`;
  },
});

/**
 * Direct rows of a table, through thead/tbody/tfoot but not into nested tables.
 * Walked by hand: Turndown's Node DOM (domino) does not support `:scope`.
 */
function tableRows(table) {
  const sections = childrenNamed(table, "THEAD", "TBODY", "TFOOT");
  const rows = [table, ...sections].flatMap((parent) => childrenNamed(parent, "TR"));
  // thead first and tfoot last, wherever they appear in the source.
  rows.sort((a, b) => sectionRank(a) - sectionRank(b));

  return rows
    .map((tr) => {
      const cells = childrenNamed(tr, "TD", "TH");
      const header = tr.parentNode.nodeName === "THEAD"
        || (cells.length > 0 && cells.every((c) => c.nodeName === "TH"));
      return { cells, header };
    })
    .filter((row) => row.cells.length > 0);
}

/** Element children by tag name. domino's `children` is not iterable, `childNodes` is. */
function childrenNamed(parent, ...names) {
  return Array.from(parent.childNodes).filter((child) => names.includes(child.nodeName));
}

function sectionRank(tr) {
  return { THEAD: 0, TFOOT: 2 }[tr.parentNode.nodeName] ?? 1;
}

function isComplex(table) {
  if (table.querySelector("table")) return true;

  return [...table.querySelectorAll("td, th")].some(
    (cell) => Number(cell.getAttribute("colspan") ?? 1) > 1 || Number(cell.getAttribute("rowspan") ?? 1) > 1,
  );
}

/** A cell must fit on one line: block breaks become <br>, pipes are escaped. */
function cellMarkdown(cell, block = false) {
  const markdown = turndown.turndown(cell.innerHTML).trim();
  if (block) return markdown;

  return escapeCell(markdown.replace(/\n+/g, "<br>"));
}

function escapeCell(text) {
  return text.replace(/\|/g, "\\|");
}

/**
 * Readability never gives up while a page has any text: below its 500-character
 * threshold it still returns its best attempt, which on listings and div-built
 * pages is often one stray fragment. Results shorter than this are compared
 * against the generic fallback instead of being trusted outright.
 */
const TRUSTED_LENGTH = 500;

/** The fallback must beat a weak Readability result by this factor to replace it. */
const FALLBACK_ADVANTAGE = 1.5;

/** Less text than this is a loading screen or an error stub, not a page. */
const MIN_TEXT = 80;

/** Attributes lazy-loading scripts use to hold the real image source. */
const LAZY_SRC_ATTRS = ["data-src", "data-lazy-src", "data-original", "data-url"];
const LAZY_SRCSET_ATTRS = ["data-srcset", "data-lazy-srcset"];

/** Elements that are page furniture rather than content, for the fallback pass. */
const FURNITURE = [
  "script", "style", "noscript", "template", "iframe", "form", "button", "svg",
  "nav", "header", "footer", "aside",
  "[role=navigation]", "[role=banner]", "[role=contentinfo]", "[role=complementary]",
  "[aria-hidden=true]", "[hidden]",
].join(",");

/**
 * Real pages routinely carry CSS and scripts jsdom cannot handle. Left
 * unconfigured, jsdom forwards every such failure to `console.error` with a full
 * stack trace; across thousands of pages that buries the errors that matter.
 *
 * A VirtualConsole with no forwarding swallows them. `jsdomError` still needs an
 * explicit listener, because an EventEmitter with no handler for it would let the
 * failure escape.
 */
function quietConsole() {
  return new VirtualConsole().on("jsdomError", () => {});
}

/**
 * Extracts the readable article from a page and renders it as Markdown.
 *
 * Uses Readability, and when its result is short, compares it with a generic
 * extraction from the page's main content region and keeps whichever captured
 * clearly more. `article.extraction` records which one produced the result.
 *
 * @param {string} html
 * @param {string} url base URL, used to resolve relative links in the article
 * @returns {Promise<{article: object|undefined, markdown: string|undefined, processed: boolean}>}
 */
export async function convertToMarkdown(html, url) {
  try {
    const dom = new JSDOM(html, { url, virtualConsole: quietConsole() });
    const document = dom.window.document;
    revealLazyImages(document);

    const article = extract(document);
    if (!article) return { article: undefined, markdown: undefined, processed: false };

    return {
      article,
      markdown: renderMarkdown(article),
      processed: true,
    };
  } catch {
    return { article: undefined, markdown: undefined, processed: false };
  }
}

function extract(document) {
  // Readability mutates the document it is given, so each pass gets a clone.
  const parsed = new Readability(document.cloneNode(true)).parse();
  const readable = parsed ? { ...parsed, extraction: "readability" } : null;
  if (readable && readable.length >= TRUSTED_LENGTH) return readable;

  const fallback = fallbackExtract(document.cloneNode(true));
  const best = fallback && (!readable || fallback.length >= readable.length * FALLBACK_ADVANTAGE)
    ? fallback
    : readable;

  return best && best.length >= MIN_TEXT ? best : null;
}

/**
 * Last resort for pages Readability cannot score, such as listings or pages
 * built from divs with no paragraphs: take the main content region, strip the
 * furniture, and keep it if enough text remains.
 */
function fallbackExtract(document) {
  const root = document.querySelector("main, [role=main], article") ?? document.body;
  if (!root) return null;

  for (const node of root.querySelectorAll(FURNITURE)) node.remove();

  const textContent = root.textContent.replace(/\s+/g, " ").trim();
  if (textContent.length < MIN_TEXT) return null;

  return {
    title: document.title?.trim() || null,
    byline: metaContent(document, "author"),
    dir: document.documentElement.getAttribute("dir"),
    lang: document.documentElement.getAttribute("lang"),
    content: root.innerHTML,
    textContent,
    length: textContent.length,
    excerpt: metaContent(document, "description"),
    siteName: metaContent(document, "og:site_name"),
    publishedTime: metaContent(document, "article:published_time"),
    extraction: "fallback",
  };
}

function metaContent(document, name) {
  const meta = document.querySelector(`meta[name="${name}"], meta[property="${name}"]`);
  return meta?.getAttribute("content")?.trim() || null;
}

/**
 * Copies the real source of lazy-loaded images into `src`/`srcset`. Without it,
 * Readability sees placeholder GIFs (or no source at all) and the Markdown loses
 * every image on most modern news sites.
 */
function revealLazyImages(document) {
  for (const img of document.querySelectorAll("img")) {
    const src = LAZY_SRC_ATTRS.map((a) => img.getAttribute(a)).find(Boolean);
    if (src && (!img.getAttribute("src") || isPlaceholder(img.getAttribute("src")))) {
      img.setAttribute("src", src);
    }

    const srcset = LAZY_SRCSET_ATTRS.map((a) => img.getAttribute(a)).find(Boolean);
    if (srcset && !img.getAttribute("srcset")) img.setAttribute("srcset", srcset);
  }
}

function isPlaceholder(src) {
  return src.startsWith("data:") || /(?:blank|spacer|placeholder|pixel)\.(?:gif|png)/i.test(src);
}

/**
 * Readability usually strips the page's own <h1> as a duplicate of the title,
 * so the title is put back as a heading, with the byline under it, unless the
 * content already opens with it.
 */
function renderMarkdown(article) {
  const body = turndown.turndown(article.content ?? "").trim();
  const title = article.title?.trim();

  const header = [];
  if (title && !opensWithTitle(body, title)) header.push(`# ${title}`);
  if (article.byline?.trim()) header.push(`_${article.byline.trim()}_`);

  return [...header, body].filter(Boolean).join("\n\n") + "\n";
}

function opensWithTitle(markdown, title) {
  const firstLine = markdown.split("\n", 1)[0].replace(/^#+\s*/, "").trim();
  return firstLine.toLowerCase() === title.toLowerCase();
}
