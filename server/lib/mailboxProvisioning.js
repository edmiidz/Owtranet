const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
function isActiveMember(user) {
  return user?.account_type === 'human' && ['user','moderator','admin'].includes(user.role);
}

class SetupError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function mailboxAddress(input, domain) {
  if (typeof input !== 'string' || !domain || input.length > 100) return null;
  const address = input.trim().toLowerCase();
  const parts = address.split('@');
  if (parts.length !== 2 || parts[1] !== domain.toLowerCase() ||
      !/^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$|^[a-z0-9]$/.test(parts[0]) ||
      parts[0].includes('..') || !/^[a-z0-9.-]+$/.test(parts[1])) return null;
  return address;
}

async function hostRouting(record) {
  await new Promise((resolve, reject) => {
    const child = spawn('sudo', ['-n', '--', '/usr/local/sbin/owtranet-provision-mailbox'], {
      shell: false, env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['pipe','ignore','ignore'],
      timeout: 65000,
    });
    const failed = () => reject(new SetupError(503, 'Mail host setup failed. Check the installed helper, address ownership, aliases and Postfix service.'));
    child.once('error', failed);
    child.stdin.once('error', failed);
    child.once('close', code => {
      if (code === 0) resolve();
      else if (code === 76) reject(new SetupError(409, 'Mailbox routing conflicts with a host reservation or existing route. Follow the mail architecture recovery procedure.'));
      else failed();
    });
    child.stdin.end(JSON.stringify(record));
  });
}

const prepareMaildir = (address, ownerKey) => module.exports.hostRouting({ address, owner_key: ownerKey });

async function withRoutingLock(db, action) {
  const cx = await db.getConnection();
  let locked = false;
  try {
    const [[lock]] = await cx.execute("SELECT GET_LOCK('owtranet.mailbox.provisioning', 0) AS acquired");
    locked = lock.acquired === 1;
    if (!locked) throw new SetupError(409, 'Another mailbox or alias change is running. Retry when it finishes.');
    return await action(cx);
  } finally {
    try {
      if (locked) await cx.execute("SELECT RELEASE_LOCK('owtranet.mailbox.provisioning')");
      cx.release();
    } catch { cx.destroy(); }
  }
}

async function verifyLogin(emailManager, address, emailAddress = address) {
  try {
    const config = { server_username: address, email_address: emailAddress };
    const { imap } = await emailManager.connectToMailbox(config, 'INBOX');
    imap.end();
    const smtp = emailManager.createSmtpConnection(config);
    try { await smtp.verify(); } finally { smtp.close(); }
  } catch {
    throw new SetupError(503, 'IMAP or SMTP sign-in failed. Verify the local Dovecot service credential and mailbox routing.');
  }
}

async function transaction(cx, action) {
  await cx.beginTransaction();
  try {
    const value = await action();
    await cx.commit();
    return value;
  } catch (error) {
    await cx.rollback();
    throw error;
  }
}

async function loadRequest(cx, id) {
  const [[request]] = await cx.execute(`
    SELECT er.id, er.user_id, er.requested_email, er.status, u.company_email, u.email_provider, u.role, u.account_type,
           u.email AS contact_email
    FROM email_requests er JOIN users u ON u.id = er.user_id WHERE er.id = ? FOR UPDATE`, [id]);
  if (!request) throw new SetupError(404, 'Email request not found.');
  return request;
}

async function addressBelongsToAnotherMember(cx, address, userId) {
  const [[member]] = await cx.execute(`SELECT id FROM users
    WHERE (company_email=? OR email=?) AND id<>? LIMIT 1 FOR UPDATE`, [address, address, userId]);
  return Boolean(member);
}

async function checkIdentity(cx, request, settings) {
  const address = mailboxAddress(request.requested_email, settings.domain);
  if (!address || settings.reserved.includes(address)) throw new SetupError(409, 'The requested address is invalid or reserved.');
  if (!isActiveMember(request) ||
      (request.email_provider || settings.defaultProvider) !== 'self_hosted') {
    throw new SetupError(409, 'The owner must be an active self-hosted mail user.');
  }
  if (request.company_email && request.company_email.toLowerCase() !== address) {
    throw new SetupError(409, 'The owner already has a different company address.');
  }
  const taken = await addressBelongsToAnotherMember(cx, address, request.user_id);
  const [aliases] = await cx.execute('SELECT id FROM `groups` WHERE email_alias = ? FOR UPDATE', [address]);
  const [accounts] = await cx.execute(`SELECT id,email_address,server_username,linked_user_id,server_status,routing_state,service_auth_owner_id,connection_readiness
    FROM server_email_accounts WHERE email_address = ? OR server_username = ? OR linked_user_id = ? FOR UPDATE`,
    [address,address,request.user_id]);
  if (taken || aliases.length || accounts.length > 1) throw new SetupError(409, 'Conflicting address, group alias or mailbox owner. Review the existing records.');
  const account = accounts[0];
  if (account && (account.email_address !== address || account.server_username !== address ||
      account.linked_user_id !== request.user_id || account.routing_state !== 'normal' || account.server_status !== 'active')) {
    throw new SetupError(409, 'An existing mailbox has a different owner, login or state. Review it before retrying.');
  }
  return { address, account };
}

