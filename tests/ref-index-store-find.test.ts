/**
 * 消息记录（引用索引）：宿主存储 + 内存镜像
 *
 * 覆盖：
 *   - 写入立即进入内存，并排队写入宿主存储；flush 等待写入结束
 *   - 按消息 ID 查找，同一个 ID 取最近写入的记录
 *   - 启动时从宿主存储读回；回读不覆盖读回期间新写入的记录
 *   - 旧版本的 JSONL 文件导入一次后改名；写入失败的记录保留到下次启动重试
 *   - 按消息 ID 查找在回读之后仍然取最近写入的记录
 *   - 没有宿主存储时只在内存里保存
 *   - 一次写入失败不影响后面的写入
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, it as test } from 'vitest';
import type { RefEntry } from '@tencent-connect/qqbot-nodejs';
import {
  RefIndexRecordStore,
  bindRefIndexStoreToRuntime,
  getPersistedRefIndexStore,
  setRefIndexBackingResolver,
  type RefIndexBacking,
} from '../src/features/ref-index-store.js';

type Row = { key: string; value: unknown; createdAt: number };

/** 宿主写入前的检查：任何字段都不能是 undefined、函数这类转不成 JSON 的值 */
function assertPlainJson(value: unknown, path: string): void {
  if (value === null) return;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return;
  if (type === 'number') {
    assert.ok(Number.isFinite(value), `${path} is not a finite number`);
    return;
  }
  assert.equal(type, 'object', `${path} is not JSON-serializable`);
  for (const [field, child] of Object.entries(value as object)) {
    assert.notEqual(child, undefined, `${path}.${field} is undefined`);
    assertPlainJson(child, `${path}.${field}`);
  }
}

/** 宿主键值存储的内存替身；可以设置写入前的等待和下一次写入失败 */
function fakeBacking(seed: Row[] = []) {
  const rows = new Map(seed.map((row) => [row.key, { ...row } as Row]));
  let gate: Promise<void> = Promise.resolve();
  let failNext = false;
  let failing = false;
  const backing: RefIndexBacking & { rows: Map<string, Row> } = {
    rows,
    register: async (key, value) => {
      await gate;
      if (failNext || failing) {
        failNext = false;
        throw new Error('host store busy');
      }
      assertPlainJson(value, key);
      rows.set(key, { key, value, createdAt: rows.size + 1 });
    },
    entries: async () => [...rows.values()],
  };
  return {
    backing,
    holdWrites: (promise: Promise<void>) => { gate = promise; },
    failNextWrite: () => { failNext = true; },
    failWrites: (on: boolean) => { failing = on; },
  };
}

const entry = (messageId: string, content = 'hi'): RefEntry => ({ messageId, senderId: 'app', content, timestamp: '' });
/** 写进宿主存储的记录：带上版本字段 */
const stored = (record: RefEntry): RefEntry => ({ ...record, recordVersion: 1 });

let dir: string | undefined;

/** 指定一个不存在的旧文件路径，避免读到真实的数据目录 */
function noLegacyFile(): string {
  dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ref-index-'));
  return path.join(dir, 'ref-index.jsonl');
}

afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  setRefIndexBackingResolver(() => null);
});

test('写入立即进入内存，并写入宿主存储；键里带账户 ID', async () => {
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', entry('m1'));
  assert.deepEqual(store.get('REFIDX_1'), entry('m1'));

  await store.flush();
  assert.deepEqual(host.backing.rows.get('acc-1\nREFIDX_1')?.value, stored(entry('m1')));
});

test('同一个引用键再次写入时覆盖，旧的消息 ID 不再找到', async () => {
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', entry('m1'));
  store.set('REFIDX_1', entry('m2'));

  assert.equal(store.findByMessageId('m1'), undefined);
  assert.equal(store.findByMessageId('m2')?.messageId, 'm2');
  await store.flush();
  assert.equal(host.backing.rows.size, 1);
});

