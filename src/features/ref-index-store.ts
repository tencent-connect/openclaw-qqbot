/**
 * 消息记录（引用索引）
 *
 * QQ 引用消息的入站事件只带引用键（REFIDX_xxx），被引用消息的内容必须本地留存才能回查。
 * 机器人发出的消息也记在这里，撤回前用它确认目标是不是机器人自己在这个会话里发的。
 *
 * 设计：
 *   - 数据存放在宿主的插件状态存储里（键值存储，命名空间 qqbot-ref-index），由宿主负责持久化和容量
 *   - 记录原样使用 SDK 的结构，另加一个版本字段（REF_INDEX_RECORD_VERSION）
 *   - 内存里保留一份镜像：SDK 的引用解析和引用段拼装需要同步读取
 *   - 写入先更新内存，再按顺序排队写入宿主存储；入站处理不等待落盘
 *   - 启动时从宿主存储读回镜像；旧版本留下的 JSONL 文件在首次启动时导入一次
 *   - 没有宿主运行时（仅发送模式、测试）时只在内存里保存
 *
 * 实现 SDK 的 RefIndexStore 接口，可直接通过 `quoteRef({ store })` 注入。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { RefEntry, RefIndexStore, ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { getQQBotDataDir } from '../utils/platform.js';
import { createPluginLogger } from '../utils/plugin-logger.js';
const log = createPluginLogger({ prefix: '[ref-index]' });

// ── 常量 ──

/** 宿主存储里的命名空间；所有账户共用，键里带账户 ID */
const NAMESPACE = 'qqbot-ref-index';
/** 宿主存储里所有账户合计保留的条数上限；每个账户的内存镜像也以它为上限 */
const DEFAULT_MAX_ENTRIES = 50_000;
/** 旧版本的记录文件名 */
const LEGACY_FILENAME = 'ref-index.jsonl';
/** 键里账户 ID 与引用键之间的分隔符 */
const KEY_SEPARATOR = '\n';

/** 宿主键值存储里本模块用到的操作；抽出接口便于替换和测试 */
export type RefIndexBacking = {
  register(key: string, value: unknown): Promise<unknown>;
  entries(): Promise<Array<{ key: string; value: unknown; createdAt?: number }>>;
};

/** 写进宿主存储的记录里版本字段的名字 */
const RECORD_VERSION_FIELD = 'recordVersion';
/**
 * 记录格式的当前版本。以后调整记录结构时递增它；读取时按这个字段区分新旧记录，
 * 没有这个字段的记录是加版本之前写入的，结构与版本 1 相同。
 */
export const REF_INDEX_RECORD_VERSION = 1;

/**
 * 把记录转成写进宿主存储的样子：纯 JSON，并带上版本字段。
 * 宿主拒绝带 undefined 字段的值。SDK 写入的记录里，没有用户名等可选信息时字段值就是 undefined；
 * 内存里的记录保持 SDK 的原样。转不了时返回 undefined，这条不写入。
 */
function toStoredValue(entry: RefEntry): RefEntry | undefined {
  try {
    const plain = JSON.parse(JSON.stringify(entry)) as RefEntry;
    return { ...plain, [RECORD_VERSION_FIELD]: REF_INDEX_RECORD_VERSION };
  } catch {
    return undefined;
  }
}

type RefIndexStoreOptions = {
  /** 内存镜像的条数上限 */
  maxEntries?: number;
  /** 旧版本记录文件的路径；存在时导入后改名 */
  legacyFilePath?: string;
};

// ── 记录存储 ──

export class RefIndexRecordStore implements RefIndexStore {
  private readonly memory = new Map<string, RefEntry>();
  /** 消息 ID → 最近写入它的引用键；让按消息 ID 的查找不用遍历全部记录 */
  private readonly keyByMessageId = new Map<string, string>();
  /** 启动之后由 set 写入、且仍在内存里的引用键；回读和旧文件导入都不覆盖这些记录 */
  private readonly freshKeys = new Set<string>();
  private readonly maxEntries: number;
  private readonly prefix: string;
  private readonly legacyFilePath: string;
  /** 启动回读（含旧文件导入）完成的标记 */
  private readonly ready: Promise<void>;
  /** 排队中的写入；不会变成拒绝状态 */
  private writes: Promise<void> = Promise.resolve();

  constructor(
    private readonly accountId: string,
    private readonly backing: RefIndexBacking | null,
    options: RefIndexStoreOptions = {},
  ) {
    this.maxEntries = Math.max(options.maxEntries ?? DEFAULT_MAX_ENTRIES, 1);
    this.prefix = `${accountId}${KEY_SEPARATOR}`;
    this.legacyFilePath = options.legacyFilePath ?? path.join(getQQBotDataDir('data', accountId), LEGACY_FILENAME);
    this.ready = this.hydrate();
  }

  /** SDK 引用解析中间件用到的同步读取 */
  get(key: string): RefEntry | undefined {
    return this.memory.get(key);
  }