// Keep one dedicated MySQL connection for the advisory lock. Host state is
// journaled independently, so a process restart can safely repeat the helper.
async function decide(db, { id, userId, requestedAddress, adminId, decision, reason, settings, host = prepareMaildir, login }) {
  return withRoutingLock(db, async cx => {
    let claimed = false;
    try {
      if (userId !== undefined) {
        const address = mailboxAddress(requestedAddress, settings.domain);
        if (!address) throw new SetupError(400, 'Choose a valid mailbox name on the company domain.');
        id = await transaction(cx, async () => {
          const [[owner]] = await cx.execute('SELECT role,account_type,email_provider FROM users WHERE id=? FOR UPDATE', [userId]);
          if (!owner) throw new SetupError(404, 'Mailbox owner not found.');
          if (!isActiveMember(owner) || (owner.email_provider || settings.defaultProvider) !== 'self_hosted') {
            throw new SetupError(409, 'The owner must be an active self-hosted mail user.');
          }
          const [[existing]] = await cx.execute(`SELECT id FROM email_requests
            WHERE user_id=? AND requested_email=? AND status<>'rejected' ORDER BY id DESC LIMIT 1`, [userId, address]);
          if (existing) return existing.id;
          const [row] = await cx.execute("INSERT INTO email_requests (user_id,requested_email,justification) VALUES (?,?,'Created by administrator')", [userId, address]);
          return row.insertId;
        });
      }
      const start = await transaction(cx, async () => {
        const request = await loadRequest(cx, id);
        if (decision === 'rejected') {
          if (request.status === 'approved') throw new SetupError(409, 'Approved mailbox setup cannot be rejected. Use mailbox administration.');
          await cx.execute("UPDATE email_requests SET status='rejected', approved_by=?, approved_at=NOW(), rejection_reason=? WHERE id=?",
            [adminId,reason || null,id]);
          return { rejected: true };
        }
        if (request.status === 'rejected') throw new SetupError(409, 'This request was rejected.');
        const provider = request.email_provider || settings.defaultProvider;
        const external = userId === undefined && settings.externalProviders?.[provider];
        if (external) {
          if (!isActiveMember(request)) throw new SetupError(409, 'The owner must be an active human member.');
          const address = mailboxAddress(request.requested_email, settings.domain);
          if (!address || settings.reserved.includes(address) || (request.company_email && request.company_email !== address)) {
            throw new SetupError(409, 'The address is invalid, reserved, or differs from the member’s current address.');
          }
          const [[taken]] = await cx.execute(`SELECT id FROM users WHERE (company_email=? OR email=?) AND id<>?
            UNION ALL SELECT id FROM server_email_accounts WHERE email_address=? OR linked_user_id=?
            UNION ALL SELECT request_id FROM mailbox_provisioning WHERE address=? OR user_id=? LIMIT 1`,
            [address,address,request.user_id,address,request.user_id,address,request.user_id]);
          if (taken) throw new SetupError(409, 'This member or address already has a mailbox or reservation.');
          await cx.execute(`UPDATE email_requests SET status='approved', approved_by=COALESCE(approved_by,?),
            approved_at=COALESCE(approved_at,NOW()), rejection_reason=NULL WHERE id=?`, [adminId,id]);
          await cx.execute(`UPDATE users SET company_email=?,company_email_created_at=COALESCE(company_email_created_at,NOW())
            WHERE id=?`, [address,request.user_id]);
          return { external, provider, address, userId: request.user_id,
            firstApproval: request.status !== 'approved' || request.company_email !== address };
        }
        const { address, account } = await checkIdentity(cx, request, settings);
        const [[journal]] = await cx.execute('SELECT * FROM mailbox_provisioning WHERE request_id=? FOR UPDATE', [id]);
        if (journal && (journal.user_id !== request.user_id || journal.address !== address)) throw new SetupError(409, 'Mailbox reservation no longer matches this request.');
        if (journal?.state === 'ready') {
          if (!account || account.id !== journal.account_id || account.connection_readiness !== 2 || account.service_auth_owner_id !== request.user_id || request.company_email !== address) throw new SetupError(409, 'Mailbox ownership changed after setup. Review the current account.');
          return { ready: true, accountId: account.id, userId: request.user_id };
        }
        if (journal && journal.account_id !== (account?.id || null)) throw new SetupError(409, 'The reserved mailbox account changed.');
        const ownerKey = journal?.owner_key || randomUUID();
        if (!journal) {
          try {
            await cx.execute(`INSERT INTO mailbox_provisioning (request_id,user_id,address,owner_key,account_id,state,step)
              VALUES (?,?,?,?,?,'working','maildir')`, [id,request.user_id,address,ownerKey,account?.id || null]);
          } catch (error) {
            if (error.code === 'ER_DUP_ENTRY') throw new SetupError(409, 'A different request already owns this mailbox reservation.');
            throw error;
          }
        } else {
          await cx.execute("UPDATE mailbox_provisioning SET state='working', step='maildir', last_error=NULL WHERE request_id=?", [id]);
        }
        await cx.execute(`UPDATE email_requests SET status='approved', approved_by=COALESCE(approved_by,?),
          approved_at=COALESCE(approved_at,NOW()), rejection_reason=NULL WHERE id=?`, [adminId,id]);
        return { request, address, ownerKey, originalAccountId: account?.id || null };
      });
      if (start.external) {
        let aliasSyncPending = false;
        try { await syncMemberAliases(cx, start.userId); }
        catch { aliasSyncPending = true; }
        return { message: `Request approved. Create ${start.address} in ${start.external.name}.`, account_created: false,
          external_provider: start.provider, external_provider_name: start.external.name,
          admin_console_url: start.external.adminConsoleUrl, requested_email: start.address, alias_sync_pending: aliasSyncPending,
          externalNotice: start.firstApproval ? { userId:start.userId, address:start.address, provider:start.external } : undefined };
      }
      if (start.rejected) return { message: 'Request rejected', account_created: false };
      if (start.ready) {
        let aliasSyncPending = false;
        try { await syncMemberAliases(cx, start.userId); }
        catch { aliasSyncPending = true; }
        return { message: 'Mailbox already ready', account_created: true, account_id: start.accountId,
          provisioning_state: 'ready', alias_sync_pending: aliasSyncPending };
      }
      claimed = true;
      await host(start.address,start.ownerKey);
      await cx.execute("UPDATE mailbox_provisioning SET step='login' WHERE request_id=?", [id]);
      await login(start.address);
      await cx.execute("UPDATE mailbox_provisioning SET step='activation' WHERE request_id=?", [id]);
      const accountId = await transaction(cx, async () => {
        const request = await loadRequest(cx,id);
        const { address, account } = await checkIdentity(cx,request,settings);
        if (request.status !== 'approved' || request.user_id !== start.request.user_id || address !== start.address ||
            (account?.id || null) !== start.originalAccountId) throw new SetupError(409, 'Mailbox ownership changed during setup. Review before retrying.');
        let accountId = account?.id;
        if (!accountId) {
          const [created] = await cx.execute(`INSERT INTO server_email_accounts
            (email_address,server_username,linked_user_id,server_status) VALUES (?,?,?,'active')`,
            [address,address,request.user_id]);
          accountId = created.insertId;
        }
        await cx.execute(`UPDATE server_email_accounts SET service_auth_owner_id=?, service_auth_address=?, service_auth_enabled=1
          WHERE id=? AND linked_user_id=? AND email_address=? AND server_username=?`,
          [request.user_id,address,accountId,request.user_id,address,address]);
        await cx.execute(`UPDATE users SET company_email=?, company_email_created_at=COALESCE(company_email_created_at,NOW()),
          email_server_status='active' WHERE id=?`, [address,request.user_id]);
        await cx.execute(`UPDATE mailbox_provisioning SET account_id=?,state='ready',step='complete',last_error=NULL WHERE request_id=?`, [accountId,id]);
        await cx.execute(`INSERT INTO notifications(user_id,type,title,message,data) VALUES (?,'email_created','Webmail is ready',?,?)`,
          [request.user_id,`Open Webmail to use ${address}.`,JSON.stringify({ link:'/webmail' })]);
        return accountId;
      });
      let aliasSyncPending = false;
      try { await syncMemberAliases(cx, start.request.user_id); }
      catch { aliasSyncPending = true; }
      return { alias_sync_pending: aliasSyncPending, message:'Mailbox ready. IMAP and SMTP sign-in verified.', account_created:true, account_id:accountId, provisioning_state:'ready',
        notify: { email:start.request.contact_email, address:start.address } };
    } catch (error) {
      if (claimed) {
        const message = error instanceof SetupError ? error.message : 'Mailbox setup was interrupted. Review the current step and retry.';
        await cx.execute("UPDATE mailbox_provisioning SET state='needs_attention', last_error=? WHERE request_id=? AND state <> 'ready'", [message,id]);
        throw error instanceof SetupError ? error : new SetupError(503,message);
      }
      throw error;
    }
  });
}

