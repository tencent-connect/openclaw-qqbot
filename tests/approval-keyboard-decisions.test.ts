/**
 * 审批卡片按钮单元测试
 *
 * 锁定两件事：可用决策按宿主的规则计算（执行审批 ask=always 或宿主标记不可用时没有“始终允许”，
 * 插件审批始终带“拒绝”），卡片只为可用决策生成按钮。
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert';
import { describe, it, vi } from 'vitest';

vi.mock('../src/bot-instance.js', () => ({ getBotForAccount: vi.fn() }));
vi.mock('../src/adapter/gateway.js', () => ({ loadApprovalGatewayRuntime: vi.fn() }));

import {
  buildApprovalKeyboard,
  resolveApprovalDecisions,
} from '../src/features/approval-handler.js';
import type { ApprovalDecision } from '../src/features/approval-handler.js';
import type { KeyboardButton } from '../src/types.js';

// ── 测试数据 ──────────────────────────────────────────────

const ALLOW_ONCE = 'allow-once';
const ALLOW_ALWAYS = 'allow-always';
const DENY = 'deny';
const ALL_DECISIONS: ApprovalDecision[] = [ALLOW_ONCE, ALLOW_ALWAYS, DENY];

interface DecisionCase {
  name: string;
  detail: unknown;
  expected: ApprovalDecision[];
}

const execDecisionCases: DecisionCase[] = [
  { name: '请求里没有详细信息', detail: undefined, expected: ALL_DECISIONS },
  { name: 'ask 为 on-miss', detail: { ask: 'on-miss' }, expected: ALL_DECISIONS },
  { name: 'ask 为 off', detail: { ask: 'off' }, expected: ALL_DECISIONS },
  { name: 'ask 为 always', detail: { ask: 'always' }, expected: [ALLOW_ONCE, DENY] },
  { name: '宿主标记“始终允许”不可用', detail: { unavailableDecisions: [ALLOW_ALWAYS] }, expected: [ALLOW_ONCE, DENY] },
  { name: 'ask 为 always 且宿主标记不可用', detail: { ask: 'always', unavailableDecisions: [ALLOW_ALWAYS] }, expected: [ALLOW_ONCE, DENY] },
  { name: '请求直接给出了可用决策', detail: { allowedDecisions: [ALLOW_ONCE, DENY] }, expected: [ALLOW_ONCE, DENY] },
  { name: '请求给出了空的可用决策', detail: { allowedDecisions: [] }, expected: [DENY] },
  { name: '可用决策不是数组', detail: { allowedDecisions: ALLOW_ONCE }, expected: ALL_DECISIONS },
  { name: '不可用决策不是数组', detail: { unavailableDecisions: ALLOW_ALWAYS }, expected: ALL_DECISIONS },
  { name: '宿主把“拒绝”标为不可用', detail: { unavailableDecisions: [DENY] }, expected: ALL_DECISIONS },
  { name: '不可用决策里混有无效值', detail: { unavailableDecisions: [ALLOW_ALWAYS, 'bogus'] }, expected: [ALLOW_ONCE, DENY] },
  { name: '给出的决策只有“始终允许”，且 ask 为 always', detail: { allowedDecisions: [ALLOW_ALWAYS], ask: 'always' }, expected: [DENY] },
];

const pluginDecisionCases: DecisionCase[] = [
  { name: '没有声明可用决策', detail: undefined, expected: ALL_DECISIONS },
  { name: '声明的列表里有无效值', detail: { allowedDecisions: ['bogus'] }, expected: [DENY] },
  { name: '声明了空的列表', detail: { allowedDecisions: [] }, expected: [DENY] },
  { name: '声明里没有“拒绝”', detail: { allowedDecisions: [ALLOW_ONCE, ALLOW_ALWAYS] }, expected: ALL_DECISIONS },
  { name: '只声明了“始终允许”', detail: { allowedDecisions: [ALLOW_ALWAYS] }, expected: [ALLOW_ALWAYS, DENY] },
  { name: '只声明了“拒绝”', detail: { allowedDecisions: [DENY] }, expected: [DENY] },
];

function buttons(keyboard: ReturnType<typeof buildApprovalKeyboard>): KeyboardButton[] {
  return keyboard.content!.rows[0].buttons;
}

function buttonData(keyboard: ReturnType<typeof buildApprovalKeyboard>): string[] {
  return buttons(keyboard).map((button) => button.action!.data ?? '');
}

// ── 用例 ──────────────────────────────────────────────────

describe('resolveApprovalDecisions', () => {
  for (const testCase of execDecisionCases) {
    it(`执行审批：${testCase.name} 时为 ${testCase.expected.join('|')}`, () => {
      assert.deepStrictEqual(resolveApprovalDecisions('exec', testCase.detail), testCase.expected);
    });
  }

  for (const testCase of pluginDecisionCases) {
    it(`插件审批：${testCase.name} 时为 ${testCase.expected.join('|')}`, () => {
      assert.deepStrictEqual(resolveApprovalDecisions('plugin', testCase.detail), testCase.expected);
    });
  }
});

describe('buildApprovalKeyboard', () => {
  it('为每个可用决策生成一个按钮，回调数据带审批 ID 和决策', () => {
    const keyboard = buildApprovalKeyboard('exec:abc123', ALL_DECISIONS);
    assert.deepStrictEqual(buttonData(keyboard), [
      'approve:exec:abc123:allow-once',
      'approve:exec:abc123:allow-always',
      'approve:exec:abc123:deny',
    ]);
  });

  it('“始终允许”不可用时不生成对应的按钮', () => {
    const keyboard = buildApprovalKeyboard('exec:abc123', [ALLOW_ONCE, DENY]);
    assert.deepStrictEqual(buttonData(keyboard), [
      'approve:exec:abc123:allow-once',
      'approve:exec:abc123:deny',
    ]);
  });

  it('按钮顺序固定，不随传入顺序变化', () => {
    const keyboard = buildApprovalKeyboard('plugin:abc123', [DENY, ALLOW_ONCE]);
    assert.deepStrictEqual(buttonData(keyboard), [
      'approve:plugin:abc123:allow-once',
      'approve:plugin:abc123:deny',
    ]);
  });

  it('每个按钮点击后其余按钮变灰，所有人可操作', () => {
    const keyboard = buildApprovalKeyboard('exec:abc123', ALL_DECISIONS);
    assert.deepStrictEqual(buttons(keyboard)[2], {
      id: 'deny',
      render_data: { label: '❌ 拒绝', visited_label: '已拒绝', style: 0 },
      action: { type: 1, data: 'approve:exec:abc123:deny', permission: { type: 2 }, click_limit: 1 },
      group_id: 'approval',
    });
    for (const button of buttons(keyboard)) {
      assert.strictEqual(button.group_id, 'approval');
      assert.strictEqual(button.action!.permission!.type, 2);
    }
  });
});
