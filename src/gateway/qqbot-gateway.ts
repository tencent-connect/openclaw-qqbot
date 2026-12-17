/**
 * QQBotGateway — 封装单个 Bot 实例的完整生命周期
 */
import {
  QQBot,
  FileKVStore,
  kvSessionPersistence,
  MediaFileType,
  type ReplyTarget,
  type QQBotInboundMessage,
  type MiddlewareContext,
  type InteractionEvent,
  type MessageResponse,
  type RefEntry,
  type StreamSession,
  type GatewayDisconnect,
} from '@tencent-connect/qqbot-nodejs';
import os from 'node:os';
import type { PluginRuntime } from 'openclaw/plugin-sdk';
import type { InlineKeyboard as SdkInlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import type { PluginLogger } from '../utils/plugin-logger.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
import { setupMiddlewares } from './middleware-setup.js';
import { handleMessage, handleInteraction } from './event-handlers.js';
import { getQQBotDataDir } from '../utils/platform.js';
import { buildUserAgent } from '../bot-instance.js';
import { createPluginWebhookAdapter } from '../adapter/webhook.js';
import { getPersistedRefIndexStore } from '../features/ref-index-store.js';

export interface GatewayCallbacks {
  onReady?: () => void;
  onError?: (error: Error) => void;
  onDisconnected?: (event: GatewayDisconnect) => void;
}

export interface SendOptions {
  /** 被动回复的 msg_id；null 表示明确不带，网关不再自动补 */
  msgId?: string | null;
  text?: string;
}

// ── 超时常量 ──

const TEXT_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 300_000;

function resolveMs(envKey: string, defaultMs: number): number {
  const env = process.env[envKey];
  if (env) {
    const v = Number(env);
    if (!Number.isNaN(v) && v > 0) return v;
  }
  return defaultMs;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return promise;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`出站超时: ${label} (${ms}ms)`)), ms),
    ),
  ]);
}

/** QQBot 公共构造参数（两种模式共享） */
function baseBotOptions(account: ResolvedQQBotAccount, log: PluginLogger) {
  return {
    appId: account.appId,
    appSecret: account.clientSecret,
    accountId: account.accountId,
    markdownSupport: account.markdownSupport,
    userAgent: buildUserAgent(account.userAgentSuffix),
    baseUrl: process.env.QQBOT_BASE_URL?.replace(/\/+$/, '') || 'https://api.sgroup.qq.com',
    tokenBaseUrl: process.env.QQBOT_TOKEN_BASE_URL?.replace(/\/+$/, '') || 'https://bots.qq.com',
    logger: log,
  };
}

export class QQBotGateway {
  readonly bot: QQBot;
  private readonly account: ResolvedQQBotAccount;
  private readonly runtime: PluginRuntime | undefined;
  readonly log: PluginLogger;
  private readonly textTimeout: number;
  private readonly mediaTimeout: number;

  /** 完整模式：接收 + 发送（含中间件、session 持久化、ref-index） */
  constructor(account: ResolvedQQBotAccount, runtime: PluginRuntime, log?: PluginLogger);
  /** Send-only 模式：仅发送（无中间件、无 session、无 ref-index） */
  constructor(account: ResolvedQQBotAccount);
  constructor(account: ResolvedQQBotAccount, runtime?: PluginRuntime, log?: PluginLogger) {
    this.textTimeout = resolveMs('OPENCLAW_OUTBOUND_TIMEOUT_MS', TEXT_TIMEOUT_MS);
    this.mediaTimeout = resolveMs('OPENCLAW_OUTBOUND_MEDIA_TIMEOUT_MS', MEDIA_TIMEOUT_MS);
    this.account = account;
    this.runtime = runtime;
    this.log = log ?? createPluginLogger({ prefix: `[qqbot:${account.accountId}]` });

    if (!runtime) {
      // Send-only：极简 QQBot 实例，仅 HTTP REST 发送
      this.bot = new QQBot({ ...baseBotOptions(account, this.log), tokenPrefetch: 'async' });
      return;
    }

    // 完整模式：含 session 持久化、中间件、ref-index
    const dataDir = getQQBotDataDir(account.accountId);
    const isWebhook = account.config.transport === 'webhook';

    this.bot = new QQBot({
      ...baseBotOptions(account, this.log),
      transport: account.config.transport,
      webhook: isWebhook ? { path: account.config.webhook?.path, server: createPluginWebhookAdapter({ account, log: this.log }) } : undefined,
      sessionPersistence: kvSessionPersistence({
        store: new FileKVStore({ dir: dataDir, fileName: 'session.json' }),
        accountId: account.accountId,
      }),
      tokenPrefetch: 'sync',
    });

    this.wrapBotSendForRefIndex();

    setupMiddlewares(this.bot, account, {
      getRuntime: () => runtime,
    });
  }

