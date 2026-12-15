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
 * Turndown escapes Markdown syntax in text but not HTML: a page that writes
 * "<storage_root>" or "Single <img>" as visible text produced raw tags, which
 * every Markdown renderer then swallowed, so the words vanished. A `<` that
 * starts something tag-like, and an `&` that starts an entity, are escaped too.
 */
const escapeMarkdown = turndown.escape.bind(turndown);
turndown.escape = (text) => escapeMarkdown(text)
  .replace(/<(?=[A-Za-z/!?])/g, "\\<")
  .replace(/&(?=#?\w+;)/g, "\\&");

/**
 * Turndown fences only <pre><code>. A bare <pre> (RFCs, man pages, ASCII
 * tables) became ordinary paragraphs: its alignment was lost and its text
 * filled with escapes. It is now fenced as is, with a fence longer than any
 * backtick run inside it.
 */
turndown.addRule("barePre", {
  filter: (node) => node.nodeName === "PRE" && !Array.from(node.childNodes).some((c) => c.nodeName === "CODE"),
  replacement(content, node) {
    const text = node.textContent.replace(/^\n/, "").replace(/\s+$/, "");
    if (!text) return "";
    const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    return `\n\n${fence}\n${text}\n${fence}\n\n`;
  },
});

/**
 * <strong> inside <strong> (or <b> in <b>) came out as ****text****, which
 * renders with literal asterisks. The inner one adds nothing and is unwrapped;
 * the same for emphasis inside emphasis.
 */
const STRONG = ["STRONG", "B"];
const EMPHASIS = ["EM", "I"];
turndown.addRule("nestedEmphasis", {
  filter: (node) => insideSame(node, STRONG) || insideSame(node, EMPHASIS),
  replacement: (content) => content,
});

function insideSame(node, names) {
  if (!names.includes(node.nodeName)) return false;
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (names.includes(parent.nodeName)) return true;
  }
  return false;
}

/**
 * Heading permalinks and icon-only links have no text, and came out as
 * "[](#section)" noise. A link with neither text nor an image is dropped.
 */
turndown.addRule("emptyLink", {
  filter: (node) => node.nodeName === "A" && !node.textContent.trim() && !node.querySelector?.("img"),
  replacement: () => "",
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
 * A caption used to come out as a plain paragraph, indistinguishable from the
 * article text, and the image above it usually had no alt text. The caption is
 * now set in italics, and doubles as the alt text when the image has none.
 */
turndown.addRule("figcaption", {
  filter: "figcaption",
  replacement(content) {
    // A caption already in <em> would otherwise come out as __text__, which is
    // Markdown for bold.
    const text = content.replace(/\s+/g, " ").trim().replace(/^_(.*)_$/, "$1").trim();
    return text ? `\n\n_${text}_\n\n` : "";
  },
});

turndown.addRule("captionedImage", {
  filter: (node) => node.nodeName === "IMG" && !node.getAttribute("alt") && Boolean(figureCaption(node)),
  replacement(content, node) {
    const src = node.getAttribute("src");
    if (!src) return "";
    const alt = figureCaption(node).replace(/[\[\]\\]/g, "\\$&");
    return `![${alt}](${src})`;
  },
});

function figureCaption(img) {
  let figure = img.parentNode;
  while (figure && figure.nodeName !== "FIGURE") figure = figure.parentNode;
  if (!figure) return null;

  const caption = Array.from(figure.childNodes).find((child) => child.nodeName === "FIGCAPTION");
  return caption?.textContent.replace(/\s+/g, " ").trim() || null;
}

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

/**
 * When a page's JSON-LD articleBody is this much longer than what was extracted
 * from the markup, the markup was incomplete (text assembled by scripts, split
 * across teaser blocks) and the structured body is used instead.
 */
const JSON_LD_ADVANTAGE = 1.4;

/** schema.org types whose articleBody is the page's main text. */
const ARTICLE_TYPES = /^(?:Article|NewsArticle|BlogPosting|Report|ScholarlyArticle|TechArticle|AnalysisNewsArticle|ReportageNewsArticle|OpinionNewsArticle|LiveBlogPosting|SocialMediaPosting)$/;

const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i;

/** Less text than this, and no image, is a loading screen or an error stub. */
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
 * extraction from the page's main content region. A schema.org articleBody in
 * the page's JSON-LD replaces either when it is clearly longer.
 * `article.extraction` records which one produced the result.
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

    const extracted = extract(document);
    if (!extracted) return { article: undefined, markdown: undefined, processed: false };
    const article = stripBoilerplate(document, extracted);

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

  let best = readable;
  if (!readable || readable.length < TRUSTED_LENGTH) {
    const fallback = fallbackExtract(document.cloneNode(true));
    if (fallback && (!readable || fallback.length >= readable.length * FALLBACK_ADVANTAGE)) {
      best = fallback;
    }
  }

  const structured = jsonLdArticle(document, best);
  if (structured && (!best || structured.length >= best.length * JSON_LD_ADVANTAGE)) {
    best = structured;
  }

  if (!best) return null;
  // A gallery or a comic has little text, and its images are the content.
  return best.length >= MIN_TEXT || /<img\b/i.test(best.content ?? "") ? best : null;
}

/**
 * Builds an article from the longest schema.org articleBody on the page,
 * keeping the metadata the markup extraction already found.
 */
function jsonLdArticle(document, base) {
  const body = jsonLdBodies(document).sort((a, b) => b.length - a.length)[0];
  if (!body) return null;

  const container = document.createElement("div");
  if (/<\/?(?:p|br|div|h[1-6]|ul|ol|li|a|strong|em|b|i)\b/i.test(body)) {
    // Some sites put markup in articleBody. jsdom runs no scripts here, and the
    // furniture strip drops anything that is not text.
    container.innerHTML = body;
    for (const node of container.querySelectorAll(FURNITURE)) node.remove();
  } else {
    for (const paragraph of body.split(/\n\s*\n|\r?\n/)) {
      if (!paragraph.trim()) continue;
      const p = document.createElement("p");
      p.textContent = paragraph.trim();
      container.append(p);
    }
  }

  const textContent = container.textContent.replace(/\s+/g, " ").trim();
  if (!textContent) return null;

  return {
    title: base?.title ?? (document.title?.trim() || null),
    byline: base?.byline ?? null,
    dir: base?.dir ?? null,
    lang: base?.lang ?? document.documentElement.getAttribute("lang"),
    excerpt: base?.excerpt ?? null,
    siteName: base?.siteName ?? null,
    publishedTime: base?.publishedTime ?? null,
    content: container.innerHTML,
    textContent,
    length: textContent.length,
    extraction: "json-ld",
  };
}

/** Every articleBody string in the page's JSON-LD, through arrays and @graph. */
function jsonLdBodies(document) {
  const bodies = [];

  const visit = (node) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;

    const types = [node["@type"]].flat();
    if (types.some((type) => typeof type === "string" && ARTICLE_TYPES.test(type))
      && typeof node.articleBody === "string" && node.articleBody.trim()) {
      bodies.push(node.articleBody);
    }
    if (node["@graph"]) visit(node["@graph"]);
  };

  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      visit(JSON.parse(script.textContent));
    } catch {
      // Malformed JSON-LD is common; it just contributes nothing.
    }
  }

  return bodies;
}

