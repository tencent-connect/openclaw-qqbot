/**
 * QQ Bot 原生审批
 *
 * 宿主按内置通道的约定把审批请求直接交给插件发卡：插件在通道声明里提供 approvalCapability，
 * 并为每个账号登记运行时上下文；宿主据此启动原生处理器，并停止转发纯文字的审批提醒。
 * 旧宿主没有这套约定时不声明，审批行为与之前一致。
 */
import { loadNativeApprovalSdk } from '../adapter/gateway.js';
import {
  buildApprovalCard,
  getApprovalHandler,
  parseQQBotTarget as parseApprovalQQTarget,
  resolveNativeTarget,
  type AnyApprovalRequest,
  type ApprovalKind,
  type QQBotApprovalHandler,
  type QQTarget,
} from './approval-handler.js';

/** 登记给宿主的上下文：宿主在每个回调里原样带回 */
interface NativeRuntimeContext {
  accountId: string;
}

/** 宿主调用回调时传入的参数，这里只读取用到的字段 */
type HostCallbackParams = Record<string, unknown>;

type RequestCallbacks = HostCallbackParams & {
  request: AnyApprovalRequest;
  approvalKind: ApprovalKind;
};

export interface QQBotApprovalNativeRuntime {
  eventKinds: readonly ApprovalKind[];
  availability: {
    isConfigured: (params: HostCallbackParams) => boolean;
    shouldHandle: (params: RequestCallbacks) => boolean;
  };
  presentation: {
    buildPendingPayload: (params: RequestCallbacks) => { text: string; keyboard: unknown };
    buildResolvedResult: (params: HostCallbackParams) => { kind: 'leave' };
    buildExpiredResult: (params: HostCallbackParams) => { kind: 'leave' };
  };
  transport: {
    prepareTarget: (params: { plannedTarget: { target: { to: string } } }) => { dedupeKey: string; target: QQTarget } | null;
    deliverPending: (params: RequestCallbacks & { preparedTarget: QQTarget }) => Promise<QQTarget | null>;
  };
  observe: {
    onDeliveryError: (params: RequestCallbacks & { error: unknown }) => void;
    onFinalized: (params: RequestCallbacks) => void;
  };
}

const QQ_TARGET_RE = /^qqbot:(c2c|direct|group):([0-9A-Za-z-]+)$/;

function parseQQBotTarget(to: unknown): QQTarget | null {
  return typeof to === 'string' && QQ_TARGET_RE.test(to) ? parseApprovalQQTarget(to) : null;
}

function toQQBotTarget(target: QQTarget): string {
  return `qqbot:${target.type}:${target.id}`;
}

function resolveHandler(context: unknown): QQBotApprovalHandler | undefined {
  const accountId = (context as NativeRuntimeContext | undefined)?.accountId;
  return accountId ? getApprovalHandler(accountId) : undefined;
}

/** 宿主为每个账号运行的原生审批处理器所依赖的回调 */
export function createQQBotApprovalNativeRuntime(): QQBotApprovalNativeRuntime {
  return {
    eventKinds: ['exec', 'plugin', 'system-agent'],
    availability: {
      isConfigured: ({ context }) => resolveHandler(context)?.isStarted ?? false,
      shouldHandle: ({ context, request }) => resolveHandler(context)?.shouldHandleNative(request) ?? false,
    },
    presentation: {
      buildPendingPayload: ({ request, approvalKind }) => buildApprovalCard(request, approvalKind),
      // QQ 已发出的消息不能编辑，审批结束后保持原样
      buildResolvedResult: () => ({ kind: 'leave' }),
      buildExpiredResult: () => ({ kind: 'leave' }),
    },
    transport: {
      prepareTarget: (params: { plannedTarget: { target: { to?: string } } }) => {
      const to = params.plannedTarget?.target?.to;
      const target = parseQQBotTarget(to);
      return target ? { dedupeKey: to as string, target } : null;
    },
      deliverPending: ({ context, request, approvalKind, preparedTarget }) => {
        const handler = resolveHandler(context);
        return handler
          ? handler.deliverNative(request, approvalKind, preparedTarget)
          : Promise.resolve(null);
      },
    },
    observe: {
      onDeliveryError: ({ context, request, approvalKind, error }) => {
        const message = error instanceof Error ? error.message : String(error);
        resolveHandler(context)?.reportNativeError(
          `failed to send ${approvalKind} approval ${request.id}: ${message}`,
        );
      },
      onFinalized: ({ context, request }) => {
        resolveHandler(context)?.forget(request.id);
      },
    },
  };
}

/** 通道声明里的审批能力：审批卡片发到触发它的 QQ 会话 */
export function createQQBotApprovalCapability() {
  return {
    delivery: {
      // 宿主只在目标账号的原生处理器运行期间停止转发纯文字提醒
      shouldSuppressForwardingFallback: () => true,
    },
    nativeRuntime: createQQBotApprovalNativeRuntime(),
    native: {
      describeDeliveryCapabilities: () => ({
        enabled: true,
        preferredSurface: 'origin' as const,
        supportsOriginSurface: true,
        supportsApproverDmSurface: false,
      }),
      resolveOriginTarget: ({ request }: { request: AnyApprovalRequest }) => {
        const target = resolveNativeTarget(request);
        return target ? { to: toQQBotTarget(target) } : null;
      },
    },
  };
}

/**
 * 向宿主登记账号的原生审批上下文。
 * 宿主不支持原生审批（没有对应模块或运行时注册表）时返回 null。
 */
export function registerNativeApprovalRuntime(params: {
  channelRuntime?: unknown;
  accountId: string;
  abortSignal?: AbortSignal;
}): { dispose: () => void } | null {
  const sdk = loadNativeApprovalSdk();
  const registry = (params.channelRuntime as { runtimeContexts?: { register?: unknown } } | undefined)
    ?.runtimeContexts;
  if (!sdk || typeof registry?.register !== 'function') return null;
  const register = registry.register as (input: Record<string, unknown>) => { dispose: () => void } | null;
  return (
    register.call(registry, {
      channelId: 'qqbot',
      accountId: params.accountId,
      capability: sdk.capability,
      context: { accountId: params.accountId } satisfies NativeRuntimeContext,
      abortSignal: params.abortSignal,
    }) ?? null
  );
}
