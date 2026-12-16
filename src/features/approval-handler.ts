/**
 * QQBot Approval Handler
 *
 * 监听 Gateway 的 exec/plugin/system-agent approval 事件，
 * 直接调用 QQ API 发送带 Inline Keyboard 的审批消息。
 * 参考 DiscordExecApprovalHandler 的实现模式。
 *
 * 新版宿主会把审批请求直接交给插件发卡（原生审批，见 approval-native.ts），
 * 事件路径只作为宿主没有接手时的补充；两条路径按审批 ID 去重。
 *
 * 兼容性：gateway-runtime / approval-runtime 模块在 openclaw < 3.22 上不存在，
 * 使用动态 import 避免插件整体加载失败，旧版框架上审批功能自动降级（不可用）。
 */

import type { OpenClawConfig } from "openclaw/plugin-sdk";
import { getBotForAccount } from "../bot-instance.js";
import type { PluginLogger } from '../utils/plugin-logger.js';
import type { InlineKeyboard, KeyboardButton } from "../types.js";

import { loadApprovalGatewayRuntime, type ApprovalGatewayClient } from '../adapter/gateway.js';
type EventFrame = {
  event: string;
  payload: unknown;
};

/** approval-runtime 中的审批请求/结果类型（内联定义，避免顶层 import） */
interface ExecApprovalRequest {
  id: string;
  expiresAtMs: number;
  request: {
    commandPreview?: string;
    command?: string;
    cwd?: string;
    agentId?: string;
    turnSourceAccountId?: string;
    sessionKey?: string;
    turnSourceTo?: string;
    [key: string]: unknown;
  };
}

interface ExecApprovalResolved {
  id: string;
  decision: string;
  resolvedBy?: string;
  [key: string]: unknown;
}

interface PluginApprovalRequest {
  id: string;
  request: {
    timeoutMs?: number;
    severity?: "critical" | "info" | string;
    title: string;
    description?: string;
    toolName?: string;
    pluginId?: string;
    agentId?: string;
    turnSourceAccountId?: string;
    sessionKey?: string;
    turnSourceTo?: string;
    [key: string]: unknown;
  };
}

interface PluginApprovalResolved {
  id: string;
  decision: string;
  resolvedBy?: string;
  [key: string]: unknown;
}

/** 系统智能体（配置变更等）的审批请求，ID 前缀为 system-agent: */
interface SystemAgentApprovalRequest {
  id: string;
  createdAtMs: number;
  expiresAtMs: number;
  request: {
    title: string;
    description: string;
    allowedDecisions?: readonly string[];
    agentId?: string | null;
    sessionKey?: string | null;
    turnSourceAccountId?: string | null;
    turnSourceTo?: string | null;
    [key: string]: unknown;
  };
}

export type AnyApprovalRequest = ExecApprovalRequest | PluginApprovalRequest | SystemAgentApprovalRequest;
// ─── 类型 ───────────────────────────────────────────────────

export interface QQBotApprovalHandlerOpts {
  accountId: string;
  appId: string;
  clientSecret: string;
  cfg: OpenClawConfig;
  gatewayUrl?: string;
  log?: PluginLogger;
}

export type ApprovalKind = 'exec' | 'plugin' | 'system-agent';

type CachedApprovalRequest =
  | { kind: 'exec'; request: ExecApprovalRequest }
  | { kind: 'plugin'; request: PluginApprovalRequest }
  | { kind: 'system-agent'; request: SystemAgentApprovalRequest };

export type QQTarget = { type: 'c2c' | 'group'; id: string };

type PendingEntry = {
  timeoutId: ReturnType<typeof setTimeout>;
  /** 发卡结果：完成后卡片已发出，拒绝表示发送失败 */
  sent: Promise<void>;
};

/** 系统智能体审批只接受这两种决策 */
const SYSTEM_AGENT_DECISIONS: readonly ApprovalDecision[] = ['allow-once', 'deny'];

/** 已结束审批的记录保留多久；只需覆盖事件路径的 2 秒延迟，过期记录在下一次登记时清除 */
const FINISHED_RETENTION_MS = 60_000;

// ─── 辅助函数 ───────────────────────────────────────────────

function toShortId(approvalId: string): string {
  return approvalId.replace(/^(exec|plugin|system-agent):/, '').slice(0, 8);
}

function resolveApprovalKind(approvalId: string): ApprovalKind {
  if (approvalId.startsWith('plugin:')) return 'plugin';
  if (approvalId.startsWith('system-agent:')) return 'system-agent';
  return 'exec';
}

