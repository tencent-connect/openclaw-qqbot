import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayCallbacks } from '../src/gateway/qqbot-gateway.js';
import type { StartAccountContext } from '../src/gateway/lifecycle.js';

const f = vi.hoisted(() => ({
  callbacks: undefined as GatewayCallbacks | undefined,
  finish: undefined as (() => void) | undefined,
  fail: undefined as ((error: Error) => void) | undefined,
  gateways: new Map(),
  handlers: new Map(),
  stop: vi.fn(),
  approvalStart: vi.fn(),
  approvalStop: vi.fn(),
  approvalStarted: true,
  attachNativeRuntime: vi.fn(),
  registerContext: vi.fn(),
  loadNativeApprovalSdk: vi.fn(),
  flushRecords: vi.fn(),
}));
vi.mock('../src/gateway/qqbot-gateway.js', () => ({
  QQBotGateway: class {
    start(callbacks: GatewayCallbacks) {
      f.callbacks = callbacks;
      return new Promise<void>((resolve, reject) => { f.finish = resolve; f.fail = reject; });
    }
    stop = f.stop;
  },
}));
vi.mock('../src/runtime.js', () => ({ getQQBotRuntime: () => ({}) }));
vi.mock('../src/config.js', () => ({ DEFAULT_ACCOUNT_ID: 'default' }));
vi.mock('../src/adapter/resolve.js', () => ({ getAdapters: () => ({}) }));
vi.mock('../src/utils/plugin-logger.js', () => ({
  createPluginLogger: () => {
    const log = { info: vi.fn(), debug: vi.fn(), error: vi.fn(), child: () => log };
    return log;
  },
}));
vi.mock('../src/outbound/outbound-service.js', () => ({
  registerGateway: (id: string, gateway: unknown) => f.gateways.set(id, gateway),
  getGateway: (id: string) => f.gateways.get(id),
  unregisterGateway: (id: string) => f.gateways.delete(id),
}));
vi.mock('../src/features/credential-backup.js', () => ({ saveCredentialBackup: vi.fn() }));
vi.mock('../src/features/update-checker.js', () => ({ triggerUpdateCheck: vi.fn() }));
vi.mock('../src/features/approval-handler.js', () => ({
  QQBotApprovalHandler: class {
    start = f.approvalStart;
    stop = f.approvalStop;
    attachNativeRuntime = f.attachNativeRuntime;
    isStarted = f.approvalStarted;
  },
  registerApprovalHandler: (id: string, handler: unknown) => f.handlers.set(id, handler),
  getApprovalHandler: (id: string) => f.handlers.get(id),
  unregisterApprovalHandler: (id: string) => f.handlers.delete(id),
}));
// 默认模拟不支持原生审批的旧宿主
vi.mock('../src/adapter/gateway.js', () => ({
  loadNativeApprovalSdk: f.loadNativeApprovalSdk,
}));
vi.mock('../src/features/ref-index-store.js', () => ({ flushRefIndexStore: f.flushRecords }));
import { FEATURES_DRAIN_TIMEOUT_MS, REF_INDEX_FLUSH_TIMEOUT_MS, runAccountGateway, stopAccountGracefully } from '../src/gateway/lifecycle.js';

function fixture(extra: Partial<StartAccountContext> = {}) {
  let status: Record<string, unknown> = { running: true, connected: false, lastError: 'old failure' };
  const ctx: StartAccountContext = {
    account: { accountId: 'default', appId: 'synthetic', clientSecret: 'synthetic', enabled: true, secretSource: 'config', markdownSupport: true, userAgentSuffix: '', processingTimeoutMs: 0, config: {} },
    cfg: {},
    abortSignal: new AbortController().signal,
    getStatus: () => status,
    setStatus: (next) => { status = { ...status, ...next }; },
    ...extra,
  };
  const run = runAccountGateway(ctx);
  // runAccountGateway yields once before starting the gateway; give it time to install the callbacks.
  const started = (async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); })();
  return { run, getStatus: ctx.getStatus, started };
}
beforeEach(() => {
  vi.clearAllMocks();
  f.loadNativeApprovalSdk.mockReturnValue(null);
  f.approvalStarted = true;
  f.gateways.clear();
  f.handlers.clear();
});
afterEach(() => { f.finish?.(); vi.useRealTimers(); });

