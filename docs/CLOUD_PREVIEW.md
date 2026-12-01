# Mail and calendar preview for test accounts

This opt-in web pilot displays up to five recent inbox headers and ten events on the member’s primary calendar over the next seven days. The user chooses an account at the provider and confirms **Load preview** in Owtranet. A preview is cleared when the page closes, the current Owtranet identity changes, or the user selects **Clear preview**. A new preview starts a new authorization. The pilot requests read access only.

## Prepare a test instance

Run Owtranet as a single application process. Set `BASE_URL` to its exact origin. HTTPS and loopback HTTP are supported. Set `CLOUD_READ_PREVIEW=true` and configure the provider you intend to test. The server only exposes a configured provider to members who selected it in their Owtranet profile or inherit it as the instance default. All credentials belong on the server. Register the exact callback origin and path, including the local port.

| Provider | Configuration | Example local callback |
| --- | --- | --- |
| Google Workspace | Create a Web application OAuth client in a test Google Cloud project. Enable Gmail API and Google Calendar API. Set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `GOOGLE_WORKSPACE_DOMAIN`. For an external app in testing, add the synthetic user to its audience. A loopback-only instance may specify one verified test mailbox using `GOOGLE_PREVIEW_TEST_EMAIL`. | `http://127.0.0.1:3419/api/cloud-preview/return/google_workspace` |
| Microsoft 365 | Register a single-tenant Web app in a test Microsoft Entra directory. Set the directory UUID in `MS365_TENANT_ID` and set `MS365_CLIENT_ID` and `MS365_CLIENT_SECRET`. Use a test member with an Exchange Online mailbox, calendar and permission to grant delegated access, or have its administrator grant consent. | `http://localhost:3418/api/cloud-preview/return/microsoft_365` |

Google requests identity, email, Gmail metadata and read access to events on calendars the user owns. The server checks the verified identity’s hosted domain, or the exact configured loopback test email, before reading the inbox. Microsoft requests delegated `User.Read`, `Mail.ReadBasic` and `Calendars.ReadBasic` from the configured tenant. Put a synthetic message and a timed or all-day event in each test account.

The web client’s callback stays inside the same browser tab and signed-in Owtranet session. Each flow has a random state and PKCE verifier and may be redeemed once in ten minutes. The server uses the provider access token only while assembling the response. Owtranet retains no provider access or refresh tokens between previews. A process restart or a second authorization in the same session invalidates the prior pending preview. Configure access logs to omit the query string for the OAuth callback; logs for upstream load balancers are configured separately.

## Privacy notice for your instance

Publish a privacy notice that testers can read before connecting. Link it from your provider app registration and make it accessible from your instance. Identify the operator and a contact for questions or deletion requests. Describe what the instance reads, why, who receives the data, and how long the deployment keeps it, including any proxy logs, monitoring or backups. For Google, address the Workspace API User Data Policy and its Limited Use requirements based on your actual practices.

The connector checks the provider identity, reads inbox item IDs, senders, subjects and received times, and processes event IDs, titles, start and end dates or times, all-day status and cancellations. Its server uses the access token during the request and returns the preview to the signed-in browser. **Clear preview** clears the displayed results. To revoke the provider grant, remove the app in your Google Account’s third-party connections or in Microsoft My Apps. Ask your Microsoft tenant administrator about consent granted for the organization.

## Try the pilot

1. Choose Microsoft 365 or Google Workspace in the member’s profile, then open **Mail and calendar**.
2. Select **Connect**, sign in to the synthetic provider account and review its requested access.
3. Select **Load preview**. Check the account address, inbox subjects, the local time of a timed event and the calendar date of an all-day event.
4. Select **Clear preview** and open a fresh preview to check changes. Verify cancellation, empty results and refused consent with the same test account.

The pilot reads headers and event summaries. Sending messages, calendar editing and invitations, durable connections for background work, and native mobile integration require further implementation. A provider app registration represents this Owtranet server when it asks for consent. It does not require an iOS app or a TestFlight build.

## Provider references

Google documents web authorization, Gmail metadata reads and Calendar event access. [Google OAuth web flow](https://developers.google.com/identity/protocols/oauth2/web-server) · [Gmail message metadata](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/get) · [Google Calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)

Microsoft documents its web authorization flow and the delegated permissions for inbox and calendar data. [Microsoft web authorization](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow) · [Graph inbox messages](https://learn.microsoft.com/en-us/graph/api/user-list-messages?view=graph-rest-1.0) · [Graph calendar view](https://learn.microsoft.com/en-us/graph/api/user-list-calendarview?view=graph-rest-1.0)
