/**
 * 出站消息服务
 *
 * 负责把文本和媒体通过 QQBotGateway 发送到 QQ，并管理网关注册表。
 * 这里的 sendMedia 是包入口导出的接口，直接把地址交给网关，不做路径解析和安全校验；
 * 回复投递使用的媒体发送在 media-send.ts。msg_id 规则和降级逻辑都在 passive-msgid.ts。
 */
import { MediaFileType, type InlineKeyboard as SdkInlineKeyboard } from '@tencent-connect/qqbot-nodejs';
import { QQBotGateway } from '../gateway/index.js';
import type { InlineKeyboard, ResolvedQQBotAccount } from '../types.js';
import { parseTarget } from './target.js';
import { describeSendError, type SendResult } from './send-result.js';
import { clearPassiveMsgIds, sendWithMsgIdFallback } from './passive-msgid.js';
import { checkRecallOwnership, describeRecallFailure } from '../features/recall-target.js';
import { getPersistedRefIndexStore } from '../features/ref-index-store.js';

export type { SendResult } from './send-result.js';

/** 媒体类型 */
export type MediaKind = 'image' | 'voice' | 'video' | 'file';

const MEDIA_KIND_TO_FILE_TYPE: Record<MediaKind, MediaFileType> = {
  image: MediaFileType.IMAGE,
  voice: MediaFileType.VOICE,
  video: MediaFileType.VIDEO,
  file: MediaFileType.FILE,
};

// ── Gateway 注册表（生命周期由 channel.ts 管理）──

const gateways = new Map<string, QQBotGateway>();

export function registerGateway(accountId: string, gw: QQBotGateway): void {
  gateways.set(accountId, gw);
}

export function unregisterGateway(accountId: string): void {
  gateways.delete(accountId);
  clearPassiveMsgIds(accountId);
}

export function getGateway(accountId: string): QQBotGateway | undefined {
  return gateways.get(accountId);
}

/** gateway 未运行时，惰性构造 send-only 实例并注册进 Map 缓存复用 */
function getOrCreateGateway(account: ResolvedQQBotAccount): QQBotGateway {
  let gw = gateways.get(account.accountId);
  if (!gw) {
    gw = new QQBotGateway(account);
    gateways.set(account.accountId, gw);
  }
  return gw;
}

// ── 公开 API ──

/** 发送文本。平台拒绝 msg_id 时不带 msg_id 重发一次；其他失败以结果返回，不抛错。 */
export async function sendText(params: {
  to: string;
  text: string;
  accountId?: string;
  /** 被动回复的 msg_id；null 表示明确不带 */
  replyToId?: string | null;
  account: ResolvedQQBotAccount;
}): Promise<SendResult> {
  const gw = getOrCreateGateway(params.account);
  const target = parseTarget(params.to);
  try {
    const sent = await sendWithMsgIdFallback({
      accountId: params.account.accountId,
      scope: target.scope,
      targetId: target.targetId,
      replyToId: params.replyToId,
      send: (msgId) => gw.sendText(target, params.text, { msgId }),
    });
    return { messageId: sent.id };
  } catch (err) {
    return describeSendError(err);
  }
}

/** 发送带内嵌按钮的文本；msg_id 的处理与 sendText 相同。 */
export async function sendTextWithKeyboard(params: {
  to: string;
  text: string;
  keyboard: InlineKeyboard;
  accountId?: string;
  replyToId?: string | null;
  account: ResolvedQQBotAccount;
}): Promise<SendResult> {
  const gw = getOrCreateGateway(params.account);
  const target = parseTarget(params.to);
  try {
    const sent = await sendWithMsgIdFallback({
      accountId: params.account.accountId,
      scope: target.scope,
      targetId: target.targetId,
      replyToId: params.replyToId,
      // SDK 的键盘类型要求 content 必填；这里的键盘总是带 content
      send: (msgId) => gw.sendTextWithKeyboard(target, params.text, params.keyboard as unknown as SdkInlineKeyboard, { msgId }),
    });
    return { messageId: sent.id };
  } catch (err) {
    return describeSendError(err);
  }
}

/** 撤回机器人自己发过的消息；不是机器人发的消息或失败时抛错。 */
export async function recallMessage(params: {
  to: string;
  messageId: string;
  account: ResolvedQQBotAccount;
}): Promise<void> {
  const target = parseTarget(params.to);
  const record = getPersistedRefIndexStore(params.account.accountId).findByMessageId(params.messageId);
  const ownership = checkRecallOwnership({ record, conversation: target });
  if (!ownership.allowed) {
    throw new Error(`failed to recall message ${params.messageId}: ${ownership.reason}`);
  }
  const gw = getOrCreateGateway(params.account);
  try {
    await gw.recallMessage(target, params.messageId);
  } catch (err) {
    const platformMessage = err instanceof Error ? err.message : String(err);
    const hint = describeRecallFailure(platformMessage);
    throw new Error(
      `failed to recall message ${params.messageId}: ${platformMessage}${hint ? ` ${hint}` : ''}`,
    );
  }
}

/** 发送媒体。平台拒绝 msg_id 时不带 msg_id 重发一次；其他失败以结果返回，不抛错。 */
export async function sendMedia(params: {
  to: string;
  text?: string;
  mediaUrl: string;
  mediaKind?: MediaKind;
  accountId?: string;
  /** 被动回复的 msg_id；null 表示明确不带 */
  replyToId?: string | null;
  account: ResolvedQQBotAccount;
}): Promise<SendResult> {
  const gw = getOrCreateGateway(params.account);
  const target = parseTarget(params.to);
  const kind = params.mediaKind ?? 'image';
  try {
    const sent = await sendWithMsgIdFallback({
      accountId: params.account.accountId,
      scope: target.scope,
      targetId: target.targetId,
      replyToId: params.replyToId,
      send: (msgId) => sendMediaOfKind(gw, target, params.mediaUrl, kind, params.text, msgId),
    });
    return { messageId: sent.id };
  } catch (err) {
    return describeSendError(err);
  }
}

async function sendMediaOfKind(
  gw: QQBotGateway,
  target: ReturnType<typeof parseTarget>,
  source: string,
  kind: MediaKind,
  text: string | undefined,
  msgId: string | null,
): Promise<{ id: string }> {
  if (kind === 'voice') {
    return gw.sendVoice(target, resolveVoiceSource(source), { text, msgId });
  }
  if (kind === 'video') {
    return gw.sendVideo(target, source, { text, msgId });
  }
  if (kind === 'file') {
    return gw.sendFile(target, source, { text, msgId });
  }
  return gw.sendMedia(target, source, { text, msgId, fileType: MEDIA_KIND_TO_FILE_TYPE[kind] });
}

function resolveVoiceSource(source: string): { url?: string; base64?: string; localPath?: string } {
  if (source.startsWith('http://') || source.startsWith('https://')) return { url: source };
  if (source.startsWith('/') || source.startsWith('./') || source.startsWith('../')) return { localPath: source };
  if (source.startsWith('data:')) {
    const i = source.indexOf(',');
    return { base64: i > 0 ? source.slice(i + 1) : source };
  }
  return { base64: source };
}
