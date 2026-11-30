process.env.DISABLE_AUTOPILOT = 'true';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';

import { calculateQuote } from '../src/pricing.js';
import { srtToVtt, checkFfmpeg } from '../src/ffmpeg.js';
import { fallbackScoreLead } from '../src/gemini.js';
import { DATA_DIR, loadDb } from '../src/store.js';
import { createApp } from '../src/server.js';

test('pricing calculator computes video duration, poster bundles, and rush multiplier', async () => {
  const db = await loadDb();
  const profile = db.profiles[0];

  const vid30 = calculateQuote({ profile, serviceId: 'ai-real-video', durationSec: 30, addonIds: [] });
  assert.equal(vid30.totalUsd, 370); // 250 base (15s) + 120 extra 15s

  const poster4 = calculateQuote({ profile, serviceId: 'ai-poster', quantity: 4, addonIds: ['rush-48h'] });
  assert.equal(poster4.baseUsd, 220);
  assert.equal(poster4.totalUsd, Math.round(220 * 1.35));
  assert.equal(poster4.turnaroundDays, 1);

  const eur = calculateQuote({ profile, serviceId: 'ai-animation', durationSec: 15, currency: 'EUR' });
  assert.equal(eur.currency, 'EUR');
  assert.ok(eur.formattedTotal.startsWith('€'));
});

test('ffmpeg binary check and SRT to VTT conversion work cleanly', async () => {
  const ff = await checkFfmpeg();
  assert.equal(ff.available, true);

  const srt = '1\n00:00:00,000 --> 00:00:02,500\nNext-gen AI commercial.\n';
  const vtt = srtToVtt(srt);
  assert.match(vtt, /^WEBVTT/);
  assert.match(vtt, /00:00:00\.000 --> 00:00:02\.500/);
});

test('fallback lead scorer ranks AI video/animation/poster briefs higher than unrelated posts', () => {
  const strong = fallbackScoreLead({
    title: '[Hiring] Need 30s AI video commercial and poster ad',
    description: 'Looking for Runway/Kling AI commercial producer for product launch',
  });
  const weak = fallbackScoreLead({
    title: 'Need on-site US citizen warehouse manager (W2)',
    description: 'Local shift work only',
  });
  assert.ok(strong.score >= 70);
  assert.ok(weak.score < strong.score);
  assert.equal(weak.canDeliverRemotelyFromIran, false);
});

test('Express HTTP API serves showcase, calculates quote, and handles admin state', async () => {
  const dbPath = path.join(DATA_DIR, 'db.json');
  const prevDb = await fs.readFile(dbPath, 'utf8').catch(() => null);

  const app = await createApp();
  const server = app.listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const showcaseRes = await fetch(`${base}/api/public/showcase`);
    assert.equal(showcaseRes.status, 200);
    const showcase = await showcaseRes.json();
    assert.equal(showcase.profile.phase, 1);
    assert.ok(showcase.portfolio.length >= 3);

    const quoteRes = await fetch(`${base}/api/public/quote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceId: 'ai-real-video', durationSec: 45, currency: 'USDT' }),
    });
    assert.equal(quoteRes.status, 200);
    const quote = await quoteRes.json();
    assert.equal(quote.totalUsd, 490);
    assert.equal(quote.formattedTotal, '490 USDT');

    const adminRes = await fetch(`${base}/api/admin/state`);
    assert.equal(adminRes.status, 200);
    const adminState = await adminRes.json();
    assert.equal(adminState.system.ffmpeg.available, true);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Instant Quote/);
  } finally {
    await new Promise((r) => server.close(r));
    if (prevDb !== null) {
      await fs.writeFile(dbPath, prevDb, 'utf8');
    }
  }
});
