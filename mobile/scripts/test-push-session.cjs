// Run with the mobile package's TypeScript dependency. No native APIs or
// platform push services are contacted.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { createHash } = require('node:crypto');

function load(file, replacements) {
  const source = path.join(__dirname, '..', file);
  const js = ts.transpileModule(fs.readFileSync(source, 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    reportDiagnostics: true,
  });
  assert.equal(js.diagnostics.length, 0);
  const m = new Module(source);
  m.require = name => { assert.ok(name in replacements, name); return replacements[name]; };
  m._compile(js.outputText, source);
  return m.exports;
}

function storage() {
  const values = new Map();
  return { values, get: async k => values.get(k) || null,
    set: async (k, v) => { values.set(k, v); }, remove: async k => { values.delete(k); } };
}

test('offline sign-out survives restart and cannot send a new login to the original workspace', async () => {
  const normal = storage(), secure = storage(), calls = [];
  const first = { token: 'fixture.claims.' + 'a'.repeat(43), workspaceUrl: 'https://first.example.invalid' };
  const next = { token: 'fixture.claims.' + 'b'.repeat(43), workspaceUrl: 'https://second.example.invalid' };
  const hash = k => createHash('sha256').update(k).digest('hex');
  const proof = token => ({ receipt: hash(token), receipt_id: hash(hash(token)), expires_at: Math.floor(Date.now()/1000) + 3600 });
  let current = first, offline = false, wrongAck = false, beforePrepare;
  const http = {
    async post(url, body, options) {
      const auth = options.headers?.Authorization;
      calls.push({url, body, auth});
      if (offline) throw new Error('Offline fixture');
      if (url.endsWith('/push-session')) {
        const data = proof(auth.slice(7));
        if (beforePrepare) await beforePrepare();
        return { status: 200, data };
      }
      return { status: wrongAck ? 200 : 204 };
    },
    async delete(url, options) {
      calls.push({url, auth: options.headers.Authorization});
      if (offline) throw new Error('Offline fixture');
      return { status: 204 };
    },
  };
  const mocks = {
    axios: http,
    '@react-native-async-storage/async-storage': { getItem: normal.get, setItem: normal.set, removeItem: normal.remove },
    'expo-secure-store': { getItemAsync: secure.get, setItemAsync: secure.set, deleteItemAsync: secure.remove },
  };
  const session = () => current;
  let client = load('src/lib/pushReceipts.ts', mocks);
  assert.equal(await client.preparePush(first, session), true);
  await client.activatePush(first, { push_token: 'synthetic', platform: 'ios' });
  offline = true;
  current = { ...first, token: null };
  await client.retirePush(first);
  await client.retryPushRevocations(session);
  const index = () => JSON.parse(normal.values.get('intranet.pushReceipts.v1'));
  assert.equal(index()[0].pending, true);
  assert.equal(JSON.stringify(index()).includes(first.token), false);
  assert.equal(JSON.stringify(index()).includes(proof(first.token).receipt), false);
  assert.equal([...secure.values.values()].includes(first.token), false);

  client = load('src/lib/pushReceipts.ts', mocks);
  current = next;
  offline = false;
  assert.equal(await client.preparePush(next, session), true);
  wrongAck = true;
  await client.retryPushRevocations(session);
  assert.equal(index().length, 2); // A successful non-ack response keeps the receipt.
  wrongAck = false;
  await client.retryPushRevocations(session);
  assert.deepEqual(index().map(e => [e.workspace,e.pending]), [[next.workspaceUrl,false]]);
  const revocations = calls.filter(x => x.url.endsWith('/push-session/revoke'));
  assert.ok(revocations.length >= 3);
  for (const call of revocations) {
    assert.equal(call.url, first.workspaceUrl + '/api/mobile/push-session/revoke');
    assert.equal(call.auth, undefined);
    assert.deepEqual(call.body, { receipt: proof(first.token).receipt });
  }

  let release, entered;
  const wait = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  beforePrepare = () => { entered(); return wait; };
  const late = client.preparePush(next, session);
  await started;
  current = first;
  release();
  assert.equal(await late, false);
  await client.retryPushRevocations(session);
  assert.deepEqual(index(), []);
  assert.equal(secure.values.size, 0);
});

test('every sign-out clears the local login, presented alerts and badge while the workspace is offline', async () => {
  const normal = storage(), secure = storage(), retired = [], presented = [];
  let state;
  const pending = [];
  // Match Zustand's snapshot semantics; an old state object is immutable
  // after a setter publishes a new state.
  const zustand = { create(init) {
    state = init(patch => { state = {...state,...patch}; }, () => state);
    return { getState: () => state };
  } };
  const auth = load('src/stores/auth.ts', {
    zustand,
    'expo-constants': { expoConfig: { extra: { defaultWorkspaceUrl: 'https://a.example.invalid' } } },
    'expo-notifications': {
      async dismissAllNotificationsAsync() { presented.push('clear'); },
      async setBadgeCountAsync(n) { presented.push(n); },
      clearLastNotificationResponse() { presented.push('tap'); },
    },
    'expo-secure-store': { getItemAsync: secure.get, setItemAsync: secure.set, deleteItemAsync: secure.remove },
    '@react-native-async-storage/async-storage': { getItem: normal.get, setItem: normal.set, removeItem: normal.remove },
    '@/lib/pushReceipts': {
      async retirePush(scope) { retired.push([scope.workspaceUrl, scope.token]); },
      async retryPushRevocations(current) { pending.push(current().token); },
    },
  }).useAuthStore;
  await auth.getState().login('first', { id: 1, role: 'user' });
  const leaving = auth.getState().logout();
  assert.equal(auth.getState().token, null);
  await leaving;
  assert.equal(await secure.get('intranet.token'), null);
  assert.equal(await normal.get('intranet.user'), null);
  assert.deepEqual(retired[0], ['https://a.example.invalid','first']);
  assert.deepEqual(presented, ['clear',0,'tap']);
  await auth.getState().login('second', {id: 2, role: 'user'});
  const saved = auth.getState().activeKey;
  const originalActivation = auth.getState().pushActivation;
  auth.getState().beginAddAccount();
  assert.equal(auth.getState().token, null);
  await auth.getState().setWorkspaceUrl('https://b.example.invalid');
  assert.equal(auth.getState().token, null);
  assert.equal(auth.getState().workspaceUrl, 'https://b.example.invalid');
  assert.deepEqual(retired[1], ['https://a.example.invalid','second']);
  await auth.getState().login('another', { id: 3, role: 'user' });
  assert.equal(auth.getState().accounts.length, 2);
  await auth.getState().switchAccount(saved);
  assert.equal(auth.getState().token, 'second');
  assert.equal(auth.getState().workspaceUrl, 'https://a.example.invalid');
  assert.notEqual(auth.getState().pushActivation, originalActivation);
  await auth.getState().logout();
  assert.equal(auth.getState().token, 'another');
  assert.equal(auth.getState().accounts.length, 1);
  assert.ok(pending.includes(null));
});
