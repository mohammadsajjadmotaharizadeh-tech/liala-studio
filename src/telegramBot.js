import fs from 'node:fs/promises';
import path from 'node:path';
import { loadSecrets, saveSecrets, loadDb, updateDb, newId, logActivity, UPLOADS_DIR } from './store.js';
import { probeMedia } from './ffmpeg.js';

const TG_API = 'https://api.telegram.org';

async function tgCall(token, method, body = null) {
  const url = `${TG_API}/bot${token}/${method}`;
  const opts = body
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      }
    : { signal: AbortSignal.timeout(20000) };

  const res = await fetch(url, opts);
  const data = await res.json();
  if (!data.ok) {
    throw new Error(data.description || `Telegram Bot API error (${res.status})`);
  }
  return data.result;
}

export async function verifyAndSaveBotToken(token) {
  const clean = String(token || '').trim();
  if (!clean) throw new Error('Bot token is required.');
  const me = await tgCall(clean, 'getMe');
  await saveSecrets({ telegramBotToken: clean, telegramBotUsername: me.username || '' });
  await updateDb((db) => {
    logActivity(db, 'telegram', `Connected Telegram Bot @${me.username}`);
  });
  return me;
}

export async function getBotStatus() {
  const secrets = await loadSecrets();
  const db = await loadDb();
  return {
    configured: Boolean(secrets.telegramBotToken),
    username: secrets.telegramBotUsername || '',
    knownChats: db.telegramBotChats || [],
  };
}

export async function pollBotUpdates() {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken) {
    throw new Error('Telegram Bot Token is not configured.');
  }
  const db = await loadDb();
  const offset = Number(db.telegramBotOffset || 0);
  const updates = await tgCall(secrets.telegramBotToken, 'getUpdates', {
    offset,
    limit: 50,
    allowed_updates: ['channel_post', 'edited_channel_post', 'message', 'my_chat_member'],
  });

  let maxUpdateId = offset - 1;
  const mediaPosts = [];
  const ownerCommands = [];
  const discoveredChats = new Map((db.telegramBotChats || []).map((c) => [String(c.id), c]));
  const existingOwner = (db.telegramBotChats || []).find((c) => c.type === 'private');
  let ownerChatId = existingOwner ? String(existingOwner.id) : '';

  for (const u of updates) {
    if (u.update_id > maxUpdateId) maxUpdateId = u.update_id;

    const msg = u.channel_post || u.message;
    const chat = msg?.chat || u.my_chat_member?.chat;
    if (chat) {
      discoveredChats.set(String(chat.id), {
        id: String(chat.id),
        title: chat.title || chat.username || chat.first_name || String(chat.id),
        username: chat.username || '',
        type: chat.type || 'channel',
      });
      if (!ownerChatId && chat.type === 'private') {
        ownerChatId = String(chat.id);
      }
    }

    if (!msg) continue;
    const chatId = String(msg.chat.id);
    const caption = msg.caption || msg.text || '';

    // Capture private text commands strictly from the verified owner chat
    if (msg.chat?.type === 'private' && msg.text && !msg.from?.is_bot && chatId === ownerChatId) {
      ownerCommands.push({
        messageId: msg.message_id,
        chatId,
        text: msg.text,
        fromUsername: msg.from?.username || '',
      });
    }

    let fileId = '';
    let mediaType = '';
    let ext = '.bin';

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      fileId = msg.photo[msg.photo.length - 1].file_id;
      mediaType = 'image';
      ext = '.jpg';
    } else if (msg.video) {
      fileId = msg.video.file_id;
      mediaType = 'video';
      ext = '.mp4';
    } else if (msg.animation) {
      fileId = msg.animation.file_id;
      mediaType = 'video';
      ext = '.mp4';
    } else if (msg.document && (msg.document.mime_type || '').startsWith('video/')) {
      fileId = msg.document.file_id;
      mediaType = 'video';
      ext = '.mp4';
    } else if (msg.document && (msg.document.mime_type || '').startsWith('image/')) {
      fileId = msg.document.file_id;
      mediaType = 'image';
      ext = path.extname(msg.document.file_name || '.jpg') || '.jpg';
    }

    if (fileId) {
      mediaPosts.push({
        tgKey: `bot_${chatId}_${msg.message_id}`,
        messageId: msg.message_id,
        chatId,
        chatTitle: msg.chat.title || msg.chat.username || 'Telegram Channel',
        fileId,
        fileSize: msg.video?.file_size || msg.animation?.file_size || msg.document?.file_size || 0,
        isForwarded: Boolean(msg.forward_origin || msg.forward_from || msg.forward_from_chat),
        mediaType,
        ext,
        caption,
        date: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
      });
    }
  }

  await updateDb((mut) => {
    if (maxUpdateId >= offset) mut.telegramBotOffset = maxUpdateId + 1;
    mut.telegramBotChats = Array.from(discoveredChats.values());
  });

  return {
    updatesCount: updates.length,
    mediaPosts,
    ownerCommands,
    knownChats: Array.from(discoveredChats.values()),
  };
}