async function routingRecord(cx, address) {
  const [[account]] = await cx.execute(`SELECT id,email_address,server_username,linked_user_id,server_status,
    routing_state,service_auth_owner_id FROM server_email_accounts WHERE email_address=? FOR UPDATE`, [address]);
  const [[journal]] = await cx.execute(`SELECT request_id,user_id,account_id,owner_key,state FROM mailbox_provisioning
    WHERE address=? FOR UPDATE`, [address]);
  if (!account && !journal) throw new SetupError(404, 'Email account not found.');
  if (account && journal && ((journal.account_id && journal.account_id !== account.id) ||
      (account.linked_user_id && account.linked_user_id !== journal.user_id))) {
    throw new SetupError(409, 'The mailbox account and reservation have different owners.');
  }
  return { account, journal, target: account?.server_username || address };
}

async function syncGroupAlias(cx, groupId, host = module.exports.hostRouting) {
  const [[group]] = await cx.execute('SELECT email_alias,is_active FROM `groups` WHERE id=?', [groupId]);
  if (!group?.email_alias) return;
  const [members] = await cx.execute(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM server_email_accounts a WHERE a.linked_user_id=u.id
        AND a.email_address=u.company_email AND a.routing_state='retiring'
    ) THEN u.email ELSE COALESCE(u.company_email,u.email) END AS email
    FROM group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=? ORDER BY u.id`, [groupId]);
  await host({
    operation: 'alias', address: group.email_alias.toLowerCase(),
    recipients: group.is_active ? [...new Set(members.map(member => member.email))] : [],
  });
}

async function syncMemberAliases(cx, userId, host = module.exports.hostRouting) {
  if (!userId) return;
  const [groups] = await cx.execute(`SELECT gm.group_id FROM group_members gm
    JOIN \`groups\` g ON g.id=gm.group_id WHERE gm.user_id=? AND g.email_alias IS NOT NULL`, [userId]);
  for (const group of groups) await syncGroupAlias(cx, group.group_id, host);
}

