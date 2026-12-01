# Email System Architecture

## Overview

Members whose email provider is `self_hosted` (see *Email & calendar provider*
in the README) get a mailbox on the same box as the intranet: **Postfix** for
delivery, **Dovecot** for IMAP, and the intranet's built-in webmail on top. This
document describes the **canonical** layout. Code that creates, moves or deletes
mailboxes must follow it.

Instances that use Microsoft 365 or Google Workspace for everyone can skip this
document — the self-hosted mail stack is optional.

## Configuration

| Env var (`.env`) | Purpose | Default |
|---|---|---|
| `COMPANY_EMAIL_DOMAIN` | Domain of member mailboxes (`jane@<domain>`) | — (required for self-hosted mail) |
| `MAIL_SYSTEM_ADDRESS` | Account the intranet sends system mail from via local SMTP | `system@<COMPANY_EMAIL_DOMAIN>` |
| `MAIL_SMTP_PASSWORD` | Dovecot password used for local IMAP/SMTP logins (static passdb) | — (required for webmail) |
| `MAIL_USER_SUFFIX` | Suffix of the legacy Linux mail users (`<name>-<suffix>`) — see below | `intranet` |

## Critical Architecture Principles

### 1. Virtual Mail Users (NOT System Users)

**RULE:** Email accounts are virtual mail users managed by Postfix/Dovecot. Do not create Linux system users.

- **User ID**: all virtual mail users use `uid=5000, gid=5000` (`vmail`)
- **No system users**: email accounts do not need `useradd`/`chpasswd`
- **Authentication**: Dovecot's static passdb (shared password = `MAIL_SMTP_PASSWORD`) or an SQL passdb against the intranet database

### 2. Mailbox Paths

**RULE:** Mailbox paths use the full email address.

```
✅ CORRECT:   /var/mail/jane@example.com/
❌ INCORRECT: /var/mail/jane-intranet/
❌ INCORRECT: /var/mail/jane/
```

**Why:** Dovecot expects the email-address format, and Postfix must deliver to the same path.

### 3. Database Schema (`server_email_accounts`)

**RULE:** `server_username` equals the email address.

```sql
-- CORRECT
email_address:   jane@example.com
server_username: jane@example.com   ✅

-- INCORRECT
email_address:   jane@example.com
server_username: jane-intranet      ❌
```

### 4. Postfix Virtual Mailbox Maps

**RULE:** Maps use the email address for the mailbox path.

```
# /etc/postfix/virtual_mailbox_maps
✅ CORRECT:   jane@example.com    jane@example.com/
❌ INCORRECT: jane@example.com    jane-intranet/
```

```bash
sudo postmap /etc/postfix/virtual_mailbox_maps
sudo systemctl reload postfix
```

## Mailbox request approval and recovery

Approving `PUT /api/email-requests/:id` records the administrator's decision and
reserves one address for one active, self-hosted member in
`mailbox_provisioning`. The request remains approved if setup needs attention.
The admin request list and the member's request page display the last setup step.
**Verify and retry setup** repeats the host checks using the same ownership key.
The app checks the current owner, provider, company address, group aliases and
existing account links again before activating the database account.

For Google Workspace and Microsoft 365, approval records the work address
and returns the provider's admin-console link for separate provisioning.

The root-owned Linux helper creates the canonical Maildir and exact Postfix
mapping, verifies the compiled mapping, reloads Postfix and checks the Dovecot
home. The app opens the owner's INBOX and verifies SMTP authentication. These
probes send no test message. Successful activation links the account, creates
one in-app notification and makes a best-effort submission of a plain-text
ready notice to the member. The app makes no claim about receiving a test
message or delivery of the notice. A repeated successful approval returns the
existing activation.

### Repair, retirement and concurrent changes

Both admin creation endpoints use the same workflow as request approval.
For a newly created virtual account, members sign in through Owtranet Webmail.
Owtranet verifies the existing route and sign-in when an administrator repairs
an account. An older Maildir with unknown ownership requires operator review.

Mailbox creation, repair, retirement and the app's group alias changes share
a database lock. The host helper serializes direct map changes, including the
standalone `scripts/sync-email-aliases.sh` reconciliation. A competing app
request returns HTTP 409 and can be retried. The helper compiles a shadow copy
with `postmap`, publishes the completed lookup database by rename, and edits
only exact address keys. Run manual changes to these files in a maintenance
window with application and standalone map writers stopped. An interrupted
publish can be retried from the same operation.

