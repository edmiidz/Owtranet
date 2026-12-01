const crypto = require('node:crypto');

const providers = ['google_workspace', 'microsoft_365'];
const graph = 'https://graph.microsoft.com/v1.0';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me';
const googleScopes = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/calendar.events.owned.readonly',
];
const msScopes = ['User.Read', 'Mail.ReadBasic', 'Calendars.ReadBasic'];

function configFor(provider, env = process.env) {
  if (env.CLOUD_READ_PREVIEW !== 'true' || !providers.includes(provider)) return null;
  let site;
  try {
    site = new URL(env.BASE_URL);
  } catch {
    return null;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname);
  if (site.protocol !== 'https:' && !(local && site.protocol === 'http:')) return null;
  if (site.username || site.password || site.pathname !== '/' || site.hash || site.search) return null;
  const redirect = site.origin + '/api/cloud-preview/return/' + provider;
  if (provider === 'google_workspace') {
    const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: secret, GOOGLE_WORKSPACE_DOMAIN: domain } = env;
    const testEmail = local ? env.GOOGLE_PREVIEW_TEST_EMAIL?.trim().toLowerCase() : null;
    if (!clientId || !secret || (!domain && !testEmail)) return null;
    return {
      provider,
      redirect,
      clientId,
      secret,
      domain: domain?.trim().toLowerCase(),
      testEmail,
      scopes: googleScopes,
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
    };
  }
  const { MS365_TENANT_ID: tenant, MS365_CLIENT_ID: clientId, MS365_CLIENT_SECRET: secret } = env;
  if (!clientId || !secret || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(tenant || '')) return null;
  const authority = 'https://login.microsoftonline.com/' + tenant + '/oauth2/v2.0/';
  return {
    provider,
    redirect,
    clientId,
    secret,
    scopes: msScopes,
    authorize: authority + 'authorize',
    token: authority + 'token',
  };
}

function begin(config) {
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url');
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirect,
    response_type: 'code',
    scope: config.scopes.join(' '),
    state,
    code_challenge_method: 'S256',
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    prompt: 'select_account',
  });
  if (config.provider === 'google_workspace' && config.domain) params.set('hd', config.domain);
  return { state, verifier, url: config.authorize + '?' + params };
}

class ProviderError extends Error {
  constructor(status) {
    super('Provider request failed');
    this.status = status;
  }
}

async function requestJson(fetchImpl, url, options = {}) {
  const response = await fetchImpl(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(12000),
  });
  if (!response.ok) throw new ProviderError(response.status);
  return response.json();
}

function googleDate(point) {
  return point?.date || point?.dateTime || null;
}
function graphDate(point, allDay) {
  if (!point?.dateTime) return null;
  if (allDay) return point.dateTime.slice(0, 10);
  // Graph returns UTC with no offset when Prefer requests UTC.
  return /(?:Z|[+-]\d\d:\d\d)$/i.test(point.dateTime) ? point.dateTime : point.dateTime + 'Z';
}

async function readPreview(config, code, verifier, fetchImpl = fetch, now = new Date()) {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.secret,
    grant_type: 'authorization_code',
    code,
    code_verifier: verifier,
    redirect_uri: config.redirect,
  });
  const auth = await requestJson(fetchImpl, config.token, { method: 'POST', body });
  if (
    typeof auth.access_token !== 'string' ||
    !auth.access_token ||
    auth.token_type?.toLowerCase() !== 'bearer'
  )
    throw new ProviderError(401);
  const get = (url) =>
    requestJson(fetchImpl, url, {
      headers: {
        Authorization: 'Bearer ' + auth.access_token,
        ...(config.provider === 'microsoft_365' ? { Prefer: 'outlook.timezone="UTC"' } : {}),
      },
    });
  const start = now.toISOString();
  const end = new Date(now.getTime() + 7 * 86400000).toISOString();
  if (config.provider === 'google_workspace') {
    // OAuth permits an omitted token scope when every requested scope was granted.
    if (auth.scope !== undefined) {
      if (typeof auth.scope !== 'string') throw new ProviderError(403);
      const granted = new Set(auth.scope.split(' '));
      if (granted.has('https://www.googleapis.com/auth/userinfo.email')) granted.add('email');
      if (!config.scopes.every((scope) => granted.has(scope))) throw new ProviderError(403);
    }
    const identity = await get('https://openidconnect.googleapis.com/v1/userinfo');
    if (
      !identity.sub ||
      identity.email_verified !== true ||
      typeof identity.email !== 'string' ||
      !(
        (config.domain && identity.hd?.toLowerCase() === config.domain) ||
        (config.testEmail && identity.email.toLowerCase() === config.testEmail)
      )
    )
      throw new ProviderError(403);
    const calendar = new URLSearchParams({
      timeMin: start,
      timeMax: end,
      maxResults: '10',
      singleEvents: 'true',
      orderBy: 'startTime',
      fields: 'items(id,summary,start,end,status)',
    });
    const [list, agenda] = await Promise.all([
      get(gmail + '/messages?labelIds=INBOX&maxResults=5&fields=messages(id)'),
      get('https://www.googleapis.com/calendar/v3/calendars/primary/events?' + calendar),
    ]);
    const messages = await Promise.all(
      (list.messages || []).slice(0, 5).map(async ({ id }) => {
        const message = await get(
          gmail +
            '/messages/' +
            encodeURIComponent(id) +
            '?format=metadata&metadataHeaders=Subject&metadataHeaders=From&fields=id,internalDate,payload(headers)'
        );
        const header = (name) =>
          message.payload?.headers?.find((h) => h.name.toLowerCase() === name)?.value || '';
        const time = Number(message.internalDate);
        return {
          id: message.id,
          subject: header('subject'),
          from: header('from'),
          received:
            message.internalDate && Number.isFinite(time) && Math.abs(time) < 8.64e15
              ? new Date(time).toISOString()
              : null,
        };
      })
    );
    return {
      account: identity.email,
      messages,
      events: (agenda.items || [])
        .filter((e) => e.status !== 'cancelled')
        .map((e) => ({
          id: e.id,
          title: e.summary || '',
          start: googleDate(e.start),
          end: googleDate(e.end),
          allDay: !!e.start?.date,
        })),
    };
  }
  const account = await get(graph + '/me?$select=id,mail,userPrincipalName');
  if (!account.id || !(account.mail || account.userPrincipalName)) throw new ProviderError(403);
  const dates = new URLSearchParams({
    startDateTime: start,
    endDateTime: end,
    $top: '10',
    $orderby: 'start/dateTime',
    $select: 'id,subject,start,end,isAllDay,isCancelled',
  });
  const [inbox, agenda] = await Promise.all([
    get(
      graph +
        '/me/mailFolders/inbox/messages?$top=5&$orderby=receivedDateTime%20desc&$select=id,subject,from,receivedDateTime'
    ),
    get(graph + '/me/calendarView?' + dates),
  ]);
  return {
    account: account.mail || account.userPrincipalName,
    messages: (inbox.value || []).map((m) => ({
      id: m.id,
      subject: m.subject || '',
      from: m.from?.emailAddress?.address || '',
      received: m.receivedDateTime,
    })),
    events: (agenda.value || [])
      .filter((e) => !e.isCancelled)
      .map((e) => ({
        id: e.id,
        title: e.subject || '',
        start: graphDate(e.start, e.isAllDay),
        end: graphDate(e.end, e.isAllDay),
        allDay: !!e.isAllDay,
      })),
  };
}

module.exports = { providers, configFor, begin, readPreview, ProviderError };
