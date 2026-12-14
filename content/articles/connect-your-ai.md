---
slug: connect-your-ai
title: Connect your AI assistant and apps to {{COMPANY_NAME}}
tags: getting-started, ai, api
pinned: false
---
You can use {{COMPANY_NAME}} from **Claude**, **ChatGPT** or **Claude Code**, and from your own scripts and apps through the **API**. This post explains both. Everything you need is on the **[Connect your AI]({{BASE_URL}}/connect-your-ai)** page (in the menu).

## Ask your AI assistant about {{COMPANY_NAME}}

Once it's connected, you can ask your assistant things like:

- "What did we decide about the offsite? Check the {{COMPANY_SHORT_NAME}} forum."
- "Summarize this week's posts and anything that mentions me."
- "Which tasks are assigned to me, and which are overdue?"
- "Read the General channel and tell me what I missed today."
- "Draft a post announcing the new handbook, and show it to me before posting."
- "What came in my email today that needs an answer? Draft the replies for me to check."

**The assistant works as you.** It sees exactly what you can see here: the forum posts you can open (including your own private drafts), comments, the member directory, tasks, your direct messages, and the group chat channels you can read. It can't see anything you can't, and it can't delete anything.

**Posting is up to you.** When you connect, you choose whether the assistant can also post for you: create posts and comments, create and update tasks, and send direct and group chat messages in your name. If you leave that box unticked it can only read. Either way, a good assistant shows you what it's about to post and asks first.

**Email is a separate choice.** If you have a {{COMPANY_SHORT_NAME}} mailbox, the page also offers **Also let it read my email**. With that ticked, the assistant can list, search and read the mail in your own mailbox and save drafts in your Drafts folder. It can't send, delete or move mail, and reading doesn't mark anything as read: you open its drafts in Webmail, check them and send them yourself. Email is written by people outside {{COMPANY_NAME}}, and a message can contain text meant to trick an assistant, so read every draft before you send it.

### The address you need

Every assistant uses the same address:

```
{{MCP_URL}}
```

### Claude (web, desktop and mobile)

You need a Claude account. Every Claude plan can add custom connectors (the Free plan allows one).

