const { EventEmitter } = require('node:events');

// Substitute the authenticated IMAP connection only. EmailManager builds the
// actual criteria, selects UIDs, parses messages and generates cursor responses.
function createImapMailbox({ rows, uidvalidity = 31, esearch = true }) {
  const fixture = { rows, uidvalidity, esearch, searches: [], fetches: [], closed: 0 };
  let highestUid = 0;
  function matching(criteria) {
    const sorted = [...fixture.rows].sort((a, b) => a.uid - b.uid);
    return sorted.map((row, index) => ({ row, seq: index + 1 })).filter(({ row, seq }) => criteria.every(term => {
      if (term === 'ALL') return true;
      if (Array.isArray(term) && term[0] === 'TEXT') {
        return `${row.subject}\n${row.messageId || ''}\n${row.text || ''}`.toLowerCase().includes(term[1].toLowerCase());
      }
      const sequence = typeof term === 'string';
      if (!sequence && term[0] !== 'UID') throw new Error(`Unknown fixture criterion: ${term}`);
      const [lower, upper] = (sequence ? term : term[1]).split(':').map(Number);
      const value = sequence ? seq : row.uid;
      return value >= lower && value <= upper;
    }));
  }
  fixture.connectToMailbox = async () => {
    for (const row of fixture.rows) highestUid = Math.max(highestUid, row.uid);
    const box = { uidvalidity: fixture.uidvalidity, uidnext: highestUid + 1,
      messages: { get total() { return fixture.rows.length; } } };
    const imap = new EventEmitter();
    imap.serverSupports = name => name === 'ESEARCH' && fixture.esearch;
    imap.search = (criteria, cb) => {
      const uids = matching(criteria).map(match => match.row.uid);
      fixture.searches.push({ kind: 'UID SEARCH', criteria, returned: uids.length });
      if (fixture.onSearch) return fixture.onSearch(uids, imap, cb);
      cb(null, uids);
    };
    imap.seq = { esearch(criteria, options, cb) {
      if (options.join(' ') !== 'MAX') throw new Error('Unsupported ESEARCH option');
      const max = matching(criteria).at(-1)?.seq;
      fixture.searches.push({ kind: 'ESEARCH MAX', criteria, returned: max ? 1 : 0 });
      cb(null, { max });
    } };
    imap.fetch = (uids, options) => {
      const emitter = new EventEmitter();
      fixture.fetches.push(uids);
      queueMicrotask(() => {
        fixture.beforeFetch?.(uids, imap);
        for (const uid of Array.isArray(uids) ? uids : [uids]) {
          const row = fixture.rows.find(record => record.uid === uid);
          if (!row) continue;
          const msg = new EventEmitter();
          const stream = new EventEmitter();
          emitter.emit('message', msg);
          msg.emit('body', stream);
          const date = row.date ?? new Date(0);
          const messageId = row.messageId ? `Message-ID: ${row.messageId}\r\n` : '';
          const headers = `${messageId}Subject: ${row.subject}\r\nDate: ${new Date(date).toUTCString()}\r\n\r\n`;
          const bytes = Buffer.from(headers + (options.bodies === '' ? row.text || '' : ''));
          for (const chunk of row.chunkBytes?.(bytes) || [bytes]) stream.emit('data', chunk);
          msg.emit('attributes', { uid, date, flags: [], struct: [] });
          msg.emit('end');
        }
        emitter.emit('end');
      });
      return emitter;
    };
    imap.end = () => { fixture.closed++; };
    imap.destroy = () => { fixture.destroyed = (fixture.destroyed || 0) + 1; fixture.closed++; };
    return { imap, box };
  };
  return fixture;
}

module.exports = { createImapMailbox };
