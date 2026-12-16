/**
 * 宿主 plugin-sdk 模块的动态加载（兼容旧版框架）
 *
 * openclaw < 3.22 上 gateway-runtime.js 不存在，加载函数返回 null。
 * 审批功能降级为不可用，不影响消息收发等核心能力。
 */
import { createRequire } from 'node:module';
import path from 'node:path';

export interface ApprovalGatewayClient {
  start: () => void | Promise<void>;
  stop: () => void | Promise<void>;
  request: (method: string, params: unknown) => Promise<unknown>;
}

/** 按子路径名在宿主根目录加载 plugin-sdk 模块，找不到时返回 null */
function loadHostPluginSdkModule(name: string): any | null {
  const req = createRequire(__filename);
  const pluginRoot = path.resolve(path.dirname(__filename), '..', '..');
  const fs = req('node:fs') as typeof import('node:fs');

  const tryLoadFromRoot = (root: string) => {
    for (const rel of [`dist/plugin-sdk/${name}.js`, `plugin-sdk/${name}.js`]) {
      const p = path.join(root, rel);
      try {
        if (fs.existsSync(p)) return req(p);
      } catch { /* try next */ }
    }
    return null;
  };

  try {
    const { findOpenclawRoot } = req(path.join(pluginRoot, 'scripts', 'link-sdk-core.cjs')) as {
      findOpenclawRoot: (root: string) => string | null;
    };
    const root = findOpenclawRoot(pluginRoot);
    if (root) {
      const mod = tryLoadFromRoot(root);
      if (mod) return mod;
    }
  } catch { /* fallback */ }

  try {
    const entry = process.argv[1];
    if (entry) {
      const realEntry = fs.realpathSync(entry);
      let dir = path.dirname(realEntry);
      for (let i = 0; i < 6; i++) {
        const mod = tryLoadFromRoot(dir);
        if (mod) return mod;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch { /* fallback */ }

  return null;
}

/** 动态加载 gateway-runtime 模块，旧版框架不可用时返回 null */
export function loadApprovalGatewayRuntime(): {
  createOperatorApprovalsGatewayClient: (...args: any[]) => Promise<ApprovalGatewayClient>;
} | null {
  const mod = loadHostPluginSdkModule('gateway-runtime');
  return mod?.createOperatorApprovalsGatewayClient ? mod : null;
}

/** 宿主原生审批运行时上下文使用的 capability 标识；宿主不支持原生审批时返回 null */
export function loadNativeApprovalSdk(): { capability: string } | null {
  const capability = loadHostPluginSdkModule('approval-handler-adapter-runtime')
    ?.CHANNEL_APPROVAL_NATIVE_RUNTIME_CONTEXT_CAPABILITY;
  return typeof capability === 'string' && capability ? { capability } : null;
}
