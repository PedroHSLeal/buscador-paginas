import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { JSDOM, VirtualConsole } from "jsdom";

const turndown = new TurndownService();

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
 * @param {string} html
 * @param {string} url base URL, used to resolve relative links in the article
 * @returns {Promise<{article: object|undefined, markdown: string|undefined, processed: boolean}>}
 */
export async function convertToMarkdown(html, url) {
  try {
    const doc = new JSDOM(html, { url, virtualConsole: quietConsole() });
    const reader = new Readability(doc.window.document);
    const article = reader.parse();

    return {
      article,
      markdown: article ? turndown.turndown(article.content) : undefined,
      processed: !!article,
    };
  } catch {
    return { article: undefined, markdown: undefined, processed: false };
  }
}
