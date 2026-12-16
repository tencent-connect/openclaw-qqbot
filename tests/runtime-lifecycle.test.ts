/**
 * 插件退出生命周期
 *
 * 覆盖：
 *   - 注册插件不占用宿主的 SIGINT / SIGTERM，只保留一个 beforeExit 兜底
 *   - 进程退出前，排队中的消息记录写入会全部写入宿主存储
 *   - 宿主停止插件服务时，stop 等到排队中的消息记录写入结束
 *   - 收到信号后宿主的异步清理能够完成
 *
 * 依赖构建产物 dist/index.cjs，运行方式:  npm run build && npm test
 */
import assert from 'node:assert';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'vitest';

const entry = fileURLToPath(new URL('../dist/index.cjs', import.meta.url));

/** 子进程的最长运行时间 */
const CHILD_TIMEOUT_MS = 10_000;
/** 用例的最长运行时间，需大于子进程的超时 */
const TEST_TIMEOUT_MS = 15_000;
/** 等待子进程就绪的轮询间隔 */
const POLL_INTERVAL_MS = 10;
/** 子进程保持事件循环存活的间隔 */
const KEEP_ALIVE_INTERVAL_MS = 1_000;
/** 模拟宿主异步清理的耗时 */
const HOST_CLEANUP_DELAY_MS = 50;
/** 退出前写入的引用索引条数（两个账号各一条） */
const ENTRIES_BEFORE_EXIT = 2;

if (!fs.existsSync(entry)) {
  throw new Error(`missing ${entry}; run "npm run build" before "npm test"`);
}

/** 子进程内的公共初始化：加载构建产物，并记录插件注册的服务 */
const setup = `
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const q = require(${JSON.stringify(entry)});
  const services = [];
  const register = () => q.default.register({
    runtime: { version: '2026.10.6' },
    registerService(service) { services.push(service); },
    registerChannel() {}, registerTool() {},
  });
`;

/** 创建隔离的 HOME 目录，用例结束后删除 */
function isolatedHome(context: TestContext): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-lifecycle-'));
  context.onTestFinished(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

/** 在隔离的子进程里执行一段脚本，返回子进程使用的 HOME 目录 */
function runInChild(context: TestContext, body: string): string {
  const home = isolatedHome(context);
  const child = spawnSync(process.execPath, ['-e', setup + body], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
    timeout: CHILD_TIMEOUT_MS,
    // 子进程自己可能注册了 SIGTERM 处理，超时后必须强制结束
    killSignal: 'SIGKILL',
  });
  assert.equal(child.error, undefined, child.stdout + child.stderr);
  assert.equal(child.status, 0, child.stdout + child.stderr);
  return home;
}

describe('plugin exit lifecycle', () => {
  it('leaves host signals alone and installs one exit fallback when no QQ account is configured', { timeout: TEST_TIMEOUT_MS }, (context) => {
    runInChild(context, `
      const before = Object.fromEntries(['SIGINT', 'SIGTERM', 'beforeExit'].map(s => [s, process.listenerCount(s)]));
      register();
      q.setQQBotRuntime({ version: '2026.10.6' });
      assert.equal(process.listenerCount('SIGINT'), before.SIGINT);
      assert.equal(process.listenerCount('SIGTERM'), before.SIGTERM);
      assert.equal(process.listenerCount('beforeExit'), before.beforeExit + 1);
    `);
  });

  it('writes queued ref index records to the host store before the process exits naturally', { timeout: TEST_TIMEOUT_MS }, (context) => {
    const home = runInChild(context, `
      // 假的宿主存储：写入经由 setImmediate 完成，和真实的异步写入一样会让事件循环保持活动
      const rows = new Map();
      const state = {
        openKeyedStoreV2() {
          return {
            register: (key, value) => new Promise(resolve => setImmediate(() => { rows.set(key, value); resolve(); })),
            entries: async () => [...rows].map(([key, value]) => ({ key, value })),
          };
        },
      };
      register();
      q.setQQBotRuntime({ version: '2026.10.6', state });
      for (const account of ['account-a', 'account-b']) {
        const store = q.getPersistedRefIndexStore(account);
        const value = { messageId: account, content: 'pending quote ' + account };
        store.set('REFIDX-test', value);
        store.set('REFIDX-test', value);
      }
      // 每次 beforeExit 都记下条数，退出前的最后一次为准
      process.on('beforeExit', () => {
        fs.writeFileSync(process.env.HOME + '/host-store-size', String(rows.size));
      });
    `);
    assert.equal(fs.readFileSync(path.join(home, 'host-store-size'), 'utf8'), String(ENTRIES_BEFORE_EXIT));
  });

  it('waits for queued ref index records when the host stops the plugin service', { timeout: TEST_TIMEOUT_MS }, (context) => {
    runInChild(context, `
      // 假的宿主存储：写入延迟一会儿才完成
      const rows = new Map();
      const state = {
        openKeyedStoreV2() {
          return {
            register: (key, value) => new Promise(resolve => setTimeout(() => { rows.set(key, value); resolve(); }, ${HOST_CLEANUP_DELAY_MS})),
            entries: async () => [...rows].map(([key, value]) => ({ key, value })),
          };
        },
      };
      register();
      q.setQQBotRuntime({ version: '2026.10.6', state });
      q.getPersistedRefIndexStore('account-a').set('REFIDX-test', { messageId: 'm1', content: 'pending quote' });
      (async () => {
        await services[0].stop();
        assert.equal(rows.size, 1);
      })();
    `);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // Windows 上发送信号会直接结束子进程，子进程里的处理函数不会执行
    it.skipIf(process.platform === 'win32')(`lets the host finish asynchronous shutdown on ${signal}`, { timeout: TEST_TIMEOUT_MS }, async (context) => {
      const home = isolatedHome(context);
      const child = spawn(process.execPath, ['-e', setup + `
        const keepAlive = setInterval(() => {}, ${KEEP_ALIVE_INTERVAL_MS});
        process.on('${signal}', () => {
          setTimeout(() => {
            fs.writeFileSync(process.env.HOME + '/host-cleanup-complete', '${signal}');
            clearInterval(keepAlive);
          }, ${HOST_CLEANUP_DELAY_MS});
        });
        register();
        process.stdout.write('ready\\n');
      `], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      context.onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
        }
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const exited = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, sig) => {
          resolve({ code, sig });
        });
      });
      // 断言提前失败时也会有人接住这个 Promise，避免多出一个未处理的拒绝
      void exited.catch(() => {});

      const deadline = Date.now() + CHILD_TIMEOUT_MS;
      while (!stdout.includes('ready\n')) {
        assert.equal(child.exitCode, null, stdout + stderr);
        assert.ok(Date.now() < deadline, `plugin registration timed out: ${stderr}`);
        await new Promise((resolve) => {
          setTimeout(resolve, POLL_INTERVAL_MS);
        });
      }

      child.kill(signal);

      assert.deepEqual(await exited, { code: 0, sig: null }, stdout + stderr);
      assert.equal(fs.readFileSync(path.join(home, 'host-cleanup-complete'), 'utf8'), signal);
    });
  }
});
