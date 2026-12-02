import fs from 'node:fs/promises';
import path from 'node:path';
import { CATEGORIES, loadSecrets } from './store.js';

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Circuit breaker to avoid hammering Gemini when free-tier quota (429) is hit
let quotaCooldownUntil = 0;

export function getGeminiQuotaStatus() {
  const remainingMs = Math.max(0, quotaCooldownUntil - Date.now());
  return { inCooldown: remainingMs > 0, remainingSec: Math.ceil(remainingMs / 1000) };
}

async function callGemini({ parts, responseMimeType = 'application/json', temperature = 0.4 }) {
  if (Date.now() < quotaCooldownUntil) {
    throw new Error('GEMINI_QUOTA_COOLDOWN');
  }
  const secrets = await loadSecrets();
  if (!secrets.geminiApiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  const model = secrets.geminiModel || 'gemini-3-flash-preview';
  const url = `${GEMINI_BASE}/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(secrets.geminiApiKey)}`;

  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature,
      ...(responseMimeType ? { responseMimeType } : {}),
    },
  };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 429 || /RESOURCE_EXHAUSTED|quota/i.test(errText)) {
      quotaCooldownUntil = Date.now() + 15 * 60 * 1000;
    }
    throw new Error(`Gemini API ${res.status}: ${errText.slice(0, 400)}`);
  }

  quotaCooldownUntil = 0;

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('\n').trim();
  if (!text) {
    throw new Error('Gemini returned an empty response');
  }
  return text;
}

function parseJsonSafe(text) {
  const cleaned = text.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  return JSON.parse(cleaned);
}

function guessMimeFromPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.mp3': 'audio/mp3',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

export async function categorizePortfolioItem({ filePath, filename, notes = '', mediaType = 'video', categories = CATEGORIES }) {
  const secrets = await loadSecrets();
  if (!secrets.geminiApiKey) {
    return fallbackCategorize({ filename, notes, mediaType, categories });
  }

  const parts = [];
  if (filePath) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.size <= 15 * 1024 * 1024) {
        const buf = await fs.readFile(filePath);
        parts.push({
          inlineData: {
            mimeType: guessMimeFromPath(filePath),
            data: buf.toString('base64'),
          },
        });
      }
    } catch {
      // Proceed with text metadata if image/thumb isn't readable
    }
  }

  parts.push({
    text: `You are an elite creative director for "LiAla Studio", an international AI Video, Animation, and Poster Studio.
Analyze this portfolio asset and return STRICT JSON only with keys:
- "title": catchy, client-ready English project title (4-8 words)
- "category": MUST be exactly one of: ${JSON.stringify(categories)}
- "description": 2 crisp, captivating English sentences highlighting visual craft, AI cinematography/art direction, and brand impact for international clients
- "tags": array of 3-5 short English tags
- "suggestedRateUsd": integer estimated project price in USD

CRITICAL PRIVACY RULE:
- NEVER mention who ordered or commissioned this work, any client/brand name from the notes/caption, or where it was forwarded/sourced from. Present it purely as an original LiAla Studio creative showcase.

Context:
- Filename: ${filename}
- Media type: ${mediaType}
- Creator notes (may contain Persian/English hints): ${notes || 'None'}`,
  });

  try {
    const raw = await callGemini({ parts, responseMimeType: 'application/json', temperature: 0.35 });
    const parsed = parseJsonSafe(raw);
    if (!categories.includes(parsed.category)) {
      parsed.category = categories[0];
    }
    return parsed;
  } catch {
    return fallbackCategorize({ filename, notes, mediaType, categories });
  }
}

