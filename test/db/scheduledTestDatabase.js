// Explicit opt-in only. Each test creates and drops a uniquely named schema on
// this disposable local server, independent of application DB_* settings.
const socketPath = process.env.OWTRANET_SCHEDULED_TEST_SOCKET;
const portValue = process.env.OWTRANET_SCHEDULED_TEST_PORT;
let testDatabaseConfig = null;
if (socketPath) {
  testDatabaseConfig = { socketPath, user: 'root' };
} else if (portValue) {
  const port = Number(portValue);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('OWTRANET_SCHEDULED_TEST_PORT must be a local TCP port (1-65535)');
  }
  testDatabaseConfig = { host: '127.0.0.1', port, user: 'root' };
}
module.exports = { testDatabaseConfig };
