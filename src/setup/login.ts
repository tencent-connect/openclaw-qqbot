/**
 * QQ Bot QR 登录 — 两阶段接口适配
 *
 * 使用 @tencent-connect/qqbot-connector 的 startQrConnect 回调 API，
 * 将扫码绑定流程拆分为 start / wait 两个阶段，对接 ChannelPlugin 的
 * gateway.loginWithQrStart / loginWithQrWait。
 */
import type { OpenClawConfig, PluginRuntime } from 'openclaw/plugin-sdk';
import { startQrConnect, type QrConnectCredentials } from '@tencent-connect/qqbot-connector';
import { applyQQBotAccountConfig } from '../config.js';
import { getAdapters } from '../adapter/resolve.js';
import { applyAccountDefaults } from './finalize.js';
import { resolveAccountKey } from './account-key.js';

/** 挂起 QR 登录会话的最大存活时间（5 分钟），防止调用方放弃后在后台无限轮询 */
export const DEFAULT_QR_SESSION_TTL_MS = 5 * 60 * 1000;

// ── 类型 ──

export interface QrLoginStartResult {
  qrDataUrl?: string;
  message: string;
}

export interface QrLoginWaitResult {
  connected: boolean;
  message: string;
  credentials?: QrConnectCredentials[];
}

export interface StartQrLoginOptions {
  source?: string;
  displayQrCodeToConsole?: boolean;
  sessionTtlMs?: number;
}

// ── 挂起的登录会话 ──

interface PendingSession {
  /** 等待扫码结果的 Promise（onSuccess resolve, onFailure reject） */
  credentialsPromise: Promise<QrConnectCredentials[]>;
  /** 取消当前流程 */
  dispose: () => void;
  /** 会话超时清理定时器 */
  ttlTimer?: ReturnType<typeof setTimeout>;
}

const pendingSessions = new Map<string, PendingSession>();

function cleanupSession(key: string, target?: PendingSession): void {
  const current = pendingSessions.get(key);
  if (!current || (target && current !== target)) return;
  if (current.ttlTimer) clearTimeout(current.ttlTimer);
  pendingSessions.delete(key);
}

// ── 启动 QR 登录 ──

export function startQrLogin(
  accountId?: string,
  sourceOrOptions: string | StartQrLoginOptions = 'openclaw',
): Promise<QrLoginStartResult> {
  const key = accountId ?? 'default';
  const opts: StartQrLoginOptions = typeof sourceOrOptions === 'string'
    ? { source: sourceOrOptions }
    : sourceOrOptions;
  const source = opts.source ?? 'openclaw';
  const displayQrCodeToConsole = opts.displayQrCodeToConsole ?? Boolean(process.stdout.isTTY);
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_QR_SESSION_TTL_MS;

  // 清理旧会话
  const existing = pendingSessions.get(key);
  if (existing) {
    cleanupSession(key, existing);
    existing.dispose();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let preQrFailed = false;
    let credentialsResolve!: (creds: QrConnectCredentials[]) => void;
    let credentialsReject!: (err: Error) => void;

    // 凭据 Promise — 在 onSuccess/onFailure 中 settle；挂空 catch 防止取消或提前失败触发 unhandledRejection
    const credentialsPromise = new Promise<QrConnectCredentials[]>((res, rej) => {
      credentialsResolve = res;
      credentialsReject = rej;
    });
    credentialsPromise.catch(() => {});

    let session: PendingSession | undefined;

    const dispose = startQrConnect(
      {
        onQrDisplayed(url) {
          if (settled) return;
          settled = true;
          resolve({
            qrDataUrl: url,
            message: '请使用手机 QQ 扫描二维码完成绑定',
          });
        },
        onSuccess(creds) {
          // 保留会话直到 waitQrLogin 取走结果（或 sessionTtlMs 过期回收），避免扫码过快导致 wait 找不到会话
          credentialsResolve(creds);
        },
        onFailure(err) {
          credentialsReject(err);
          if (!settled) {
            settled = true;
            preQrFailed = true;
            if (session) cleanupSession(key, session);
            reject(err);
          }
        },
      },
      { displayQrCodeToConsole, source },
    );

    if (preQrFailed) return;

    const ttlTimer = sessionTtlMs > 0
      ? setTimeout(() => {
          cleanupSession(key, session);
          dispose();
        }, sessionTtlMs)
      : undefined;
    ttlTimer?.unref?.();

    session = { dispose, credentialsPromise, ttlTimer };
    pendingSessions.set(key, session);
  });
}

