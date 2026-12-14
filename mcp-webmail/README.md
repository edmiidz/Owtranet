# Owtranet Webmail MCP

Read and search a member’s self-hosted Webmail folders and save a plain-text draft for review. The five MCP tools call Owtranet’s Webmail API. Owtranet resolves the mailbox and talks to IMAP. Use the Webmail app to send a message.

| Entry point | Client connection | Mailbox selection |
| --- | --- | --- |
| `node index.js` | Local stdio | The member signed in to the selected Owtranet instance |
| `node http.js` | Streamable HTTP with JSON responses | One member and one linked mailbox row configured by the Owtranet administrator |

## Local setup

Use Node.js 20.12 or newer. From `mcp-webmail/`, install dependencies, select the instance and sign in.

```sh
npm ci
export INTRANET_BASE_URL=https://intranet.example.com
npm run login
node scripts/smoke-test.js --call list_mailboxes '{}'
```

Supply the same `INTRANET_BASE_URL` in the MCP client’s server configuration. It is the scheme, hostname and optional port of the instance. Use HTTPS for remote instances. For a local development instance, use its loopback URL. The login command accepts a member email address or username and prompts for a password with masked input. For non-interactive setup it accepts `INTRANET_EMAIL` and `INTRANET_PASSWORD` in the login process environment.

A local client launches the Node executable with the absolute path to `mcp-webmail/index.js`. For example, clients that support an `mcpServers` JSON configuration can use the following entry, substituting their actual paths and instance.

```json
{
  "mcpServers": {
    "owtranet-webmail": {
      "command": "node",
      "args": ["/absolute/path/to/Owtranet/mcp-webmail/index.js"],
      "env": { "INTRANET_BASE_URL": "https://intranet.example.com" }
    }
  }
}
```

Login saves the member session in `~/.config/owtranet/webmail/<origin-hash>.token` with mode 0600 on POSIX. Each origin has its own file. Signing in again replaces that instance’s saved session. After upgrading from the single-file login, **sign in once per instance**. The old `webmail-token` file has no record of which instance issued it. A session from Owtranet’s current login endpoint expires after seven days.

## Tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_mailboxes` | None | Folder tree. Use the exact `path` of the selected folder, including its parents and delimiter. |
| `list_messages` | Optional `mailbox`, `limit`, `page`, `cursor` | Recent message headers with `mailbox` and numeric IMAP `uid`. |
| `search_messages` | Nonblank `query` plus the same optional inputs | Headers matching IMAP TEXT in the selected folder. |
| `get_message` | Positive IMAP `uid` and optional `mailbox` | Full text, HTML and attachment metadata including available filenames, types and sizes. |
| `create_draft` | Optional `to`, `cc`, `bcc`, `subject` and `text` | One unsent draft. On an updated instance, `draftId` is its searchable Message-ID. Address and subject fields take one line. The plain-text body can span lines. |

Ordinary list and search calls return a JSON array in the MCP text result. The folder defaults to `INBOX`. The limit defaults to 50 and accepts integers from 1 to 200. Header-only entries may contain an attachment placeholder. Fetch the full message for details. IMAP UIDs are local to a folder. Pass the returned `mailbox` and `uid` together, even when the same UID also appears in another folder.

For attachments, `get_message` requests metadata from the API. The updated API preserves inline image references such as `cid:logo` and omits file content from the HTTP response. The mail adapter still reads and parses the full MIME message from IMAP. Open the message in Webmail to download an attachment.

For older matches, set `page: true`. The text result then contains `{"emails":[...],"nextCursor":"..."}`. Repeat the same tool, mailbox and search query with the returned `cursor`. Stop when `nextCursor` is `null`. The cursor is opaque. If the mailbox is rebuilt or the context changes, start again with `page: true`. The API selects windows by IMAP UID and orders the returned headers within each window by date. Page order can therefore differ from a global sort by message date. Later arrivals appear in a fresh search. A message removed between search and fetch can shorten a page. Continue while a cursor is present, including after an empty page. An older Owtranet API supports the ordinary array result and requires an upgrade for paging.

