/**
 * Pairing Runtime 动态加载（兼容旧版框架）
 *
 * 从 OpenClaw 安装目录动态加载 conversation-runtime 模块中的配对函数。
 * 宿主没有导出按配对码批准的函数，审批需要在宿主机器上执行 CLI。
 * 不支持时返回 null，配对功能降级为不可用。
 */
import { createRequire } from 'node:module';
import path from 'node:path';

export interface PairingApi {
  readAllowFromStore: (params: { channel: string; accountId: string }) => Promise<string[]>;
  issueChallenge: (params: { channel: string; id: string; accountId: string }) => Promise<{ code: string }>;
  buildReply: (params: { code: string; channel: string }) => string;
}

interface HostPairingModule {
  readChannelAllowFromStore: (channel: string, env?: NodeJS.ProcessEnv, accountId?: string) => Promise<string[]>;
  upsertChannelPairingRequest: (params: { channel: string; id: string; accountId: string }) => Promise<{ code: string }>;
  buildPairingReply: (params: { channel: string; idLine: string; code: string }) => string;
}

let _api: PairingApi | null | undefined;

/** 获取 Pairing API，首次调用触发加载并缓存 */
export function getPairingApi(): PairingApi | null {
  if (_api !== undefined) return _api;
  _api = loadPairingApi();
  return _api;
}

function loadPairingApi(): PairingApi | null {
  const currentFile = __filename;
  const req = createRequire(currentFile);
  const pluginRoot = path.resolve(path.dirname(currentFile), '..', '..');
  const fs = req('node:fs') as typeof import('node:fs');

  const tryLoad = (root: string): HostPairingModule | null => {
    for (const rel of ['dist/plugin-sdk/conversation-runtime.js', 'plugin-sdk/conversation-runtime.js']) {
      const p = path.join(root, rel);
      try {
        if (!fs.existsSync(p)) continue;
        const loaded = req(p) as Partial<HostPairingModule> | null;
        if (
          loaded
          && typeof loaded.readChannelAllowFromStore === 'function'
          && typeof loaded.upsertChannelPairingRequest === 'function'
          && typeof loaded.buildPairingReply === 'function'
        ) {
          return loaded as HostPairingModule;
        }
      } catch { /* try next */ }
    }
    return null;
  };

  let mod: HostPairingModule | null = null;
  try {
    const { findOpenclawRoot } = req(path.join(pluginRoot, 'scripts', 'link-sdk-core.cjs')) as {
      findOpenclawRoot: (root: string) => string | null;
    };
    const root = findOpenclawRoot(pluginRoot);
    if (root) mod = tryLoad(root);
  } catch { /* fallback */ }

  if (!mod) {
    try {
      const entry = process.argv[1];
      if (entry) {
        const realEntry = fs.realpathSync(entry);
        let dir = path.dirname(realEntry);
        for (let i = 0; i < 6; i++) {
          mod = tryLoad(dir);
          if (mod) break;
          const parent = path.dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
      }
    } catch { /* fallback */ }
  }

  if (!mod) return null;

  return {
    // readChannelAllowFromStore(channel, env?, accountId?) — 位置参数
    readAllowFromStore: (params) =>
      mod.readChannelAllowFromStore(params.channel, undefined, params.accountId),

    // upsertChannelPairingRequest({ channel, id, accountId }) — 对象参数
    issueChallenge: (params) =>
      mod.upsertChannelPairingRequest({
        channel: params.channel,
        id: params.id,
        accountId: params.accountId,
      }).then((r) => ({ code: String(r.code) })),

    // buildPairingReply({ channel, idLine, code }) — 对象参数
    buildReply: (params) =>
      mod.buildPairingReply({
        channel: params.channel,
        idLine: '', // qqbot 无额外 ID 信息，留空即可
        code: params.code,
      }),
  };
}
