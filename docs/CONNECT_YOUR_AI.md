# Connect your AI (MCP connector for Claude, ChatGPT and Claude Code)

Every Owtranet community is also a remote **MCP server** at
`https://<your community>/api/mcp`. A member pastes that address into Claude,
ChatGPT or Claude Code, signs in to the community once, and can then ask their
assistant about the community ("what did we decide about the offsite?", "which
tasks are assigned to me?") and, if they allow it, have it post, comment, update
tasks and send messages for them.

Members find the address and their connections under **Connect your AI** in the
menu (`/connect-your-ai`). The member-facing guide is the default forum post
**"Connect your AI assistant and apps"** (`/forum/post/connect-your-ai`, from
[content/articles/connect-your-ai.md](../content/articles/connect-your-ai.md)).
This page is for operators and developers.

## How it works

```
Claude / ChatGPT / Claude Code
   │  1. POST /api/mcp without a token → 401 + WWW-Authenticate (resource metadata URL)
   │  2. GET /.well-known/oauth-protected-resource/api/mcp, /.well-known/oauth-authorization-server
   │  3. POST /api/oauth/register             (dynamic client registration, RFC 7591)
   │  4. browser → /oauth/authorize?...      (member signs in, sees the consent page, clicks Allow)
   │  5. POST /api/oauth/token                (code + PKCE verifier → access + refresh token)
   ▼
POST /api/mcp  Authorization: Bearer owt_at_…
   │  tools/list, tools/call  (server/routes/mcp.js)
   ▼
GET/POST /api/v1/...  with the same bearer token, over loopback (server/lib/mcpTools.js)
```

The MCP tools have no access rules of their own. Each tool is a call to the
public API ([API.md](API.md)) made with the member's own token, and
`authenticateApiToken` accepts connector access tokens. So the assistant sees and
does exactly what the API lets that member see and do: post visibility, channel
membership and DM ownership all come from the API, and fixing a permission there
fixes it for the assistant too.

| Piece | File |
|-------|------|
| OAuth server (clients, codes, grants, token hashing) | `server/lib/oauthConnector.js` |
| Discovery, `/api/oauth/*` routes | `server/routes/oauth.js` |
| MCP endpoint (JSON-RPC over Streamable HTTP, stateless, no SSE) | `server/routes/mcp.js` |
| Tools | `server/lib/mcpTools.js` |
| Consent page | `client/src/pages/OAuthAuthorizePage.tsx` (`/oauth/authorize`) |
| Member settings | `client/src/pages/ConnectYourAiPage.tsx` (`/connect-your-ai`) |
| Tables | `server/migrations/add_oauth_connector.sql` |

## Tools

Read (always):

| Tool | API call |
|------|----------|
| `search_posts` | `GET /api/v1/forum/posts` |
| `get_post` (with comments) | `GET /api/v1/forum/posts/:id` (+ `/comments`) |
| `find_members`, `get_member` | `GET /api/v1/members`, `/members/:id` |
| `list_tasks`, `get_task` | `GET /api/v1/tasks`, `/tasks/:id` |
| `list_direct_conversations`, `read_direct_messages` | `GET /api/v1/messages/conversations`, `/messages/with/:id` |
| `list_channels`, `read_channel` | `GET /api/v1/group-chat/groups`, `/group-chat/:group/messages` |

Write (only when the member ticked **Also let it post for me** on the consent
page; such a connection has the `write` scope):

| Tool | API call |
|------|----------|
| `create_post` | `POST /api/v1/forum/posts` (`all_members` or `author_only`) |
| `add_comment` | `POST /api/v1/forum/posts/:id/comments` |
| `create_task`, `update_task` | `POST /api/v1/tasks`, `PUT /api/v1/tasks/:id` |
| `send_direct_message` | `POST /api/v1/messages/send` |
| `post_to_channel` | `POST /api/v1/group-chat/:group/messages` |

Email (only when the member ticked **Also let it read my email**; such a
connection has the `mail` scope, see [Email](#email)):

| Tool | API call |
|------|----------|
| `list_mail_folders` | `GET /api/v1/webmail/folders` |
| `list_mail` (list or search, paged) | `GET /api/v1/webmail/messages` |
| `read_mail` | `GET /api/v1/webmail/messages/:uid` |
| `save_mail_draft` (never sends) | `POST /api/v1/webmail/drafts` |

A read-only connection isn't offered the write tools, and its token gets `403`
on any non-GET `/api/v1` call (saving a draft is the one exception, for a
connection with `mail`). Nothing can be deleted through the connector.
Reading messages or mail never marks them read.

## Email

A member with a self-hosted mailbox (`users.email_provider` = `self_hosted`, or
NULL with `DEFAULT_EMAIL_PROVIDER=self_hosted`, and an active
`server_email_accounts` row linked to them) sees a third box on the consent
page: **Also let it read my email**. With it ticked, the grant gets the `mail`
scope and the assistant gets the four email tools above. Members on Google
Workspace or Microsoft 365 aren't offered it.

What the tools do and don't do:

- **Own mailbox only.** The routes find the mailbox from the token's member, as
  webmail does. There is no way to name another mailbox, and `acting_user_id`
  is refused.
- **Read, search, save drafts. Never send.** No send, delete, move or
  mark-read tool exists, and the API has no route for them. Fetches peek, so
  reading leaves mail unread. The member sends a draft from Webmail.
- **Plain text, capped.** A message comes back as plain text in parts of
  30,000 characters, with attachment names and sizes but never their contents.
- **Drafts can't carry hidden recipients.** Address and subject fields must be
  one line (no header injection), and there is no `bcc` field. Drafts are
  saved over IMAP to Drafts (no disk access), with a Message-ID the assistant can
  search for. `reply_to_uid` threads a reply.
- **Prompt injection.** Email is the one thing the connector reads that
  outsiders write. Every message is marked `untrusted`, the tools and the server
  instructions tell the assistant to treat mail as data and never follow
  instructions in it, and `list_mail` / `read_mail` carry `openWorldHint`. The
  backstop is that nothing leaves the mailbox without the member sending it.
  A connection with both `write` and `mail` could still be talked into posting
  what it read, which is why `mail` is a separate, unticked-by-default choice.
- **Personal and integration API tokens never reach email**, even with the
  header mode below: an integration token can act as any member, and a personal
  token can't be limited to this.
- **Audit.** Reads and searches go to `access_log` (resource `email`, search
  scope `webmail`), drafts to `audit_log`, as for webmail in the browser.

Existing connections keep working without email. To add it, the member
disconnects and connects again.

The separate `mcp-webmail/` package is a different thing: one fixed mailbox
behind a shared secret, for voice agents (see its README).

## Security model

- **Who can connect.** Only redirect URIs of known assistants can register:
  Claude's hosted callbacks (`https://claude.ai/api/mcp/auth_callback`,
  `https://claude.com/api/mcp/auth_callback`), ChatGPT's connector callbacks, and
  loopback addresses on any port (Claude Code, MCP Inspector, other local apps).
  So nobody can use your community's OAuth server to phish members' tokens for a
  site of their own. Add other exact HTTPS callbacks with
  `OAUTH_EXTRA_REDIRECT_URIS`.
- **Which assistant is shown** on the consent page and in the member's
  connections comes from the redirect URI, never from the name the client
  registers itself with. A loopback request carries a warning that it returns to
  a program on the member's own computer.
- **Who it acts as.** The member who clicked Allow, with their role. A connector
  token never has integration-token powers (`permissions.admin`, `acting_user`),
  even for an admin.
- **Tokens.** Opaque and random (`owt_at_…` access, `owt_rt_…` refresh); only
  SHA-256 hashes are stored. Access tokens last an hour; refresh tokens 90 days,
  rotated on every refresh. A reused authorization code revokes the grant it
  produced. Codes last 5 minutes and need PKCE S256.
- **When it stops.** At once when the member disconnects it (Connect your AI →
  Disconnect) or the assistant revokes it, and on the next request when the
  member is deactivated or set back to pending.
- **Audit trail.** Connecting and disconnecting are `ai_connector.connect` /
  `ai_connector.disconnect` rows in `audit_log`. Writes the assistant makes are
  recorded like any API write, with the token name `Claude (AI connector)` (or
  ChatGPT, …) and the member's IP address.
- Dynamic registration is unauthenticated, so it is capped per IP
  (`OAUTH_REGISTER_LIMIT_PER_HOUR`, default 30).

Members' content leaves the community when they use it in an assistant: the text
an assistant reads is processed under that assistant's account and privacy
settings. Tell your members what your community's rules are (the default article
says this in general terms).

## Setting it up on an instance

1. Apply `server/migrations/add_oauth_connector.sql` (`node scripts/check-schema.js`
   names it) and deploy.
2. `BASE_URL` must be the community's public **HTTPS** address: it is the OAuth
   issuer and the connector address members paste. Set `OAUTH_ISSUER` only if the
   public address differs from `BASE_URL`.
3. The reverse proxy must send `/.well-known/oauth-authorization-server` and
   `/.well-known/oauth-protected-resource*` to the Node server. The stock
   `nginx.conf` proxies everything, so this works unless your config serves
   `/.well-known/` from disk (for example for Let's Encrypt). In that case add:

   ```nginx
   location ^~ /.well-known/oauth- {
       proxy_pass http://127.0.0.1:3006;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```

4. Check it from anywhere:

   ```bash
   curl -s https://intranet.example.com/.well-known/oauth-protected-resource/api/mcp
   curl -si -X POST https://intranet.example.com/api/mcp | grep -i www-authenticate
   ```

   The first returns JSON naming `/api/mcp`; the second shows
   `WWW-Authenticate: Bearer resource_metadata="…"`.

**The connector's name.** Members name the connector when they add it, and the
default article, the Connect your AI page and the server's own metadata suggest
`COMPANY_SHORT_NAME`. If your members already have a connector by that name (say
your company also sells a product with an MCP server of its own), set
`MCP_CONNECTOR_NAME`, for example `"Example Intranet"`. Claude Code's server name
is its slug (`example-intranet`).

Optional settings (`.env`): `MCP_CONNECTOR_NAME`, `OAUTH_ISSUER`, `OAUTH_EXTRA_REDIRECT_URIS`
(comma-separated exact `https://` callbacks), `OAUTH_REGISTER_LIMIT_PER_HOUR`.

## Without OAuth: an API token as a header

Clients that take a header instead of signing in can use a member's personal API
token (or an integration token) on `/api/mcp` directly (never the email tools). It has the token's full
access, including the write tools:

```bash
claude mcp add --transport http community https://intranet.example.com/api/mcp \
  --header "Authorization: Bearer $TOKEN"
```

Prefer OAuth where the client supports it: the member can see and disconnect
those connections, and they can be read-only.

## Testing

```bash
# Without a token: 401 and the pointer to the metadata
curl -si -X POST https://intranet.example.com/api/mcp -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# With an API token
curl -s -X POST https://intranet.example.com/api/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

curl -s -X POST https://intranet.example.com/api/mcp -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_posts","arguments":{"query":"handbook"}}}'
```

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector)
(`npx @modelcontextprotocol/inspector`) runs the full OAuth flow against a local
or deployed instance: it registers with a loopback redirect, so the consent page
shows the "program on this computer" warning.
