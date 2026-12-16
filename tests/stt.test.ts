/**
 * STT 配置解析单元测试
 *
 * 锁定未配置 model 时的默认模型：OpenAI 官方接口用 gpt-transcribe，其他接口用 whisper-1。
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { describe, it } from 'vitest';
import { resolveSTTConfig } from '../src/utils/stt.js';

// ── 测试数据 ──────────────────────────────────────────────

const OPENAI_TRANSCRIBE_MODEL = 'gpt-transcribe';
const COMPAT_TRANSCRIBE_MODEL = 'whisper-1';

interface DefaultModelCase {
  name: string;
  baseUrl: string;
  expected: string;
}

const defaultModelCases: DefaultModelCase[] = [
  { name: 'OpenAI 官方接口', baseUrl: 'https://api.openai.com/v1', expected: OPENAI_TRANSCRIBE_MODEL },
  { name: 'OpenAI 官方接口，末尾带斜杠', baseUrl: 'https://api.openai.com/v1/', expected: OPENAI_TRANSCRIBE_MODEL },
  { name: 'OpenAI 官方接口，主机名大写', baseUrl: 'https://API.OPENAI.COM/v1', expected: OPENAI_TRANSCRIBE_MODEL },
  { name: '第三方兼容接口', baseUrl: 'https://relay.example.com/v1', expected: COMPAT_TRANSCRIBE_MODEL },
  { name: '本地服务', baseUrl: 'http://127.0.0.1:8080/v1', expected: COMPAT_TRANSCRIBE_MODEL },
  { name: 'Azure 风格的地址', baseUrl: 'https://res.openai.azure.com/openai', expected: COMPAT_TRANSCRIBE_MODEL },
  { name: '主机名包含 api.openai.com 但不相同', baseUrl: 'https://api.openai.com.example.com/v1', expected: COMPAT_TRANSCRIBE_MODEL },
  { name: 'OpenAI 官方接口，带用户信息', baseUrl: 'https://user:pw@api.openai.com/v1', expected: OPENAI_TRANSCRIBE_MODEL },
  { name: '用户信息里写着 api.openai.com，主机是别的', baseUrl: 'https://api.openai.com@relay.example.com/v1', expected: COMPAT_TRANSCRIBE_MODEL },
  { name: '不是合法地址', baseUrl: 'openai', expected: COMPAT_TRANSCRIBE_MODEL },
];

// ── 用例 ──────────────────────────────────────────────────

describe('resolveSTTConfig', () => {
  for (const testCase of defaultModelCases) {
    it(`插件级配置未指定 model 时：${testCase.name} 默认用 ${testCase.expected}`, () => {
      const cfg = {
        channels: { qqbot: { stt: { baseUrl: testCase.baseUrl, apiKey: 'k' } } },
      };
      assert.strictEqual(resolveSTTConfig(cfg)?.model, testCase.expected);
    });

    it(`框架级配置未指定 model 时：${testCase.name} 默认用 ${testCase.expected}`, () => {
      const cfg = {
        channels: { qqbot: {} },
        tools: { media: { audio: { models: [{ baseUrl: testCase.baseUrl, apiKey: 'k' }] } } },
      };
      assert.strictEqual(resolveSTTConfig(cfg)?.model, testCase.expected);
    });
  }

  it('显式配置的 model 优先于默认值', () => {
    const cfg = {
      channels: { qqbot: { stt: { baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'my-model' } } },
    };
    assert.strictEqual(resolveSTTConfig(cfg)?.model, 'my-model');
  });

  it('框架级配置显式配置的 model 同样优先于默认值', () => {
    const cfg = {
      channels: { qqbot: {} },
      tools: {
        media: {
          audio: { models: [{ baseUrl: 'https://api.openai.com/v1', apiKey: 'k', model: 'my-model' }] },
        },
      },
    };
    assert.strictEqual(resolveSTTConfig(cfg)?.model, 'my-model');
  });

  it('插件级配置可以从 provider 继承接口地址，默认值按继承到的地址判断', () => {
    const cfg = {
      channels: { qqbot: { stt: { provider: 'openai', apiKey: 'k' } } },
      models: { providers: { openai: { baseUrl: 'https://api.openai.com/v1' } } },
    };
    assert.strictEqual(resolveSTTConfig(cfg)?.model, OPENAI_TRANSCRIBE_MODEL);
  });
});
