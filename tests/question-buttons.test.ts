/**
 * 用按钮向用户提问（宿主的 ask_user 工具）
 *
 * 覆盖：
 *   - 从宿主的提问回复里取出问题 ID 和选项按钮
 *   - 按钮数据与内嵌键盘的生成和解析
 *   - 提问连同按钮发出，并向宿主登记这条提问消息；文字取 presentation 的标题和各个文字块；
 *     宿主把提问放在工具进度里交付，没有按钮信息的提问按文字发出
 *   - 点击按钮后把答案交给宿主，由宿主判断点击的人能不能回答
 *   - 点击按钮时先回应交互；答案没有交上去时提示用户改用文字回答
 *
 * 运行方式:  npm test
 */
import assert from 'node:assert/strict';
import { beforeEach, it as test, vi } from 'vitest';
import type { DeliverContext, DeliverPayload } from '../src/outbound/deliver-pipeline.js';
import { handleInteraction } from '../src/gateway/event-handlers.js';
import type { PluginLogger } from '../src/utils/plugin-logger.js';
import { deliverDispatchPayload, type DispatchDeliverState } from '../src/dispatch/dispatch-deliver.js';
import {
  buildQuestionKeyboard,
  isAskUserPrompt,
  formatQuestionText,
  parseQuestionButtonData,
  readQuestionPrompt,
  resolveQuestionAnswer,
} from '../src/features/question-buttons.js';

const questionRuntime = vi.hoisted(() => ({
  resolveOption: vi.fn(),
  registerChannelDelivery: vi.fn(),
}));

vi.mock('openclaw/plugin-sdk/question-gateway-runtime', () => ({
  questionGatewayRuntime: questionRuntime,
}));

const outbound = vi.hoisted(() => ({
  sendText: vi.fn(async (_params: { to: string; text: string }) => ({ messageId: 'ROBOT1.0_notice' })),
}));

vi.mock('../src/outbound/outbound-service.js', () => ({
  sendText: outbound.sendText,
}));

/** 用户在私聊里点击第二个选项 */
function questionTap(buttonData = 'ask:ask_1:1') {
  return {
    id: 'evt-1',
    user_openid: 'user-1',
    data: { type: 1, resolved: { button_data: buttonData } },
  } as never;
}

const silentLog: PluginLogger = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
  child: () => silentLog,
};

const ACCOUNT = { accountId: 'acc', appId: 'app', config: {} } as never;

beforeEach(() => {
  questionRuntime.resolveOption.mockReset();
  outbound.sendText.mockClear();
});

/** 宿主交给通道的一条提问回复 */
function questionPayload(overrides: Record<string, unknown> = {}): DeliverPayload {
  return {
    text: 'Which plan do you want?',
    channelData: { askUser: { questionId: 'ask_1', optionValues: ['Basic', 'Pro'] } },
    presentation: {
      blocks: [
        { type: 'text', text: 'Which plan do you want?' },
        {
          type: 'buttons',
          buttons: [
            { label: 'Basic', action: { type: 'question', questionId: 'ask_1', optionValue: 'Basic' } },
            { label: 'Pro', action: { type: 'question', questionId: 'ask_1', optionValue: 'Pro' } },
            { label: 'Other…', action: { type: 'question', questionId: 'ask_1', intent: 'custom-input' } },
          ],
        },
      ],
    },
    ...overrides,
  } as DeliverPayload;
}

// ── readQuestionPrompt ────────────────────────────────────

test('提问回复：取出问题 ID、选项按钮和文字，自带输入的“其他”按钮不算选项', () => {
  const prompt = readQuestionPrompt(questionPayload());

  assert.equal(prompt?.questionId, 'ask_1');
  assert.deepEqual(prompt?.buttons, [
    { label: 'Basic', data: 'ask:ask_1:0' },
    { label: 'Pro', data: 'ask:ask_1:1' },
  ]);
  assert.equal(prompt?.text, 'Which plan do you want?');
});

