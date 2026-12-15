import { test } from "node:test";
import assert from "node:assert/strict";

import { convertToMarkdown } from "./convert-to-markdown.mjs";

test("convertToMarkdown returns { processed: false } when conversion fails", async () => {
  const result = await convertToMarkdown("<p>hi</p>", "not-a-valid-url");

  assert.equal(result.processed, false);
});

test("convertToMarkdown extracts article and markdown from a readable page", async () => {
  const paragraph = "Some long paragraph of meaningful content. ".repeat(50);
  const html = `<html><head><title>My Article</title></head><body><article><h1>Title</h1><p>${paragraph}</p></article></body></html>`;

  const result = await convertToMarkdown(html, "https://example.com/a");

  assert.equal(result.processed, true);
  assert.ok(result.article);
  assert.ok(result.markdown.includes("Some long paragraph of meaningful content"));
});

test("convertToMarkdown does not retain jsdom internals in its result", async () => {
  const result = await convertToMarkdown("<html><body><p>x</p></body></html>", "https://example.com/");

  assert.deepEqual(Object.keys(result).sort(), ["article", "markdown", "processed"]);
});

test("convertToMarkdown stays silent on malformed css instead of dumping stack traces", async () => {
  // Real pages routinely carry css jsdom cannot parse. Left unconfigured, jsdom
  // forwards each failure to console.error with a full stack trace, which across
  // thousands of pages buries the errors that actually matter.
  const html = `<html><head><style>.a { color: red; } @@@ { }</style></head>`
    + `<body><article><p>${"Readable sentence for the extractor. ".repeat(40)}</p></article></body></html>`;

  const original = { error: console.error, warn: console.warn, log: console.log };
  const captured = [];
  console.error = (...args) => captured.push(args.join(" "));
  console.warn = (...args) => captured.push(args.join(" "));
  console.log = (...args) => captured.push(args.join(" "));

  try {
    await convertToMarkdown(html, "https://example.com/a");
  } finally {
    Object.assign(console, original);
  }

  assert.deepEqual(captured, [], `expected no console output, got: ${captured.join("\n")}`);
});

test("convertToMarkdown recovers a short article the default threshold rejects", async () => {
  const html = `<html><head><title>Nota curta</title></head><body>`
    + `<nav><a href="/">Início</a><a href="/sobre">Sobre</a></nav>`
    + `<article><h1>Nota curta</h1><p>${"Uma frase de conteúdo real da notícia. ".repeat(6)}</p></article>`
    + `</body></html>`;

  const result = await convertToMarkdown(html, "https://example.com/nota");

  assert.equal(result.processed, true);
  assert.match(result.markdown, /Uma frase de conteúdo real da notícia/);
  assert.doesNotMatch(result.markdown, /Sobre/);
});

