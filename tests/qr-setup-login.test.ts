/**
 * QQ Bot 扫码绑定与两阶段 QR 登录测试：
 * - finalizeQQBotSetup 非 TTY 防护与交互式超时取消
 * - startQrLogin / waitQrLogin / cancelQrLogin 生命周期、超时重试、TTL 回收、快速扫码竞态
 * - persistQrLoginCredentials 与 gateway.loginWithQrStart / loginWithQrWait 凭据落盘
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenClawConfig, PluginRuntime } from 'openclaw/plugin-sdk';
import type {
  QrConnectCallbacks,
  QrConnectCredentials,
  QrConnectOptions,
} from '@tencent-connect/qqbot-connector';

const mockQrConnect = vi.fn<
  (options?: Omit<QrConnectOptions, 'displayQrCodeToConsole'>) => Promise<QrConnectCredentials[]>
>();
const mockStartQrConnect = vi.fn<
  (callbacks: QrConnectCallbacks, options?: QrConnectOptions) => () => void
>();

vi.mock('@tencent-connect/qqbot-connector', () => ({
  qrConnect: (...args: Parameters<typeof mockQrConnect>) => mockQrConnect(...args),
  startQrConnect: (...args: Parameters<typeof mockStartQrConnect>) => mockStartQrConnect(...args),
}));

import { finalizeQQBotSetup } from '../src/setup/finalize.js';
import {
  applyQrCredentialsToConfig,
  cancelQrLogin,
  completeQrLoginWait,
  persistQrLoginCredentials,
  startQrLogin,
  waitQrLogin,
} from '../src/setup/login.js';
import { _resetAdaptersCache } from '../src/adapter/resolve.js';

type ConfigRecord = Record<string, unknown>;

function createRuntime(initial: ConfigRecord, shouldFailWrite = false) {
  let cfg = structuredClone(initial);
  let lastWriteParams: Record<string, unknown> | undefined;
  let writeCount = 0;
  const runtime = {
    version: '2026.12.27',
    config: {
      current: () => structuredClone(cfg),
      mutateConfigFile: async (params: { mutate: (next: ConfigRecord) => void }) => {
        if (shouldFailWrite) throw new Error('disk full');
        lastWriteParams = params;
        const next = structuredClone(cfg);
        params.mutate(next);
        cfg = next;
        writeCount += 1;
      },
    },
  };
  _resetAdaptersCache();
  return {
    runtime: runtime as unknown as PluginRuntime,
    getConfig: () => cfg,
    getLastWriteParams: () => lastWriteParams,
    getWriteCount: () => writeCount,
  };
}

function createPrompter(mode: string, textReplies: string[] = []) {
  const notes: Array<{ msg: string; title?: string }> = [];
  let selectOptions: Array<{ value: string; label: string; hint?: string }> = [];
  let textIndex = 0;
  return {
    prompter: {
      select: vi.fn(async (opts: { message: string; options: Array<{ value: string; label: string; hint?: string }> }) => {
        selectOptions = opts.options;
        return mode;
      }),
      text: vi.fn(async () => textReplies[textIndex++] ?? ''),
      note: vi.fn(async (msg: string, title?: string) => {
        notes.push({ msg, title });
      }),
    },
    notes,
    getSelectOptions: () => selectOptions,
  };
}

function createLoggerRuntime() {
  return {
    log: vi.fn(),
    error: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  cancelQrLogin('default');
  cancelQrLogin('bot2');
});

afterEach(() => {
  cancelQrLogin('default');
  cancelQrLogin('bot2');
  vi.useRealTimers();
});

describe('finalizeQQBotSetup (non-TTY & timeout)', () => {
  it('non-TTY environment does not invoke qrConnect and returns guidance note immediately', async () => {
    const initialCfg: OpenClawConfig = {};
    const { prompter, notes, getSelectOptions } = createPrompter('qr');
    const rt = createLoggerRuntime();

    const { cfg } = await finalizeQQBotSetup({
      cfg: initialCfg,
      accountId: 'default',
      prompter,
      runtime: rt,
      isInteractive: false,
    });

    expect(mockQrConnect).not.toHaveBeenCalled();
    expect(cfg).toBe(initialCfg);
    expect(getSelectOptions()[0]?.label).toContain('需交互式终端');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.msg).toContain('openclaw channels add --channel qqbot');
    expect(notes[0]?.msg).toContain('手动输入');
  });

  it('non-TTY environment still supports manual AppID/AppSecret setup', async () => {
    const { prompter, notes } = createPrompter('manual', ['1906883236', 'secret-xyz']);
    const rt = createLoggerRuntime();

    const { cfg } = await finalizeQQBotSetup({
      cfg: {},
      accountId: 'default',
      prompter,
      runtime: rt,
      isInteractive: false,
    });

    expect(mockQrConnect).not.toHaveBeenCalled();
    const qqbot = (cfg.channels as Record<string, any>).qqbot;
    expect(qqbot.appId).toBe('1906883236');
    expect(qqbot.clientSecret).toBe('secret-xyz');
    expect(qqbot.enabled).toBe(true);
    expect(notes.some((n) => n.msg.includes('配置完成'))).toBe(true);
  });

  it('interactive TTY passes AbortSignal to qrConnect and applies scanned credentials', async () => {
    mockQrConnect.mockImplementationOnce(async (opts) => {
      expect(opts?.source).toBe('openclaw');
      expect(opts?.signal).toBeInstanceOf(AbortSignal);
      expect(opts?.signal?.aborted).toBe(false);
      return [{ appId: '1906883236', appSecret: 'sec-1', userOpenid: 'ABCDEF123456' }];
    });

    const { prompter } = createPrompter('qr');
    const rt = createLoggerRuntime();

    const { cfg } = await finalizeQQBotSetup({
      cfg: {},
      accountId: 'default',
      prompter,
      runtime: rt,
      isInteractive: true,
      qrTimeoutMs: 5000,
    });

    const qqbot = (cfg.channels as Record<string, any>).qqbot;
    expect(qqbot.appId).toBe('1906883236');
    expect(qqbot.clientSecret).toBe('sec-1');
    expect(qqbot.allowFrom).toEqual(['ABCDEF123456']);
    expect(qqbot.dmPolicy).toBe('allowlist');
    expect(rt.log).toHaveBeenCalledWith(expect.stringContaining('1906883236'));
  });

  it('interactive TTY aborts qrConnect cleanly on timeout instead of hanging forever', async () => {
    vi.useFakeTimers();

    mockQrConnect.mockImplementationOnce(
      (opts) =>
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
        }),
    );

    const { prompter, notes } = createPrompter('qr');
    const rt = createLoggerRuntime();
    const initialCfg: OpenClawConfig = {};

    const pending = finalizeQQBotSetup({
      cfg: initialCfg,
      accountId: 'default',
      prompter,
      runtime: rt,
      isInteractive: true,
      qrTimeoutMs: 1000,
    });

    await vi.advanceTimersByTimeAsync(1000);
    const { cfg } = await pending;

    expect(cfg).toBe(initialCfg);
    expect(rt.error).toHaveBeenCalledWith(expect.stringContaining('超时'));
    expect(notes.some((n) => n.msg.includes('超时'))).toBe(true);
  });
});

describe('startQrLogin / waitQrLogin / cancelQrLogin', () => {
  it('supports displayQrCodeToConsole=false and preserves credentials when scan completes before waitQrLogin', async () => {
    const dispose = vi.fn();
    let capturedCallbacks: QrConnectCallbacks | undefined;

    mockStartQrConnect.mockImplementationOnce((cbs, opts) => {
      expect(opts?.displayQrCodeToConsole).toBe(false);
      expect(opts?.source).toBe('openclaw');
      capturedCallbacks = cbs;
      queueMicrotask(() => {
        cbs.onQrDisplayed?.('https://q.qq.com/qr/demo');
        // 模拟用户极快扫码：在 waitQrLogin 被调用前 onSuccess 就已经触发
        cbs.onSuccess([{ appId: '1900001', appSecret: 'sec-fast', userOpenid: 'USER_FAST' }]);
      });
      return dispose;
    });

    const startRes = await startQrLogin('default', { displayQrCodeToConsole: false });
    expect(startRes.qrDataUrl).toBe('https://q.qq.com/qr/demo');
    expect(capturedCallbacks).toBeDefined();

    // 紧接着调用 waitQrLogin 必须依然能拿到凭据，不能丢失会话
    const waitRes = await waitQrLogin('default', 1000);
    expect(waitRes.connected).toBe(true);
    expect(waitRes.credentials).toEqual([
      { appId: '1900001', appSecret: 'sec-fast', userOpenid: 'USER_FAST' },
    ]);

    // 消费后会话已清理
    const secondWait = await waitQrLogin('default');
    expect(secondWait.connected).toBe(false);
  });

  it('waitQrLogin timeout returns connected=false without killing live session so retry succeeds', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn();
    let cbsRef!: QrConnectCallbacks;

    mockStartQrConnect.mockImplementationOnce((cbs) => {
      cbsRef = cbs;
      cbs.onQrDisplayed?.('https://q.qq.com/qr/retry');
      return dispose;
    });

    await startQrLogin('default', { displayQrCodeToConsole: false, sessionTtlMs: 60_000 });

    const firstWaitPromise = waitQrLogin('default', 500);
    await vi.advanceTimersByTimeAsync(500);
    const firstWait = await firstWaitPromise;
    expect(firstWait.connected).toBe(false);
    expect(firstWait.message).toContain('超时');
    expect(dispose).not.toHaveBeenCalled();

    // 随后用户完成扫码，第二次轮询立刻成功
    const secondWaitPromise = waitQrLogin('default', 500);
    cbsRef.onSuccess([{ appId: '1900002', appSecret: 'sec-retry', userOpenid: 'USER_RETRY' }]);
    const secondWait = await secondWaitPromise;
    expect(secondWait.connected).toBe(true);
    expect(secondWait.credentials?.[0]?.appId).toBe('1900002');
  });

  it('disposes abandoned session automatically after sessionTtlMs', async () => {
    vi.useFakeTimers();
    const dispose = vi.fn();

    mockStartQrConnect.mockImplementationOnce((cbs) => {
      cbs.onQrDisplayed?.('https://q.qq.com/qr/ttl');
      return dispose;
    });

    await startQrLogin('default', { displayQrCodeToConsole: false, sessionTtlMs: 2000 });
    expect(dispose).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2000);
    expect(dispose).toHaveBeenCalledTimes(1);

    const waitRes = await waitQrLogin('default');
    expect(waitRes.connected).toBe(false);
  });

  it('rejects startQrLogin cleanly when startQrConnect fails before displaying QR', async () => {
    const dispose = vi.fn();

    mockStartQrConnect.mockImplementationOnce((cbs) => {
      queueMicrotask(() => cbs.onFailure(new Error('network unreachable')));
      return dispose;
    });

    await expect(startQrLogin('default', { displayQrCodeToConsole: false })).rejects.toThrow('network unreachable');
    const waitRes = await waitQrLogin('default');
    expect(waitRes.connected).toBe(false);
  });
});

describe('persistQrLoginCredentials', () => {
  it('persists scanned credentials and allowFrom into host config via mutateConfigFile', async () => {
    const { runtime, getConfig, getLastWriteParams, getWriteCount } = createRuntime({
      channels: {},
    });

    await persistQrLoginCredentials(
      [{ appId: '1906883236', appSecret: 'secret-123', userOpenid: 'DFEDC7A31BEADB873A42076EC893B261' }],
      undefined,
      runtime,
    );

    expect(getWriteCount()).toBe(1);
    expect(getLastWriteParams()?.base).toBe('source');
    expect(getLastWriteParams()?.afterWrite).toEqual({ mode: 'auto' });

    const qqbot = (getConfig().channels as Record<string, any>).qqbot;
    expect(qqbot.enabled).toBe(true);
    expect(qqbot.appId).toBe('1906883236');
    expect(qqbot.clientSecret).toBe('secret-123');
    expect(qqbot.dmPolicy).toBe('allowlist');
    expect(qqbot.allowFrom).toEqual(['DFEDC7A31BEADB873A42076EC893B261']);
    expect(qqbot.streaming).toEqual({ mode: 'partial' });
    expect(qqbot.mediaMaxMb).toBe(200);
  });

  it('supports named account persistence via applyQrCredentialsToConfig', () => {
    const next = applyQrCredentialsToConfig(
      { channels: { qqbot: { enabled: true, appId: '111', clientSecret: 's1' } } } as OpenClawConfig,
      [{ appId: '222', appSecret: 's2', userOpenid: 'OPENID_2' }],
      'bot2',
    );

    const acc = (next.channels as Record<string, any>).qqbot.accounts.bot2;
    expect(acc.appId).toBe('222');
    expect(acc.clientSecret).toBe('s2');
    expect(acc.allowFrom).toEqual(['OPENID_2']);
    expect(acc.dmPolicy).toBe('allowlist');
  });

  it('throws when runtime is missing or config write fails instead of silently dropping credentials', async () => {
    await expect(
      persistQrLoginCredentials([{ appId: '1906883236', appSecret: 's' }], undefined, null),
    ).rejects.toThrow('不支持配置写入');

    const { runtime } = createRuntime({}, true);
    await expect(
      persistQrLoginCredentials([{ appId: '1906883236', appSecret: 's' }], undefined, runtime),
    ).rejects.toThrow('disk full');
  });

  it('completeQrLoginWait persists credentials end-to-end and returns connected=false when persistence fails', async () => {
    const dispose = vi.fn();
    mockStartQrConnect.mockImplementationOnce((cbs) => {
      queueMicrotask(() => {
        cbs.onQrDisplayed?.('https://q.qq.com/qr/e2e');
        cbs.onSuccess([{ appId: '1906883236', appSecret: 'sec-e2e', userOpenid: 'OPENID_E2E' }]);
      });
      return dispose;
    });

    const okRuntime = createRuntime({ channels: {} });
    await startQrLogin('default', { displayQrCodeToConsole: false });
    const okRes = await completeQrLoginWait({ accountId: 'default', timeoutMs: 1000 }, okRuntime.runtime);
    expect(okRes.connected).toBe(true);
    expect((okRuntime.getConfig().channels as Record<string, any>).qqbot.appId).toBe('1906883236');

    mockStartQrConnect.mockImplementationOnce((cbs) => {
      queueMicrotask(() => {
        cbs.onQrDisplayed?.('https://q.qq.com/qr/fail');
        cbs.onSuccess([{ appId: '1906883236', appSecret: 'sec-fail', userOpenid: 'OPENID_FAIL' }]);
      });
      return dispose;
    });

    const failRuntime = createRuntime({ channels: {} }, true);
    await startQrLogin('default', { displayQrCodeToConsole: false });
    const failRes = await completeQrLoginWait({ accountId: 'default', timeoutMs: 1000 }, failRuntime.runtime);
    expect(failRes.connected).toBe(false);
    expect(failRes.message).toContain('保存凭据失败');
    expect(failRes.message).toContain('disk full');

    // 写入恢复后直接重试 completeQrLoginWait，应复用未消费的会话完成落盘，无需重新扫码
    const recoveredRuntime = createRuntime({ channels: {} });
    const retryRes = await completeQrLoginWait({ accountId: 'default', timeoutMs: 1000 }, recoveredRuntime.runtime);
    expect(retryRes.connected).toBe(true);
    expect((recoveredRuntime.getConfig().channels as Record<string, any>).qqbot.appId).toBe('1906883236');
    expect((recoveredRuntime.getConfig().channels as Record<string, any>).qqbot.clientSecret).toBe('sec-fail');

    // 持久化成功后会话已被消费
    const afterConsume = await completeQrLoginWait({ accountId: 'default', timeoutMs: 1000 }, recoveredRuntime.runtime);
    expect(afterConsume.connected).toBe(false);
    expect(afterConsume.message).toContain('没有正在进行的登录会话');
  });
});
