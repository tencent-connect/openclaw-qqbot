import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { QQBot } from '@tencent-connect/qqbot-nodejs';
import { WebSocketServer } from 'ws';

const f = vi.hoisted(() => ({ dir: '', gateways: new Map<string, { bot: QQBot }>(), inbound: vi.fn() }));
vi.mock('../src/runtime.js', () => ({ getQQBotRuntime: () => ({}) }));
vi.mock('../src/config.js', () => ({ DEFAULT_ACCOUNT_ID: 'default' }));
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => ({}) }));
vi.mock('../src/bot-instance.js', () => ({ buildUserAgent: () => 'qqbot-recovery-test' }));
vi.mock('../src/gateway/middleware-setup.js', () => ({ setupMiddlewares: vi.fn() }));
vi.mock('../src/gateway/event-handlers.js', () => ({ handleMessage: f.inbound, handleInteraction: vi.fn() }));
vi.mock('../src/adapter/webhook.js', () => ({ createPluginWebhookAdapter: vi.fn() }));
vi.mock('../src/features/ref-index-store.js', () => ({ getPersistedRefIndexStore: vi.fn() }));
vi.mock('../src/features/msgid-cache.js', () => ({ getCachedMsgId: vi.fn() }));
vi.mock('../src/utils/platform.js', () => ({ getQQBotDataDir: () => f.dir }));
vi.mock('../src/utils/plugin-logger.js', () => ({
  createPluginLogger: () => {
    const log = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), child: () => log };
    return log;
  },
}));
vi.mock('../src/outbound/outbound-service.js', () => ({
  registerGateway: (id: string, gateway: { bot: QQBot }) => f.gateways.set(id, gateway),
  getGateway: (id: string) => f.gateways.get(id),
  unregisterGateway: (id: string) => f.gateways.delete(id),
}));
vi.mock('../src/features/credential-backup.js', () => ({ saveCredentialBackup: vi.fn() }));
vi.mock('../src/features/update-checker.js', () => ({ triggerUpdateCheck: vi.fn() }));
vi.mock('../src/features/approval-handler.js', () => ({
  QQBotApprovalHandler: class { start = vi.fn(); stop = vi.fn(); },
  registerApprovalHandler: vi.fn(), getApprovalHandler: vi.fn(), unregisterApprovalHandler: vi.fn(),
}));
import { runAccountGateway } from '../src/gateway/lifecycle.js';
import type { StartAccountContext } from '../src/gateway/lifecycle.js';

let server: WebSocketServer | undefined;
const controllers: AbortController[] = [];
afterEach(async () => {
  for (const controller of controllers.splice(0)) controller.abort();
  for (const ws of server?.clients ?? []) ws.terminate();
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  vi.restoreAllMocks();
  f.gateways.clear();
  if (f.dir) await rm(f.dir, { recursive: true, force: true });
});

// QQ gateway close code for a banned bot: the SDK treats it as unrecoverable and rejects start().
const FATAL_CLOSE_BANNED = 4915;

/**
 * Local gateway that answers IDENTIFY/RESUME with READY/RESUMED, or closes with a fatal code.
 * Reconnect backoff is compressed so recovery runs in milliseconds.
 */
