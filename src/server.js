import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DATA_DIR,
  UPLOADS_DIR,
  loadDb,
  updateDb,
  loadSecrets,
  saveSecrets,
  newId,
  logActivity,
} from './store.js';
import {
  checkFfmpeg,
  probeMedia,
  normalizeVideoAspect,
  extractThumbnail,
  extractAudio,
  burnSubtitles,
  srtToVtt,
} from './ffmpeg.js';
import {
  categorizePortfolioItem,
  generateSrtSubtitles,
  scoreLeadWithAi,
  generateOutreach,
} from './gemini.js';
import { calculateQuote } from './pricing.js';
import { telegramManager, addWatchedTelegramChannel } from './telegramUserbot.js';
import {
  verifyAndSaveBotToken,
  getBotStatus,
  pollBotUpdates,
  downloadBotFile,
  sendPortfolioViaBot,
  deleteChannelMessage,
  sendBotReply,
  registerBotMenu,
} from './telegramBot.js';
import { runProjectRadar } from './radar.js';
import { extractEmails, sendOutreachEmail, autoOutreachHotLeads } from './emailOutreach.js';
import { checkGmailReplies } from './gmailMonitor.js';
import { handleOwnerBotCommands } from './botCommander.js';
import { runAutopilotCycle } from './autopilotOnce.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const storage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    const dest = path.join(UPLOADS_DIR, 'media');
    await fs.mkdir(dest, { recursive: true });
    cb(null, dest);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    const safeBase = path
      .basename(file.originalname || 'asset', ext)
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 40);
    cb(null, `${Date.now()}_${safeBase}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 250 * 1024 * 1024 },
});

export async function createApp() {
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '10mb' }));

  await loadDb();
  await telegramManager.initFromSavedSession();

  // 24/7 zero-cost background auto-pilot (Bot channel sync + Project Radar)
  let syncBusy = false;
  let radarBusy = false;

  async function runBotSyncJob({ autoCategorize = true, autoSubtitle = true, cleanRepostInChannel = true, siteUrl = '' } = {}) {
    const bot = await getBotStatus();
    if (!bot.configured) return { ok: true, skipped: true, reason: 'Bot not configured' };
    const { updatesCount, mediaPosts, ownerCommands, knownChats } = await pollBotUpdates();
    if (ownerCommands && ownerCommands.length > 0) {
      handleOwnerBotCommands(ownerCommands, { runRadarCycle: () => runRadarCycle({ force: true }), sendBotReply }).catch(() => {});
    }
    const db = await loadDb();
    const existingKeys = new Set((db.portfolio || []).map((p) => p.tgKey).filter(Boolean));
    const imported = [];
    const warnings = [];

    for (const post of mediaPosts) {
      if (existingKeys.has(post.tgKey)) continue;
      if (post.fileSize && post.fileSize > 20 * 1024 * 1024) {
        warnings.push(`Skipped "${post.caption?.slice(0, 30) || post.tgKey}" (>20MB Bot API download limit; upload directly in Portfolio tab).`);
        continue;
      }
      const fileName = `${Date.now()}_${newId('tg')}${post.ext}`;
      const localMediaPath = path.join(UPLOADS_DIR, 'media', fileName);
      try {
        await downloadBotFile(post.fileId, localMediaPath);
      } catch (err) {
        warnings.push(`Failed downloading ${post.tgKey}: ${err.message}`);
        continue;
      }

      const rec = await processAndSavePortfolioMedia({
        ...post,
        localMediaPath,
        fileName,
        autoCategorize,
        autoSubtitle,
      });

      if (cleanRepostInChannel && post.isForwarded) {
        try {
          await sendPortfolioViaBot({
            chatId: post.chatId,
            item: rec,
            filePath: rec.burnedLocalPath || rec.localMediaPath,
            siteUrl,
          });
          const delRes = await deleteChannelMessage(post.chatId, post.messageId);
          if (!delRes.deleted) {
            warnings.push(`Reposted clean "${rec.title}", but could not delete original forward: ${delRes.error}`);
          }
        } catch (err) {
          warnings.push(`Clean repost failed for "${rec.title}": ${err.message}`);
        }
      }

      imported.push(rec);
    }

    if (imported.length > 0) {
      await updateDb((mut) => {
        mut.portfolio = mut.portfolio.filter((p) => !p.isDemo);
      });
    }

    return {
      ok: true,
      updatesCount,
      mediaPosts: mediaPosts.length,
      importedCount: imported.length,
      knownChats,
      warnings,
      imported,
    };
  }

  async function runRadarCycle({ force = false } = {}) {
    return runAutopilotCycle({ force, handleBot: false });
  }

  app.locals.runBotSyncJob = runBotSyncJob;

  if (process.env.DISABLE_AUTOPILOT !== 'true') {
    registerBotMenu().catch(() => {});

    // Poll Telegram bot commands & channel posts every 10 seconds (0 cost)
    setInterval(async () => {
      if (syncBusy) return;
      syncBusy = true;
      try {
        await runBotSyncJob({ autoCategorize: true, autoSubtitle: true, cleanRepostInChannel: false });
      } catch {
        // silent background tick
      } finally {
        syncBusy = false;
      }
    }, 10 * 1000);

    // 24/7 zero-cost Radar + Auto-Email + Gmail Reply Check every 30 minutes
    setInterval(async () => {
      if (radarBusy) return;
      radarBusy = true;
      try {
        await runRadarCycle({ force: false });
      } catch {
        // silent background tick
      } finally {
        radarBusy = false;
      }
    }, 30 * 60 * 1000);
  }

  app.use('/uploads', express.static(UPLOADS_DIR));
  app.use(express.static(PUBLIC_DIR));

  // Optional Admin PIN guard
  app.use('/api/admin', async (req, res, next) => {
    const secrets = await loadSecrets();
    if (!secrets.adminPin) return next();
    const provided = req.headers['x-admin-pin'] || req.query.pin || '';
    if (provided !== secrets.adminPin) {
      return res.status(401).json({ error: 'Invalid or missing Admin PIN.' });
    }
    next();
  });

  // ---------------- PUBLIC ROUTES ----------------
  app.get('/api/public/showcase', async (req, res) => {
    const db = await loadDb();
    const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
    const category = req.query.category;
    let items = (db.portfolio || []).filter((i) => i.profileId === profile.id);
    if (category && category !== 'All') {
      items = items.filter((i) => i.category === category);
    }

    res.json({
      profile: {
        id: profile.id,
        phase: profile.phase,
        name: profile.name,
        tagline: profile.tagline,
        bio: profile.bio,
        location: profile.location,
        contactEmail: profile.contactEmail,
        telegramHandle: profile.telegramHandle,
        behanceUrl: profile.behanceUrl,
        linkedinUrl: profile.linkedinUrl,
        instagramUrl: profile.instagramUrl,
        channelUsername: profile.channelUsername,
        categories: profile.categories,
        pricing: profile.pricing,
      },
      portfolio: items,
    });
  });

  app.post('/api/public/quote', async (req, res) => {
    const db = await loadDb();
    const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
    const { serviceId, durationSec, quantity, addonIds, currency } = req.body || {};
    const quote = calculateQuote({
      profile,
      serviceId,
      durationSec: Number(durationSec) || 15,
      quantity: Number(quantity) || 1,
      addonIds: Array.isArray(addonIds) ? addonIds : [],
      currency: currency || 'USD',
    });
    res.json(quote);
  });

  app.post('/api/public/inquiry', async (req, res) => {
    try {
      const { name, email, telegram, serviceId, durationSec, quantity, addonIds, currency, brief } = req.body || {};
      if (!name || !brief) {
        return res.status(400).json({ error: 'Name and project brief are required.' });
      }
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const quote = calculateQuote({
        profile,
        serviceId,
        durationSec: Number(durationSec) || 15,
        quantity: Number(quantity) || 1,
        addonIds: Array.isArray(addonIds) ? addonIds : [],
        currency: currency || 'USD',
      });

      const lead = {
        id: newId('lead'),
        profileId: profile.id,
        externalId: `inbound_${Date.now()}`,
        sourceId: 'portfolio-site',
        sourceName: 'Portfolio Website (Inbound)',
        region: 'international',
        status: 'quoted',
        title: `${quote.serviceName} Inquiry from ${name}`,
        description: `Client: ${name}\nEmail: ${email || '-'}\nTelegram: ${telegram || '-'}\n\nBrief:\n${brief}`,
        clientContact: { name, email, telegram },
        url: '',
        budget: quote.formattedTotal,
        score: 99,
        matchedServiceId: quote.serviceId,
        aiSummary: `Inbound quote request (${quote.formattedTotal})`,
        recommendedPriceUsd: quote.totalUsd,
        canDeliverRemotelyFromIran: true,
        discoveredAt: new Date().toISOString(),
      };

      const draft = await generateOutreach({
        lead,
        profile,
        portfolioItems: db.portfolio,
        quoteEstimate: quote,
        channel: 'Client Quote Response',
      });

      const outreachRecord = {
        id: newId('out'),
        leadId: lead.id,
        leadTitle: lead.title,
        channel: 'Client Quote Response',
        targetPeer: telegram || email || '',
        subject: draft.subject,
        body: draft.body,
        followUp48h: draft.followUp48h || '',
        quoteUsd: quote.totalUsd,
        status: 'draft',
        createdAt: new Date().toISOString(),
      };

      await updateDb((mut) => {
        mut.leads.unshift(lead);
        mut.outreach.unshift(outreachRecord);
        logActivity(mut, 'lead', `New inbound client inquiry from ${name} (${quote.formattedTotal})`);
      });

      // Notify owner via Telegram Saved Messages if connected
      if (telegramManager.getStatus().connected) {
        telegramManager
          .sendMessage({
            peer: 'me',
            message: `🚀 NEW INBOUND CLIENT INQUIRY!\nFrom: ${name}\nContact: ${telegram || email || 'N/A'}\nService: ${quote.serviceName}\nEstimate: ${quote.formattedTotal}\n\nBrief: ${brief.slice(0, 400)}`,
          })
          .catch(() => {});
      }

      res.json({ ok: true, leadId: lead.id, quote });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ---------------- ADMIN STATE & CONFIG ----------------
  app.get('/api/admin/state', async (_req, res) => {
    const [db, secrets, ffmpeg, botStatus] = await Promise.all([
      loadDb(),
      loadSecrets(),
      checkFfmpeg(),
      getBotStatus(),
    ]);
    const activeProfile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];

    res.json({
      activeProfile,
      profiles: db.profiles,
      portfolio: db.portfolio,
      leads: db.leads,
      outreach: db.outreach,
      radarSources: db.radarSources,
      telegramWatchChannels: db.telegramWatchChannels || [],
      channels: db.channels || [],
      activityLog: db.activityLog || [],
      system: {
        ffmpeg,
        geminiConfigured: Boolean(secrets.geminiApiKey),
        geminiModel: secrets.geminiModel,
        telegramApiConfigured: Boolean(secrets.telegramApiId && secrets.telegramApiHash),
        telegram: telegramManager.getStatus(),
        telegramBot: botStatus,
        smtpConfigured: Boolean(secrets.smtpUser && secrets.smtpPass),
        smtpUser: secrets.smtpUser || '',
        adminPinEnabled: Boolean(secrets.adminPin),
        dataDir: DATA_DIR,
      },
    });
  });

  app.put('/api/admin/secrets', async (req, res) => {
    const { geminiApiKey, geminiModel, adminPin, telegramApiId, telegramApiHash } = req.body || {};
    const patch = {};
    if (typeof geminiApiKey === 'string' && geminiApiKey.trim()) patch.geminiApiKey = geminiApiKey.trim();
    if (typeof geminiModel === 'string' && geminiModel.trim()) patch.geminiModel = geminiModel.trim();
    if (typeof adminPin === 'string') patch.adminPin = adminPin.trim();
    if (typeof telegramApiId === 'string' && telegramApiId.trim()) patch.telegramApiId = telegramApiId.trim();
    if (typeof telegramApiHash === 'string' && telegramApiHash.trim()) patch.telegramApiHash = telegramApiHash.trim();

    const saved = await saveSecrets(patch);
    res.json({
      ok: true,
      geminiConfigured: Boolean(saved.geminiApiKey),
      geminiModel: saved.geminiModel,
      telegramApiConfigured: Boolean(saved.telegramApiId && saved.telegramApiHash),
      adminPinEnabled: Boolean(saved.adminPin),
    });
  });

  app.post('/api/admin/gemini/test', async (_req, res) => {
    try {
      const secrets = await loadSecrets();
      if (!secrets.geminiApiKey) return res.status(400).json({ error: 'Gemini API key is not set.' });
      const model = secrets.geminiModel || 'gemini-3-flash-preview';
      const r = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(secrets.geminiApiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: 'Reply with OK' }] }] }),
          signal: AbortSignal.timeout(20000),
        }
      );
      if (!r.ok) {
        const txt = await r.text();
        return res.status(r.status).json({ error: txt.slice(0, 400) });
      }
      res.json({ ok: true, model, message: `Gemini (${model}) responded 200 OK.` });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.put('/api/admin/profile', async (req, res) => {
    const body = req.body || {};
    const updated = await updateDb((db) => {
      if (body.activeProfileId && db.profiles.some((p) => p.id === body.activeProfileId)) {
        db.activeProfileId = body.activeProfileId;
      }
      const profile = db.profiles.find((p) => p.id === db.activeProfileId);
      if (profile && body.patch) {
        const allowed = [
          'name',
          'tagline',
          'bio',
          'location',
          'contactEmail',
          'telegramHandle',
          'behanceUrl',
          'linkedinUrl',
          'instagramUrl',
          'channelTitle',
          'channelUsername',
          'pricing',
        ];
        for (const key of allowed) {
          if (body.patch[key] !== undefined) profile[key] = body.patch[key];
        }
      }
      logActivity(db, 'config', `Updated studio profile "${profile?.name}"`);
      return profile;
    });
    res.json({ ok: true, activeProfile: updated });
  });

  // ---------------- PORTFOLIO & SUBTITLE STUDIO ----------------
  app.post('/api/admin/portfolio/upload', upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'Please select a video or image file to upload.' });
      }
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const ext = path.extname(req.file.filename).toLowerCase();
      const isVideo = /\.(mp4|mov|webm|mkv|avi)$/i.test(ext) || req.file.mimetype.startsWith('video/');
      const mediaType = isVideo ? 'video' : 'image';
      const filePath = req.file.path;
      const mediaUrl = `/uploads/media/${req.file.filename}`;

      let thumbnailUrl = isVideo ? '' : mediaUrl;
      let durationSec = 0;
      let visionPath = isVideo ? '' : filePath;
      let hasAudio = false;

      if (isVideo) {
        let meta = await probeMedia(filePath);
        if (meta.hasVideo && ((meta.sar && meta.sar !== '1:1') || meta.rotation !== 0)) {
          try {
            const normPath = `${filePath}.norm.mp4`;
            await normalizeVideoAspect(filePath, normPath);
            await fs.rename(normPath, filePath);
            meta = await probeMedia(filePath);
          } catch {
            // keep original if normalization fails
          }
        }
        durationSec = meta.durationSec;
        hasAudio = meta.hasAudio;
        const thumbName = `${path.basename(req.file.filename, ext)}.jpg`;
        const thumbFull = path.join(UPLOADS_DIR, 'thumbs', thumbName);
        try {
          await extractThumbnail(filePath, thumbFull, Math.min(2, Math.max(0, Math.floor(durationSec / 3))));
          thumbnailUrl = `/uploads/thumbs/${thumbName}`;
          visionPath = thumbFull;
        } catch {
          // Thumbnail extraction optional
        }
      }

      const notes = req.body.notes || '';
      const autoCategorize = req.body.autoCategorize !== 'false';
      let aiMeta = {
        title: req.body.title || path.basename(req.file.originalname, ext),
        category: req.body.category || profile.categories[0],
        description: notes || 'AI creative production piece.',
        tags: ['AI Studio', mediaType === 'video' ? 'Video' : 'Poster'],
      };

      if (autoCategorize) {
        aiMeta = await categorizePortfolioItem({
          filePath: visionPath,
          filename: req.file.originalname,
          notes,
          mediaType,
          categories: profile.categories,
        });
      }

      const itemId = newId('work');
      let srtContent = '';
      let vttUrl = '';
      let subtitleError = '';

      if (isVideo && req.body.autoSubtitle === 'true' && hasAudio) {
        try {
          const audioPath = path.join(UPLOADS_DIR, 'subtitles', `${itemId}.mp3`);
          await extractAudio(filePath, audioPath);
          srtContent = await generateSrtSubtitles({
            audioPath,
            targetLanguage: req.body.subtitleLang || 'English',
            durationSec: durationSec || 30,
          });
          await fs.writeFile(path.join(UPLOADS_DIR, 'subtitles', `${itemId}.srt`), srtContent, 'utf8');
          await fs.writeFile(path.join(UPLOADS_DIR, 'subtitles', `${itemId}.vtt`), srtToVtt(srtContent), 'utf8');
          vttUrl = `/uploads/subtitles/${itemId}.vtt`;
          await fs.unlink(audioPath).catch(() => {});
        } catch (err) {
          subtitleError = err.message;
        }
      }

      const record = {
        id: itemId,
        profileId: profile.id,
        title: req.body.title?.trim() || aiMeta.title,
        category: req.body.category?.trim() || aiMeta.category,
        description: req.body.description?.trim() || aiMeta.description,
        tags: aiMeta.tags || [],
        mediaType,
        mediaUrl,
        localMediaPath: filePath,
        thumbnailUrl,
        srtContent,
        vttUrl,
        burnedVideoUrl: '',
        durationSec,
        featured: true,
        isDemo: false,
        createdAt: new Date().toISOString(),
      };

      await updateDb((mut) => {
        mut.portfolio.unshift(record);
        logActivity(mut, 'portfolio', `Added "${record.title}" under [${record.category}]`);
      });

      res.json({ ok: true, item: record, subtitleError });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/portfolio/:id/subtitle', async (req, res) => {
    try {
      const { id } = req.params;
      const { targetLanguage = 'English', srtOverride, burn = false } = req.body || {};
      const db = await loadDb();
      const item = db.portfolio.find((p) => p.id === id);
      if (!item) return res.status(404).json({ error: 'Portfolio item not found.' });
      if (item.mediaType !== 'video' || !item.localMediaPath) {
        return res.status(400).json({ error: 'This item does not have a local video file.' });
      }

      let srtContent = srtOverride;
      if (!srtContent) {
        const audioPath = path.join(UPLOADS_DIR, 'subtitles', `${id}.mp3`);
        await extractAudio(item.localMediaPath, audioPath);
        srtContent = await generateSrtSubtitles({
          audioPath,
          targetLanguage,
          durationSec: item.durationSec || 30,
        });
        await fs.unlink(audioPath).catch(() => {});
      }

      const srtFullPath = path.join(UPLOADS_DIR, 'subtitles', `${id}.srt`);
      const vttFullPath = path.join(UPLOADS_DIR, 'subtitles', `${id}.vtt`);
      await fs.writeFile(srtFullPath, srtContent, 'utf8');
      await fs.writeFile(vttFullPath, srtToVtt(srtContent), 'utf8');
      const vttUrl = `/uploads/subtitles/${id}.vtt`;

      let burnedVideoUrl = item.burnedVideoUrl || '';
      let burnedLocalPath = item.burnedLocalPath || '';
      if (burn) {
        const outName = `${id}_subbed.mp4`;
        burnedLocalPath = path.join(UPLOADS_DIR, 'media', outName);
        await burnSubtitles(item.localMediaPath, srtFullPath, burnedLocalPath);
        burnedVideoUrl = `/uploads/media/${outName}`;
      }

      const updated = await updateDb((mut) => {
        const target = mut.portfolio.find((p) => p.id === id);
        target.srtContent = srtContent;
        target.vttUrl = vttUrl;
        if (burnedVideoUrl) {
          target.burnedVideoUrl = burnedVideoUrl;
          target.burnedLocalPath = burnedLocalPath;
        }
        logActivity(mut, 'subtitle', `Generated ${burn ? '& burned ' : ''}subtitles for "${target.title}"`);
        return target;
      });

      res.json({ ok: true, item: updated });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/portfolio/:id', async (req, res) => {
    const { id } = req.params;
    const patch = req.body || {};
    const updated = await updateDb((db) => {
      const item = db.portfolio.find((p) => p.id === id);
      if (!item) return null;
      for (const k of ['title', 'category', 'description', 'tags', 'featured']) {
        if (patch[k] !== undefined) item[k] = patch[k];
      }
      return item;
    });
    if (!updated) return res.status(404).json({ error: 'Not found' });
    res.json({ ok: true, item: updated });
  });

  app.delete('/api/admin/portfolio/:id', async (req, res) => {
    const { id } = req.params;
    await updateDb((db) => {
      db.portfolio = db.portfolio.filter((p) => p.id !== id);
    });
    res.json({ ok: true });
  });

  // ---------------- TELEGRAM USERBOT & CHANNEL MANAGER ----------------
  app.get('/api/admin/telegram/status', (_req, res) => {
    res.json(telegramManager.getStatus());
  });

  app.post('/api/admin/telegram/auth/start', async (req, res) => {
    try {
      const { apiId, apiHash, phoneNumber } = req.body || {};
      const result = await telegramManager.startAuth({ apiId, apiHash, phoneNumber });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/auth/code', async (req, res) => {
    try {
      const result = await telegramManager.submitCode(req.body?.code || '');
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/auth/password', async (req, res) => {
    try {
      const result = await telegramManager.submitPassword(req.body?.password || '');
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/disconnect', async (_req, res) => {
    const status = await telegramManager.disconnect();
    res.json(status);
  });

  app.post('/api/admin/telegram/channels/create', async (req, res) => {
    try {
      const { title, about, username, isGroup } = req.body || {};
      if (!title) return res.status(400).json({ error: 'Channel title is required.' });
      const channel = await telegramManager.createChannel({ title, about, username, isGroup });
      res.json({ ok: true, channel });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/publish/:portfolioId', async (req, res) => {
    try {
      const { portfolioId } = req.params;
      const { channelPeer, useBurnedVideo = true, siteUrl = '' } = req.body || {};
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const item = db.portfolio.find((p) => p.id === portfolioId);
      if (!item) return res.status(404).json({ error: 'Portfolio item not found.' });

      const peer = channelPeer || profile.channelUsername || 'me';
      const filePath = useBurnedVideo && item.burnedLocalPath ? item.burnedLocalPath : item.localMediaPath;
      let result;
      if (telegramManager.getStatus().connected) {
        result = await telegramManager.publishPortfolioItem({
          channelPeer: peer,
          item,
          filePath,
          siteUrl,
        });
      } else {
        const bot = await getBotStatus();
        if (!bot.configured) {
          throw new Error('Connect either Telegram Userbot or Telegram Bot Token first.');
        }
        const chatTarget = peer !== 'me' ? peer : bot.knownChats?.[0]?.id;
        result = await sendPortfolioViaBot({ chatId: chatTarget, item, filePath, siteUrl });
      }

      await updateDb((mut) => {
        logActivity(mut, 'telegram', `Published "${item.title}" to Telegram (${peer})`);
      });
      res.json({ ok: true, result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  async function processAndSavePortfolioMedia({ tgKey, chatId, chatTitle, mediaType, ext, caption, date, localMediaPath, fileName, autoCategorize = true, autoSubtitle = true }) {
    const db = await loadDb();
    const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
    const itemId = newId('work');
    const mediaUrl = `/uploads/media/${fileName}`;
    let thumbnailUrl = mediaType === 'video' ? '' : mediaUrl;
    let visionPath = mediaType === 'video' ? '' : localMediaPath;
    let durationSec = 0;
    let hasAudio = false;

    if (mediaType === 'video') {
      let meta = await probeMedia(localMediaPath);
      if (meta.hasVideo && ((meta.sar && meta.sar !== '1:1') || meta.rotation !== 0)) {
        try {
          const normPath = `${localMediaPath}.norm.mp4`;
          await normalizeVideoAspect(localMediaPath, normPath);
          await fs.rename(normPath, localMediaPath);
          meta = await probeMedia(localMediaPath);
        } catch {
          // keep original if normalization fails
        }
      }
      durationSec = meta.durationSec;
      hasAudio = meta.hasAudio;
      const thumbName = `${itemId}.jpg`;
      const thumbFull = path.join(UPLOADS_DIR, 'thumbs', thumbName);
      try {
        await extractThumbnail(localMediaPath, thumbFull, Math.min(2, Math.max(0, Math.floor(durationSec / 3))));
        thumbnailUrl = `/uploads/thumbs/${thumbName}`;
        visionPath = thumbFull;
      } catch {
        // thumbnail optional
      }
    }

    let aiMeta = {
      title: caption ? caption.split(/\r?\n/)[0].slice(0, 70) : `${chatTitle || 'Studio'} Showcase`,
      category: profile.categories[0],
      description: caption || 'Imported from Telegram portfolio channel.',
      tags: ['AI Studio', mediaType === 'video' ? 'Video' : 'Poster'],
    };

    if (autoCategorize) {
      try {
        aiMeta = await categorizePortfolioItem({
          filePath: visionPath,
          filename: fileName,
          notes: caption,
          mediaType,
          categories: profile.categories,
        });
      } catch {
        // keep fallback metadata if AI errors
      }
    }

    let srtContent = '';
    let vttUrl = '';
    if (mediaType === 'video' && autoSubtitle && hasAudio) {
      try {
        const audioPath = path.join(UPLOADS_DIR, 'subtitles', `${itemId}.mp3`);
        await extractAudio(localMediaPath, audioPath);
        srtContent = await generateSrtSubtitles({
          audioPath,
          targetLanguage: 'English',
          durationSec: durationSec || 30,
        });
        await fs.writeFile(path.join(UPLOADS_DIR, 'subtitles', `${itemId}.srt`), srtContent, 'utf8');
        await fs.writeFile(path.join(UPLOADS_DIR, 'subtitles', `${itemId}.vtt`), srtToVtt(srtContent), 'utf8');
        vttUrl = `/uploads/subtitles/${itemId}.vtt`;
        await fs.unlink(audioPath).catch(() => {});
      } catch {
        // continue even if subtitle fails
      }
    }

    const record = {
      id: itemId,
      tgKey,
      profileId: profile.id,
      title: aiMeta.title,
      category: aiMeta.category,
      description: aiMeta.description,
      tags: aiMeta.tags || [],
      mediaType,
      mediaUrl,
      localMediaPath,
      thumbnailUrl,
      srtContent,
      vttUrl,
      burnedVideoUrl: '',
      durationSec,
      featured: true,
      isDemo: false,
      createdAt: date || new Date().toISOString(),
    };

    await updateDb((mut) => {
      mut.portfolio.unshift(record);
      logActivity(mut, 'telegram', `Imported "${record.title}" from Telegram (${chatId}) to Website`);
    });
    return record;
  }

  app.post('/api/admin/telegram/bot/connect', async (req, res) => {
    try {
      const me = await verifyAndSaveBotToken(req.body?.token);
      res.json({ ok: true, bot: me });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/bot/sync', async (req, res) => {
    try {
      const result = await runBotSyncJob(req.body || {});
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/sync-to-site', async (req, res) => {
    try {
      const { channelPeer, limit = 20, autoCategorize = true, autoSubtitle = true } = req.body || {};
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const peer = channelPeer || profile.channelUsername || profile.telegramHandle;
      const { items: posts, chatId } = await telegramManager.fetchChannelMediaPosts({
        channelPeer: peer,
        limit: Number(limit) || 20,
      });

      const existingTgKeys = new Set((db.portfolio || []).map((p) => p.tgKey).filter(Boolean));
      const imported = [];

      for (const post of posts) {
        if (existingTgKeys.has(post.tgKey)) continue;
        const fileName = `${Date.now()}_${newId('tg')}${post.ext}`;
        const localMediaPath = path.join(UPLOADS_DIR, 'media', fileName);
        await telegramManager.downloadMessageMedia(post.msg, localMediaPath);
        const rec = await processAndSavePortfolioMedia({
          tgKey: post.tgKey,
          chatId,
          chatTitle: post.chatTitle,
          mediaType: post.mediaType,
          ext: post.ext,
          caption: post.caption,
          date: post.date,
          localMediaPath,
          fileName,
          autoCategorize,
          autoSubtitle,
        });
        imported.push(rec);
      }

      res.json({ ok: true, scannedPosts: posts.length, importedCount: imported.length, imported });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/admin/telegram/watch', async (req, res) => {
    try {
      const list = await addWatchedTelegramChannel(req.body?.handle || '');
      res.json({ ok: true, telegramWatchChannels: list });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.delete('/api/admin/telegram/watch/:handle', async (req, res) => {
    const handle = decodeURIComponent(req.params.handle);
    const list = await updateDb((db) => {
      db.telegramWatchChannels = (db.telegramWatchChannels || []).filter((h) => h !== handle);
      return db.telegramWatchChannels;
    });
    res.json({ ok: true, telegramWatchChannels: list });
  });

  // ---------------- PROJECT RADAR & LEADS ----------------
  app.post('/api/admin/radar/scan', async (req, res) => {
    try {
      const useAiScoring = req.body?.useAiScoring !== false;
      const report = await runProjectRadar({ useAiScoring });
      res.json({ ok: true, ...report });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/admin/radar/sources', async (req, res) => {
    const { name, type, url, region } = req.body || {};
    if (!name || !url || !type) {
      return res.status(400).json({ error: 'name, type, and url are required.' });
    }
    const source = {
      id: newId('src'),
      name: name.trim(),
      type,
      url: url.trim(),
      region: region || 'international',
      enabled: true,
    };
    await updateDb((db) => {
      db.radarSources.push(source);
    });
    res.json({ ok: true, source });
  });

  app.patch('/api/admin/radar/sources/:id', async (req, res) => {
    const { id } = req.params;
    const updated = await updateDb((db) => {
      const s = db.radarSources.find((x) => x.id === id);
      if (s && req.body?.enabled !== undefined) s.enabled = Boolean(req.body.enabled);
      return s;
    });
    res.json({ ok: true, source: updated });
  });

  app.delete('/api/admin/radar/sources/:id', async (req, res) => {
    const { id } = req.params;
    await updateDb((db) => {
      db.radarSources = db.radarSources.filter((x) => x.id !== id);
    });
    res.json({ ok: true });
  });

  app.post('/api/admin/leads/manual', async (req, res) => {
    try {
      const { title, description, sourceName = 'Direct / LinkedIn / Referral', region = 'international', url = '', budget = '' } = req.body || {};
      if (!title) return res.status(400).json({ error: 'Lead title is required.' });
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const baseLead = {
        id: newId('lead'),
        profileId: profile.id,
        externalId: `manual_${Date.now()}`,
        sourceId: 'manual',
        sourceName,
        region,
        status: 'new',
        title,
        description: description || title,
        url,
        budget,
        discoveredAt: new Date().toISOString(),
      };
      const ai = await scoreLeadWithAi({ lead: baseLead, profile });
      const fullLead = {
        ...baseLead,
        score: ai.score,
        matchedServiceId: ai.matchedServiceId,
        aiSummary: ai.summary,
        recommendedPriceUsd: ai.recommendedPriceUsd,
        canDeliverRemotelyFromIran: ai.canDeliverRemotelyFromIran,
      };
      await updateDb((mut) => {
        mut.leads.unshift(fullLead);
        logActivity(mut, 'lead', `Added manual lead "${title}" (Fit: ${ai.score}%)`);
      });
      res.json({ ok: true, lead: fullLead });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/leads/:id', async (req, res) => {
    const { id } = req.params;
    const updated = await updateDb((db) => {
      const lead = db.leads.find((l) => l.id === id);
      if (lead && req.body?.status) lead.status = req.body.status;
      return lead;
    });
    res.json({ ok: true, lead: updated });
  });

  // ---------------- OUTREACH & CORRESPONDENCE ----------------
  app.post('/api/admin/outreach/draft', async (req, res) => {
    try {
      const { leadId, channel = 'Direct Proposal / DM', targetPeer = '', durationSec = 30, addonIds = [] } = req.body || {};
      const db = await loadDb();
      const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
      const lead = db.leads.find((l) => l.id === leadId);
      if (!lead) return res.status(404).json({ error: 'Lead not found.' });

      const quote = calculateQuote({
        profile,
        serviceId: lead.matchedServiceId || 'ai-real-video',
        durationSec: Number(durationSec) || 30,
        addonIds,
      });

      const draft = await generateOutreach({
        lead,
        profile,
        portfolioItems: db.portfolio,
        quoteEstimate: quote,
        channel,
      });

      const record = {
        id: newId('out'),
        leadId: lead.id,
        leadTitle: lead.title,
        leadUrl: lead.url || '',
        channel,
        targetPeer: targetPeer || lead.clientContact?.telegram || '',
        subject: draft.subject,
        body: draft.body,
        followUp48h: draft.followUp48h || '',
        quoteUsd: quote.totalUsd,
        status: 'draft',
        createdAt: new Date().toISOString(),
      };

      await updateDb((mut) => {
        mut.outreach.unshift(record);
        const targetLead = mut.leads.find((l) => l.id === leadId);
        if (targetLead && targetLead.status === 'new') targetLead.status = 'quoted';
        logActivity(mut, 'outreach', `Drafted English proposal for "${lead.title}" ($${quote.totalUsd})`);
      });

      res.json({ ok: true, outreach: record, quote });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.patch('/api/admin/outreach/:id', async (req, res) => {
    const { id } = req.params;
    const updated = await updateDb((db) => {
      const item = db.outreach.find((o) => o.id === id);
      if (!item) return null;
      for (const k of ['subject', 'body', 'followUp48h', 'targetPeer', 'status']) {
        if (req.body?.[k] !== undefined) item[k] = req.body[k];
      }
      return item;
    });
    if (!updated) return res.status(404).json({ error: 'Outreach item not found.' });
    res.json({ ok: true, outreach: updated });
  });

  app.post('/api/admin/outreach/:id/send-telegram', async (req, res) => {
    try {
      const { id } = req.params;
      const db = await loadDb();
      const item = db.outreach.find((o) => o.id === id);
      if (!item) return res.status(404).json({ error: 'Outreach item not found.' });

      const peer = req.body?.peer || item.targetPeer || 'me';
      const fullText = `${item.subject ? `**${item.subject}**\n\n` : ''}${item.body}`;
      await telegramManager.sendMessage({ peer, message: fullText });

      const updated = await updateDb((mut) => {
        const target = mut.outreach.find((o) => o.id === id);
        target.status = 'sent';
        target.targetPeer = peer;
        target.sentAt = new Date().toISOString();
        const lead = mut.leads.find((l) => l.id === target.leadId);
        if (lead) lead.status = 'contacted';
        logActivity(mut, 'outreach', `Sent proposal to Telegram (${peer})`);
        return target;
      });

      res.json({ ok: true, outreach: updated });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Send outreach via email
  app.post('/api/admin/outreach/:id/send-email', async (req, res) => {
    try {
      const { id } = req.params;
      const db = await loadDb();
      const item = db.outreach.find((o) => o.id === id);
      if (!item) return res.status(404).json({ error: 'Outreach item not found.' });

      const lead = db.leads.find(l => l.id === item.leadId);
      const emails = extractEmails(`${lead?.description || ''} ${lead?.title || ''} ${req.body?.email || ''}`);
      const target = req.body?.email || emails[0];
      if (!target) return res.status(400).json({ error: 'No email address found for this lead. Provide ?email=...' });

      const result = await sendOutreachEmail({
        to: target,
        subject: item.subject || `Re: ${lead?.title || 'Project'}`,
        body: item.body,
      });

      if (result.sent) {
        await updateDb(mut => {
          const o = mut.outreach.find(x => x.id === id);
          if (o) { o.status = 'sent'; o.sentAt = new Date().toISOString(); o.sentTo = target; }
          const l = mut.leads.find(x => x.id === item.leadId);
          if (l) l.status = 'contacted';
          logActivity(mut, 'outreach', `📧 Emailed proposal to ${target}`);
        });
        res.json({ ok: true, sentTo: target, messageId: result.messageId });
      } else {
        res.status(500).json({ error: result.reason });
      }
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Batch auto-outreach via email
  app.post('/api/admin/outreach/auto-email', async (_req, res) => {
    try {
      const result = await autoOutreachHotLeads();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // SMTP config endpoint
  app.put('/api/admin/smtp', async (req, res) => {
    const { smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, emailFromName } = req.body || {};
    const patch = {};
    if (smtpHost) patch.smtpHost = smtpHost;
    if (smtpPort) patch.smtpPort = String(smtpPort);
    if (smtpSecure !== undefined) patch.smtpSecure = String(smtpSecure);
    if (smtpUser) patch.smtpUser = smtpUser;
    if (smtpPass) patch.smtpPass = smtpPass;
    if (emailFromName) patch.emailFromName = emailFromName;
    await saveSecrets(patch);
    res.json({ ok: true, configured: Boolean(patch.smtpUser) });
  });

  return app;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const port = Number(process.env.PORT || 3456);
  const app = await createApp();
  app.listen(port, () => {
    console.log(`Sajjad AI Marketing OS running at:`);
    console.log(`  Public Portfolio (EN): http://localhost:${port}/`);
    console.log(`  Command Center Admin:  http://localhost:${port}/admin.html`);
  });
}
