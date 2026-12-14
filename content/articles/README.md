# Default articles

Forum posts every Owtranet community gets. The server installs each `*.md` file
here (except this README) into the forum at startup, authored by the System
account, with these placeholders filled in for the instance:

| Placeholder | Value |
|-------------|-------|
| `{{COMPANY_NAME}}`, `{{COMPANY_SHORT_NAME}}` | from `.env` |
| `{{BASE_URL}}` | the community's address |
| `{{MCP_URL}}` | `{{BASE_URL}}/api/mcp`, the Connect your AI address |
| `{{SITE_NAME}}` | `{{COMPANY_NAME}} Intranet` |
| `{{CONNECTOR_TITLE}}` | the name members give the Connect your AI connector: `MCP_CONNECTOR_NAME`, default `{{COMPANY_SHORT_NAME}}` |
| `{{CONNECTOR_NAME}}` | `{{CONNECTOR_TITLE}}` as a command-line name (`owtranet-demo`) |

Admins stay in charge: an article they edit or delete is never overwritten or
put back. When a file here changes, communities whose copy is untouched get the
new text on their next restart. An instance can add its own articles in
`$INSTANCE_DIR/articles/`. Details: `server/lib/defaultArticles.js`.

Each file starts with front matter:

```
---
slug: connect-your-ai          # the post's address: /forum/post/<slug>; never change it
title: Connect your AI assistant and apps to {{COMPANY_NAME}}
tags: getting-started, ai, api
pinned: false
---
```

Write for members, not developers, and keep instance names out: these go to
every community.
