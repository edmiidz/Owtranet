const test = require('node:test');
const assert = require('node:assert');
const { submitDeliverable, normalizeExternalId, EXTERNAL_ID_MAX } = require('../server/lib/deliverables');

// The real unique index is tested on MySQL by test/db/external-id-check.js.

const REPORT = { title: 'Daily report', content: 'Some **work** done', nomineeUserId: 42, tags: ['a'] };
const KEYED = { ...REPORT, externalId: 'report:42:2026-12-01', externalIdOwner: 1 };
const STORED = { id: 7, title: 'First', amount: '12.50', status: 'approved', type: 'contribution', nominee_user_id: 42 };

// Answers the key lookups from `lookups` in turn, and fails INSERTs with `insertErrors` in turn.
function fakeDb({ lookups = [], insertErrors = [] } = {}) {
  const log = [];
  const execute = async (sql, params) => {
    if (/FROM deliverables WHERE external_id_owner/.test(sql)) {
      log.push('lookup');
      const row = lookups.shift();
      return [row ? [row] : []];
    }
    if (/INSERT INTO deliverables/.test(sql)) {
      log.push('insert');
      const code = insertErrors.shift();
      if (code) throw Object.assign(new Error(code), { code });
      const columns = sql.match(/\(([^)]+)\)/)[1].split(', ');
      log.row = Object.fromEntries(columns.map((c, i) => [c, params[i]]));
      return [{ insertId: 99 }];
    }
    if (/INSERT INTO deliverable_tags/.test(sql)) { log.push('tag'); return [{}]; }
    if (/SELECT id FROM tags/.test(sql)) return [[{ id: 5 }]];
    return [[]];
  };
  const step = name => async () => { log.push(name); };
  return {
    log,
    execute,
    getConnection: async () => ({
      execute, beginTransaction: step('begin'), commit: step('commit'), rollback: step('rollback'),
      release: () => log.push('release')
    })
  };
}
const submit = (db, report) => submitDeliverable(
  { db, markdownToHtml: s => `<p>${s}</p>`, slugify: s => s, baseCurrency: 'EUR' }, report);

test('normalizeExternalId: absent is fine, anything unusable is refused', () => {
  assert.strictEqual(normalizeExternalId(undefined), null);
  assert.strictEqual(normalizeExternalId('  run:1 '), 'run:1');
  assert.strictEqual(normalizeExternalId('x'.repeat(EXTERNAL_ID_MAX)).length, EXTERNAL_ID_MAX);
  // MySQL counts characters, so an emoji is one
  assert.ok(normalizeExternalId('🙂'.repeat(EXTERNAL_ID_MAX)));
  for (const bad of ['', '   ', null, 42, ['a'], {}, 'x'.repeat(EXTERNAL_ID_MAX + 1)]) {
    assert.throws(() => normalizeExternalId(bad), /external_id must be a string/);
  }
});

test('without a key: no lookup, both key columns NULL', async () => {
  const db = fakeDb();
  const r = await submit(db, REPORT);
  assert.strictEqual(r.duplicate, false);
  assert.deepStrictEqual(db.log.slice(), ['begin', 'insert', 'tag', 'commit', 'release']);
  assert.strictEqual(db.log.row.external_id, null);
  assert.strictEqual(db.log.row.external_id_owner, null);
  assert.strictEqual(db.log.row.status, 'pending_review'); // no amount
});

test('a new key is stored with its owner', async () => {
  const db = fakeDb();
  const r = await submit(db, { ...KEYED, amount: 10 });
  assert.deepStrictEqual(r, {
    duplicate: false,
    deliverable: { id: 99, title: 'Daily report', amount: 10, status: 'pending', category: 'contribution', nominee_user_id: 42 }
  });
  assert.strictEqual(db.log.row.external_id, KEYED.externalId);
  assert.strictEqual(db.log.row.external_id_owner, 1);
  assert.strictEqual(db.log.row.original_currency, 'EUR');
});

test('a known key returns the stored report and writes nothing', async () => {
  const db = fakeDb({ lookups: [STORED] });
  const r = await submit(db, KEYED);
  assert.deepStrictEqual(r, {
    duplicate: true,
    deliverable: { id: 7, title: 'First', amount: 12.5, status: 'approved', category: 'contribution', nominee_user_id: 42 }
  });
  assert.deepStrictEqual(db.log.slice(), ['lookup']);
});

test('losing the race to the same key returns the winner', async () => {
  for (const code of ['ER_DUP_ENTRY', 'ER_LOCK_DEADLOCK']) {
    const db = fakeDb({ lookups: [null, STORED], insertErrors: [code] });
    const r = await submit(db, KEYED);
    assert.strictEqual(r.duplicate, true);
    assert.strictEqual(r.deliverable.id, 7);
    assert.deepStrictEqual(db.log.slice(), ['lookup', 'begin', 'insert', 'rollback', 'release', 'lookup']);
  }
});

test('other errors are thrown after a rollback, and retries are limited', async () => {
  let db = fakeDb({ insertErrors: ['ER_DATA_TOO_LONG'] });
  await assert.rejects(submit(db, KEYED), { code: 'ER_DATA_TOO_LONG' });
  assert.deepStrictEqual(db.log.slice(-2), ['rollback', 'release']);

  db = fakeDb({ insertErrors: Array(10).fill('ER_LOCK_DEADLOCK') });
  await assert.rejects(submit(db, KEYED), { code: 'ER_LOCK_DEADLOCK' });
  assert.strictEqual(db.log.filter(x => x === 'insert').length, 3);
});

test('a key without an owner is refused (the index would ignore it)', async () => {
  await assert.rejects(submit(fakeDb(), { ...KEYED, externalIdOwner: undefined }), /externalIdOwner/);
});
