/**
 * 被动回复限额管理
 *
 * QQ Bot 被动回复有限额（同一条消息最多回复 N 次，超过时间窗口后不能再被动回复）。
 * 当限额耗尽或消息过期时，标记应降级为主动消息（proactive）。
 *
 * 同时记录每个会话最近一条入站消息，发送时没有指定 msg_id 的话就从这里取。
 */

/**
 * 被动回复窗口，c2c 和群聊共用。
 * 平台允许自收到消息起 60 分钟内被动回复，这里取满 1 小时，不留余量。
 */
export const DEFAULT_PASSIVE_REPLY_WINDOW_MS = 60 * 60_000;

/** 最多记住多少个会话的最近一条入站消息，超出后淘汰最早记录的会话 */
const MAX_TRACKED_TARGETS = 1000;

export interface ReplyLimiterConfig {
  /** 每条消息最大被动回复次数（默认 4） */
  limit?: number;
  /** 自收到入站消息起算的被动回复窗口 ms（默认 1 小时） */
  ttlMs?: number;
  /** 最大跟踪消息数（LRU 驱逐，默认 10000） */
  maxTrackedMessages?: number;
}

export interface ReplyLimitResult {
  allowed: boolean;
  remaining: number;
  shouldFallbackToProactive: boolean;
  fallbackReason?: 'expired' | 'invalid' | 'limit_exceeded';
}

interface TrackedMessage {
  count: number;
  firstSeenAt: number;
  /** 平台已拒绝过这条消息的 msg_id，后续不再用于被动回复 */
  invalid: boolean;
}

/**
 * 被动回复限额管理器
 *
 * @example
 * ```ts
 * const limiter = new ReplyLimiter({ limit: 4 });
 * const result = limiter.checkLimit(messageId);
 * if (!result.allowed) {
 *   // 降级为主动消息
 * } else {
 *   limiter.record(messageId);
 *   // 正常被动回复
 * }
 * ```
 */
export class ReplyLimiter {
  private readonly limit: number;
  private readonly ttlMs: number;
  private readonly maxTracked: number;
  private readonly messages = new Map<string, TrackedMessage>();
  /** 会话（scope:targetId）→ 最近一条入站消息的 msg_id */
  private readonly targets = new Map<string, string>();

  constructor(config?: ReplyLimiterConfig) {
    this.limit = config?.limit ?? 4;
    this.ttlMs = config?.ttlMs ?? DEFAULT_PASSIVE_REPLY_WINDOW_MS;
    this.maxTracked = config?.maxTrackedMessages ?? 10_000;
  }

  /**
   * 记录入站消息的到达时间，被动回复窗口从此刻起算。
   * 传入 target 时，同时把它记为该会话最近一条入站消息。
   * 同一条消息重复到达时保留最初记录的到达时间。
   */
  observeInbound(messageId: string, inboundAt: number, target?: string): void {
    if (!Number.isFinite(inboundAt)) return;
    if (!this.messages.has(messageId)) {
      this.evictIfNeeded();
      this.messages.set(messageId, { count: 0, firstSeenAt: inboundAt, invalid: false });
    }
    if (!target) return;
    this.targets.delete(target);
    this.targets.set(target, messageId);
    if (this.targets.size > MAX_TRACKED_TARGETS) {
      const oldest = this.targets.keys().next().value;
      if (oldest !== undefined) this.targets.delete(oldest);
    }
  }

  /**
   * 会话最近一条入站消息的 msg_id；该消息的记录已被淘汰时返回 undefined。
   * 能否用于被动回复由 checkLimit 判断。
   */
  latestInbound(target: string): string | undefined {
    const messageId = this.targets.get(target);
    if (messageId === undefined) return undefined;
    if (!this.messages.has(messageId)) {
      this.targets.delete(target);
      return undefined;
    }
    return messageId;
  }

  /**
   * 标记 msg_id 已被平台拒绝，之后对这条消息只发主动消息
   */
  markInvalid(messageId: string): void {
    const tracked = this.messages.get(messageId);
    if (tracked) {
      tracked.invalid = true;
      return;
    }
    this.evictIfNeeded();
    this.messages.set(messageId, { count: 0, firstSeenAt: Date.now(), invalid: true });
  }

  /**
   * 检查是否允许对指定消息继续被动回复
   */
  checkLimit(messageId: string): ReplyLimitResult {
    const now = Date.now();
    const tracked = this.messages.get(messageId);

    if (!tracked) {
      return { allowed: true, remaining: this.limit, shouldFallbackToProactive: false };
    }

    const refused = (fallbackReason: ReplyLimitResult['fallbackReason']): ReplyLimitResult => ({
      allowed: false,
      remaining: 0,
      shouldFallbackToProactive: true,
      fallbackReason,
    });

    // 窗口过后记录随之作废
    if (now - tracked.firstSeenAt > this.ttlMs) {
      this.messages.delete(messageId);
      return refused('expired');
    }

    if (tracked.invalid) return refused('invalid');

    // 限额检查
    const remaining = Math.max(0, this.limit - tracked.count);
    if (remaining <= 0) return refused('limit_exceeded');

    this.touch(messageId, tracked);
    return { allowed: true, remaining, shouldFallbackToProactive: false };
  }

  /**
   * 记录一次被动回复
   */
  record(messageId: string): void {
    const now = Date.now();
    const tracked = this.messages.get(messageId);

    if (tracked) {
      tracked.count++;
      this.touch(messageId, tracked);
    } else {
      this.evictIfNeeded();
      this.messages.set(messageId, { count: 1, firstSeenAt: now, invalid: false });
    }
  }

  /** 最近使用的记录排到末尾，驱逐时先淘汰最久未用的 */
  private touch(messageId: string, tracked: TrackedMessage): void {
    this.messages.delete(messageId);
    this.messages.set(messageId, tracked);
  }

  private evictIfNeeded(): void {
    if (this.messages.size < this.maxTracked) return;
    const firstKey = this.messages.keys().next().value;
    if (firstKey) this.messages.delete(firstKey);
  }

  /**
   * 获取统计信息
   */
  getStats(): { trackedMessages: number; totalReplies: number } {
    let totalReplies = 0;
    for (const [, v] of this.messages) {
      totalReplies += v.count;
    }
    return { trackedMessages: this.messages.size, totalReplies };
  }

  /**
   * 清除所有跟踪数据
   */
  clear(): void {
    this.messages.clear();
    this.targets.clear();
  }
}