1. In Claude, open **[Connectors](https://claude.ai/customize/connectors)**, choose **Add**, then **Add custom connector**.
2. Name it **{{COMPANY_SHORT_NAME}}**, paste the address above, and add it. Leave the advanced sign-in settings empty: Claude finds them by itself.
3. Click **Connect**. A {{COMPANY_NAME}} page opens. Sign in if you're asked to.
4. Check that the page shows your name. Tick **Also let Claude post for me** and **Also let Claude read my email** if you want them, then click **Allow**. You're back in Claude.

In a chat, Claude uses {{COMPANY_SHORT_NAME}} when your question needs it. To switch it on or off for one chat, click **+** in the message box and look under **Connectors**.

On a **Claude Team or Enterprise** plan, an owner adds the connector once for the organization; each person then clicks **Connect** and signs in with their own {{COMPANY_SHORT_NAME}} account, so everyone sees only what they can see here.

### ChatGPT

ChatGPT adds outside tools as custom **apps** (MCP servers). Only some ChatGPT plans allow this, and on business workspaces it is often limited to admins. OpenAI changes these rules and screens often; see OpenAI's help on *developer mode and MCP apps* for the current details.

1. In ChatGPT on the web, open **Settings** and find where custom apps are added (at the time of writing, **Apps**; it may be called **Connectors**). Create a custom app or add an MCP server.
2. Name it **{{COMPANY_SHORT_NAME}}**, paste the address above as the server URL, and choose **OAuth** for authentication. Leave the client ID and secret empty.
3. Create the app and connect it. A {{COMPANY_NAME}} page opens: sign in, check your name, decide whether ChatGPT may post for you, and click **Allow**.

Some plans allow read-only apps only. In that case leave **Also let ChatGPT post for me** unticked.

### Claude Code

In a terminal:

```
claude mcp add --transport http {{CONNECTOR_NAME}} {{MCP_URL}}
```

Then start Claude Code, run `/mcp`, choose **{{CONNECTOR_NAME}}** and **Authenticate**. Your browser opens the {{COMPANY_NAME}} sign-in page; the page warns you that the request returns to a program on your computer, which is expected here.

### See or disconnect your assistants

The **[Connect your AI]({{BASE_URL}}/connect-your-ai)** page lists every assistant you've connected, whether it can post or read your email, and when it was last used. **Disconnect** stops it straight away. To change what an assistant may do, disconnect it, then connect again from the assistant and tick or untick the box.

## Use the API from your own scripts and apps

{{COMPANY_NAME}} has a JSON API for anything you want to automate: post a weekly report, sync tasks with another tool, look someone up from a chatbot.

1. On **[Connect your AI]({{BASE_URL}}/connect-your-ai)**, under **Your API token**, click **Make a token** and copy it. You see it only once.
2. Send it with every request as `Authorization: Bearer YOUR_TOKEN`.

Check that it works:

```
curl -H "Authorization: Bearer YOUR_TOKEN" {{BASE_URL}}/api/v1/auth/verify
```

Search posts:

```
curl -H "Authorization: Bearer YOUR_TOKEN" "{{BASE_URL}}/api/v1/forum/posts?q=handbook"
```

Create a post:

```
curl -X POST -H "Authorization: Bearer YOUR_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Weekly report","content":"Posted from a **script**."}' \
  {{BASE_URL}}/api/v1/forum/posts
```

What the API covers:

| Area | Endpoints |
|------|-----------|
| Forum posts | `GET/POST /api/v1/forum/posts`, `GET/PUT /api/v1/forum/posts/:id`, version history |
| Comments | `GET/POST /api/v1/forum/posts/:id/comments` |
| Members | `GET /api/v1/members`, `GET /api/v1/members/:id` |
| Tasks | `GET/POST /api/v1/tasks`, `GET/PUT /api/v1/tasks/:id` |
| Direct messages | `POST /api/v1/messages/send`, `GET /api/v1/messages/conversations`, `GET /api/v1/messages/with/:member_id` |
| Group chat | `GET /api/v1/group-chat/groups`, `GET/POST /api/v1/group-chat/:channel/messages` |

The full reference, with every field and response, is in the [Owtranet API documentation](https://github.com/edmiidz/Owtranet/blob/main/docs/API.md).

**Keep your token secret.** It acts as you, with everything you can do here. You have one token at a time: making a new one switches the old one off everywhere you used it. It expires after a year. For something that runs unattended, like a shared bot or a nightly job, ask an admin for an integration token instead of using your personal one.

## Privacy

What an assistant reads here (posts, messages, member details, and your email if you allowed it) is sent to that assistant and handled under your account's settings there, the same as anything else you paste into it. Follow {{COMPANY_NAME}}'s rules about sharing internal information, and don't connect an assistant you wouldn't trust with what you can see here.

## Troubleshooting

- **The assistant says it couldn't connect.** Check the address is exactly `{{MCP_URL}}`, with no trailing slash, then connect again.
- **After signing in you landed on the dashboard instead of the Allow page.** Go back to the assistant and click **Connect** again. You're signed in now, so the page opens straight away.
- **"Your account cannot connect an AI assistant yet."** You need to sign the team agreement first, or your account isn't active. Ask an admin.
- **The assistant can read but won't post.** You didn't tick **Also let it post for me**. Disconnect it on [Connect your AI]({{BASE_URL}}/connect-your-ai) and connect again.
- **The assistant says it can't see your email.** Email is offered only to members with a {{COMPANY_SHORT_NAME}} mailbox, and only if you ticked **Also let it read my email**. Disconnect the assistant and connect again to tick it. Your API token never reaches email.
- **API calls return 403 "Invalid or expired API token".** You made a new token since, or it expired. Make a new one and update your script.
