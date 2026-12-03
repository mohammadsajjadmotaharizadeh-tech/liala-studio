import { loadDb, updateDb, newId, logActivity } from './store.js';
import { fallbackScoreLead, scoreLeadWithAi } from './gemini.js';
import { telegramManager } from './telegramUserbot.js';
import { notifyOwnerViaBot, pollBotUpdates } from './telegramBot.js';

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  Accept: 'application/json, text/html, application/xml;q=0.9, */*;q=0.8',
};

const RELEVANT_KEYWORDS = /(video|animation|animated|poster|key visual|flyer|ai video|ai art|generative|commercial|ugc|reels|tiktok|shorts|motion|3d|thumbnail|ad creative|creative director|graphic|multimedia|filmmaker|تیزر|انیمیشن|پوستر|تدوین|ادیت|موشن|کلیپ|گرافیک|هوش مصنوعی)/i;
const EXCLUDE_TITLE_KEYWORDS = /\b(software developer|full-stack|rails|devops|backend|frontend|customer service|service desk|account director|office assistant|warehouse|nurse|accounting|wordpress|php|qa engineer)\b/i;

async function fetchWithTimeout(url, timeoutMs = 12000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { headers: HEADERS, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchRedditSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const posts = data?.data?.children || [];
  return posts
    .map((p) => p.data)
    .filter((p) => p && !p.stickied)
    .map((p) => ({
      externalId: `reddit_${p.id}`,
      sourceId: source.id,
      sourceName: source.name,
      region: source.region || 'international',
      title: p.title || 'Untitled Reddit Post',
      description: (p.selftext || '').slice(0, 2000),
      url: `https://www.reddit.com${p.permalink}`,
      budget: extractBudget(`${p.title} ${p.selftext || ''}`),
      postedAt: p.created_utc ? new Date(p.created_utc * 1000).toISOString() : new Date().toISOString(),
    }));
}

async function fetchRemotiveSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const jobs = data?.jobs || [];
  return jobs
    .filter((j) => !EXCLUDE_TITLE_KEYWORDS.test(j.title || '') && RELEVANT_KEYWORDS.test(`${j.title} ${(j.tags || []).join(' ')}`))
    .slice(0, 20)
    .map((j) => ({
      externalId: `remotive_${j.id}`,
      sourceId: source.id,
      sourceName: source.name,
      region: 'international',
      title: `${j.title} — ${j.company_name}`,
      description: stripHtml(j.description || '').slice(0, 1800),
      url: j.url,
      budget: j.salary || '',
      postedAt: j.publication_date || new Date().toISOString(),
    }));
}

async function fetchRemoteOkSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const jobs = Array.isArray(data) ? data.slice(1) : [];
  return jobs
    .filter((j) => !EXCLUDE_TITLE_KEYWORDS.test(j.position || '') && RELEVANT_KEYWORDS.test(`${j.position || ''} ${(j.tags || []).join(' ')}`))
    .slice(0, 20)
    .map((j) => ({
      externalId: `remoteok_${j.id}`,
      sourceId: source.id,
      sourceName: source.name,
      region: 'international',
      title: `${j.position || 'Creative Role'} — ${j.company || 'Remote'}`,
      description: stripHtml(j.description || '').slice(0, 1800),
      url: j.url || `https://remoteok.com/remote-jobs/${j.id}`,
      budget: j.salary_min ? `$${j.salary_min}-$${j.salary_max || j.salary_min}` : '',
      postedAt: j.date || new Date().toISOString(),
    }));
}

async function fetchJobicySource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const jobs = data?.jobs || [];
  return jobs
    .filter((j) => !EXCLUDE_TITLE_KEYWORDS.test(j.jobTitle || '') && RELEVANT_KEYWORDS.test(`${j.jobTitle || ''} ${j.jobExcerpt || ''}`))
    .slice(0, 20)
    .map((j) => ({
      externalId: `jobicy_${j.id}`,
      sourceId: source.id,
      sourceName: source.name,
      region: 'international',
      title: `${j.jobTitle} — ${j.companyName || 'Remote'}`,
      description: stripHtml(j.jobExcerpt || j.jobDescription || '').slice(0, 1800),
      url: j.url,
      budget: j.annualSalaryMin ? `$${j.annualSalaryMin}-$${j.annualSalaryMax || j.annualSalaryMin}` : '',
      postedAt: j.pubDate || new Date().toISOString(),
    }));
}

async function fetchRssSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const xml = await res.text();
  const items = [];
  const itemMatches = xml.matchAll(/<item>([\s\S]*?)<\/item>/gi);
  for (const m of itemMatches) {
    const block = m[1];
    const title = decodeEntities(extractTag(block, 'title'));
    const link = decodeEntities(extractTag(block, 'link'));
    const desc = stripHtml(decodeEntities(extractTag(block, 'description')));
    if (!title || !link) continue;
    items.push({
      externalId: `rss_${Buffer.from(link).toString('base64').slice(0, 24)}`,
      sourceId: source.id,
      sourceName: source.name,
      region: source.region || 'international',
      title,
      description: desc.slice(0, 1800),
      url: link,
      budget: extractBudget(`${title} ${desc}`),
      postedAt: new Date().toISOString(),
    });
  }
  return items.slice(0, 25);
}

