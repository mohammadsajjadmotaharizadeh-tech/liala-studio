import { loadDb, updateDb, newId, logActivity } from './store.js';
import { calculateQuote } from './pricing.js';
import { generateOutreach } from './gemini.js';
import { runProjectRadar } from './radar.js';
import { extractEmails, autoOutreachHotLeads } from './emailOutreach.js';
import { checkGmailReplies } from './gmailMonitor.js';
import { getBotStatus, pollBotUpdates, sendBotReply, registerBotMenu } from './telegramBot.js';
import { handleOwnerBotCommands } from './botCommander.js';

/**
 * Execute one full zero-cost autopilot cycle (Bot commands + Radar + Auto-Email + Gmail Reply Monitor).
 * Shared by both the 24/7 Express server and headless cloud runners (e.g., GitHub Actions).
 */
export async function runAutopilotCycle({ force = false, handleBot = true } = {}) {
  const preDb = await loadDb();
  if (!force && preDb.autopilotEnabled === false) {
    return { skipped: true, reason: 'Autopilot paused' };
  }

  let botCommandsHandled = 0;
  if (handleBot) {
    try {
      const bot = await getBotStatus();
      if (bot.configured) {
        const { ownerCommands } = await pollBotUpdates();
        if (ownerCommands && ownerCommands.length > 0) {
          botCommandsHandled = ownerCommands.length;
          await handleOwnerBotCommands(ownerCommands, {
            runRadarCycle: () => runAutopilotCycle({ force: true, handleBot: false }),
            sendBotReply,
          });
        }
      }
    } catch {
      // non-fatal bot poll failure
    }
  }

  const radar = await runProjectRadar({ useAiScoring: false });
  const freshDb = await loadDb();
  const prof = freshDb.profiles.find((p) => p.id === freshDb.activeProfileId) || freshDb.profiles[0];

  const hotUndrafted = (freshDb.leads || [])
    .filter((l) => l.status === 'new' && !(freshDb.outreach || []).some((o) => o.leadId === l.id))
    .filter((l) => {
      const hasEmail = extractEmails(`${l.description || ''} ${l.title || ''}`).length > 0;
      return (hasEmail && l.score >= 45) || l.score >= 70;
    });

  let draftedCount = 0;
  for (const lead of hotUndrafted.slice(0, 10)) {
    try {
      const q = calculateQuote({ profile: prof, serviceId: lead.matchedServiceId || 'ai-real-video', durationSec: 30 });
      const draft = await generateOutreach({
        lead,
        profile: prof,
        portfolioItems: freshDb.portfolio,
        quoteEstimate: q,
        channel: 'Direct Proposal / DM',
      });
      await updateDb((mut) => {
        mut.outreach.unshift({
          id: newId('out'),
          leadId: lead.id,
          leadTitle: lead.title,
          leadUrl: lead.url || '',
          channel: 'Direct Proposal / DM',
          targetPeer: '',
          subject: draft.subject,
          body: draft.body,
          followUp48h: draft.followUp48h || '',
          quoteUsd: q.totalUsd,
          status: 'draft',
          createdAt: new Date().toISOString(),
        });
        logActivity(mut, 'outreach', `Auto-drafted proposal for "${lead.title}" ($${q.totalUsd})`);
      });
      draftedCount++;
    } catch {
      // non-fatal
    }
  }

  const emailed = await autoOutreachHotLeads().catch(() => ({ sent: [], skipped: [] }));
  const replies = await checkGmailReplies({ notify: true }).catch(() => ({ checked: false }));

  return {
    botCommandsHandled,
    radar,
    draftedCount,
    emailed,
    replies,
  };
}

// Allow direct CLI execution for GitHub Actions / Cron (`node src/autopilotOnce.js`)
const isDirectRun = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());
if (isDirectRun) {
  registerBotMenu().catch(() => {});
  runAutopilotCycle({ force: false, handleBot: true })
    .then((res) => {
      console.log(
        JSON.stringify({
          ok: true,
          botCommandsHandled: res.botCommandsHandled,
          radarAdded: res.radar?.added || 0,
          draftedCount: res.draftedCount,
          emailsSent: res.emailed?.sent?.length || 0,
          inboxNewAlerts: res.replies?.newAlerts?.length || 0,
        })
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Autopilot run failed:', err);
      process.exit(1);
    });
}