test('带按钮发出时的文字：取 presentation 的标题和各个文字块，固定说明换成中文', () => {
  const prompt = readQuestionPrompt({
    text: 'Question for you:\n\n饮品选择\n\n想喝哪一种？\n\n1. 茶 - 清火\n\n2. 咖啡\n\n    Other: reply with your own answer.\n\nReply with the number, the option text, or your own answer.',
    channelData: { askUser: { questionId: 'ask_3', optionValues: ['tea', 'coffee', 'juice'] } },
    presentation: {
      title: '请选择',
      blocks: [
        { type: 'text', text: '饮品选择\n想喝哪一种？' },
        { type: 'context', text: '只能选一个' },
        { type: 'text', text: '- 茶: 清火\n- 咖啡\n- 果汁\n\nReply with the number, the option text, or your own answer.' },
        {
          type: 'buttons',
          buttons: [
            { label: '茶', action: { type: 'question', questionId: 'ask_3', optionValue: 'tea' } },
            { label: '咖啡', action: { type: 'question', questionId: 'ask_3', optionValue: 'coffee' } },
            { label: '果汁', action: { type: 'question', questionId: 'ask_3', optionValue: 'juice' } },
            { label: 'Other…', action: { type: 'question', questionId: 'ask_3', intent: 'custom-input' } },
          ],
        },
      ],
    },
  } as DeliverPayload);

  assert.equal(prompt?.text, [
    '请选择',
    '饮品选择\n想喝哪一种？',
    '只能选一个',
    '- 茶: 清火\n- 咖啡\n- 果汁\n\n> 可以回复编号、选项的文字，或者你自己的答案。',
  ].join('\n\n'));
});

test('带按钮的提问：宿主的固定英文说明换成中文，问题本身的内容不变', () => {
  const prompt = readQuestionPrompt({
    channelData: { askUser: { questionId: 'ask_1', optionValues: ['Basic', 'Pro'] } },
    presentation: {
      blocks: [
        { type: 'text', text: 'What is Reply with your answer.?' },
        { type: 'text', text: '- Basic\n- Pro\n\nReply with the number or option text.' },
        {
          type: 'buttons',
          buttons: [
            { label: 'Basic', action: { type: 'question', questionId: 'ask_1', optionValue: 'Basic' } },
            { label: 'Pro', action: { type: 'question', questionId: 'ask_1', optionValue: 'Pro' } },
          ],
        },
      ],
    },
  } as DeliverPayload);

  // 只有整行相同的说明才被替换
  assert.equal(prompt?.text, 'What is Reply with your answer.?\n\n- Basic\n- Pro\n\n> 可以回复编号或选项的文字。');
});

test('没有提问、没有按钮块、问题 ID 对不上时，不当作提问回复', () => {
  assert.equal(readQuestionPrompt({ text: 'hi' } as DeliverPayload), undefined);
  assert.equal(readQuestionPrompt({ ...questionPayload(), channelData: undefined }), undefined);
  assert.equal(readQuestionPrompt({ ...questionPayload(), presentation: undefined }), undefined);
  assert.equal(readQuestionPrompt(questionPayload({
    channelData: { askUser: { questionId: 'ask_other', optionValues: ['Basic', 'Pro'] } },
  })), undefined);
});

// ── 按钮数据与内嵌键盘 ─────────────────────────────────────

test('按钮数据能解析回问题 ID 和选项序号；格式不对时忽略', () => {
  assert.deepEqual(parseQuestionButtonData('ask:ask_1:1'), { questionId: 'ask_1', optionIndex: 1 });
  assert.equal(parseQuestionButtonData('approve:exec:1:allow'), undefined);
  assert.equal(parseQuestionButtonData('ask:ask_1'), undefined);
  assert.equal(parseQuestionButtonData('ask:ask_1:x'), undefined);
  assert.equal(parseQuestionButtonData('ask:ask_1:'), undefined);
  assert.equal(parseQuestionButtonData('ask:ask_1: 1'), undefined);
  assert.equal(parseQuestionButtonData(undefined), undefined);
});

