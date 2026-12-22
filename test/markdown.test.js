const test = require('node:test');
const assert = require('node:assert');
const { markdownToHtml, generateSlug } = require('../server/lib/markdown');

test('markdownToHtml renders, links wiki titles and strips scripts', () => {
  const html = markdownToHtml('# My Title\n\n[[Some Post]] and [out](https://example.com)\n\n<script>alert(1)</script>');
  assert.match(html, /<h1 id="my-title">My Title<\/h1>/);
  assert.match(html, /data-wiki-title="Some Post"/);
  assert.match(html, /href="https:\/\/example\.com" target="_blank" rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /script/);
});

test('markdownToHtml keeps the number an ordered list starts at', () => {
  assert.match(markdownToHtml('7. Example answer'), /<ol start="7">\s*<li>Example answer<\/li>/);
  assert.match(markdownToHtml('7) Example answer'), /<ol start="7">\s*<li>Example answer<\/li>/);
  // A list that resumes after a paragraph
  const html = markdownToHtml('1. One\n2. Two\n\nA paragraph.\n\n3. Three');
  assert.deepStrictEqual(html.match(/<ol[^>]*>/g), ['<ol>', '<ol start="3">']);
});

test('generateSlug', () => {
  assert.strictEqual(generateSlug('Hello, Big World!'), 'hello-big-world');
});