function buildExecApprovalText(request: ExecApprovalRequest): string {
  const expiresIn = Math.max(
    0,
    Math.round((request.expiresAtMs - Date.now()) / 1000)
  );
  const lines: string[] = ["🔐 命令执行审批", ""];
  const cmd = request.request.commandPreview ?? request.request.command ?? "";
  if (cmd) lines.push(`\`\`\`\n${cmd.slice(0, 300)}\n\`\`\``);
  if (request.request.cwd) lines.push(`📁 目录: ${request.request.cwd}`);
  if (request.request.agentId) lines.push(`🤖 Agent: ${request.request.agentId}`);
  lines.push("", `⏱️ 超时: ${expiresIn} 秒`);
  return lines.join("\n");
}

function buildPluginApprovalText(request: PluginApprovalRequest): string {
  const timeoutSec = Math.round((request.request.timeoutMs ?? 120_000) / 1000);
  const severityIcon =
    request.request.severity === "critical" ? "🔴"
    : request.request.severity === "info" ? "🔵"
    : "🟡";

  const lines: string[] = [`${severityIcon} 审批请求`, ""];
  lines.push(`📋 ${request.request.title}`);
  if (request.request.description) lines.push(`📝 ${request.request.description}`);
  if (request.request.toolName) lines.push(`🔧 工具: ${request.request.toolName}`);
  if (request.request.pluginId) lines.push(`🔌 插件: ${request.request.pluginId}`);
  if (request.request.agentId) lines.push(`🤖 Agent: ${request.request.agentId}`);
  lines.push("", `⏱️ 超时: ${timeoutSec} 秒`);
  return lines.join("\n");
}

function buildSystemAgentApprovalText(request: SystemAgentApprovalRequest): string {
  const expiresIn = Math.max(
    0,
    Math.round((request.expiresAtMs - Date.now()) / 1000)
  );
  const lines: string[] = ["🛠️ OpenClaw 变更需要审批", ""];
  lines.push(`📋 ${request.request.title}`);
  if (request.request.description) lines.push(`📝 ${request.request.description}`);
  if (request.request.agentId) lines.push(`🤖 Agent: ${request.request.agentId}`);
  lines.push("", `⏱️ 超时: ${expiresIn} 秒`);
  return lines.join("\n");
}

export type ApprovalDecision = 'allow-once' | 'allow-always' | 'deny';

const ALL_DECISIONS: readonly ApprovalDecision[] = ['allow-once', 'allow-always', 'deny'];

function readDecisionList(value: unknown): ApprovalDecision[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return ALL_DECISIONS.filter((decision) => value.includes(decision));
}

/**
 * 按宿主的规则算出这次审批可用的决策，顺序固定
 *
 * 宿主收到不在其中的决策会拒绝，例如执行审批 ask=always 时的“始终允许”；“拒绝”始终可用。
 * 宿主明确给出了可用决策列表时只认这个列表，空列表或全是未知值时只剩“拒绝”；
 * 没有这个字段时才用默认值。
 */
export function resolveApprovalDecisions(
  kind: ApprovalKind,
  detail: unknown
): ApprovalDecision[] {
  const info = (detail ?? {}) as Record<string, unknown>;
  // 系统智能体审批没有“始终允许”
  const defaults = kind === 'system-agent' ? SYSTEM_AGENT_DECISIONS : ALL_DECISIONS;
  let decisions = Array.isArray(info.allowedDecisions)
    ? readDecisionList(info.allowedDecisions)
    : [...defaults];

  if (kind === 'exec') {
    // 与宿主一致：执行审批只有“始终允许”可能不可用
    const alwaysUnavailable =
      info.ask === 'always' || readDecisionList(info.unavailableDecisions).includes('allow-always');
    if (alwaysUnavailable) {
      decisions = decisions.filter((decision) => decision !== 'allow-always');
    }
  }
  if (!decisions.includes('deny')) {
    decisions.push('deny');
  }

  return decisions;
}

const BUTTON_SPECS: Record<ApprovalDecision, { id: string; label: string; visitedLabel: string; style: 0 | 1 }> = {
  'allow-once': { id: 'allow', label: '✅ 允许一次', visitedLabel: '已允许', style: 1 },
  'allow-always': { id: 'always', label: '⭐ 始终允许', visitedLabel: '已始终允许', style: 1 },
  deny: { id: 'deny', label: '❌ 拒绝', visitedLabel: '已拒绝', style: 0 },
};

