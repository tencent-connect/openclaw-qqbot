/**
 * 撤回前的归属校验
 *
 * QQ 只允许机器人撤回自己发的消息。本地记录能证明归属时就提前拦下并说明原因；
 * 本地没有记录（已淘汰、旧版本插件发出的消息）时放行，由平台判断。
 */

/** 本地消息记录里与归属有关的字段 */
export type RecallRecord = {
  messageId?: unknown;
  isBot?: unknown;
  scope?: unknown;
  /** 会话对方；旧记录没有这个字段 */
  targetId?: unknown;
};

export type RecallOwnershipDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function checkRecallOwnership(input: {
  record?: RecallRecord | undefined;
  conversation: { scope: string; targetId: string };
}): RecallOwnershipDecision {
  const record = input.record;
  // 没有本地记录：交给平台判断
  if (!record) return { allowed: true };

  const messageId = text(record.messageId) ?? 'unknown';
  if (record.isBot !== true) {
    return {
      allowed: false,
      reason: `the message ${messageId} was sent by a user; qqbot can only unsend messages the bot itself sent`,
    };
  }

  // 旧记录可能只有其中一个字段；有的字段逐一比较，都一致才通过
  const recordScope = text(record.scope);
  const recordTargetId = text(record.targetId);
  if (
    (recordScope !== undefined && recordScope !== input.conversation.scope) ||
    (recordTargetId !== undefined && recordTargetId !== input.conversation.targetId)
  ) {
    return {
      allowed: false,
      reason: `the message ${messageId} belongs to another conversation; unsend it from that conversation instead`,
    };
  }

  return { allowed: true };
}

/**
 * 平台撤回报错的补充说明。
 * 只在平台原因不够明确时返回一句话，其余返回 undefined。
 */
export function describeRecallFailure(platformMessage: string): string | undefined {
  // QQ 对“不是机器人自己发的消息”和“无效消息 ID”返回同一个错误码
  if (platformMessage.includes('请求参数msgid无效') || platformMessage.includes('40061002')) {
    return 'QQ rejected this message id: it is not a message the bot itself sent, it is not a valid message id, or it was sent to a different conversation (check the target). Use the id returned when the bot sent the message.';
  }
  return undefined;
}