async function fetchHtmlLinksSource(source) {
  const res = await fetchWithTimeout(source.url);
  if (!res.ok) throw new Error(`HTTP ${res.status} (site may require browser/auth)`);
  const html = await res.text();
  if (/cf-browser-verification|captcha|just a moment/i.test(html)) {
    throw new Error('Protected by anti-bot challenge; open directly in browser or use RSS/Telegram feed.');
  }

  const baseOrigin = new URL(source.url).origin;
  const items = [];
  const seen = new Set();
  const linkRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  for (const m of html.matchAll(linkRegex)) {
    const href = m[1];
    const text = stripHtml(decodeEntities(m[2])).replace(/\s+/g, ' ').trim();
    if (!text || text.length < 15 || text.length > 140) continue;
    if (!/(project|job|پروژه|استخدام|video|animation|poster|design|تیزر|انیمیشن|پوستر|طراحی|هوش)/i.test(`${href} ${text}`)) {
      continue;
    }
    let fullUrl;
    try {
      fullUrl = new URL(href, baseOrigin).toString();
    } catch {
      continue;
    }
    if (seen.has(fullUrl)) continue;
    seen.add(fullUrl);
    items.push({
      externalId: `web_${Buffer.from(fullUrl).toString('base64').slice(0, 24)}`,
      sourceId: source.id,
      sourceName: source.name,
      region: source.region || 'iran',
      title: text,
      description: `Discovered on ${source.name}. Click link to review full project brief.`,
      url: fullUrl,
      budget: extractBudget(text),
      postedAt: new Date().toISOString(),
    });
    if (items.length >= 15) break;
  }

  return items;
}

async function fetchTelegramWebSource(source) {
  const res = await fetchWithTimeout(source.url, 15000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const blocks = html.split(/class="tgme_widget_message_wrap/i).slice(1);
  const items = [];

  for (const block of blocks.slice(-25)) {
    const postMatch = block.match(/data-post="([^"]+)"/i);
    const textMatch = block.match(/class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const timeMatch = block.match(/datetime="([^"]+)"/i);
    if (!postMatch || !textMatch) continue;

    const postSlug = postMatch[1];
    const cleanText = stripHtml(decodeEntities(textMatch[1].replace(/<br\s*\/?>/gi, '\n')));
    if (cleanText.length < 25) continue;

    const isRelevant =
      RELEVANT_KEYWORDS.test(cleanText) &&
      /(پروژه|استخدام|نیازمند|سفارش|همکاری|فریلنس|hiring|looking for|freelance|budget|rights|remote|contract|editor|designer|animator)/i.test(cleanText);
    if (!isRelevant) continue;

    const firstLine = cleanText.split(/\r?\n/)[0].trim().slice(0, 95);
    items.push({
      externalId: `tgweb_${postSlug.replace(/[^a-zA-Z0-9_]/g, '_')}`,
      sourceId: source.id,
      sourceName: source.name,
      region: source.region || 'iran',
      title: firstLine || `Telegram Project (${postSlug})`,
      description: cleanText.slice(0, 1800),
      url: `https://t.me/${postSlug}`,
      budget: extractBudget(cleanText),
      postedAt: timeMatch ? timeMatch[1] : new Date().toISOString(),
    });
  }

  return items;
}

async function fetchYtCareersSource(source) {
  const res = await fetchWithTimeout(source.url || 'https://yt.careers/', 15000);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = await res.text();
  const jobPaths = [...new Set(html.match(/\/youtube-jobs\/\d+/g) || [])].slice(0, 12);
  const items = [];

  for (const jp of jobPaths) {
    try {
      const fullUrl = `https://yt.careers${jp}`;
      const jr = await fetchWithTimeout(fullUrl, 10000);
      if (!jr.ok) continue;
      const jh = await jr.text();
      const rawTitle = jh.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '';
      const title = decodeEntities(stripHtml(rawTitle)).trim();
      if (!title) continue;
      if (EXCLUDE_TITLE_KEYWORDS.test(title)) continue;

      const cleanText = decodeEntities(
        stripHtml(
          jh
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        )
      );
      const emails = [...new Set(`${jh}\n${cleanText}`.match(/[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}/g) || [])].filter(
        (e) => !/yt\.careers|noreply|example\.com|sentry|\.png|\.jpg|\.webp/i.test(e)
      );
      const emailNote = emails.length ? `\nApply Email: ${emails[0]}` : '';
      const h1Idx = cleanText.indexOf(title.slice(0, 20));
      const trimmedText = h1Idx >= 0 ? cleanText.slice(h1Idx) : cleanText;

      items.push({
        externalId: `ytcareers_${jp.replace(/\D/g, '')}`,
        sourceId: source.id,
        sourceName: source.name,
        region: 'international',
        title,
        description: `${trimmedText.slice(0, 1400)}${emailNote}`.slice(0, 1800),
        url: fullUrl,
        budget: extractBudget(cleanText),
        postedAt: new Date().toISOString(),
      });
    } catch {
      // skip single job fetch error
    }
  }

  return items;
}

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>|<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return (m?.[1] || m?.[2] || '').trim();
}