async function repair(db, address, { settings, host = module.exports.hostRouting, login }) {
  address = mailboxAddress(address, settings.domain);
  if (!address) throw new SetupError(400, 'Invalid company mailbox address.');
  if (settings.reserved.includes(address)) throw new SetupError(409, 'Manage this system mailbox on the mail host.');
  return withRoutingLock(db, cx => transaction(cx, async () => {
    const { account, journal, target } = await routingRecord(cx, address);
    if (!account || account.routing_state !== 'normal' || (journal && journal.state !== 'ready')) {
      throw new SetupError(409, 'Use the email request to retry setup, or retry mailbox removal.');
    }
    if (journal && (journal.account_id !== account.id || journal.user_id !== account.linked_user_id ||
        journal.user_id !== account.service_auth_owner_id)) {
      throw new SetupError(409, 'Mailbox ownership changed after setup. Review the current account before repairing its route.');
    }
    // A legacy account with no ownership journal cannot adopt a marked host mailbox.
    await host({ operation: 'repair', address, target, owner_key: journal?.owner_key });
    await login(target, address);
    await cx.execute("UPDATE server_email_accounts SET server_status='active' WHERE id=?", [account.id]);
    return { success: true, message: 'Mailbox route and sign-in verified.', email_address: address,
      repair_log: ['Postfix lookup and IMAP/SMTP sign-in verified.'] };
  }));
}

