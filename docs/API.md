# Owtranet API

Every Owtranet community has a token-authenticated JSON API under `/api/v1/`.
Use it to read and write the community from your own scripts, a chatbot, a voice
agent, a browser extension or a nightly job. It covers **forum posts and
comments** (create, read, update), the **member directory**, **tasks**, **direct
messages**, **group chat channels**, member **activity** reports, **work reports**
(Contribution Tracker) and the expense **ledger**.

To use the community from **Claude, ChatGPT or Claude Code**, you don't need
this API at all. Connect the assistant to `https://<your community>/api/mcp`
instead: it signs in as you and gets ready-made tools for all of the above. See
[CONNECT_YOUR_AI.md](CONNECT_YOUR_AI.md). That MCP server is built on this API,
so everything below about permissions applies to it as well.

Every community also has a forum post, **"Connect your AI assistant and apps"**
(`/forum/post/connect-your-ai`), that explains both to members with the
community's own addresses filled in.

Examples use `https://intranet.example.com`; replace it with your community's address.

## Quick start

1. Sign in to the web app and open **Connect your AI** in the menu (`/connect-your-ai`).
   Under **Your API token**, click **Make a token** and copy it.
2. Check it works:

   ```bash
   export OWT=https://intranet.example.com
   export TOKEN=...   # the token you copied

   curl -s -H "Authorization: Bearer $TOKEN" $OWT/api/v1/auth/verify
   # {"valid":true,"token_name":"Jane Doe - Personal API Token","kind":"personal",
   #  "can_write":true,"user":{"id":7,"name":"Jane Doe","role":"user"},...}
   ```

3. Read and write:

   ```bash
   # The 5 newest posts that mention "handbook"
   curl -s -H "Authorization: Bearer $TOKEN" "$OWT/api/v1/forum/posts?q=handbook&limit=5"

   # Post as yourself
   curl -s -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
     -d '{"title":"Hello from the API","content":"Posted with **curl**.","tags":["api"]}' \
     $OWT/api/v1/forum/posts
   ```

## Authentication

Every request needs a token. Send it as either header:

```
Authorization: Bearer <token>
# or
X-API-Key: <token>
```

### Three kinds of token

| Kind | How you get one | Acts as | Lifetime |
|------|-----------------|---------|----------|
| **Personal** | **Connect your AI → Your API token** (or `POST /api/user/generate-token` with a web session) | you, with everything you can do in the web app | 1 year. A member has **one at a time**: making a new one switches the old one off everywhere |
| **Integration** | Provisioned by an operator (below), usually owned by user 1, the System account | the System account, or a member it names with `acting_user_id` | no expiry; personal-token rotation never touches it |
| **AI connector** (`owt_at_…`) | Issued by OAuth when a member connects Claude, ChatGPT or Claude Code | the member who connected it, **read-only unless they allowed posting**; their email only if they allowed that too | 1 hour, refreshed by the assistant; ends when the member disconnects |

`GET /api/v1/auth/verify` tells you which kind a token is (`kind`: `personal`,
`integration` or `ai_connector`), whether it may write (`can_write`), whether it
may read the member's email (`can_read_mail`) and who it acts as (`user`).

**What a token can see.** A token sees exactly what the member it acts as sees
in the web app, and nothing more:

- Forum posts follow the post's visibility: everyone's `all_members` posts, the
  member's own posts (including private drafts), posts shared with them
  (`specific_members`) and posts they co-edit. Anything else answers `404`, as
  if it didn't exist, including its comments.
- Private group chat channels need membership (`403`); DMs are the member's own.
- Admin-only actions need an **integration** token whose `permissions.admin` is
  `true`, even for an admin's personal token.

A token stops working when its member can no longer sign in: deactivated or
pending members get `403 Invalid or expired API token`, and a member who still
has to sign the team agreement gets `403` with `requiresAgreement: true` until
they do. Integration tokens owned by the System account are exempt.

An automated caller (a voice agent, a cron, a bot) should use an **integration
token**, never a personal token copied from someone's profile: if its owner makes
a new personal token, every call starts failing with `403`. Provision one with:

