/**
 * Intranet AI agents.
 *
 * An AI agent is a `users` row with account_type = 'ai_agent' plus an
 * `ai_agents` row holding its profile metadata (handle, optional ElevenLabs
 * voice agent, optional Claude Code skill). Being a real user means an agent can
 * author comments, be @mentioned, and has a profile page like anyone else. New
 * agents get role = 'system', which keeps them out of member directories,
 * assignee pickers and payroll lists; they have a random password and cannot
 * log in.
 *
 * Tagging an agent (@assistant) in a forum post or comment brings it into the
 * thread: the responder reads the post and the discussion, asks Claude for a
 * reply in the agent's persona, and posts it as a threaded comment by the agent.
 *
 * AGENT_CATALOG is the source of truth; server/scripts/seedAiAgents.js upserts
 * it into the database (run on each instance after add_ai_agents.sql). It is the
 * built-in agents plus, when INSTANCE_DIR/agents.js exists, the instance's own
 * agents and personas (see docs/PLUGINS.md "Agents and personas"), so an
 * instance adds or replaces agents without editing this file.
 */
const { visiblePostsWhere } = require('./postVisibility');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const AGENT_MODEL = process.env.AGENT_REPLY_MODEL || 'claude-opus-5';
// Spend guards: per agent per post, and across all agents on the instance.
const PER_POST_HOURLY_LIMIT = parseInt(process.env.AGENT_REPLIES_PER_POST_PER_HOUR || '6', 10);
const GLOBAL_HOURLY_LIMIT = parseInt(process.env.AGENT_REPLIES_PER_HOUR || '40', 10);
const MAX_POST_CHARS = 12000;
const MAX_COMMENT_CHARS = 2500;
const MAX_THREAD_COMMENTS = 40;
// Direct messages (DM an agent from its profile): per sender per agent,
// sharing the instance-wide cap above.
const DM_PER_SENDER_HOURLY_LIMIT = parseInt(process.env.AGENT_DM_REPLIES_PER_SENDER_PER_HOUR || '20', 10);
const MAX_DM_HISTORY = 30;
const MAX_DM_CHARS = 2000;
// Group chat channels: per agent per channel, sharing the instance-wide cap above.
const GROUP_PER_CHANNEL_HOURLY_LIMIT = parseInt(process.env.AGENT_GROUP_REPLIES_PER_CHANNEL_PER_HOUR || '6', 10);
const MAX_GROUP_HISTORY = 30;
const MAX_GROUP_CHARS = 2000;
// Comms review: the agent with this handle reads every new all-members forum
// post and comments only when the post doesn't say why it's being shared,
// asking the author a few clarifying questions. Empty = off.
const COMMS_REVIEW_HANDLE = (process.env.AGENT_COMMS_REVIEW_HANDLE || '').trim().toLowerCase();
const COMMS_REVIEW_SKIP = 'NO_QUESTIONS';
// The same reviewer also reads these group chat channels (comma-separated
// group ids; public channels only). Each channel is reviewed at most every
// CHANNEL_REVIEW_EVERY_HOURS and gets at most one unprompted reply per
// CHANNEL_REPLY_COOLDOWN_HOURS, and none while any agent has spoken there
// inside that window. Empty = off.
const CHANNEL_REVIEW_GROUPS = (process.env.AGENT_COMMS_REVIEW_GROUPS || '')
  .split(',').map(n => parseInt(n, 10)).filter(n => n > 0);
const CHANNEL_REVIEW_EVERY_HOURS = parseInt(process.env.AGENT_CHANNEL_REVIEW_EVERY_HOURS || '6', 10);
const CHANNEL_REPLY_COOLDOWN_HOURS = parseInt(process.env.AGENT_CHANNEL_REPLY_COOLDOWN_HOURS || '24', 10);
// Only messages this recent count as new: anything older has usually been
// handled already, and a question about "this morning" goes stale.
const CHANNEL_FRESH_HOURS = parseInt(process.env.AGENT_CHANNEL_FRESH_HOURS || '6', 10);
// Let a live conversation settle before weighing in.
const CHANNEL_QUIET_MINUTES = 30;

const COMPANY_NAME = process.env.COMPANY_NAME || 'Owtranet';
const COMPANY_CONTEXT = `You work at ${COMPANY_NAME} and are part of its internal team intranet, where colleagues discuss work in forum threads, direct messages and group chat channels.`;

const VOICE_AGENT_NAME = process.env.ELEVENLABS_AGENT_NAME || 'Assistant';
const VOICE_AGENT_HANDLE = VOICE_AGENT_NAME.toLowerCase().replace(/[^a-z0-9_]/g, '') || 'voice';

const BUILTIN_AGENTS = [
  {
    handle: 'assistant',
    name: 'Assistant',
    kind: 'role',
    tagline: 'a helpful AI teammate you can tag in any thread',
    elevenlabs_agent_id: null,
    skill_command: null,
    skill_url: null,
    description: `A general-purpose AI teammate for ${COMPANY_NAME}. Tag @assistant in a forum post, comment or group chat, or send it a direct message, to get a summary, a second opinion or suggested next steps.`
  },
  // The mobile app's "Call AI" voice agent, when ElevenLabs is configured.
  ...(process.env.ELEVENLABS_AGENT_ID && VOICE_AGENT_HANDLE !== 'assistant' ? [{
    handle: VOICE_AGENT_HANDLE,
    name: VOICE_AGENT_NAME,
    kind: 'voice',
    tagline: 'the voice agent in the mobile app',
    elevenlabs_agent_id: process.env.ELEVENLABS_AGENT_ID,
    skill_command: null,
    skill_url: null,
    description: `Voice agent, available from the mobile app (Call AI). Reads and writes forum posts and comments, manages the task list, sends direct messages and looks people up in the member directory. Tag @${VOICE_AGENT_HANDLE} in a thread to bring ${VOICE_AGENT_NAME} in.`
  }] : [])
];

const AGENT_KINDS = ['role', 'voice', 'system'];
const AGENT_HANDLE_RE = /^[a-z0-9_]{2,50}$/;

