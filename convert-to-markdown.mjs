import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { JSDOM } from "jsdom";

const turndown = new TurndownService();

export async function convertToMarkdown(html, url) {
  try {
    const doc = new JSDOM(html, { url });
    const reader = new Readability(doc.window.document);
    const article = reader.parse();

    return {
      article,
      markdown: article ? turndown.turndown(article.content) : undefined,
      processed: !!article
    };
  } catch {
    return { article: undefined, markdown: undefined, processed: false };
  }
}
