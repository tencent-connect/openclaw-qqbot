/**
 * 信封构建器
 *
 * 将 SDK MiddlewareContext 中由各中间件填充的 state 数据
 * 转换为 OpenClaw 框架标准的 InboundMessage 结构。
 */
import type { MiddlewareContext, QQBotInboundMessage, HistoryEntry, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { resolveQuotedRefEntry } from '../features/ref-index-store.js';
import type { ResolvedQQBotAccount } from '../types.js';

/**
 * OpenClaw 入站消息结构（传递给 runtime.channel.dispatch）
 */
export interface OpenClawInboundMessage {
  channelId: string;
  accountId: string;
  targetId: string;
  chatScope: 'direct' | 'group';
  senderId: string;
  senderName?: string;
  messageId: string;
  content: string;
  history?: Array<{ role: string; content: string; senderId?: string; senderName?: string }>;
  quote?: {
    /** 被引用消息的 ID：引用索引命中时为记录的消息 ID，否则为引用事件携带的引用 key */
    id: string;
    content: string;
    senderId: string;
    /** 被引用的消息是不是机器人自己发的 */
    isSelf?: boolean;
    attachments?: unknown[];
  };
  attachments?: unknown[];
  /** 入站图片 URL 列表（从附件中提取） */
  imageUrls?: string[];
  groupId?: string;
  systemPrompt?: string;
}

/**
 * 将 HistoryEntry 转换为 OpenClaw 历史格式
 */
function mapHistory(
  entries: HistoryEntry[] | undefined,
): OpenClawInboundMessage['history'] {
  if (!entries || entries.length === 0) return undefined;
  return entries.map((e) => ({
    role: 'user',
    content: e.content,
    senderId: e.senderId,
    senderName: e.senderName,
  }));
}

/**
 * 将 ResolvedQuote 转换为 OpenClaw quote 格式
 */
function mapQuote(
  quote: ResolvedQuote | undefined,
  accountId: string,
): OpenClawInboundMessage['quote'] {
  if (!quote) return undefined;
  const entry = resolveQuotedRefEntry(quote, accountId);
  return {
    id: entry?.messageId?.trim() || quote.refKey,
    content: quote.text,
    senderId: entry?.senderId ?? '',
    isSelf: entry?.isBot === true,
    attachments: quote.attachments as unknown[],
  };
}

/**
 * 从 SDK 中间件上下文构建 OpenClaw InboundMessage
 */
export function buildEnvelope(
  ctx: MiddlewareContext,
  msg: QQBotInboundMessage,
  account: ResolvedQQBotAccount,
): OpenClawInboundMessage {
  const scope = msg.replyTarget.scope;
  const targetId = scope === 'group'
    ? `qqbot:group:${msg.replyTarget.targetId}`
    : `qqbot:c2c:${msg.replyTarget.targetId}`;

  // envelope 是 string 类型，直接作为 content 使用；回退到原始消息内容
  const envelope = ctx.state.envelope as string | undefined;
  let content = envelope ?? msg.content;

  // 将语音转录文本和附件信息注入到 content 中
  const processed = ctx.state.processedAttachments as
    | { voiceText?: string; imageUrls?: string[]; otherInfo?: string }
    | undefined;

  if (processed) {
    const parts: string[] = [];
    if (processed.voiceText) {
      parts.push(processed.voiceText);
    }
    if (content) {
      parts.push(content);
    }
    if (processed.otherInfo) {
      parts.push(processed.otherInfo);
    }
    content = parts.join('\n');
  }

  return {
    channelId: 'qqbot',
    accountId: account.accountId,
    targetId,
    chatScope: scope === 'group' ? 'group' : 'direct',
    senderId: msg.senderId,
    senderName: msg.senderName,
    messageId: msg.messageId,
    content,
    history: mapHistory(ctx.state.history as HistoryEntry[] | undefined),
    quote: mapQuote(ctx.state.quote as ResolvedQuote | undefined, account.accountId),
    attachments: msg.attachments,
    imageUrls: processed?.imageUrls,
    groupId: scope === 'group' ? msg.replyTarget.targetId : undefined,
    systemPrompt: account.systemPrompt,
  };
}
