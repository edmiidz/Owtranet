import { Link } from 'react-router-dom';
import type { EmailRequest } from '../types';

const stages: Record<string, string> = {
  identity: 'Confirming ownership', maildir: 'Preparing the Maildir and Postfix route',
  login: 'Verifying IMAP and SMTP sign-in', activation: 'Linking the mailbox to its owner',
};

export default function MailboxSetupStatus({ request, own }: { request: EmailRequest; own?: boolean }) {
  if (request.status !== 'approved' || (request.provider && request.provider !== 'self_hosted')) return null;
  if (request.provisioning_state === 'ready') return (
    <p className="text-sm mt-2 text-green-800">
      Webmail ready. {own && <Link to="/webmail" className="underline">Open Webmail</Link>}
      {own && ' Ask your administrator about external mail clients or calendar access.'}
    </p>
  );
  if (!request.provisioning_state) return <p className="text-sm mt-2 text-amber-800">Mailbox setup has not been verified.</p>;
  return (
    <div className="text-sm mt-2 text-amber-800">
      <p>{request.provisioning_state === 'needs_attention' ? 'Mailbox setup needs attention.' : 'Mailbox setup is in progress or awaiting a retry.'}</p>
      {request.provisioning_step && stages[request.provisioning_step] && <p>{stages[request.provisioning_step]}</p>}
      {request.provisioning_error && <p>{request.provisioning_error}</p>}
    </div>
  );
}
