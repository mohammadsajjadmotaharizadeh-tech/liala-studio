import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export async function checkFfmpeg() {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
    const firstLine = stdout.split(/\r?\n/)[0] || 'ffmpeg available';
    return { available: true, version: firstLine };
  } catch (err) {
    return { available: false, error: err.message };
  }
}

function parseRatio(ratioStr) {
  if (!ratioStr || !String(ratioStr).includes(':')) return 1;
  const [a, b] = String(ratioStr).split(':').map(Number);
  return a > 0 && b > 0 ? a / b : 1;
}

export async function probeMedia(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        filePath,
      ],
      { timeout: 15000 }
    );
    const parsed = JSON.parse(stdout);
    const videoStream = parsed.streams?.find((s) => s.codec_type === 'video');
    const audioStream = parsed.streams?.find((s) => s.codec_type === 'audio');

    const codedW = videoStream?.width || 0;
    const codedH = videoStream?.height || 0;
    const sar = parseRatio(videoStream?.sample_aspect_ratio);
    const sideRotation = videoStream?.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation || 0;
    const rot = Math.abs(Number(videoStream?.tags?.rotate || sideRotation || 0));

    // Apply pixel aspect ratio (SAR) and 90/270 rotation so Telegram & browsers get true display dimensions
    let dispW = Math.round((codedW * sar) / 2) * 2 || codedW;
    let dispH = codedH;
    if (rot === 90 || rot === 270) {
      [dispW, dispH] = [dispH, dispW];
    }

    return {
      durationSec: Math.round(Number(parsed.format?.duration || 0)),
      width: dispW,
      height: dispH,
      codedWidth: codedW,
      codedHeight: codedH,
      sar: videoStream?.sample_aspect_ratio || '1:1',
      rotation: rot,
      hasAudio: Boolean(audioStream),
      hasVideo: Boolean(videoStream),
    };
  } catch {
    return { durationSec: 0, width: 0, height: 0, codedWidth: 0, codedHeight: 0, sar: '1:1', rotation: 0, hasAudio: false, hasVideo: false };
  }
}

export async function normalizeVideoAspect(videoPath, outPath) {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  // Convert anamorphic SAR (e.g. 9:16 on 1072x1080) to true square pixels (setsar=1) so no player ever stretches it
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i', videoPath,
      '-vf', 'scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '20',
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-c:a', 'copy',
      outPath,
    ],
    { timeout: 180000 }
  );
  return outPath;
}

export async function extractThumbnail(videoPath, outPath, timestampSec = 1) {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-ss', String(timestampSec),
      '-i', videoPath,
      '-vframes', '1',
      '-vf', 'scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1,scale=min(960\\,iw):-2',
      '-q:v', '3',
      outPath,
    ],
    { timeout: 30000 }
  );
  return outPath;
}

export async function extractAudio(videoPath, outAudioPath) {
  await fs.mkdir(path.dirname(outAudioPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i', videoPath,
      '-vn',
      '-ac', '1',
      '-ar', '16000',
      '-b:a', '48k',
      outAudioPath,
    ],
    { timeout: 60000 }
  );
  return outAudioPath;
}

function escapeFfmpegFilterPath(filePath) {
  // FFmpeg subtitles filter on Windows requires forward slashes and escaped drive colon
  return filePath
    .replace(/\\/g, '/')
    .replace(/^([A-Za-z]):/, '$1\\:');
}

export async function burnSubtitles(videoPath, srtPath, outPath, style = 'FontName=Arial,FontSize=20,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BackColour=&H80000000,BorderStyle=4,Outline=1,Shadow=0,MarginV=28') {
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  const escapedSrt = escapeFfmpegFilterPath(path.resolve(srtPath));
  const filter = `subtitles='${escapedSrt}':force_style='${style}'`;

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-i', videoPath,
      '-vf', filter,
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '21',
      '-c:a', 'copy',
      outPath,
    ],
    { timeout: 180000 }
  );
  return outPath;
}

export function srtToVtt(srtText) {
  const clean = (srtText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return 'WEBVTT\n\n';
  const vttBody = clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${vttBody}\n`;
}