Retirement first disables Owtranet mailbox access, clears scheduled send
bindings and updates group aliases to use the member's fallback address.
It removes the exact mailbox route and records a host retirement marker so
a delayed setup or repair cannot restore it. Verified virtual Maildirs move
to root-owned `/var/mail/.owtranet-retired`. Legacy Linux accounts and their
files remain in place. Disabling their direct IMAP/SMTP sign-in requires
separate host administration. A retained database row keeps old Linux mailbox
records from being rediscovered. If removal reports an error, retry it before
deleting the member. An incomplete setup can be retired by its requested
address through the same address-based admin endpoint. Once retirement begins,
the database blocks setup and repair even if the first host operation fails.

The app flags group alias updates that need synchronization. The standalone
reconciler reads current group members under the host lock, uses a member's
personal address during retirement, and preserves aliases outside the configured
groups. Run it as a mail administrator using the local MySQL administrator's
normal configuration. The app service account does not need its root-only
`--sync` or `--adopt-verified` modes.

### Installing on a self-hosted Linux mail server

1. Back up the database, Maildir volume, Postfix configuration and any existing
   ownership markers. Deploy `server/migrations/add_mailbox_provisioning.sql`
   after `bind_scheduled_mail_connections.sql` and before starting the updated app
   and scheduled sender. The new migration preserves live legacy queue bindings.
2. Confirm the mail host uses the documented `/var/mail/<address>` Maildir,
   the `vmail` service identity, and Postfix hash maps at
   `/etc/postfix/virtual_mailbox_maps` and `/etc/postfix/virtual`. Both maps
   must already be initialized. Confirm the Dovecot userdb reports the
   mailbox directory as the address's home. The runtime uses a working
   `MAIL_SMTP_PASSWORD` for its local IMAP and SMTP connection.
3. As a Linux administrator, install `scripts/provision-mailbox.py` as
   `/usr/local/sbin/owtranet-provision-mailbox` with root ownership and mode
   0755. Install `/etc/owtranet-mail-domain` as a root-owned file containing
   the lowercase company mail domain. Keep the helper and its parent directory
   writable only by root. The helper uses Python 3, Postfix `postmap`,
   `systemctl`, MySQL and Dovecot `doveadm` at the absolute paths in its source.
4. Authorize the app service account to invoke **only the installed helper
   without arguments**. For an app service user named `owtranet`, the
   sudoers entry is `owtranet ALL=(root) NOPASSWD: /usr/local/sbin/owtranet-provision-mailbox ""`.
   Verify the local sudoers file with `visudo`. Keep the operator-only
   `--adopt-verified` mode outside this grant. The ordinary Docker quickstart
   has no local mail services or privileged helper.
5. On a disposable Linux mail instance, approve a test member, retry the
   approval, check that the map and ready notification each have one entry,
   and open the member's Webmail. Confirm actual external delivery separately
   if the deployment requires it. Use a dedicated test recipient.

### Existing or interrupted setups

Older approved requests show **Mailbox setup has not been verified**. An old
request or a matching folder name alone does not prove ownership. A retry
records a reservation and refuses to adopt an unmarked existing Maildir or map
entry. The app does not delete existing mail, override aliases or silently
reassign an inactive or foreign account.

For a legacy partial setup, inspect the specific request, owning member,
current provider, company address, `server_email_accounts` link, compiled
and source maps, aliases, Maildir owner and Dovecot home. Resolve conflicting
routes or owners first. Once the Linux administrator has independently
confirmed the existing mailbox belongs to the requester, read its exact
`address` and `owner_key` from the matching `mailbox_provisioning` row.
Run the installed helper as root with `--adopt-verified`, supplying those two
fields as a JSON object on stdin. Adoption records only the ownership marker.
Then retry from the admin page to verify services and activate the account.
Preserve `/var/lib/owtranet-mail-owners` with the database when moving hosts.
Retire a member's linked mailbox or incomplete reservation before deleting
their Owtranet user. Deliberate address reuse requires administrator review
of the archived mail, ownership and retirement markers, the retired database
row and both Postfix maps. Preserve the archive and the ownership state when
moving between hosts.

To revoke verified service authentication, disable `service_auth_enabled` on
the verified `server_email_accounts` row. The app and scheduled sender require
the original address and owner to still match the service authorization.
Revocation clears existing queue bindings permanently, including if an operator
later restores service access. A legacy encrypted credential cannot override
the disabled service grant. A sender already completing an authorized SMTP
submission holds the database mailbox lock until its outcome is recorded.

Calendar accounts and individual external-client credentials require their
own setup. Webmail access uses the member's intranet sign-in. The approval
path never hands out the shared service password or resets an existing
Nextcloud identity.

## Do Not Do These Things

### ❌ Create System Users
```bash
sudo useradd -m -s /bin/bash "${username}-${MAIL_USER_SUFFIX}"   # ❌
```

### ❌ Use Username Suffixes for New Mailboxes
```javascript
const serverUsername = `${username}-${MAIL_USER_SUFFIX}`;  // ❌ legacy only
const serverUsername = requestedEmail;                     // ✅
```

