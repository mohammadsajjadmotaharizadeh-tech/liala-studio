# Sajjad AI Marketing OS (Phase 1 & Phase 2 Ready)

An automated, self-hosted personal marketing and client acquisition platform built for **Phase 1: International AI Video, AI Animation & AI Poster Production** (with built-in profile switching for **Phase 2: Accounting Software**).

## Features Implemented
- **International English Portfolio & Quote Site** (`http://localhost:3456/`):
  - Categorized showcase (`AI Realistic Video`, `AI Animation`, `AI Posters & Key Visuals`, `Social Content Campaigns`).
  - Built-in HTML5 subtitle playback (`.vtt`/`.srt`) and burned-subtitle MP4 support.
  - Interactive live pricing calculator (`USD`, `USDT`, `EUR`) and project brief intake form.
- **Command Center Dashboard** (`http://localhost:3456/admin.html`):
  - **Portfolio & Subtitle Studio**: Upload videos/images, auto-categorize & generate English sales copy with Gemini Vision, auto-transcribe/translate audio to `.srt`/`.vtt`, and burn hard subtitles into MP4 via local `FFmpeg`.
  - **Telegram Userbot & Channel Manager (GramJS)**: Authenticate with your Telegram `API_ID` + `API_HASH` + phone OTP, automatically **create your Telegram channel**, publish categorized portfolio pieces, monitor Telegram project channels, and send approved outreach messages.
  - **Global & Domestic Project Radar**: Scans accessible remote boards (Reddit `r/forhire`, `r/DesignJobs`, `r/HungryArtists`, Remotive, RemoteOK), Iranian public project feeds (Ponisha/Karlancer public pages), custom RSS feeds, and watched Telegram channels, scoring each lead 0–100.
  - **Pricing & Outreach Approval Queue**: Generates tailored English proposals + 48h follow-ups for every lead, ready to edit, copy, or send via Telegram with one click.

## Quick Start
```bash
npm install
npm test
npm start
```
Then open:
- Public Portfolio: `http://localhost:3456/`
- Command Center: `http://localhost:3456/admin.html`