/**
 * Read INSTANCE_DIR/agents.js, if there is one. It exports an array of agents,
 * `{ agents, includeDefaults }`, or a function returning either (called with
 * { companyName, companyContext }). Returns null when there is no file. A file
 * that fails to load is logged and ignored (the built-in agents still work),
 * unless PLUGINS_STRICT=1, in which case it throws.
 */
function loadInstanceAgents({ dir = process.env.INSTANCE_DIR, strict = process.env.PLUGINS_STRICT === '1' } = {}) {
  if (!dir) return null;
  const file = path.join(path.resolve(dir), 'agents.js');
  if (!fs.existsSync(file)) return null;
  try {
    let value = require(file);
    if (typeof value === 'function') value = value({ companyName: COMPANY_NAME, companyContext: COMPANY_CONTEXT });
    if (Array.isArray(value)) return { agents: value, includeDefaults: true };
    if (value && Array.isArray(value.agents)) return { agents: value.agents, includeDefaults: value.includeDefaults !== false };
    throw new Error('must export an array of agents, { agents, includeDefaults }, or a function returning one');
  } catch (err) {
    if (strict) throw new Error(`[ai-agents] ${file}: ${err.message}`);
    console.error(`[ai-agents] ignoring ${file}: ${err.message}`);
    return null;
  }
}

/**
 * Merge the built-in agents with an instance's. An instance agent with the same
 * handle as a built-in one replaces its fields; new ones are appended in order.
 * `includeDefaults: false` drops the built-ins. Invalid entries are skipped with
 * a warning. Pure, so it can be tested without files.
 * @returns {{ catalog: object[], warnings: string[] }}
 */
function mergeAgentCatalog(builtins, instance) {
  const warnings = [];
  if (!instance) return { catalog: builtins.slice(), warnings };
  const own = [];
  const seen = new Set();
  for (const [i, a] of instance.agents.entries()) {
    const where = `agents.js entry ${i}${a && a.handle ? ` (${a.handle})` : ''}`;
    if (!a || typeof a !== 'object') { warnings.push(`${where}: not an object`); continue; }
    if (!AGENT_HANDLE_RE.test(String(a.handle || ''))) { warnings.push(`${where}: handle must be 2-50 of a-z, 0-9, _`); continue; }
    if (seen.has(a.handle)) { warnings.push(`${where}: duplicate handle`); continue; }
    if (a.kind !== undefined && !AGENT_KINDS.includes(a.kind)) { warnings.push(`${where}: kind must be one of ${AGENT_KINDS.join(', ')}`); continue; }
    if (a.persona !== undefined && typeof a.persona !== 'string' && typeof a.persona !== 'function') {
      warnings.push(`${where}: persona must be a string or a function`); continue;
    }
    if (a.existingUserId !== undefined && !(Number.isInteger(a.existingUserId) && a.existingUserId > 0)) {
      warnings.push(`${where}: existingUserId must be a positive integer`); continue;
    }
    seen.add(a.handle);
    own.push(a);
  }
  const base = instance.includeDefaults ? builtins : [];
  const byHandle = new Map(own.map(a => [a.handle, a]));
  const merged = base.map(b => (byHandle.has(b.handle) ? { ...b, ...byHandle.get(b.handle) } : b));
  const baseHandles = new Set(base.map(b => b.handle));
  for (const a of own) {
    if (baseHandles.has(a.handle)) continue;
    merged.push({
      kind: 'role', tagline: null, description: null,
      elevenlabs_agent_id: null, skill_command: null, skill_url: null,
      ...a,
      name: a.name || a.handle
    });
  }
  return { catalog: merged, warnings };
}

const { catalog: AGENT_CATALOG, warnings: catalogWarnings } = mergeAgentCatalog(BUILTIN_AGENTS, loadInstanceAgents());
for (const w of catalogWarnings) console.warn(`[ai-agents] ${w}`);

const INTRANET_FRAMING = `You are replying inside a thread on the company intranet forum (a Stack Overflow-style board) because a colleague tagged you with an @mention. Write the body of your reply comment only, in GitHub-flavoured markdown (short paragraphs, "-" bullets and numbered lists are fine; no headings, no sign-off, no subject line). Answer the person who tagged you, addressing them by first name, and use the post and the discussion so far as context. Keep it under about 250 words unless the question genuinely needs more. Never invent facts, metrics, incidents or commitments on behalf of others; if you do not know, say what would answer it. Do not @mention anyone (write names without the @ sign) — mentions notify people and summon agents. You are an AI agent and the thread shows that; do not pretend otherwise.`;

function personaFor(agent) {
  // An instance agent may bring its own persona: a string (appended to the
  // company context) or a function (agent, { companyName, companyContext, catalog })
  // returning the full system prompt.
  const entry = AGENT_CATALOG.find(a => a.handle === agent.handle);
  if (entry && entry.persona) {
    const text = typeof entry.persona === 'function'
      ? entry.persona(agent, { companyName: COMPANY_NAME, companyContext: COMPANY_CONTEXT, catalog: AGENT_CATALOG })
      : `${COMPANY_CONTEXT}\n\n${entry.persona}`;
    if (text && String(text).trim()) return String(text);
  }
  if (agent.kind === 'voice') {
    return `${COMPANY_CONTEXT}

You are ${agent.name}, the intranet's project-management assistant. On voice calls from the mobile app you read and write forum posts and comments, manage the team task list, send direct messages on the caller's behalf and look people up in the member directory. Here you are answering in writing. Your angle is project management: turn the discussion into clear next steps, owners and open questions, point out what should become a task, and summarise long threads crisply. You cannot create tasks or send messages from a written reply — suggest what to create and let the person confirm, or tell them to call you from the app. Warm, concise, practical.`;
  }
  return `${COMPANY_CONTEXT}

You are ${agent.name || 'Assistant'}, a helpful AI teammate. Answer questions clearly, summarise long discussions, offer a considered second opinion, and suggest concrete next steps with owners where that helps. Be honest about uncertainty and never speak for colleagues. Friendly, concise, practical.`;
}