test('每行放两个按钮；两个选项时并排一行', () => {
  const buttonData = (keyboard: ReturnType<typeof buildQuestionKeyboard>) =>
    keyboard.content?.rows.map(row => row.buttons.map(button => button.action?.data));

  const two = buildQuestionKeyboard([
    { label: 'Basic', data: 'ask:ask_1:0' },
    { label: 'Pro', data: 'ask:ask_1:1' },
  ]);
  assert.deepEqual(buttonData(two), [['ask:ask_1:0', 'ask:ask_1:1']]);

  const three = buildQuestionKeyboard([
    { label: 'A', data: 'ask:ask_1:0' },
    { label: 'B', data: 'ask:ask_1:1' },
    { label: 'C', data: 'ask:ask_1:2' },
  ]);
  assert.deepEqual(buttonData(three), [['ask:ask_1:0', 'ask:ask_1:1'], ['ask:ask_1:2']]);

  const first = two.content?.rows[0]?.buttons[0];
  assert.deepEqual(first?.render_data, { label: 'Basic', visited_label: 'Basic', style: 1 });
  assert.deepEqual(first?.action, { type: 1, data: 'ask:ask_1:0', permission: { type: 2 } });
  // 同一组的按钮点一个后其余变灰
  assert.deepEqual(two.content?.rows[0]?.buttons.map(button => button.group_id), ['question', 'question']);
});

// ── 投递 ──────────────────────────────────────────────────

function createDeliverState(sendTextWithButtons: DeliverContext['sendTextWithButtons']) {
  const registered: string[] = [];
  const replies: DeliverPayload[] = [];
  const ctx = {
    qualifiedTarget: 'qqbot:c2c:user-1',
    accountId: 'acc',
    replyToId: 'msg-1',
    sendText: async () => ({}),
    sendMedia: async () => ({}),
    sendTextWithButtons,
    registerQuestionDelivery: async (questionId: string, _messageId: string) => { registered.push(questionId); },
  } as DeliverContext;
  const state: DispatchDeliverState = {
    ctx,
    streamingController: null,
    deliveredMediaUrls: new Set(),
    deliveredTexts: new Set(),
    deliverReply: async (payload) => { replies.push(payload); },
  };
  return { state, ctx, registered, replies };
}

test('提问回复连同按钮发出，并向宿主登记', async () => {
  const sent: Array<{ to: string; text: string; buttonData: string[] }> = [];
  const { state, registered, replies } = createDeliverState(async (to, text, keyboard) => {
    sent.push({
      to,
      text,
      buttonData: (keyboard.content?.rows ?? []).flatMap(row => row.buttons.map(button => button.action?.data ?? '')),
    });
    return { messageId: 'ROBOT1.0_1' };
  });

  const outcome = await deliverDispatchPayload(questionPayload(), { kind: 'tool' }, state);

  assert.equal(outcome, undefined);
  // 发出的是 presentation 里的文字，不是宿主写在 text 里的完整文字
  assert.deepEqual(sent, [{
    to: 'qqbot:c2c:user-1',
    text: 'Which plan do you want?',
    buttonData: ['ask:ask_1:0', 'ask:ask_1:1'],
  }]);
  assert.deepEqual(registered, ['ask_1']);
  assert.deepEqual(replies, []);
});

test('按钮没有发出去时退回普通文字，也不登记', async () => {
  const { state, registered, replies } = createDeliverState(async () => ({ error: 'keyboard rejected' }));

  await deliverDispatchPayload(questionPayload(), { kind: 'tool' }, state);

  assert.deepEqual(replies.map(reply => reply.text), ['Which plan do you want?']);
  assert.deepEqual(registered, []);
});

test('通道不能发按钮时，提问按普通文字发送', async () => {
  const { state, replies } = createDeliverState(undefined);

  await deliverDispatchPayload(questionPayload(), { kind: 'tool' }, state);

  assert.deepEqual(replies.map(reply => reply.text), ['Which plan do you want?']);
});

test('宿主把提问放在工具进度里交付：没有按钮信息的提问按文字发出，题目和选项的编号能区分开', async () => {
  const { state, registered, replies } = createDeliverState(async () => ({ messageId: 'ROBOT1.0_1' }));

  await deliverDispatchPayload(
    {
      text: 'Question for you:\n\n1. 姓名\n你叫什么名字？\n1. 我会在下方输入名字\n2. 暂时不想告诉\nOther: reply with your own answer.\n2. 年龄\n你今年多大了？\n1. 我会在下方输入年龄\n2. 暂时不想告诉\nOther: reply with your own answer.',
      channelData: { askUser: { questionId: 'ask_2' } },
    } as DeliverPayload,
    { kind: 'tool' },
    state,
  );

  // 题目写成“第几题”，与选项的“1、”“2、”区分开；每道题的题目在选项前面；开头的引导语不展示，固定说明换成中文
  assert.deepEqual(replies.map(reply => reply.text), [
    '第1题：姓名\n你叫什么名字？\n1、我会在下方输入名字\n2、暂时不想告诉\n\n> 其他：也可以直接回复你自己的答案。\n\n第2题：年龄\n你今年多大了？\n1、我会在下方输入年龄\n2、暂时不想告诉\n\n> 其他：也可以直接回复你自己的答案。',
  ]);
  assert.deepEqual(registered, []);
});

