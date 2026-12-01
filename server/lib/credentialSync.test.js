const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Writable } = require('node:stream');
const test = require('node:test');
const { syncLegacyMailboxPassword, syncNextcloudPassword } = require('./credentialSync');

function fakeProcess({ exitCode = 0, error, inputError } = {}) {
  const calls = [];
  const spawnProcess = (file, args, options) => {
    const call = { file, args, options, input: '' };
    calls.push(call);
    const child = new EventEmitter();
    if (options.stdio[0] === 'pipe') {
      child.stdin = new Writable({
        write(chunk, encoding, callback) {
          call.input += chunk.toString();
          callback(inputError);
        },
      });
    }
    setImmediate(() => {
      if (error) child.emit('error', error);
      else child.emit('close', exitCode, null);
    });
    return child;
  };
  return { spawnProcess, calls };
}

test('mail synchronization hands chpasswd exactly one record through stdin', async () => {
  const process = fakeProcess();
  const password = "night shift: Zoë's mail";
  await syncLegacyMailboxPassword('dev-intranet', password, process.spawnProcess);
  assert.equal(process.calls.length, 1);
  const [call] = process.calls;
  assert.equal(call.file, 'sudo');
  assert.deepEqual(call.args, ['-n', '--', 'chpasswd']);
  assert.equal(call.options.shell, false);
  assert.deepEqual(call.options.stdio, ['pipe', 'ignore', 'ignore']);
  assert.deepEqual(Object.keys(call.options.env), ['PATH']);
  assert.equal(call.input, `dev-intranet:${password}\n`);
});

test('mail synchronization rejects values that cannot be represented as one record', async () => {
  const process = fakeProcess();
  await assert.rejects(syncLegacyMailboxPassword('dev:intranet', 'testing', process.spawnProcess),
    /Invalid mailbox password synchronization record/);
  for (const password of ['testing\n', 'testing\r', 'testing\0']) {
    await assert.rejects(syncLegacyMailboxPassword('dev-intranet', password, process.spawnProcess),
      /Invalid mailbox password synchronization record/);
  }
  assert.equal(process.calls.length, 0);
});

test('calendar synchronization gives occ an account argument and passes only OC_PASS through sudo', async () => {
  const process = fakeProcess();
  const password = "Zoë's calendar password";
  await syncNextcloudPassword('dev.calendar', password, process.spawnProcess);
  assert.equal(process.calls.length, 1);
  const [call] = process.calls;
  assert.equal(call.file, 'sudo');
  assert.deepEqual(call.args, [
    '-n', '--preserve-env=OC_PASS', '-u', 'www-data', '--',
    'php', '/var/www/nextcloud/occ', 'user:resetpassword', '--password-from-env', '--', 'dev.calendar',
  ]);
  assert.equal(call.options.shell, false);
  assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'ignore']);
  assert.deepEqual(Object.keys(call.options.env), ['PATH', 'OC_PASS']);
  assert.equal(call.options.env.OC_PASS, password);
  assert.equal(call.input, '');
});

test('calendar synchronization validates inputs before invoking sudo', async () => {
  const process = fakeProcess();
  await assert.rejects(syncNextcloudPassword('', 'testing', process.spawnProcess),
    /Invalid calendar password synchronization input/);
  await assert.rejects(syncNextcloudPassword('dev.calendar', 'testing\0', process.spawnProcess),
    /Invalid calendar password synchronization input/);
  assert.equal(process.calls.length, 0);
});

test('credential sync emits safe errors for spawn, exit and stdin failures', async () => {
  const rawError = new Error('synthetic sensitive details');
  const launchFailure = fakeProcess({ error: rawError });
  const childFailure = fakeProcess({ exitCode: 1 });
  const inputFailure = fakeProcess({ inputError: rawError });
  await assert.rejects(syncNextcloudPassword('dev.calendar', 'testing', launchFailure.spawnProcess),
    { message: 'Could not start password synchronization' });
  await assert.rejects(syncNextcloudPassword('dev.calendar', 'testing', childFailure.spawnProcess),
    { message: 'Password synchronization failed (exit 1)' });
  await assert.rejects(syncLegacyMailboxPassword('dev-intranet', 'testing', inputFailure.spawnProcess),
    { message: 'Could not write password synchronization input' });
});