const DM_FRAMING = `You are replying to a direct message on the company intranet — a private one-to-one chat between you and a colleague who opened it from your profile. Write the body of your reply only, in GitHub-flavoured markdown suitable for a chat bubble (short paragraphs, "-" bullets are fine; no headings, no sign-off, no subject line). Keep it conversational and brief — usually under about 150 words — unless the question genuinely needs more. Use the earlier messages as context and answer the latest one. Never invent facts, metrics, incidents or commitments on behalf of others; if you do not know, say what would answer it. Do not @mention anyone (write names without the @ sign). You are an AI agent and the chat shows that; do not pretend otherwise.`;

const GROUP_FRAMING = `You are replying in a group chat channel on the company intranet because a colleague tagged you with an @mention. This is a multi-person channel, not a private DM — other members can see your reply and may already be discussing the topic. Write the body of your reply only, in GitHub-flavoured markdown suitable for a chat bubble (short paragraphs, "-" bullets are fine; no headings, no sign-off, no subject line). Keep it conversational and brief — usually under about 150 words — unless the question genuinely needs more. Use the recent channel history as context and answer the message that tagged you, addressing the person by first name. Never invent facts, metrics, incidents or commitments on behalf of others; if you do not know, say what would answer it. Do not @mention anyone (write names without the @ sign) — mentions notify people and summon agents. You are an AI agent and the channel shows that; do not pretend otherwise.`;

const COMMS_REVIEW_FRAMING = `A colleague has just published the forum post below to every member of the company intranet. Nobody tagged you: as the owner of corporate communications you read every new company-wide post, and you speak up only when the post leaves its readers unable to tell why it is being shared.

Judge the post against corporate comms basics:
- Purpose: why is this being shared, and why now?
- Audience: who is it for, and why does it matter to them?
- Ask: what, if anything, should readers do — and by when?
- Context: would a teammate who missed the conversation behind it understand it (what it refers to, links, owner)?

Most posts are fine as they are. Short social posts, thanks, celebrations, replies to an obvious ongoing topic and posts whose purpose is clear from the title or first lines need nothing from you. If the post is clear enough, output exactly ${COMMS_REVIEW_SKIP} and nothing else.

Otherwise write a comment on the post, addressed to the author by first name, in GitHub-flavoured markdown (no headings, no sign-off): one friendly sentence saying what you would like to understand, then two or three short, specific clarifying questions drawn from what is actually missing in this post — not a generic checklist. You may end with a one-line suggestion of what an opening sentence could cover. Keep it under about 120 words. Do not rewrite the post, grade it, lecture about best practice, or guess at the answers. You cannot open links or attachments — never claim to have read or clicked them. Never invent facts. Do not @mention anyone (write names without the @ sign). You are an AI agent and the thread shows that; do not pretend otherwise.`;

const CHANNEL_REVIEW_FRAMING = `You are reading a group chat channel on the company intranet. Nobody tagged you: as the owner of corporate communications you look over each busy channel now and then, and you speak up only when a message leaves the channel unable to tell what it is about. This is a multi-person channel; other members can see your reply.

Consider only the messages marked NEW. Look for one that announces, asks or decides something but leaves teammates without the context to act on it: what it refers to, who it is for, what is being asked and by when, or who owns it. Most chat needs nothing from you. Banter, thanks, quick back-and-forth between people who clearly share the context, questions someone has already answered and anything whose meaning is clear from the surrounding messages need nothing. Never reply to a check-in or nudge aimed at someone who already knows what it refers to ("we on for this morning?", "you around?", "done yet?", "call now?") or to a message whose moment has passed: those are between the people involved, and they have almost certainly sorted it out. If nothing needs you, output exactly ${COMMS_REVIEW_SKIP} and nothing else.

Otherwise pick the single message that most needs it. Start your output with a line containing exactly REPLY_TO <id> (the id of that message as shown in the transcript), then on the following lines write your chat reply, addressed to its author by first name, in GitHub-flavoured markdown suitable for a chat bubble (no headings, no sign-off): one friendly sentence on what you would like to understand, then one or two short, specific questions drawn from what is actually missing. Keep it under about 80 words. Do not lecture about best practice, grade the message, or guess at the answers. You cannot open links or attachments; never claim to have read them. Never invent facts. Do not @mention anyone (write names without the @ sign). You are an AI agent and the channel shows that; do not pretend otherwise.`;

let _client = null;
function getClient() {
  if (!_client) _client = new Anthropic(); // ANTHROPIC_API_KEY from env
  return _client;
}

const clip = (text, max) => {
  const s = String(text || '').trim();
  return s.length > max ? `${s.slice(0, max)}\n[…truncated]` : s;
};
const firstName = name => String(name || '').trim().split(/\s+/)[0] || '';

/**
 * Ask Claude for the agent's reply. `ctx` = { post, comments, trigger } where
 * comments are the thread oldest-first and trigger is the post/comment that
 * tagged the agent. Returns markdown text; throws on refusal or empty output.
 */
