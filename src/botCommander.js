import { loadDb, loadSecrets, updateDb, logActivity } from './store.js';
import { sendOutreachEmail } from './emailOutreach.js';
import { checkGmailReplies } from './gmailMonitor.js';

function helpText() {
  return [
    '🤖 مرکز فرماندهی لی‌آلا استودیو (LiAla Bot)',
    '',
    'دستورات سریع:',
    '/status یا "وضعیت" — آمار سیستم، ایمیل‌ها و پایش ۲۴/۷',
    '/scan یا "اسکن" — جستجوی فوری پروژه‌های جدید + ایمیل خودکار',
    '/inbox یا "جواب" — چک کردن فوری اینباکس جیمیل برای پاسخ کارفرماها',
    '/leads یا "پروژه" — نمایش ۵ پروژه داغ اخیر',
    '/emails یا "ایمیلها" — لیست آخرین ایمیل‌های ارسال‌شده',
    '/autopilot on | off — روشن/خاموش کردن ارسال خودکار ۲۴ ساعته',
    '',
    '✉️ ارسال ایمیل با دستور مستقیم:',
    '/email client@company.com | Subject | متن پیام',
    'یا بنویس: ایمیل بزن به client@company.com درباره ...',
  ].join('\n');
}

function formatStatus(db, secrets) {
  const sent = (db.outreach || []).filter((o) => o.status === 'sent').length;
  const activeSrc = (db.radarSources || []).filter((s) => s.enabled).length;
  const autopilot = db.autopilotEnabled !== false;
  return [
    '📊 وضعیت زنده سیستم LiAla Studio',
    '',
    `🟢 پایش و ایمیل ۲۴/۷: ${autopilot ? 'فعال (هر ۳۰ دقیقه، رایگان و خودکار)' : 'متوقف'}`,
    `📧 ایمیل فرستنده: ${secrets.smtpUser || 'تنظیم نشده'}`,
    `✉️ کل ایمیل‌های ارسال‌شده: ${sent}`,
    `🎯 کل لیدهای پیدا شده: ${(db.leads || []).length}`,
    `🎬 نمونه‌کارهای سایت: ${(db.portfolio || []).length}`,
    `📡 منابع فعال رادار: ${activeSrc}`,
  ].join('\n');
}

