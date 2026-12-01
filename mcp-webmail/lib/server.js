import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { webmailRequest } from './api.js';

const mailbox = {
  type: 'string', pattern: '\\S', default: 'INBOX',
  description: 'Exact folder path from list_mailboxes, including its parent folders and delimiter.'
};
const limit = {
  type: 'integer', minimum: 1, maximum: 200, default: 50,
  description: 'Maximum number of matching message headers to return.'
};
const page = {
  type: 'boolean', default: false,
  description: 'Set true for a paged result with emails and nextCursor. A null nextCursor ends the sequence. The default returns a header array.'
};
const cursor = {
  type: 'string', pattern: '\\S', maxLength: 128,
  description: 'Continue a page with its nextCursor. Keep the same folder and search query. Providing a cursor enables paging.'
};
const uid = {
  type: 'integer', minimum: 1, maximum: 4294967295,
  description: 'IMAP UID from list_messages or search_messages. Use its mailbox in the same call.'
};
const singleLine = { type: 'string', pattern: '^[^\\r\\n]*$' };
const readOnly = { readOnlyHint: true };

export const TOOLS = [
  {
    name: 'list_mailboxes',
    description: 'List the folder tree for this self-hosted mailbox. Use the path field to select a folder.',
    annotations: readOnly,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'list_messages',
    description: 'List recent headers in one folder, ordered by date within the returned set. Each row includes the mailbox and UID for get_message. Attachment placeholders indicate possible attachments.',
    annotations: readOnly,
    inputSchema: { type: 'object', properties: { mailbox, limit, page, cursor }, additionalProperties: false }
  },
  {
    name: 'get_message',
    description: 'Read one message by mailbox and IMAP UID, including its text, HTML, and attachment metadata.',
    annotations: readOnly,
    inputSchema: {
      type: 'object', properties: { uid, mailbox }, required: ['uid'], additionalProperties: false
    }
  },
  {
    name: 'search_messages',
    description: 'Search headers and body text in one folder with IMAP TEXT. Returns matching headers with mailbox and UID, ordered by date within the returned set. Attachment placeholders indicate possible attachments.',
    annotations: readOnly,
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', pattern: '\\S', description: 'Text to match in the message headers or body.' },
        mailbox, limit, page, cursor
      },
      required: ['query'],
      additionalProperties: false
    }
  },
  {
    name: 'create_draft',
    description: 'Create a new unsent plain-text draft in Drafts. Each call creates a new copy. If draftId is a Message-ID in angle brackets, search Drafts for that exact value. For older storage receipts, search by subject. Read the matching result by mailbox and UID.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        to: { ...singleLine, description: 'Recipient address(es), comma-separated on one line.' },
        cc: { ...singleLine, description: 'CC address(es), comma-separated on one line.' },
        bcc: { ...singleLine, description: 'BCC address(es), comma-separated on one line.' },
        subject: { ...singleLine, description: 'Single-line subject.' },
        text: { type: 'string', description: 'Plain-text body, which may span multiple lines.' }
      },
      additionalProperties: false
    }
  }
];

