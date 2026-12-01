/**
 * Mobile push — one entry point, routed per platform:
 *   Android  → server/lib/fcmPush.js  (FCM HTTP v1, FCM registration tokens)
 *   iOS      → server/lib/apnsPush.js (APNs HTTP/2, raw APNs device tokens)
 *
 * The app registers whatever getDevicePushTokenAsync() returns on its platform
 * (POST /api/mobile/devices), so the token shape decides the sender: 64 hex
 * chars is APNs, anything longer is FCM. The platform column is a hint only —
 * a mislabelled row still goes to the sender that can actually deliver it.
 */
const { eligibleDevices } = require('./mobilePushSessions');
const fcm = require('./fcmPush');
const apns = require('./apnsPush');

/**
 * @param {object} db mysql2/promise pool
 * @param {number|number[]} userIds
 * @returns {Promise<{sent:number, failed:number, disabled:number}>}
 */
async function sendPushToUsers(db, userIds) {
  const ids = (Array.isArray(userIds) ? userIds : [userIds]).filter(Boolean);
  if (ids.length === 0) return { sent: 0, failed: 0, disabled: 0 };

  const devices = await eligibleDevices(db, ids);
  return sendToDevices(db, devices);
}

async function sendToDevices(db, devices) {
  const ios = devices.filter(d => apns.isApnsToken(d.push_token));
  const android = devices.filter(d => !apns.isApnsToken(d.push_token) && fcm.isPushToken(d.push_token));
  const [a, b] = await Promise.all([
    android.length ? fcm.sendToDevices(db, android) : { sent: 0, failed: 0, disabled: 0 },
    ios.length ? apns.sendToDevices(db, ios) : { sent: 0, failed: 0, disabled: 0 }
  ]);
  return { sent: a.sent + b.sent, failed: a.failed + b.failed, disabled: a.disabled + b.disabled };
}

/** Accepts either token shape at registration time. */
function isPushToken(t) {
  return apns.isApnsToken(t) || fcm.isPushToken(t);
}

/**
 * Can this server actually deliver a push to this device token? An APNs token
 * needs APNs configured and an FCM token needs FCM credentials. A registered
 * device on an instance without push credentials receives nothing.
 */
function canDeliverTo(t) {
  if (apns.isApnsToken(t)) return apns.isConfigured();
  if (fcm.isPushToken(t)) return fcm.isConfigured();
  return false;
}

function normalizePushToken(token) {
  return apns.isApnsToken(token) ? token.toLowerCase() : token;
}

module.exports = { sendPushToUsers, sendToDevices, isPushToken, normalizePushToken, canDeliverTo };
