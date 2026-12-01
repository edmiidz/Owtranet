const { createHash, createHmac } = require('node:crypto');

// A receipt can retire a single login's push registrations. It cannot open a
// workspace session or register a device. Only its digest is stored in MySQL.
const digest = value => createHash('sha256').update(value).digest();
// A saved login may be parked and reactivated on the same device. Give each
// activation a distinct lease, so a delayed sign-out only retires its own lease.
function sessionId(bearer, activation) {
  return digest(activation ? bearer + '\0' + activation : bearer);
}

async function prepare(db, bearer, claims, { revoked = false, activation } = {}) {
  const id = sessionId(bearer, activation);
  const receipt = createHmac('sha256', process.env.JWT_SECRET)
    .update('owtranet:revoke-mobile-push:').update(id).digest('hex');
  await db.execute(
    `INSERT INTO mobile_push_sessions (id, user_id, session_version, expires_at, receipt_hash, revoked)
     VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE revoked = GREATEST(mobile_push_sessions.revoked, VALUES(revoked))`,
    [id, claims.userId, claims.sv, new Date(claims.exp * 1000).toISOString().slice(0, 19).replace('T', ' '), digest(receipt), revoked ? 1 : 0]
  );
  return { receipt, receipt_id: digest(receipt).toString('hex'), expires_at: claims.exp };
}

async function revokeReceipt(db, receipt) {
  if (typeof receipt !== 'string' || !/^[a-f0-9]{64}$/.test(receipt)) return false;
  await db.execute('UPDATE mobile_push_sessions SET revoked = 1 WHERE receipt_hash = ?', [digest(receipt)]);
  return true; // Idempotent for expired and already retired sessions.
}

async function registerDevice(db, bearer, claims, device) {
  // Also support clients that register directly. Inactive legacy rows have no
  // session binding until their owner authenticates and actually registers.
  await prepare(db, bearer, claims, { activation: device.activation });
  // Reserve the token without activating or reassigning an existing row.
  // The conditional update serializes an old in-flight request with a newer
  // login that already registered the same physical device.
  await db.execute(
    `INSERT INTO mobile_devices (user_id, push_token, is_active) VALUES (?, ?, 0)
     ON DUPLICATE KEY UPDATE id = mobile_devices.id`, [claims.userId, device.push_token]);
  const [r] = await db.execute(
    `UPDATE mobile_devices d
       JOIN mobile_push_sessions s ON s.id = ?
       JOIN users u ON u.id = s.user_id AND u.session_version = s.session_version
       LEFT JOIN mobile_push_sessions prior ON prior.id = d.push_session_id
        SET d.user_id = s.user_id, d.platform = ?, d.device_name = ?, d.app_version = ?,
            d.is_active = 1, d.last_seen_at = UTC_TIMESTAMP(), d.push_session_id = s.id,
            d.lease_expires_at = LEAST(s.expires_at, UTC_TIMESTAMP() + INTERVAL 1 DAY),
            d.registration_version = d.registration_version + 1
      WHERE d.push_token = ? AND s.revoked = 0 AND s.expires_at > UTC_TIMESTAMP()
        AND u.account_type = 'human' AND u.role IN ('user','moderator','admin')
        AND (prior.id IS NULL OR prior.registration_order <= s.registration_order)`,
    [sessionId(bearer, device.activation), device.platform, device.device_name, device.app_version, device.push_token]
  );
  return r.affectedRows > 0;
}

async function eligibleDevices(db, userIds) {
  if (!userIds.length) return [];
  const [devices] = await db.query(
    `SELECT d.id, d.user_id, d.platform, d.push_token, d.registration_version
       FROM mobile_devices d JOIN mobile_push_sessions s ON s.id = d.push_session_id AND s.user_id = d.user_id
       JOIN users u ON u.id = d.user_id AND u.session_version = s.session_version
      WHERE d.user_id IN (?) AND u.account_type = 'human' AND u.role IN ('user','moderator','admin')
        AND d.is_active = 1 AND s.revoked = 0
        AND d.lease_expires_at > UTC_TIMESTAMP() AND s.expires_at > UTC_TIMESTAMP()`, [userIds]);
  return devices;
}

// Recheck the selected registration after provider setup and immediately
// before each batch. A registration selected under an older login is skipped.
async function eligibleBatch(db, batch) {
  const byId = new Map(batch.map(d => [d.id, d]));
  const current = await eligibleDevices(db, [...new Set(batch.map(d => d.user_id).filter(Boolean))]);
  return current.filter(d => {
    const selected = byId.get(d.id);
    return selected && selected.user_id === d.user_id && selected.push_token === d.push_token
      && selected.registration_version === d.registration_version;
  });
}

const alert = Object.freeze({ title: 'Workspace activity', body: 'Open the app to view your updates.' });

async function disableRejected(db, devices) {
  let disabled = 0;
  for (const device of devices) {
    const [result] = await db.execute(
      'UPDATE mobile_devices SET is_active = 0 WHERE id = ? AND registration_version = ? AND is_active = 1',
      [device.id, device.registration_version]);
    disabled += result.affectedRows;
  }
  return disabled;
}

module.exports = { prepare, revokeReceipt, registerDevice, sessionId, eligibleDevices, eligibleBatch, disableRejected, alert };
