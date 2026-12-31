/**
 * 被动回复的 msg_id 管理
 *
 * 入站时记录每个 msg_id 的到达时间，以及每个会话最近一条入站消息。
 * 发送时由这里决定这一次带不带 msg_id、带哪一个：在 1 小时窗口内、没有被平台拒绝过、
 * 对这条消息的回复没有超过次数。群聊和私聊共用同一套规则。
 *
 * 本模块保存 msg_id 的状态和规则，并提供文本、媒体共用的带降级发送；不依赖网关。
 */
import { ReplyLimiter } from './reply-limiter.js';
import { describeSendError, type SendResult } from './send-result.js';

const limiters = new Map<string, ReplyLimiter>();

function getLimiter(accountId: string): ReplyLimiter {
  let limiter = limiters.get(accountId);
  if (!limiter) {
    limiter = new ReplyLimiter();
    limiters.set(accountId, limiter);
  }
  return limiter;
}

/** 账号下线时清掉它的全部 msg_id 记录 */
export function clearPassiveMsgIds(accountId: string): void {
  limiters.delete(accountId);
}

/**
 * 记录入站消息。timestamp 接受 ISO 字符串，或秒级、毫秒级的数字；
 * 无法解析时按插件的收到时间计。
 */
export function noteInboundMessage(
  accountId: string,
  messageId: string | undefined,
  timestamp: number | string | undefined,
  scope: string,
  targetId: string,
): void {
  if (!messageId) return;
  getLimiter(accountId).observeInbound(messageId, parseInboundTime(timestamp) ?? Date.now(), targetKey(scope, targetId));
}

function targetKey(scope: string, targetId: string): string {
  return `${scope}:${targetId}`;
}

function parseInboundTime(timestamp: number | string | undefined): number | undefined {
  if (typeof timestamp === 'number') {
    if (!Number.isFinite(timestamp)) return undefined;
    return timestamp < 1e12 ? timestamp * 1000 : timestamp;
  }
  if (typeof timestamp === 'string') {
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

/**
 * 平台明确拒绝 msg_id：HTTP 400，且提示 msg_id 无效、未授权或已过期。
 */
export function isMsgIdRejected(result: SendResult): boolean {
  if (result.httpStatus !== 400) return false;
  const detail = `${result.error ?? ''} ${result.bizMessage ?? ''}`;
  if (/(?:^|[^a-z0-9_])msg_id\s*无效或越权/i.test(detail)) return true;
  return /msg[_ -]?id/i.test(detail) && /invalid|unauthori[sz]ed|expired|not found|不存在|不合法|过期/i.test(detail);
}

/** 判定指定的 msg_id 能否用于被动回复；能用时记一次回复并返回它，不能用时返回 undefined。 */
function resolvePassiveMsgId(accountId: string, replyToId: string | undefined): string | undefined {
  if (!replyToId) return undefined;
  const limiter = getLimiter(accountId);
  if (!limiter.checkLimit(replyToId).allowed) return undefined;
  limiter.record(replyToId);
  return replyToId;
}

function resolvePassiveMsgIdForTarget(accountId: string, scope: string, targetId: string): string | undefined {
  const latest = getLimiter(accountId).latestInbound(targetKey(scope, targetId));
  return resolvePassiveMsgId(accountId, latest);
}

/**
 * 发送前决定这一次带哪个 msg_id，是唯一的决定点。
 * 优先用调用方指定的；没有指定的取该会话最近一条入站消息，
 * 指定的已不能用时同样改为借用。
 * 返回 undefined 表示这一次不带 msg_id（主动消息）；replyToId 为 null 表示明确不带。
 */
export function pickPassiveMsgId(
  accountId: string,
  replyToId: string | null | undefined,
  scope: string,
  targetId: string,
): string | undefined {
  if (replyToId === null) return undefined;
  return resolvePassiveMsgId(accountId, replyToId)
    ?? resolvePassiveMsgIdForTarget(accountId, scope, targetId);
}

/**
 * 判断一次发送是否被平台以 msg_id 无效拒绝；是则把该 msg_id 标记为失效。
 * 调用方据此决定是否去掉 msg_id 重发一次。
 */
export function handleMsgIdRejection(
  accountId: string,
  replyToId: string | null | undefined,
  result: SendResult,
): boolean {
  if (!replyToId || !isMsgIdRejected(result)) return false;
  getLimiter(accountId).markInvalid(replyToId);
  return true;
}

/**
 * 带被动回复降级的发送，文本和媒体共用。
 *
 * 先决定这一次带哪个 msg_id 并发送。平台拒绝 msg_id 时标记它失效，
 * 再明确不带 msg_id 重发一次。其他失败不重发：无法确认平台是否已经收到，
 * 重发可能产生重复消息。
 *
 * 失败可以用两种方式表示：send 抛出错误，或 send 的返回值经 failureOf 得到失败信息。
 *
 * 结果的约定：
 * - send 的返回值原样返回，包括 failureOf 判定为失败、但不是 msg_id 被拒的情况。
 * - send 抛出的错误如果不是 msg_id 被拒，原样抛出，由调用方决定如何转成结果；重发那一次也一样。
 * */
export async function sendWithMsgIdFallback<T>(params: {
  accountId: string;
  scope: string;
  targetId: string;
  replyToId?: string | null;
  /** 发送一次；msgId 为 null 表示明确不带 msg_id */
  send: (msgId: string | null) => Promise<T>;
  /** 从 send 的返回值里取出失败信息；发送成功时返回 undefined。不提供时只识别抛出的错误 */
  failureOf?: (result: T) => SendResult | undefined;
  /** 平台拒绝 msg_id、即将重发时调用 */
  onResend?: () => void;
}): Promise<T> {
  const msgId = pickPassiveMsgId(params.accountId, params.replyToId, params.scope, params.targetId);
  try {
    const result = await params.send(msgId ?? null);
    const failure = params.failureOf?.(result);
    if (!failure || !handleMsgIdRejection(params.accountId, msgId, failure)) return result;
  } catch (err) {
    if (!handleMsgIdRejection(params.accountId, msgId, describeSendError(err))) throw err;
  }
  params.onResend?.();
  return params.send(null);
}
