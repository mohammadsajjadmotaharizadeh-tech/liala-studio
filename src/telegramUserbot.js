import fs from 'node:fs/promises';
import path from 'node:path';
import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { loadSecrets, saveSecrets, updateDb, newId, logActivity } from './store.js';

class TelegramUserbotManager {
  constructor() {
    this.client = null;
    this.me = null;
    this.authState = 'disconnected'; // disconnected | waiting_code | waiting_2fa | connected | error
    this.lastError = '';
    this._codeDeferred = null;
    this._passDeferred = null;
    this._stageNotifier = null;
  }

  getStatus() {
    return {
      authState: this.authState,
      connected: this.authState === 'connected' && Boolean(this.client?.connected),
      me: this.me
        ? {
            id: String(this.me.id),
            username: this.me.username || '',
            firstName: this.me.firstName || '',
            phone: this.me.phone || '',
          }
        : null,
      lastError: this.lastError,
    };
  }

  async initFromSavedSession() {
    const secrets = await loadSecrets();
    if (!secrets.telegramApiId || !secrets.telegramApiHash || !secrets.telegramSession) {
      return this.getStatus();
    }
    try {
      const client = new TelegramClient(
        new StringSession(secrets.telegramSession),
        Number(secrets.telegramApiId),
        secrets.telegramApiHash,
        { connectionRetries: 3 }
      );
      await client.connect();
      if (await client.isUserAuthorized()) {
        this.client = client;
        this.me = await client.getMe();
        this.authState = 'connected';
        this.lastError = '';
      } else {
        this.authState = 'disconnected';
      }
    } catch (err) {
      this.authState = 'error';
      this.lastError = err.message;
    }
    return this.getStatus();
  }

  async startAuth({ apiId, apiHash, phoneNumber }) {
    const numericApiId = Number(apiId);
    if (!numericApiId || !apiHash || !phoneNumber) {
      throw new Error('apiId, apiHash, and phoneNumber are required.');
    }

    await saveSecrets({
      telegramApiId: String(numericApiId),
      telegramApiHash: String(apiHash).trim(),
    });

    if (this.client) {
      try {
        await this.client.disconnect();
      } catch {
        // ignore
      }
    }

    this.lastError = '';
    const client = new TelegramClient(new StringSession(''), numericApiId, apiHash.trim(), {
      connectionRetries: 3,
    });
    this.client = client;

    return await new Promise((resolveStage, rejectStage) => {
      this._stageNotifier = { resolve: resolveStage, reject: rejectStage };

      client
        .start({
          phoneNumber: async () => phoneNumber.trim(),
          phoneCode: async () => {
            this.authState = 'waiting_code';
            this._notifyStage({ step: 'NEED_CODE', message: 'Verification code sent to your Telegram app.' });
            return await new Promise((resolve, reject) => {
              this._codeDeferred = { resolve, reject };
            });
          },
          password: async () => {
            this.authState = 'waiting_2fa';
            this._notifyStage({ step: 'NEED_2FA', message: '2FA Cloud Password required.' });
            return await new Promise((resolve, reject) => {
              this._passDeferred = { resolve, reject };
            });
          },
          onError: (err) => {
            this.lastError = err?.message || String(err);
          },
        })
        .then(async () => {
          const sessionString = client.session.save();
          await saveSecrets({ telegramSession: sessionString });
          this.me = await client.getMe();
          this.authState = 'connected';
          this.lastError = '';
          this._notifyStage({ step: 'CONNECTED', status: this.getStatus() });
        })
        .catch((err) => {
          this.authState = 'error';
          this.lastError = err?.message || String(err);
          this._notifyStage(null, err);
        });
    });
  }

  _notifyStage(payload, err) {
    if (!this._stageNotifier) return;
    const { resolve, reject } = this._stageNotifier;
    this._stageNotifier = null;
    if (err) reject(err);
    else resolve(payload);
  }

