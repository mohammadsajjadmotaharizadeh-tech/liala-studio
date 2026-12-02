import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');
export const DATA_DIR = path.join(ROOT_DIR, 'data');
export const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');

const DB_PATH = path.join(DATA_DIR, 'db.json');
const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');

export const CATEGORIES = [
  'AI Realistic Video',
  'AI Animation',
  'AI Posters & Key Visuals',
  'Social Content Campaigns',
];

function createDefaultDb() {
  return {
    activeProfileId: 'phase1-ai-studio',
    profiles: [
      {
        id: 'phase1-ai-studio',
        phase: 1,
        name: 'Sajjad AI Creative Studio',
        tagline: 'Photorealistic AI Commercials, Stylized Animation & High-Converting Key Visuals',
        bio: 'Independent AI Creative Director & Production Studio delivering studio-grade commercials, animated brand films, and campaign posters for global startups, e-commerce brands, and agencies — 5x faster than traditional production.',
        location: 'Remote Worldwide (UTC+3:30) • Crypto / Wise / International Friendly',
        contactEmail: 'hello@yourstudio.com',
        telegramHandle: '@yourhandle',
        behanceUrl: 'https://www.behance.net/',
        linkedinUrl: 'https://www.linkedin.com/',
        instagramUrl: 'https://www.instagram.com/',
        channelTitle: 'Sajjad AI Studio — Portfolio & Reels',
        channelUsername: '',
        channelId: '',
        categories: [...CATEGORIES],
        pricing: {
          currency: 'USD',
          acceptedMethods: ['USDT (TRC20/ERC20)', 'USD', 'EUR', 'IRR/Toman (Domestic)'],
          services: [
            {
              id: 'ai-real-video',
              name: 'AI Realistic Commercial Video',
              unit: '15s base spot',
              basePrice: 250,
              extraUnitLabel: 'Each extra 15s',
              extraUnitPrice: 120,
              turnaroundDays: 3,
              description: 'Cinematic photorealistic AI product commercial with sound design, color grade & voiceover sync.',
            },
            {
              id: 'ai-animation',
              name: 'AI Stylized Animation Film',
              unit: '15s base reel',
              basePrice: 320,
              extraUnitLabel: 'Each extra 15s',
              extraUnitPrice: 150,
              turnaroundDays: 4,
              description: 'Consistent character/world AI animation (3D, anime, clay, or motion art) for brands & music.',
            },
            {
              id: 'ai-poster',
              name: 'AI Poster & Campaign Key Visual',
              unit: 'per final poster',
              basePrice: 80,
              extraUnitLabel: 'Pack of 4 variations',
              extraUnitPrice: 220,
              turnaroundDays: 1,
              description: 'Print & ad-ready 4K AI poster with typography, lighting polish, and social resize pack.',
            },
            {
              id: 'content-retainer',
              name: 'Monthly AI Content Engine',
              unit: 'monthly package',
              basePrice: 1450,
              extraUnitLabel: 'Extra weekly reel',
              extraUnitPrice: 180,
              turnaroundDays: 7,
              description: '8 AI short-form videos (Reels/TikTok/Shorts) + 12 branded posters + subtitles & hooks.',
            },
          ],
          addons: [
            { id: 'subtitles', name: 'Styled EN/Multi-language Subtitles (.SRT + Burned)', price: 25 },
            { id: 'upscale-4k', name: '4K Upscale & Frame Interpolation (60fps)', price: 45 },
            { id: 'rush-48h', name: '48-Hour Rush Delivery', multiplier: 0.35 },
            { id: 'commercial-pack', name: 'Multi-aspect Formats (16:9 + 9:16 + 1:1)', price: 40 },
          ],
        },
      },
      {
        id: 'phase2-accounting',
        phase: 2,
        name: 'Smart Accounting Software (Phase 2)',
        tagline: 'Automated Financial & Inventory Control Built for Growing Businesses',
        bio: 'Reserved profile for Phase 2 rollout — activate when ready to launch marketing for your accounting software.',
        location: 'Global & Regional',
        contactEmail: '',
        telegramHandle: '',
        categories: ['Product Demo', 'Feature Walkthrough', 'Client Case Study'],
        pricing: {
          currency: 'USD',
          acceptedMethods: ['USDT', 'USD', 'IRR'],
          services: [],
          addons: [],
        },
      },
    ],
    portfolio: [
      {
        id: 'demo-real-01',
        profileId: 'phase1-ai-studio',
        title: 'Aura Chrono — Luxury Watch AI Commercial',
        category: 'AI Realistic Video',
        description: 'Photorealistic 30-second commercial generated with custom AI cinematography, macro lighting, and synced voiceover.',
        tags: ['Commercial', 'Product Ad', 'Photorealistic', 'Luxury'],
        mediaType: 'video',
        mediaUrl: '',
        thumbnailUrl: '',
        srtContent: '',
        vttUrl: '',
        burnedVideoUrl: '',
        durationSec: 30,
        featured: true,
        isDemo: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'demo-anim-01',
        profileId: 'phase1-ai-studio',
        title: 'CyberBloom — Stylized 3D AI Brand Anthem',
        category: 'AI Animation',
        description: 'Consistent character-driven AI animation film blending painterly 3D aesthetics with dynamic camera choreography.',
        tags: ['3D Animation', 'Brand Film', 'Character Consistency'],
        mediaType: 'video',
        mediaUrl: '',
        thumbnailUrl: '',
        srtContent: '',
        vttUrl: '',
        burnedVideoUrl: '',
        durationSec: 45,
        featured: true,
        isDemo: true,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'demo-poster-01',
        profileId: 'phase1-ai-studio',
        title: 'Neon Horizon — Music Festival Key Visual Series',
        category: 'AI Posters & Key Visuals',
        description: 'High-impact 4K AI poster campaign crafted for social billboards, print flyers, and Spotify canvas.',
        tags: ['Key Visual', 'Poster Design', 'Typography', '4K'],
        mediaType: 'image',
        mediaUrl: '',
        thumbnailUrl: '',
        srtContent: '',
        vttUrl: '',
        burnedVideoUrl: '',
        durationSec: 0,
        featured: true,
        isDemo: true,
        createdAt: new Date().toISOString(),
      },
    ],
    radarSources: [
      {
        id: 'reddit-forhire',
        name: 'Reddit r/forhire ([Hiring])',
        type: 'reddit',
        url: 'https://www.reddit.com/r/forhire/search.json?q=flair%3AHiring+OR+title%3A%22%5BHiring%5D%22+(video+OR+animation+OR+poster+OR+AI+OR+commercial+OR+reel)&restrict_sr=on&sort=new&t=week&limit=25',
        region: 'international',
        enabled: true,
      },
      {
        id: 'reddit-videoediting',
        name: 'Reddit r/VideoEditing & r/DesignJobs',
        type: 'reddit',
        url: 'https://www.reddit.com/r/DesignJobs/search.json?q=title%3A%22%5BHiring%5D%22+(poster+OR+video+OR+AI+OR+motion+OR+ad)&restrict_sr=on&sort=new&t=week&limit=25',
        region: 'international',
        enabled: true,
      },
      {
        id: 'reddit-ai-jobs',
        name: 'Reddit r/HungryArtists & AI Creative',
        type: 'reddit',
        url: 'https://www.reddit.com/r/HungryArtists/search.json?q=title%3A%22%5BHiring%5D%22+(animation+OR+poster+OR+video+OR+character)&restrict_sr=on&sort=new&t=week&limit=20',
        region: 'international',
        enabled: true,
      },
      {
        id: 'remotive-design-marketing',
        name: 'Remotive Remote Creative & Marketing',
        type: 'remotive',
        url: 'https://remotive.com/api/remote-jobs?category=marketing&limit=25',
        region: 'international',
        enabled: true,
      },
      {
        id: 'remoteok-creative',
        name: 'RemoteOK Creative / Video / AI Jobs',
        type: 'remoteok',
        url: 'https://remoteok.com/api?tag=design',
        region: 'international',
        enabled: true,
      },
      {
        id: 'ponisha-public',
        name: 'Ponisha (Public Feed / RSS)',
        type: 'html-links',
        url: 'https://ponisha.ir/search/projects/filter-categories-video-animation',
        region: 'iran',
        enabled: true,
      },
      {
        id: 'karlancer-public',
        name: 'Karlancer (Public Projects)',
        type: 'html-links',
        url: 'https://www.karlancer.com/projects',
        region: 'iran',
        enabled: true,
      },
    ],
    telegramWatchChannels: [],
    leads: [],
    outreach: [],
    channels: [],
    activityLog: [],
  };
}

