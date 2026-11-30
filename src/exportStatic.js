import fs from 'node:fs/promises';
import path from 'node:path';
import { loadDb, ROOT_DIR, UPLOADS_DIR } from './store.js';

const DOCS_DIR = path.join(ROOT_DIR, 'docs');
const PUBLIC_INDEX = path.join(ROOT_DIR, 'public', 'index.html');

export async function exportStaticSite() {
  const db = await loadDb();
  const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
  const realItems = (db.portfolio || []).filter((i) => i.profileId === profile.id && !i.isDemo);
  const items = realItems.length ? realItems : (db.portfolio || []).filter((i) => i.profileId === profile.id);

  await fs.rm(DOCS_DIR, { recursive: true, force: true });
  await fs.mkdir(DOCS_DIR, { recursive: true });
  await fs.mkdir(path.join(DOCS_DIR, 'uploads'), { recursive: true });

  // Copy only media/thumbs/subtitles referenced by exported items (keep repo lightweight!)
  const usedPaths = new Set();
  for (const item of items) {
    for (const u of [item.mediaUrl, item.thumbnailUrl, item.vttUrl, item.burnedVideoUrl]) {
      if (u && u.startsWith('/uploads/')) {
        usedPaths.add(u.replace(/^\/uploads\//, ''));
      }
    }
  }

  for (const rel of usedPaths) {
    const src = path.join(UPLOADS_DIR, rel);
    const dest = path.join(DOCS_DIR, 'uploads', rel);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(src, dest);
    } catch {
      // ignore missing optional asset
    }
  }

  const staticPortfolio = items.map((item) => ({
    id: item.id,
    title: item.title,
    category: item.category,
    description: item.description,
    tags: item.tags || [],
    mediaType: item.mediaType,
    mediaUrl: item.mediaUrl ? item.mediaUrl.replace(/^\//, './') : '',
    thumbnailUrl: item.thumbnailUrl ? item.thumbnailUrl.replace(/^\//, './') : '',
    vttUrl: item.vttUrl ? item.vttUrl.replace(/^\//, './') : '',
    burnedVideoUrl: item.burnedVideoUrl ? item.burnedVideoUrl.replace(/^\//, './') : '',
    durationSec: item.durationSec || 0,
    isDemo: Boolean(item.isDemo),
  }));

  const showcase = {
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
      pricing: {
        ...profile.pricing,
        acceptedMethods: ['Flexible International Payment (Confirmed Upon Project Kickoff)'],
      },
    },
    portfolio: staticPortfolio,
    exportedAt: new Date().toISOString(),
  };

  await fs.writeFile(path.join(DOCS_DIR, 'showcase.json'), JSON.stringify(showcase, null, 2), 'utf8');

  let html = await fs.readFile(PUBLIC_INDEX, 'utf8');
  // Hide local Studio OS admin button in public static export
  html = html.replace('<a class="btn btn-ghost" href="/admin.html" style="padding:7px 14px;font-size:0.84rem">Studio OS</a>', '');
  await fs.writeFile(path.join(DOCS_DIR, 'index.html'), html, 'utf8');
  await fs.writeFile(path.join(DOCS_DIR, '.nojekyll'), '', 'utf8');
  await fs.copyFile(path.join(ROOT_DIR, 'public', 'logo-liala.jpg'), path.join(DOCS_DIR, 'logo-liala.jpg')).catch(() => {});

  return { docsDir: DOCS_DIR, exportedItems: staticPortfolio.length };
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]).endsWith('exportStatic.js');
if (isDirect) {
  const res = await exportStaticSite();
  console.log('Static site exported:', res);
}
