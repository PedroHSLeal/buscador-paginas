import { readFile, writeFile } from "node:fs/promises";

import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { JSDOM } from "jsdom";

const turndown = new TurndownService();

const linksDb = await fs.readJson("pages/links-db.json");

// TODO: colocar um limitador de "corte" da lista, pra quem sabe, paralelizar esse processo
let linksEntries = Object.entries(linksDb.saved);

for (const [fileName, data] of linksEntries) {
  try {
    let fileContent = await readFile(`pages/saved/${fileName}.html`, { encoding: "utf8" });

    let doc = new JSDOM(fileContent, { url: data.redirectUrl ?? data.sourceUrl });
    let reader = new Readability(doc.window.document);
    let article = reader.parse();

    if (article) {
      await fs.writeJson(`pages/extracted/${fileName}.json`, article);
      await writeFile(`pages/markdowned/${fileName}.md`, turndown.turndown(article.content));

      linksDb.saved[fileName].processed = true;
    }
    else {
      linksDb.saved[fileName].processed = false;
      // TODO: marcar no db quando uma extracao deu errado
    }
  } catch (error) {
    linksDb.saved[fileName].processed = false;
    // TODO: marcar no db quando uma extracao deu errado
    console.error(error);
  }
}

// vale a pena depois mexer no links-db.json, para que ele seja um db especifico de cada etapa? e daí conforme as etapas vao avancando, eu vou apagando os arquivos pra liberar mais espaco?
await fs.writeJson("pages/links-db.json", linksDb);
