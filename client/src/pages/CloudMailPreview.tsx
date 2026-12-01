import { useEffect, useState } from 'react';
import api from '../utils/api';
import { useAuthStore } from '../stores/authStore';
import { useBrandingStore } from '../stores/brandingStore';

type Message = { id: string; subject: string; from: string; received: string | null };
type CalendarEvent = { id: string; title: string; start: string | null; end: string | null; allDay: boolean };
type Preview = { account: string; messages: Message[]; events: CalendarEvent[] };
const stateKey = 'owtranet-cloud-preview-state';

function dateLabel(value: string | null, allDay = false) {
  if (!value) return '';
  if (allDay) return value.slice(0, 10);
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

function PreviewPage({ provider, enabled }: { provider: string; enabled: boolean }) {
  const [callback, setCallback] = useState(() => new URLSearchParams(window.location.hash.slice(1)));
  // The server moves the authorization response into the fragment. Keep it out
  // of browser history while the member confirms which preview to open.
  useEffect(() => {
    if (window.location.hash) history.replaceState(history.state, '', window.location.pathname);
  }, []);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const name = provider === 'google_workspace' ? 'Google Workspace' : 'Microsoft 365';
  const returned = callback.has('code') || callback.has('cancelled');
  const clearReturn = () => {
    history.replaceState(history.state, '', window.location.pathname);
    setCallback(new URLSearchParams());
    sessionStorage.removeItem(stateKey);
  };

  async function start() {
    setBusy(true);
    setPreview(null);
    setError('');
    clearReturn();
    try {
      const { data } = await api.post('/cloud-preview/' + provider + '/start');
      sessionStorage.setItem(stateKey, data.state);
      window.location.assign(data.url);
    } catch {
      setError('Could not start the preview. Please try again.');
      setBusy(false);
    }
  }

  async function read() {
    setError('');
    const code = callback.get('code');
    const state = callback.get('state');
    const current =
      state && state === sessionStorage.getItem(stateKey) && provider === callback.get('provider');
    clearReturn();
    if (!code || !current) {
      setError('This preview has expired. Start a new preview.');
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.post<Preview>('/cloud-preview/' + provider + '/read', { code, state });
      setPreview(data);
    } catch (e: any) {
      setError(e.response?.data?.error || 'Could not read from this account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="max-w-3xl mx-auto space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Mail and calendar preview</h1>
      {!enabled ? (
        <p>This preview is unavailable for your current provider.</p>
      ) : (
        <>
          <div className="space-y-2">
            <p>
              When you load a preview, this Owtranet server checks your {name} account address and reads
              the sender, subject and received time of up to five inbox messages. It also reads titles
              and dates or times for up to ten events on your primary calendar in the next seven days.
            </p>
            <p>
              The server keeps your provider access token only while fetching this preview for your
              signed-in browser. The results stay in this page’s memory until you select{' '}
              <strong>Clear preview</strong> or leave the page.
            </p>
          </div>
          {callback.has('cancelled') && <p role="status">Account authorization was cancelled or expired.</p>}
          {error && (
            <p role="alert" className="text-red-700">
              {error}
            </p>
          )}
          <div className="flex gap-3">
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={returned && callback.has('code') ? read : start}
            >
              {busy ? 'Loading…' : returned && callback.has('code') ? 'Load preview' : 'Connect to ' + name}
            </button>
            {preview && (
              <button className="btn btn-secondary" onClick={() => setPreview(null)}>
                Clear preview
              </button>
            )}
          </div>
          {preview && (
            <>
              <p>Account: {preview.account}</p>
              <section className="card p-5 space-y-3">
                <h2 className="text-lg font-semibold">Inbox</h2>
                {preview.messages.length === 0 && <p>No messages in this inbox.</p>}
                {preview.messages.map((m) => (
                  <div key={m.id} className="border-t pt-2">
                    <p className="font-medium">{m.subject || '(No subject)'}</p>
                    <p>{m.from}</p>
                    <time className="text-sm text-gray-600">{dateLabel(m.received)}</time>
                  </div>
                ))}
              </section>
              <section className="card p-5 space-y-3">
                <h2 className="text-lg font-semibold">Upcoming events</h2>
                {preview.events.length === 0 && <p>No events in the coming week.</p>}
                {preview.events.map((e) => (
                  <div key={e.id} className="border-t pt-2">
                    <p className="font-medium">{e.title || 'Busy'}</p>
                    <time>
                      {dateLabel(e.start, e.allDay)}
                      {e.allDay ? ' · All day' : ''}
                    </time>
                  </div>
                ))}
              </section>
            </>
          )}
        </>
      )}
    </main>
  );
}

export default function CloudMailPreview() {
  const user = useAuthStore((state) => state.user);
  const token = useAuthStore((state) => state.token);
  const { defaultEmailProvider, cloudPreviewProviders, loaded } = useBrandingStore();
  const provider = user?.email_provider || defaultEmailProvider;
  if (!loaded) return <p>Loading provider settings…</p>;
  return (
    <PreviewPage
      key={JSON.stringify([token, provider])}
      provider={provider}
      enabled={cloudPreviewProviders.includes(provider)}
    />
  );
}
