// SMTP responses and database errors may contain an envelope, a body or the full
// SQL statement. Only known transport categories and numeric SMTP status belong
// in aggregate operational logs.
const safeCodes = new Set([
  'EAUTH', 'EENVELOPE', 'EMESSAGE', 'ECONNECTION', 'ESOCKET', 'ETIMEDOUT',
  'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETLS',
  'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT', 'ER_DUP_ENTRY', 'ENOENT',
]);

function mailFailureCode(error) {
  const code = safeCodes.has(error?.code) ? error.code : 'OTHER';
  const smtp = error?.responseCode;
  return Number.isInteger(smtp) && smtp >= 400 && smtp <= 599 ? `${code} SMTP ${smtp}` : code;
}

module.exports = { mailFailureCode };
