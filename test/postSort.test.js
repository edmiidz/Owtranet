const test = require('node:test');
const assert = require('node:assert');
const { postSort, activityKind } = require('../server/lib/postSort');

test('unknown or missing sort falls back to recent', () => {
  assert.strictEqual(postSort(undefined).sort, 'recent');
  assert.strictEqual(postSort('p.id; DROP TABLE posts').sort, 'recent');
  assert.strictEqual(postSort('__proto__').sort, 'recent');
  assert.strictEqual(postSort('recent').orderBy, 'p.created_at DESC');
});

test('activity sort adds last_activity_at and orders by it', () => {
  const s = postSort('activity');
  assert.match(s.extraColumns, /AS last_activity_at/);
  assert.match(s.extraColumns, /edited_via != 'baseline'/);
  assert.match(s.orderBy, /^last_activity_at DESC/);
  assert.strictEqual(postSort('recent').extraColumns, '');
});

test('minor edits do not count as activity', () => {
  assert.match(postSort('activity').extraColumns, /pr\.is_minor = 0/);
});

test('oldest sort is supported (the mobile app offers it)', () => {
  assert.strictEqual(postSort('oldest').orderBy, 'p.created_at ASC');
});

test('activityKind', () => {
  const created_at = '2026-12-01T10:00:00Z';
  // Revision 1 is written right after the INSERT: still "created".
  assert.strictEqual(activityKind({ created_at, last_edited_at: '2026-12-01T10:00:01Z' }), 'created');
  assert.strictEqual(activityKind({ created_at, last_edited_at: null, last_comment_at: null }), 'created');
  assert.strictEqual(activityKind({ created_at, last_edited_at: '2026-12-03T09:00:00Z' }), 'edited');
  assert.strictEqual(activityKind({ created_at, last_edited_at: '2026-12-01T10:00:00Z', last_comment_at: '2026-12-02T08:00:00Z' }), 'comment');
  assert.strictEqual(activityKind({ created_at, last_edited_at: '2026-12-04T08:00:00Z', last_comment_at: '2026-12-02T08:00:00Z' }), 'edited');
});
