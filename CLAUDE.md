# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Owtranet is a self-hosted intranet: a monolithic Express + MySQL backend
(`server.js`), a React/Vite frontend (`client/`), and an Expo mobile app
(`mobile/`). Each organisation runs its own **instance** (own DB, own `.env`),
all from this codebase. **Keep the code instance-neutral**: anything
deployment-specific goes in `.env` or the database, never in source (see
CONTRIBUTING.md).

## Commands

```bash
npm run setup                 # install server + client deps
npm run dev                   # API with nodemon (PORT, default 3006)
cd client && npm run dev      # Vite on :3000, proxies /api → :3006
cd client && npm run build    # tsc + vite build → client/dist
cd mobile && npx tsc --noEmit # typecheck the Expo app
node --check server.js        # syntax gate before any deploy
npm test                      # unit tests (node:test, no DB needed)
npm run check-schema          # instance DB vs db/schema.sql; names missing migrations
DB_PASSWORD=… test/db/upgrade-test.sh   # fresh install + upgrade from 1.0.0 on real MySQL
./deploy.sh                   # rsync deploy (configure .deploy.env)
./deploy.sh --client          # frontend only, no restart (also --no-build, --allow-stale)
```

Tests are light: `npm test` covers `server/lib` units, and
`test/db/upgrade-test.sh` loads `db/schema.sql` fresh and upgrades the 1.0.0
schema through the migrations `check-schema` names (each applied twice). CI
(`.github/workflows/ci.yml`, `docker.yml`) runs both plus a Docker Compose
install. `client`'s `npm run lint` has no ESLint config yet. Beyond that,
verification is `node --check server.js`, the client build, the mobile
typecheck, and `scripts/smoke-test.sh` (run by `deploy.sh` after restart; it
SSHes to the box, mints an admin JWT and asserts 200 on the main read endpoints).

`deploy.sh` refuses to deploy from a clone behind origin, builds `client/dist`
locally, and never touches the server's `.env`, `uploads/`, `node_modules/` or
`ecosystem.config.js`. Before restarting it runs `scripts/check-schema.js` on
the server and stops (exit 6, old version still running) if the DB lacks
anything in `db/schema.sql`. It ships `package-lock.json` and runs
`npm ci --omit=dev` on the server when node_modules is missing or the lockfile
changed. On a fresh server it creates the directories, copies
`ecosystem.config.js` once (never overwritten) and starts `PM2_APP` from it. It
does **not** run migrations: apply the ones the check names.

### Upgrading an instance (including ones several releases behind)

Follow README "Upgrading an existing instance" (or the full procedure in
`docs/UPGRADING_WITH_CLAUDE.md`); `CHANGELOG.md` lists each release's upgrade
steps. In short: pull → on the server, `node
scripts/check-schema.js` → apply every file it names, in order, until it prints
✅ → `./deploy.sh` → confirm the smoke test passed. Don't use
`--skip-schema-check`, `--allow-stale` or skip the smoke test to get a deploy
through: they exist for emergencies, and each guards against a real failure
(500s from missing columns, rolling back other people's work). If the check
lists something under "Not added by any migration file", stop and ask the
operator rather than hand-writing DDL. Take a `mysqldump` before applying
migrations to a database that is several releases behind.

Fresh database: `db/schema.sql` → `db/seed.sql` → `node scripts/create-admin.js`
→ `db/seed_team_agreement.sql`.

## Architecture

- **`server.js`** holds most routes (`/api/*` JWT, `/api/v1/*` API-token). It is
  large; search for the route path rather than reading it top to bottom.
- **`server/routes/`**: `mobile.js` (`/api/mobile/*`) and `radio.js`
  (`/api/radio/*`), factory functions taking `{ db, authenticateToken, … }`,
  mounted near the end of `server.js` before the SPA catch-all `app.get('*')`.
  New routes must also be registered before that catch-all.
- **`server/lib/postVisibility.js`** is *the* post permission predicate. Use it
  in any feature that lists posts.
- **`server/lib/aiAgents.js`**: AI agents are `users` rows with
  `account_type='ai_agent'` plus an `ai_agents` row. @mentions in posts,
  comments and group chat, and DMs to an agent, queue a Claude reply
  (`ai_agent_replies`, with hourly caps). Agents never answer agents. Seed with
  `node server/scripts/seedAiAgents.js`. The catalog is `BUILTIN_AGENTS` plus an
  instance's `$INSTANCE_DIR/agents.js` (agents, personas, `existingUserId`; see
  docs/PLUGINS.md "Agents and personas"), so instances never edit this file.
  Optional comms review: the `AGENT_COMMS_REVIEW_HANDLE` agent reads new
  all-members posts (and the `AGENT_COMMS_REVIEW_GROUPS` channels, hourly) and
  asks for missing context (`source_type` `comms_review` / `channel_review`).
