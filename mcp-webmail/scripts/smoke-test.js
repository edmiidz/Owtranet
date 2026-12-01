// Drive the same stdio entry point and MCP handshake as a desktop client.
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { requestTimeoutMs } from '../lib/api.js';

async function main(args) {
  if (args.length && (args[0] !== '--call' || !args[1] || args.length > 3)) {
    throw new Error('Usage: node scripts/smoke-test.js [--call TOOL [JSON_OBJECT]]');
  }
  const toolArgs = args[2] ? JSON.parse(args[2]) : {};
  if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
    throw new Error('Tool arguments must be a JSON object.');
  }

  const client = new Client({ name: 'owtranet-smoke-test', version: '0.1.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../index.js', import.meta.url))],
    env: Object.fromEntries(['INTRANET_BASE_URL', 'MCP_WEBMAIL_TIMEOUT_MS']
      .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])),
    stderr: 'inherit'
  });
  try {
    await client.connect(transport, { timeout: 10000 });
    console.log('initialize ->', JSON.stringify(client.getServerVersion()));
    const { tools } = await client.listTools();
    console.log('tools/list ->', JSON.stringify(tools.map(tool => tool.name)));
    if (args.length) {
      const result = await client.callTool({ name: args[1], arguments: toolArgs }, undefined, {
        timeout: Math.min(2147483647, requestTimeoutMs() + 2000)
      });
      console.log(`tools/call(${args[1]}) ->`, JSON.stringify(result));
      if (result.isError) process.exitCode = 1;
    }
  } finally {
    await client.close();
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('Smoke test failed:', error.message);
  process.exitCode = 1;
});