describe('account transport lifecycle', () => {
  it('stops waiting for a stuck feature initialization after a timeout and still releases the account', async () => {
    vi.useFakeTimers();
    f.approvalStart.mockImplementationOnce(() => new Promise<void>(() => {}));
    const { run, getStatus, started } = fixture();
    await started;
    f.callbacks!.onReady!();
    // Let initFeatures register the handler and reach the stuck start().
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(f.handlers.size).toBe(1);
    let settled = false;
    void run.then(() => { settled = true; });
    f.finish!();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(FEATURES_DRAIN_TIMEOUT_MS);
    await run;
    expect(getStatus()).toMatchObject({ running: false, connected: false });
    expect(f.gateways.size).toBe(0);
    expect(f.handlers.size).toBe(0);
    expect(f.approvalStop).toHaveBeenCalledTimes(1);
  });

  it('reports disconnect immediately and clears the error when the transport resumes', async () => {
    const { run, getStatus, started } = fixture();
    await started;
    f.callbacks!.onReady!();
    expect(getStatus()).toMatchObject({ connected: true });
    f.callbacks!.onDisconnected!({ code: 1006, reason: '', willReconnect: true });
    expect(getStatus()).toMatchObject({ connected: false, lastDisconnect: { error: 'WebSocket closed: 1006', at: expect.any(Number) } });
    f.callbacks!.onError!(new Error('gateway discovery failed'));
    expect(getStatus()).toMatchObject({ connected: false, lastError: 'gateway discovery failed' });
    f.callbacks!.onReady!();
    expect(getStatus()).toMatchObject({ connected: true, lastError: null });
    f.callbacks!.onError!(new Error('message handler failed'));
    expect(getStatus()).toMatchObject({ connected: true, lastError: 'message handler failed' });
    f.finish!(); await run;
  });

  it('propagates a fatal gateway failure and removes the failed account resources', async () => {
    const { run, getStatus, started } = fixture();
    await started;
    f.callbacks!.onReady!();
    await Promise.resolve();
    f.callbacks!.onDisconnected!({ code: 4915, reason: 'banned', willReconnect: false });
    expect(getStatus()).toMatchObject({ connected: false, lastDisconnect: { error: 'WebSocket closed: 4915 banned (reconnecting stopped)' } });
    const failure = new Error('Gateway closed (4915): banned');
    const rejected = expect(run).rejects.toBe(failure);
    f.fail!(failure);
    await rejected;
    expect(getStatus()).toMatchObject({ running: false, connected: false, lastError: failure.message });
    expect(f.gateways.size).toBe(0);
    expect(f.handlers.size).toBe(0);
    expect(f.stop).toHaveBeenCalledTimes(1);
    expect(f.approvalStop).toHaveBeenCalledTimes(1);
  });

  it('marks normal termination offline and does not overwrite a replacement account', async () => {
    const { run, getStatus, started } = fixture();
    await started;
    f.callbacks!.onReady!();
    f.finish!(); await run;
    expect(getStatus()).toMatchObject({ running: false, connected: false });
    const replacement = { stop: vi.fn() };
    f.gateways.set('default', replacement);
    f.callbacks!.onReady!();
    expect(getStatus()).toMatchObject({ running: false, connected: false });
    expect(f.gateways.get('default')).toBe(replacement);
  });

  it('releases the registered instance before awaiting stop', async () => {
    const { run, started } = fixture();
    await started;
    let finishStop!: () => void;
    f.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finishStop = resolve; }));
    const stopping = stopAccountGracefully({ accountId: 'default' });
    const replacement = { stop: vi.fn() };
    f.gateways.set('default', replacement);
    finishStop(); await stopping;
    expect(f.gateways.get('default')).toBe(replacement);
    f.finish!(); await run;
  });

  it('waits for queued message records to be written when the account stops', async () => {
    const { run, started } = fixture();
    await started;
    let finishFlush!: () => void;
    f.flushRecords.mockImplementationOnce(() => new Promise<void>(resolve => { finishFlush = resolve; }));
    let stopped = false;
    const stopping = stopAccountGracefully({ accountId: 'default' }).then(() => { stopped = true; });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(f.flushRecords).toHaveBeenCalledWith('default');
    expect(stopped).toBe(false);
    finishFlush(); await stopping;
    expect(stopped).toBe(true);
    f.finish!(); await run;
  });

  it('stops waiting for message records after a timeout', async () => {
    vi.useFakeTimers();
    const { run, started } = fixture();
    await started;
    f.flushRecords.mockImplementationOnce(() => new Promise<void>(() => {}));
    let stopped = false;
    const stopping = stopAccountGracefully({ accountId: 'default' }).then(() => { stopped = true; });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(REF_INDEX_FLUSH_TIMEOUT_MS);
    await stopping;
    expect(stopped).toBe(true);
    f.finish!(); await run;
  });

  it('hands the native approval context registration to the account handler', async () => {
    const lease = { dispose: vi.fn() };
    f.registerContext.mockReturnValue(lease);
    f.loadNativeApprovalSdk.mockReturnValueOnce({ capability: 'approval.native' });
    const abortController = new AbortController();
    const { run, started } = fixture({ channelRuntime: { runtimeContexts: { register: f.registerContext } }, abortSignal: abortController.signal });
    await started;
    f.callbacks!.onReady!();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(f.registerContext).toHaveBeenCalledWith({
      channelId: 'qqbot',
      accountId: 'default',
      capability: 'approval.native',
      context: { accountId: 'default' },
      abortSignal: abortController.signal,
    });
    expect(f.attachNativeRuntime).toHaveBeenLastCalledWith(lease);

    f.finish!(); await run;
    expect(f.approvalStop).toHaveBeenCalledTimes(1);
  });

  it('does not register a native approval context on hosts without native approval support', async () => {
    const { run, started } = fixture({ channelRuntime: { runtimeContexts: { register: f.registerContext } } });
    await started;
    f.callbacks!.onReady!();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(f.registerContext).not.toHaveBeenCalled();
    expect(f.attachNativeRuntime).toHaveBeenLastCalledWith(null);
    f.finish!(); await run;
  });

  it('does not register a native approval context when the approval handler failed to start', async () => {
    f.approvalStarted = false;
    const { run, started } = fixture({ channelRuntime: { runtimeContexts: { register: f.registerContext } } });
    await started;
    f.callbacks!.onReady!();
    for (let i = 0; i < 10; i++) await Promise.resolve();

    expect(f.registerContext).not.toHaveBeenCalled();
    expect(f.attachNativeRuntime).not.toHaveBeenCalled();
    f.finish!(); await run;
  });
});
