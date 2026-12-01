const { visiblePostsWhere } = require('./postVisibility');

const directoryColumns = `u.id, u.name, u.github_username, u.intranet_username, u.avatar_url, u.bio,
  u.department, u.position, u.company, u.company_email, u.role, u.created_at, u.calendar_link,
  u.agent_embed_code, u.account_type`;

async function getMemberProfile(db, username, viewer) {
  const byId = username.startsWith('id:');
  if (byId && !/^id:[1-9][0-9]*$/.test(username)) return null;

  let [rows] = await db.execute(
    `SELECT ${directoryColumns} FROM users u WHERE ${byId ? 'u.id' : 'u.intranet_username'} = ?`,
    [byId ? username.slice(3) : username]
  );
  if (!byId && !rows.length) {
    [rows] = await db.execute(
      `SELECT ${directoryColumns} FROM ai_agents a JOIN users u ON u.id = a.user_id WHERE a.handle = ?`,
      [username]
    );
  }
  const user = rows[0];
  if (!user) return null;
  const privileged = user.id === viewer.userId || viewer.role === 'admin';
  if (!privileged && !['admin', 'moderator', 'user', 'system'].includes(user.role)) return null;

  if (privileged) {
    const [[details]] = await db.execute(
      'SELECT email, other_emails, last_login, email_notification_preference, email_notification_mode, email_provider FROM users WHERE id = ?',
      [user.id]
    );
    Object.assign(user, details);
    const [investmentData] = await db.execute(`
      SELECT COALESCE(SUM(
        CASE
          WHEN d.type = 'member_payment' AND d.user_id = ? THEN d.amount * d.risk_multiplier
          WHEN d.type = 'member_payment' AND d.nominee_user_id = ? THEN -(d.amount * d.risk_multiplier)
          WHEN d.type != 'member_payment' AND (d.user_id = ? OR d.nominee_user_id = ?)
            THEN COALESCE(d.theoretical_value_usd, d.amount, 0)
          ELSE 0
        END
      ), 0) as total_investment
      FROM deliverables d
      WHERE (d.user_id = ? OR d.nominee_user_id = ?) AND d.status IN ('approved', 'paid')
    `, [user.id, user.id, user.id, user.id, user.id, user.id]);
    user.total_investment = Number(investmentData[0]?.total_investment || 0);
  }
  if (user.account_type === 'ai_agent') {
    const [agents] = await db.execute(
      `SELECT handle, kind, tagline, description, elevenlabs_agent_id, skill_command, skill_url, responds_to_mentions
       FROM ai_agents WHERE user_id = ?`,
      [user.id]
    );
    user.ai_agent = agents[0] || null;
    if (user.role === 'system') delete user.email;
  }

  const visibility = visiblePostsWhere('p', viewer.userId);
  [user.posts] = await db.execute(
    `SELECT p.id, p.title, p.slug, p.view_count, p.created_at FROM posts p
     WHERE p.user_id = ? AND ${visibility.sql} ORDER BY p.created_at DESC, p.id DESC LIMIT 10`,
    [user.id, ...visibility.params]
  );
  user.github_issues = [];
  if (user.github_username) {
    [user.github_issues] = await db.execute(
      'SELECT * FROM github_issues WHERE assignee_github_username = ? ORDER BY updated_at DESC LIMIT 10',
      [user.github_username]
    );
  }
  return user;
}

module.exports = { getMemberProfile };
