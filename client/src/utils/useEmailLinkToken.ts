import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';

// New links keep the credential in the fragment, which browsers omit from
// HTTP requests. Previously emailed query links work until their normal expiry.
export function useEmailLinkToken(): string | null {
  const { hash, search } = useLocation();
  const token = new URLSearchParams(hash.slice(1)).get('token') || new URLSearchParams(search).get('token');
  useEffect(() => {
    if (!token) return;
    const url = new URL(window.location.href);
    const fragment = new URLSearchParams(url.hash.slice(1));
    fragment.delete('token');
    url.hash = fragment.toString();
    url.searchParams.delete('token');
    window.history.replaceState(window.history.state, '', url);
  }, [token]);
  return token;
}
