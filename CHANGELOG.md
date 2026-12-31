# Changelog

Each release lists what changed for people running an instance and what an
upgrade needs. To upgrade any instance from any earlier version, follow
[Upgrading an existing instance](README.md#upgrading-an-existing-instance):
`node scripts/check-schema.js` names every migration your database still needs.

## Unreleased

### Upgrade steps

Apply these migrations **before** deploying the new server. `node scripts/check-schema.js`
names them, `./deploy.sh` runs that check for you, and both are safe to re-run.

- `server/migrations/add_message_edits.sql`: the message endpoints read the new
  `edited_at` columns, so without it opening a direct message thread or group
  channel fails.
- `server/migrations/add_audit_trail.sql`: creates `audit_log` and `access_log`
  and copies your existing `activity_log` history into `audit_log`.
- `server/migrations/add_post_revisions.sql`: creates `post_revisions` and stores
  each existing post's current text as its first version. Without it, editing
  posts still works but no history is kept, and the smoke test's history check fails.
- `server/migrations/add_post_revision_minor.sql`: adds `post_revisions.is_minor`.
  Needed by the News Stream; without it the dashboard feed fails. (A database that
  gets `post_revisions` from `add_post_revisions.sql` in this release already has it.)
- `server/migrations/add_agent_comms_review.sql`: lets `ai_agent_replies` record
  channel reviews. Needed only if you turn on the comms review (below).
- `server/migrations/add_oauth_connector.sql`: creates `oauth_clients`,
  `oauth_authorization_codes` and `oauth_grants` for Connect your AI. Without it the
  Connect your AI page fails and assistants can't connect.
- `server/migrations/add_github_issue_repo_key.sql`: keys `github_issues` by repo and
  number and adds `is_pull_request`. It empties the table once (it's a copy of GitHub);
  the next GitHub sync refills every repo in `GITHUB_SYNC_REPOS` in full. Without it
  the Issues search tab stays empty; the rest of search keeps working.
- `server/migrations/add_invite_agreement.sql`: adds `invite_codes.agreement_version_id`
  and `user_agreement_assignments.gates_access`. Needed by the invite and agreement
  pages; without it creating an invite or signing an assigned agreement fails.
- `server/migrations/add_user_alternate_emails.sql`: creates `user_alternate_emails`.
  Without it sign-in works as before and the admin page just can't add alternate emails.
- `server/migrations/add_deliverable_external_id.sql`: adds `deliverables.external_id`
  and `external_id_owner` with a unique index. Without it every
  `POST /api/v1/deliverables` fails.
- `server/migrations/add_tally.sql`: creates `tally_reports` and `tally_items`. Only
  Tally (below) uses them.

`deploy.sh` now also ships `content/` (default articles). If your reverse proxy serves
`/.well-known/` from disk, send `/.well-known/oauth-*` to the Node server
(docs/CONNECT_YOUR_AI.md, "Setting it up").

Optional new settings: `ELEVENLABS_EXTRA_AGENT_IDS` (voice agents to keep in sync with the
intranet tools), `FIREBASE_ANDROID_APP_ID` / `FIREBASE_TESTER_GROUP` (Android tester
distribution), `AGENT_COMMS_REVIEW_HANDLE` / `AGENT_COMMS_REVIEW_GROUPS` (comms review),
`TALLY_*` (Tally). To use Tally, add the `owtranet-tally` entry from the new
`ecosystem.config.js` to the server's own copy, which deploys never overwrite.
Mobile fixes ship with the next app build.

Webmail MCP users should update the Owtranet API and worker together. Run
`npm ci` in `mcp-webmail/`. For local stdio, select `INTRANET_BASE_URL`
and run `npm run login` once per instance to create an origin-specific session.
For hosted HTTP, the app needs `MCP_WEBMAIL_USER_ID`, `MCP_WEBMAIL_ACCOUNT_ID`,
and a new `MCP_WEBMAIL_API_TOKEN` shared only with the worker. Give remote
clients the separate `MCP_WEBMAIL_SECRET`. Remove the workspace signing key
from the worker’s environment and restrict its access to the app configuration.
See the [Webmail MCP setup and upgrade instructions](mcp-webmail/README.md).

### Added

- **Tally: GitHub work becomes daily work reports.** Off by default. Every few hours it
  reads the repos in `TALLY_REPOS` and submits one report per member and finished day
  to the Contribution Tracker, with the time, the value and a list of the commits and
  issues. Nothing is counted twice: re-runs, squashed or rebased pull requests and
  commits pushed late are handled. Try it first with `node server/cron/tally.js`,
  which only prints the reports. **If you already count GitHub work another way, stop
  that when Tally starts**, or work is credited twice. See README "Tally". (#101)
- **Work reports are safe to send twice.** `POST /api/v1/deliverables` takes an
  optional `external_id`, the sender's own key for the report. Sending the same key
  again returns the existing report with `200` and `"duplicate": true` and changes
  nothing, so a retry after a timeout or a re-run no longer double-counts. Keys belong
  to the token's owner, so they survive replacing the token. Reports without a key work
  as before. Every automated sender should set one: docs/API.md "Safe retries". (#100)
- **Alternate sign-in emails.** Admin → Users has an **Also signs in with** field on
  each member: add another address (a second personal or work email) and the member can
  sign in with it — password, email link or password reset — into the same account.
  Their main email stays the one notifications go to. Gmail dots and `+tags` are
  ignored here too, an address can belong to only one account, and registering with
  someone's alternate email is refused like their main one. Adding and removing are
  recorded in the audit log.
- **Search finds GitHub issues and pull requests.** Search has an **Issues** tab
  covering the repos in `GITHUB_SYNC_REPOS`. Type a number (`42` or `#42`) to get #42
  from every synced repo that has one, `web#42` or `owner/web#42` to pick a repo, or
  words to match titles. Results show the repo, PR or issue, and open or closed, and
  open on GitHub. Every signed-in member sees these titles, so sync only repos whose
  issue titles all members may read.

- **Connect your AI: Claude, ChatGPT and Claude Code.** Every community is now a
  remote MCP server at `$BASE_URL/api/mcp`. A member pastes that address into their
  assistant, signs in, and on the consent page chooses whether it may only read or
  may also post for them. The assistant can search and read posts and comments, the
  member directory, tasks, their DMs and the channels they can read, and with
  permission create posts, comments and tasks, update tasks, and send messages.
  It sees only what the member sees: every tool goes through the public API with the
  member's own token. OAuth 2.1 with dynamic registration and PKCE; only Claude's,
  ChatGPT's and loopback (Claude Code) callbacks can register. Members see and
  disconnect their assistants, and make their API token, on the new **Connect your
  AI** page (`/connect-your-ai`, in the menu). Connections are in the audit trail.
  See docs/CONNECT_YOUR_AI.md.

- **Default articles.** Forum posts every community gets, kept as Markdown in
  `content/articles/` and installed at startup with the instance's own name and
  addresses filled in, on fresh installs and upgrades alike. Admins' edits and
  deletions are respected; untouched copies get the latest text. The first one is
  **"Connect your AI assistant and apps"** (`/forum/post/connect-your-ai`): how members
  connect Claude, ChatGPT and Claude Code, and how to use the API with their token.
  Instances can add their own in `$INSTANCE_DIR/articles/`; `DEFAULT_ARTICLES=off`
  turns this off.

- **Choose the agreement when you invite someone.** The invite form (Admin →
  Invitations) has an **Agreement** picker: the active team agreement (the default)
  or any employment/custom agreement, for people the team agreement doesn't fit
  (advisors, employees, auditors…). The invite email and the sign-up page name the
  agreement and say it can be discussed before signing. After verifying their email
  the person is shown only that agreement and gets access when they sign it; they
  are never sent to the team agreement, and the team-agreement endpoint refuses
  them. For someone already waiting at the agreement step, Admin → Agreements →
  Assignments has **Signing this gives access**, which does the same for an
  existing account. The invite list shows each invite's agreement.
- **Page through older Webmail messages from an MCP client.** List and search
  can now return a continuation cursor. Results identify both the folder
  and the IMAP UID, so a nested-folder search can lead directly to the right
  message. Existing calls still receive a header array.
- **Find the draft an agent just saved.** Webmail now saves a plain-text draft
  through IMAP. An acknowledged save returns its Message-ID. Search Drafts for
  that receipt to retrieve the draft. An interrupted write can be checked in
  Drafts before retrying.
- **Attachment metadata for agent reads.** The Webmail API supplies file names,
  types and sizes to the MCP without transferring attachment contents across
  the HTTP boundary. Ordinary Webmail clients keep their existing download path.
- **Name the Connect your AI connector.** `MCP_CONNECTOR_NAME` (default
  `COMPANY_SHORT_NAME`) is the name the default article, the Connect your AI page
  and the MCP server's metadata give members for the connector, and its slug is
  the Claude Code server name. Set it when the company name is already taken by
  another connector, for example `"Example Intranet"`.
- **Connect your AI can read your email (if you allow it).** Members with a
  self-hosted mailbox get a third box on the consent page, **Also let it read my
  email**, unticked by default. With it, Claude, ChatGPT or Claude Code can list,
  search and read the member's own mailbox and save plain-text drafts (threaded
  replies too) in Drafts. They can't send, delete, move or mark anything read:
  the member sends drafts from Webmail. Messages come back as plain text in
  parts, attachments by name and size only, and marked untrusted, because email
  is written by outsiders. Drafts refuse multi-line address or subject fields
  and have no Bcc. The new `/api/v1/webmail/*` routes accept only connector
  tokens with this `mail` scope; personal and integration tokens never read
  mail. The Connect your AI page shows which assistants can read email. See
  docs/CONNECT_YOUR_AI.md "Email". No migration; existing connections keep
  working without email until the member connects again.
- **Instance agents and personas without editing core.** An instance can define
  its own AI agents in `$INSTANCE_DIR/agents.js`: new agents, replacements for
  the built-in `@assistant`, a persona per agent (text, or a function that builds
  the prompt), and `existingUserId` to turn an existing account into an agent.
  `seedAiAgents.js` and the server both read it. See docs/PLUGINS.md "Agents and
  personas" and `examples/instance/agents.js`. Nothing changes without the file.
- **Comms review by an AI agent** (off by default). Set `AGENT_COMMS_REVIEW_HANDLE`
  to an agent's @handle and that agent reads every new post shared with all
  members. Only when a post doesn't say why it's being shared (purpose, audience,
  what readers should do, enough context) does it comment, asking the author two
  or three specific questions; most posts get nothing. With
  `AGENT_COMMS_REVIEW_GROUPS` (public channel ids) it also reads those channels
  every hour and asks about the one recent message that most lacks context. It
  waits for a conversation to settle, replies at most once a day per channel, and
  stays out while any agent is already talking there. Posts that tag an agent,
  and posts by agents or the System account, are skipped. Each review counts
  toward `AGENT_REPLIES_PER_HOUR`.
- **Version history for forum posts.** Every save that changes a post's title,
  content or visibility is kept as a numbered version, from the web, the API or a
  restore. A **History** button on the post (for its author, co-editors and admins)
  lists each version with who made it and when, shows what changed line by line,
  and can **Restore** an earlier version; a restore is itself a new version, so it
  can be undone. The edit form has an optional **Edit summary**. Scripts and agents
  can read history with `GET /api/v1/forum/posts/:id/revisions[/:n]` (see
  `docs/WEBHOOK_API.md`). Revisions keep the full text; `audit_log` still records
  who changed which fields, and restores appear there as `post.update`.
- **Publish your own build of the mobile app without editing `app.json`.** Keep your
  bundle ID, Apple team, domain, icons and `google-services.json` in a folder outside
  this repository and set `OWTRANET_INSTANCE=/path/to/it`; `mobile/app.config.js`
  applies it on top of the placeholder `app.json`. `mobile/scripts/build-ios.sh
  <folder> [--upload]` archives (and uploads to TestFlight) from the command line, and
  `build-android-apk.sh` honours the same variable. See "Publishing your own build" in
  `mobile/README.md`. The project itself still doesn't publish the app to the stores.
- `mobile/scripts/distribute-android.sh` sends an Android build to testers through
  Firebase App Distribution. Configure it with `FIREBASE_ANDROID_APP_ID` (and
  optionally `FIREBASE_TESTER_GROUP`).
- **Edit your own direct and group chat messages** (#38). On the web, a pencil
  on your own message opens an inline editor; in the mobile app, long-press →
  Edit puts the text in the composer and Send becomes Save. Everyone in the
  thread sees "(edited)", with the edit time on hover. Only the sender can edit,
  deleted messages can't be edited, and an edit doesn't send new notifications,
  mentions or AI agent replies. API: `PUT /api/messages/:id` and
  `PUT /api/group-chat/:groupId/messages/:id`, body `{ "content": "…" }`.
- **Optional inbound spam/phishing filtering for self-hosted mail** (#44).
  `scripts/mail-postscreen.sh` puts Postfix postscreen with weighted DNS
  blocklist scoring in front of port 25, with a log-only mode, a report of what
  would be refused, and automatic rollback. Nothing changes until you run it; see
  "Inbound spam and phishing filtering" in `docs/EMAIL_SYSTEM_ARCHITECTURE.md`.
- **Audit trail** (#42, #41). Two new tables, documented in `docs/AUDIT_TRAIL.md`:
  - `audit_log` records every change, kept indefinitely: who (a name snapshot that
    survives user deletion; person, API token, AI agent or system), what record,
    exact old/new values for posts, comments, deliverables, profiles, hourly
    rates, user deletion, agreements and **every role change**, plus the reason,
    route, IP and user agent. Every other successful write is still recorded,
    with field names but never values. Passwords and other sensitive fields are
    only ever recorded as "changed". Deletes keep a snapshot.
  - `access_log` records reads of tracked records and every search, batched and
    de-duplicated (type-ahead searches collapse into one row). It keeps 180 days;
    `server/cron/archiveAuditLogs.js` moves older rows into monthly `.jsonl.gz`
    files (dry run by default, optional S3 copy).
  - Admin API: `GET /api/admin/audit` and `GET /api/admin/access-log` with filters
    and paging. `GET /api/admin/activity` now returns `audit_log` rows.

### Changes

- **The Investment Tracker is now the Contribution Tracker**, because most of what it
  records is work. Its address is `/contributions`; old `/investment-tracker` links
  redirect there. Nothing changes for integrations or the database: API paths
  (`/api/v1/deliverables`), tables and settings keep their names. The mobile app shows
  the new name from its next build. (#99)
- **API documentation rewritten** as docs/API.md (was docs/WEBHOOK_API.md, which
  now points to it): a quick start, the three kinds of token, what a token can see,
  errors and paging, and the ledger and image endpoints. `GET /api/v1/auth/verify`
  now also returns `kind` (`personal`, `integration`, `ai_connector`), `can_write`
  and the `user` the token acts as.
- The Profile page's API token section moved to Connect your AI, which shows when
  the token was made and last used, and shows a new token once, to copy.

- **Work reports are documented as a public API.** Owtranet doesn't track
  anyone's work by itself; an instance that wants sweat-equity reports submits
  them with `POST /api/v1/deliverables`. docs/WEBHOOK_API.md "Work reports"
  covers the fields, how the member is matched, and the pitfalls (no
  de-duplication, unknown addresses credit the System account, 6-week
  auto-approve).
- **The dashboard News Stream is ordered by latest activity.** A post moves up
  when it is created, edited (title, text or visibility) or gets a new comment,
  and its card says "Updated" or "New comment" with the date. Edit times come
  from the post's version history, so this needs
  `server/migrations/add_post_revisions.sql` (above); posts from before that
  migration rank by their creation date until they are next edited. The
  mobile home screen uses the same order (pinned posts still first), and the
  forum (web and app) has a new *Recently Active* sort.

- **Minor edits.** Tick *Minor edit* in the post editor (or send `minor: true` to
  `PUT /api/v1/forum/posts/:id`) for a typo fix or for adding links between posts:
  the edit is kept in the version history, labelled "minor edit", but doesn't
  move the post up the News Stream.

- **Direct messages show the time of day** (#36). Instead of "3h ago" or a
  bare date, messages and the conversation list show `2:16 PM` for today,
  `Yesterday 3:40 PM`, or `2026-09-28 3:40 PM` for older messages. Hover for
  the full date, time and time zone.

### Fixes

- **Typing Japanese, Chinese or Korean no longer sends messages early.** Pressing Enter
  to confirm an input method conversion sent a direct message half written. That Enter
  now only confirms the conversion, and the next Enter sends. This also covers editing a
  message, picking an @mention, and group chat in Safari.

- **Long comments can be edited.** Saving an edit to a comment longer than
  2,000 characters failed with "Failed to edit comment" (HTTP 400), although
  comments of any length could be posted. AI agent replies are usually longer.
  Posting and editing now share one limit of 32,000 characters, in the app and
  in the API (`POST /api/v1/forum/posts/:id/comments` and
  `PUT /api/v1/comments/:id`, previously 5,000), and a rejected edit names the limit.

- **GitHub sync with more than one repo.** Issues were stored by number alone, so #42
  of one repo replaced #42 of another on every sync, and a repo's link could end up
  under the other's title. Issues are now stored per repo. The sync also used to fetch
  only a repo's latest 100 issues the first time; it now fetches all of them, then only
  what changed. Repos removed from `GITHUB_SYNC_REPOS` drop out of search and profiles.

- **API tokens no longer see posts their member can't.** `GET /api/v1/forum/posts`,
  `/forum/posts/:id`, `/forum/posts/:id/comments` and `/comments/:id` ignored post
  visibility, so any token could read other members' private drafts and restricted
  posts. They now follow the web app's rule (visibility plus co-editors) and answer
  404 otherwise. Commenting, from the web or the API, also needs the post to be
  visible. An integration token without an acting user sees what the System account
  sees: posts for all members.
- **A deactivated or pending member's API tokens stop working.** Tokens used to keep
  their access after the member was deactivated. Now they get `403`, and a member who
  still has to sign the team agreement gets `403` with `requiresAgreement` until they
  do. Integration tokens owned by the System account are unaffected.

- **Only active members can be picked as post editors.** The *Editors* list on
  a post's edit page offered every member, including people who had not been
  on the intranet for months and AI-agent accounts. It now lists human members
  active in the last 10 days (the Members page's "Active"); anyone who is
  already an editor stays listed so they can be removed. `GET /api/users` now
  also returns `account_type` and `activity_status`.
- **Viewing a post no longer changes its "last updated" time.** The view
  counter was rewriting `posts.updated_at` on every page view.
- **Mobile: the forum's *Oldest* sort works.** The server didn't recognise it and
  returned newest first.

- **Private drafts no longer appear on the dashboard.** A post saved as *Author
  Only (Private Draft)* showed up in its author's recent-posts list on the
  dashboard. The dashboard feed now leaves those posts out; the author still
  sees them on the forum page.
- **"Signed out of the mobile app" no longer swallows emails on instances
  without push.** With *Only when I'm away and signed out of the mobile app*, any
  registered phone stopped the email, even when this server has no FCM / APNs
  credentials and the phone never receives a push, so the notification reached
  nobody. Now a phone counts only if a push can actually be sent to it (FCM for
  Android tokens, APNs for iOS); otherwise the email goes out as for *Only when
  I'm away*. Instances with push configured behave as before.
- **No more notification emails while you have the intranet open in a
  background tab** (#60). With *Only when I'm away* (the default), a member
  counted as away 30 minutes after their tab went into the background, because
  the web app stops polling hidden tabs, so every DM, mention and comment was
  emailed as well. A signed-in tab now checks in every 2 minutes whether it is
  visible or not (`POST /api/presence`), and signing out ends presence at once
  (`POST /api/auth/logout`). Because the check-in is now reliable, the default
  `EMAIL_NOTIFY_AWAY_MINUTES` drops from 30 to 10: emails resume 10 minutes
  after you close the tab or your computer sleeps. Instances that set it in
  `.env` keep their value; anything below 5 is too short for the 2-minute
  check-in. A tab left open on an unattended computer now holds emails back;
  members who want them anyway can pick *Always*.
- **Read routes that skipped sign-in now require it.** Member profiles
  (`GET /api/users/:username`, including `id:N` lookups), posts by id
  (`GET /api/posts/id/:id`), quick links and GitHub issues could be read
  without signing in. Posts by id now also follow post visibility, as the
  forum does: author-only and specific-member posts return 404 to anyone else.
  The web and mobile apps already send a token on these calls, so nothing
  changes for members. Covered by the new `test/db/access-test.sh` in CI.
- **Mobile app stuck on error screens after the session expired.** The server
  answers an expired or invalid sign-in with 403 "Invalid or expired token", but
  the app only signed out on 401, so every screen showed an error with a Retry
  that could never work. The app now signs that account out (or switches to the
  next signed-in account), as the web client already did. Other 403s, such as
  permission denials, still keep you signed in. Ships with the next app build.
- **Mobile: tapping a comment or mention notification now opens the post**
  (#35). "New comment on your post" and mention notifications did nothing when
  tapped in the list, and opened the Notifications screen when tapped as a push.
  Both now open the post, group channel or task they refer to. Ships with the
  next app build.
- **Admins no longer get a direct message for every deliverable submitted
  through the API** (#40). Each `POST /api/v1/deliverables` used to DM every
  admin, and each DM became a push notification, so automated integrations
  flooded admins' phones. API submissions still appear in the Investment
  Tracker for review.
- **Direct message threads open at the newest message** (#37). Opening a long
  thread used to load its whole history and scroll down from the first message,
  which could take seconds, and background refreshes pulled readers back down
  while they read older messages. Threads now open at the bottom straight away,
  load the newest 50 messages, and fetch earlier ones as you scroll up.
  `GET /api/messages/conversations/:id` accepts optional `limit` (max 200) and
  `before_id`; without them it returns the full history as before, so the
  mobile app and other API clients are unaffected.
- **Agreements: members are no longer sent to a team agreement that doesn't
  apply to them** (#39). The profile page told every member without a signed
  team agreement "You must sign the team agreement" and linked to `/agreement`,
  even when their agreements are assigned individually, which could lead someone
  to sign the wrong one. The profile now lists only agreements actually assigned
  to you that still need signing, each linking to its own page; voided
  signatures are shown greyed out with a "voided" badge. `/agreement` sends
  members with individual assignments to their pending one (or the dashboard),
  and shows "No agreement required" instead of an error when no team agreement
  is active.
- **Android: the release build compiles again, and a fresh `npm install` in
  `mobile/` works** (#43). `@livekit/react-native-webrtc` 144.2.0 broke the
  Android compile while iOS kept building, and `@livekit/react-native-expo-plugin`
  1.2.0 failed npm's peer-dependency check. Both are now pinned (see
  `docs/MOBILE_APP.md`). If you build the app yourself, delete
  `mobile/node_modules` and run `npm install` again before the next build.
- `build-android-apk.sh` no longer puts colour codes in the APK filename when
  `FORCE_COLOR` is set.
- **ElevenLabs tool sync updates every agent that uses the intranet tools**
  (#45). `server/scripts/syncElevenLabsAgentTools.js` only gave new tools to
  `ELEVENLABS_AGENT_ID`, so other voice agents sharing the toolset (for example
  for the channel tools) never got them and told members they couldn't do things
  the API supports. It now also adds any missing intranet tools to every agent
  that already uses one of them, and to agents listed in the new optional
  `ELEVENLABS_EXTRA_AGENT_IDS`, without changing their prompts. An agent that
  can't be updated is reported and skipped (the script then exits non-zero).
  Re-run the script after upgrading if you have more than one agent.
- Changing the role of a user that doesn't exist now returns 404 instead of
  silently succeeding.

## 1.1.1 — 2026-11-18

### Upgrade steps (from 1.1.0)

No migrations and no new settings. Deploy as usual. The first `./deploy.sh` with
this version records your server's dependency state without reinstalling. From
then on it runs `npm ci --omit=dev` itself whenever `package-lock.json` changes,
so you no longer need to run `npm install` on the server by hand. Coming from
1.0.x, follow the 1.1.0 steps first.

### Fixes

- **Self-hosted Email Request approval always failed** (#3, #24). Approving a
  request hit an undefined variable partway through creating the mailbox, so it
  reported "account creation failed" and could leave a half-created mailbox. The
  setup email also showed the wrong IMAP username; it is now the full address.
  If an earlier approval failed this way, re-approve the request after
  upgrading.
- **First deploy to an empty server** (#1, #25). `deploy.sh` now:
  - creates the app directories;
  - copies `ecosystem.config.js` once (never overwriting yours);
  - installs server dependencies from the shipped `package-lock.json`;
  - starts the app in PM2 if it isn't running yet.
- **Invites report the real email result** (#25). When the invitation email
  can't be sent, Admin → Invites says so and shows the link to share, instead
  of claiming it was emailed.
- **`npm run setup` no longer rewrites `package-lock.json`** (it uses `npm ci`).
- The GitHub docs sweeper no longer exports a constant that was removed.
- CI now fails on undefined variables in server code, the kind of bug behind #3.

## 1.1.0 — 2026-11-18

### Upgrade steps (from 1.0.x)

Run `node scripts/check-schema.js` in the app directory: it lists exactly what
your database needs. From 1.0.x that is three migrations:

1. **Stop the scheduled-mail worker first** (`pm2 stop owtranet-scheduled-mail`,
   if you run it), then apply, in order:
   - `server/migrations/add_email_notification_mode.sql`: notification settings
   - `server/migrations/add_scheduled_email_delivery_unknown.sql`: scheduled-mail
     review state (see below)
   - `server/migrations/add_smtp_sent_log.sql`: SMTP send log (only used with
     self-hosted mail, harmless otherwise)

   All three are safe to re-run. Re-run the check until it prints ✅.
2. Deploy as usual (`./deploy.sh` re-checks the schema before restarting). No new
   npm dependencies.
3. Optional `.env` settings: `EMAIL_NOTIFY_AWAY_MINUTES`, `MAIL_NOREPLY_ADDRESS`,
   `INSTANCE_DIR` / `PLUGINS_STRICT`. All default to the old behaviour.
4. Optional PM2 worker `owtranet-mail-log-ingest` (self-hosted mail only): copy
   its block from `ecosystem.config.js` into yours.
5. Docker: `git pull && docker compose up -d --build`, then apply whatever the
   app log lists under `SCHEMA OUT OF DATE`.

If code goes out before its migration, notification emails keep working the old
way, but profile pages and scheduled mail return errors until it is applied.

### Notification emails only when you're away

Mention, comment and direct-message emails no longer arrive while you're using
Owtranet. Before, "online" was measured from the last sign-in, so anyone who
stayed signed in for more than 30 minutes got emailed about things they were
already looking at.

- Owtranet now tracks real activity: any signed-in web or mobile request counts.
  The web app checks in while its tab is visible and the mobile app while it is
  open.
- Each member picks a setting under **Email Notifications** on their profile:
  | Setting | Emails go out |
  |---|---|
  | Only when I'm away (default) | after `EMAIL_NOTIFY_AWAY_MINUTES` (default 30) without web or mobile activity |
  | Only when I'm away and signed out of the mobile app | as above, and never while signed in to the mobile app (push covers it) |
  | Always | every time |
  | Never | never; in-app and push only |
- Existing members get the default automatically. The mobile app's profile
  screen doesn't show the setting, and saving there leaves it unchanged.

### New

- **Email Requests for Google Workspace / Microsoft 365 members** (#6). Members
  on an external mail provider can request a work address, and approving it sets
  their company email and DMs them. Before, the step was missing for those
  providers. Self-hosted approval is unchanged.
- **Instance plugins** (#5). Set `INSTANCE_DIR` to load your own
  `plugins/*.js` and serve `public/` overrides without forking. See
  `docs/PLUGINS.md`.
- **Member activity API** (#13). `GET /api/v1/activity` summarises what up to 20
  members did over up to 14 days, for stand-up or daily-brief integrations. It
  needs an integration token with `activity_read` (or `admin`). Private content
  is reported as counts only. With self-hosted mail, the optional
  `owtranet-mail-log-ingest` worker counts every SMTP send.
- **No-reply sender** (#12). Optional `MAIL_NOREPLY_ADDRESS` sends notification
  mail from a no-reply address, with a footer saying replies aren't delivered.
- **Mobile: multiple accounts** (#7). The app can stay signed in to several
  workspaces or users and switch between them (More → Switch account). This
  needs a new app build; it doesn't affect the server.

### Fixes

- **Scheduled mail** (#19). A send whose delivery couldn't be confirmed now goes
  to a `delivery_unknown` review state instead of being retried automatically,
  so it can't be sent twice. Dry runs no longer write. The migration moves older
  in-flight attempts into review; `docs/EMAIL_SYSTEM_ARCHITECTURE.md` covers
  reconciliation.
- **Exchange rates for non-USD instances** (#14). With `BASE_CURRENCY` other
  than USD, ledger and receipt conversions used USD rates. Rates are now
  cross-calculated to the base currency.
- **`DB_PORT` is honoured** by the server, workers and scripts (#10).
- **Docker first start is safe to interrupt or restart** (#18). The admin and
  placeholder agreement are created together, and existing installs are left
  alone.
- **Team agreement quizzes** (#12). A quiz with a free-text answer could never
  be passed. It now is checked like the other quizzes.
- **Security reports** (#21) go in public issues while Owtranet is pre-release
  (see `SECURITY.md`).

### Safer upgrades for every instance

- **`node scripts/check-schema.js`** (`npm run check-schema`) compares the
  database with `db/schema.sql` and names the migration file for each missing
  table, column or new allowed value (enum value) of an existing column. It
  works whichever version you are coming from.
- **`deploy.sh`** runs that check on the server **before restarting** and stops
  if anything is missing, so the old version keeps running until the migration
  is applied (`--skip-schema-check` overrides). It now also uploads `db/`.
- The **server** logs a `SCHEMA OUT OF DATE` warning at startup, and **Docker**
  (`docker/init.js`) prints the exact `docker compose exec` command for each
  missing migration.
- **`scripts/smoke-test.sh`** also checks the profile endpoint and branding
  config, and prints the deployed version.
- **Tests:** `npm test` (unit tests) and `test/db/upgrade-test.sh` (fresh install
  plus upgrade from 1.0.0 on real MySQL, each migration applied twice) run in
  GitHub Actions on every push and PR.

## 1.0.0 — 2026-11-02

First public release.