test('同一个消息 ID 有多条记录时取最近写入的那条', () => {
  const store = new RefIndexRecordStore('acc-1', null);

  store.set('REFIDX_1', entry('m1', 'old'));
  store.set('REFIDX_2', entry('m1', 'new'));

  assert.equal(store.findByMessageId('m1')?.content, 'new');
});

test('最旧的记录被淘汰后，按消息 ID 不再找到它', () => {
  const store = new RefIndexRecordStore('acc-1', null, { maxEntries: 100 });
  for (let i = 1; i <= 101; i++) {
    store.set(`REFIDX_${i}`, entry(`m${i}`));
  }

  assert.equal(store.findByMessageId('m1'), undefined);
  assert.equal(store.findByMessageId('m101')?.messageId, 'm101');
});

test('宿主存储第一次打开失败后，下一个账户仍会重新打开', async () => {
  const host = fakeBacking();
  let attempts = 0;
  const state = {
    openKeyedStoreV2: () => {
      attempts += 1;
      if (attempts === 1) throw new Error('host store busy');
      return host.backing;
    },
  };
  bindRefIndexStoreToRuntime({ state });

  assert.equal(getPersistedRefIndexStore('acc-1').isPersistent, false);
  const store = getPersistedRefIndexStore('acc-2');
  assert.equal(store.isPersistent, true);

  store.set('REFIDX_1', entry('m1'));
  await store.flush();
  assert.deepEqual(host.backing.rows.get('acc-2\nREFIDX_1')?.value, stored(entry('m1')));
});

test('新实例启动时从宿主存储读回，并且只读自己账户的记录', async () => {
  const host = fakeBacking([
    { key: 'acc-1\nREFIDX_1', value: entry('m1'), createdAt: 1 },
    { key: 'acc-2\nREFIDX_2', value: entry('m2'), createdAt: 2 },
  ]);
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });
  await store.whenReady();

  assert.deepEqual(store.get('REFIDX_1'), entry('m1'));
  assert.equal(store.get('REFIDX_2'), undefined);
  assert.equal(store.findByMessageId('m2'), undefined);
});

test('回读不覆盖读回期间新写入的记录', async () => {
  const host = fakeBacking([{ key: 'acc-1\nREFIDX_1', value: entry('old', 'stale'), createdAt: 1 }]);
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const inner = host.backing;
  const slow: RefIndexBacking = {
    register: inner.register,
    // 读回的是新写入之前的快照，并且要等到放行后才返回
    entries: async () => {
      const snapshot = await inner.entries();
      await readGate;
      return snapshot;
    },
  };
  const store = new RefIndexRecordStore('acc-1', slow, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', entry('new', 'fresh'));
  releaseRead();
  await store.whenReady();
  await store.flush();

  assert.equal(store.get('REFIDX_1')?.content, 'fresh');
  assert.deepEqual(inner.rows.get('acc-1\nREFIDX_1')?.value, stored(entry('new', 'fresh')));
});

test('旧版本的 JSONL 文件导入宿主存储后改名', async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ref-index-'));
  const file = path.join(dir, 'ref-index.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({ k: 'REFIDX_1', v: entry('m1', 'first'), t: 2 }),
    JSON.stringify({ k: 'REFIDX_2', v: entry('m2', 'second'), t: 1 }),
    'not json',
  ].join('\n'));
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file });
  await store.whenReady();

  // 按写入时间先后导入，并带上版本字段
  assert.deepEqual([...host.backing.rows.values()].map(row => row.value), [stored(entry('m2', 'second')), stored(entry('m1', 'first'))]);
  assert.equal(store.get('REFIDX_1')?.content, 'first');
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(`${file}.migrated`), true);

  // 再次启动不会重复导入
  const again = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file });
  await again.whenReady();
  assert.equal(host.backing.rows.size, 2);
});

