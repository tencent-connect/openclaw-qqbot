/**
 * 原生审批：宿主按内置通道的方式把审批请求交给插件发卡片
 *
 * 覆盖三件事：系统智能体审批的卡片与提交方式；宿主原生路径与插件事件路径不会对同一审批重复发卡；
 * 宿主提供运行时注册表时登记原生审批上下文，旧宿主上不登记。
 *
 * 运行方式:  npm test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  onEvent: undefined as ((evt: { event: string; payload: unknown }) => void) | undefined,
  request: vi.fn(),
  send: vi.fn(),
  loadNativeApprovalSdk: vi.fn(),
  loadApprovalGatewayRuntime: vi.fn(),
}));

vi.mock('../src/bot-instance.js', () => ({
  getBotForAccount: () => ({ sendTextWithKeyboard: f.send }),
}));
vi.mock('../src/adapter/gateway.js', () => ({
  loadApprovalGatewayRuntime: f.loadApprovalGatewayRuntime,
  loadNativeApprovalSdk: f.loadNativeApprovalSdk,
}));

const approvalGatewayRuntime = () => ({
  createOperatorApprovalsGatewayClient: async (opts: { onEvent: (evt: { event: string; payload: unknown }) => void }) => {
    f.onEvent = opts.onEvent;
    return { start: () => {}, stop: () => {}, request: f.request };
  },
});

import {
  QQBotApprovalHandler,
  buildApprovalCard,
  getApprovalHandler,
  registerApprovalHandler,
  resolveApprovalDecisions,
  unregisterApprovalHandler,
} from '../src/features/approval-handler.js';
import {
  createQQBotApprovalCapability,
  createQQBotApprovalNativeRuntime,
  registerNativeApprovalRuntime,
  type QQBotApprovalNativeRuntime,
} from '../src/features/approval-native.js';
import type { AnyApprovalRequest, ApprovalKind } from '../src/features/approval-handler.js';
import type { KeyboardButton } from '../src/types.js';

// ── 测试数据 ──────────────────────────────────────────────

const ACCOUNT = 'default';
const UUID = '11111111-2222-3333-4444-555555555555';
const EXEC_ID = `exec:${UUID}`;
const SYSTEM_ID = `system-agent:${UUID}`;
const OPENID = 'ABCDEF0123456789ABCDEF0123456789';
const GROUP_ID = 'ABCDEF0123456789';
const NATIVE_CAPABILITY = 'approval.native';

const context = { context: { accountId: ACCOUNT } };

function execRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: EXEC_ID,
    expiresAtMs: Date.now() + 60_000,
    request: {
      command: 'rm -rf build',
      cwd: '/tmp',
      sessionKey: `agent:main:qqbot:direct:${OPENID}`,
      turnSourceChannel: 'qqbot',
      turnSourceTo: `qqbot:c2c:${OPENID}`,
      turnSourceAccountId: ACCOUNT,
      ...overrides,
    },
  };
}

function systemAgentRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: SYSTEM_ID,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 600_000,
    request: {
      title: 'OpenClaw change',
      description: 'Set channels.qqbot.name',
      command: 'Set channels.qqbot.name',
      proposalHash: 'hash',
      allowedDecisions: ['allow-once', 'deny'],
      agentId: 'main',
      sessionKey: 'agent:main:main',
      sessionId: 'session-1',
      turnSourceChannel: 'qqbot',
      turnSourceTo: `qqbot:c2c:${OPENID}`,
      turnSourceAccountId: ACCOUNT,
      turnSourceThreadId: null,
      ...overrides,
    },
  };
}

function buttons(keyboard: { content?: { rows: Array<{ buttons: KeyboardButton[] }> } }): KeyboardButton[] {
  return keyboard.content!.rows[0].buttons;
}

function sentCards(): Array<{ text: string }> {
  return f.send.mock.calls.map((call) => ({ text: call[1] as string }));
}

async function startedHandler(opts: Partial<ConstructorParameters<typeof QQBotApprovalHandler>[0]> = {}) {
  const handler = new QQBotApprovalHandler({
    accountId: ACCOUNT,
    appId: 'app',
    clientSecret: 'secret',
    cfg: {} as never,
    ...opts,
  });
  registerApprovalHandler(ACCOUNT, handler);
  await handler.start();
  return handler;
}

/** 走宿主原生路径发卡，等价于宿主调用 runtime.transport.deliverPending */
async function deliverNative(runtime: QQBotApprovalNativeRuntime, request: AnyApprovalRequest, approvalKind: ApprovalKind) {
  const pendingPayload = await runtime.presentation.buildPendingPayload({ ...context, request, approvalKind, nowMs: Date.now(), view: {} as never });
  const plannedTarget = { target: { to: `qqbot:c2c:${OPENID}` } };
  const preparedTarget = await runtime.transport.prepareTarget({ plannedTarget });
  return runtime.transport.deliverPending({ ...context, request, approvalKind, pendingPayload, view: {} as never, plannedTarget, preparedTarget: preparedTarget!.target });
}

