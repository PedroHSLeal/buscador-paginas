import { readFile, writeFile } from "node:fs/promises";

import { convertToMarkdown } from "./convert-to-markdown.mjs";
import { entriesToConvert, markProcessed, saveDatabase } from "./links-db.mjs";
import { pool } from "./pool.mjs";

/**
 * Converts every saved-but-unconverted page to Markdown and extracted-article
 * JSON.
 *
 * @param {object} args
 * @param {object} args.db
 * @param {ReturnType<import("./paths.mjs").workspacePaths>} args.paths
 * @param {{concurrency: number, checkpointEvery: number}} args.config
 * @param {(message: string) => void} [args.log]
 * @param {Array<[string, string]>} [args.queue] `[key, baseUrl]` pairs to convert;
 *   defaults to every unprocessed saved entry
 * @returns {Promise<{attempted: number, converted: number, failed: number}>}
 */
export async function runConvertStage({ db, paths, config, log = console.log, queue }) {
  const items = queue ?? entriesToConvert(db);
  const report = { attempted: 0, converted: 0, failed: 0 };

  await pool(items, {
    concurrency: config.concurrency,

    worker: async ([key, baseUrl]) => {
      const html = await readFile(paths.savedFile(key), "utf8");
      const { processed, article, markdown } = await convertToMarkdown(html, baseUrl);

      if (processed) {
        await writeFile(paths.extractedFile(key), JSON.stringify(article));
        await writeFile(paths.markdownFile(key), markdown);
      }

      return processed;
    },

    onResult: async (result, [key]) => {
      report.attempted++;

      const processed = result.ok ? result.value : false;

      // Report rather than swallow: the previous implementation discarded
      // result.error entirely, so a run could silently convert nothing.
      if (!result.ok) {
        log(`failed to convert ${key}: ${result.error?.message ?? result.error}`);
      }

      if (processed) report.converted++;
      else report.failed++;

      // markProcessed answers instead of throwing, so a key with no entry is
      // reported rather than crashing the serialized collector.
      if (!markProcessed(db, key, processed)) {
        log(`no database entry for ${key}; skipping its status update`);
      }

      if (report.attempted % config.checkpointEvery === 0) {
        await saveDatabase(paths.db, db);
        log(`checkpoint: ${report.attempted}/${items.length} pages converted`);
      }
    },
  });

  return report;
}