### ❌ Create Inconsistent Paths
All three must use the same format:
1. Mailbox path: `/var/mail/jane@example.com/`
2. Postfix map: `jane@example.com    jane@example.com/`
3. `server_email_accounts.server_username`: `jane@example.com`

## Authentication Flow

### Dovecot
Suggested location: `/etc/dovecot/dovecot-sql-intranet.conf.ext`

1. **SQL passdb** (optional) — authenticates selected users with their intranet password from the database.
2. **Static passdb** — every other virtual mail user authenticates with one shared password. Set the same value as `MAIL_SMTP_PASSWORD` in the intranet `.env`:
   ```
   passdb {
     driver = static
     args = password=<your-dovecot-password>
   }
   ```

### Webmail
`emailUtils.js` opens IMAP to `localhost:993` as `server_username` using
`MAIL_SMTP_PASSWORD`. Legacy rows can carry an encrypted per-user password. New virtual
mailboxes record their verified service-authenticated setup in
`mailbox_provisioning`, without storing a per-member copy of the service password.

## Scheduled mail with unconfirmed delivery

The Scheduled tab marks a message **Delivery unconfirmed** when Owtranet loses
confirmation of an attempted SMTP submission. Check the Sent folder, ask an
administrator to inspect the mail-server logs, or ask the recipient to confirm
delivery before composing a new copy. The queue keeps these rows visible for
follow-up and excludes them from automatic retries and **Send now**.

Stop the app and scheduler before upgrading. In `server/migrations/`, apply
`add_scheduled_email_delivery_unknown.sql`, `bind_scheduled_mail_connections.sql`
and `add_mailbox_provisioning.sql` before starting either process. Upgrades from
a version that predates delivery confirmation flag older in-flight and attempted
queued or failed messages for verification. Those versions could lose track of
whether SMTP accepted the message.

A queued message belongs to its original author and self-hosted mailbox
connection. Relinking or deleting the mailbox, disabling it, removing its
credentials, changing the member's provider selection, or losing active member
access invalidates pending sends. Restoring access leaves those messages in
**Mailbox access changed**. Their author can compose a new message. Upgrade
also retires older queued messages whose original connection cannot be verified.

The worker and **Send now** lock the mailbox, member and queue row during
submission. A simultaneous relink or provider edit takes effect after an
already-authorized submission finishes. Keep the app and worker configured
with the same `DEFAULT_EMAIL_PROVIDER`. When changing that instance default
away from self-hosted, stop both processes and clear inherited bindings before
restarting them. This records the change even if the old default is later
restored.

```sql
UPDATE scheduled_emails SET bound_member_id = NULL, bound_provider = NULL
 WHERE bound_provider = 'instance_default' AND status IN ('scheduled','failed');
```

## Verification Commands

```bash
# Accounts whose server_username differs from the address (should be empty,
# or only legacy <name>-<suffix> accounts)
mysql owtranet -e "SELECT email_address, server_username FROM server_email_accounts
                   WHERE email_address != server_username;"

# Mailboxes use the email format
ls -la /var/mail/ | grep "@example.com"

# Postfix mapping format: jane@example.com    jane@example.com/
grep "@example.com" /etc/postfix/virtual_mailbox_maps

# Dovecot sees the user
sudo doveadm user jane@example.com
sudo doveadm auth test jane@example.com   # enter the credential at the prompt
# expect uid 5000, gid 5000, home /var/mail/jane@example.com
```

## Before Changing Mail Code

1. Look at how existing accounts are configured (`server_email_accounts`, `/var/mail`, `virtual_mailbox_maps`).
2. Check how Dovecot sees a user with `doveadm user`.
3. Test on one account: create it, check the mailbox, IMAP login, webmail, and delivery.
4. Compare with the checklist above.

Red flags: `useradd`/`chpasswd`, username suffixes on new accounts, different
paths in Postfix vs Dovecot, `server_username` ≠ `email_address`.

## Group Email Aliases (Forwarding)

Group aliases forward mail to several people instead of delivering to a local
mailbox. They live in `/etc/postfix/virtual`, **not** `virtual_mailbox_maps`.

| File | Purpose | Example |
|------|---------|---------|
| `/etc/postfix/virtual_mailbox_maps` | Local mailbox delivery | `jane@example.com → jane@example.com/` |
| `/etc/postfix/virtual` | Forwarding / aliases | `sales@example.com → jane@example.com, sam@example.com` |

If an address is in both files, `virtual_mailbox_maps` wins and mail is
delivered locally instead of forwarded.

### Example `/etc/postfix/virtual`

```
sales@example.com        jane@example.com, sam@example.com
support@example.com      sam@example.com
engineering@example.com  jane@example.com, alex@example.com, sam@example.com

# AUTO-GENERATED GROUP ALIASES
...
```