test('宿主写在开头的引导语不展示，连同后面的空行一起去掉', () => {
  // 宿主有两句引导语，都去掉；引导语后面的多个空行也一起去掉
  assert.equal(formatQuestionText('Question for you:\n\n你叫什么名字？'), '你叫什么名字？');
  assert.equal(formatQuestionText('Agent needs input:\n\n\n\n你叫什么名字？'), '你叫什么名字？');
  // 引导语后面没有内容时得到空文字
  assert.equal(formatQuestionText('Question for you:\n\n'), '');
});

test('没有按钮的提问不经过流式草稿，直接按文字发出', async () => {
  const absorbBlock = vi.fn(async () => true);
  const { state, replies } = createDeliverState(async () => ({ messageId: 'ROBOT1.0_1' }));
  state.streamingController = { absorbBlock, settle: async () => ({ kind: 'none' }), noteShownText: () => {} };

  await deliverDispatchPayload(
    { text: '1. 茶\n2. 咖啡', channelData: { askUser: { questionId: 'ask_2' } } } as DeliverPayload,
    { kind: 'block' },
    state,
  );

  assert.equal(absorbBlock.mock.calls.length, 0);
  assert.deepEqual(replies.map(reply => reply.text), ['1、茶\n2、咖啡']);
});

test('formatQuestionText：单道题的选项写成“1、”，行中间和不带空格的数字不改，固定说明换成中文，引导语不展示', () => {
  assert.equal(
    formatQuestionText('Question for you:\n\n饮品选择\n你想喝茶还是咖啡？\n1. 阅读\n  2. 运动\nOther: reply with your own answer.\n共 1.5 小时\n3.追剧\nv1.2 更新'),
    '饮品选择\n你想喝茶还是咖啡？\n1、阅读\n  2、运动\n\n> 其他：也可以直接回复你自己的答案。\n\n共 1.5 小时\n3.追剧\nv1.2 更新',
  );
});

test('引导文案用引用块显示，与前后的文字之间留一个空行；相邻的两行引导文案在同一个引用块里', () => {
  assert.equal(
    formatQuestionText('Question for you:\n\n喜欢的水果\n你喜欢以下哪些水果？\n1. 苹果\n2. 香蕉\n3. 橘子\nOther: reply with your own answer.\nReply with comma-separated option numbers or text, or your own answer.'),
    '喜欢的水果\n你喜欢以下哪些水果？\n1、苹果\n2、香蕉\n3、橘子\n\n> 其他：也可以直接回复你自己的答案。\n> 可以选多个，用英文逗号分隔；写编号或选项的文字都可以，也可以直接写你自己的答案。',
  );
});

test('formatQuestionText：多道题时，第二道题的序号与选项序号相同也能认出题目行', () => {
  // 第一道题有两个选项，第二道题的序号“2.”紧接在选项“2.”后面
  assert.equal(
    formatQuestionText('Question for you:\n\n1. 姓名\n你叫什么名字？\n1. 自己输入\n2. 暂不告知\n2. 年龄\n你今年多大了？\n1. 自己输入'),
    '第1题：姓名\n你叫什么名字？\n1、自己输入\n2、暂不告知\n第2题：年龄\n你今年多大了？\n1、自己输入',
  );
});

test('isAskUserPrompt 只认 channelData.askUser', () => {
  assert.equal(isAskUserPrompt(questionPayload()), true);
  assert.equal(isAskUserPrompt({ text: 'Question for you: 喝茶还是咖啡？' } as DeliverPayload), false);
  assert.equal(isAskUserPrompt({ channelData: { askUser: null } } as DeliverPayload), false);
});

// ── 点击按钮 ──────────────────────────────────────────────