test("convertToMarkdown captures div-built pages without their header and footer", async () => {
  const items = Array.from({ length: 8 }, (_, i) => `<div class="item"><span>Produto ${i}</span> <span>descrição do item número ${i}</span></div>`).join("");
  const html = `<html><head><title>Catálogo</title><meta name="description" content="Lista"></head><body>`
    + `<header>Logo e menu do site</header><main>${items}</main><footer>Rodapé com copyright</footer>`
    + `</body></html>`;

  const result = await convertToMarkdown(html, "https://example.com/catalogo");

  assert.equal(result.processed, true);
  assert.ok(["readability", "fallback"].includes(result.article.extraction));
  assert.match(result.markdown, /^# Catálogo/);
  assert.match(result.markdown, /Produto 7/);
  assert.doesNotMatch(result.markdown, /Rodapé|Logo e menu/);
});

test("convertToMarkdown still reports a near-empty page as unreadable", async () => {
  const result = await convertToMarkdown("<html><body><main><p>Carregando…</p></main></body></html>", "https://example.com/");

  assert.equal(result.processed, false);
});

test("convertToMarkdown keeps lazy-loaded images", async () => {
  const paragraph = "Texto longo e significativo do artigo. ".repeat(40);
  const html = `<html><head><title>Fotos</title></head><body><article><h1>Fotos</h1>`
    + `<p>${paragraph}</p><img src="data:image/gif;base64,R0lGOD" data-src="/img/foto.jpg" alt="foto">`
    + `<p>${paragraph}</p></article></body></html>`;

  const result = await convertToMarkdown(html, "https://example.com/a/");

  assert.match(result.markdown, /!\[foto\]\(https:\/\/example\.com\/img\/foto\.jpg\)/);
});

test("convertToMarkdown opens with the title and byline as atx markdown", async () => {
  const paragraph = "Some long paragraph of meaningful content. ".repeat(50);
  const html = `<html><head><title>My Article</title><meta name="author" content="Ana Souza"></head><body>`
    + `<article><h1>My Article</h1><p>${paragraph}</p><h2>Section</h2><p>${paragraph}</p>`
    + `<pre><code>const x = 1;</code></pre></article></body></html>`;

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.equal(markdown.match(/^# My Article$/gm)?.length, 1);
  assert.match(markdown, /_Ana Souza_/);
  assert.match(markdown, /^## Section$/m);
  assert.match(markdown, /```\nconst x = 1;\n```/);
});

test("convertToMarkdown writes compact list markers", async () => {
  const paragraph = "Some long paragraph of meaningful content. ".repeat(20);
  const html = `<html><head><title>L</title></head><body><article><p>${paragraph}</p>`
    + `<ul><li>um</li><li>dois</li></ul><ol><li>primeiro</li><li>segundo</li></ol></article></body></html>`;

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /^- um\n- dois$/m);
  assert.match(markdown, /^1\. primeiro\n2\. segundo$/m);
});

const filler = "Texto do artigo com bastante conteúdo útil para o leitor. ".repeat(20);
const page = (inner) => `<html><head><title>T</title></head><body><article><p>${filler}</p>${inner}<p>${filler}</p></article></body></html>`;

test("convertToMarkdown renders a simple table as a gfm pipe table", async () => {
  const html = page(`<table><caption>Horários</caption><thead><tr><th>Linha</th><th>Partida</th></tr></thead>`
    + `<tbody><tr><td>A | B</td><td><b>8h</b></td></tr><tr><td>C</td><td>9h</td></tr></tbody></table>`);

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /_Horários_\n\n\| Linha \| Partida \|\n\| --- \| --- \|\n\| A \\\| B \| \*\*8h\*\* \|\n\| C \| 9h \|/);
});

test("convertToMarkdown gives a headerless table an empty header row", async () => {
  const html = page(`<table><tr><td>chave</td><td>valor</td></tr><tr><td>cor</td><td>azul</td></tr></table>`);

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /\|  \|  \|\n\| --- \| --- \|\n\| chave \| valor \|\n\| cor \| azul \|/);
});

test("convertToMarkdown keeps tables with merged cells as html", async () => {
  const html = page(`<table><tr><th colspan="2">Grupo</th></tr><tr><td>x</td><td>y</td></tr></table>`);

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /<table>[\s\S]*colspan="2"[\s\S]*<\/table>/);
});

test("convertToMarkdown unwraps one-column layout tables", async () => {
  const html = page(`<table><tr><td><p>Bloco um</p></td></tr><tr><td><p>Bloco dois</p></td></tr></table>`);

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /Bloco um\n\nBloco dois/);
  assert.doesNotMatch(markdown, /\| Bloco/);
});

test("convertToMarkdown joins multi-paragraph cells onto one line", async () => {
  const html = page(`<table><tr><th>a</th><th>b</th></tr><tr><td><p>um</p><p>dois</p></td><td>x</td></tr></table>`);

  const { markdown } = await convertToMarkdown(html, "https://example.com/a");

  assert.match(markdown, /\| um<br>dois \| x \|/);
});
