import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { stat, readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { isolatedPackage, startLoopback } from './support/loopback.js';

const exec = promisify(execFile);

test('login and smoke CLI select the instance and report failed calls', async t => {
  const { cwd, home } = isolatedPackage(t);
  const first = 'member-one@example.invalid';
  const second = 'member-two@example.invalid';
  const origins = new Map();
  const calls = [];
  for (const email of [first, second]) {
    const origin = await startLoopback(t, async (req, res) => {
      calls.push({ email, url: req.url });
      if (req.url === '/api/auth/login') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const login = JSON.parse(body);
        if (login.email !== email || login.password !== 'fixture') res.writeHead(401).end('{}');
        else res.end(JSON.stringify({ token: 'session-' + email, user: { email } }));
      } else if (req.url === '/api/webmail/mailboxes' && req.headers.authorization === 'Bearer session-' + email) {
        res.end(JSON.stringify({ mailboxes: [{ name: email, path: 'INBOX', flags: [], children: [] }] }));
      } else res.writeHead(404).end('{}');
    });
    origins.set(email, origin);
  }
  const run = (email, script, args = [], extra = {}) => exec(process.execPath, ['scripts/' + script + '.js', ...args], {
    cwd, env: { HOME: home, USERPROFILE: home, INTRANET_BASE_URL: origins.get(email), ...extra }, timeout: 15000
  });
  const login = (email, password = 'fixture') =>
    run(email, 'login', [], { INTRANET_EMAIL: email, INTRANET_PASSWORD: password });
  const smoke = email => run(email, 'smoke-test', ['--call', 'list_mailboxes', '{}']);

  const config = path.join(home, '.config', 'owtranet');
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'webmail-token'), 'legacy-synthetic');
  assert.match((await run(first, 'smoke-test')).stdout, /tools\/list/);
  await assert.rejects(smoke(first), err => err.code === 1 && err.stdout.includes('No saved webmail login'));
  assert.deepEqual(calls, []);
  for (const email of [first, second]) {
    const { stdout } = await login(email);
    const tokenPath = stdout.match(/Token saved to (.+)\.\r?$/m)?.[1];
    assert.equal(await readFile(tokenPath, 'utf8'), 'session-' + email);
    if (process.platform !== 'win32') assert.equal((await stat(tokenPath)).mode & 0o777, 0o600);
    assert.ok(!stdout.includes('session-'));
    assert.match((await smoke(email)).stdout, new RegExp(email.replaceAll('.', '\\.')));
  }
  await assert.rejects(login(first, 'wrong'), err => err.code === 1 && err.stderr.includes('HTTP 401'));
  assert.ok((await smoke(first)).stdout.includes(first)); // An unsuccessful refresh preserves the active login.
  await assert.rejects(run(first, 'smoke-test', ['--call', 'get_message', '{}']), { code: 1 });
  await assert.rejects(run(first, 'smoke-test', ['--call', 'get_message', '[']), { code: 1 });
});

test('login times out while reading an incomplete synthetic response', async t => {
  const { cwd, home } = isolatedPackage(t);
  const origin = await startLoopback(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
  });
  await assert.rejects(exec(process.execPath, ['scripts/login.js'], {
    cwd, env: { HOME: home, USERPROFILE: home, INTRANET_BASE_URL: origin, INTRANET_EMAIL: 'me@example.invalid',
      INTRANET_PASSWORD: 'fixture', MCP_WEBMAIL_TIMEOUT_MS: '200' }, timeout: 5000
  }), err => err.code === 1 && err.stderr.includes('timed out'));
});