/** 写一个旧版本的记录文件 */
function writeLegacyFile(rows: Array<{ k: string; v: RefEntry; t: number }>): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-ref-index-'));
  const file = path.join(dir, 'ref-index.jsonl');
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
  return file;
}

test('旧文件里同一个引用键出现多次时，最后写入的那条生效', async () => {
  const file = writeLegacyFile([
    { k: 'REFIDX_1', v: entry('m1', 'old'), t: 1 },
    { k: 'REFIDX_1', v: entry('m1', 'new'), t: 2 },
  ]);
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file });
  await store.whenReady();

  assert.equal(store.get('REFIDX_1')?.content, 'new');
  assert.deepEqual(host.backing.rows.get('acc-1\nREFIDX_1')?.value, stored(entry('m1', 'new')));
});

test('旧文件导入时某条写入失败：记录照常放进内存，文件保留下次重试', async () => {
  const file = writeLegacyFile([
    { k: 'REFIDX_1', v: entry('m1'), t: 1 },
    { k: 'REFIDX_2', v: entry('m2'), t: 2 },
  ]);
  const host = fakeBacking();
  host.failNextWrite();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file });
  await store.whenReady();

  assert.deepEqual([...host.backing.rows.keys()], ['acc-1\nREFIDX_2']);
  assert.equal(store.get('REFIDX_1')?.messageId, 'm1');
  assert.equal(fs.existsSync(file), true);
  assert.equal(fs.existsSync(`${file}.migrated`), false);

  // 下次启动把失败的那条补上，然后改名
  await new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file }).whenReady();
  assert.deepEqual([...host.backing.rows.keys()].sort(), ['acc-1\nREFIDX_1', 'acc-1\nREFIDX_2']);
  assert.equal(fs.existsSync(file), false);
});

test('旧文件里同一个引用键出现多次且消息 ID 不同时，旧的消息 ID 不再找到', async () => {
  const file = writeLegacyFile([
    { k: 'REFIDX_1', v: entry('m1', 'old'), t: 1 },
    { k: 'REFIDX_1', v: entry('m2', 'new'), t: 2 },
  ]);
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file });
  await store.whenReady();

  assert.equal(store.get('REFIDX_1')?.messageId, 'm2');
  assert.equal(store.findByMessageId('m1'), undefined);
});

test('读回的记录超过内存上限时，保留最新写入的那些', async () => {
  const host = fakeBacking([
    { key: 'acc-1\nREFIDX_1', value: entry('m1'), createdAt: 1 },
    { key: 'acc-1\nREFIDX_2', value: entry('m2'), createdAt: 2 },
    { key: 'acc-1\nREFIDX_3', value: entry('m3'), createdAt: 3 },
  ]);
  const store = new RefIndexRecordStore('acc-1', host.backing, { maxEntries: 2, legacyFilePath: noLegacyFile() });
  await store.whenReady();

  assert.equal(store.size, 2);
  assert.equal(store.get('REFIDX_1'), undefined);
  assert.equal(store.findByMessageId('m1'), undefined);
  assert.equal(store.get('REFIDX_2')?.messageId, 'm2');
  assert.equal(store.get('REFIDX_3')?.messageId, 'm3');
});

test('旧文件导入全部失败时保留文件，下次启动重试', async () => {
  const file = writeLegacyFile([{ k: 'REFIDX_1', v: entry('m1'), t: 1 }]);
  const host = fakeBacking();
  host.failWrites(true);
  await new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file }).whenReady();
  assert.equal(host.backing.rows.size, 0);
  assert.equal(fs.existsSync(file), true);

  host.failWrites(false);
  await new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: file }).whenReady();
  assert.equal(host.backing.rows.size, 1);
  assert.equal(fs.existsSync(file), false);
});