beforeEach(() => {
  vi.useFakeTimers();
  f.request.mockReset().mockResolvedValue({});
  f.send.mockReset().mockResolvedValue({});
  f.loadNativeApprovalSdk.mockReset().mockReturnValue({ capability: NATIVE_CAPABILITY });
  f.loadApprovalGatewayRuntime.mockReset().mockReturnValue(approvalGatewayRuntime());
});
afterEach(async () => {
  await getApprovalHandler(ACCOUNT)?.stop();
  unregisterApprovalHandler(ACCOUNT);
  vi.useRealTimers();
});

// ── 系统智能体审批 ──────────────────────────────────────────

describe('系统智能体审批', () => {
  it('可用决策固定为“允许一次”和“拒绝”', () => {
    expect(resolveApprovalDecisions('system-agent', undefined)).toEqual(['allow-once', 'deny']);
    expect(resolveApprovalDecisions('system-agent', { allowedDecisions: ['allow-once', 'deny'] })).toEqual(['allow-once', 'deny']);
    // 宿主明确给出空列表时只保留“拒绝”
    expect(resolveApprovalDecisions('system-agent', { allowedDecisions: [] })).toEqual(['deny']);
  });

  it('卡片包含变更说明和两个按钮', () => {
    const card = buildApprovalCard(systemAgentRequest() as never, 'system-agent');
    expect(card.text).toContain('OpenClaw change');
    expect(card.text).toContain('Set channels.qqbot.name');
    expect(buttons(card.keyboard).map((button) => button.action!.data)).toEqual([
      `approve:${SYSTEM_ID}:allow-once`,
      `approve:${SYSTEM_ID}:deny`,
    ]);
  });

  it('点击后通过 approval.resolve 提交', async () => {
    const handler = await startedHandler();
    f.onEvent!({ event: 'openclaw.approval.requested', payload: systemAgentRequest() });
    await vi.advanceTimersByTimeAsync(2_000);

    await handler.resolveApproval(SYSTEM_ID, 'allow-once');

    expect(f.request).toHaveBeenCalledWith('approval.resolve', { id: SYSTEM_ID, kind: 'system-agent', decision: 'allow-once' });
  });

  it('审批已结束后再点按钮：宿主不应用这次决定，日志按“已结束”记录并清理状态', async () => {
    const info = vi.fn();
    const handler = await startedHandler({ log: { info, debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as never });
    f.onEvent!({ event: 'openclaw.approval.requested', payload: systemAgentRequest() });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(handler.hasShortId(UUID.slice(0, 8))).toBe(true);
    f.request.mockResolvedValueOnce({ applied: false, approval: { id: SYSTEM_ID, status: 'resolved', decision: 'allow-once' } });

    await handler.resolveApproval(SYSTEM_ID, 'deny');

    expect(info).toHaveBeenCalledWith(expect.stringContaining(`${SYSTEM_ID} already resolved; deny was not applied`));
    expect(info).not.toHaveBeenCalledWith(expect.stringContaining('→ deny'));
    expect(handler.hasShortId(UUID.slice(0, 8))).toBe(false);
  });

  it('宿主没有原生处理器时插件自己发卡，收到 resolved 事件后清理状态', async () => {
    await startedHandler();
    f.onEvent!({ event: 'openclaw.approval.requested', payload: systemAgentRequest() });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentCards()).toHaveLength(1);
    expect(f.send.mock.calls[0][0]).toEqual({ scope: 'c2c', targetId: OPENID });

    f.onEvent!({ event: 'openclaw.approval.resolved', payload: { id: SYSTEM_ID, decision: 'deny' } });
    expect(getApprovalHandler(ACCOUNT)!.hasShortId(UUID.slice(0, 8))).toBe(false);
  });

  it('目标取自触发变更的 QQ 会话', async () => {
    await startedHandler();
    f.onEvent!({
      event: 'openclaw.approval.requested',
      payload: systemAgentRequest({ turnSourceTo: `qqbot:group:${GROUP_ID}` }),
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.send.mock.calls[0][0]).toEqual({ scope: 'group', targetId: GROUP_ID });
  });

  it.each([
    ['来自其他账号', systemAgentRequest({ turnSourceAccountId: 'other' })],
    ['没有 QQ 目标', systemAgentRequest({ turnSourceTo: null })],
  ])('不处理%s的请求', async (_name, request) => {
    await startedHandler();
    f.onEvent!({ event: 'openclaw.approval.requested', payload: request });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.send).not.toHaveBeenCalled();
  });
});

