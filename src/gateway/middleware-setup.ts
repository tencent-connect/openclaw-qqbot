/**
 * SDK 中间件编排
 *
 * 根据账户配置组装 SDK 内置中间件链。
 * 中间件负责过滤和上下文富化；concurrencyGuard 负责串行+合并，
 * 合并后的消息继续走完剩余中间件链，最终统一由 bot.on("message") 处理转发。
 */
import type { Middleware, QQBot, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import {
  messageFilter,
  contentSanitizer,
  rateLimiter,
  concurrencyGuard,
  mentionGate,
  quoteRef,
  historyBuffer,
  envelopeFormatter,
  typingIndicator,
  slashCommand,
  errorHandler,
} from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import { buildCommandList } from '../commands/index.js';
import { attachmentProcessor } from '../middleware/attachment.js';
import { assembleBody } from '../dispatch/body-assembler.js';
import { getPersistedRefIndexStore } from '../features/ref-index-store.js';
import { createPolicyInjector } from '../middleware/policy-injector.js';
import { getHistoryStore, historyGroupKey } from '../features/history-store.js';
import { dynamicAccessControl } from '../middleware/access-control.js';
import { stripMentionText } from '../utils/mention.js';
import { getAdapters, type RuntimeAdapters } from '../adapter/resolve.js';

export interface MiddlewareSetupOptions {
  /** 获取 runtime */
  getRuntime: () => any;
}

/**
 * 回合执行中的后续消息由谁排队。
 *
 * 宿主提供会话队列入口（v2026.10.10 起）时交给宿主：新消息可以引导正在执行的回合，/steer 生效。
 * 低版本宿主没有这个入口，插件继续用并发锁把后续消息合并成一条。
 */
export function usesHostQueue(adapters: Pick<RuntimeAdapters, 'dispatchReplyFromConfig'>): boolean {
  return adapters.dispatchReplyFromConfig !== null;
}

/** 紧急指令（/stop）跳过排队，立即处理。 */
export function isStopCommand(ctx: MiddlewareContext): boolean {
  return (ctx.message.content as string ?? '').trim() === '/stop';
}

/**
 * 把处理期间暂存的多条消息合并成一条：保留最后一条，其余消息以 mergedMessages 透传给下游。
 *
 * 只有一条时原样返回。附件汇总到最后一条上；assembledBody 会被清除，
 * 让 dispatch 用合并后的内容重新构建。
 */
export function mergeBufferedContexts(buffered: MiddlewareContext[]): MiddlewareContext {
  const last = buffered[buffered.length - 1];
  if (buffered.length === 1) return last;

  const state = last.state as Record<string, unknown>;
  state.mergedMessages = buffered;

  const attachments = buffered.flatMap((ctx) => ctx.message.attachments ?? []);
  if (attachments.length > 0) {
    last.message.attachments = attachments;
  }

  delete state.assembledBody;

  return last;
}

/** setTimeout 的最大延时，超过后 Node 会按 1 毫秒处理 */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * 宿主排队时的处理超时：单条消息处理超过 maxProcessingMs 就中止这条请求
 * （宿主通过 ctx.signal 取消正在执行的回合）。处理结束或出错时取消计时。
 */
export function processingDeadline(maxProcessingMs: number): Middleware {
  return async function processingDeadline(ctx, next) {
    const timer = setTimeout(() => {
      ctx.log?.warn?.(`processing exceeded ${maxProcessingMs}ms, aborting msgId=${ctx.message.messageId}`);
      ctx.abort('concurrency:processing-timeout');
    }, Math.min(maxProcessingMs, MAX_TIMER_DELAY_MS));
    try {
      await next();
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * 为 QQBot 实例编排完整的中间件链
 */
export function setupMiddlewares(bot: QQBot, account: ResolvedQQBotAccount, opts: MiddlewareSetupOptions): void {
  // 1. 错误兜底（最外层洋葱皮）
  bot.use(errorHandler());

  // 2. 消息过滤：bot 回声 + 消息去重
  bot.use(messageFilter({ skipSelfEcho: false }));

  // 3. 动态策略注入 — 每条消息注入 ctx.state.policy
  //    后续 dynamicAccessControl / mentionGate / historyBuffer 自动读取
  bot.use(createPolicyInjector(account, { getRuntime: opts.getRuntime }));

  // 4. 群历史缓冲 — 放在门控之前，确保所有消息（含未 @bot）都计入上下文
  //    limit 从 ctx.state.policy.group.historyLimit 读取，key 带 accountId 前缀隔离多账号
  bot.use(historyBuffer({
    store: getHistoryStore(),
    groupKey: (ctx) => {
      const gid = ctx.message.groupOpenid;
      if (ctx.message.kind !== 'group' || !gid) return undefined;
      return historyGroupKey(account.accountId, gid);
    },
  }));

  // 5. 动态访问控制 — 从 ctx.state.policy 动态读取，支持 pairing
  bot.use(dynamicAccessControl({
    accountId: account.accountId,
    getRuntime: opts.getRuntime,
  }));

  // 6. 群聊 @bot 门控（从 ctx.state.policy.group 读取动态配置）
  bot.use(mentionGate());
  // 7. 内容清洗（去 @marker、表情标签、多余空白）
  // SDK 用 appId 匹配 @标记，但 QQ openid 不等于 appId，追加 stripMentionText 正确剥离
  bot.use(contentSanitizer({
    parseFaceTags: true,
    transform: (content, ctx) => stripMentionText(content, (ctx.message as any).mentions),
  }));

  // 8. 三层限流（sender / group / global）
  bot.use(rateLimiter());

  // 9. 斜杠命令（在并发锁之前，命令匹配后直接 reply + stop，不排队）
  //    依赖：ctx.state.policy（policyInjector, #3）、ctx.message.*（原始消息）
  //    注意：/stop 是框架级命令，不在 qqbot 命令列表中；宿主排队时由宿主直接受理，
  //    插件用并发锁时由下面的 urgentPredicate 放行
  const slash = slashCommand({ commands: buildCommandList(account, { getRuntime: opts.getRuntime }) });
  bot.use(slash.middleware);

  // 10. 并发串行+合并（在副作用中间件之前）
  //     仅用于没有会话队列入口的低版本宿主；宿主支持时由宿主排队，见 usesHostQueue
  //     - 同 peer 串行处理，避免平台 session conflict
  //     - 处理中消息暂存 buffer；完成后合并为一条，继续走完剩余中间件链
  //       （typingIndicator/quoteRef/attachmentProcessor/... 直到 bot.on("message")）
  //     - 合并时清除 assembledBody 让 dispatch.ts 用合并后 content 重建
  //     - 超时后 abort 处理链（取消 LLM 调用），释放锁并排空缓冲
  //     宿主排队时没有并发锁，处理超时改为按请求计时
  if (!usesHostQueue(getAdapters(opts.getRuntime()))) {
    bot.use(concurrencyGuard({
      strategy: 'merge',
      maxQueue: 50,
      maxProcessingMs: account.processingTimeoutMs,
      urgentPredicate: isStopCommand,
      onMerge: mergeBufferedContexts,
    }));
  } else if (account.processingTimeoutMs > 0) {
    bot.use(processingDeadline(account.processingTimeoutMs));
  }

  // 11. C2C 输入状态指示器
  bot.use(typingIndicator());

  // 12. 引用消息解析（默认优先 msg_elements 获取文件名等丰富信息）
  bot.use(quoteRef({
    store: getPersistedRefIndexStore(account.accountId),
  }));

  // 13. 附件处理（语音 STT 转录 + 图片/文件下载，含被引用消息的附件）
  bot.use(attachmentProcessor({ getRuntime: opts.getRuntime }));

  // 14. 上下文组装（构建框架规约的 body）
  bot.use(envelopeFormatter({
    format: (ctx) => {
      const assembled = assembleBody(ctx, ctx.message as never, account, opts.getRuntime);
      (ctx.state as Record<string, unknown>).assembledBody = assembled;
      return assembled.agentBody;
    },
  }));
}
