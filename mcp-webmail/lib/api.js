import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash, randomUUID } from 'node:crypto';

// Read lazily so entrypoints can set INTRANET_BASE_URL before the first request.
export const BASE_URL = process.env.INTRANET_BASE_URL || 'https://intranet.example.com';
export function instanceOrigin() {
  const url = new URL(process.env.INTRANET_BASE_URL || BASE_URL);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Set INTRANET_BASE_URL to the Owtranet origin, including its scheme and optional port.');
  }
  return url.origin;
}

function tokenPath(origin) {
  const key = createHash('sha256').update(origin).digest('hex');
  return path.join(os.homedir(), '.config', 'owtranet', 'webmail', key + '.token');
}

export function loadToken(origin = instanceOrigin()) {
  try {
    const token = fs.readFileSync(tokenPath(origin), 'utf8').trim();
    if (token) return token;
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`Cannot read the saved webmail login for ${origin}.`);
  }
  throw new Error(`No saved webmail login for ${origin}. Set INTRANET_BASE_URL and run "npm run login" in mcp-webmail/.`);
}

export function saveToken(token, origin = instanceOrigin()) {
  if (typeof token !== 'string' || !token || /\s/.test(token)) throw new Error('Login returned an invalid token.');
  const destination = tokenPath(origin);
  fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const temporary = destination + '.' + randomUUID();
  try {
    fs.writeFileSync(temporary, token, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, destination);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return destination;
}

export function requestTimeoutMs() {
  const value = Number(process.env.MCP_WEBMAIL_TIMEOUT_MS ?? 30000);
  if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
    throw new Error('Set MCP_WEBMAIL_TIMEOUT_MS to an integer from 1 to 2147483647 milliseconds.');
  }
  return value;
}

function httpFailure(status, { savedSession, uncertainDraft, paged }) {
  if (status === 401 || status === 403) {
    const action = savedSession
      ? 'Run "npm run login" in mcp-webmail/ again.'
      : 'Check the mailbox service credential and configured mailbox owner on Owtranet.';
    return `Webmail authentication failed (HTTP ${status}). ${action}`;
  }
  if (status === 404) {
    return 'Webmail resource not found (HTTP 404). Check the linked mailbox and requested item.';
  }
  if (status === 400 && paged) {
    return 'Webmail rejected the page request (HTTP 400). Continue with the cursor from the same folder and search, or restart from the first page.';
  }
  if (status === 409 && paged) {
    return 'The mailbox has changed and this sequence is no longer valid (HTTP 409). Restart from the first page without a cursor.';
  }
  if (status >= 300 && status < 400) {
    return `Webmail returned a redirect (HTTP ${status}). Check INTRANET_BASE_URL.`;
  }
  if (status === 429) return 'Webmail is rate limited (HTTP 429). Try again later.';
  return `Webmail request failed (HTTP ${status}).${status >= 500 ? uncertainDraft : ''}`;
}

export async function webmailRequest(pathSuffix, { method = 'GET', query, body, token, signal } = {}) {
  const savedSession = token === undefined;
  const origin = instanceOrigin();
  if (savedSession) token = loadToken(origin);
  const url = new URL(pathSuffix, origin);
  if (url.origin !== origin) throw new Error('Invalid webmail API destination.');
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, value);
      }
    }
  }

  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const timeoutMs = requestTimeoutMs();
  const deadline = new AbortController();
  const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  const uncertainDraft = method === 'POST' ? ' Check the Drafts folder before retrying.' : '';
  let status;
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: requestSignal,
      redirect: 'manual'
    });
    if (res.ok) return await res.json();
    status = res.status;
  } catch (error) {
    if (signal?.aborted) throw new Error(`Webmail request cancelled.${uncertainDraft}`);
    if (deadline.signal.aborted) {
      throw new Error(`Webmail request timed out after ${timeoutMs} ms.${uncertainDraft}`);
    }
    if (error instanceof SyntaxError) {
      throw new Error(`Webmail returned invalid JSON. Check the upstream API.${uncertainDraft}`);
    }
    throw new Error(`Webmail connection failed. Check the upstream API and INTRANET_BASE_URL.${uncertainDraft}`);
  } finally {
    clearTimeout(timer);
    // Release any unread error body without echoing its contents to the MCP caller.
    deadline.abort();
  }

  throw new Error(httpFailure(status, { savedSession, uncertainDraft, paged: query?.page }));
}