  /** SDK 中间件和网关写入记录时调用；立即更新内存，落盘在后台进行 */
  set(key: string, entry: RefEntry): void {
    this.remember(key, entry);
    const backing = this.backing;
    const value = toStoredValue(entry);
    if (backing && value) {
      const storageKey = this.storageKey(key);
      this.enqueue(() => backing.register(storageKey, value));
    }
  }

  /** 按消息 ID 找记录；同一个 ID 有多条时取最近写入的那条 */
  findByMessageId(messageId: string): RefEntry | undefined {
    const key = this.keyByMessageId.get(messageId);
    return key === undefined ? undefined : this.memory.get(key);
  }

  /** 当前内存中的条数 */
  get size(): number {
    return this.memory.size;
  }

  /** 是否接上了宿主存储 */
  get isPersistent(): boolean {
    return this.backing !== null;
  }

  /** 等待启动回读完成 */
  async whenReady(): Promise<void> {
    await this.ready;
  }

  /** 等待排队中的写入全部结束 */
  async flush(): Promise<void> {
    await this.ready;
    // 等待期间可能有新的写入入队，所以等到队列不再变化为止
    for (let pending = this.writes; ; pending = this.writes) {
      await pending;
      if (pending === this.writes) return;
    }
  }

  private storageKey(refKey: string): string {
    return `${this.prefix}${refKey}`;
  }