async function retire(db, { address, userId, accountId, settings, host = module.exports.hostRouting }) {
  if (accountId !== undefined && (!Number.isSafeInteger(accountId) || accountId < 1)) {
    throw new SetupError(400, 'Invalid mailbox account ID.');
  }
  return withRoutingLock(db, async cx => {
    const start = await transaction(cx, async () => {
      if (userId !== undefined) {
        const [[owner]] = await cx.execute('SELECT company_email FROM users WHERE id=? FOR UPDATE', [userId]);
        if (!owner) throw new SetupError(404, 'User not found.');
        const [[request]] = await cx.execute('SELECT address FROM mailbox_provisioning WHERE user_id=? FOR UPDATE', [userId]);
        const current = owner.company_email || request?.address;
        if (address !== undefined && mailboxAddress(address, settings.domain) !== mailboxAddress(current, settings.domain)) {
          throw new SetupError(409, 'The member’s mailbox changed. Refresh the list before retiring it.');
        }
        address = current;
      }
      address = mailboxAddress(address, settings.domain);
      if (!address) throw new SetupError(400, 'No valid company mailbox address was supplied.');
      if (settings.reserved.includes(address)) throw new SetupError(409, 'Manage this system mailbox on the mail host.');
      const record = await routingRecord(cx, address);
      const linkedOwner = record.account?.linked_user_id || record.journal?.user_id;
      if (accountId !== undefined && (record.account?.id !== accountId || (userId === undefined && linkedOwner))) {
        throw new SetupError(409, 'The mailbox or its owner changed. Refresh the list before retiring it.');
      }
      if (userId !== undefined && linkedOwner !== userId) {
        throw new SetupError(409, 'The mailbox does not belong to this member.');
      }
      if (!record.account) {
        // Setup can stop after reserving a host mailbox but before activating its account.
        // Persist retirement before the first host call so approval cannot resume after a restart.
        const [created] = await cx.execute(`INSERT INTO server_email_accounts
          (email_address, server_username, linked_user_id, server_status, routing_state)
          VALUES (?, ?, ?, 'inactive', 'retiring')`, [address, record.target, record.journal.user_id]);
        await cx.execute('UPDATE mailbox_provisioning SET account_id=? WHERE request_id=?',
          [created.insertId, record.journal.request_id]);
        return routingRecord(cx, address);
      }
      if (record.account.routing_state !== 'retired') {
        await cx.execute(`UPDATE server_email_accounts SET routing_state='retiring',
          server_status='inactive', service_auth_enabled=0 WHERE id=?`, [record.account.id]);
      }
      return record;
    });
    if (start.account.routing_state === 'retired') {
      return { message: 'Mailbox was already retired.', deleted_email: address };
    }
    const ownerId = start.account.linked_user_id || start.journal?.user_id;
    await syncMemberAliases(cx, ownerId, host);
    await host({ operation: 'delete', address, target: start.target, owner_key: start.journal?.owner_key });
    await transaction(cx, async () => {
      const current = await routingRecord(cx, address);
      if (current.account?.id !== start.account.id || current.journal?.owner_key !== start.journal?.owner_key) {
        throw new SetupError(409, 'Mailbox ownership changed during retirement.');
      }
      await cx.execute(`UPDATE users SET company_email=NULL, company_email_created_at=NULL,
        company_email_last_reset=NULL, email_server_status='inactive' WHERE company_email=?
        AND id IN (?,?)`, [address, start.account.linked_user_id || 0, start.journal?.user_id || 0]);
      if (start.journal) {
        await cx.execute("UPDATE email_requests SET status='rejected', rejection_reason='Mailbox retired' WHERE id=?", [start.journal.request_id]);
        await cx.execute('DELETE FROM mailbox_provisioning WHERE request_id=?', [start.journal.request_id]);
      }
      await cx.execute(`UPDATE server_email_accounts SET routing_state='retired', linked_user_id=NULL,
        email_password_encrypted=NULL, service_auth_enabled=0 WHERE id=?`, [start.account.id]);
      if (ownerId) await cx.execute(`INSERT INTO notifications(user_id,type,title,message,data)
        VALUES (?,'email_created','Company mailbox retired',?,?)`,
        [ownerId, `Routing and Owtranet access were removed for ${address}.`, JSON.stringify({ address })]);
    });
    return { message: 'Mailbox routing and Owtranet access removed. Existing mail was preserved.', deleted_email: address };
  });
}

module.exports = { isActiveMember, addressBelongsToAnotherMember, decide, verifyLogin, mailboxAddress, withRoutingLock, hostRouting, syncGroupAlias, syncMemberAliases, repair, retire, SetupError };