function fallbackCategorize({ filename, notes, mediaType, categories }) {
  const text = `${filename} ${notes}`.toLowerCase();
  let category = categories[0];
  if (mediaType === 'image' || /poster|flyer|cover|banner|key.?visual|thumbnail/.test(text)) {
    category = 'AI Posters & Key Visuals';
  } else if (/anim|3d|anime|cartoon|stylized|motion|pixar|character/.test(text)) {
    category = 'AI Animation';
  } else if (/reel|tiktok|shorts|social|campaign|carousel/.test(text)) {
    category = 'Social Content Campaigns';
  }

  const cleanName = path.basename(filename || 'AI Creative Showcase', path.extname(filename || ''))
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

  return {
    title: cleanName || 'AI Studio Showcase',
    category,
    description: notes
      ? `${notes.trim()} Produced with our custom AI creative workflow for high-retention international campaigns.`
      : `Studio-grade ${category.toLowerCase()} piece crafted for global commercial and brand storytelling.`,
    tags: [category.split(' ')[1] || 'AI', 'Commercial', mediaType === 'image' ? '4K Visual' : 'AI Film'],
    suggestedRateUsd: mediaType === 'image' ? 85 : 280,
    offlineFallback: true,
  };
}

export async function generateSrtSubtitles({ audioPath, targetLanguage = 'English', durationSec = 30 }) {
  const secrets = await loadSecrets();
  if (!secrets.geminiApiKey) {
    throw new Error('Gemini API key is required for automatic audio transcription & SRT generation. Add GEMINI_API_KEY in Settings.');
  }

  const buf = await fs.readFile(audioPath);
  const prompt = `Listen to the attached audio track (duration approx ${durationSec}s).
Transcribe and translate (if needed) ALL spoken dialogue/narration into natural, punchy ${targetLanguage} subtitles.
Return ONLY valid SRT subtitle format (no markdown fences, no commentary).
Keep each cue concise (max 2 lines, ~42 chars per line) and ensure timestamps match the spoken audio accurately in HH:MM:SS,mmm --> HH:MM:SS,mmm format.`;

  const raw = await callGemini({
    parts: [
      {
        inlineData: {
          mimeType: guessMimeFromPath(audioPath),
          data: buf.toString('base64'),
        },
      },
      { text: prompt },
    ],
    responseMimeType: 'text/plain',
    temperature: 0.2,
  });

  return raw.replace(/^```(?:srt)?\s*/i, '').replace(/```$/i, '').trim();
}

export async function scoreLeadWithAi({ lead, profile }) {
  const secrets = await loadSecrets();
  if (!secrets.geminiApiKey) {
    return fallbackScoreLead(lead);
  }

  const prompt = `Evaluate this freelance/project lead for an international AI Creative Studio offering:
${profile.pricing.services.map((s) => `- ${s.name} (from $${s.basePrice})`).join('\n')}

Lead:
- Source: ${lead.sourceName} (${lead.region})
- Title: ${lead.title}
- Budget text: ${lead.budget || 'Not specified'}
- Description: ${(lead.description || '').slice(0, 1500)}

Return STRICT JSON:
{
  "score": integer 0..100 (fit for AI video, AI animation, AI posters, or creative content),
  "matchedServiceId": one of ["ai-real-video","ai-animation","ai-poster","content-retainer"],
  "summary": "1-sentence English summary of what the client needs",
  "recommendedPriceUsd": integer,
  "canDeliverRemotelyFromIran": boolean (true unless requires on-site physical presence or restricted US-only tax/platform W2)
}`;

  try {
    const raw = await callGemini({ parts: [{ text: prompt }], responseMimeType: 'application/json', temperature: 0.2 });
    return parseJsonSafe(raw);
  } catch {
    return fallbackScoreLead(lead);
  }
}

