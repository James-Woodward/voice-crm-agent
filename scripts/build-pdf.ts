/**
 * Builds docs/technical-notes.pdf from docs/technical-notes.md: Markdown → HTML with a print
 * stylesheet → Chromium page.pdf. Images are resolved relative to docs/.
 *   npm run pdf
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { marked } from 'marked';
import { chromium } from 'playwright';

const SRC = resolve('docs/technical-notes.md');
const HTML_OUT = resolve('docs/.technical-notes.html');
const PDF_OUT = resolve('docs/technical-notes.pdf');

const CSS = `
  @page { size: A4; margin: 15mm 16mm 15mm 16mm; }
  body { font: 10pt/1.45 "Segoe UI", system-ui, -apple-system, Roboto, sans-serif; color: #1d2430; }
  h1 { font-size: 21pt; margin: 0 0 2pt; }
  h1 + p { color: #5d6775; margin-top: 0; }
  h2 { font-size: 13.5pt; margin: 14pt 0 5pt; padding-bottom: 3pt; border-bottom: 1px solid #dde1e7; break-after: avoid; }
  h3 { font-size: 11.5pt; margin: 12pt 0 4pt; break-after: avoid; }
  p, li { orphans: 3; widows: 3; }
  p:has(+ ul), p:has(+ ol) { break-after: avoid; }
  code { font: 9pt ui-monospace, Consolas, monospace; background: #f1f3f5; padding: 0 3px; border-radius: 3px; }
  pre { background: #f6f7f9; border: 1px solid #e3e6ea; border-radius: 6px; padding: 8px 10px; font-size: 8.5pt; line-height: 1.4; white-space: pre-wrap; break-inside: avoid; }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 6pt 0 10pt; font-size: 9.5pt; }
  tr { break-inside: avoid; }
  th, td { border: 1px solid #dde1e7; padding: 4px 7px; text-align: left; vertical-align: top; }
  th { background: #f6f7f9; }
  img { max-width: 100%; border: 1px solid #dde1e7; border-radius: 6px; break-inside: avoid; }
  figure { margin: 8pt 0; break-inside: avoid; }
  figcaption { font-size: 9pt; color: #5d6775; margin-top: 3pt; }
  blockquote { margin: 6pt 0; padding: 2pt 10pt; border-left: 3px solid #e8590c; color: #3b4452; }
  .page-break { break-before: page; }
`;

const md = readFileSync(SRC, 'utf8');
const body = await marked.parse(md);
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><base href="${pathToFileURL(resolve('docs')).href}/"><title>Voice CRM Agent — technical notes</title><style>${CSS}</style></head><body>${body}</body></html>`;
writeFileSync(HTML_OUT, html);

const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(pathToFileURL(HTML_OUT).href, { waitUntil: 'load' });
await page.pdf({
  path: PDF_OUT,
  format: 'A4',
  printBackground: true,
  margin: { top: '15mm', bottom: '15mm', left: '16mm', right: '16mm' },
  displayHeaderFooter: true,
  headerTemplate: '<span></span>',
  footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#888">Voice CRM Agent — technical notes · <span class="pageNumber"></span>/<span class="totalPages"></span></div>',
});
await browser.close();
console.log(`wrote ${PDF_OUT}`);