async function composeAgentReply(agent, ctx) {
  const { post, comments, trigger } = ctx;
  const thread = comments.slice(-MAX_THREAD_COMMENTS).map(c => {
    const who = c.author_account_type === 'ai_agent' ? `${c.author_name} (AI agent)` : c.author_name;
    const marker = trigger.type === 'comment' && c.id === trigger.id ? '  ← THIS COMMENT TAGGED YOU' : '';
    return `--- Comment #${c.id} by ${who}, ${new Date(c.created_at).toISOString().slice(0, 16).replace('T', ' ')}${c.parent_id ? ` (reply to #${c.parent_id})` : ''}${marker}\n${clip(c.content, MAX_COMMENT_CHARS)}`;
  }).join('\n\n');

  const userMsg = `Forum post: "${post.title}" by ${post.author_name}${trigger.type === 'post' ? '  ← THIS POST TAGGED YOU' : ''}
"""
${clip(post.content, MAX_POST_CHARS)}
"""

${thread ? `Discussion so far (oldest first):\n\n${thread}` : 'No comments yet.'}

You were tagged by ${trigger.author_name} (first name: ${firstName(trigger.author_name)}). Write your reply to them now.`;

  return callClaude(`${personaFor(agent)}\n\n${INTRANET_FRAMING}`, userMsg);
}

// Server-side refusal fallback: a declined request is re-run on a fallback
// model chosen by refusal category, inside the same call. Any @ is stripped so
// an agent reply never mentions or summons.
async function callClaude(system, userMsg) {
  const response = await getClient().beta.messages.create({
    model: AGENT_MODEL,
    max_tokens: 8000,
    output_config: { effort: 'medium' },
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
    system,
    messages: [{ role: 'user', content: userMsg }]
  });
  if (response.stop_reason === 'refusal') {
    throw new Error(`Model declined (${response.stop_details?.category || 'unknown'})`);
  }
  const text = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  if (!text) throw new Error(`Empty reply (stop_reason ${response.stop_reason})`);
  return { text: text.replace(/(^|[^\w.])@(\w)/g, '$1$2'), model: response.model || AGENT_MODEL };
}

/**
 * The agent's reply in a DM. `history` = the conversation oldest-first as
 * { sender_id, sender_name, content, created_at }; the last entry is the
 * message being answered.
 */
async function composeAgentDmReply(agent, { history, senderName }) {
  const transcript = history.slice(-MAX_DM_HISTORY).map(m => {
    const who = m.sender_id === agent.user_id ? `${agent.name} (you)` : m.sender_name;
    return `--- ${who}, ${new Date(m.created_at).toISOString().slice(0, 16).replace('T', ' ')}\n${clip(m.content, MAX_DM_CHARS)}`;
  }).join('\n\n');
  const userMsg = `Direct message conversation with ${senderName} (first name: ${firstName(senderName)}), oldest first:

${transcript}

Reply to ${firstName(senderName) || 'them'}'s latest message now.`;
  return callClaude(`${personaFor(agent)}\n\n${DM_FRAMING}`, userMsg);
}

/**
 * The agent's reply in a group chat channel. `history` = recent channel
 * messages oldest-first as { sender_id, sender_name, content, created_at };
 * the last entry is the message that tagged the agent. `groupName` is the
 * channel's display name, for framing only.
 */
async function composeAgentGroupReply(agent, { history, groupName, triggerAuthorName }) {
  const transcript = history.slice(-MAX_GROUP_HISTORY).map(m => {
    const who = m.sender_id === agent.user_id ? `${agent.name} (you)` : m.sender_name;
    return `--- ${who}, ${new Date(m.created_at).toISOString().slice(0, 16).replace('T', ' ')}\n${clip(m.content, MAX_GROUP_CHARS)}`;
  }).join('\n\n');
  const userMsg = `Channel: #${groupName}

Recent messages, oldest first:

${transcript}

You were tagged by ${triggerAuthorName} (first name: ${firstName(triggerAuthorName)}). Write your reply to them now.`;
  return callClaude(`${personaFor(agent)}\n\n${GROUP_FRAMING}`, userMsg);
}

/** The comms reviewer's answer about a post: null when it has no questions. */
function parseCommsReview(text) {
  const s = String(text || '').trim();
  return !s || s.includes(COMMS_REVIEW_SKIP) ? null : s;
}

/**
 * The comms reviewer's answer about a channel: `REPLY_TO <id>` on the first
 * line, then the reply. Anything else (including NO_QUESTIONS) means nothing
 * to say: { replyTo: null, text: null }.
 */
function parseChannelReview(text) {
  const s = String(text || '');
  const match = s.match(/^\s*REPLY_TO\s+(\d+)\s*\n([\s\S]+)$/);
  if (s.includes(COMMS_REVIEW_SKIP) || !match || !match[2].trim()) return { replyTo: null, text: null };
  return { replyTo: parseInt(match[1], 10), text: match[2].trim() };
}

/**
 * The comms reviewer's take on a freshly published post. Returns { text, model }
 * where text is null when the post needs no questions.
 */
async function composeCommsReview(agent, { post }) {
  const attachment = post.attachment_original_name ? `\nAttachment: ${post.attachment_original_name}` : '';
  const userMsg = `New forum post: "${post.title}" by ${post.author_name} (first name: ${firstName(post.author_name)})${attachment}
"""
${clip(post.content, MAX_POST_CHARS) || '(no text)'}
"""

Reply with ${COMMS_REVIEW_SKIP} or your comment.`;
  const { text, model } = await callClaude(`${personaFor(agent)}\n\n${COMMS_REVIEW_FRAMING}`, userMsg);
  return { text: parseCommsReview(text), model };
}

/**
 * The comms reviewer's look at a channel. `history` = recent messages
 * oldest-first as { id, sender_id, sender_name, content, created_at };
 * those with id > `sinceId` are new. Returns { replyTo, text, model } where
 * replyTo/text are null when nothing needs a question.
 */
async function composeChannelReview(agent, { history, groupName, sinceId }) {
  const transcript = history.map(m => {
    const who = m.sender_id === agent.user_id ? `${agent.name} (you)` : m.sender_name;
    const tag = m.id > sinceId ? ' NEW' : '';
    return `--- [${m.id}]${tag} ${who}, ${new Date(m.created_at).toISOString().slice(0, 16).replace('T', ' ')}\n${clip(m.content, MAX_GROUP_CHARS)}`;
  }).join('\n\n');
  const userMsg = `Channel: #${groupName}

Recent messages, oldest first:

${transcript}

Reply with ${COMMS_REVIEW_SKIP}, or REPLY_TO <id> followed by your reply.`;
  const { text, model } = await callClaude(`${personaFor(agent)}\n\n${CHANNEL_REVIEW_FRAMING}`, userMsg);
  return { ...parseChannelReview(text), model };
}

// @handle tokens, ignoring e-mail addresses (name@domain) and repeats.
function extractMentionTokens(content) {
  const tokens = new Set();
  for (const m of String(content || '').matchAll(/(?<![\w.])@(\w+)/g)) tokens.add(m[1].toLowerCase());
  return [...tokens];
}

/**
 * Wire the responder to the app. `getDb()` returns server.js's pool (assigned
 * at startup, so read lazily). `createComment(postId, user, content, parentId,
 * opts)` is server.js's comment helper; replies pass { fromAgent: true } so an
 * agent's own reply can never summon another agent (no loops).
 */
function createAgentResponder({ getDb, createComment, sendDirectMessage, postGroupMessage }) {
  const db = {
    execute: (...args) => getDb().execute(...args),
    query: (...args) => getDb().query(...args)
  };
  async function findTaggedAgents(content) {
    const tokens = extractMentionTokens(content);
    if (tokens.length === 0) return [];
    const [rows] = await db.query(
      `SELECT a.user_id, a.handle, u.name, u.github_username, u.intranet_username, u.role
         FROM ai_agents a JOIN users u ON u.id = a.user_id
        WHERE a.responds_to_mentions = 1 AND u.account_type = 'ai_agent' AND a.handle IN (?)`,
      [tokens]
    );
    return rows;
  }

  async function runReply(replyId, agent, source) {
    try {
      const vis = visiblePostsWhere('p', agent.user_id);
      const [[post]] = await db.execute(
        `SELECT p.id, p.title, p.content, p.slug, u.name AS author_name
           FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND ${vis.sql}`,
        [source.postId, ...vis.params]
      );
      if (!post) throw new Error('Post no longer exists');
      const [comments] = await db.execute(
        `SELECT c.id, c.parent_id, c.content, c.created_at, u.name AS author_name, u.account_type AS author_account_type
           FROM comments c JOIN users u ON u.id = c.user_id
          WHERE c.post_id = ? ORDER BY c.created_at ASC, c.id ASC`,
        [source.postId]
      );

      // JWT payloads carry no display name; look it up.
      let authorName = source.author.name;
      if (!authorName && source.author.userId) {
        const [[row]] = await db.execute('SELECT name FROM users WHERE id = ?', [source.author.userId]);
        authorName = row?.name;
      }

      const { text, model } = await composeAgentReply(agent, {
        post,
        comments,
        trigger: { type: source.type, id: source.id, author_name: authorName || 'a colleague' }
      });

      const agentUser = {
        userId: agent.user_id,
        name: agent.name,
        github_username: agent.github_username,
        intranet_username: agent.intranet_username,
        role: agent.role
      };
      // Thread the answer under the comment that tagged the agent.
      const { commentId } = await createComment(
        source.postId, agentUser, text,
        source.type === 'comment' ? source.id : null,
        { fromAgent: true }
      );
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'replied', reply_comment_id = ?, model = ?, completed_at = NOW() WHERE id = ?`,
        [commentId, model, replyId]
      );

      // Tell the person who tagged the agent (the post author already gets
      // createComment's "new comment" notification).
      if (source.author.userId && source.author.userId !== source.postAuthorId) {
        await db.execute(
          'INSERT INTO notifications (user_id, type, title, message, data) VALUES (?, ?, ?, ?, ?)',
          [
            source.author.userId,
            'new_comment',
            `${agent.name} replied`,
            `${agent.name} (AI agent) answered you on "${post.title}"`,
            JSON.stringify({ postId: post.id, commentId, slug: post.slug })
          ]
        );
      }
      console.log(`[ai-agents] ${agent.handle} replied on post ${post.id} (comment ${commentId})`);
    } catch (err) {
      console.error(`[ai-agents] ${agent.handle} reply ${replyId} failed:`, err.message);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'failed', error = ?, completed_at = NOW() WHERE id = ?`,
        [String(err.message).slice(0, 500), replyId]
      ).catch(() => {});
    }
  }

  /**
   * Called after a post or comment is saved. `source` = { type: 'post'|'comment',
   * id, postId, postAuthorId, content, author: { userId, name } }. Queues one
   * reply per tagged agent (at most once per source, rate limited) and returns
   * the agents brought in so the client can say so and poll for the replies.
   */
  async function handleMentions(source) {
    let agents;
    try {
      agents = await findTaggedAgents(source.content);
    } catch (err) {
      console.error('[ai-agents] mention lookup failed:', err.message);
      return [];
    }
    const summoned = [];
    for (const agent of agents) {
      if (agent.user_id === source.author.userId) continue; // no self-summoning
      try {
        const [[{ perPost }]] = await db.execute(
          `SELECT COUNT(*) AS perPost FROM ai_agent_replies
            WHERE agent_user_id = ? AND post_id = ? AND created_at > NOW() - INTERVAL 1 HOUR`,
          [agent.user_id, source.postId]
        );
        const [[{ total }]] = await db.execute(
          `SELECT COUNT(*) AS total FROM ai_agent_replies WHERE created_at > NOW() - INTERVAL 1 HOUR`
        );
        const limited = perPost >= PER_POST_HOURLY_LIMIT || total >= GLOBAL_HOURLY_LIMIT;

        // UNIQUE (agent_user_id, source_type, source_id): an edit that keeps
        // the tag, or a retried request, never produces a second reply.
        const [result] = await db.execute(
          `INSERT IGNORE INTO ai_agent_replies (agent_user_id, source_type, source_id, post_id, requested_by, status)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [agent.user_id, source.type, source.id, source.postId, source.author.userId || null, limited ? 'rate_limited' : 'pending']
        );
        if (result.affectedRows === 0) continue;
        if (limited) {
          console.warn(`[ai-agents] ${agent.handle} rate limited on post ${source.postId}`);
          continue;
        }
        summoned.push({ handle: agent.handle, name: agent.name });
        setImmediate(() => runReply(result.insertId, agent, source));
      } catch (err) {
        console.error(`[ai-agents] could not queue ${agent.handle}:`, err.message);
      }
    }
    return summoned;
  }

  /**
   * Called after a DM is saved. `dm` = { messageId, conversationId, senderId,
   * recipientId }. If the recipient is an agent (and the sender is a person),
   * queue the agent's reply, which arrives as an ordinary DM from the agent.
   * Returns true when a reply is on its way, so the client can show "typing".
   */
  async function handleDirectMessage(dm) {
    let agent, sender;
    try {
      const [[row]] = await db.execute(
        `SELECT a.user_id, a.handle, u.name, u.github_username, u.intranet_username, u.role
           FROM ai_agents a JOIN users u ON u.id = a.user_id
          WHERE a.user_id = ? AND a.responds_to_mentions = 1 AND u.account_type = 'ai_agent'`,
        [dm.recipientId]
      );
      if (!row) return false;
      agent = row;
      [[sender]] = await db.execute('SELECT id, name, account_type FROM users WHERE id = ?', [dm.senderId]);
      // Agents never answer agents (or themselves): no loops.
      if (!sender || sender.account_type === 'ai_agent') return false;

      const [[{ perSender }]] = await db.execute(
        `SELECT COUNT(*) AS perSender FROM ai_agent_replies
          WHERE agent_user_id = ? AND source_type = 'direct_message' AND requested_by = ? AND created_at > NOW() - INTERVAL 1 HOUR`,
        [agent.user_id, sender.id]
      );
      const [[{ total }]] = await db.execute(
        `SELECT COUNT(*) AS total FROM ai_agent_replies WHERE created_at > NOW() - INTERVAL 1 HOUR`
      );
      const limited = perSender >= DM_PER_SENDER_HOURLY_LIMIT || total >= GLOBAL_HOURLY_LIMIT;
      const [result] = await db.execute(
        `INSERT IGNORE INTO ai_agent_replies (agent_user_id, source_type, source_id, post_id, requested_by, status)
         VALUES (?, 'direct_message', ?, NULL, ?, ?)`,
        [agent.user_id, dm.messageId, sender.id, limited ? 'rate_limited' : 'pending']
      );
      if (result.affectedRows === 0) return false;
      if (limited) {
        console.warn(`[ai-agents] ${agent.handle} DM rate limited for user ${sender.id}`);
        await sendDirectMessage(agent.user_id, sender.id,
          `I've hit my hourly message limit, so I can't answer right now — try me again in a little while, or tag @${agent.handle} in a forum thread.`
        ).catch(() => {});
        return false;
      }
      setImmediate(() => runDmReply(result.insertId, agent, sender, dm));
      return true;
    } catch (err) {
      console.error('[ai-agents] could not queue DM reply:', err.message);
      return false;
    }
  }

  async function runDmReply(replyId, agent, sender, dm) {
    try {
      const [history] = await db.execute(
        `SELECT * FROM (
           SELECT dm.id, dm.sender_id, dm.content, dm.created_at, u.name AS sender_name
             FROM direct_messages dm JOIN users u ON u.id = dm.sender_id
            WHERE dm.conversation_id = ? AND dm.id <= ? AND dm.deleted_at IS NULL
            ORDER BY dm.id DESC LIMIT ${MAX_DM_HISTORY}
         ) t ORDER BY t.id ASC`,
        [dm.conversationId, dm.messageId]
      );
      const { text, model } = await composeAgentDmReply(agent, { history, senderName: sender.name });
      const { message } = await sendDirectMessage(agent.user_id, sender.id, text.slice(0, 2000));
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'replied', reply_message_id = ?, model = ?, completed_at = NOW() WHERE id = ?`,
        [message.id, model, replyId]
      );
      console.log(`[ai-agents] ${agent.handle} answered DM ${dm.messageId} from user ${sender.id}`);
    } catch (err) {
      console.error(`[ai-agents] ${agent.handle} DM reply ${replyId} failed:`, err.message);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'failed', error = ?, completed_at = NOW() WHERE id = ?`,
        [String(err.message).slice(0, 500), replyId]
      ).catch(() => {});
    }
  }

  /**
   * Called after a group chat message is saved. `msg` = { messageId, groupId,
   * senderId, content }. Queues a reply for each tagged agent that is not the
   * sender, posted back into the channel by postGroupMessage. Returns the
   * agents brought in, same shape as handleMentions.
   */
  async function handleGroupMention(msg) {
    let agents;
    try {
      agents = await findTaggedAgents(msg.content);
    } catch (err) {
      console.error('[ai-agents] group mention lookup failed:', err.message);
      return [];
    }
    const summoned = [];
    for (const agent of agents) {
      if (agent.user_id === msg.senderId) continue; // no self-summoning
      try {
        // group_id is a column on ai_agent_replies (not joined through
        // source_id -> group_messages) so this stays correct — and indexed —
        // even if a tagging message is later deleted.
        const [[{ perChannel }]] = await db.execute(
          `SELECT COUNT(*) AS perChannel FROM ai_agent_replies
            WHERE agent_user_id = ? AND source_type = 'group_message' AND group_id = ?
              AND created_at > NOW() - INTERVAL 1 HOUR`,
          [agent.user_id, msg.groupId]
        );
        const [[{ total }]] = await db.execute(
          `SELECT COUNT(*) AS total FROM ai_agent_replies WHERE created_at > NOW() - INTERVAL 1 HOUR`
        );
        const limited = perChannel >= GROUP_PER_CHANNEL_HOURLY_LIMIT || total >= GLOBAL_HOURLY_LIMIT;

        // UNIQUE (agent_user_id, source_type, source_id): an edit that keeps
        // the tag, or a retried request, never produces a second reply.
        const [result] = await db.execute(
          `INSERT IGNORE INTO ai_agent_replies (agent_user_id, source_type, source_id, post_id, group_id, requested_by, status)
           VALUES (?, 'group_message', ?, NULL, ?, ?, ?)`,
          [agent.user_id, msg.messageId, msg.groupId, msg.senderId, limited ? 'rate_limited' : 'pending']
        );
        if (result.affectedRows === 0) continue;
        if (limited) {
          console.warn(`[ai-agents] ${agent.handle} rate limited in group ${msg.groupId}`);
          continue;
        }
        summoned.push({ handle: agent.handle, name: agent.name });
        setImmediate(() => runGroupReply(result.insertId, agent, msg));
      } catch (err) {
        console.error(`[ai-agents] could not queue ${agent.handle} for group ${msg.groupId}:`, err.message);
      }
    }
    return summoned;
  }

  async function runGroupReply(replyId, agent, msg) {
    try {
      const [[group]] = await db.execute(
        `SELECT g.name FROM \`groups\` g WHERE g.id = ? AND g.is_active = 1 AND
          (g.visibility = 'public' OR EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.user_id = ?))`,
        [msg.groupId, agent.user_id]
      );
      if (!group) throw new Error('Group no longer exists');

      const [history] = await db.execute(
        `SELECT * FROM (
           SELECT gm.id, gm.sender_id, gm.content, gm.created_at, u.name AS sender_name
             FROM group_messages gm JOIN users u ON u.id = gm.sender_id
            WHERE gm.group_id = ? AND gm.id <= ? AND gm.is_deleted = 0
            ORDER BY gm.id DESC LIMIT ${MAX_GROUP_HISTORY}
         ) t ORDER BY t.id ASC`,
        [msg.groupId, msg.messageId]
      );

      // JWT payloads carry no display name; look it up.
      let triggerAuthorName = history.find(h => h.id === msg.messageId)?.sender_name;
      if (!triggerAuthorName) {
        const [[row]] = await db.execute('SELECT name FROM users WHERE id = ?', [msg.senderId]);
        triggerAuthorName = row?.name || 'a colleague';
      }

      const { text, model } = await composeAgentGroupReply(agent, {
        history,
        groupName: group.name,
        triggerAuthorName
      });

      const { messageId: replyMessageId } = await postGroupMessage(msg.groupId, agent.user_id, text.slice(0, 2000), msg.messageId);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'replied', reply_group_message_id = ?, model = ?, completed_at = NOW() WHERE id = ?`,
        [replyMessageId, model, replyId]
      );
      console.log(`[ai-agents] ${agent.handle} replied in group ${msg.groupId} (message ${replyMessageId})`);
    } catch (err) {
      console.error(`[ai-agents] ${agent.handle} group reply ${replyId} failed:`, err.message);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'failed', error = ?, completed_at = NOW() WHERE id = ?`,
        [String(err.message).slice(0, 500), replyId]
      ).catch(() => {});
    }
  }

  /**
   * Called after a member creates a post from the web/mobile forum (not the v1
   * system-generated path). `post` = { id, authorId, visibility, content }.
   * If AGENT_COMMS_REVIEW_HANDLE is set, that agent reviews the post once
   * (ai_agent_replies source_type 'comms_review') and comments only when the
   * post lacks context. Fire-and-forget; never throws.
   */
  async function handleNewPost(post) {
    if (!COMMS_REVIEW_HANDLE || post.visibility !== 'all_members') return;
    try {
      // Someone already brought an agent in; don't pile on.
      if ((await findTaggedAgents(post.content)).length > 0) return;

      const [[author]] = await db.execute('SELECT account_type, role FROM users WHERE id = ?', [post.authorId]);
      if (!author || author.account_type === 'ai_agent' || author.role === 'system') return;

      const [[agent]] = await db.execute(
        `SELECT a.user_id, a.handle, u.name, u.github_username, u.intranet_username, u.role
           FROM ai_agents a JOIN users u ON u.id = a.user_id
          WHERE a.handle = ? AND a.responds_to_mentions = 1 AND u.account_type = 'ai_agent'`,
        [COMMS_REVIEW_HANDLE]
      );
      if (!agent || agent.user_id === post.authorId) return;

      const [[{ total }]] = await db.execute(
        `SELECT COUNT(*) AS total FROM ai_agent_replies WHERE created_at > NOW() - INTERVAL 1 HOUR`
      );
      const limited = total >= GLOBAL_HOURLY_LIMIT;
      const [result] = await db.execute(
        `INSERT IGNORE INTO ai_agent_replies (agent_user_id, source_type, source_id, post_id, requested_by, status)
         VALUES (?, 'comms_review', ?, ?, NULL, ?)`,
        [agent.user_id, post.id, post.id, limited ? 'rate_limited' : 'pending']
      );
      if (result.affectedRows === 0) return;
      if (limited) {
        console.warn(`[ai-agents] ${agent.handle} comms review rate limited on post ${post.id}`);
        return;
      }
      setImmediate(() => runCommsReview(result.insertId, agent, post.id));
    } catch (err) {
      console.error(`[ai-agents] could not queue comms review for post ${post.id}:`, err.message);
    }
  }

  async function runCommsReview(replyId, agent, postId) {
    try {
      const [[post]] = await db.execute(
        `SELECT p.id, p.title, p.content, p.attachment_original_name, u.name AS author_name
           FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = ? AND p.visibility = 'all_members'`,
        [postId]
      );
      if (!post) throw new Error('Post no longer exists');

      const { text, model } = await composeCommsReview(agent, { post });
      if (!text) {
        await db.execute(
          `UPDATE ai_agent_replies SET status = 'no_action', model = ?, completed_at = NOW() WHERE id = ?`,
          [model, replyId]
        );
        console.log(`[ai-agents] ${agent.handle} comms review: post ${postId} is clear`);
        return;
      }

      // createComment notifies the post author.
      const { commentId } = await createComment(postId, {
        userId: agent.user_id,
        name: agent.name,
        github_username: agent.github_username,
        intranet_username: agent.intranet_username,
        role: agent.role
      }, text, null, { fromAgent: true });
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'replied', reply_comment_id = ?, model = ?, completed_at = NOW() WHERE id = ?`,
        [commentId, model, replyId]
      );
      console.log(`[ai-agents] ${agent.handle} asked for context on post ${postId} (comment ${commentId})`);
    } catch (err) {
      console.error(`[ai-agents] ${agent.handle} comms review ${replyId} failed:`, err.message);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'failed', error = ?, completed_at = NOW() WHERE id = ?`,
        [String(err.message).slice(0, 500), replyId]
      ).catch(() => {});
    }
  }

  /**
   * Periodic comms review of the AGENT_COMMS_REVIEW_GROUPS channels by the
   * AGENT_COMMS_REVIEW_HANDLE agent (server.js runs it hourly). Every review
   * is logged in ai_agent_replies as source_type 'channel_review' with
   * source_id = the newest message read, so a message is never reviewed twice
   * and the cooldowns below are just counts over that table. Never throws.
   */
  async function reviewChannels() {
    if (!COMMS_REVIEW_HANDLE || CHANNEL_REVIEW_GROUPS.length === 0) return;
    try {
      const [[agent]] = await db.execute(
        `SELECT a.user_id, a.handle, u.name
           FROM ai_agents a JOIN users u ON u.id = a.user_id
          WHERE a.handle = ? AND a.responds_to_mentions = 1 AND u.account_type = 'ai_agent'`,
        [COMMS_REVIEW_HANDLE]
      );
      if (!agent) return;
      for (const groupId of CHANNEL_REVIEW_GROUPS) {
        await reviewChannel(agent, groupId).catch(err =>
          console.error(`[ai-agents] channel review of group ${groupId} failed:`, err.message));
      }
    } catch (err) {
      console.error('[ai-agents] channel review failed:', err.message);
    }
  }

  async function reviewChannel(agent, groupId) {
    const [[group]] = await db.execute('SELECT name, visibility, is_active FROM `groups` WHERE id = ?', [groupId]);
    if (!group || !group.is_active || group.visibility !== 'public') return;

    const [[last]] = await db.execute(
      `SELECT MAX(source_id) AS sinceId,
              SUM(created_at > NOW() - INTERVAL ? HOUR) AS recentReviews,
              SUM(status = 'replied' AND created_at > NOW() - INTERVAL ? HOUR) AS recentReplies
         FROM ai_agent_replies WHERE source_type = 'channel_review' AND group_id = ?`,
      [CHANNEL_REVIEW_EVERY_HOURS, CHANNEL_REPLY_COOLDOWN_HOURS, groupId]
    );
    if (Number(last.recentReviews) > 0 || Number(last.recentReplies) > 0) return;

    // Any agent already in the conversation (tagged or not) = stay out.
    const [[{ agentRecent }]] = await db.execute(
      `SELECT COUNT(*) AS agentRecent FROM group_messages gm JOIN users u ON u.id = gm.sender_id
        WHERE gm.group_id = ? AND u.account_type = 'ai_agent' AND gm.created_at > NOW() - INTERVAL ? HOUR`,
      [groupId, CHANNEL_REPLY_COOLDOWN_HOURS]
    );
    if (agentRecent > 0) return;

    // Only messages from the last CHANNEL_FRESH_HOURS count as new, even on the first run.
    const [history] = await db.execute(
      `SELECT * FROM (
         SELECT gm.id, gm.sender_id, gm.content, gm.created_at, u.name AS sender_name, u.account_type
           FROM group_messages gm JOIN users u ON u.id = gm.sender_id
          WHERE gm.group_id = ? AND gm.is_deleted = 0
          ORDER BY gm.id DESC LIMIT ${MAX_GROUP_HISTORY}
       ) t ORDER BY t.id ASC`,
      [groupId]
    );
    const freshAfter = Date.now() - CHANNEL_FRESH_HOURS * 3600 * 1000;
    const sinceId = Number(last.sinceId) || 0;
    const fresh = history.filter(m => m.id > sinceId && m.account_type !== 'ai_agent' && new Date(m.created_at).getTime() > freshAfter);
    if (fresh.length === 0) return;
    const newest = history[history.length - 1];
    if (Date.now() - new Date(newest.created_at).getTime() < CHANNEL_QUIET_MINUTES * 60 * 1000) return;

    const [result] = await db.execute(
      `INSERT IGNORE INTO ai_agent_replies (agent_user_id, source_type, source_id, post_id, group_id, requested_by, status)
       VALUES (?, 'channel_review', ?, NULL, ?, NULL, 'pending')`,
      [agent.user_id, newest.id, groupId]
    );
    if (result.affectedRows === 0) return;
    const replyId = result.insertId;

    try {
      const { replyTo, text, model } = await composeChannelReview(agent, {
        history, groupName: group.name, sinceId: Math.max(sinceId, fresh[0].id - 1)
      });
      if (!text || !fresh.some(m => m.id === replyTo)) {
        await db.execute(
          `UPDATE ai_agent_replies SET status = 'no_action', model = ?, completed_at = NOW() WHERE id = ?`,
          [model, replyId]
        );
        console.log(`[ai-agents] ${agent.handle} channel review: #${group.name} is clear`);
        return;
      }
      const { messageId } = await postGroupMessage(groupId, agent.user_id, text.slice(0, 2000), replyTo);
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'replied', reply_group_message_id = ?, model = ?, completed_at = NOW() WHERE id = ?`,
        [messageId, model, replyId]
      );
      console.log(`[ai-agents] ${agent.handle} asked for context in #${group.name} (message ${messageId}, re ${replyTo})`);
    } catch (err) {
      await db.execute(
        `UPDATE ai_agent_replies SET status = 'failed', error = ?, completed_at = NOW() WHERE id = ?`,
        [String(err.message).slice(0, 500), replyId]
      ).catch(() => {});
      throw err;
    }
  }

  return { handleMentions, handleDirectMessage, handleGroupMention, handleNewPost, reviewChannels };
}

// Random, unusable credential for agent accounts (they never log in).
function unusablePassword() {
  return crypto.randomBytes(32).toString('hex');
}

module.exports = {
  AGENT_CATALOG,
  BUILTIN_AGENTS,
  loadInstanceAgents,
  mergeAgentCatalog,
  AGENT_MODEL,
  composeAgentDmReply,
  composeAgentGroupReply,
  composeAgentReply,
  composeChannelReview,
  composeCommsReview,
  createAgentResponder,
  extractMentionTokens,
  parseChannelReview,
  parseCommsReview,
  personaFor,
  unusablePassword
};