// ── 宿主原生投递路径 ────────────────────────────────────────

describe('宿主原生投递路径', () => {
  it('处理器启动后才可用，只处理本账号且有 QQ 目标的请求', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    expect(await runtime.availability.isConfigured(context)).toBe(false);

    const handler = await startedHandler();
    expect(await runtime.availability.isConfigured(context)).toBe(true);
    expect(handler.isStarted).toBe(true);

    const shouldHandle = (overrides: Record<string, unknown>) =>
      runtime.availability.shouldHandle({ ...context, request: execRequest(overrides), approvalKind: 'exec' });
    expect(shouldHandle({})).toBe(true);
    expect(shouldHandle({ turnSourceAccountId: 'other' })).toBe(false);
    expect(shouldHandle({ turnSourceTo: null, sessionKey: null })).toBe(false);
  });

  it('收尾时不修改已发出的消息', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    expect(await runtime.presentation.buildResolvedResult({ ...context, view: {} as never })).toEqual({ kind: 'leave' });
    expect(await runtime.presentation.buildExpiredResult({ ...context, view: {} as never })).toEqual({ kind: 'leave' });
  });

  it('目标只接受 QQ 会话', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    const prepare = (to: string) =>
      runtime.transport.prepareTarget({ plannedTarget: { target: { to } } });
    expect(await prepare(`qqbot:group:${GROUP_ID}`)).toEqual({
      dedupeKey: `qqbot:group:${GROUP_ID}`,
      target: { type: 'group', id: GROUP_ID },
    });
    expect(await prepare(`telegram:${GROUP_ID}`)).toBeNull();
  });

  it('宿主发卡后，插件的事件路径不再重复发卡', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();

    expect(await deliverNative(runtime, request, 'exec')).toEqual({ type: 'c2c', id: OPENID });
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
    expect(sentCards()[0].text).toContain('rm -rf build');
  });

  it('插件已经发过的审批，宿主路径不再重发', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await deliverNative(runtime, request, 'exec')).toEqual({ type: 'c2c', id: OPENID });
    expect(sentCards()).toHaveLength(1);
  });

  it('原生路径迟迟发不出去时，事件路径等它的结果再决定是否补发', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();
    f.send.mockImplementationOnce(
      () => new Promise((_, reject) => { setTimeout(() => reject(new Error('timeout')), 3_000); }),
    );

    const nativeDelivery = deliverNative(runtime, request, 'exec');
    // 拒绝发生在断言之前，先挂处理器避免被记为未处理拒绝
    nativeDelivery.catch(() => {});
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    await vi.advanceTimersByTimeAsync(2_000);
    // 事件路径的 2 秒延迟已到，但原生路径还在发送，此时不重复发卡
    expect(f.send).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(nativeDelivery).rejects.toThrow('timeout');
    expect(sentCards()).toHaveLength(2);
  });

  it('发卡失败写进账号日志', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    const error = vi.fn();
    await startedHandler({ log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error } as never });

    runtime.observe.onDeliveryError({ ...context, request: execRequest(), approvalKind: 'exec', error: new Error('network') });

    expect(error).toHaveBeenCalledWith(expect.stringContaining(`failed to send exec approval ${EXEC_ID}: network`));
  });

  it('发送失败时释放占位并上报宿主，插件事件路径随后补发', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();
    f.send.mockRejectedValueOnce(new Error('network'));

    await expect(deliverNative(runtime, request, 'exec')).rejects.toThrow('network');
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(2);
  });

  it('审批结束后清除状态', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    const handler = await startedHandler();
    const request = execRequest();
    await deliverNative(runtime, request, 'exec');
    expect(handler.hasShortId(UUID.slice(0, 8))).toBe(true);

    runtime.observe.onFinalized!({ ...context, request, approvalKind: 'exec', phase: 'resolved' });
    expect(handler.hasShortId(UUID.slice(0, 8))).toBe(false);
  });

  it('审批在事件路径的 2 秒延迟内被决定后，不再补发卡片', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();
    await deliverNative(runtime, request, 'exec');
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    // 用户在延迟结束前点了卡片上的按钮
    f.onEvent!({ event: 'exec.approval.resolved', payload: { id: EXEC_ID, decision: 'allow-once' } });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
  });

  it('已结束的记录只保留一段时间，过期后在下一次登记时清除', async () => {
    await startedHandler();
    f.onEvent!({ event: 'exec.approval.resolved', payload: { id: EXEC_ID, decision: 'deny' } });
    // 保留时长是 60 秒
    await vi.advanceTimersByTimeAsync(61_000);
    f.onEvent!({ event: 'exec.approval.resolved', payload: { id: 'exec:99999999-8888-7777-6666-555555555555', decision: 'deny' } });
    f.onEvent!({ event: 'exec.approval.requested', payload: execRequest() });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
  });

  it('宿主收尾原生审批后，事件路径不再补发卡片', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = execRequest();
    await deliverNative(runtime, request, 'exec');
    runtime.observe.onFinalized!({ ...context, request, approvalKind: 'exec', phase: 'resolved' });
    f.onEvent!({ event: 'exec.approval.requested', payload: request });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
  });

  it('点按钮时宿主告知审批已结束，事件路径不再补发卡片', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    const handler = await startedHandler();
    const request = execRequest();
    await deliverNative(runtime, request, 'exec');
    f.onEvent!({ event: 'exec.approval.requested', payload: request });
    f.request.mockResolvedValueOnce({ applied: false });
    await handler.resolveApproval(EXEC_ID, 'allow-once');

    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
  });

  it('审批过期后，事件路径不再补发卡片', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    const request = { ...execRequest(), expiresAtMs: Date.now() + 1_000 };
    await deliverNative(runtime, request, 'exec');
    await vi.advanceTimersByTimeAsync(3_000);
    f.onEvent!({ event: 'exec.approval.requested', payload: request });

    await vi.advanceTimersByTimeAsync(2_000);

    expect(sentCards()).toHaveLength(1);
  });

  it('账号的处理器已注销时不再发卡', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    await startedHandler();
    unregisterApprovalHandler(ACCOUNT);

    expect(await deliverNative(runtime, execRequest(), 'exec')).toBeNull();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('账号的处理器已停止时不再发卡', async () => {
    const runtime = createQQBotApprovalNativeRuntime();
    const handler = await startedHandler();
    await handler.stop();

    expect(await runtime.availability.isConfigured(context)).toBe(false);
    expect(await deliverNative(runtime, execRequest(), 'exec')).toBeNull();
    expect(f.send).not.toHaveBeenCalled();
  });
});

