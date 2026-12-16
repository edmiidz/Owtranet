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

test('generateSlug', () => {
  assert.strictEqual(generateSlug('Hello, Big World!'), 'hello-big-world');
});
