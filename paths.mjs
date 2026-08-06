import { mkdir } from "node:fs/promises";
import { join } from "node:path";

const DB_FILENAME = "links-db.json";

/**
 * Derives every filesystem location from the workspace root.
 *
 * Centralising this is what removes the tool's old dependency on the current
 * working directory and on `buscar.cmd` having pre-created the directories.
 *
 * @param {string} outDir the workspace root, from --out
 */
export function workspacePaths(outDir) {
  const root = join(outDir);
  const saved = join(root, "saved");
  const headers = join(root, "headers");
  const markdowned = join(root, "markdowned");
  const extracted = join(root, "extracted");

  return {
    root,
    db: join(root, DB_FILENAME),
    saved,
    headers,
    markdowned,
    extracted,

    savedFile: (key) => join(saved, `${key}.html`),
    headersFile: (key) => join(headers, `${key}.json`),
    markdownFile: (key) => join(markdowned, `${key}.md`),
    extractedFile: (key) => join(extracted, `${key}.json`),

    /**
     * Timestamped so a backup can never clobber a previous one. Colons are
     * replaced because they are illegal in Windows filenames.
     */
    backupFile: (date = new Date()) =>
      join(root, `links-db.backup-${date.toISOString().replace(/[:.]/g, "-")}.json`),
  };
}

/**
 * Creates the workspace directories. Safe to call repeatedly.
 *
 * @param {ReturnType<typeof workspacePaths>} paths
 */
export async function ensureWorkspace(paths) {
  for (const dir of [paths.root, paths.saved, paths.headers, paths.markdowned, paths.extracted]) {
    await mkdir(dir, { recursive: true });
  }
}
