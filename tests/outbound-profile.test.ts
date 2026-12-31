import assert from 'node:assert/strict';
import * as path from 'node:path';
import { afterEach, it as test, vi } from 'vitest';
import { sendMedia } from '../src/outbound/media-send.js';
import { registerGateway, unregisterGateway } from '../src/outbound/outbound-service.js';
import { tryGetQQBotRuntime } from '../src/runtime.js';

vi.mock('../src/runtime.js', () => ({ tryGetQQBotRuntime: vi.fn() }));

// A real fixture under os.tmpdir() would already be allowed, hiding the regression.
const synthetic = path.resolve('/synthetic');
const profile = path.join(synthetic, 'profile');
const redirected = path.join(synthetic, 'redirected');
const outbound = path.join(profile, 'media', 'outbound');
const file = path.join(outbound, 'sample.pdf');
const outside = path.join(profile, 'private.pdf');
const link = path.join(outbound, 'link.pdf');
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const prefix = path.resolve('/synthetic') + path.sep;
  return {
    ...fs,
    existsSync: (p: string) => p.startsWith(prefix) || fs.existsSync(p),
    realpathSync: (p: string) => {
      if (!p.startsWith(prefix)) return fs.realpathSync(p);
      if (p === link) return outside;
      if (p === path.join(redirected, 'media', 'outbound')) return profile;
      return p;
    },
  };
});

function send(source: string) {
  return sendMedia({ accountId: 'acc', to: 'c2c:u1', source });
}

afterEach(() => {
  unregisterGateway('acc');
  vi.resetAllMocks();
});

await test('only the active host profile outbound directory is added, independently of the workspace', async () => {
  vi.mocked(tryGetQQBotRuntime).mockReturnValue({ state: { resolveStateDir: () => profile } } as never);
  const sendFile = vi.fn(async () => ({ id: 'sent' }));
  registerGateway('acc', { sendFile } as never);

  assert.deepEqual(await send(file), { messageId: 'sent' });
  for (const blocked of [
    outside, link,
    path.join(profile, 'media', 'inbound', 'input.pdf'),
    path.join(profile, 'media', 'outbound-copy', 'other.pdf'),
    path.join(synthetic, 'other', 'media', 'outbound', 'sample.pdf'),
  ]) {
    assert.match((await send(blocked)).error ?? '', /文件路径不在允许的目录中/);
  }
  assert.equal(sendFile.mock.calls.length, 1);
});

await test('a redirected outbound directory does not authorize its target', async () => {
  vi.mocked(tryGetQQBotRuntime).mockReturnValue({ state: { resolveStateDir: () => redirected } } as never);
  assert.match((await send(outside)).error ?? '', /文件路径不在允许的目录中/);
});

await test('an unavailable host state resolver grants no additional file access', async () => {
  vi.mocked(tryGetQQBotRuntime).mockReturnValue({} as never);
  assert.match((await send(file)).error ?? '', /文件路径不在允许的目录中/);
});
