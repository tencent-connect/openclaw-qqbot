/**
 * 动态策略注入中间件
 *
 * 每条消息到达时，按 groupId 解析群配置并注入 `ctx.state.policy`。
 * SDK 内置中间件（mentionGate、historyBuffer 等）自动从 `ctx.state.policy`
 * 读取动态策略作为 fallback，无需各自注册 `resolveConfig`。
 *
 * 优先级链（与旧版一致）：
 *   具体群配置 > 通配符 "*" > defaultRequireMention > 硬编码默认值
 */
import type { Middleware } from '@tencent-connect/qqbot-nodejs';
import type { ResolvedQQBotAccount } from '../types.js';
import { DEFAULT_DM_POLICY, DEFAULT_GROUP_POLICY, resolveGroupConfigFromAccount } from '../config.js';

/**
 * 创建 policy injector 中间件。
 *
 * 注入的 `ctx.state.policy` 结构：
 * ```
 * {
 *   scope: "c2c" | "group",
 *   group: {
 *     requireMention: boolean,
 *     ignoreOtherMentions: boolean,
 *     historyLimit: number,
 *     // ... 可扩展任意字段
 *   }
 * }
 * ```
 *
 * 使用者可在 `policy.group` 上添加自定义字段，如：
 * ```
 * ctx.state.policy.toolPolicy = "full";
 * ```
 * 自定义中间件通过 `ctx.state.policy` 读取即可。
 */
export function createPolicyInjector(account: ResolvedQQBotAccount): Middleware {
  return async (ctx, next) => {
    const msg = ctx.message as any;
    const scope = msg.kind as 'c2c' | 'group' | 'dm' | 'channel';

    // 访问控制：dmPolicy（c2c） / groupPolicy（group），兜底值与 access-control 共用 config.ts 的常量
    const groupAllowFrom = account.config?.groupAllowFrom ?? [];
    const policy: Record<string, unknown> = {
      scope,
      accountId: account.accountId,
      c2cMode: account.config?.dmPolicy ?? DEFAULT_DM_POLICY,
      // 未显式配 groupPolicy 时：配了群名单就按名单生效，没有名单才落到 open。
      // 否则"只配 groupAllowFrom"的部署会在升级后丢失群白名单。
      groupMode: account.config?.groupPolicy
        ?? (groupAllowFrom.length > 0 ? 'allowlist' : DEFAULT_GROUP_POLICY),
      allowFrom: account.config?.allowFrom ?? [],
      groupAllowFrom,
    };

    if (scope === 'group') {
      const groupOpenid = msg.groupOpenid ?? '';
      const groupCfg = resolveGroupConfigFromAccount(account, groupOpenid);
      policy.group = {
        requireMention: groupCfg.requireMention,
        ignoreOtherMentions: groupCfg.ignoreOtherMentions,
        historyLimit: groupCfg.historyLimit,
        prompt: groupCfg.prompt,
      };
    }

    ctx.state.policy = policy;
    await next();
  };
}