// ── 通道声明与上下文登记 ────────────────────────────────────

describe('通道声明与上下文登记', () => {
  it('处理器停止时释放登记，替换登记时释放旧的那一个', async () => {
    const handler = await startedHandler();
    const first = { dispose: vi.fn() };
    const second = { dispose: vi.fn() };

    handler.attachNativeRuntime(first);
    handler.attachNativeRuntime(second);
    expect(first.dispose).toHaveBeenCalledTimes(1);

    await handler.stop();
    expect(second.dispose).toHaveBeenCalledTimes(1);
  });

  it('处理器没能启动时，停止同样释放登记', async () => {
    f.loadApprovalGatewayRuntime.mockReturnValue(null);
    const handler = new QQBotApprovalHandler({ accountId: ACCOUNT, appId: 'app', clientSecret: 'secret', cfg: {} as never });
    await handler.start();
    expect(handler.isStarted).toBe(false);
    const lease = { dispose: vi.fn() };
    handler.attachNativeRuntime(lease);

    await handler.stop();

    expect(lease.dispose).toHaveBeenCalledTimes(1);
  });

  it('向宿主声明原生审批：请求发到触发它的会话', async () => {
    const capability = createQQBotApprovalCapability();
    expect(capability.nativeRuntime.eventKinds).toEqual(['exec', 'plugin', 'system-agent']);

    const caps = capability.native.describeDeliveryCapabilities();
    expect(caps).toMatchObject({ enabled: true, preferredSurface: 'origin', supportsApproverDmSurface: false });
    expect(
      await capability.native.resolveOriginTarget?.({ ...context, approvalKind: 'system-agent', request: systemAgentRequest() } as never),
    ).toEqual({ to: `qqbot:c2c:${OPENID}` });
    expect(capability.delivery.shouldSuppressForwardingFallback()).toBe(true);
  });

  it('宿主提供运行时注册表时登记原生审批上下文，处理器停止时释放登记', async () => {
    const handler = await startedHandler();
    const lease = { dispose: vi.fn() };
    const register = vi.fn(() => lease);
    const abortSignal = new AbortController().signal;

    const registered = registerNativeApprovalRuntime({
      channelRuntime: { runtimeContexts: { register } },
      accountId: ACCOUNT,
      abortSignal,
    });

    expect(register).toHaveBeenCalledWith({
      channelId: 'qqbot',
      accountId: ACCOUNT,
      capability: NATIVE_CAPABILITY,
      context: { accountId: ACCOUNT },
      abortSignal,
    });
    expect(registered).toBe(lease);
    // 处理器停止时释放登记，宿主随即停掉这个账号的原生处理器
    handler.attachNativeRuntime(registered);
    await handler.stop();
    expect(lease.dispose).toHaveBeenCalledTimes(1);
  });

  it('宿主没有运行时注册表时不登记', () => {
    expect(registerNativeApprovalRuntime({ accountId: ACCOUNT })).toBeNull();
    expect(registerNativeApprovalRuntime({ channelRuntime: {}, accountId: ACCOUNT })).toBeNull();
  });

  it('宿主没有原生审批模块时不登记', () => {
    f.loadNativeApprovalSdk.mockReturnValue(null);
    const register = vi.fn();

    expect(registerNativeApprovalRuntime({ channelRuntime: { runtimeContexts: { register } }, accountId: ACCOUNT })).toBeNull();

    expect(register).not.toHaveBeenCalled();
  });
});
