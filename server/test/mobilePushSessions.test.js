const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const mysql = require('mysql2/promise');
const sessions = require('../lib/mobilePushSessions');
const { signSession, verifySession } = require('../lib/sessionAuth');
const apns = require('../lib/apnsPush');
const fcm = require('../lib/fcmPush');

test('both provider payloads contain only generic workspace activity', () => {
  const event = { title: 'Fixture name', body: 'Fixture DM', data: { conversation_id: 12, url: '/private' }, badge: 7 };
  const android = fcm.buildMessage('device', event).message;
  assert.deepEqual(android.data, { kind: 'notification' });
  assert.deepEqual(android.notification, { title: 'Workspace activity', body: 'Open the app to view your updates.' });
  assert.equal(android.android.ttl, '0s');
  const ios = JSON.parse(apns.buildPayload(event));
  assert.deepEqual(ios, { aps: { alert: android.notification, sound: 'default' }, body: { kind: 'notification' } });
});

// Select a disposable MySQL 8 Unix socket or loopback port. Test-only schema and
// transport payloads remain local. Neither platform service is contacted.
const socketPath = process.env.OWTRANET_PUSH_TEST_SOCKET;
const testPort = process.env.OWTRANET_PUSH_TEST_PORT;
test('push leases remain scoped through session renewal, sign-out and token reassignment', { skip: !socketPath && !testPort }, async (t) => {
  const priorSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'synthetic-push-session-fixture';
  t.after(() => { if (priorSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = priorSecret; });
  const schema = 'owtranet_push_' + randomUUID().replaceAll('-', '');
  const target = socketPath ? { socketPath } : { host: '127.0.0.1', port: Number(testPort) };
  if (!socketPath) assert.ok(Number.isInteger(target.port) && target.port > 0 && target.port <= 65535);
  const options = { ...target, user: process.env.DB_USER || 'root', password: process.env.DB_PASSWORD || '' };
  const admin = await mysql.createConnection(options);
  await admin.query('CREATE DATABASE ' + schema);
  const db = mysql.createPool({ ...options, database: schema, multipleStatements: true });
  t.after(async () => {
    try { await db.end(); await admin.query('DROP DATABASE ' + schema); } finally { await admin.end(); }
  });
  const source = await fs.readFile(path.join(__dirname, '../../db/schema.sql'), 'utf8');
  await db.query(source);
  await db.execute(`INSERT INTO users (id,email,password,name,role) VALUES
    (2,'member@example.invalid','','Member','user'), (3,'other@example.invalid','','Other','user')`);
  const sign = (id, exp = '7d') => signSession({ id, email: id + '@example.invalid', session_version: 1 }, exp);
  const first = sign(2);
  const other = sign(3);
  const sameMember = sign(2);
  assert.notEqual(first, sameMember);
  const device = { platform: 'ios', push_token: 'a'.repeat(64), device_name: null, app_version: null };
  const bind = (jwt, d = device) => sessions.registerDevice(db, jwt, verifySession(jwt), d);
  const firstReceipt = await sessions.prepare(db, first, verifySession(first));
  assert.equal((await sessions.eligibleDevices(db, [2])).length, 0);
  assert.ok(await bind(first));
  const [firstReg] = await sessions.eligibleDevices(db, [2]);
  assert.ok(firstReg);
  assert.equal((await sessions.eligibleBatch(db, [firstReg])).length, 1);
  const [[lease]] = await db.execute(`SELECT TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), lease_expires_at) AS seconds
    FROM mobile_devices WHERE id=?`, [firstReg.id]);
  assert.ok(lease.seconds > 86390 && lease.seconds <= 86400);
  assert.ok(await bind(other));
  const [next] = await sessions.eligibleDevices(db, [3]);
  assert.ok(next.registration_version > firstReg.registration_version);
  assert.equal(await bind(first), false); // Delayed activation from the previous login.
  assert.deepEqual(await sessions.eligibleDevices(db, [2]), []);
  assert.deepEqual(await sessions.eligibleBatch(db, [firstReg]), []);
  assert.equal(await sessions.disableRejected(db, [firstReg]), 0);
  assert.ok(await sessions.revokeReceipt(db, firstReceipt.receipt));
  assert.ok(await sessions.revokeReceipt(db, firstReceipt.receipt));
  assert.equal(await bind(first), false);
  assert.equal((await sessions.eligibleBatch(db, [next])).length, 1);
  assert.equal(await sessions.revokeReceipt(db, 'bad'), false);

  // Returning to a saved account reuses its login and creates a fresh push
  // lease. An offline receipt or delayed registration for the previous visit
  // cannot change the newer registration on this device.
  const activationA = { ...device, activation: 'visit1' };
  const activationB = { ...device, activation: 'visit2' };
  const oldVisit = await sessions.prepare(db, first, verifySession(first), { activation: 'visit1' });
  assert.ok(await bind(first, activationA));
  assert.ok(await bind(first, activationB));
  assert.ok(await sessions.revokeReceipt(db, oldVisit.receipt));
  assert.equal(await bind(first, activationA), false);
  assert.equal((await sessions.eligibleDevices(db, [2])).length, 1);
  const resumed = await sessions.prepare(db, first, verifySession(first), { activation: 'visit2' });
  assert.ok(await sessions.revokeReceipt(db, resumed.receipt));
  assert.ok(await bind(other, { ...device, activation: 'resumeother' }));

  const otherDevice = { ...device, push_token: 'b'.repeat(64) };
  assert.ok(await bind(sameMember, otherDevice));
  assert.equal((await sessions.eligibleDevices(db, [2])).length, 1);
  await db.execute('UPDATE users SET session_version = session_version + 1 WHERE id = 2');
  assert.deepEqual(await sessions.eligibleDevices(db, [2]), []);
  assert.equal(await bind(sameMember, otherDevice), false);

  await db.execute("UPDATE users SET role = 'deactivated' WHERE id=3");
  assert.deepEqual(await sessions.eligibleDevices(db, [3]), []);
  await db.execute("UPDATE users SET role = 'user' WHERE id=3");
  await db.execute('UPDATE mobile_devices SET lease_expires_at=UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id=?', [next.id]);
  assert.deepEqual(await sessions.eligibleDevices(db, [3]), []);
  assert.ok(await bind(other, { ...device, activation: 'resumeother' }));
  const short = sign(3, '1h');
  assert.ok(await bind(short));
  const [[limited]] = await db.execute(`SELECT d.lease_expires_at = s.expires_at AS capped FROM mobile_devices d
    JOIN mobile_push_sessions s ON s.id = d.push_session_id WHERE d.id=?`, [next.id]);
  assert.equal(limited.capped, 1);
  await sessions.prepare(db, short, verifySession(short), { revoked: true });
  assert.equal(await bind(short), false);
  assert.deepEqual(await sessions.eligibleDevices(db, [3]), []);
});