  async start(callbacks?: GatewayCallbacks, signal?: AbortSignal): Promise<void> {
    if (!this.runtime) {
      throw new Error(`[qqbot] Cannot start send-only gateway "${this.account.accountId}"`);
    }
    const runtime = this.runtime;

    const handleReady = () => {
      this.log.info(`Gateway ready`);
      callbacks?.onReady?.();
    };
    this.bot.on(`ready`, handleReady);
    this.bot.on(`resumed`, handleReady);
    this.bot.on(`disconnected`, (event) => callbacks?.onDisconnected?.(event));

    this.bot.on('error', (err: Error) => {
      this.log.error(`Gateway error: ${err.message}`);
      callbacks?.onError?.(err);
    });

    const gatewayLog = this.log.child('gateway');

    this.bot.on('message', async (ctx: MiddlewareContext, msg: QQBotInboundMessage) => {
      gatewayLog.debug(`message msgId=${msg.messageId}`);
      try {
        await handleMessage(ctx, msg, this.account, runtime, this.log);
      } catch (err) {
        gatewayLog.error(`Dispatch error: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.bot.on('interaction', (_ctx, event: InteractionEvent) => {
      handleInteraction(event, this.account, runtime, this.log, (id, code, data) =>
        this.bot.acknowledgeInteraction(id, code, data),
      ).catch((err) => {
        this.log.error(`Interaction error: ${err}`);
      });
    });

    await this.bot.start(signal);
  }

  async stop(): Promise<void> {
    await this.bot.stop();
  }

  /** 带上本次发送使用的 msg_id；没有指定时表示不带，由出站层决定是否借用入站消息 */
  private withMsgId(target: ReplyTarget, opts?: SendOptions): ReplyTarget {
    return opts?.msgId ? { ...target, msgId: opts.msgId } : target;
  }

  async sendText(target: ReplyTarget, text: string, opts?: SendOptions): Promise<MessageResponse> {
    return withTimeout(
      this.bot.sendText(this.withMsgId(target, opts), text),
      this.textTimeout, 'sendText',
    );
  }

  /** 发送带内嵌按钮的文字消息；不走流式，发出的消息 ID 可用于撤回 */
  async sendTextWithKeyboard(
    target: ReplyTarget,
    text: string,
    keyboard: SdkInlineKeyboard,
    opts?: SendOptions,
  ): Promise<MessageResponse> {
    return withTimeout(
      this.bot.sendTextWithKeyboard(this.withMsgId(target, opts), text, keyboard),
      this.textTimeout, 'sendTextWithKeyboard',
    );
  }

  /** 撤回机器人自己发过的消息 */
  async recallMessage(target: ReplyTarget, messageId: string): Promise<void> {
    await withTimeout(this.bot.recallMessage(target, messageId), this.textTimeout, 'recallMessage');
  }

  async sendMedia(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions & { fileType?: MediaFileType },
  ): Promise<MessageResponse> {
    const resolvedTarget = this.withMsgId(target, opts);
    const fileType = opts?.fileType ?? MediaFileType.IMAGE;
    const sourceOpts = resolveMediaSource(source);
    const result = await withTimeout(
      this.bot.sendMedia({ target: resolvedTarget, fileType, ...sourceOpts, content: opts?.text }),
      this.mediaTimeout, 'sendMedia',
    );
    return result.message ?? { id: '', timestamp: Date.now() };
  }

  async sendVoice(
    target: ReplyTarget,
    source: { url?: string; base64?: string; localPath?: string },
    opts?: SendOptions,
  ): Promise<MessageResponse> {
    const resolvedTarget = this.withMsgId(target, opts);

    if (source.base64) {
      const result = await withTimeout(
        this.bot.sendMedia({ target: resolvedTarget, fileType: MediaFileType.VOICE, fileData: source.base64, content: opts?.text }),
        this.mediaTimeout, 'sendVoice(base64)',
      );
      return result.message ?? { id: '', timestamp: Date.now() };
    }
    if (source.localPath) {
      const result = await withTimeout(
        this.bot.sendMedia({ target: resolvedTarget, fileType: MediaFileType.VOICE, localPath: source.localPath, content: opts?.text }),
        this.mediaTimeout, 'sendVoice(path)',
      );
      return result.message ?? { id: '', timestamp: Date.now() };
    }
    const result = await withTimeout(
      this.bot.sendMedia({ target: resolvedTarget, fileType: MediaFileType.VOICE, url: source.url!, content: opts?.text }),
      this.mediaTimeout, 'sendVoice(url)',
    );
    return result.message ?? { id: '', timestamp: Date.now() };
  }

  async sendVideo(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions,
  ): Promise<MessageResponse> {
    const resolvedTarget = this.withMsgId(target, opts);
    const sourceOpts = resolveMediaSource(source);
    const result = await withTimeout(
      this.bot.sendMedia({ target: resolvedTarget, fileType: MediaFileType.VIDEO, ...sourceOpts, content: opts?.text }),
      this.mediaTimeout, 'sendVideo',
    );
    return result.message ?? { id: '', timestamp: Date.now() };
  }

  async sendFile(
    target: ReplyTarget,
    source: string,
    opts?: SendOptions & { fileName?: string },
  ): Promise<MessageResponse> {
    const resolvedTarget = this.withMsgId(target, opts);
    const sourceOpts = resolveMediaSource(source);
    const result = await withTimeout(
      this.bot.sendMedia({ target: resolvedTarget, fileType: MediaFileType.FILE, ...sourceOpts, fileName: opts?.fileName, content: opts?.text }),
      this.mediaTimeout, 'sendFile',
    );
    return result.message ?? { id: '', timestamp: Date.now() };
  }

  openStream(target: ReplyTarget, msgId: string): StreamSession {
    return this.bot.openStream({
      target: { ...target, msgId },
    });
  }

  async sendTyping(target: ReplyTarget): Promise<void> {
    await this.bot.sendTyping(target);
  }

  private wrapBotSendForRefIndex(): void {
    const { accountId, appId } = this.account;
    const senderName = this.account.config.name ?? appId;

    const storeEntry = (
      msg: MessageResponse,
      content: string,
      target: { scope: string; targetId?: string },
      mediaKind?: string,
    ): void => {
      const refIdx = msg.ext_info?.ref_idx;
      if (!refIdx) return;
      getPersistedRefIndexStore(accountId).set(
        refIdx,
        buildSentMessageRecord({ msg, content, target, mediaKind, appId, senderName }),
      );
    };

    // sendText → 直接捕获 text content
    const origSendText = this.bot.sendText.bind(this.bot);
    this.bot.sendText = async (target, text, ...rest) => {
      const result = await origSendText(target, text, ...rest);
      storeEntry(result, text, target);
      return result;
    };

    // sendTextWithKeyboard → 同样记下内容，撤回时用它确认归属
    const origSendTextWithKeyboard = this.bot.sendTextWithKeyboard.bind(this.bot);
    this.bot.sendTextWithKeyboard = async (target, text, keyboard) => {
      const result = await origSendTextWithKeyboard(target, text, keyboard);
      storeEntry(result, text, target);
      return result;
    };

    // sendMedia → ext_info 在 result.message 里
    const origSendMedia = this.bot.sendMedia.bind(this.bot);
    this.bot.sendMedia = async (params: any) => {
      const result = await origSendMedia(params);
      const msg = (result as any).message as MessageResponse | undefined;
      if (msg) storeEntry(msg, '', params.target ?? { scope: '' }, params.mediaKind);
      return result;
    };

    // openStream → 流式消息 complete() 时才返回 ext_info.ref_idx
    const origOpenStream = this.bot.openStream.bind(this.bot);
    this.bot.openStream = (opts) => {
      const session = origOpenStream(opts);
      let lastContent = '';
      const origUpdate = session.update.bind(session);
      session.update = async (content: string) => {
        lastContent = content;
        return origUpdate(content);
      };
      const origComplete = session.complete.bind(session);
      session.complete = async (): Promise<any> => {
        const result = await origComplete();
        if (result?.ext_info?.ref_idx) {
          getPersistedRefIndexStore(accountId).set(
            result.ext_info.ref_idx,
            buildSentMessageRecord({
              msg: result,
              content: lastContent,
              target: opts.target ?? { scope: '' },
              appId,
              senderName,
            }),
          );
        }
        return result;
      };
      return session;
    };
  }
}

/** 机器人发出的一条消息在本地记录里的内容。会话对方用于撤回前确认这条消息属于哪个会话 */
export function buildSentMessageRecord(input: {
  msg: MessageResponse;
  content: string;
  target: { scope: string; targetId?: string };
  mediaKind?: string;
  appId: string;
  senderName?: string;
}): RefEntry {
  const { msg, content, target, mediaKind } = input;
  // 空内容降级为媒体类型标签
  const finalContent = content || mediaKind
    ? mediaKind === 'voice' ? '[语音]'
    : mediaKind === 'image' ? '[图片]'
    : mediaKind ? `[${mediaKind}]`
    : content
    : '';
  return {
    messageId: msg.id,
    content: finalContent,
    senderId: input.appId,
    senderName: input.senderName,
    timestamp: typeof msg.timestamp === 'number' ? new Date(msg.timestamp).toISOString() : msg.timestamp,
    isBot: true,
    scope: target.scope,
    targetId: target.targetId,
  };
}

function resolveMediaSource(source: string): { url?: string; localPath?: string; fileData?: string } {
  if (source.startsWith('data:')) {
    const commaIdx = source.indexOf(',');
    if (commaIdx > 0) {
      return { fileData: source.slice(commaIdx + 1) };
    }
    return { fileData: source };
  }
  if (source.startsWith('http://') || source.startsWith('https://')) {
    return { url: source };
  }
  if (source.startsWith('file://')) {
    let p = source.slice('file://'.length);
    if (/^\/[a-zA-Z]:[\\/]/.test(p)) p = p.slice(1);
    try { p = decodeURIComponent(p); } catch {}
    return { localPath: p };
  }
  if (source === '~' || source.startsWith('~/') || source.startsWith('~\\')) {
    return { localPath: source.replace(/^~/, os.homedir()) };
  }
  if (
    source.startsWith('/') ||
    source.startsWith('./') || source.startsWith('../') ||
    source.startsWith('.\\') || source.startsWith('..\\') ||
    /^[a-zA-Z]:[\\/]/.test(source) ||
    source.startsWith('\\\\')
  ) {
    return { localPath: source };
  }
  return { url: source };
}
