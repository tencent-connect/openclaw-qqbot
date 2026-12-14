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
import { resolveOwnerAdminEntriesFromRuntime } from '../auth/admin-allowlist.js';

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
 *   },
 *   // 访问控制：c2cMode / groupMode / allowFrom / groupAllowFrom
 *   // 管理授权：宿主 commands.ownerAllowFrom 中适用于本账户的条目（拿不到配置时为空）
 *   ownerAllowFrom: string[],
 * }
 * ```
 *
 * 使用者可在 `policy.group` 上添加自定义字段，如：
 * ```
 * ctx.state.policy.toolPolicy = "full";
 * ```
 * 自定义中间件通过 `ctx.state.policy` 读取即可。
 */
export function createPolicyInjector(
  account: ResolvedQQBotAccount,
  opts: { getRuntime?: () => any } = {},
): Middleware {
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
      ownerAllowFrom: readOwnerAdminEntries(opts.getRuntime, account.accountId),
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

/** 取 runtime 再读 owner 条目；runtime 取不到或配置不可用时按无名单处理（不授予） */
function readOwnerAdminEntries(getRuntime: (() => unknown) | undefined, accountId: string): string[] {
  if (!getRuntime) return [];
  try {
    return resolveOwnerAdminEntriesFromRuntime(getRuntime(), accountId);
  } catch {
    return [];
  }
}