// Compile the same schemas clients see, once for both entrypoints.
const schemaValidator = new AjvJsonSchemaValidator();
const validators = new Map(TOOLS.map(tool => [tool.name, schemaValidator.getValidator(tool.inputSchema)]));

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(message) {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMailboxTree(folders) {
  return Array.isArray(folders) && folders.every(folder =>
    isObject(folder) && typeof folder.name === 'string' && typeof folder.path === 'string' &&
    folder.path.length > 0 && Array.isArray(folder.flags) && isMailboxTree(folder.children)
  );
}

function messageWithMailbox(email, folder, { headersOnly = false } = {}) {
  if (!isObject(email) || !Number.isInteger(email.uid) || email.uid < uid.minimum || email.uid > uid.maximum) {
    throw new Error('Webmail returned a message without a valid IMAP UID.');
  }
  if (typeof email.text !== 'string' || typeof email.html !== 'string' ||
      (headersOnly && (email.text !== '' || email.html !== ''))) {
    throw new Error('Webmail returned unexpected message body fields.');
  }
  if (!Array.isArray(email.attachments) || !email.attachments.every(isObject)) {
    throw new Error('Webmail returned an invalid attachment list.');
  }
  // The API serializes mailparser Buffers too. Tools expose the attachment list.
  const attachments = email.attachments.map(({ content, ...metadata }) => metadata);
  return { ...email, mailbox: folder, attachments };
}

/**
 * Build the five webmail tools with an optional hosted credential provider and
 * connection-lifetime signal. Stdio uses the local login in lib/api.js.
 */
export function createServer({ getToken, signal } = {}) {
  const server = new Server(
    { name: 'owtranet-webmail', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args = {} } = request.params;
    const validate = validators.get(name);
    if (!validate) return errorResult('Unknown webmail tool.');
    const validation = validate(args);
    if (!validation.valid) return errorResult(`Invalid arguments for ${name}: ${validation.errorMessage}`);

    const requestSignal = signal ? AbortSignal.any([signal, extra.signal]) : extra.signal;
    try {
      let token;
      if (getToken) {
        try {
          token = await getToken();
        } catch {
          return errorResult('Hosted webmail credential is unavailable.');
        }
        if (typeof token !== 'string' || !token.trim()) {
          return errorResult('Hosted webmail credential is unavailable.');
        }
      }
      const call = (endpoint, options) => webmailRequest(endpoint, { ...options, token, signal: requestSignal });
      const folder = args.mailbox ?? mailbox.default;
      switch (name) {
        case 'list_mailboxes': {
          const data = await call('/api/webmail/mailboxes');
          if (!isMailboxTree(data?.mailboxes)) throw new Error('Webmail returned an invalid folder tree.');
          return textResult(data.mailboxes);
        }
        case 'list_messages':
        case 'search_messages': {
          const count = args.limit ?? limit.default;
          const search = name === 'search_messages';
          const query = { mailbox: folder, limit: count };
          if (search) query.q = args.query;
          const paged = args.page === true || args.cursor !== undefined;
          if (paged) {
            query.page = true;
            query.cursor = args.cursor;
          }
          const data = await call(search ? '/api/webmail/search' : '/api/webmail/inbox', { query });
          if (!Array.isArray(data?.emails) || data.emails.length > count) {
            throw new Error('Webmail returned an invalid message list for the requested limit.');
          }
          const emails = data.emails.map(email => messageWithMailbox(email, folder, { headersOnly: true }));
          if (!paged) return textResult(emails);
          if (!Object.hasOwn(data, 'nextCursor')) {
            throw new Error('Pagination is unavailable on this Owtranet API. Upgrade the instance to enable paged results.');
          }
          const nextCursor = data.nextCursor;
          if (nextCursor !== null && (
            typeof nextCursor !== 'string' || !nextCursor.trim() ||
            nextCursor.length > cursor.maxLength || nextCursor === args.cursor
          )) {
            throw new Error('Webmail returned an invalid continuation cursor. Restart from the first page.');
          }
          return textResult({ emails, nextCursor });
        }
        case 'get_message': {
          const data = await call(`/api/webmail/emails/${args.uid}`, { query: { mailbox: folder, attachments: 'metadata' } });
          const email = messageWithMailbox(data?.email, folder);
          if (email.uid !== args.uid) throw new Error('Webmail returned a different message UID.');
          return textResult(email);
        }
        case 'create_draft': {
          const data = await call('/api/webmail/draft', { method: 'POST', body: args });
          if (typeof data?.message !== 'string' || typeof data.draftId !== 'string' || !data.draftId.trim()) {
            throw new Error('Draft creation could not be confirmed. Check the Drafts folder before retrying.');
          }
          return textResult({ message: data.message, draftId: data.draftId });
        }
      }
    } catch (err) {
      return errorResult(err.message);
    }
  });

  return server;
}