### Automatic sync

`scripts/sync-email-aliases.sh` (called from `api/sync-email-aliases.js` when
groups change) regenerates everything below the `# AUTO-GENERATED GROUP ALIASES`
marker from the `groups` / `group_members` tables, keeps manual entries above
the marker, backs up the file to `/etc/postfix/backups/`, and runs `postmap` +
reload. Put hand-maintained aliases **above** the marker.

Members forward to `COALESCE(users.company_email, users.email)`:

```sql
SELECT gm.group_id, u.name, COALESCE(u.company_email, u.email) AS forward_email
FROM group_members gm JOIN users u ON gm.user_id = u.id;
```

### Adding an alias by hand

```bash
echo "newgroup@example.com    jane@example.com, sam@example.com" | sudo tee -a /etc/postfix/virtual
sudo postmap /etc/postfix/virtual
sudo systemctl reload postfix
```

### Converting a mailbox to a forwarding alias

```bash
sudo sed -i '/^sales@example.com/d' /etc/postfix/virtual_mailbox_maps
sudo postmap /etc/postfix/virtual_mailbox_maps
echo "sales@example.com    jane@example.com" | sudo tee -a /etc/postfix/virtual
sudo postmap /etc/postfix/virtual
sudo systemctl reload postfix
```

### Where would mail go?

```bash
postmap -q "sales@example.com" /etc/postfix/virtual_mailbox_maps
postmap -q "sales@example.com" /etc/postfix/virtual
```

## Inbound spam and phishing filtering (postscreen, optional)

Out of the box, port 25 has no reputation filtering: only the HELO and sender-domain
checks in `main.cf`. Phishing from IPs that are already on public blocklists is
delivered straight to members' inboxes.

`scripts/mail-postscreen.sh` puts Postfix **postscreen** in front of port 25. It scores
every new client IP against DNS blocklists before `smtpd` sees it. The submission ports
(587, 465) are not affected. Run it on the mail server with sudo:

| Mode | Effect |
|---|---|
| `log` | install the config; DNSBL and pregreet results are **logged only** |
| `enforce` | clients scoring ≥ 3 get `550` at RCPT; bots that talk before the banner are refused |
| `report` | every IP that scored ≥ 3 in `/var/log/mail.log*`, with rDNS and envelope senders |
| `status` / `rollback` | show the settings / restore the newest backup in `/etc/postfix/backup-postscreen/` |

**Start with `log`**, leave it for a few hours to a day, and run `report`. Every row is
something `enforce` would refuse, so check the rDNS and sender columns for anything
legitimate before switching.

**Scoring** (threshold 3, `POSTSCREEN_THRESHOLD` to change): Barracuda ×2, SpamCop ×1,
the DNSWL allowlist ×−2, and Spamhaus ZEN ×3 **only if `SPAMHAUS_DQS_KEY` is set**. The
weights come from replaying a week of real inbound IPs. SpamCop alone lists some Google
and SendGrid outbound IPs, so no single soft list can reject mail by itself.

**Safety:** every `log`/`enforce` run backs up `main.cf` and `master.cf` first. It rolls
back automatically if `postfix check` fails or port 25 stops listening after the reload.
It expects a stock Debian/Ubuntu `master.cf` and stops with a message rather than
guessing if yours differs. Re-running is safe.

**Gotchas**
- Spamhaus refuses its public zone through large cloud resolvers (AWS answers
  `127.255.255.254`), so it needs a DQS key. The **free** DQS tier is for non-commercial
  use only. With a key, the script keeps it out of the `550` text sent to senders
  (`postscreen_dnsbl_reply_map`).
- `report` only sees what is still in `/var/log/mail.log*` (usually 4 weeks of rotation).
- The first connection from a never-seen IP waits `postscreen_greet_wait` (6 s) before
  `PASS NEW`; results are then cached in `/var/lib/postfix/postscreen_cache`.
- This is reputation filtering only: no SPF/DKIM/DMARC checks on inbound mail and no
  content scanner. The next layer, if needed, is rspamd (plus a Dovecot sieve rule to Junk).

## Related Files

- Email request / approval and admin email endpoints: `server.js`
- Webmail IMAP/SMTP: `emailUtils.js`
- Alias sync: `scripts/sync-email-aliases.sh`, `api/sync-email-aliases.js`
- Inbound DNSBL filtering: `scripts/mail-postscreen.sh` (postscreen on port 25)
- Postfix: `/etc/postfix/virtual_mailbox_maps`, `/etc/postfix/virtual`
- Dovecot: `/etc/dovecot/dovecot-sql-intranet.conf.ext`
- Tables: `server_email_accounts`, `groups`, `group_members`, `users.company_email`