  /** 写入串行执行；一次失败只记日志，不影响后面的写入 */
  private enqueue(task: () => Promise<unknown>): void {
    this.writes = this.writes
      .then(task)
      .then(() => undefined)
      .catch((err: unknown) => {
        log.error(`write failed (${this.accountId}): ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** 写入内存镜像，并维护消息 ID 索引 */
  private remember(refKey: string, entry: RefEntry): void {
    const existing = this.memory.get(refKey);
    if (existing) {
      this.memory.delete(refKey);
      this.dropMessageIdIndex(refKey, existing);
    } else if (this.memory.size >= this.maxEntries) {
      this.evictOldest();
    }
    this.memory.set(refKey, entry);
    this.freshKeys.add(refKey);
    if (typeof entry.messageId === 'string' && entry.messageId !== '') {
      this.keyByMessageId.set(entry.messageId, refKey);
    }
  }

  /** 容量已满时淘汰最旧的记录（Map 的迭代顺序即插入顺序） */
  private evictOldest(): void {
    const oldest = this.memory.keys().next().value;
    if (oldest === undefined) return;
    const evicted = this.memory.get(oldest);
    this.memory.delete(oldest);
    this.freshKeys.delete(oldest);
    if (evicted) this.dropMessageIdIndex(oldest, evicted);
  }

  /** 只有索引仍指向这个引用键时才移除；指向别的键说明有更新的记录 */
  private dropMessageIdIndex(refKey: string, entry: RefEntry): void {
    if (typeof entry.messageId === 'string' && this.keyByMessageId.get(entry.messageId) === refKey) {
      this.keyByMessageId.delete(entry.messageId);
    }
  }

  /** 启动回读：不覆盖构造之后已经写入内存的记录 */
  private async hydrate(): Promise<void> {
    const backing = this.backing;
    if (!backing) return;
    try {
      const stored = await backing.entries();
      stored.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
      for (const item of stored) {
        if (!item.key.startsWith(this.prefix)) continue;
        const entry = item.value as RefEntry | undefined;
        if (entry && typeof entry === 'object') {
          this.recall(item.key.slice(this.prefix.length), entry);
        }
      }
      await this.importLegacyFile();
    } catch (err) {
      log.error(`hydrate failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * 把读回的记录放进内存；按写入时间从旧到新调用，所以同一个引用键、同一个消息 ID 都是后来者生效。
   * 启动之后由 set 新写入的记录不会被覆盖。
   */
  private recall(refKey: string, entry: RefEntry): void {
    if (this.freshKeys.has(refKey)) return;
    const existing = this.memory.get(refKey);
    if (existing) {
      this.memory.delete(refKey);
      this.dropMessageIdIndex(refKey, existing);
    } else if (this.memory.size >= this.maxEntries) {
      this.evictOldest();
    }
    this.memory.set(refKey, entry);
    const messageId = entry.messageId;
    if (typeof messageId === 'string' && messageId !== '') {
      const current = this.keyByMessageId.get(messageId);
      if (current === undefined || !this.freshKeys.has(current)) {
        this.keyByMessageId.set(messageId, refKey);
      }
    }
  }

  /**
   * 旧版本把记录写在 JSONL 文件里。首次启动时导入宿主存储，全部写入后把文件改名；
   * 有写入失败时保留文件，下次启动重试。
   */
  private async importLegacyFile(): Promise<void> {
    const file = this.legacyFilePath;
    const backing = this.backing;
    if (!backing || !fs.existsSync(file)) return;

    const rows: Array<{ key: string; value: RefEntry; writtenAt: number }> = [];
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line) as { k?: unknown; v?: unknown; t?: unknown };
        if (typeof row.k === 'string' && row.v && typeof row.v === 'object') {
          rows.push({ key: row.k, value: row.v as RefEntry, writtenAt: typeof row.t === 'number' ? row.t : 0 });
        }
      } catch {
        // 跳过损坏的行
      }
    }
    rows.sort((left, right) => left.writtenAt - right.writtenAt);
    let attempted = 0;
    let failed = 0;
    for (const row of rows) {
      // 启动之后已经重新写入的记录比旧文件新
      if (this.freshKeys.has(row.key)) continue;
      attempted += 1;
      try {
        const value = toStoredValue(row.value);
        if (!value) throw new Error('record is not JSON-serializable');
        await backing.register(this.storageKey(row.key), value);
      } catch (err) {
        failed += 1;
        log.warn(`legacy record not written (${row.key}): ${err instanceof Error ? err.message : String(err)}`);
      }
      // 没写进宿主存储的记录也先放进内存，本次运行里仍然可用
      this.recall(row.key, row.value);
    }
    if (failed > 0) {
      // 保留文件，下次启动时补写；重复写入同一条记录没有副作用
      log.warn(`legacy records partially imported (${attempted - failed} of ${attempted}); will retry on next start`);
      return;
    }
    fs.rmSync(`${file}.migrated`, { force: true });
    fs.renameSync(file, `${file}.migrated`);
    if (attempted > 0) log.info(`imported ${attempted} records from ${file}`);
  }
}

// ── 账户 → 存储实例 ──

const stores = new Map<string, RefIndexRecordStore>();
/** 由账户 ID 取出对应的宿主存储；未接入宿主时返回 null */
let resolveBacking: (accountId: string) => RefIndexBacking | null = () => null;

/** 打开宿主的键值存储；没有这个接口或打开失败时返回 null，记录只在内存里保存 */
function createBackingResolver(runtime: unknown): (accountId: string) => RefIndexBacking | null {
  let cached: RefIndexBacking | null | undefined;
  return () => {
    if (cached !== undefined) return cached;
    try {
      const state = (runtime as { state?: { openKeyedStoreV2?: unknown } } | null)?.state;
      const open = state?.openKeyedStoreV2;
      const opened = typeof open === 'function'
        ? (open as (options: { namespace: string; maxEntries: number }) => unknown)
            .call(state, { namespace: NAMESPACE, maxEntries: DEFAULT_MAX_ENTRIES })
        : null;
      cached = isBacking(opened) ? opened : null;
    } catch (err) {
      // 打开可能只是暂时失败，不缓存结果，下一个账户会再试
      log.warn(`keyed store unavailable; message records stay in memory: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (cached === null) log.warn('host has no keyed store support; message records stay in memory');
    return cached;
  };
}

function isBacking(value: unknown): value is RefIndexBacking {
  const candidate = value as Partial<RefIndexBacking> | null | undefined;
  return typeof candidate?.register === 'function' && typeof candidate?.entries === 'function';
}

/**
 * 被引用消息的本地记录。
 * 消息自带引用内容时 SDK 不带记录（source 为 msg_elements），这时用引用键再查一次。
 */
export function resolveQuotedRefEntry(quote: ResolvedQuote, accountId: string): RefEntry | undefined {
  if (quote.entry) return quote.entry;
  if (quote.source === 'none') return undefined;
  return getPersistedRefIndexStore(accountId).get(quote.refKey);
}

/**
 * 接入宿主运行时。之后创建的记录存储会写入宿主的插件状态存储。
 * 必须在任何记录存储被取走之前调用：这里会丢弃之前创建的实例，已经交给 SDK 中间件的旧实例不会再接入宿主。
 */
export function bindRefIndexStoreToRuntime(runtime: unknown): void {
  resolveBacking = createBackingResolver(runtime);
  // 之前创建的存储没有接入宿主，丢弃后按需重建
  stores.clear();
}

/** 替换宿主存储的来源（测试或嵌入场景使用） */
export function setRefIndexBackingResolver(resolver: (accountId: string) => RefIndexBacking | null): void {
  resolveBacking = resolver;
  stores.clear();
}

/**
 * 获取按 accountId 隔离的记录存储。每个账户一份内存镜像，宿主存储里用键前缀区分账户。
 */
export function getPersistedRefIndexStore(accountId: string): RefIndexRecordStore {
  let store = stores.get(accountId);
  if (!store) {
    store = new RefIndexRecordStore(accountId, resolveBacking(accountId));
    stores.set(accountId, store);
  }
  return store;
}

/** 等待所有账户排队中的写入结束；进程退出前调用 */
export async function flushAllRefIndexStores(): Promise<void> {
  await Promise.all([...stores.values()].map((store) => store.flush()));
}

/** 等待某个账户排队中的写入结束；账户停止时调用 */
export async function flushRefIndexStore(accountId: string): Promise<void> {
  await stores.get(accountId)?.flush();
}