let writeQueue = Promise.resolve();

async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
  await fs.mkdir(path.join(UPLOADS_DIR, 'media'), { recursive: true });
  await fs.mkdir(path.join(UPLOADS_DIR, 'thumbs'), { recursive: true });
  await fs.mkdir(path.join(UPLOADS_DIR, 'subtitles'), { recursive: true });
}

export async function loadDb() {
  await ensureDirs();
  try {
    const raw = await fs.readFile(DB_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const initial = createDefaultDb();
      await saveDb(initial);
      return initial;
    }
    throw err;
  }
}

export async function saveDb(db) {
  await ensureDirs();
  writeQueue = writeQueue.then(async () => {
    const tmp = `${DB_PATH}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(db, null, 2), 'utf8');
    await fs.rename(tmp, DB_PATH);
  });
  return writeQueue;
}

export async function updateDb(mutator) {
  const db = await loadDb();
  const result = await mutator(db);
  await saveDb(db);
  return result ?? db;
}

export async function loadSecrets() {
  await ensureDirs();
  let fileSecrets = {};
  try {
    const raw = await fs.readFile(SECRETS_PATH, 'utf8');
    fileSecrets = JSON.parse(raw);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return {
    geminiApiKey: fileSecrets.geminiApiKey || process.env.GEMINI_API_KEY || '',
    geminiModel: fileSecrets.geminiModel || process.env.GEMINI_MODEL || 'gemini-3-flash-preview',
    telegramApiId: fileSecrets.telegramApiId || process.env.TELEGRAM_API_ID || '',
    telegramApiHash: fileSecrets.telegramApiHash || process.env.TELEGRAM_API_HASH || '',
    telegramSession: fileSecrets.telegramSession || process.env.TELEGRAM_SESSION || '',
    telegramBotToken: fileSecrets.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN || '',
    telegramBotUsername: fileSecrets.telegramBotUsername || '',
    adminPin: fileSecrets.adminPin || process.env.ADMIN_PIN || '',
    smtpHost: fileSecrets.smtpHost || process.env.SMTP_HOST || '',
    smtpPort: fileSecrets.smtpPort || process.env.SMTP_PORT || '',
    smtpSecure: fileSecrets.smtpSecure ?? process.env.SMTP_SECURE ?? '',
    smtpUser: fileSecrets.smtpUser || process.env.SMTP_USER || '',
    smtpPass: fileSecrets.smtpPass || process.env.SMTP_PASS || '',
    emailFromName: fileSecrets.emailFromName || process.env.EMAIL_FROM_NAME || '',
  };
}

export async function saveSecrets(patch) {
  await ensureDirs();
  const current = await loadSecrets();
  const next = { ...current, ...patch };
  const tmp = `${SECRETS_PATH}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), 'utf8');
  await fs.rename(tmp, SECRETS_PATH);
  return next;
}

export function newId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

export function logActivity(db, kind, message, meta = {}) {
  db.activityLog = db.activityLog || [];
  db.activityLog.unshift({
    id: newId('act'),
    kind,
    message,
    meta,
    at: new Date().toISOString(),
  });
  if (db.activityLog.length > 100) {
    db.activityLog.length = 100;
  }
}