/**
 * Labels news sites put in the middle of the article text, in Portuguese,
 * English and Spanish. Readability removes such blocks only when they sit
 * outside the article; inline ones went straight into the Markdown.
 */
const BOILERPLATE_LABEL = new RegExp(
  "^(?:leia (?:também|mais)|veja (?:também|mais)|saiba mais|mais lidas|relacionad[ao]s|"
  + "lee (?:también|más)|ver (?:también|más)|"
  + "read (?:more|also|next)|related(?: articles| stories| posts)?|see also|recommended(?: for you)?|"
  + "publicidade|publicidad|advertisement|continua (?:depois|após) (?:da|a) publicidade)"
  + "(?=$|[\\s:.!»>›|-])",
  "i",
);

/** Calls to follow or subscribe: only boilerplate when they name a channel. */
const PROMO_START = /^(?:siga|sigam|follow|assine|inscreva-se|cadastre-se|subscribe|sign up|receba|compartilhe|share)\b/i;
const PROMO_CHANNEL = /\b(?:instagram|facebook|twitter|tiktok|youtube|whatsapp|telegram|linkedin|threads|bluesky|google news|redes sociais|social media|newsletter|boletim|canal|channel|notificações|notifications|e-?mail)\b|\bno x\b|\bon x\b/i;

