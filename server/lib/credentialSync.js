const { spawn } = require('node:child_process');

function runSudo(args, { input, environment, spawnProcess }) {
  return new Promise((resolve, reject) => {
    // Discard subprocess output and avoid attaching raw errors to application
    // logs. The subprocess handles credentials even though argv does not.
    let child;
    try {
      child = spawnProcess('sudo', ['-n', ...args], {
        shell: false,
        env: { PATH: process.env.PATH, ...environment },
        stdio: [input === undefined ? 'ignore' : 'pipe', 'ignore', 'ignore'],
      });
    } catch {
      reject(new Error('Could not start password synchronization'));
      return;
    }
    child.once('error', () => reject(new Error('Could not start password synchronization')));
    child.once('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Password synchronization failed (${signal || `exit ${code}`})`));
    });
    if (input !== undefined) {
      child.stdin.once('error', () => reject(new Error('Could not write password synchronization input')));
      child.stdin.end(input);
    }
  });
}

async function syncLegacyMailboxPassword(username, password, spawnProcess = spawn) {
  // chpasswd reads username:password records. A colon is valid in the
  // password, but only the final newline may delimit a record.
  if (typeof username !== 'string' || !username || /[:\r\n\0]/.test(username)
      || typeof password !== 'string' || !password || /[\r\n\0]/.test(password)) {
    throw new Error('Invalid mailbox password synchronization record');
  }
  await runSudo(['--', 'chpasswd'], { input: `${username}:${password}\n`, spawnProcess });
}

async function syncNextcloudPassword(username, password, spawnProcess = spawn) {
  if (typeof username !== 'string' || !username || /[\r\n\0]/.test(username)
      || typeof password !== 'string' || !password || password.includes('\0')) {
    throw new Error('Invalid calendar password synchronization input');
  }
  // Symfony Console treats the account name after -- as an operand.
  await runSudo([
    '--preserve-env=OC_PASS', '-u', 'www-data', '--',
    'php', '/var/www/nextcloud/occ', 'user:resetpassword', '--password-from-env', '--', username,
  ], { environment: { OC_PASS: password }, spawnProcess });
}

module.exports = { syncLegacyMailboxPassword, syncNextcloudPassword };
