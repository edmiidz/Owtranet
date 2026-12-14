import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const source = fileURLToPath(new URL('../../', import.meta.url));
export const LOCAL_TOKEN = 'synthetic-local-member-token';
export const HOSTED_SECRET = 'synthetic-hosted-client-secret-123456';
export const HOSTED_API_TOKEN = 'synthetic-hosted-api-credential-123456';

export async function startLoopback(t, handler) {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

// Both entry points can read configuration before the first call. Copy only
// the public program files so neither entry point can load a developer's .env.
export function isolatedPackage(t) {
  const home = mkdtempSync(path.join(tmpdir(), 'owtranet-mcp-test-'));
  const cwd = path.join(home, 'mcp-webmail');
  for (const name of ['package.json', 'index.js', 'http.js', 'lib', 'scripts']) {
    cpSync(path.join(source, name), path.join(cwd, name), { recursive: true });
  }
  symlinkSync(path.join(source, 'node_modules'), path.join(cwd, 'node_modules'), 'junction');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, cwd };
}

async function startHosted(t, cwd, env) {
  const child = spawn(process.execPath, ['http.js'], {
    cwd, env: { ...env, MCP_WEBMAIL_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  const exit = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exit;
  });
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(5000) }),
    exit.then(([code]) => { throw new Error(`Hosted entry point exited (${code}): ${errors}`); })
  ]);
  const match = line.match(/listening on (http:\/\/127\.0\.0\.1:\d+\/\S+)/);
  if (!match || new URL(match[1]).port === '0') throw new Error(`Missing bound port in: ${line}`);
  return match[1];
}

export async function openClient(t, { mode, origin, env = {} }) {
  const upstream = new URL(origin);
  if (upstream.protocol !== 'http:' || upstream.hostname !== '127.0.0.1') {
    throw new Error('Test upstream must be a loopback HTTP fixture');
  }
  const { home, cwd } = isolatedPackage(t);
  const childEnv = { ...env, HOME: home, USERPROFILE: home, INTRANET_BASE_URL: origin };
  let transport;
  let url;
  if (mode === 'stdio') {
    execFileSync(process.execPath, ['--input-type=module', '-e',
      `import { saveToken } from './lib/api.js'; await saveToken(${JSON.stringify(LOCAL_TOKEN)});`],
    { cwd, env: childEnv, timeout: 5000 });
    transport = new StdioClientTransport({ command: process.execPath, args: ['index.js'], cwd, env: childEnv });
  } else if (mode === 'http') {
    url = await startHosted(t, cwd, {
      MCP_WEBMAIL_API_TOKEN: HOSTED_API_TOKEN, MCP_WEBMAIL_SECRET: HOSTED_SECRET, ...childEnv
    });
    transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${HOSTED_SECRET}` } }
    });
  } else {
    throw new Error(`Unknown test transport: ${mode}`);
  }
  const client = new Client({ name: 'owtranet-fixture', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport);
  return { client, transport, url, home };
}