/**
 * Inline Keyboard（内嵌回调型按钮）
 * type=1(Callback)：点击触发 INTERACTION_CREATE，button_data = data 字段
 * group_id 相同 → 点一个后其余变灰（多选一语义）
 * click_limit=1 → 每人只能点一次
 * permission.type=2 → 所有人可操作
 */
export function buildApprovalKeyboard(
  approvalId: string,
  decisions: readonly ApprovalDecision[]
): InlineKeyboard {
  const makeBtn = (decision: ApprovalDecision): KeyboardButton => {
    const spec = BUTTON_SPECS[decision];
    return {
      id: spec.id,
      render_data: { label: spec.label, visited_label: spec.visitedLabel, style: spec.style },
      action: {
        type: 1,
        data: `approve:${approvalId}:${decision}`,
        permission: { type: 2 },
        click_limit: 1,
      },
      group_id: 'approval',
    };
  };
  return {
    content: {
      rows: [{ buttons: ALL_DECISIONS.filter((d) => decisions.includes(d)).map(makeBtn) }],
    },
  };
}

/** 审批卡片的文字和按钮；宿主原生路径与插件事件路径共用 */
export function buildApprovalCard(
  request: AnyApprovalRequest,
  kind: ApprovalKind
): { text: string; keyboard: InlineKeyboard } {
  const text =
    kind === "plugin"
      ? buildPluginApprovalText(request as PluginApprovalRequest)
      : kind === "system-agent"
        ? buildSystemAgentApprovalText(request as SystemAgentApprovalRequest)
        : buildExecApprovalText(request as ExecApprovalRequest);
  return { text, keyboard: buildApprovalKeyboard(request.id, resolveApprovalDecisions(kind, request.request)) };
}

/** 审批从发卡到过期的时长 */
function approvalTimeoutMs(request: AnyApprovalRequest, kind: ApprovalKind): number {
  if (kind === "plugin") {
    return (request.request as PluginApprovalRequest["request"]).timeoutMs ?? 120_000;
  }
  return Math.max(0, (request as ExecApprovalRequest).expiresAtMs - Date.now());
}

/** 从 sessionKey 或目标地址里找出 QQ 会话（OpenID 为 32 位十六进制或 UUID）；找不到时返回 null */
export function parseQQBotTarget(value: string | null | undefined): QQTarget | null {
  const m = value?.match(/qqbot:(c2c|direct|group):([0-9A-Za-z-]+)/i);
  if (!m) return null;
  const type = m[1]!.toLowerCase() === "group" ? "group" : "c2c";
  return { type, id: m[2]! };
}

/** 请求对应的 QQ 会话：请求所属的会话，或触发这次操作的会话 */
export function resolveNativeTarget(request: AnyApprovalRequest): QQTarget | null {
  return (
    parseQQBotTarget(request.request.sessionKey) ?? parseQQBotTarget(request.request.turnSourceTo)
  );
}

/** 请求是否属于本账号：没有标注账号，或标注的就是本账号 */
function isOwnRequest(request: AnyApprovalRequest, accountId: string): boolean {
  const reqAccountId = request.request.turnSourceAccountId?.trim();
  return !reqAccountId || reqAccountId === accountId;
}

function cacheRequest(
  request: AnyApprovalRequest,
  kind: ApprovalKind
): CachedApprovalRequest {
  return kind === "plugin"
    ? { kind: "plugin", request: request as PluginApprovalRequest }
    : kind === "system-agent"
      ? { kind: "system-agent", request: request as SystemAgentApprovalRequest }
      : { kind: "exec", request: request as ExecApprovalRequest };
}

// ─── Handler 类 ──────────────────────────────────────────────

export class QQBotApprovalHandler {
  private gatewayClient: ApprovalGatewayClient | null = null;
  private pending = new Map<string, PendingEntry>();
  private requestCache = new Map<string, CachedApprovalRequest>();
  private opts: QQBotApprovalHandlerOpts;
  private started = false;
  private connected = false;
  private nativeLease: { dispose: () => void } | null = null;
  /** 已结束的审批和结束时刻，用于拦住延迟中的补发 */
  private finished = new Map<string, number>();

  constructor(opts: QQBotApprovalHandlerOpts) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    const { log } = this.opts;
    log?.debug?.(`[qqbot:${this.opts.accountId}] approval-handler: starting`);