- **Connect your AI** (docs/CONNECT_YOUR_AI.md): `/api/mcp` is an MCP server
  for Claude, ChatGPT and Claude Code, signed in with OAuth
  (`server/lib/oauthConnector.js`, `server/routes/oauth.js`, consent page
  `/oauth/authorize`). Its tools (`server/lib/mcpTools.js`) only call `/api/v1`
  with the member's own token, and `authenticateApiToken` accepts connector
  tokens (`owt_at_…`). So access rules belong in the `/api/v1` routes, never in
  the tools; a new API capability becomes a tool by adding one entry there.
- **Default articles**: `content/articles/*.md` are installed as forum posts at
  startup by `server/lib/defaultArticles.js` (placeholders like `{{BASE_URL}}`
  filled per instance; admins' edits and deletions are respected). Ship content
  for every community this way, not as a seed dump or migration.
- **`server/lib/scheduledEmails.js`** + `server/cron/scheduledEmailSender.js`:
  scheduled webmail sends (times in UTC).
- **`server/lib/emailNotifications.js`**: whether a mention/comment/DM is also
  emailed (`users.email_notification_mode`, presence from `users.last_active_at`,
  which `authenticateToken` stamps). Any new "email the user about X" path
  should go through `checkEmailNotification()`.
- **`server/lib/schemaCheck.js`**: live DB vs `db/schema.sql`; used by
  `scripts/check-schema.js`, `docker/init.js` and the startup log.
- **`server/cron/`**: PM2 workers (radio summaries, push dispatch, auto-approve,
  doc sweep, scheduled mail). They are dry-run by default; pass `--apply` to write
  and `--daemon` to loop. See `server/cron/README.md`; PM2 wiring is in
  `ecosystem.config.js`.
- **Other processes/packages**: `email-receipt-processor.js` (IMAP → expense
  ledger receipts, own PM2 app), `mcp-webmail/` (MCP server exposing webmail,
  deployed alongside the backend), `extensions/post-creator` (Chrome extension),
  `utils/` (AI receipt analysis, currency conversion, `fieldCrypto.js` for
  encrypted payroll fields).
- **Users**: user **1 is the System account** (DMs to members are sent from it,
  and it owns API-created records when no submitter matches). Roles are
  `admin`, `moderator`, `user`, `pending`, `pending_agreement`, `deactivated`
  and `system`.
- **Mail**: each member's provider is `users.email_provider`
  (`self_hosted` | `microsoft_365` | `google_workspace`, NULL = `DEFAULT_EMAIL_PROVIDER`).
  Webmail and automatic mailbox provisioning only apply to `self_hosted`. Email
  Requests work for every provider: approving one for `google_workspace` /
  `microsoft_365` sets `users.company_email` and tells the admin to create the
  mailbox in that provider's console (`EXTERNAL_MAILBOX_PROVIDERS` in `server.js`).
  Members join with their **personal** address (`users.email`); the company
  address (`users.company_email`) comes later through an Email Request.
- **Branding**: `COMPANY_NAME` / `COMPANY_SHORT_NAME` / `COMPANY_EMAIL_DOMAIN`
  are exposed to clients by `GET /api/config/branding` (`client/src/stores/brandingStore.ts`).
  Use backtick template literals when interpolating them server-side.

## Conventions

- Raw SQL with parameters via `mysql2`. No ORM. MySQL 8.4 rejects bound
  `LIMIT ?`, so inline validated integers instead.
- Schema changes: add an idempotent file in `server/migrations/` **and** update
  `db/schema.sql`. CI fails if a `schema.sql` addition has no migration or a
  migration can't be re-run.
- User-visible changes and upgrade steps go in `CHANGELOG.md`; bump
  `package.json` `version` when cutting a release.
- Issues, milestones and releases follow CONTRIBUTING.md "Issues, milestones and
  releases". In particular, write `Closes #N` in a PR only if it fully resolves the
  issue (otherwise `Refs #N`), and give each issue the milestone of the version
  it should ship in.
- Dates: short `YYYY-MM-DD` (`toLocaleDateString('en-CA')`); long
  `YYYY-MM-DD HH:MM:SS TZ`.
- When a page depends on a new read endpoint, add that endpoint to `scripts/smoke-test.sh`.
- Never commit secrets or real API tokens, including in docs and examples; use
  `example.com` / `intranet.example.com` in examples.
- Commits: `type: description` (`feat`, `fix`, `docs`, `refactor`, `chore`,
  `test`). A fix for something that used to work gets a `Regression-Of: <commit>`
  trailer.
