/**
 * 入站去重能力加载
 *
 * 探测宿主是否提供 openclaw/plugin-sdk/persistent-dedupe。
 * 宿主没有提供、或模块加载失败时返回 null，调用方应照常处理消息。
 */
import type { ChannelReplayClaimResult, ChannelReplayGuardParams } from 'openclaw/plugin-sdk/persistent-dedupe';

/** 去重窗口 24 小时，内存最多保留 1000 条，磁盘最多保留 10000 条。 */
const DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
const MEMORY_MAX_SIZE = 1_000;
const STORE_MAX_ENTRIES = 10_000;

export type InboundDedupeEvent = {
  accountId: string;
  messageId: string;
};

export type InboundDedupeGuard = {
  claim: (event: InboundDedupeEvent) => Promise<ChannelReplayClaimResult>;
};

const guardParams: ChannelReplayGuardParams<InboundDedupeEvent> = {
  dedupe: {
    pluginId: 'openclaw-qqbot',
    namespacePrefix: 'qqbot.dedup',
    ttlMs: DEDUP_TTL_MS,
    memoryMaxSize: MEMORY_MAX_SIZE,
    stateMaxEntries: STORE_MAX_ENTRIES,
  },
  buildReplayKey: (event) => `${event.accountId}:${event.messageId}`,
};

let guardPromise: Promise<InboundDedupeGuard | null> | null = null;

/** 首次使用时加载宿主的去重能力并缓存结果；宿主没有提供时返回 null。 */
export function loadInboundDedupeGuard(): Promise<InboundDedupeGuard | null> {
  guardPromise ??= (async () => {
    const mod = await import('openclaw/plugin-sdk/persistent-dedupe') as unknown as
      Partial<typeof import('openclaw/plugin-sdk/persistent-dedupe')>;
    return typeof mod.createChannelReplayGuard === 'function'
      ? mod.createChannelReplayGuard(guardParams)
      : null;
  })().catch(() => null);
  return guardPromise;
}