// ── 等待扫码结果 ──

interface QrLoginWaitInternalResult extends QrLoginWaitResult {
  /** 仅在 consumeOnSuccess=false 时提供，用于在凭据持久化成功后再确认消费会话 */
  consume?: () => void;
}

async function waitQrLoginInternal(
  accountId?: string,
  timeoutMs?: number,
  options?: { consumeOnSuccess?: boolean },
): Promise<QrLoginWaitInternalResult> {
  const key = accountId ?? 'default';
  const session = pendingSessions.get(key);
  const consumeOnSuccess = options?.consumeOnSuccess ?? true;

  if (!session) {
    return { connected: false, message: '没有正在进行的登录会话，请先运行 login 命令。' };
  }

  const TIMEOUT_SENTINEL = Symbol('qr-wait-timeout');
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const outcome = timeoutMs && timeoutMs > 0
      ? await Promise.race([
          session.credentialsPromise,
          new Promise<typeof TIMEOUT_SENTINEL>((res) => {
            timer = setTimeout(() => res(TIMEOUT_SENTINEL), timeoutMs);
          }),
        ])
      : await session.credentialsPromise;

    if (outcome === TIMEOUT_SENTINEL) {
      // 单次等待超时不销毁会话，允许 web.login.wait 轮询继续等待；兜底由 sessionTtlMs 回收
      return { connected: false, message: '等待扫码超时，请重试。' };
    }

    if (outcome.length === 0) {
      cleanupSession(key, session);
      return { connected: false, message: '未获取到 QQ Bot 凭据。' };
    }

    const consume = () => cleanupSession(key, session);
    if (consumeOnSuccess) {
      consume();
    }

    return {
      connected: true,
      message: `绑定成功！AppID: ${outcome.map((c) => c.appId).join(', ')}`,
      credentials: outcome,
      ...(consumeOnSuccess ? {} : { consume }),
    };
  } catch (err) {
    cleanupSession(key, session);
    return {
      connected: false,
      message: `绑定失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function waitQrLogin(accountId?: string, timeoutMs?: number): Promise<QrLoginWaitResult> {
  const { consume: _consume, ...result } = await waitQrLoginInternal(accountId, timeoutMs, {
    consumeOnSuccess: true,
  });
  return result;
}

// ── 主动取消 ──

export function cancelQrLogin(accountId?: string): void {
  const key = accountId ?? 'default';
  const session = pendingSessions.get(key);
  if (!session) return;
  cleanupSession(key, session);
  session.dispose();
}

// ── 凭据应用与持久化 ──

/** 将扫码返回的一组凭据应用到配置对象（纯函数，setup / auth.login / gateway.loginWithQrWait 共用） */
export function applyQrCredentialsToConfig(
  cfg: OpenClawConfig,
  credentials: QrConnectCredentials[],
  accountId?: string | null,
): OpenClawConfig {
  const resolvedId = accountId ? accountId.trim().toLowerCase() : null;
  let next = cfg;
  for (const cred of credentials) {
    const key = resolveAccountKey(next, cred.appId, resolvedId);
    next = applyQQBotAccountConfig(next, key, {
      appId: cred.appId,
      clientSecret: cred.appSecret,
    });
    // 对齐 setup：写入默认 streaming/dmPolicy，扫码用户加入白名单
    next = applyAccountDefaults(next, key, cred.userOpenid);
  }
  return next;
}

/**
 * 持久化 gateway.loginWithQrWait 返回的凭据。
 * OpenClaw 在 loginWithQrWait 返回 connected=true 后会紧接着调用 startChannel，
 * 因此必须在此先通过宿主 persistConfig 落盘凭据。
 */
export async function persistQrLoginCredentials(
  credentials: QrConnectCredentials[],
  accountId?: string | null,
  runtimeOverride?: PluginRuntime | null,
): Promise<void> {
  const runtime = runtimeOverride !== undefined
    ? runtimeOverride
    : (await import('../runtime.js')).tryGetQQBotRuntime();
  const adapters = runtime ? getAdapters(runtime) : null;
  if (!adapters?.persistConfig) {
    throw new Error('无法持久化 QQ Bot 凭据：当前宿主运行时不支持配置写入。');
  }
  await adapters.persistConfig((draft) => applyQrCredentialsToConfig(draft, credentials, accountId));
}

/**
 * gateway.loginWithQrWait 的完整编排：等待扫码 → 落盘凭据 → 确认消费会话 → 返回结果。
 * 若落盘因临时故障失败，保留会话（仍受 sessionTtlMs 约束），允许重试而无需重新扫码。
 */
export async function completeQrLoginWait(
  params: { accountId?: string; timeoutMs?: number },
  runtimeOverride?: PluginRuntime | null,
): Promise<{ connected: boolean; message: string }> {
  const result = await waitQrLoginInternal(params.accountId, params.timeoutMs, {
    consumeOnSuccess: false,
  });
  if (result.connected && result.credentials?.length) {
    try {
      await persistQrLoginCredentials(result.credentials, params.accountId, runtimeOverride);
    } catch (err) {
      return {
        connected: false,
        message: `扫码成功但保存凭据失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    result.consume?.();
  }
  return { connected: result.connected, message: result.message };
}