  async submitCode(code) {
    if (!this._codeDeferred) {
      throw new Error('No pending Telegram code verification.');
    }
    return await new Promise((resolveStage, rejectStage) => {
      this._stageNotifier = { resolve: resolveStage, reject: rejectStage };
      const { resolve } = this._codeDeferred;
      this._codeDeferred = null;
      resolve(String(code).trim());
    });
  }

  async submitPassword(password) {
    if (!this._passDeferred) {
      throw new Error('No pending 2FA password prompt.');
    }
    return await new Promise((resolveStage, rejectStage) => {
      this._stageNotifier = { resolve: resolveStage, reject: rejectStage };
      const { resolve } = this._passDeferred;
      this._passDeferred = null;
      resolve(String(password));
    });
  }

  async disconnect() {
    if (this.client) {
      try {
        await this.client.disconnect();
      } catch {
        // ignore
      }
    }
    this.client = null;
    this.me = null;
    this.authState = 'disconnected';
    await saveSecrets({ telegramSession: '' });
    return this.getStatus();
  }

  _requireConnected() {
    if (this.authState !== 'connected' || !this.client) {
      throw new Error('Telegram Userbot is not connected. Connect it in the Telegram tab first.');
    }
  }

  async createChannel({ title, about = '', username = '', isGroup = false }) {
    this._requireConnected();
    const res = await this.client.invoke(
      new Api.channels.CreateChannel({
        title: title.trim(),
        about: about.trim(),
        broadcast: !isGroup,
        megagroup: Boolean(isGroup),
      })
    );

    const chat = res.chats?.[0];
    if (!chat) {
      throw new Error('Channel created but chat entity was not returned by Telegram.');
    }

    let finalUsername = '';
    if (username && username.trim()) {
      const cleanUser = username.trim().replace(/^@/, '');
      try {
        await this.client.invoke(
          new Api.channels.UpdateUsername({
            channel: chat,
            username: cleanUser,
          })
        );
        finalUsername = cleanUser;
      } catch (err) {
        // Channel still succeeded even if desired username was taken
        this.lastError = `Channel created, but username @${cleanUser} failed: ${err.message}`;
      }
    }

    const channelRecord = {
      id: String(chat.id),
      title: chat.title || title,
      username: finalUsername,
      link: finalUsername ? `https://t.me/${finalUsername}` : '',
      createdAt: new Date().toISOString(),
    };

    await updateDb((db) => {
      db.channels = db.channels || [];
      db.channels.unshift(channelRecord);
      const profile = db.profiles.find((p) => p.id === db.activeProfileId);
      if (profile) {
        profile.channelId = channelRecord.id;
        profile.channelTitle = channelRecord.title;
        if (finalUsername) profile.channelUsername = `@${finalUsername}`;
      }
      logActivity(db, 'telegram', `Created Telegram channel "${channelRecord.title}"`, channelRecord);
    });

    return channelRecord;
  }