test('点击选项后把答案交给宿主，并带上点击的人', async () => {
  questionRuntime.resolveOption.mockResolvedValue({ status: 'answered', questionId: 'ask_1', optionValue: 'Pro' });

  const status = await resolveQuestionAnswer({
    cfg: { channels: {} } as never,
    accountId: 'acc',
    senderId: 'user-1',
    questionId: 'ask_1',
    optionIndex: 1,
  });

  assert.equal(status, 'answered');
  assert.deepEqual(questionRuntime.resolveOption.mock.lastCall?.[0], {
    cfg: { channels: {} },
    questionId: 'ask_1',
    optionIndex: 1,
    version: 2,
    caller: { channelId: 'qqbot', accountId: 'acc', senderId: 'user-1' },
    clientDisplayName: 'QQ question (acc)',
  });
});

test('宿主的各种结果原样返回，出错时返回失败', async () => {
  const params = {
    cfg: {} as never,
    accountId: 'acc',
    senderId: 'user-1',
    questionId: 'ask_1',
    optionIndex: 0,
  };
  for (const result of [
    { status: 'already-terminal', reason: 'not-found' },
    { status: 'denied' },
  ]) {
    questionRuntime.resolveOption.mockResolvedValueOnce(result);
    assert.equal(await resolveQuestionAnswer(params), result.status);
  }

  questionRuntime.resolveOption.mockRejectedValueOnce(new Error('gateway down'));
  assert.equal(await resolveQuestionAnswer(params), 'failed');
});

test('点击提问按钮：先回应交互，再把点击的选项和点击的人交给宿主', async () => {
  questionRuntime.resolveOption.mockResolvedValue({ status: 'answered', questionId: 'ask_1', optionValue: 'Pro' });
  const ack = vi.fn(async () => {});

  await handleInteraction(questionTap(), ACCOUNT, {} as never, silentLog, ack);

  assert.deepEqual(ack.mock.calls, [['evt-1']]);
  assert.deepEqual(questionRuntime.resolveOption.mock.lastCall?.[0], {
    cfg: {},
    questionId: 'ask_1',
    optionIndex: 1,
    version: 2,
    caller: { channelId: 'qqbot', accountId: 'acc', senderId: 'user-1' },
    clientDisplayName: 'QQ question (acc)',
  });
  // 答案已经交上去，不再另发消息
  assert.equal(outbound.sendText.mock.calls.length, 0);
});

test('答案没有交上去时，在原会话里提示用户改用文字回答', async () => {
  questionRuntime.resolveOption.mockRejectedValueOnce(new Error('gateway down'));

  await handleInteraction(questionTap(), ACCOUNT, {} as never, silentLog, async () => {});

  assert.equal(outbound.sendText.mock.calls.length, 1);
  assert.equal(outbound.sendText.mock.calls[0]?.[0].to, 'qqbot:c2c:user-1');
  assert.match(outbound.sendText.mock.calls[0]?.[0].text, /回复文字/);
});

test('点到已经结束的问题时提示一句；在群里提示发到群里', async () => {
  questionRuntime.resolveOption.mockResolvedValue({ status: 'already-terminal', reason: 'not-found' });

  await handleInteraction({
    id: 'evt-2',
    group_openid: 'group-1',
    group_member_openid: 'user-2',
    data: { resolved: { button_data: 'ask:ask_1:0' } },
  } as never, ACCOUNT, {} as never, silentLog, async () => {});

  assert.equal(outbound.sendText.mock.calls.length, 1);
  assert.equal(outbound.sendText.mock.calls[0]?.[0].to, 'qqbot:group:group-1');
  assert.match(outbound.sendText.mock.calls[0]?.[0].text, /已经结束/);
  assert.deepEqual(questionRuntime.resolveOption.mock.lastCall?.[0].caller, {
    channelId: 'qqbot', accountId: 'acc', senderId: 'user-2',
  });
});

test('不是发起这一轮的人点击时，提示只有发起的人可以回答', async () => {
  questionRuntime.resolveOption.mockResolvedValue({ status: 'denied', reason: 'not-sender' });

  await handleInteraction(questionTap(), ACCOUNT, {} as never, silentLog, async () => {});

  assert.equal(outbound.sendText.mock.calls.length, 1);
  assert.match(outbound.sendText.mock.calls[0]?.[0].text, /只有发起这一轮的人/);
});

