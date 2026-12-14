import readline from 'readline';
import { instanceOrigin, requestTimeoutMs, saveToken } from '../lib/api.js';

const KEY_ENTER = ['\n', '\r'];
const KEY_CTRL_D = '';
const KEY_CTRL_C = '';
const KEY_BACKSPACE = ['', ''];

function askEmail(promptText) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.once('close', () => reject(new Error('Login cancelled before an account was selected.')));
    rl.once('SIGINT', () => rl.close());
    rl.question(promptText, (answer) => {
      resolve(answer.trim());
      rl.close();
    });
  });
}

function askPassword(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('No TTY available for masked password input. Set INTRANET_PASSWORD instead.'));
      return;
    }

    process.stdout.write(promptText);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let password = '';

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };

    function onData(chunk) {
      for (const char of chunk) {
        if (KEY_ENTER.includes(char) || char === KEY_CTRL_D) {
          cleanup();
          process.stdout.write('\n');
          resolve(password);
          return;
        }
        if (char === KEY_CTRL_C) {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Login cancelled'));
          return;
        }
        if (KEY_BACKSPACE.includes(char)) {
          if (password.length > 0) {
            password = Array.from(password).slice(0, -1).join('');
            process.stdout.write('\b \b');
          }
        } else {
          password += char;
          process.stdout.write('*');
        }
      }
    }

    stdin.on('data', onData);
  });
}

async function main() {
  const origin = instanceOrigin();
  console.log(`Signing in to ${origin} ...`);
  const email = process.env.INTRANET_EMAIL || (await askEmail('Intranet email or username: '));
  const password = process.env.INTRANET_PASSWORD || (await askPassword('Password: '));

  const deadline = AbortSignal.timeout(requestTimeoutMs());
  let data;
  try {
    const res = await fetch(new URL('/api/auth/login', origin), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }), signal: deadline, redirect: 'error'
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`Login failed (HTTP ${res.status}). Check your credentials and account status on this instance.`);
    }
    data = await res.json();
  } catch (error) {
    if (deadline.aborted) throw new Error(`Login to ${origin} timed out.`);
    throw error;
  }
  const location = saveToken(data?.token, origin);
  console.log(`Signed in as ${data.user?.email || email} on ${origin}. Token saved to ${location}.`);
  console.log('Use the same INTRANET_BASE_URL when starting the stdio client.');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