export async function downloadBotFile(fileId, destPath) {
  const secrets = await loadSecrets();
  const fileInfo = await tgCall(secrets.telegramBotToken, 'getFile', { file_id: fileId });
  const fileUrl = `${TG_API}/file/bot${secrets.telegramBotToken}/${fileInfo.file_path}`;
  const res = await fetch(fileUrl, { signal: AbortSignal.timeout(60000) });
  if (!res.ok) throw new Error(`Failed downloading Telegram file (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  await fs.writeFile(destPath, buf);
  return destPath;
}

export async function deleteChannelMessage(chatId, messageId) {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken) return { deleted: false, error: 'Bot token missing' };
  try {
    await tgCall(secrets.telegramBotToken, 'deleteMessage', {
      chat_id: String(chatId),
      message_id: Number(messageId),
    });
    return { deleted: true };
  } catch (err) {
    return { deleted: false, error: err.message };
  }
}

export async function sendPortfolioViaBot({ chatId, item, filePath, siteUrl = '' }) {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken) {
    throw new Error('Telegram Bot Token is not configured.');
  }
  if (!chatId) {
    throw new Error('Target channel Chat ID or @username is required.');
  }

  const tags = (item.tags || []).map((t) => `#${t.replace(/[^a-zA-Z0-9_]/g, '')}`).join(' ');
  const publicUrl = siteUrl && !/localhost|127\.0\.0\.1/i.test(siteUrl) ? siteUrl : '';
  const caption = [
    `🎬 ${item.title}`,
    `✦ ${item.category}`,
    '',
    item.description,
    '',
    tags,
    publicUrl ? `🌐 Portfolio & Instant Quote: ${publicUrl}` : '📩 DM for custom AI commercials, animation & campaign visuals.',
  ]
    .filter(Boolean)
    .join('\n');

  if (filePath) {
    try {
      const buf = await fs.readFile(path.resolve(filePath));
      const form = new FormData();
      form.append('chat_id', String(chatId));
      form.append('caption', caption.slice(0, 1024));
      const blob = new Blob([buf]);
      const field = item.mediaType === 'video' ? 'video' : 'photo';
      const endpoint = item.mediaType === 'video' ? 'sendVideo' : 'sendPhoto';
      if (item.mediaType === 'video') {
        form.append('supports_streaming', 'true');
        const meta = await probeMedia(path.resolve(filePath));
        if (meta.width > 0) form.append('width', String(meta.width));
        if (meta.height > 0) form.append('height', String(meta.height));
        if (meta.durationSec > 0) form.append('duration', String(meta.durationSec));
      }
      form.append(field, blob, path.basename(filePath));

      const res = await fetch(`${TG_API}/bot${secrets.telegramBotToken}/${endpoint}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(60000),
      });
      const data = await res.json();
      if (!data.ok) throw new Error(data.description || 'Failed sending media via bot');
      return { sent: true, withMedia: true, chatId, messageId: data.result?.message_id };
    } catch {
      // Fallback to text message
    }
  }

  await tgCall(secrets.telegramBotToken, 'sendMessage', {
    chat_id: String(chatId),
    text: caption,
  });
  return { sent: true, withMedia: false, chatId };
}

export async function sendBotReply(chatId, message) {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken || !chatId) return { sent: false };
  await tgCall(secrets.telegramBotToken, 'sendMessage', {
    chat_id: String(chatId),
    text: String(message || '').slice(0, 4000),
    disable_web_page_preview: true,
  });
  return { sent: true, chatId };
}

export async function registerBotMenu() {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken) return;
  try {
    await tgCall(secrets.telegramBotToken, 'setMyCommands', {
      commands: [
        { command: 'status', description: 'آمار زنده و وضعیت پایش ۲۴/۷' },
        { command: 'scan', description: 'اسکن فوری پروژه‌ها و ارسال ایمیل' },
        { command: 'inbox', description: 'چک کردن جواب کارفرماها در جیمیل' },
        { command: 'leads', description: '۵ پروژه برتر اخیر' },
        { command: 'emails', description: 'لیست ایمیل‌های ارسال‌شده' },
        { command: 'autopilot', description: 'روشن/خاموش کردن اتوپایلوت (on/off)' },
        { command: 'help', description: 'راهنمای دستورات ربات' },
      ],
    });
  } catch {
    // non-fatal
  }
}

export async function notifyOwnerViaBot(message) {
  const secrets = await loadSecrets();
  if (!secrets.telegramBotToken) return { sent: false, reason: 'No bot token' };
  const db = await loadDb();
  const privateChat = (db.telegramBotChats || []).find((c) => c.type === 'private');
  if (!privateChat) return { sent: false, reason: 'No private chat captured yet (send /start to bot)' };
  await tgCall(secrets.telegramBotToken, 'sendMessage', {
    chat_id: String(privateChat.id),
    text: message.slice(0, 4000),
    disable_web_page_preview: false,
  });
  return { sent: true, chatId: privateChat.id };
}
