/**
 * 出站目标地址解析
 *
 * 将 OpenClaw 规范的目标地址字符串（如 qqbot:c2c:xxx / qqbot:group:xxx）
 * 转换为 SDK 的 ReplyTarget 结构。
 *
 * 也导出共享的正则常量供 channel.ts messaging 段复用。
 */
import { buildChannelOutboundSessionRoute, type ChannelOutboundSessionRouteParams } from 'openclaw/plugin-sdk/core';
import type { ReplyTarget } from '@tencent-connect/qqbot-nodejs';

// ── 共享正则常量 ──

/** 32 位十六进制 OpenID（不带连字符） */
export const OPENID_HEX_RE = /^[0-9a-fA-F]{32}$/;

/** UUID 格式的 OpenID（带连字符） */
export const OPENID_UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 带 qqbot: 前缀的目标格式 */
export const QQBOT_PREFIX_RE = /^qqbot:(c2c|group|channel):/i;

/** 不带前缀但有 scope 标识 */
export const SCOPE_PREFIX_RE = /^(c2c|group|channel):/i;

/** 宿主为没有声明 resolveDeliveryTarget 的通道包装私聊对象时使用的前缀（user:c2c:<openid>） */
const HOST_USER_PREFIX_RE = /^user:/i;

/**
 * 去掉宿主或路由加上的前缀（qqbot:、user:），得到 c2c:<openid> / group:<id> / <openid> 形式
 */
function stripTargetPrefixes(target: string): string {
  let id = target.trim();
  let matched = true;
  while (matched) {
    matched = false;
    if (/^qqbot:/i.test(id)) {
      id = id.replace(/^qqbot:/i, '');
      matched = true;
    }
    if (HOST_USER_PREFIX_RE.test(id)) {
      id = id.replace(HOST_USER_PREFIX_RE, '');
      matched = true;
    }
  }
  return id;
}

/**
 * 判断 ID 是否看起来像 QQ Bot 目标格式
 */
export function isQQBotTarget(id: string): boolean {
  if (QQBOT_PREFIX_RE.test(id)) return true;
  const stripped = stripTargetPrefixes(id);
  if (SCOPE_PREFIX_RE.test(stripped)) return true;
  if (OPENID_HEX_RE.test(stripped)) return true;
  return OPENID_UUID_RE.test(stripped);
}

/**
 * 规范化目标地址字符串
 */
export function normalizeTarget(target: string): string | undefined {
  const id = stripTargetPrefixes(target);
  if (id.startsWith('c2c:') || id.startsWith('group:') || id.startsWith('channel:')) {
    return `qqbot:${id}`;
  }
  if (OPENID_HEX_RE.test(id)) return `qqbot:c2c:${id}`;
  if (OPENID_UUID_RE.test(id)) return `qqbot:c2c:${id}`;
  return undefined;
}

/**
 * 解析目标地址字符串为 SDK ReplyTarget
 */
export function parseTarget(to: string): ReplyTarget {
  const id = stripTargetPrefixes(to);

  if (id.startsWith('c2c:')) {
    return { scope: 'c2c', targetId: id.slice(4) };
  }
  if (id.startsWith('group:')) {
    return { scope: 'group', targetId: id.slice(6) };
  }

  // 默认当作 c2c（32 位十六进制 / UUID 格式的 openid）
  return { scope: 'c2c', targetId: id };
}

/**
 * 供宿主在查询会话目录之前判断目标类型。
 * 宿主向主人隐式投递（心跳、通知）时，只有这里明确返回 direct 才会投递，所以无法识别的形式不返回值。
 */
export function inferTargetChatType(params: { to: string }): 'direct' | 'group' | 'channel' | undefined {
  const id = stripTargetPrefixes(params.to);
  if (!id) return undefined;

  if (/^c2c:.+/i.test(id) || OPENID_HEX_RE.test(id) || OPENID_UUID_RE.test(id)) return 'direct';
  if (/^group:.+/i.test(id)) return 'group';
  if (/^channel:.+/i.test(id)) return 'channel';
  return undefined;
}

/**
 * 宿主的 messaging.resolveDeliveryTarget：把私聊会话的 peerId 还原为 QQ Bot 的发送目标。
 * 返回后宿主不再把它包装成 user:<peerId>；不是私聊形式时返回 null，交回宿主处理。
 */
export function resolveDirectDeliveryTarget(params: { conversationId: string }): { to: string } | null {
  const id = stripTargetPrefixes(params.conversationId);
  if (!/^c2c:.+/i.test(id) && !OPENID_HEX_RE.test(id) && !OPENID_UUID_RE.test(id)) return null;
  const to = normalizeTarget(id);
  return to ? { to } : null;
}

/** 与入站路由使用相同的裸 peer ID。c2c: 和 group: 只属于 QQ 投递地址。 */
export const resolveQQBotOutboundSessionRoute = typeof buildChannelOutboundSessionRoute === 'function'
  ? (params: ChannelOutboundSessionRouteParams) => {
      const to = normalizeTarget(params.target);
      if (!to || to.startsWith('qqbot:channel:')) return null;
      const { scope, targetId } = parseTarget(to);
      if (!targetId || /[:\s]/.test(targetId)) return null;
      const kind = scope === 'group' ? 'group' : 'direct';
      return buildChannelOutboundSessionRoute({
        cfg: params.cfg,
        agentId: params.agentId,
        accountId: params.accountId,
        channel: 'qqbot',
        peer: { kind, id: targetId },
        chatType: kind,
        recipientSessionExact: true,
        from: to,
        to,
      });
    }
  : undefined;
