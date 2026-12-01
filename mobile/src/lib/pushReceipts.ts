import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import axios from 'axios';

export type PushScope = { workspaceUrl: string; token: string | null; pushActivation?: string };
type Entry = { id: string; workspace: string; tag: string; activation?: string; expires: number; pending: boolean };
type Receipt = { receipt: string; receipt_id: string; expires_at: number };

const INDEX = 'intranet.pushReceipts.v1';
const secretKey = (id: string) => 'intranet.pushRevoke.' + id;
const endpoint = (ws: string, suffix: string) => ws.replace(/\/+$/, '') + '/api/mobile/' + suffix;
let writing = Promise.resolve();

// The prefix identifies this login locally without retaining an access token.
const tag = (token: string | null) => token?.split('.')[2]?.slice(0, 22) || '';
const matches = (entry: Entry, scope: PushScope) =>
  !!scope.token && entry.workspace === scope.workspaceUrl && entry.tag === tag(scope.token) && entry.activation === scope.pushActivation;

function edit<T>(fn: (entries: Entry[]) => Promise<T>): Promise<T> {
  const operation = writing.then(async () => {
    const before = await AsyncStorage.getItem(INDEX) || '[]';
    const entries: Entry[] = JSON.parse(before);
    const value = await fn(entries);
    const after = JSON.stringify(entries);
    if (after !== before) await AsyncStorage.setItem(INDEX, after);
    return value;
  });
  writing = operation.then(() => {}, () => {});
  return operation;
}

export async function preparePush(scope: PushScope, current: () => PushScope) {
  const headers = { Authorization: `Bearer ${scope.token}` };
  const { data } = await axios.post<Receipt>(endpoint(scope.workspaceUrl, 'push-session'), { activation: scope.pushActivation }, { headers, timeout: 10000 });
  if (!/^[a-f0-9]{64}$/.test(data.receipt) || !/^[a-f0-9]{64}$/.test(data.receipt_id) ||
      !Number.isSafeInteger(data.expires_at)) throw new Error('Invalid push receipt');
  return edit(async entries => {
    // Save the disable-only capability before sending the registration request.
    await SecureStore.setItemAsync(secretKey(data.receipt_id), data.receipt);
    let entry = entries.find(e => e.id === data.receipt_id && e.workspace === scope.workspaceUrl);
    if (!entry) {
      entry = { id: data.receipt_id, workspace: scope.workspaceUrl, tag: tag(scope.token), activation: scope.pushActivation,
        expires: data.expires_at, pending: false };
      entries.push(entry);
    }
    if (!matches(entry, current())) entry.pending = true;
    return !entry.pending;
  });
}

export async function retirePush(scope: PushScope) {
  if (!scope.token) return;
  // Best effort for older clients which registered this session before they
  // could save a receipt. Only the disable-only receipt survives sign-out.
  void axios.delete(endpoint(scope.workspaceUrl, 'push-session'), {
    params: { activation: scope.pushActivation }, headers: { Authorization: `Bearer ${scope.token}` }, timeout: 10000,
  }).catch(() => {});
  await edit(async entries => {
    for (const entry of entries) if (matches(entry, scope)) entry.pending = true;
  });
}

let flushing: Promise<void> | null = null;
let again = false;
export function retryPushRevocations(current: () => PushScope): Promise<void> {
  if (flushing) { again = true; return flushing; }
  async function pass() {
    const pending = await edit(async entries => {
      for (const entry of entries) if (!matches(entry, current())) entry.pending = true;
      return entries.filter(e => e.pending);
    });
    await Promise.all(pending.map(async entry => {
      try {
        const receipt = await SecureStore.getItemAsync(secretKey(entry.id));
        if (Date.now() < (entry.expires + 86400) * 1000) {
          if (!receipt) return;
          // Use the recorded workspace and a scoped capability. This request
          // never receives the bearer of whoever is signed in now.
          const ack = await axios.post(endpoint(entry.workspace, 'push-session/revoke'), { receipt }, { timeout: 10000 });
          if (ack.status !== 204) return;
        }
        await edit(async entries => {
          const idx = entries.findIndex(e => e.id === entry.id && e.workspace === entry.workspace && e.pending);
          if (idx < 0) return;
          await SecureStore.deleteItemAsync(secretKey(entry.id));
          entries.splice(idx, 1);
        });
      } catch { /* Next launch, foreground transition or timer retries. */ }
    }));
  }
  flushing = (async () => {
    do { again = false; await pass(); } while (again);
  })().finally(() => { flushing = null; });
  return flushing;
}

export async function activatePush(scope: PushScope, body: { push_token: string; platform: string; device_name?: string; app_version?: string }) {
  await axios.post(endpoint(scope.workspaceUrl, 'devices'), { ...body, activation: scope.pushActivation }, {
    headers: { Authorization: `Bearer ${scope.token}` }, timeout: 10000,
  });
}