test('旧文件导入不覆盖读回期间新写入的记录', async () => {
  const file = writeLegacyFile([{ k: 'REFIDX_1', v: entry('old', 'legacy'), t: 1 }]);
  const host = fakeBacking();
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const inner = host.backing;
  const slow: RefIndexBacking = {
    register: inner.register,
    entries: async () => {
      await readGate;
      return inner.entries();
    },
  };
  const store = new RefIndexRecordStore('acc-1', slow, { legacyFilePath: file });

  store.set('REFIDX_1', entry('new', 'fresh'));
  releaseRead();
  await store.whenReady();
  await store.flush();

  assert.equal(store.get('REFIDX_1')?.content, 'fresh');
  assert.deepEqual(inner.rows.get('acc-1\nREFIDX_1')?.value, stored(entry('new', 'fresh')));
});

test('回读的记录按消息 ID 查找时，也取最近写入的那条', async () => {
  const host = fakeBacking([
    { key: 'acc-1\nREFIDX_1', value: entry('m1', 'old'), createdAt: 1 },
    { key: 'acc-1\nREFIDX_2', value: entry('m1', 'new'), createdAt: 2 },
  ]);
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });
  await store.whenReady();

  assert.equal(store.findByMessageId('m1')?.content, 'new');
});

test('值为 undefined 的字段不会写进宿主存储', async () => {
  // SDK 的引用中间件固定带 senderName 字段；私聊消息没有用户名时它的值是 undefined
  const raw = { messageId: 'm1', senderId: 'u1', senderName: undefined, content: 'hi', timestamp: '' } as RefEntry;
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', raw);
  await store.flush();

  assert.equal(host.backing.rows.has('acc-1\nREFIDX_1'), true);
  const stored = host.backing.rows.get('acc-1\nREFIDX_1')!.value as Record<string, unknown>;
  assert.equal('senderName' in stored, false);
  assert.deepEqual(store.get('REFIDX_1'), raw);
});

test('写进宿主存储的记录带版本字段，内存里的记录保持 SDK 的原样', async () => {
  const host = fakeBacking();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });
  const record = { ...entry('m1'), recordVersion: 9 };

  store.set('REFIDX_1', record);
  await store.flush();

  assert.deepEqual(host.backing.rows.get('acc-1\nREFIDX_1')?.value, stored(entry('m1')));
  assert.deepEqual(store.get('REFIDX_1'), record);
});

test('读回没有版本字段的记录', async () => {
  const host = fakeBacking([{ key: 'acc-1\nREFIDX_1', value: entry('m1', 'old format'), createdAt: 1 }]);
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });
  await store.whenReady();

  assert.deepEqual(store.get('REFIDX_1'), entry('m1', 'old format'));
  assert.equal(store.findByMessageId('m1')?.content, 'old format');
});

test('没有宿主存储时只在内存里保存', async () => {
  const store = new RefIndexRecordStore('acc-1', null);

  store.set('REFIDX_1', entry('m1'));
  await store.flush();

  assert.equal(store.isPersistent, false);
  assert.equal(store.findByMessageId('m1')?.messageId, 'm1');
});

test('一次写入失败不影响后面的写入', async () => {
  const host = fakeBacking();
  host.failNextWrite();
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', entry('m1'));
  store.set('REFIDX_2', entry('m2'));
  await store.flush();

  assert.equal(host.backing.rows.has('acc-1\nREFIDX_1'), false);
  assert.deepEqual(host.backing.rows.get('acc-1\nREFIDX_2')?.value, stored(entry('m2')));
});

test('flush 等待排队中的写入结束', async () => {
  const host = fakeBacking();
  let release!: () => void;
  host.holdWrites(new Promise<void>((resolve) => { release = resolve; }));
  const store = new RefIndexRecordStore('acc-1', host.backing, { legacyFilePath: noLegacyFile() });

  store.set('REFIDX_1', entry('m1'));
  let flushed = false;
  const flushing = store.flush().then(() => { flushed = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(flushed, false);

  release();
  await flushing;
  assert.equal(host.backing.rows.size, 1);
});
