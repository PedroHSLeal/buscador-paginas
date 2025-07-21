let fileContainingLinks = (await $`cat links.txt`).toString();
fileContainingLinks = fileContainingLinks.replaceAll("\r", "").split("\n");

let linksDb = await fs.readJson("pages/links-db.json");

let savedPages = new Set(Object.values(linksDb.saved).map(o => o.sourceUrl));
let failedPages = new Set([
  ...linksDb.failed.filter(f => typeof f == "object").map(f => f?.sourceUrl),
  ...linksDb.failed.filter(f => typeof f == "string")
]);

let pagesToSearch = fileContainingLinks.filter(l => l.startsWith("http"))
                                       .filter(l => !([...savedPages, ...failedPages.values()]).includes(l))

console.log(pagesToSearch)
console.log(pagesToSearch.length);

savedPages.forEach(sp => sp.startsWith("https://coroot.com") ? console.log("tá no saved: " + sp) : undefined)
failedPages.forEach(sp => sp.startsWith("https://coroot.com") ? console.log("tá no failed: " + sp) : undefined)