```sql
INSERT INTO api_tokens (token, name, description, permissions, created_by, expires_at)
VALUES ('<64 hex chars from openssl rand -hex 32>',
        'Voice agent (ElevenLabs)',
        'Integration token for the voice agent webhook tools',
        JSON_OBJECT('admin', true, 'acting_user', true),
        1,        -- user 1, the System service account: the fallback identity
        NULL);
```

Integration-token `permissions` flags: `admin` (edit any post, approve work
reports, read activity), `acting_user` (may act as a member, below),
`activity_read` (`GET /api/v1/activity` without full admin).

### Acting user (attribution)

A token whose `permissions.acting_user` is `true` may act **on behalf of a member**:
pass the member's id as `acting_user_id` (query string on GET, JSON body on
POST/PUT) or as the `X-Acting-User-Id` header. The request is then attributed to
that member (posts are authored by them, tasks are created by them, direct
messages are sent from them) and sees what that member sees. The value must be
an active member id (`400 Unknown acting_user_id` otherwise); tokens without the
permission get `403` if they try. An empty value is ignored.

The ElevenLabs agent's tools fill `acting_user_id` automatically from the
conversation's `intranet_user_id` dynamic variable, which the mobile app sets
from the signed-in user when it starts a call (`POST /api/mobile/ai/session`).
It is deliberately a separate variable from `user_id`, so that other ElevenLabs
agents sharing the same tool objects (for example agents belonging to another
app with its own user ids) can map their callers to members themselves
(e.g. by email via `GET /api/v1/members?q=<email>`) or leave it empty. Calls
that carry no identity fall back to the token owner for posts/tasks and are
refused for direct messages.

The agent's tools, prompt and secret are managed by
`server/scripts/syncElevenLabsAgentTools.js`: re-run it after changing any
endpoint below (`--dry-run` prints the plan).

### Responses, errors and paging

All responses are JSON. Success looks like `{ "success": true, "data": ... }`;
errors look like `{ "error": "..." }` (validation errors add `details`, one entry
per bad field) with a 4xx/5xx status:

| Status | Meaning |
|--------|---------|
| `400` | Missing or invalid fields (`details` says which), or the call needs a member identity the token doesn't have |
| `401` | No token, or an expired AI-connector token (the assistant refreshes it) |
| `403` | Unknown, deactivated or expired token; the token may not do this (not your post, read-only connector, not admin); or a private channel you aren't in |
| `404` | Doesn't exist, **or you can't see it** |
| `429` | Rate limited (1,000 requests per 15 minutes per IP address) |

List endpoints are paged with `page` and `limit` and return `page`, `limit`,
`total` and `has_more`. Lists return short summaries (an excerpt, not the full
post): fetch one item by id when you need everything. They are deliberately small
because voice agents time out on large payloads.

Times are UTC (`2026-06-20T14:03:00.000Z`); dates are `YYYY-MM-DD`.

## Forum posts

### List / search posts

```
GET /api/v1/forum/posts
```

Query params (all optional):

| Param   | Default | Notes |
|---------|---------|-------|
| `q`     | —       | Search title + content (substring match) |
| `tag`   | —       | Filter by tag slug |
| `page`  | 1       | Page number |
| `limit` | 10      | Items per page, **max 25** |

Returns summaries only (no `content_html`):

```json
{
  "success": true,
  "data": {
    "posts": [
      {
        "id": 123,
        "title": "Quarterly update",
        "slug": "quarterly-update-1719600000000",
        "visibility": "all_members",
        "excerpt": "First 200 characters of the content…",
        "truncated": true,
        "comment_count": 4,
        "author": { "display_name": "Jane Doe", "username": "jdoe" },
        "created_at": "2026-06-20T14:03:00.000Z",
        "updated_at": "2026-06-20T14:03:00.000Z"
      }
    ],
    "page": 1, "limit": 10, "total": 42, "has_more": true
  }
}
```

### Read one post (full content)

```
GET /api/v1/forum/posts/:id
```

`:id` is the numeric id or the post's slug (the last part of `/forum/post/<slug>`).
Returns the full post including `content`, `content_html`, author, stats, and tags.
`404` if it doesn't exist or the caller can't see it.

### Create a post

```
POST /api/v1/forum/posts
```

Body:

| Field         | Required | Rules |
|---------------|----------|-------|
| `title`       | yes      | 5–200 chars |
| `content`     | yes      | 10–50,000 chars (markdown) |
| `tags`        | no       | array of strings |
| `author_name` | no       | display label, defaults to `System` |
| `visibility`  | no       | `all_members` (default), `specific_members`, or `author_only` |
| `priority`    | no       | `low` \| `normal` \| `high` \| `urgent` (non-normal prefixes the title) |

The post is created as the token's member (the acting user, if one is given). A
`system-generated` tag is added, except for posts a member writes through an AI
connector. Markdown supports `[[Other post title]]` links to other posts.

### Update a post

```
PUT /api/v1/forum/posts/:id
```

Body — all fields optional: `title` (5–200), `content` (10–50,000), `tags`
(array, full replace), `visibility`, `priority`, `change_note` (≤ 500 chars, an
optional "why" saved in the post's version history), `minor` (`true` for a small
fix, such as a typo or adding links to other posts: the edit is kept in history
but doesn't move the post up the dashboard News Stream). A token may update **its own**
posts; an admin-scoped token (`permissions.admin === true`) may update any post.

### Version history

Every save that changes a post's title, content or visibility is kept as a
numbered revision, whether it came from the web or this API.

```
GET /api/v1/forum/posts/:id/revisions        → { post_id, revisions: [...] }   newest first, no bodies
GET /api/v1/forum/posts/:id/revisions/:n     → { post_id, revision }           body + line diff vs the revision before
```

Each revision has `revision_number`, `title`, `visibility`, `editor`
(`{id, name, username}`, or `null` for the baseline of a post that predates history),
`edited_via` (`web`, `api:<token name>`, `restore` or `baseline`), `change_note`,
`is_minor` and `created_at`. The single-revision response adds `content`,
`previous_revision_number` and `diff: { title_changed, previous_title, lines: [{type: 'same'|'added'|'removed', text}] }`.

Readable by the post's author, its co-editors, and admin-scoped tokens; anyone else
gets 403. **Restore is web-only** (`POST /api/posts/:id/revisions/:n/restore`, JWT),
like delete. Restores are also written to `audit_log` as `post.update`.

```bash
curl -s -H "Authorization: Bearer $TOKEN" \
  https://intranet.example.com/api/v1/forum/posts/42/revisions
```

### Delete — disabled

```
DELETE /api/v1/forum/posts/:id   → 403
```

Delete is intentionally disabled for this webhook API to prevent accidental data
loss. **To "delete" a post, rename it to `To be deleted`** (update the title) so a
human can remove it from the web UI.

## Comments

### List a post's comments

```
GET /api/v1/forum/posts/:postId/comments
```

Returns every comment on the post, oldest first: `id`, `content` (markdown),
`parent_comment_id` (set on replies), `author` (`id`, `name`, `username`,
`github_username`), `stats` (`upvotes`, `downvotes`), timestamps. `404` if the
post does not exist or the caller can't see it. `GET /api/v1/comments/:id` reads
one comment, under the same rule.

### Add a comment

```
POST /api/v1/forum/posts/:postId/comments
```

| Field | Required | Rules |
|-------|----------|-------|
| `content` | yes | 10–5000 chars, markdown |
| `parent_comment_id` | no | id of the comment being replied to; must belong to this post (404 otherwise) |

Only on posts the member can see (`404` otherwise).

The comment is posted **as the acting user**, exactly as from the web UI:
@mentions are processed and the post author gets an in-app notification and an
email if they have been offline 30 minutes. Returns `201` with `comment_id`,
`post_id`, `parent_comment_id`, `author`.

Same identity rule as direct messages: an integration token must supply
`acting_user_id` (`400` otherwise); a personal token comments as its owner.

Editing and deleting comments are not exposed to the voice agents
(`PUT`/`DELETE /api/v1/comments/:id` exist for personal tokens).

## Member directory

### List / search members

```
GET /api/v1/members
```

Query params: `q` (search name + email), `page` (default 1), `limit` (default 25,
**max 50**). Available to any valid token.

```json
{
  "success": true,
  "data": {
    "members": [
      {
        "id": 7,
        "name": "Jane Doe",
        "email": "jane@example.com",
        "telephone": "+1-555-0100",
        "intranet_username": "jdoe",
        "department": "Operations",
        "position": "Operations Lead",
        "company": "Example Co"
      }
    ],
    "page": 1, "limit": 25, "total": 18, "has_more": false
  }
}
```

Only active members are returned (roles `user`, `admin`, `moderator`).

### Get one member

```
GET /api/v1/members/:id
```

Returns the same fields for a single member, or 404 if not found / not active.

## Tasks

The team task list (`/tasks` in the web UI). All endpoints need a user context —
the token owner, or the acting user (see "Acting user").

### List / search tasks

```
GET /api/v1/tasks
```

Query params (all optional): `q` (title + description), `status`
(`pending` | `in_progress` | `completed`), `priority` (`low` | `normal` | `high` |
`urgent`), `assigned_to` (member id), `view=mine` (created by or assigned to the
user context), `page` (default 1), `limit` (default 10, **max 25**). Open tasks
sort first, then by due date.

```json
{
  "success": true,
  "data": {
    "tasks": [
      {
        "id": 12, "title": "Send the Q3 deck to Sam", "status": "pending",
        "priority": "high", "due_date": "2026-09-12",
        "creator": { "id": 4, "name": "Jane Doe" },
        "assignee": { "id": 11, "name": "Sam Lee" },
        "comment_count": 0, "created_at": "…", "updated_at": "…"
      }
    ],
    "page": 1, "limit": 10, "total": 1, "has_more": false
  }
}
```

### Read one task

```
GET /api/v1/tasks/:id
```

Same fields plus `description` (markdown).

### Create a task

```
POST /api/v1/tasks
```

| Field | Required | Rules |
|-------|----------|-------|
| `title` | yes | 3–500 chars |
| `description` | no | markdown |
| `priority` | no | `low` \| `normal` (default) \| `high` \| `urgent` |
| `status` | no | `pending` (default) \| `in_progress` \| `completed` |
| `due_date` | no | `YYYY-MM-DD` |
| `assigned_to` | no | member id (404 if unknown); the assignee is notified |

Returns `201` with the task summary and `url`. `400` when there is no user context.

### Update a task

```
PUT /api/v1/tasks/:id
```

Body — all optional, send only what changes: `title`, `description`, `priority`,
`status`, `due_date`, `assigned_to`. Changes are logged to the task's activity
feed as the user context; a new assignee is notified. `400 No fields to update`
if nothing differs.

Delete is not exposed through the webhook API.

## Direct messages

### Send a direct message

```
POST /api/v1/messages/send
```

| Field | Required | Rules |
|-------|----------|-------|
| `recipient_id` | yes | member id (404 if unknown) |
| `content` | yes | 1–2000 chars, markdown |

The message is sent **from the acting user** to the recipient, exactly as if
they had typed it in `/messages`: the recipient gets an in-app notification and
an email if they have been offline for 30 minutes. Returns `201` with
`message_id`, `conversation_id`, `sender`, `recipient_id`.

An integration token (`acting_user` permission) **must** supply `acting_user_id`
here — a DM is never sent from the token's service account (`400` otherwise). A
personal token sends as its owner.

There is no separate `/api/webhooks/direct-message` path; this is the outbound-DM webhook.

### List the acting user's conversations

```
GET /api/v1/messages/conversations?limit=10
```

Threads the acting user is part of, most recent activity first. Each entry has
`conversation_id`, `member` (`id`, `name` — the other party), `unread_count`
(messages to the acting user not yet read), and `last_message` (`id`,
`direction` `sent`/`received`, `content`, `created_at`) or `null`. `limit`
default 10, max 25.

### Read messages with one member

```
GET /api/v1/messages/with/:member_id?limit=10
```

The most recent messages between the acting user and `member_id`, **newest
first**. Returns `member`, `conversation_id` (`null` when they have never
messaged), `unread_count`, and `messages` — each with `id`, `direction`
(`sent`/`received` from the acting user's point of view), `sender`, `content`,
`is_read`, `created_at`. Soft-deleted messages are omitted. `limit` default 10,
max 50. `404` for an unknown member.

Both read routes are **read-only**: nothing is marked as read, so the caller's
unread badge in the app is untouched. Like `/send`, they require the acting
user — an integration token gets `400` without `acting_user_id`, because the
service account has no inbox — and a personal token reads as its owner.

## Group chat

The `/group-chat` channels (General, Marketing, Engineering Team…). The browser
routes need a JWT, so these are the token-authenticated mirrors. `:group` is a
numeric id **or** the group's name / display name, case-insensitive (`General`).

### List channels

```
GET /api/v1/group-chat/groups
```

Active groups the caller can post to: every public group, plus private groups
the acting user belongs to. Each entry has `id`, `name`, `display_name`, `url`,
`description`, `visibility`, `member_count`, `is_member`, `last_message_at`.

### Read a channel

```
GET /api/v1/group-chat/:group/messages?limit=20
```

Recent messages, **newest first**, `limit` default 20, max 50. Returns `group`,
`is_member` and `messages` — each with `id`, `sender` (`id`, `name`), `content`
(markdown), `reply_to_id`, `is_edited`, `created_at`. Read-only: nothing is
marked as read. `404` unknown group, `403` private group the caller is not in.

### Post to a channel

```
POST /api/v1/group-chat/:group/messages
```

| Field | Required | Rules |
|-------|----------|-------|
| `content` | yes | 1–2000 chars, markdown |
| `reply_to_id` | no | id of a message in the same group (404 otherwise) |

Sent **from the acting user** when `acting_user_id` is supplied, otherwise from
the token's owner — for an integration token owned by a service account
(e.g. user 1, the System account) that is the right byline for anything
an automation writes. @mentions notify as they do in the app, **and an @mentioned
AI agent (e.g. `@assistant`) replies in the channel** the
same way it would in a forum thread or DM — one reply per
tagged agent, rate-limited per channel per hour
(`AGENT_GROUP_REPLIES_PER_CHANNEL_PER_HOUR`, default 6, sharing the global
`AGENT_REPLIES_PER_HOUR` cap). A sender who is not yet a member of a
**public** group is added to it on first post so the channel roster shows who
is writing; private groups return `403`. An @mentioned agent gets the same
gate on its own reply — tagging one in a **private** channel does *not* add it
as a member; the agent's reply is simply not posted, and its
`ai_agent_replies` row is marked `failed`. Returns `201` with `message_id`,
`group` (`id`, `name`, `display_name`, `url`), `sender`, `reply_to_id`,
`created_at`, `agents_summoned` (array of `{handle, name}` for any agents
tagged and brought in — note an agent can appear here and still fail to post
if the group turns out to be private; `agents_summoned` reflects who was
*queued*, not who successfully replied).

### Voice agent tools

`intranet_list_channels`, `intranet_read_channel_messages` and
`intranet_post_channel_message` mirror the three endpoints above for the
ElevenLabs voice agent — see `server/scripts/syncElevenLabsAgentTools.js`.

## Member activity (read-only)

What a set of members did in a time window, in one call. Built for stand-up /
daily-brief integrations, so people who don't commit to GitHub still show up
through their intranet work.

```
GET /api/v1/activity?since=2026-11-02T16:30:00Z&until=2026-11-03T16:30:00Z&member_ids=4,11,44
```

| Param | Required | Rules |
|-------|----------|-------|
| `since` | yes | ISO 8601 date-time |
| `until` | no | ISO 8601 date-time, after `since`; default now; window at most 14 days |
| `member_ids` | yes | comma-separated member ids, at most 20 |

**Access:** integration tokens whose `permissions` has `admin: true` or
`activity_read: true`. Personal tokens get `403`, because the endpoint reports on
other members. Unknown ids and AI agent accounts are returned in `skipped`
(`{id, reason}`), never in `members`.

**What comes back per member** (`data.members[]`):

| Field | Content |
|-------|---------|
| `member` | `id`, `name` |
| `posts` | `public_count`, `private_count`, `public[]` (`id`, `title`, `excerpt`, `url`, `created_at`) |
| `comments` | `public_count`, `private_count`, `public[]` (`post_id`, `post_title`, `excerpt`, `created_at`) |
| `channel_messages` | `public_count`, `private_count`, `public[]` (`channel`, `excerpt`, `created_at`) |
| `tasks` | `created[]` (`id`, `title`, `status`), `completed[]` (`id`, `title`) |
| `direct_messages` | `sent`, `recipients` (counts only) |
| `emails` | `sent` (count only), `mailboxes` (the member's company mailboxes counted) |

Privacy is enforced by the endpoint, not the caller:

- **Public** = posts with visibility `all_members`, comments on them, and
  messages in public channels. These carry a 300-character excerpt.
- **Restricted** posts, comments on them, and private-channel messages are
  **counts only**.
- **Direct messages and emails are counts only**: no content, subjects or
  recipients.

Notes: lists are capped at 50 per member (the `*_count` fields are exact).
Intranet tasks have no `completed_at`, so `completed` means status `completed`
and last updated in the window. Emails are every authenticated send through the
mail server (webmail, phones, desktop clients) from mailboxes in
`server_email_accounts` linked to the member, read from `smtp_sent_log`, which
`server/cron/ingestMailLog.js` fills hourly from the Postfix log (apply
`server/migrations/add_smtp_sent_log.sql` first). Without that table, only
webmail and scheduled sends (`sent_emails`) are counted.

## Work reports (Contribution Tracker)

Owtranet doesn't measure anyone's work by itself: an instance has no work
reports unless its owner wires them up. For GitHub commits and issues, turn on
[Tally](../README.md#tally-github-work-reports), which is built in and off by
default. For anything else, this endpoint is how. An integration
(a nightly job, a GitHub hook, a time tracker) submits a report crediting a
member, and it appears in the **Contribution Tracker** for an admin to review and
approve like any other deliverable. The member-activity endpoint above is a
convenient source: read what people did, value it however your community
agrees, and submit one report per member.

```
POST /api/v1/deliverables
Content-Type: application/json

{
  "title": "Intranet activity 2026-11-24",
  "content": "**Posts:** 2 × 20 min\n**Comments:** 3 × 20 min\n\nTotal: 1.7 h at $100/h",
  "amount": 167,
  "nominee_email": "sam@example.com",
  "investment_category": "sweat_equity",
  "category": "contribution",
  "deliverable_date": "2026-11-24",
  "tags": ["work-report"],
  "external_id": "activity-report:42:2026-11-24"
}
```

| Field | Required | Rules |
|-------|----------|-------|
| `title` | yes | 5–255 characters |
| `content` | yes | 10–50,000 characters of Markdown: the breakdown reviewers will see |
| `amount` | no | ≥ 0, in the instance's base currency (`BASE_CURRENCY`). Leave it out to let an admin set the value: the report is then `pending_review` instead of `pending` |
| `nominee_email` | no* | the member credited, matched on their **personal** email (`users.email`) |
| `nominee_github` | no* | or their GitHub username, used when `nominee_email` is absent |
| `investment_category` | no | `cash` (default), `sweat_equity`, `property`, `referral`. Sets the risk multiplier from the instance's investment settings; use `sweat_equity` for work |
| `category` | no | `contribution` (default), `expense`, `customer`, `referral`, `other` |
| `deliverable_date` | no | `YYYY-MM-DD`, default today |
| `tags` | no | array of strings; `api-generated` is always added |
| `external_id` | no, but **every automated sender should set it** | your own key for this report, a string of 1–191 characters. Sending the same key again returns the first report instead of creating another (below) |

\* Give one of them. **If neither matches an active member, the report is
credited to the System account (user 1), not rejected,** so check
`data.nominee_user_id` in the response and fix the address rather than
resubmitting.

Response `201`:
`{ success, data: { deliverableId, title, amount, status, category, nominee_user_id, created_via } }`.

#### Safe retries: `external_id`

Give each report a key that comes out the same when you build the report again,
such as `<integration>:<member id>:<date>`. If a request times out, a job runs
twice or you lose your record of what was sent, send the report again with the
same key:

- **First time:** `201`, as above.
- **Same key again:** `200` with `"duplicate": true` next to `success`, and the
  existing report in `data` (as it is now, so `status` may already be `approved`;
  `created_via` is left out). Nothing is created **or updated**, even if the
  other fields differ. To correct a report, an admin edits it in the web app, or an
  admin or System-owned token sends `PUT /api/v1/deliverables/:id`.
  Two requests at the same time are safe too: one gets `201`, the other `200`.

Keys belong to the **token's owner**, not to the token:

- Replacing a token keeps your keys, as long as the new token has the same owner
  (`api_tokens.created_by`). Regenerating a personal token always does.
- Everything the same owner sends shares one set of keys. Integration tokens
  usually all belong to the System account, so **start keys with the
  integration's name**: two integrations that both use `2026-11-24` would each
  take the other's report for a duplicate of its own.
- Another owner's keys never clash with yours.

Keys are compared exactly (upper and lower case differ), after removing spaces
at either end. An empty or `null` key, or one that isn't a string, is a `400`,
not ignored. **Deleting a report frees its key**, so a sender that retries will create it again;
reject a report instead of deleting it if you don't want it back.

Things to know when automating:

- **Without an `external_id`, submissions are not de-duplicated.** Sending the
  same report twice creates two deliverables, and both can end up counted.
- **Reports start pending and are reviewed in the Contribution Tracker.** API
  reports don't notify admins individually (a busy integration would flood
  them). Note that the default PM2 config runs `owtranet-auto-approve`
  (`server/cron/autoApproveDeliverables.js`), which **approves anything still
  pending after 6 weeks**. So reports nobody reviews, including ones credited to
  the System account by a wrong address, end up counted. Review them, or don't
  run that job.
- Any valid API token can submit, so give the integration its own token
  (personal vs integration tokens, above) and revoke it if the job is retired.
- Read a report back with `GET /api/v1/deliverables/:id`.

## Expense ledger

```
POST /api/v1/ledger          (JSON, or multipart with a `receipt` file)
```

Records an expense (or, with a negative `amount`, a refund/credit). `title`
(3–255) is required; optional fields are `description`, `amount`, `currency`
(3 letters, default the instance's `BASE_CURRENCY`), `base_amount` (what it came
to on a base-currency statement), `expense_date` (`YYYY-MM-DD`, default today),
`expense_category` (`office_supplies`, `travel`, `meals`, `software`, `hardware`,
`professional_services`, `marketing`, `utilities`, `rent`, `insurance`,
`maintenance`, `income`, `other`), `vendor_name`, `receipt_number`,
`payment_method`, `payment_reference`, `project`, and `submitter_email` /
`submitter_github` to credit a member.

## Images

```
POST /api/v1/upload/image    (multipart, field `image`)
```

Stores an image and returns its `url`, ready to use in a post's Markdown
(`![alt](url)`).

## Email (AI connector only)

The member's own self-hosted mailbox, for Connect your AI's email tools
([CONNECT_YOUR_AI.md](CONNECT_YOUR_AI.md#email)). Only an **AI connector** token
whose member ticked **Also let it read my email** may call these
(`can_read_mail: true`); personal and integration tokens get `403`, and
`acting_user_id` is refused. A member with no active self-hosted mailbox gets
`404`. Nothing here sends, deletes, moves or marks mail read.

| Endpoint | Does |
|----------|------|
| `GET /api/v1/webmail/folders` | `{ mailbox, folders: [{ name, path, special }] }` (`special`: `inbox`, `sent`, `drafts`, `trash`, `junk`, `archive`) |
| `GET /api/v1/webmail/messages?folder=INBOX&q=&limit=20&cursor=` | Newest first: `{ folder, messages: [{ uid, folder, date, from, to, cc, subject, unread, has_attachments, message_id }], next_cursor }`. `q` searches headers and body. Pass `next_cursor` back as `cursor` for older messages; `limit` 1–50 |
| `GET /api/v1/webmail/messages/:uid?folder=INBOX&text_offset=0` | One message as plain text (up to 30,000 characters from `text_offset`; `next_text_offset` is set when there is more), attachment names, types and sizes, and `untrusted: true` |
| `POST /api/v1/webmail/drafts` | Body `{ to, cc, subject, text, reply_to_uid, reply_to_folder }`. Saves a plain-text draft in Drafts and returns `201 { saved: true, sent: false, message_id }`. `reply_to_uid` threads it (In-Reply-To, References) and defaults the subject to `Re: …`. Fields must be one line; there is no `bcc` |

Reads and searches are recorded in `access_log` like webmail's own.

## Out of scope

Deleting through the API (use the web app), marking messages read, attachment
content, sending email, and per-token capability scopes for personal tokens are
not implemented.