function stripHtml(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractBudget(text) {
  const m = String(text || '').match(/(\$[\d,]+(?:\s*-\s*\$?[\d,]+)?|\d+\s*(?:USD|USDT|EUR|تومان|میلیون))/i);
  return m ? m[0] : '';
}

export async function runProjectRadar({ useAiScoring = true } = {}) {
  const db = await loadDb();
  const profile = db.profiles.find((p) => p.id === db.activeProfileId) || db.profiles[0];
  const enabledSources = (db.radarSources || []).filter((s) => s.enabled);

  const rawLeads = [];
  const sourceResults = [];

  for (const source of enabledSources) {
    try {
      let items = [];
      if (source.type === 'reddit') items = await fetchRedditSource(source);
      else if (source.type === 'remotive') items = await fetchRemotiveSource(source);
      else if (source.type === 'remoteok') items = await fetchRemoteOkSource(source);
      else if (source.type === 'jobicy') items = await fetchJobicySource(source);
      else if (source.type === 'rss') items = await fetchRssSource(source);
      else if (source.type === 'html-links') items = await fetchHtmlLinksSource(source);
      else if (source.type === 'telegram-web') items = await fetchTelegramWebSource(source);
      else if (source.type === 'ytcareers') items = await fetchYtCareersSource(source);

      rawLeads.push(...items);
      sourceResults.push({ id: source.id, name: source.name, ok: true, found: items.length });
    } catch (err) {
      sourceResults.push({ id: source.id, name: source.name, ok: false, error: err.message });
    }
  }

  // Also scan Telegram watch channels if Userbot is connected
  if (telegramManager.getStatus().connected && (db.telegramWatchChannels || []).length > 0) {
    const tgItems = await telegramManager.scanWatchChannels(db.telegramWatchChannels, 20);
    for (const item of tgItems) {
      if (item._error) {
        sourceResults.push({ id: item.sourceName, name: `Telegram ${item.sourceName}`, ok: false, error: item.error });
      } else {
        rawLeads.push(item);
      }
    }
  }

  const existingIds = new Set((db.leads || []).map((l) => l.externalId || l.url));
  const freshLeads = rawLeads.filter((l) => !existingIds.has(l.externalId) && !existingIds.has(l.url));

  // Score top candidates conservatively (AI only for top 2 high-fit candidates if enabled)
  const scoredLeads = [];
  let aiBudgetUsed = 0;

  for (const lead of freshLeads) {
    const quick = fallbackScoreLead(lead);
    let ai = quick;
    if (useAiScoring && quick.score >= 60 && aiBudgetUsed < 2) {
      aiBudgetUsed += 1;
      ai = await scoreLeadWithAi({ lead, profile });
    }
    scoredLeads.push({
      id: newId('lead'),
      profileId: profile.id,
      status: 'new', // new | quoted | contacted | won | archived
      ...lead,
      score: ai.score ?? quick.score,
      matchedServiceId: ai.matchedServiceId || quick.matchedServiceId,
      aiSummary: ai.summary || lead.title,
      recommendedPriceUsd: ai.recommendedPriceUsd || quick.recommendedPriceUsd,
      canDeliverRemotelyFromIran: ai.canDeliverRemotelyFromIran ?? true,
      discoveredAt: new Date().toISOString(),
    });
  }

  scoredLeads.sort((a, b) => b.score - a.score);

  await updateDb((mutDb) => {
    mutDb.leads = [...scoredLeads, ...(mutDb.leads || [])].slice(0, 250);
    logActivity(
      mutDb,
      'radar',
      `Radar scan complete: ${scoredLeads.length} new leads discovered across ${sourceResults.filter((s) => s.ok).length} active sources.`
    );
  });

  // Notify owner on Telegram phone for high-fit leads (score >= 60)
  const hotLeads = scoredLeads.filter((l) => l.score >= 60).slice(0, 5);
  if (hotLeads.length > 0) {
    try {
      await pollBotUpdates().catch(() => {});
      const lines = hotLeads.map(
        (l, idx) =>
          `${idx + 1}. [${l.score}% Fit] ${l.title}\n   Source: ${l.sourceName} | Est: $${l.recommendedPriceUsd || 280}\n   ${l.url || ''}`
      );
      await notifyOwnerViaBot(`🔥 ${hotLeads.length} New High-Fit Projects Found:\n\n${lines.join('\n\n')}`);
    } catch {
      // non-fatal if phone chat not yet linked
    }
  }

  return {
    added: scoredLeads.length,
    duplicatesSkipped: rawLeads.length - freshLeads.length,
    sourceResults,
    topNewLeads: scoredLeads.slice(0, 10),
  };
}
