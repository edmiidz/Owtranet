// Unit tests for server/lib/defaultArticles.js and the stock articles in
// content/articles. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseArticle, render, contentHash, decide, loadArticles, installDefaultArticles } = require('../server/lib/defaultArticles');

const VARS = {
  BASE_URL: 'https://intranet.example.com',
  MCP_URL: 'https://intranet.example.com/api/mcp',
  COMPANY_NAME: 'Example Co',
  COMPANY_SHORT_NAME: 'Example',
  SITE_NAME: 'Example Co Intranet',
  CONNECTOR_TITLE: 'Example',
  CONNECTOR_NAME: 'example'
};

test('parses front matter and body', () => {
  const a = parseArticle('---\nslug: hello-world\ntitle: Hi {{COMPANY_NAME}}\ntags: a, b\npinned: true\n---\nBody\n');
  assert.deepEqual(a, { slug: 'hello-world', title: 'Hi {{COMPANY_NAME}}', tags: ['a', 'b'], pinned: true, body: 'Body\n' });
  assert.throws(() => parseArticle('no front matter'), /front matter/);
  assert.throws(() => parseArticle('---\nslug: Bad Slug\ntitle: x\n---\n'), /slug/);
  assert.throws(() => parseArticle('---\nslug: ok-slug\n---\n'), /title/);
});

test('render fills known placeholders and leaves unknown ones visible', () => {
  assert.equal(render('{{BASE_URL}}/x {{ COMPANY_NAME }} {{NOPE}}', VARS), 'https://intranet.example.com/x Example Co {{NOPE}}');
});

test('decide: insert, adopt, update, and respect admins', () => {
  const post = { title: 'T', content: 'old' };
  const oldHash = contentHash('T', 'old');
  const newHash = contentHash('T', 'new');
  assert.equal(decide(null, null, newHash), 'insert');
  assert.equal(decide(null, post, newHash), 'adopt');
  assert.equal(decide({ post_id: 1, hash: oldHash }, post, newHash), 'update');
  assert.equal(decide({ post_id: 1, hash: oldHash }, post, oldHash), 'skip', 'up to date');
  assert.equal(decide({ post_id: 1, hash: oldHash }, { title: 'T', content: 'edited' }, newHash), 'skip', 'edited by an admin');
  assert.equal(decide({ post_id: 1, hash: oldHash }, null, newHash), 'skip', 'deleted by an admin');
  assert.equal(decide({ post_id: 1, hash: null }, post, newHash), 'skip', 'adopted');
});

test('every stock article parses and uses only known placeholders', () => {
  const articles = loadArticles({ instanceDir: '' });
  assert.ok(articles.some(a => a.slug === 'connect-your-ai'));
  for (const a of articles) {
    const out = render(`${a.title}\n${a.body}`, VARS);
    assert.doesNotMatch(out, /\{\{\s*[A-Z_]+\s*\}\}/, `${a.slug} has an unknown placeholder`);
    // Links go to this community ({{BASE_URL}}) or to well-known public sites, never to one instance.
    const hosts = [...out.matchAll(/https?:\/\/([^/\s)"'`]+)/g)].map(m => m[1]);
    for (const h of hosts) {
      assert.ok(['intranet.example.com', 'claude.ai', 'github.com'].includes(h), `${a.slug} links to ${h}`);
    }
  }
});

test('instance articles are added, and replace stock ones with the same slug', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'owt-articles-'));
  fs.mkdirSync(path.join(dir, 'articles'));
  fs.writeFileSync(path.join(dir, 'articles', 'a.md'), '---\nslug: connect-your-ai\ntitle: Ours\n---\nx');
  fs.writeFileSync(path.join(dir, 'articles', 'b.md'), '---\nslug: house-rules\ntitle: Rules\n---\ny');
  const bySlug = Object.fromEntries(loadArticles({ instanceDir: dir }).map(a => [a.slug, a]));
  assert.equal(bySlug['connect-your-ai'].title, 'Ours');
  assert.ok(bySlug['house-rules']);
});