export function fallbackScoreLead(lead) {
  const text = `${lead.title} ${lead.description || ''}`.toLowerCase();
  let score = 35;
  let matchedServiceId = 'ai-real-video';

  if (/\b(ai video|sora|runway|kling|veo|pika|commercial|ugc|promo|product video)\b/i.test(text)) {
    score += 35;
    matchedServiceId = 'ai-real-video';
  }
  if (/\b(animation|animated|3d|anime|motion|character|explainer)\b/i.test(text)) {
    score += 30;
    matchedServiceId = 'ai-animation';
  }
  if (/\b(poster|key visual|flyer|cover art|album cover|thumbnail|banner|ad creative)\b/i.test(text)) {
    score += 30;
    matchedServiceId = 'ai-poster';
  }
  if (/\b(retainer|monthly|reels|tiktok|shorts|content creator|social media)\b/i.test(text)) {
    score += 20;
    matchedServiceId = 'content-retainer';
  }
  if (/\b(on-site|onsite|w2|us citizen|local studio shoot)\b/i.test(text)) {
    score -= 25;
  }

  score = Math.max(5, Math.min(98, score));
  const priceMap = {
    'ai-real-video': 280,
    'ai-animation': 350,
    'ai-poster': 120,
    'content-retainer': 1450,
  };

  return {
    score,
    matchedServiceId,
    summary: lead.title,
    recommendedPriceUsd: priceMap[matchedServiceId],
    canDeliverRemotelyFromIran: !/\b(w2|us citizen only|on-site)\b/i.test(text),
  };
}

export async function generateOutreach({ lead, profile, portfolioItems = [], quoteEstimate, channel = 'Direct Message / Proposal' }) {
  const secrets = await loadSecrets();
  const topPortfolio = portfolioItems
    .filter((p) => !p.isDemo || portfolioItems.every((x) => x.isDemo))
    .slice(0, 3)
    .map((p) => `- ${p.title} (${p.category})`)
    .join('\n');

  if (!secrets.geminiApiKey) {
    return fallbackOutreach({ lead, profile, quoteEstimate, channel });
  }

  const prompt = `Write a sharp, personalized, high-converting English ${channel} to win this project.
Rules:
- Sound like a senior international AI Creative Director (confident, concise, zero fluff, no robotic "I hope this email finds you well").
- Reference the client's specific project goal directly.
- Mention relevant capabilities & estimated quote ($${quoteEstimate?.totalUsd || lead.recommendedPriceUsd || 280} USD, turnaround ${quoteEstimate?.turnaroundDays || 3} days).
- Do NOT include any bank account, wallet address, or specific payment account details yet (if asked about payment, simply note flexible international payment terms will be shared upon project confirmation).
- Include a clear low-friction CTA (e.g., "Reply with your product link/script and I'll send a tailored 5-second visual concept test today").
- Return STRICT JSON: { "subject": "...", "body": "...", "followUp48h": "..." }

Studio: ${profile.name} — ${profile.tagline}
Contact: ${profile.contactEmail || ''} ${profile.telegramHandle || ''}
Portfolio highlights:
${topPortfolio || '- Photorealistic AI Commercials & Brand Animations'}

Client Lead:
- Title: ${lead.title}
- Platform/Source: ${lead.sourceName}
- Details: ${(lead.description || '').slice(0, 1800)}`;

  try {
    const raw = await callGemini({ parts: [{ text: prompt }], responseMimeType: 'application/json', temperature: 0.55 });
    return parseJsonSafe(raw);
  } catch {
    return fallbackOutreach({ lead, profile, quoteEstimate, channel });
  }
}

function fallbackOutreach({ lead, profile, quoteEstimate, channel }) {
  const price = quoteEstimate?.totalUsd || lead.recommendedPriceUsd || 280;
  const days = quoteEstimate?.turnaroundDays || 3;
  return {
    subject: `Concept & Quote for: ${lead.title}`,
    body: `Hi there,

I saw your brief for "${lead.title}" and would love to produce this for you.

At ${profile.name}, we specialize in photorealistic AI commercials, stylized AI animation, and high-converting campaign visuals — delivering agency-grade quality in ${days} days without traditional studio overhead.

Estimated investment: ~$${price} USD (flexible international payment terms shared upon confirmation).

If you share your reference style or product link, I can send over relevant samples and a quick visual direction outline today.

Best,
${profile.name}
${profile.telegramHandle ? `Telegram: ${profile.telegramHandle}` : ''}`.trim(),
    followUp48h: `Quick follow-up on "${lead.title}" — happy to put together a short custom concept frame so you can see the visual direction before committing. Let me know if you're still looking!`,
    channel,
    offlineFallback: true,
  };
}