export async function handleOwnerBotCommands(commands, { runRadarCycle, sendBotReply }) {
  if (!Array.isArray(commands) || commands.length === 0) return;

  for (const cmd of commands) {
    const raw = String(cmd.text || '').trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();

    try {
      // 1. Help / Start
      if (/^\/(start|help)\b/i.test(raw) || /^(راهنما|کمک|دستور|دستورات|سلام)$/i.test(raw)) {
        await sendBotReply(cmd.chatId, helpText());
        continue;
      }

      // 2. Autopilot ON / OFF
      if (/^\/autopilot\s+(on|off)\b/i.test(raw) || /(اتوپایلوت|خودکار)\s+(روشن|خاموش)/i.test(raw)) {
        const enable = /\bon\b|روشن/i.test(raw);
        await updateDb((mut) => {
          mut.autopilotEnabled = enable;
          logActivity(mut, 'config', `Autopilot toggled ${enable ? 'ON' : 'OFF'} via Telegram bot`);
        });
        await sendBotReply(
          cmd.chatId,
          enable
            ? '✅ پایش ۲۴ ساعته و ارسال خودکار ایمیل بدون تایید **فعال** شد.'
            : '⏸️ پایش خودکار موقتاً متوقف شد (برای فعال‌سازی `/autopilot on` بفرست).'
        );
        continue;
      }

      // 3. Status
      if (/^\/status\b/i.test(raw) || /^(وضعیت|آمار|گزارش|چخبر|خبری)$/i.test(raw)) {
        const [db, secrets] = await Promise.all([loadDb(), loadSecrets()]);
        await sendBotReply(cmd.chatId, formatStatus(db, secrets));
        continue;
      }

      // 4. Scan now + auto-email
      if (/^\/scan\b/i.test(raw) || /(اسکن|پروژه جدید|بگرد|پیدا کن)/i.test(raw)) {
        await sendBotReply(cmd.chatId, '🔎 در حال اسکن همه منابع رایگان و ارسال ایمیل به آگهی‌های جدید...');
        const res = await runRadarCycle();
        const msg = [
          '✅ اسکن فوری کامل شد:',
          `• لید جدید: ${res.radar?.added || 0}`,
          `• ایمیل جدید ارسال‌شده: ${res.emailed?.sent?.length || 0}`,
          ...(res.emailed?.sent || []).map((s) => `  📩 ${s.title} -> ${s.to}`),
        ].join('\n');
        await sendBotReply(cmd.chatId, msg);
        continue;
      }

      // 5. Check Gmail Inbox replies
      if (/^\/(inbox|replies)\b/i.test(raw) || /(اینباکس|جواب|پاسخ|خبری هست|ایمیل اومده)/i.test(raw)) {
        await sendBotReply(cmd.chatId, '📬 در حال چک کردن Inbox جیمیل...');
        const r = await checkGmailReplies({ notify: false });
        if (!r.checked) {
          await sendBotReply(cmd.chatId, `⚠️ ${r.reason}`);
        } else if (r.matchedReplies.length === 0) {
          await sendBotReply(cmd.chatId, `📭 از بین ${r.totalScanned} ایمیل اخیر، هنوز جوابی از کارفرماها نرسیده.`);
        } else {
          const lines = r.matchedReplies.slice(0, 5).map((m, i) => `${i + 1}. 👤 ${m.from}\n   📌 ${m.subject}\n   🕒 ${m.date}`);
          await sendBotReply(cmd.chatId, `📬 ایمیل‌های مرتبط در اینباکس:\n\n${lines.join('\n\n')}`);
        }
        continue;
      }

      // 6. Top Leads
      if (/^\/leads\b/i.test(raw) || /(لید|پروژه ها|پروژه‌ها)/i.test(raw)) {
        const db = await loadDb();
        const top = (db.leads || [])
          .filter((l) => l.status !== 'archived')
          .sort((a, b) => (b.score || 0) - (a.score || 0))
          .slice(0, 5);
        const lines = top.map((l, i) => `${i + 1}. [${l.score}%] ${l.title}\n   ${l.url || ''}`);
        await sendBotReply(cmd.chatId, `🎯 ۵ پروژه برتر اخیر:\n\n${lines.join('\n\n')}`);
        continue;
      }

      // 7. Sent Emails list
      if (/^\/emails\b/i.test(raw) || /^(ایمیلها|ایمیل‌ها|ارسالی|ارسالی‌ها)$/i.test(raw)) {
        const db = await loadDb();
        const sent = (db.outreach || []).filter((o) => o.status === 'sent').slice(0, 8);
        if (sent.length === 0) {
          await sendBotReply(cmd.chatId, 'هنوز ایمیلی از سیستم ارسال نشده.');
        } else {
          const lines = sent.map((o, i) => `${i + 1}. ${o.leadTitle}\n   📩 ${o.sentTo}`);
          await sendBotReply(cmd.chatId, `✉️ آخرین ایمیل‌های ارسال‌شده:\n\n${lines.join('\n\n')}`);
        }
        continue;
      }

      // 8. Direct email send command: /email to | subject | body  OR free-text with email
      const emailMatch = raw.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/);
      if (/^\/email\b/i.test(raw) || (emailMatch && /(ایمیل|بفرست|بزن|send|pitch)/i.test(raw))) {
        if (!emailMatch) {
          await sendBotReply(cmd.chatId, 'فرمت دستور:\n`/email client@domain.com | Subject | متن پیام`');
          continue;
        }
        const target = emailMatch[0];
        let subject = 'AI Video, Animation & Creative Production — LiAla Studio';
        let body = '';

        if (raw.includes('|')) {
          const parts = raw.replace(/^\/email\s*/i, '').split('|').map((p) => p.trim());
          subject = parts[1] || subject;
          body = parts.slice(2).join('\n').trim();
        }
        if (!body) {
          const note = raw.replace(/^\/email\s*/i, '').replace(target, '').trim();
          body = `Hi there,\n\nI'm Sajjad Motaharizadeh, Creative Director at LiAla Studio. We specialize in AI-powered commercials, stylized animation, and high-retention video editing.${note ? `\n\nRegarding: ${note}` : ''}\n\nPortfolio & Live Reels:\nhttps://mohammadsajjadmotaharizadeh-tech.github.io/liala-studio/\n\nReply with your brief or link and I'll deliver a quick 5-second visual concept test today.\n\nBest,\nSajjad Motaharizadeh\nLiAla Studio`;
        }

        const res = await sendOutreachEmail({ to: target, subject, body });
        if (res.sent) {
          await updateDb((mut) => {
            logActivity(mut, 'outreach', `📧 Bot-ordered email sent to ${target}`);
          });
          await sendBotReply(cmd.chatId, `✅ ایمیل با موفقیت به \`${target}\` ارسال شد!`);
        } else {
          await sendBotReply(cmd.chatId, `❌ خطا در ارسال ایمیل به ${target}: ${res.reason}`);
        }
        continue;
      }

      // 9. Fallback helpful response
      await sendBotReply(
        cmd.chatId,
        `دستورت رو گرفتم: "${raw.slice(0, 80)}"\n\nبرای اجرای سریع، یکی از این دستورات رو بفرست:\n• \`وضعیت\` (/status)\n• \`اسکن\` (/scan)\n• \`جواب\` (/inbox)\n• \`ایمیل بزن به example@site.com\`\n• \`راهنما\` (/help)`
      );
    } catch (err) {
      await sendBotReply(cmd.chatId, `⚠️ خطا در اجرای دستور: ${err.message}`).catch(() => {});
    }
  }
}