async function startLocalGateway() {
  f.dir = await mkdtemp(join(tmpdir(), 'qqbot-recovery-'));
  f.inbound.mockClear();
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const sockets: import('ws').WebSocket[] = [];
  const gateway = { online: true, banned: false, failures: 0 };
  server.on('connection', ws => {
    sockets.push(ws);
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 100_000 } }));
    ws.on('message', raw => {
      const { op } = JSON.parse(raw.toString());
      if (op !== 2 && op !== 6) return;
      if (gateway.banned) {
        ws.close(FATAL_CLOSE_BANNED, 'banned');
        return;
      }
      ws.send(JSON.stringify({ op: 0, t: op === 6 ? 'RESUMED' : 'READY', s: 1, d: { session_id: 'synthetic-session' } }));
    });
  });
  const url = `ws://127.0.0.1:${address.port}`;
  const originalStart = QQBot.prototype.start;
  vi.spyOn(QQBot.prototype, 'start').mockImplementation(function (this: QQBot, signal) {
    vi.spyOn(this.tokenManager, 'getAccessToken').mockResolvedValue('synthetic-token');
    vi.spyOn(this.messageApi, 'getGatewayUrl').mockImplementation(async () => {
      if (!gateway.online) {
        gateway.failures++;
        throw new Error('simulated gateway outage');
      }
      return url;
    });
    return originalStart.call(this, signal);
  });
  // Compress backoff only; exercise real SDK, wrapper, socket I/O and host-facing status.
  const realSetTimeout = globalThis.setTimeout;
  const compressBackoff = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
    realSetTimeout(callback, [1000, 2000, 5000, 10_000, 30_000, 60_000].includes(delay ?? -1) ? 1 : delay, ...args);
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(compressBackoff as unknown as typeof setTimeout);
  let status: Record<string, unknown> = {};
  const start = () => {
    const controller = new AbortController(); controllers.push(controller);
    const ctx: StartAccountContext = {
      account: { accountId: 'default', appId: 'synthetic', clientSecret: 'synthetic', enabled: true, secretSource: 'config', markdownSupport: true, userAgentSuffix: '', processingTimeoutMs: 0, config: {} },
      cfg: {}, abortSignal: controller.signal,
      getStatus: () => status,
      setStatus: next => { status = { ...status, ...next }; },
    };
    return runAccountGateway(ctx);
  };
  const lastSocket = () => sockets[sockets.length - 1];
  const deliverMessage = (content: string) => lastSocket().send(JSON.stringify({
    op: 0, t: 'C2C_MESSAGE_CREATE', s: 2,
    d: { id: 'synthetic-message', content, timestamp: new Date().toISOString(), author: { user_openid: 'synthetic-user' } },
  }));
  return { gateway, start, getStatus: () => status, deliverMessage };
}

it('reports the real SDK disconnect and recovers in place while the SDK keeps reconnecting', async () => {
  const { gateway, start, getStatus, deliverMessage } = await startLocalGateway();
  const run = start();
  await vi.waitFor(() => expect(getStatus()).toMatchObject({ running: true, connected: true }));
  gateway.online = false;
  for (const ws of server!.clients) ws.terminate();
  await vi.waitFor(() => expect(getStatus()).toMatchObject({ running: true, connected: false, lastDisconnect: { error: 'WebSocket closed: 1006' } }));
  // Gateway discovery keeps failing; the SDK retries without a budget and the account stays running.
  await vi.waitFor(() => expect(gateway.failures).toBeGreaterThan(0));
  expect(getStatus().lastError).toBe('simulated gateway outage');
  gateway.online = true;
  await vi.waitFor(() => expect(getStatus()).toMatchObject({ running: true, connected: true, lastError: null }));
  deliverMessage('hello after recovery');
  await vi.waitFor(() => expect(f.inbound).toHaveBeenCalledOnce());
  expect(f.inbound.mock.calls[0][1]).toMatchObject({ content: 'hello after recovery' });
  controllers[0].abort(); await run;
  expect(getStatus()).toMatchObject({ running: false, connected: false });
});

it('exits with an error on a fatal gateway close and releases the account for a restart', async () => {
  const { gateway, start, getStatus, deliverMessage } = await startLocalGateway();
  gateway.banned = true;
  const first = start().catch(error => error as Error);
  await vi.waitFor(() => expect(getStatus()).toMatchObject({ running: false, connected: false }));
  expect(await first).toEqual(expect.objectContaining({ message: expect.stringMatching(/4915/) }));
  expect(getStatus()).toMatchObject({
    lastError: 'Gateway closed (4915): banned',
    lastDisconnect: { error: 'WebSocket closed: 4915 banned (reconnecting stopped)' },
  });
  expect(f.gateways.size).toBe(0);
  gateway.banned = false;
  const restarted = start();
  await vi.waitFor(() => expect(getStatus()).toMatchObject({ running: true, connected: true, lastError: null }));
  deliverMessage('hello after restart');
  await vi.waitFor(() => expect(f.inbound).toHaveBeenCalledOnce());
  expect(f.inbound.mock.calls[0][1]).toMatchObject({ content: 'hello after restart' });
  controllers[1].abort(); await restarted;
  expect(getStatus()).toMatchObject({ running: false, connected: false });
});
