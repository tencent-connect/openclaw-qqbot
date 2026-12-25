import type { SlashCommand } from '@tencent-connect/qqbot-nodejs';
import { checkCommandAuth } from './config-util.js';

/** /bot-pairing — DM 配对审批指引 */
export function botPairing(): SlashCommand {
  return {
    name: 'bot-pairing',
    description: '管理 DM 配对审批',
    scope: 'c2c',
    hidden: true,
    usage: `/bot-pairing approve <code>

查看在宿主机器上批准配对码的命令。
配对码由用户首次私聊时自动生成。`,
    authorized: checkCommandAuth,
    handler: async (ctx) => {
      const args = (Array.isArray(ctx.command.args) ? ctx.command.args.join(' ') : String(ctx.command.args ?? '')).trim();
      const parts = args.split(/\s+/);
      const subCmd = parts[0]?.toLowerCase();
      const code = parts[1]?.trim();

      if (subCmd !== 'approve' || !code) {
        return '⚠️ 用法: /bot-pairing approve <配对码>';
      }

      return [
        '⚠️ 配对审批需要在 OpenClaw 宿主机器上执行：',
        '',
        '```bash',
        `openclaw pairing approve qqbot ${code.toUpperCase()}`,
        '```',
        '',
        '每个配对码有效期为 1 小时，过期后让用户重新发消息获取新的配对码。',
      ].join('\n');
    },
  };
}
