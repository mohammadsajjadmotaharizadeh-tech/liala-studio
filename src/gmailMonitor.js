import tls from 'node:tls';
import { loadSecrets, loadDb, updateDb, logActivity } from './store.js';
import { notifyOwnerViaBot } from './telegramBot.js';

function decodeMimeHeader(str = '') {
  return String(str)
    .replace(/\r?\n\s+/g, ' ')
    .replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi, (_, _cs, enc, text) => {
      try {
        if (enc.toUpperCase() === 'B') return Buffer.from(text, 'base64').toString('utf8');
        const qp = text.replace(/_/g, ' ').replace(/=([0-9A-F]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16)));
        return Buffer.from(qp, 'latin1').toString('utf8');
      } catch {
        return text;
      }
    })
    .trim();
}

function fetchRecentInboxHeaders({ user, pass, count = 15 }) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect(993, 'imap.gmail.com', { servername: 'imap.gmail.com' });
    let buf = '';
    let step = 0;

    const finish = (err, data) => {
      try { sock.destroy(); } catch {}
      if (err) reject(err);
      else resolve(data);
    };

    sock.setTimeout(12000);
    sock.on('timeout', () => finish(new Error('IMAP timeout')));
    sock.on('error', (err) => finish(err));

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (step === 0 && buf.includes('* OK')) {
        buf = '';
        step = 1;
        sock.write(`a1 LOGIN "${user}" "${pass}"\r\n`);
      } else if (step === 1 && buf.includes('a1 OK')) {
        buf = '';
        step = 2;
        sock.write('a2 EXAMINE INBOX\r\n');
      } else if (step === 1 && (buf.includes('a1 NO') || buf.includes('a1 BAD'))) {
        finish(new Error('IMAP authentication failed'));
      } else if (step === 2 && buf.includes('a2 OK')) {
        const m = buf.match(/\* (\d+) EXISTS/);
        const total = m ? Number(m[1]) : 0;
        buf = '';
        if (total === 0) {
          step = 4;
          sock.write('a4 LOGOUT\r\n');
          return finish(null, []);
        }
        const start = Math.max(1, total - count + 1);
        step = 3;
        sock.write(`a3 FETCH ${start}:${total} (UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])\r\n`);
      } else if (step === 3 && buf.includes('a3 OK')) {
        const raw = buf;
        step = 4;
        sock.write('a4 LOGOUT\r\n');

        const messages = [];
        const blocks = raw.split(/\r?\n\* \d+ FETCH /);
        for (const blk of blocks) {
          const uid = blk.match(/UID (\d+)/i)?.[1] || '';
          const from = decodeMimeHeader(blk.match(/^From:\s*(.+)$/im)?.[1] || '');
          const subject = decodeMimeHeader(blk.match(/^Subject:\s*(.+)$/im)?.[1] || '');
          const date = (blk.match(/^Date:\s*(.+)$/im)?.[1] || '').trim();
          if (uid && (from || subject)) {
            messages.push({ uid, from, subject, date });
          }
        }
        finish(null, messages.reverse());
      }
    });
  });
}

/**
 * Check Gmail Inbox for replies from contacted clients/domains.
 * Notifies owner via Telegram bot once per new UID.
 */
export async function checkGmailReplies({ notify = true } = {}) {
  const secrets = await loadSecrets();
  if (!secrets.smtpUser || !secrets.smtpPass) {
    return { checked: false, reason: 'SMTP/Gmail credentials not configured' };
  }

  const db = await loadDb();
  const sentTargets = (db.outreach || [])
    .filter((o) => o.status === 'sent' && o.sentTo)
    .map((o) => o.sentTo.toLowerCase());
  const targetDomains = new Set(
    sentTargets
      .map((e) => e.split('@')[1])
      .filter((d) => d && !/^(gmail|yahoo|outlook|hotmail)\.com$/i.test(d))
  );
  const targetEmails = new Set(sentTargets);
  const seenUids = new Set(db.notifiedReplyUids || []);

  const headers = await fetchRecentInboxHeaders({ user: secrets.smtpUser, pass: secrets.smtpPass, count: 15 });
  const replies = [];
  const newAlerts = [];

  for (const h of headers) {
    const fromEmail = (h.from.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/)?.[0] || '').toLowerCase();
    if (!fromEmail || fromEmail === secrets.smtpUser.toLowerCase()) continue;
    if (/noreply|no-reply|notifications?@|mailer-daemon/i.test(fromEmail)) continue;

    const domain = fromEmail.split('@')[1] || '';
    const isClientMatch =
      targetEmails.has(fromEmail) ||
      targetDomains.has(domain) ||
      /^re:/i.test(h.subject);

    if (isClientMatch) {
      replies.push(h);
      if (!seenUids.has(h.uid)) {
        newAlerts.push(h);
        seenUids.add(h.uid);
      }
    }
  }

  if (newAlerts.length > 0) {
    await updateDb((mut) => {
      mut.notifiedReplyUids = Array.from(seenUids).slice(-200);
      for (const a of newAlerts) {
        logActivity(mut, 'outreach', `📩 New Inbox reply/thread from ${a.from}: ${a.subject}`);
      }
    });

    if (notify) {
      const lines = newAlerts.map((a, i) => `${i + 1}. 👤 ${a.from}\n   📌 ${a.subject}\n   🕒 ${a.date}`);
      await notifyOwnerViaBot(`📬 پیام / جواب جدید در جیمیل:\n\n${lines.join('\n\n')}`).catch(() => {});
    }
  }

  return { checked: true, totalScanned: headers.length, matchedReplies: replies, newAlerts };
}
