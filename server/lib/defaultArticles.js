/**
 * Default articles: forum posts every community gets, kept as Markdown in the
 * repo (content/articles/*.md) rather than in a database dump or a migration.
 *
 * At startup the server installs each article into the instance's forum,
 * authored by user 1 (System), with {{BASE_URL}}-style placeholders filled in
 * for this instance. So fresh installs and upgraded instances both get it,
 * with their own addresses in it. An instance can add its own in
 * $INSTANCE_DIR/articles/*.md (same format; an instance file with the same
 * slug replaces the stock one).
 *
 * Admins stay in charge of their forum:
 *   - an article an admin edited is never overwritten;
 *   - an article an admin deleted is never put back;
 *   - a post that already had the slug before the article shipped is adopted
 *     as-is and never changed.
 * When the repo's text changes, instances whose copy is untouched get the new
 * text (recorded in the post's version history as "default-article").
 *
 * Bookkeeping is one system_settings row per article, key
 * `default_article:<slug>`, value {"post_id": N, "hash": "<sha256>"}; hash is
 * null for an adopted post. Set DEFAULT_ARTICLES=off to skip all of this.
 *
 * File format: a front-matter block, then the Markdown body.
 *
 *   ---
 *   slug: connect-your-ai
 *   title: Connect your AI assistant to {{COMPANY_NAME}}
 *   tags: getting-started, api
 *   pinned: true
 *   ---
 *   Body with {{BASE_URL}} …
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STOCK_DIR = path.join(__dirname, '..', '..', 'content', 'articles');
const SYSTEM_USER_ID = 1;
const VIA = 'default-article';
const POST_COLUMNS = 'SELECT id, title, content, visibility, created_at, updated_at FROM posts';

function parseArticle(text, file = 'article') {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${file}: missing front matter`);
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z_]+):\s*(.*)$/i.exec(line.trim());
    if (kv) meta[kv[1].toLowerCase()] = kv[2].trim();
  }
  if (!meta.slug || !/^[a-z0-9-]{3,200}$/.test(meta.slug)) throw new Error(`${file}: slug must be lowercase letters, digits and hyphens`);
  if (!meta.title) throw new Error(`${file}: title is required`);
  return {
    slug: meta.slug,
    title: meta.title,
    tags: (meta.tags || '').split(',').map(t => t.trim()).filter(Boolean),
    pinned: /^(true|yes|1)$/i.test(meta.pinned || ''),
    body: m[2].replace(/^\s+/, '')
  };
}

/** Fill {{NAME}} placeholders. Unknown names are left as they are, to be noticed. */
function render(text, vars) {
  return String(text).replace(/\{\{\s*([A-Z_]+)\s*\}\}/g, (all, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : all);
}

function contentHash(title, content) {
  return crypto.createHash('sha256').update(`${title}\n${content}`).digest('hex');
}

/**
 * What to do for one article, given its bookkeeping row (or null), the post it
 * points at or that holds the slug (or null), and the hash of the text the repo
 * has now.
 *   insert — never installed and the slug is free
 *   adopt  — never installed, but a post already has the slug: record it, leave it alone
 *   update — installed, untouched by admins, and the repo's text changed
 *   skip   — anything else (up to date, edited, deleted, or adopted)
 */
function decide(record, post, newHash) {
  if (!record) return post ? 'adopt' : 'insert';
  if (!post) return 'skip'; // deleted by an admin: respect that
  if (!record.hash) return 'skip'; // adopted
  if (contentHash(post.title, post.content) !== record.hash) return 'skip'; // edited by an admin
  return record.hash === newHash ? 'skip' : 'update';
}

function readDir(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.md') && !f.startsWith('.') && f.toLowerCase() !== 'readme.md')
    .sort()
    .map(f => parseArticle(fs.readFileSync(path.join(dir, f), 'utf8'), f));
}

/** Stock articles, then the instance's ($INSTANCE_DIR/articles); an instance slug wins. */
function loadArticles({ stockDir = STOCK_DIR, instanceDir = process.env.INSTANCE_DIR } = {}) {
  const bySlug = new Map();
  for (const a of readDir(stockDir)) bySlug.set(a.slug, a);
  if (instanceDir) for (const a of readDir(path.join(instanceDir, 'articles'))) bySlug.set(a.slug, a);
  return [...bySlug.values()];
}

async function readRecord(db, key) {
  const [rows] = await db.execute('SELECT setting_value FROM system_settings WHERE setting_key = ?', [key]);
  if (!rows.length) return null;
  try { return JSON.parse(rows[0].setting_value); } catch { return null; }
}

async function writeRecord(db, key, value, title) {
  await db.execute(
    `INSERT INTO system_settings (setting_key, setting_value, description) VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [key, JSON.stringify(value), `Default article "${title}" (server/lib/defaultArticles.js)`.slice(0, 1000)]
  );
}

async function setTags(db, postId, tags, slugify) {
  for (const name of tags) {
    const tagSlug = slugify(name);
    if (!tagSlug) continue;
    await db.execute('INSERT IGNORE INTO tags (name, slug) VALUES (?, ?)', [name, tagSlug]);
    const [rows] = await db.execute('SELECT id FROM tags WHERE slug = ?', [tagSlug]);
    if (rows.length) await db.execute('INSERT IGNORE INTO post_tags (post_id, tag_id) VALUES (?, ?)', [postId, rows[0].id]);
  }
}

/**
 * Install or refresh every default article. Never throws: a failure is logged
 * and the server carries on.
 * @param {object} o
 * @param {object} o.db               mysql2 pool (recordRevision needs getConnection)
 * @param {(md: string) => string} o.markdownToHtml
 * @param {(s: string) => string} o.slugify   tag name → tag slug
 * @param {object} o.vars             placeholder values (BASE_URL, MCP_URL, COMPANY_NAME, …)
 * @param {object} [o.postRevisions]  server/lib/postRevisions
 */
async function installDefaultArticles({ db, markdownToHtml, slugify, vars, postRevisions = null, articles = null, log = console }) {
  const summary = { inserted: [], updated: [], adopted: [], skipped: [] };
  if (String(process.env.DEFAULT_ARTICLES || '').toLowerCase() === 'off') return summary;
  try {
    const [system] = await db.execute('SELECT id FROM users WHERE id = ?', [SYSTEM_USER_ID]);
    if (!system.length) {
      log.warn('[default articles] user 1 (System) is missing; load db/seed.sql. Skipping.');
      return summary;
    }
    for (const article of articles || loadArticles()) {
      const key = `default_article:${article.slug}`;
      try {
        const title = render(article.title, vars).slice(0, 500);
        const content = render(article.body, vars);
        const hash = contentHash(title, content);
        const record = await readRecord(db, key);
        const [posts] = record
          ? await db.execute(`${POST_COLUMNS} WHERE id = ?`, [record.post_id])
          : await db.execute(`${POST_COLUMNS} WHERE slug = ?`, [article.slug]);
        const post = posts[0] || null;
        const action = decide(record, post, hash);

        if (action === 'insert') {
          const [ins] = await db.execute(
            `INSERT INTO posts (user_id, title, content, content_html, slug, visibility, is_pinned)
             VALUES (?, ?, ?, ?, ?, 'all_members', ?)`,
            [SYSTEM_USER_ID, title, content, markdownToHtml(content), article.slug, article.pinned ? 1 : 0]
          );
          await setTags(db, ins.insertId, article.tags, slugify);
          if (postRevisions) await postRevisions.recordRevision(db, ins.insertId, { editedBy: SYSTEM_USER_ID, via: VIA });
          await writeRecord(db, key, { post_id: ins.insertId, hash }, title);
          summary.inserted.push(article.slug);
        } else if (action === 'adopt') {
          await writeRecord(db, key, { post_id: post.id, hash: null }, title);
          summary.adopted.push(article.slug);
        } else if (action === 'update') {
          if (postRevisions) await postRevisions.ensureBaseline(db, post);
          await db.execute(
            'UPDATE posts SET title = ?, content = ?, content_html = ? WHERE id = ?',
            [title, content, markdownToHtml(content), post.id]
          );
          if (postRevisions) {
            await postRevisions.recordRevision(db, post.id, { editedBy: SYSTEM_USER_ID, via: VIA, note: 'Updated to the latest default text' });
          }
          await writeRecord(db, key, { post_id: post.id, hash }, title);
          summary.updated.push(article.slug);
        } else {
          summary.skipped.push(article.slug);
        }
      } catch (e) {
        log.error(`[default articles] ${article.slug}: ${e.message}`);
      }
    }
    const changed = [...summary.inserted.map(s => `+${s}`), ...summary.updated.map(s => `~${s}`), ...summary.adopted.map(s => `=${s}`)];
    if (changed.length) log.log(`[default articles] ${changed.join(' ')}`);
  } catch (e) {
    log.error(`[default articles] skipped: ${e.message}`);
  }
  return summary;
}

module.exports = { parseArticle, render, contentHash, decide, loadArticles, installDefaultArticles, STOCK_DIR };
