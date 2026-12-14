import { useEffect, useState } from 'react';
import { ShieldCheck, AlertTriangle } from 'lucide-react';
import { aiConnectApi, type OAuthRequestDetails } from '../utils/api';
import { useBrandingStore } from '../stores/brandingStore';

// Consent screen for Connect to your AI (server/routes/oauth.js). The assistant
// sends the member here (/oauth/authorize?client_id=…&redirect_uri=…&code_challenge=…)
// after they add this community as a connector. The route is protected, so a
// signed-out member logs in first and comes back with the query intact.
// Allow → the server issues a one-time code and we send the browser back.
// The assistant's name comes from the server (from the redirect address),
// never from the client's self-declared name.

const PASS_THROUGH = [
  'response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method',
  'state', 'scope', 'resource',
];

function errorMessage(e: unknown, fallback: string): string {
  const data = (e as { response?: { data?: { error?: string } } })?.response?.data;
  return data?.error || fallback;
}

export default function OAuthAuthorizePage() {
  const { companyName } = useBrandingStore();
  const [details, setDetails] = useState<OAuthRequestDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [allowWrite, setAllowWrite] = useState(false);
  const [allowMail, setAllowMail] = useState(false);

  const search = new URLSearchParams(window.location.search);
  const params: Record<string, string> = {};
  PASS_THROUGH.forEach(k => {
    const v = search.get(k);
    if (v !== null) params[k] = v;
  });

  useEffect(() => {
    if (!params.client_id) return;
    aiConnectApi.getAuthorizeDetails(params)
      .then(body => {
        if (body.redirect_to) {
          window.location.assign(body.redirect_to);
          return;
        }
        setDetails(body);
      })
      .catch(e => setError(errorMessage(e, 'This connection request could not be checked.')));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!params.client_id) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
        <p className="max-w-md text-center text-gray-700">
          This page opens when you connect {companyName} from Claude, ChatGPT or another AI assistant.
          Start again from your assistant's connector settings.
        </p>
      </div>
    );
  }

  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(true);
    setError(null);
    try {
      const body = await aiConnectApi.authorize({
        ...params, decision, allow_write: allowWrite, allow_mail: allowMail && !!details?.mailbox,
      });
      if (!body.redirect_to) throw new Error();
      window.location.assign(body.redirect_to);
    } catch (e) {
      setError(errorMessage(e, 'Something went wrong. Please try again.'));
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center px-4">
      <div className="max-w-md w-full bg-white rounded-xl shadow-sm border border-gray-200 p-8">
        <div className="mx-auto h-12 w-12 flex items-center justify-center rounded-full bg-blue-50 mb-4">
          <ShieldCheck className="h-6 w-6 text-blue-600" />
        </div>

        {error && (
          <div className="mb-4 rounded-md bg-red-50 border border-red-200 p-3 text-sm text-red-700" role="alert">
            {error}
          </div>
        )}

        {!details && !error && (
          <p className="text-center text-gray-600">Checking the connection request…</p>
        )}

        {details && (
          <>
            <h1 className="text-xl font-bold text-gray-900 text-center mb-2">
              Connect {details.assistant} to {companyName}?
            </h1>
            <p className="text-sm text-gray-600 text-center mb-6">
              Signed in as <span className="font-medium">{details.user.name || details.user.email}</span>
            </p>

            <div className="text-sm text-gray-700 space-y-3 mb-6">
              <p>{details.assistant} will be able to read what you can see here, as you:</p>
              <ul className="list-disc pl-5 space-y-1">
                <li>Forum posts and comments</li>
                <li>The member directory and tasks</li>
                <li>Your direct messages and the group chat channels you can read</li>
              </ul>
              <label className="flex gap-2 items-start rounded-md border border-gray-200 p-3 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={allowWrite}
                  onChange={e => setAllowWrite(e.target.checked)}
                />
                <span>
                  <span className="font-medium">Also let {details.assistant} post for me:</span> create posts and
                  comments, create and update tasks, and send direct and group chat messages in your name.
                </span>
              </label>
              {details.mailbox && (
                <label className="flex gap-2 items-start rounded-md border border-gray-200 p-3 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-1"
                    checked={allowMail}
                    onChange={e => setAllowMail(e.target.checked)}
                  />
                  <span>
                    <span className="font-medium">Also let {details.assistant} read my email</span>{' '}
                    (<span className="font-mono">{details.mailbox}</span>) and save drafts there. It can't send,
                    delete or move mail; you send its drafts yourself from Webmail. Email comes from outside{' '}
                    {companyName}, so only allow this if you trust the assistant with what's in your mailbox.
                  </span>
                </label>
              )}
              <p>It can't delete anything or see what you can't. You can disconnect any time from <span className="font-medium">Connect your AI</span>.</p>
              <p className="text-gray-500">
                You'll return to <span className="font-mono">{details.redirect_host}</span>
              </p>
              {details.is_loopback && (
                <p className="flex gap-2 rounded-md bg-amber-50 border border-amber-200 p-2 text-amber-800">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                  This request will return to a program on this computer, such as Claude Code. Only continue if you started it yourself.
                </p>
              )}
            </div>

            <div className="flex gap-3">
              <button
                onClick={() => decide('deny')}
                disabled={busy}
                className="flex-1 rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => decide('allow')}
                disabled={busy}
                className="flex-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50"
              >
                Allow
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
