/**
 * qqbot_platform_api 工具的参数定义
 *
 * 覆盖：
 *   - body 允许任意键和任意 JSON 值（嵌套对象、数组都合法）
 *   - query 只接受字符串值
 *   - 注册出去的工具与参数定义一致
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { describe, it } from 'vitest';
import { PlatformApiSchema, registerPlatformTool } from '../src/tools/platform.js';

interface RegisteredTool {
  name: string;
  parameters: typeof PlatformApiSchema;
}

/** 用最小的假 API 注册工具，返回注册出去的工具 */
function registerTool() {
  const registered: RegisteredTool[] = [];
  registerPlatformTool({
    config: { channels: { qqbot: { appId: '100001', clientSecret: 'secret' } } },
    registerTool(tool: RegisteredTool) {
      registered.push(tool);
    },
  } as never);
  assert.equal(registered.length, 1);
  return registered[0];
}

describe('qqbot_platform_api parameters', () => {
  it('lets body carry any keys and any JSON values', () => {
    assert.equal(PlatformApiSchema.properties.body.additionalProperties, true);
  });

  it('keeps query limited to string values', () => {
    assert.deepEqual(PlatformApiSchema.properties.query.additionalProperties, { type: 'string' });
  });

  it('registers the tool with the same parameter definition', () => {
    const tool = registerTool();

    assert.equal(tool.name, 'qqbot_platform_api');
    assert.equal(tool.parameters, PlatformApiSchema);
  });
});
