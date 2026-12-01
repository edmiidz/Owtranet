// Hosted Streamable-HTTP entrypoint for the Owtranet webmail MCP.
//
// Runs on the intranet box under PM2 (owtranet-webmail-mcp) and is reverse-proxied
// by nginx at https://intranet.example.com/mcp/webmail so ElevenLabs agents (or any
// remote MCP client) can use the same read/search/draft tools as the local stdio
// server in index.js.
//
// Differences from index.js:
//   * Auth to THIS server: every request must carry the shared secret
//     (MCP_WEBMAIL_SECRET) as `Authorization: Bearer <secret>`. ElevenLabs sends
//     its "Secret Token" that way.
//   * Auth to the intranet API: a separate service token is limited by Owtranet
//     to the five webmail read/search/draft routes on one configured mailbox.
//   * Stateless: a fresh Server + transport per request, plain JSON responses
//     without an SSE stream.
//
// Config (mcp-webmail/.env, chmod 600 — see .env.example):
//   MCP_WEBMAIL_SECRET    required  shared bearer secret for callers
//   MCP_WEBMAIL_API_TOKEN required  separate service credential provisioned on Owtranet
//   MCP_WEBMAIL_PORT      default 3010
//   MCP_WEBMAIL_PATH      default /mcp/webmail
//   INTRANET_BASE_URL      default http://127.0.0.1:3006 (the local app, not HTTPS)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { parseEnv } from 'node:util';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './lib/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  const parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  for (const [k, v] of Object.entries(parsed)) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

loadEnvFile(path.join(here, '.env'));

// The local app, not the public HTTPS hostname, unless overridden.
process.env.INTRANET_BASE_URL = process.env.INTRANET_BASE_URL || 'http://127.0.0.1:3006';

const SECRET = process.env.MCP_WEBMAIL_SECRET;
const API_TOKEN = process.env.MCP_WEBMAIL_API_TOKEN;
const PORT = Number(process.env.MCP_WEBMAIL_PORT || 3010);
const MCP_PATH = process.env.MCP_WEBMAIL_PATH || '/mcp/webmail';

if (!SECRET || SECRET.length < 16 || /\s/.test(SECRET)) {
  console.error('Set MCP_WEBMAIL_SECRET to a bearer secret of at least 16 characters without whitespace.');
  process.exit(1);
}
if (!API_TOKEN || API_TOKEN.length < 32 || /\s/.test(API_TOKEN) || API_TOKEN === SECRET) {
  console.error('Set a separate MCP_WEBMAIL_API_TOKEN of at least 32 characters without whitespace.');
  process.exit(1);
}

function authorized(req) {
  const match = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization || '');
  if (!match) return false;
  const presented = Buffer.from(match[1]);
  const expected = Buffer.from(SECRET);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

const httpServer = http.createServer(async (req, res) => {
  const pathname = req.url.split('?', 1)[0];
  if (pathname === `${MCP_PATH}/health` && req.method === 'GET') {
    return send(res, 200, { ok: true, name: 'owtranet-webmail', transport: 'streamable-http' });
  }
  if (pathname !== MCP_PATH) return send(res, 404, { error: 'Not found' });

  if (!authorized(req)) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    return send(res, 401, { error: 'Unauthorized' });
  }
  // No standalone SSE stream or persistent session in this JSON-only transport.
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, {
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null
    });
  }

  const connection = new AbortController();
  const server = createServer({ getToken: () => API_TOKEN, signal: connection.signal });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 1_000_000
  });
  // Abort upstream work first so the JSON handler can settle before SDK teardown.
  const onClose = () => {
    if (!res.writableFinished) connection.abort();
  };
  res.once('close', onClose);
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res);
  } catch {
    console.error('[mcp-webmail] request handling failed');
    if (!res.headersSent && !res.destroyed) {
      send(res, 500, {
        jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null
      });
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    res.off('close', onClose);
    // The connected server owns the transport.
    await server.close().catch(() => console.error('[mcp-webmail] failed to close request transport'));
  }
});

httpServer.listen(PORT, '127.0.0.1', () => {
  console.log(`[mcp-webmail] listening on http://127.0.0.1:${httpServer.address().port}${MCP_PATH}`);
});
