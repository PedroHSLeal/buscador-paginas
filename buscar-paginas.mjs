import { writeFile } from "node:fs/promises";
import { randomUUID } from "crypto";

const fileName = minimist(process.argv.slice(2)).file;

let fileContainingLinks = (await $`cat ${fileName}`).toString();
fileContainingLinks = fileContainingLinks.replaceAll("\r", "").split("\n");

let linksDb = {};
const exists = await fs.pathExists("pages/links-db.json");
if (!exists) {
  await fs.outputJson("pages/links-db.json", { saved: {}, failed: [] });
  linksDb = { saved: {}, failed: [] };
}
else {
  linksDb = await fs.readJson("pages/links-db.json");
}

let savedPages = Object.values(linksDb.saved).map(o => o.sourceUrl);
let failedPages = new Set([
  ...linksDb.failed.filter(l => typeof l === "object").map(l => l.sourceUrl),
  ...linksDb.failed.filter(l => typeof l === "string")
]);

let pagesToSearch = fileContainingLinks
  .filter(l => l.startsWith("http"))
  .filter(l => !savedPages.includes(l))
  .filter(l => !failedPages.has(l))

console.log(`There are ${pagesToSearch.length} pages to save...`);

if (pagesToSearch.length) {

  for (const link of pagesToSearch) {
    try {
      console.log(`Fetching ${link}`);
      const response = await fetch(link);
      const uuid = randomUUID();

      const save = { headers: {}, sourceUrl: link, redirectUrl: response.redirected ? response.url : null };

      for (let [prop, value] of response.headers.entries())
        save.headers[prop] = value;

      if (response.ok) {
        linksDb.saved[uuid] = save;

        await writeFile(`pages/saved/${uuid}.html`, await response.text(), { flag: "w+" });
        console.log(`URL ${save.sourceUrl} saved with UUID ${uuid}`);
      }
      else {
        linksDb.failed.push(save);
        console.log(`Something went wrong with ${save.sourceUrl}. Saving for further analysis...`)
      }
    } catch (error) {
      linksDb.failed.push(link);
      console.log(`Something went wrong with ${link}. Saving for further analysis...`)
    }
  }

  await fs.outputJson("pages/links-db.json", linksDb);
}

console.log("Bye!");