/** A tiny fake pool: posts, system_settings, tags, post_tags. */
function fakeDb() {
  const s = { posts: [], settings: new Map(), tags: [], postTags: [], nextId: 100 };
  async function execute(sql, p = []) {
    if (/FROM users WHERE id = \?/.test(sql)) return [[{ id: 1 }]];
    if (/FROM system_settings WHERE setting_key/.test(sql)) {
      return [s.settings.has(p[0]) ? [{ setting_value: s.settings.get(p[0]) }] : []];
    }
    if (/INSERT INTO system_settings/.test(sql)) { s.settings.set(p[0], p[1]); return [{}]; }
    if (/FROM posts WHERE id = \?/.test(sql)) return [s.posts.filter(x => x.id === p[0]).map(x => ({ ...x }))];
    if (/FROM posts WHERE slug = \?/.test(sql)) return [s.posts.filter(x => x.slug === p[0]).map(x => ({ ...x }))];
    if (/INSERT INTO posts/.test(sql)) {
      const id = s.nextId++;
      s.posts.push({ id, user_id: p[0], title: p[1], content: p[2], content_html: p[3], slug: p[4], is_pinned: p[5] });
      return [{ insertId: id }];
    }
    if (/UPDATE posts SET title/.test(sql)) {
      const post = s.posts.find(x => x.id === p[3]);
      Object.assign(post, { title: p[0], content: p[1], content_html: p[2] });
      return [{ affectedRows: 1 }];
    }
    if (/INSERT IGNORE INTO tags/.test(sql)) { if (!s.tags.find(t => t.slug === p[1])) s.tags.push({ id: s.tags.length + 1, name: p[0], slug: p[1] }); return [{}]; }
    if (/SELECT id FROM tags WHERE slug/.test(sql)) return [s.tags.filter(t => t.slug === p[0])];
    if (/INSERT IGNORE INTO post_tags/.test(sql)) { s.postTags.push(p); return [{}]; }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  return { execute, state: s };
}

const quiet = { log() {}, warn() {}, error(m) { throw new Error(m); } };
const article = (body) => [{ slug: 'connect-your-ai', title: 'Connect to {{COMPANY_NAME}}', tags: ['ai'], pinned: false, body }];
const opts = (db, body) => ({ db, articles: article(body), vars: VARS, markdownToHtml: md => `<p>${md}</p>`, slugify: x => x, log: quiet });

test('install inserts once, refreshes untouched copies, and leaves edited or deleted ones alone', async () => {
  const db = fakeDb();
  let r = await installDefaultArticles(opts(db, 'Go to {{BASE_URL}}'));
  assert.deepEqual(r.inserted, ['connect-your-ai']);
  assert.equal(db.state.posts.length, 1);
  assert.equal(db.state.posts[0].title, 'Connect to Example Co');
  assert.equal(db.state.posts[0].content, 'Go to https://intranet.example.com');
  assert.equal(db.state.posts[0].user_id, 1);

  r = await installDefaultArticles(opts(db, 'Go to {{BASE_URL}}'));
  assert.deepEqual(r.skipped, ['connect-your-ai'], 'second run changes nothing');

  r = await installDefaultArticles(opts(db, 'Now open {{BASE_URL}}/connect-your-ai'));
  assert.deepEqual(r.updated, ['connect-your-ai'], 'repo text changed, copy untouched → refreshed');
  assert.match(db.state.posts[0].content, /connect-your-ai$/);

  db.state.posts[0].content = 'An admin rewrote this';
  r = await installDefaultArticles(opts(db, 'Newer text'));
  assert.deepEqual(r.skipped, ['connect-your-ai']);
  assert.equal(db.state.posts[0].content, 'An admin rewrote this');

  db.state.posts.length = 0; // an admin deleted it
  r = await installDefaultArticles(opts(db, 'Newer text'));
  assert.deepEqual(r.skipped, ['connect-your-ai']);
  assert.equal(db.state.posts.length, 0, 'not put back');
});

test('install adopts a post that already holds the slug and never changes it', async () => {
  const db = fakeDb();
  db.state.posts.push({ id: 5, title: 'Hand-made', content: 'mine', slug: 'connect-your-ai' });
  let r = await installDefaultArticles(opts(db, 'x'));
  assert.deepEqual(r.adopted, ['connect-your-ai']);
  r = await installDefaultArticles(opts(db, 'y'));
  assert.deepEqual(r.skipped, ['connect-your-ai']);
  assert.equal(db.state.posts[0].content, 'mine');
});

test('DEFAULT_ARTICLES=off skips everything', async () => {
  process.env.DEFAULT_ARTICLES = 'off';
  try {
    const db = fakeDb();
    await installDefaultArticles(opts(db, 'x'));
    assert.equal(db.state.posts.length, 0);
  } finally {
    delete process.env.DEFAULT_ARTICLES;
  }
});
