/**
 * Email Outreach Module
 * Sends cold outreach emails to leads that contain email addresses
 * Uses nodemailer with SMTP (Gmail App Password or free SMTP relay)
 */
import nodemailer from 'nodemailer';
import { loadSecrets, loadDb, updateDb, logActivity } from './store.js';
import { notifyOwnerViaBot } from './telegramBot.js';

/**
 * Extract email addresses from lead description/title
 */
export function extractEmails(text) {
  const matches = String(text || '').match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/g) || [];
  // Filter out common noreply/system emails
  return matches.filter(e => !/noreply|no-reply|mailer-daemon|postmaster|example\.com/i.test(e));
}

/**
 * Create email transporter from saved SMTP settings
 * Supports: Gmail App Password, Outlook, custom SMTP, or Resend API
 */
async function getTransporter() {
  const secrets = await loadSecrets();
  if (!secrets.smtpHost && !secrets.smtpUser) {
    return null; // No email configured
  }
  return nodemailer.createTransport({
    host: secrets.smtpHost || 'smtp.gmail.com',
    port: Number(secrets.smtpPort) || 587,
    secure: secrets.smtpSecure === 'true' || secrets.smtpSecure === true,
    auth: {
      user: secrets.smtpUser,
      pass: secrets.smtpPass,
    },
  });
}

/**
 * Send outreach email
 */
export async function sendOutreachEmail({ to, subject, body, replyTo }) {
  const transporter = await getTransporter();
  if (!transporter) {
    return { sent: false, reason: 'SMTP not configured. Set smtpHost, smtpUser, smtpPass in Admin > API Keys tab.' };
  }
  const secrets = await loadSecrets();
  const fromName = secrets.emailFromName || 'LiAla Studio';
  const fromEmail = secrets.smtpUser;

  try {
    const info = await transporter.sendMail({
      from: `"${fromName}" <${fromEmail}>`,
      to,
      subject,
      text: body,
      replyTo: replyTo || fromEmail,
    });
    return { sent: true, messageId: info.messageId, to };
  } catch (err) {
    return { sent: false, reason: err.message, to };
  }
}

/**
 * Auto-send outreach to all hot leads that have emails in their descriptions
 */
export async function autoOutreachHotLeads() {
  const db = await loadDb();
  const sent = [];
  const skipped = [];
  
  // Get leads with score >= 45 that have NOT been contacted yet
  const hotLeads = (db.leads || []).filter(l => 
    l.score >= 45 && 
    l.status !== 'contacted' && 
    l.status !== 'won' && 
    l.status !== 'archived'
  );

  for (const lead of hotLeads) {
    // Extract emails from description
    const emails = extractEmails(`${lead.description || ''} ${lead.title || ''}`);
    if (emails.length === 0) {
      skipped.push({ id: lead.id, title: lead.title, reason: 'No email found in listing' });
      continue;
    }

    // Check if we already have an outreach for this lead
    const existingOutreach = (db.outreach || []).find(o => o.leadId === lead.id && o.status === 'sent');
    if (existingOutreach) {
      skipped.push({ id: lead.id, title: lead.title, reason: 'Already sent' });
      continue;
    }

    // Find or create draft outreach
    let outreach = (db.outreach || []).find(o => o.leadId === lead.id);
    if (!outreach || !outreach.body) {
      skipped.push({ id: lead.id, title: lead.title, reason: 'No proposal drafted yet' });
      continue;
    }

    // Send to first valid email
    const result = await sendOutreachEmail({
      to: emails[0],
      subject: outreach.subject || `Re: ${lead.title}`,
      body: outreach.body,
    });

    if (result.sent) {
      await updateDb(mut => {
        mut.outreach = mut.outreach || [];
        const idx = mut.outreach.findIndex(o => o.id === outreach.id);
        if (idx >= 0) {
          mut.outreach[idx].status = 'sent';
          mut.outreach[idx].sentAt = new Date().toISOString();
          mut.outreach[idx].sentTo = emails[0];
        }
        const leadIdx = mut.leads.findIndex(l => l.id === lead.id);
        if (leadIdx >= 0) {
          mut.leads[leadIdx].status = 'contacted';
        }
        logActivity(mut, 'outreach', `📧 Email sent to ${emails[0]} for "${lead.title}"`);
      });
      sent.push({ id: lead.id, title: lead.title, to: emails[0] });
    } else {
      skipped.push({ id: lead.id, title: lead.title, reason: result.reason });
    }
  }

  if (sent.length > 0) {
    try {
      const lines = sent.map((s, i) => `${i + 1}. ${s.title}\n   📩 ${s.to}`);
      await notifyOwnerViaBot(`📧 ${sent.length} New Auto-Outreach Email(s) Sent:\n\n${lines.join('\n\n')}`);
    } catch {
      // non-fatal if Telegram notification fails
    }
  }

  return { sent, skipped };
}