// ── 解析 channelInput (appId:clientSecret) ──

export function parseChannelInput(channelInput?: string | null): { appId: string; clientSecret: string } | null {
  if (!channelInput) return null;
  const parts = channelInput.trim().split(':');
  if (parts.length === 2 && parts[0] && parts[1]) {
    return { appId: parts[0], clientSecret: parts[1] };
  }
  return null;
}

// ── auth.login 入口 ──

export interface QqbotLoginParams {
  cfg: Record<string, unknown>;
  accountId?: string | null;
  channelInput?: string | null;
  verbose?: boolean;
  /** 框架注入的 runtime（含 config 持久化 API） */
  [key: string]: unknown;
}

/**
 * auth.login 完整实现。
 *
 * 账号策略：
 *   --account <id>  → 写入指定账户
 *   channelInput     → 用 appId 作为账户键
 *   QR 扫码         → 用扫码返回的 appId 作为新账户键
 */
export async function qqbotLogin({
  cfg,
  accountId,
  channelInput,
  verbose,
  ...rest
}: QqbotLoginParams): Promise<void> {
  // 延迟导入，避免循环依赖
  const { persistAuthConfig } = await import('../adapter/resolve.js');

  const runtime: Record<string, unknown> = rest as any;
  const resolvedId = accountId ? accountId.trim().toLowerCase() : null;

  // 如果传了 appId:clientSecret，直接写入配置
  const parsed = parseChannelInput(channelInput);
  if (parsed) {
    const key = resolveAccountKey(cfg as any, parsed.appId, resolvedId);
    const result = applyQQBotAccountConfig(cfg as any, key, {
      appId: parsed.appId,
      clientSecret: parsed.clientSecret,
    });
    Object.assign(cfg, result);
    // 对齐 setup：写入默认 streaming/dmPolicy
    const withDefaults = applyAccountDefaults(cfg as any, key);
    Object.assign(cfg, withDefaults);
    await persistAuthConfig(runtime, cfg, 'restart');
    if (verbose) console.log(`QQ Bot 已配置 (${key}) AppID: ${parsed.appId}`);
    return;
  }

  // QR 扫码登录
  const { qrDataUrl, message } = await startQrLogin(resolvedId || 'pending');
  console.log(`\n${message}`);
  if (qrDataUrl) console.log(`QR 链接: ${qrDataUrl}`);

  const result = await waitQrLogin(resolvedId || 'pending');
  if (!result.connected || !result.credentials) {
    throw new Error(result.message);
  }

  const next = applyQrCredentialsToConfig(cfg as any, result.credentials, resolvedId);
  Object.assign(cfg, next);
  await persistAuthConfig(runtime, cfg, 'restart');
  console.log(`QQ Bot 登录成功！`);
}