  async publishPortfolioItem({ channelPeer, item, filePath, siteUrl = '' }) {
    this._requireConnected();
    const target = channelPeer || 'me';
    const tags = (item.tags || []).map((t) => `#${t.replace(/[^a-zA-Z0-9_]/g, '')}`).join(' ');
    const caption = [
      `🎬 **${item.title}**`,
      `📂 Category: ${item.category}`,
      '',
      item.description,
      '',
      tags,
      siteUrl ? `🌐 Full Portfolio & Instant Quote: ${siteUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (filePath) {
      try {
        await fs.access(filePath);
        await this.client.sendFile(target, {
          file: path.resolve(filePath),
          caption,
          supportsStreaming: item.mediaType === 'video',
          parseMode: 'markdown',
        });
        return { sent: true, withMedia: true, target };
      } catch {
        // Fallback to text message if file unreadable
      }
    }

    await this.client.sendMessage(target, { message: caption, parseMode: 'markdown' });
    return { sent: true, withMedia: false, target };
  }

  async sendMessage({ peer, message }) {
    this._requireConnected();
    const target = peer || 'me';
    await this.client.sendMessage(target, { message });
    return { sent: true, target };
  }

  async resolveChannelEntity(channelPeer) {
    this._requireConnected();
    const raw = String(channelPeer || '').trim();
    if (!raw) throw new Error('Channel link or @username is required.');

    const inviteMatch = raw.match(/t\.me\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i);
    if (inviteMatch) {
      const hash = inviteMatch[1];
      const checked = await this.client.invoke(new Api.messages.CheckChatInvite({ hash }));
      if (checked?.chat) return checked.chat;
      if (checked?.className === 'ChatInvite') {
        const joined = await this.client.invoke(new Api.messages.ImportChatInvite({ hash }));
        if (joined?.chats?.[0]) return joined.chats[0];
      }
    }
    return await this.client.getEntity(raw);
  }

  async fetchChannelMediaPosts({ channelPeer, limit = 20 }) {
    const entity = await this.resolveChannelEntity(channelPeer);
    const chatId = String(entity.id);
    const messages = await this.client.getMessages(entity, { limit });
    const items = [];

    for (const msg of messages) {
      if (!msg.media) continue;
      const isPhoto = Boolean(msg.photo);
      const doc = msg.document;
      const mime = doc?.mimeType || '';
      const isVideo = Boolean(msg.video) || mime.startsWith('video/');
      if (!isPhoto && !isVideo) continue;

      items.push({
        msg,
        tgKey: `${chatId}_${msg.id}`,
        chatTitle: entity.title || channelPeer,
        mediaType: isVideo ? 'video' : 'image',
        ext: isVideo ? (mime.includes('webm') ? '.webm' : '.mp4') : '.jpg',
        caption: msg.message || '',
        date: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
      });
    }
    return { entity, chatId, items };
  }

  async downloadMessageMedia(msg, destPath) {
    this._requireConnected();
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await this.client.downloadMedia(msg, { outputFile: destPath });
    return destPath;
  }

  async scanWatchChannels(channels = [], limit = 20) {
    this._requireConnected();
    const discovered = [];

    for (const ch of channels) {
      const handle = String(ch).trim();
      if (!handle) continue;
      try {
        const messages = await this.client.getMessages(handle, { limit });
        for (const msg of messages) {
          const text = msg.message || '';
          if (!text || text.length < 25) continue;
          if (!/(video|animation|poster|ai|reel|motion|design|تیزر|انیمیشن|پوستر|تدوین|محتوا|هوش مصنوعی)/i.test(text)) {
            continue;
          }
          const cleanHandle = handle.replace(/^@/, '');
          discovered.push({
            externalId: `tg_${cleanHandle}_${msg.id}`,
            sourceId: `tg_${cleanHandle}`,
            sourceName: `Telegram @${cleanHandle}`,
            region: /[\u0600-\u06FF]/.test(text) ? 'iran' : 'international',
            title: text.split(/\r?\n/)[0].slice(0, 90),
            description: text,
            url: `https://t.me/${cleanHandle}/${msg.id}`,
            budget: '',
            postedAt: msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString(),
          });
        }
      } catch (err) {
        discovered.push({ _error: true, sourceName: handle, error: err.message });
      }
    }
    return discovered;
  }
}

export const telegramManager = new TelegramUserbotManager();

export async function addWatchedTelegramChannel(handle) {
  const clean = handle.trim();
  if (!clean) throw new Error('Channel handle is required');
  return await updateDb((db) => {
    db.telegramWatchChannels = db.telegramWatchChannels || [];
    if (!db.telegramWatchChannels.includes(clean)) {
      db.telegramWatchChannels.push(clean);
      logActivity(db, 'radar', `Added Telegram watch channel ${clean}`);
    }
    return db.telegramWatchChannels;
  });
}
