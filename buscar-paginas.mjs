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

let savedPages = Object.values(linksDb.saved).map(o => o.url);
let failedPages = new Set(linksDb.failed.map(l => l.url));

let pagesToSearch = fileContainingLinks
  .filter(l => l.startsWith("http"))
  .filter(l => !savedPages.includes(l))
  .filter(l => !failedPages.has(l))

if (pagesToSearch.length) {
  console.log(`There are ${pagesToSearch.length} pages to save...`);
  pagesToSearch = pagesToSearch.map(l => fetch(l)
    .then(r => new Promise((resolve, reject) => {
      try {
        resolve(r);
      } catch (error) {
        reject(l);
      }
    })));

  Promise.allSettled(pagesToSearch).then(results => {
    results.forEach(async (r) => {
      const uuid = randomUUID();

      if (r.status == "fulfilled") {
        let fileName = "";
        const save = { headers: {}, url: r.value.url };

        for (let [prop, value] of r.value.headers.entries())
          save.headers[prop] = value;

        if (r.value.ok) {
          linksDb.saved[uuid] = save;

          fileName = `pages/saved/${uuid}.html`;

          let v = await r.value.text();
          await writeFile(fileName, v, { flag: "w+" }, (err) => {
            if (err) throw err;
            console.log(`URL ${save.url} saved with UUID ${uuid}`);
          })
        }
        else {
          linksDb.failed.push(save);
          console.log(`Something went wrong with ${save.url}. Saving for further analysis...`)
        }
      }
      else {
        linksDb.failed.push(r.reason);
      }
    });
  }).finally(async () => {
    await fs.outputJson("pages/links-db.json", linksDb);
    console.log("Bye!")
  });
}
