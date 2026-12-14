import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles, Copy, Check, Trash2, KeyRound, BookOpen } from 'lucide-react';
import { aiConnectApi, type AiConnection, type PersonalApiToken } from '../utils/api';
import { useBrandingStore } from '../stores/brandingStore';

// Connect to your AI: the one address to paste into Claude or ChatGPT, the
// assistants currently connected (each can be disconnected), and the personal
// API token for scripts and other apps. The how-to for members is the default
// article at /forum/post/connect-your-ai (content/articles/connect-your-ai.md).

const API_DOCS_URL = 'https://github.com/edmiidz/Owtranet/blob/main/docs/API.md';

function when(value: string | null | undefined) {
  if (!value) return 'never';
  const d = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleDateString('en-CA');
}

function CopyField({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* the field is selectable; copying by hand still works */
    }
  };
  return (
    <div className="flex items-center gap-2">
      <input
        readOnly
        value={value}
        aria-label={label}
        onFocus={e => e.currentTarget.select()}
        className="flex-1 rounded-md border border-gray-300 px-3 py-2 font-mono text-sm text-gray-800 bg-gray-50"
      />
      <button
        onClick={copy}
        className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50"
      >
        {copied ? <Check className="w-4 h-4 text-green-600" /> : <Copy className="w-4 h-4" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

export default function ConnectYourAiPage() {
  const { companyName, companyShortName, baseUrl, mcpConnectorName, mcpConnectorSlug } = useBrandingStore();
  const connectorName = mcpConnectorName || companyShortName || companyName;
  const cliName = mcpConnectorSlug
    || (connectorName || 'community').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'community';
  const [url, setUrl] = useState(`${baseUrl || window.location.origin}/api/mcp`);
  const [connections, setConnections] = useState<AiConnection[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [token, setToken] = useState<PersonalApiToken | null>(null);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);

  useEffect(() => {
    aiConnectApi.getConnections()
      .then(body => {
        if (body.connector_url) setUrl(body.connector_url);
        setConnections(body.connections || []);
      })
      .catch(() => setNote('Could not load your AI assistant connections.'))
      .finally(() => setLoaded(true));
    aiConnectApi.getApiToken().then(setToken).catch(() => setToken({ token: null }));
  }, []);

  const disconnect = async (c: AiConnection) => {
    if (!window.confirm(`Disconnect ${c.assistant}? It will stop having access straight away.`)) return;
    try {
      await aiConnectApi.disconnect(c.id);
      setConnections(cs => cs.filter(x => x.id !== c.id));
      setNote('Disconnected.');
    } catch {
      setNote('Could not disconnect. Please try again.');
    }
  };

  const generateToken = async () => {
    if (token?.token && !window.confirm(
      'Make a new API token? Your current one stops working straight away, everywhere you use it.'
    )) return;
    setTokenBusy(true);
    try {
      const body = await aiConnectApi.generateApiToken();
      setNewToken(body.token);
      setToken({ token: body.token, name: body.name, created_at: new Date().toISOString(), last_used_at: null, expires_at: body.expires_at });
    } catch {
      setNote('Could not make an API token. Please try again.');
    } finally {
      setTokenBusy(false);
    }
  };

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <section className="card p-6" aria-labelledby="ai-heading">
        <h2 id="ai-heading" className="text-xl font-semibold text-gray-900 flex items-center gap-2">
          <Sparkles className="w-5 h-5 text-primary-600" /> Connect your AI assistant
        </h2>
        <p className="mt-2 text-sm text-gray-600">
          Ask Claude or ChatGPT about {companyName}: "what did we decide about the offsite?", "summarize this week's
          posts", "which tasks are assigned to me?". The assistant works as you and sees only what you can see here.
          If you allow it when you connect, it can also post, comment, update tasks and send messages for you.
        </p>

        <p className="mt-4 text-sm font-medium text-gray-900">Connector address</p>
        <div className="mt-1">
          <CopyField value={url} label="Connector address" />
        </div>

        <ul className="mt-4 text-sm text-gray-700 space-y-2 list-disc pl-5">
          <li>
            <span className="font-medium">Claude</span> (web, desktop or mobile): open{' '}
            <a className="text-primary-600 hover:underline" href="https://claude.ai/customize/connectors" target="_blank" rel="noreferrer">Connectors</a>,
            choose <em>Add → Add custom connector</em>, name it <span className="font-medium">{connectorName}</span>, paste the address and add it. Then
            click <em>Connect</em>, sign in here if asked, and click <em>Allow</em>.
          </li>
          <li>
            <span className="font-medium">ChatGPT</span>: in Settings, add a custom app (MCP server) with this address
            and OAuth sign-in, then connect it. Only some ChatGPT plans allow custom apps.
          </li>
          <li>
            <span className="font-medium">Claude Code</span>:{' '}
            <code className="text-xs bg-gray-100 rounded px-1 py-0.5">claude mcp add --transport http {cliName} {url}</code>,
            then run <code className="text-xs bg-gray-100 rounded px-1 py-0.5">/mcp</code> and choose <em>Authenticate</em>.
          </li>
        </ul>
        <p className="mt-3 text-sm">
          <Link to="/forum/post/connect-your-ai" className="inline-flex items-center gap-1 text-primary-600 hover:underline">
            <BookOpen className="w-4 h-4" /> Step-by-step guide, what the assistant can do, and troubleshooting
          </Link>
        </p>

        <h3 className="mt-6 text-sm font-medium text-gray-900">Connected</h3>
        {!loaded ? (
          <p className="mt-1 text-sm text-gray-500">Loading…</p>
        ) : connections.length === 0 ? (
          <p className="mt-1 text-sm text-gray-500">No AI assistant is connected yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-gray-100 border border-gray-100 rounded-md">
            {connections.map(c => (
              <li key={c.id} className="flex items-center justify-between px-3 py-2 text-sm">
                <div>
                  <div className="font-medium text-gray-800">{c.assistant}</div>
                  <div className="text-gray-500">
                    {c.can_write ? 'Reads and posts for you' : 'Reads only'}
                    {c.can_read_mail ? ' · reads your email, saves drafts' : ''}
                    {' · '}connected {when(c.created_at)} · last used {when(c.last_used_at)}
                  </div>
                </div>
                <button
                  onClick={() => disconnect(c)}
                  className="inline-flex items-center gap-1 text-red-600 hover:text-red-700"
                >
                  <Trash2 className="w-4 h-4" /> Disconnect
                </button>
              </li>
            ))}
          </ul>
        )}
        {note && <p className="mt-2 text-sm text-gray-700" role="status">{note}</p>}
      </section>

      <section className="card p-6" aria-labelledby="token-heading">
        <h2 id="token-heading" className="text-xl font-semibold text-gray-900 flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-primary-600" /> Your API token
        </h2>
        <p className="mt-2 text-sm text-gray-600">
          For your own scripts, the browser extension, or an AI tool that asks for a token instead of signing in.
          The token acts as you, with everything you can do here, so keep it secret. You have one at a time: making a
          new one switches the old one off.
        </p>

        {token?.token && !newToken && (
          <p className="mt-3 text-sm text-gray-700">
            Active token ending <span className="font-mono">…{token.token.slice(-4)}</span>: made {when(token.created_at)},
            last used {when(token.last_used_at)}, expires {when(token.expires_at)}.
          </p>
        )}
        {token && !token.token && (
          <p className="mt-3 text-sm text-gray-700">You don't have an API token.</p>
        )}

        {newToken && (
          <div className="mt-3 rounded-md bg-green-50 border border-green-200 p-3">
            <p className="text-sm text-green-800 mb-2">Your new token. Copy it now and keep it somewhere safe.</p>
            <CopyField value={newToken} label="New API token" />
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <button onClick={generateToken} disabled={tokenBusy} className="btn btn-primary btn-sm">
            {token?.token ? 'Make a new token' : 'Make a token'}
          </button>
          <a href={API_DOCS_URL} target="_blank" rel="noreferrer" className="text-sm text-primary-600 hover:underline">
            API reference
          </a>
        </div>

        <p className="mt-4 text-xs text-gray-600">
          Use it as <code>Authorization: Bearer YOUR_TOKEN</code>, for example:
        </p>
        <pre className="mt-1 text-xs bg-gray-900 text-gray-100 rounded-md p-3 overflow-x-auto">{`curl -H "Authorization: Bearer YOUR_TOKEN" \\
  "${baseUrl || window.location.origin}/api/v1/forum/posts?q=handbook"`}</pre>
      </section>
    </div>
  );
}