/** Longer than this, a block is article text even if it opens like a label. */
const BOILERPLATE_MAX_TEXT = 220;

const BOILERPLATE_BLOCKS = "p, div, li, h2, h3, h4, h5, h6, aside, section";

/**
 * Removes "read also" links, related-story lists and follow/subscribe prompts
 * from the extracted content. Deliberately conservative: a label is only
 * removed when it stands alone or its block is mostly links, and a prompt only
 * when it names a channel, so "Siga estas etapas" or "Assine o contrato" stay.
 * A label standing alone also takes the link-only list or paragraphs after it.
 */
function stripBoilerplate(document, article) {
  const container = document.createElement("div");
  container.innerHTML = article.content ?? "";
  let removed = false;

  for (const block of [...container.querySelectorAll(BOILERPLATE_BLOCKS)]) {
    // Removed already, as part of a list after a label. The container is detached,
    // so isConnected is always false here.
    if (!container.contains(block)) continue;

    const text = normalizedText(block);
    if (!text || text.length > BOILERPLATE_MAX_TEXT) continue;
    // Only the innermost matching block, so a wrapper div is not mistaken for one.
    if (block.querySelector(BOILERPLATE_BLOCKS)) continue;

    const label = text.match(BOILERPLATE_LABEL);
    const labelOnly = label && text.replace(/[\s:.!»>›|-]+$/, "").length <= label[0].length;
    const isLabel = label && (labelOnly || linkDensity(block, text) >= 0.4);
    const isPromo = PROMO_START.test(text) && PROMO_CHANNEL.test(text);

    if (!isLabel && !isPromo) continue;

    if (labelOnly) {
      let next = nextElement(block);
      while (next && linkDensity(next, normalizedText(next)) >= 0.6) {
        const after = nextElement(next);
        next.remove();
        next = after;
      }
    }

    block.remove();
    removed = true;
  }

  if (!removed) return article;

  const textContent = container.textContent.replace(/\s+/g, " ").trim();
  return { ...article, content: container.innerHTML, textContent, length: textContent.length };
}

function normalizedText(node) {
  return node.textContent.replace(/\s+/g, " ").trim().replace(/^[\s»>›•*-]+/, "");
}

function linkDensity(node, text) {
  if (!text) return 0;
  const linked = [...node.querySelectorAll("a")].reduce((sum, a) => sum + a.textContent.replace(/\s+/g, " ").trim().length, 0);
  return linked / text.length;
}

function nextElement(node) {
  let next = node.nextElementSibling;
  while (!next && node.parentElement) {
    node = node.parentElement;
    next = node.nextElementSibling;
  }
  return next;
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
  // Readability drops these itself; the fallback must too, or it reads text the
  // page never shows.
  for (const node of root.querySelectorAll("[style]")) {
    if (HIDDEN_STYLE.test(node.getAttribute("style"))) node.remove();
  }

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
  const byline = article.byline?.replace(/\s+/g, " ").trim();
  if (byline) header.push(`_${byline}_`);

  // Zero-width spaces and stray byte order marks are invisible but split words
  // for search. Zero-width joiners stay: emoji sequences need them.
  return [...header, body].filter(Boolean).join("\n\n").replace(/[\u200b\ufeff]/g, "") + "\n";
}

function opensWithTitle(markdown, title) {
  const firstLine = markdown.split("\n", 1)[0].replace(/^#+\s*/, "").trim();
  return firstLine.toLowerCase() === title.toLowerCase();
}