```sh
node scripts/smoke-test.js
node scripts/smoke-test.js --call search_messages '{"mailbox":"INBOX","query":"invoice","limit":10,"page":true}'
node scripts/smoke-test.js --call get_message '{"mailbox":"INBOX","uid":35}'
```

The smoke command checks initialization and discovery. With `--call`, the process exits unsuccessfully for a tool error. Running it with `create_draft` writes a draft. The updated API returns its Message-ID after the IMAP server acknowledges the append. To find that exact draft, pass the full receipt including angle brackets to `search_messages` as the query in `Drafts`. Match the header’s `messageId` to the receipt, then use the returned `mailbox` and numeric `uid` with `get_message`. For older instances that return a storage filename, search by subject. If a write times out before returning a receipt, check Drafts by subject and recipient. A repeated creation adds another copy.

## Hosted HTTP setup

1. Update the Owtranet API and the MCP worker together. In the Owtranet application environment, configure `MCP_WEBMAIL_USER_ID` with the member’s `users.id` and `MCP_WEBMAIL_ACCOUNT_ID` with the corresponding `server_email_accounts.id`. Choose an active self-hosted mailbox linked to that member.
2. Generate two independent random credentials, for example with two invocations of `openssl rand -hex 32`. Put `MCP_WEBMAIL_API_TOKEN` in the Owtranet app environment and in the worker’s `mcp-webmail/.env`. Put `MCP_WEBMAIL_SECRET` in the worker environment and the remote client’s Bearer-token configuration. Use a separate service account for the worker and restrict access to its config.
3. Set `INTRANET_BASE_URL` in the worker environment to the Owtranet API origin. It defaults to `http://127.0.0.1:3006`. Install the locked dependencies with `npm ci --omit=dev` in `mcp-webmail/`.
4. Start the worker with `npm run start:http`. It binds to `127.0.0.1:3010/mcp/webmail` by default. Configure the reverse proxy for HTTPS and forward the Authorization header. The client uses Streamable HTTP and `Authorization: Bearer <MCP_WEBMAIL_SECRET>`. For a voice agent, approval on `create_draft` lets the member review each write.

On upgrade, remove the app’s `JWT_SECRET` and old `MCP_WEBMAIL_USER_EMAIL` / `MCP_WEBMAIL_USER_ROLE` settings from the worker environment. Give the app’s signing key only to the app and restrict its environment file accordingly. Owtranet checks the configured member, active self-hosted provider and linked account for each service request. To revoke the worker, remove or rotate the API token on Owtranet and restart the app. All authorized clients of one hosted worker share its configured mailbox.

`MCP_WEBMAIL_PATH` and `MCP_WEBMAIL_PORT` override the local listener settings. The unauthenticated `GET <path>/health` endpoint confirms listener availability. An authenticated tool call checks the upstream connection and the mailbox grant. The repository provides a PM2 process definition named `owtranet-webmail-mcp` in `ecosystem.config.js`. Review the instance’s proxy and process configuration when upgrading.

## Deadlines and testing

`MCP_WEBMAIL_TIMEOUT_MS` sets the upstream request deadline in milliseconds for login and tools. The default is 30000. Stdio propagates a client cancellation notification to the active request. HTTP releases the upstream request when its own POST disconnects. Each HTTP POST has independent state. On an updated instance, a disconnected list or search request closes its IMAP connection and stops further scan commands. A mail server can finish a command already in progress. A draft may have been accepted before the client loses the response.

Run `npm test` in this directory to exercise both public transports with synthetic loopback services. In the root checkout, `npm test` also exercises the mail adapter. The optional `npm run test:app` uses the actual Owtranet router, an isolated schema on an explicitly selected test MySQL port and synthetic IMAP data. See the integration test for the environment variable. This package’s tools cover self-hosted Webmail. Calendar events, provider-hosted inboxes, and other intranet features have no MCP tool here.