    // 动态加载 gateway-runtime（兼容旧版框架 / pnpm 环境）
    const gatewayRuntime = loadApprovalGatewayRuntime();
    if (!gatewayRuntime) {
      log?.debug?.(`[qqbot:${this.opts.accountId}] approval-handler: gateway-runtime not available, approval disabled`);
      this.started = false;
      return;
    }

    try {
      this.gatewayClient = await gatewayRuntime.createOperatorApprovalsGatewayClient({
        config: this.opts.cfg,
        gatewayUrl: this.opts.gatewayUrl,
        clientDisplayName: "QQBot Approval Handler",
        onEvent: (evt: EventFrame) => this.handleGatewayEvent(evt),
        onHelloOk: () => {
          this.connected = true;
          log?.debug?.(`[qqbot:${this.opts.accountId}] approval-handler: connected to gateway`);
        },
        onConnectError: (err: { message: string }) => log?.error(`[qqbot:${this.opts.accountId}] approval-handler: connect error: ${err.message}`),
        onClose: (code: number, reason: string) => {
          this.connected = false;
          log?.debug?.(`[qqbot:${this.opts.accountId}] approval-handler: gateway closed: ${code} ${reason}`);
        },
      });
      this.gatewayClient.start();
      setApprovalFeatureAvailable(true);
    } catch (err) {
      log?.error(`[qqbot:${this.opts.accountId}] approval-handler: failed to create gateway client: ${err}`);
      this.started = false;
    }
  }

  /** 持有宿主原生审批上下文的登记，随处理器停止一起释放 */
  attachNativeRuntime(lease: { dispose: () => void } | null): void {
    this.nativeLease?.dispose();
    this.nativeLease = lease;
  }

  async stop(): Promise<void> {
    this.started = false;
    this.nativeLease?.dispose();
    this.nativeLease = null;
    for (const entry of this.pending.values()) clearTimeout(entry.timeoutId);
    this.pending.clear();
    this.requestCache.clear();
    this.finished.clear();
    await this.gatewayClient?.stop();
    this.gatewayClient = null;
    this.opts.log?.debug(`[qqbot:${this.opts.accountId}] approval-handler: stopped`);
  }

  /** gateway 是否已建立连接 */
  get isConnected(): boolean { return this.connected; }

  /** 处理器是否在运行 */
  get isStarted(): boolean { return this.started; }

  /** 检查是否有指定 shortId 对应的 pending 审批 */
  hasShortId(shortId: string): boolean {
    for (const id of this.pending.keys()) {
      if (toShortId(id) === shortId) return true;
    }
    return false;
  }

  /** 宿主原生路径是否该处理这个请求：属于本账号，且能找到发卡的 QQ 会话 */
  shouldHandleNative(request: AnyApprovalRequest): boolean {
    if (!this.started || !isOwnRequest(request, this.opts.accountId)) return false;
    return resolveNativeTarget(request) !== null;
  }

  /**
   * 宿主原生路径发卡。同一审批只发一张卡：已在发送或已发出的直接沿用上一次的结果，
   * 发送失败则抛出，由宿主记录。
   */
  async deliverNative(
    request: AnyApprovalRequest,
    kind: ApprovalKind,
    target: QQTarget
  ): Promise<QQTarget | null> {
    if (!this.started) return null;
    await this.deliverOnce(request, kind, target);
    return target;
  }

  /** 宿主原生路径的发卡失败记录 */
  reportNativeError(message: string): void {
    this.opts.log?.error(`[qqbot:${this.opts.accountId}] approval-handler: ${message}`);
  }

  /** 审批结束（已决定或过期）后清除它的状态 */
  forget(approvalId: string): void {
    const entry = this.pending.get(approvalId);
    if (!entry) return;
    clearTimeout(entry.timeoutId);
    this.pending.delete(approvalId);
    this.requestCache.delete(approvalId);
  }

  /** 记住已经结束的审批，延迟中的发卡不再补发；登记时顺带清掉过期的记录 */
  private markFinished(approvalId: string): void {
    const now = Date.now();
    for (const [id, finishedAt] of this.finished) {
      if (now - finishedAt >= FINISHED_RETENTION_MS) this.finished.delete(id);
    }
    this.finished.set(approvalId, now);
  }

  /** 审批已结束（已决定、过期或宿主收尾）：清除状态，并让延迟中的发卡不再补发 */
  finish(approvalId: string): void {
    this.forget(approvalId);
    this.markFinished(approvalId);
  }

  /**
   * 保证同一审批只发出一张卡。已有发送在进行或已完成时等待它的结果：
   * 成功就沿用，失败则由调用方自己发一次。
   */
  private async deliverOnce(
    request: AnyApprovalRequest,
    kind: ApprovalKind,
    target: QQTarget
  ): Promise<void> {
    const existing = this.pending.get(request.id);
    if (existing) {
      try {
        await existing.sent;
        return;
      } catch {
        // 上一次发送失败，占位已释放，下面重发
      }
    }
    await this.reserve(request, kind, target).sent;
  }

  /** 占位并开始发卡；发送失败时释放占位 */
  private reserve(request: AnyApprovalRequest, kind: ApprovalKind, target: QQTarget): PendingEntry {
    this.requestCache.set(request.id, cacheRequest(request, kind));
    const timeoutId = setTimeout(() => {
      this.handleTimeout(request.id);
    }, approvalTimeoutMs(request, kind) + 2_000);
    const entry: PendingEntry = { timeoutId, sent: this.sendCard(request, kind, target) };
    entry.sent.catch(() => {
      if (this.pending.get(request.id) === entry) this.forget(request.id);
    });
    this.pending.set(request.id, entry);
    return entry;
  }

  private async sendCard(request: AnyApprovalRequest, kind: ApprovalKind, target: QQTarget): Promise<void> {
    const { log, accountId } = this.opts;
    const shortId = toShortId(request.id);
    const { text, keyboard } = buildApprovalCard(request, kind);
    log?.info(`[qqbot:${accountId}] approval-handler: sending ${kind} approval ${shortId} to ${target.type}:${target.id}`);
    const bot = getBotForAccount(accountId);
    await bot.sendTextWithKeyboard({ scope: target.type, targetId: target.id }, text, keyboard as any);
    log?.info(`[qqbot:${accountId}] approval-handler: sent ${kind} approval ${shortId}`);
  }

  /** 解析审批请求（供 Interaction 回调或 /approve 命令调用） */
  async resolveApproval(
    approvalId: string,
    decision: ApprovalDecision
  ): Promise<boolean> {
    if (!this.gatewayClient) {
      this.opts.log?.warn(`[qqbot:${this.opts.accountId}] approval-handler: resolve ignored ${approvalId} → gatewayClient not ready`);
      return false;
    }

    // 查找完整 ID：支持完整 ID（exec:uuid / plugin:uuid / system-agent:uuid）、纯 UUID、或 shortId（8位）
    let fullId = approvalId;
    if (this.pending.has(approvalId)) {
      fullId = approvalId;
    } else {
      // 尝试在 pending keys 中匹配：纯 UUID 可能对应 exec:uuid 或 plugin:uuid
      for (const id of this.pending.keys()) {
        if (id === approvalId) { fullId = id; break; }
        // 纯 UUID 匹配：pending key 的 uuid 部分等于传入值
        if (id.replace(/^(exec|plugin|system-agent):/, "") === approvalId) { fullId = id; break; }
        // shortId 匹配
        if (toShortId(id) === approvalId) { fullId = id; break; }
      }
      // 也在 requestCache 中查找（handleResolved 可能已清除 pending）
      if (fullId === approvalId && !this.requestCache.has(approvalId)) {
        for (const id of this.requestCache.keys()) {
          if (id.replace(/^(exec|plugin|system-agent):/, "") === approvalId) { fullId = id; break; }
        }
      }
    }

    const kind = resolveApprovalKind(fullId);
    // 系统智能体审批由宿主统一的方法提交，需要带上审批类型
    const method = kind === "plugin" ? "plugin.approval.resolve" : kind === "system-agent" ? "approval.resolve" : "exec.approval.resolve";
    const params =
      kind === "system-agent"
        ? { id: fullId, kind: "system-agent", decision }
        : { id: fullId, decision };
    const isPending = this.pending.has(fullId);
    const isCached = this.requestCache.has(fullId);

    this.opts.log?.debug?.(`[qqbot:${this.opts.accountId}] approval-handler: resolving ${fullId} (input=${approvalId}) kind=${kind} → ${decision}, pending=${isPending}, cached=${isCached}`);

    try {
      const result = (await this.gatewayClient.request(method, params)) as { applied?: unknown } | null;
      // 宿主对已结束的审批返回 applied=false：这次决定没有生效，之后也不会再有 resolved 事件
      if (result && typeof result === "object" && result.applied === false) {
        this.opts.log?.info?.(
          `[qqbot:${this.opts.accountId}] approval-handler: ${fullId} already resolved; ${decision} was not applied (method=${method})`
        );
        this.finish(fullId);
        return true;
      }
      this.opts.log?.debug(`[qqbot:${this.opts.accountId}] approval-handler: RPC success ${toShortId(fullId)} → ${decision} (method=${method})`);
      return true;
    } catch (err) {
      this.opts.log?.error(`[qqbot:${this.opts.accountId}] approval-handler: resolve failed: ${err}`);
      return false;
    }
  }

  private handleGatewayEvent(evt: EventFrame): void {
    if (evt.event === "exec.approval.requested") {
      void this.handleRequested(evt.payload as ExecApprovalRequest, "exec");
    } else if (evt.event === "plugin.approval.requested") {
      void this.handleRequested(evt.payload as PluginApprovalRequest, "plugin");
    } else if (evt.event === "openclaw.approval.requested") {
      void this.handleRequested(evt.payload as SystemAgentApprovalRequest, "system-agent");
    } else if (
      evt.event === "exec.approval.resolved" ||
      evt.event === "plugin.approval.resolved" ||
      evt.event === "openclaw.approval.resolved"
    ) {
      void this.handleResolved(evt.payload as ExecApprovalResolved);
    }
  }

  private async handleRequested(request: AnyApprovalRequest, kind: ApprovalKind): Promise<void> {
    const { log, accountId } = this.opts;
    const shortId = toShortId(request.id);

    if (!isOwnRequest(request, accountId)) {
      const reqAccountId = request.request.turnSourceAccountId;
      log?.debug?.(`[qqbot:${accountId}] approval-handler: ${kind} ${shortId} ignored → account mismatch (req=${reqAccountId})`);
      return;
    }

    const target = resolveNativeTarget(request);
    if (!target) {
      log?.info(`[qqbot:${accountId}] approval-handler: no QQ target for ${shortId} (session=${request.request.sessionKey})`);
      return;
    }

    // 缓存请求
    this.requestCache.set(request.id, cacheRequest(request, kind));

    // 短暂延迟，确保框架侧 waitDecision 已就绪，避免时序竞争
    await new Promise((r) => setTimeout(r, 2000));

    // 延迟期间审批已经被决定或过期，卡片已经没有用
    if (!this.started || this.finished.has(request.id)) return;

    try {
      await this.deliverOnce(request, kind, target);
    } catch (err) {
      log?.error(`[qqbot:${accountId}] approval-handler: failed to send approval ${shortId}: ${err}`);
    }
  }

  private async handleResolved(resolved: ExecApprovalResolved): Promise<void> {
    const wasPending = this.pending.has(resolved.id);

    this.opts.log?.info(
      `[qqbot:${this.opts.accountId}] approval-handler: gateway confirmed ${toShortId(resolved.id)} → ${resolved.decision} (kind=${resolveApprovalKind(resolved.id)}, resolvedBy=${resolved.resolvedBy ?? "unknown"}, wasPending=${wasPending})`
    );

    // 框架 Forwarder 负责发送 resolved 通知（已通过 buildResolvedPayload=null 抑制），此处不重复发送
    this.finish(resolved.id);
  }

  private handleTimeout(approvalId: string): void {
    if (!this.pending.has(approvalId)) return;
    this.finish(approvalId);
    this.opts.log?.info(`[qqbot:${this.opts.accountId}] approval-handler: timeout ${toShortId(approvalId)}`);
    // 超时由框架处理，此处仅清理状态，不重复发消息
  }
}

// ─── 模块级 handler 注册 ────────────────────────────────────

const _handlers = new Map<string, QQBotApprovalHandler>();

/** 审批功能是否可用（gateway-runtime 模块加载成功则为 true） */
let _approvalFeatureAvailable = false;

export function isApprovalFeatureAvailable(): boolean {
  return _approvalFeatureAvailable;
}

export function setApprovalFeatureAvailable(available: boolean): void {
  _approvalFeatureAvailable = available;
}

export function registerApprovalHandler(accountId: string, handler: QQBotApprovalHandler): void {
  _handlers.set(accountId, handler);
}

export function unregisterApprovalHandler(accountId: string): void {
  _handlers.delete(accountId);
}

export function getApprovalHandler(accountId: string): QQBotApprovalHandler | undefined {
  return _handlers.get(accountId);
}

export function findApprovalHandlerForShortId(shortId: string): QQBotApprovalHandler | undefined {
  for (const handler of _handlers.values()) {
    if (handler.hasShortId(shortId)) return handler;
  }
  return undefined;
}
