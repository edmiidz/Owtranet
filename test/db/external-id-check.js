#!/usr/bin/env node
// Work-report keys (deliverables.external_id) against a real MySQL database:
// the unique index, and submitDeliverable() under simultaneous submissions.
// Called by upgrade-test.sh on the fresh and the upgraded database.
// Inserts throwaway users 900101+ and removes them afterwards. Exit 1 on failure.
const assert = require('node:assert');
const mysql = require('mysql2/promise');
const { submitDeliverable } = require('../../server/lib/deliverables');

const OWNER = 900101;
const OTHER_OWNER = 900102;
const SYSTEM = 1; // deliverables.user_id of every submission

(async () => {
  const db = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || process.env.MYSQL_PWD,
    database: process.env.DB_NAME,
    connectionLimit: 20,
  });
  const submit = (externalId, externalIdOwner, extra = {}) => submitDeliverable(
    { db, markdownToHtml: s => s, slugify: s => s.toLowerCase(), baseCurrency: 'USD' },
    { title: 'External id check', content: 'Throwaway report', amount: 5, nomineeUserId: OWNER,
      tags: ['owt-check', 'OWT-check'], externalId, externalIdOwner, ...extra });
  const clean = async () => {
    await db.query("DELETE FROM deliverables WHERE title = 'External id check'");
    await db.query("DELETE FROM tags WHERE slug = 'owt-check'");
    await db.query('DELETE FROM users WHERE id IN (?)', [[OWNER, OTHER_OWNER]]);
  };
  const count = async () => (await db.query(
    "SELECT COUNT(*) AS n FROM deliverables WHERE title = 'External id check'"))[0][0].n;

  let failed = 0;
  const check = async (label, fn) => {
    try { await fn(); console.log(`✓ ${label}`); } catch (e) { failed++; console.error(`✗ ${label}: ${e.message}`); }
  };
  let madeSystem = false;
  try {
    await clean();
    const [system] = await db.query('INSERT IGNORE INTO users (id, name, email, password, role) VALUES (?, ?, ?, ?, ?)',
      [SYSTEM, 'System', 'system@example.com', 'x', 'system']);
    madeSystem = system.affectedRows === 1;
    for (const id of [OWNER, OTHER_OWNER]) {
      await db.query("INSERT INTO users (id, name, email, password, role) VALUES (?, ?, ?, 'x', 'user')",
        [id, `Test ${id}`, `test${id}@example.com`]);
    }

    await check('unique index covers exactly (external_id_owner, external_id)', async () => {
      const [rows] = await db.query(
        `SELECT COLUMN_NAME AS c, NON_UNIQUE AS n FROM information_schema.STATISTICS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'deliverables'
            AND INDEX_NAME = 'uniq_deliverables_external_id' ORDER BY SEQ_IN_INDEX`);
      assert.deepStrictEqual(rows.map(r => [r.c, Number(r.n)]), [['external_id_owner', 0], ['external_id', 0]]);
    });

    await check('20 simultaneous submissions of one key create one report', async () => {
      for (let round = 0; round < 10; round++) {
        const before = await count();
        const results = await Promise.all(Array.from({ length: 20 }, () => submit(`check:race:${round}`, OWNER)));
        assert.strictEqual(results.filter(r => !r.duplicate).length, 1);
        assert.strictEqual(new Set(results.map(r => r.deliverable.id)).size, 1);
        assert.strictEqual(await count(), before + 1);
      }
    });

    await check('a resend with other content changes nothing', async () => {
      const first = await submit('check:resend', OWNER);
      const read = async () => JSON.stringify((await db.query(
        'SELECT * FROM deliverables WHERE id = ?', [first.deliverable.id]))[0][0]);
      const before = await read();
      const again = await submit('check:resend', OWNER, { amount: 999, content: 'Something else', tags: ['owt-new-tag'] });
      assert.strictEqual(again.duplicate, true);
      assert.deepStrictEqual(again.deliverable, first.deliverable);
      assert.strictEqual(await read(), before);
      const [tags] = await db.query("SELECT id FROM tags WHERE slug = 'owt-new-tag'");
      assert.strictEqual(tags.length, 0);
    });

    await check('another owner, or other letter case, is another key', async () => {
      const a = await submit('check:Case', OWNER);
      const b = await submit('check:case', OWNER);
      const c = await submit('check:Case', OTHER_OWNER);
      assert.deepStrictEqual([a, b, c].map(r => r.duplicate), [false, false, false]);
    });

    await check('reports without a key are never de-duplicated', async () => {
      const a = await submit(undefined, OWNER);
      const b = await submit(undefined, OWNER);
      assert.ok(!a.duplicate && !b.duplicate && a.deliverable.id !== b.deliverable.id);
    });
  } finally {
    await clean();
    if (madeSystem) await db.query('DELETE FROM users WHERE id = ?', [SYSTEM]);
    await db.end();
  }
  if (failed) { console.error(`${failed} external_id check(s) failed`); process.exit(1); }
  console.log('✅ external_id rules hold');
})().catch(e => { console.error(e); process.exit(1); });
