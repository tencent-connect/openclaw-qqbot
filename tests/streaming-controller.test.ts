/**
 * StreamingController：草稿只能追加，最终正文以对账结果为准。
 *
 * 运行方式: npm run test:streaming
 */
import { describe, expect, it, vi } from 'vitest';
import { StreamingController, shouldUseStreaming } from '../src/outbound/streaming-controller.js';
import type { QQBotGateway } from '../src/gateway/qqbot-gateway.js';
import type { PluginLogger } from '../src/utils/plugin-logger.js';

type FakeSession = {
  update: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  complete: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

function createHarness(options: { failUpdates?: boolean } = {}) {
  const sessions: FakeSession[] = [];
  const updates: string[] = [];
  const gateway = {
    openStream: () => {
      const session: FakeSession = {
        update: vi.fn(async (text: string) => {
          if (options.failUpdates) throw new Error('prefix rejected');
          updates.push(text);
          await Promise.resolve();
        }),
        complete: vi.fn(async () => {}),
      };
      sessions.push(session);
      return session;
    },
  } as unknown as QQBotGateway;
  const controller = new StreamingController({
    gateway,
    target: { scope: 'c2c', targetId: 'user-1', msgId: 'msg-1' },
    accountId: 'default',
    replyToId: 'msg-1',
    log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), child() { return this; } } as unknown as PluginLogger,
  });
  return { controller, sessions, updates };
}

describe('drafts only append', () => {
  it('sends cumulative text and completes the draft with the final text', async () => {
    const { controller, updates, sessions } = createHarness();
    await controller.onPartialReply('Hel');
    await controller.onPartialReply('Hello wor');
    expect(updates).toEqual(['Hel', 'Hello wor']);

    await expect(controller.settle('Hello world')).resolves.toEqual({ kind: 'none' });
    expect(updates).toEqual(['Hel', 'Hello wor', 'Hello world']);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].complete).toHaveBeenCalledTimes(1);
  });

  it('never changes sent text when only whitespace differs', async () => {
    const { controller, updates } = createHarness();
    await controller.onPartialReply('Intro:');
    await controller.onPartialReply('Intro: body');
    expect(updates).toEqual(['Intro:', 'Intro: body']);
  });

  it('keeps the sent prefix byte-for-byte when the host trims whitespace inside the text', async () => {
    const { controller, updates } = createHarness();
    // 宿主先给出 "A\n\nB"，之后裁剪成 "A B"：草稿已发送的内容不能改，只能在后面接上新内容
    await controller.onPartialReply('A\n\nB');
    await controller.onPartialReply('A B and more');
    expect(updates).toEqual(['A\n\nB', 'A\n\nB and more']);
  });

  it('stops appending once the new text no longer extends the draft', async () => {
    const { controller, updates } = createHarness();
    await controller.onPartialReply('Hello');
    await controller.onPartialReply('Hi there');
    await controller.onPartialReply('Hi there, longer');
    expect(updates).toEqual(['Hello']);
  });
});

describe('settle with the final text', () => {
  it('appends the remaining final text into the open draft', async () => {
    const { controller, updates } = createHarness();
    await controller.onPartialReply('Hello wor');
    await expect(controller.settle('Hello world')).resolves.toEqual({ kind: 'none' });
    expect(updates[updates.length - 1]).toBe('Hello world');
  });

  it('sends only the tail when the draft was already closed', async () => {
    const { controller, updates } = createHarness();
    await controller.onPartialReply('Hello wor');
    await controller.endSegment('test');
    await expect(controller.settle('Hello world')).resolves.toEqual({ kind: 'tail', text: 'ld' });
    expect(updates).toEqual(['Hello wor']);
  });

  it('sends the full text when the draft diverged from the final text', async () => {
    const { controller, sessions } = createHarness();
    await controller.onPartialReply('Hello');
    await controller.onPartialReply('Hi there');
    await expect(controller.settle('Hi there')).resolves.toEqual({ kind: 'static', text: 'Hi there' });
    // 草稿原样结束，不尝试改写
    expect(sessions[0].complete).toHaveBeenCalledTimes(1);
  });

  it('treats whitespace-only differences as already shown', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('First');
    await controller.endSegment('test');
    await controller.onPartialReply('Second');
    await expect(controller.settle('First\n\nSecond')).resolves.toEqual({ kind: 'none' });
  });

  it('does not resend a block that was already sent statically', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('stale draft');
    controller.noteShownText('Hi there');
    await expect(controller.settle('Hi there')).resolves.toEqual({ kind: 'none' });
  });

  it('does not treat a shown fragment as the whole final text', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('stale draft');
    controller.noteShownText('好的');
    // 用户只看到了「好的」，正文比它长：不能因为子串相同就判定为已展示
    await expect(controller.settle('好的，已完成')).resolves.toEqual({ kind: 'static', text: '好的，已完成' });
  });

  it('treats a final text shorter than the draft as already shown', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('Hello world');
    await controller.endSegment('test');
    await expect(controller.settle('Hello')).resolves.toEqual({ kind: 'none' });
  });

  it('does not resend a final text that is one block of an already shown draft', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('First part. Second part. Third part.');
    await controller.endSegment('test');
    await expect(controller.settle('Second part.')).resolves.toEqual({ kind: 'none' });
  });

  it('returns static text when no draft was ever shown', async () => {
    const { controller } = createHarness();
    await expect(controller.settle('answer')).resolves.toEqual({ kind: 'static', text: 'answer' });
  });
});

describe('segments', () => {
  it('opens a new draft after the previous segment ends', async () => {
    const { controller, sessions, updates } = createHarness();
    await controller.onPartialReply('One');
    await controller.endSegment('assistant_message_start');
    await controller.onPartialReply('Two');
    await expect(controller.settle('One\n\nTwo')).resolves.toEqual({ kind: 'none' });
    expect(sessions).toHaveLength(2);
    expect(sessions.every((session) => session.complete.mock.calls.length === 1)).toBe(true);
    expect(updates).toEqual(['One', 'Two']);
  });

  it('does not complete the draft when a text block extends it', async () => {
    const { controller, sessions, updates } = createHarness();
    await controller.onPartialReply('Hello wor');
    await expect(controller.absorbBlock('Hello world')).resolves.toBe(true);
    expect(updates).toEqual(['Hello wor', 'Hello world']);
    // 同一条回复还会继续，草稿保持打开
    expect(sessions[0].complete).toHaveBeenCalledTimes(0);
    await controller.onPartialReply('Hello world!');
    expect(updates).toEqual(['Hello wor', 'Hello world', 'Hello world!']);
    await expect(controller.absorbBlock('Hello world')).resolves.toBe(true);
  });

  it('does not resend text blocks that sit in the middle of the draft', async () => {
    const { controller, sessions } = createHarness();
    // 宿主把同一条回复拆成多块依次投递：第二块起位于草稿中间，用户已经在草稿里看到
    await controller.onPartialReply('First part.');
    await expect(controller.absorbBlock('First part.')).resolves.toBe(true);
    await controller.onPartialReply('First part. Second part.');
    await expect(controller.absorbBlock('Second part.')).resolves.toBe(true);
    await controller.onPartialReply('First part. Second part. Third part.');
    await expect(controller.absorbBlock('Third part.')).resolves.toBe(true);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].complete).toHaveBeenCalledTimes(0);
    await controller.finalize();
    expect(sessions[0].complete).toHaveBeenCalledTimes(1);
  });

  it('matches a text block that the host rewrote as a fenced code block', async () => {
    const { controller, sessions } = createHarness();
    // 草稿里是缩进的列表项；宿主投递文本块时把缩进内容改写成反引号围栏
    await controller.onPartialReply('*   **差异化优势**：\n    *   qqbot 在中国境内具有**极低的延迟**。\n    *   支持 QQ 频道。');
    await expect(controller.absorbBlock('```\n* qqbot 在中国境内具有**极低的延迟**。\n* 支持 QQ 频道。\n```')).resolves.toBe(true);
    expect(sessions[0].complete).toHaveBeenCalledTimes(0);
  });

  it('waits for a lagging draft before sending a text block statically', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('First part.');
    const pending = controller.absorbBlock('First part. Second part.');
    await new Promise((resolve) => setTimeout(resolve, 250));
    await controller.onPartialReply('First part. Second part.');
    await expect(pending).resolves.toBe(true);
  });

  it('leaves an unrelated text block to static delivery', async () => {
    const { controller, sessions } = createHarness();
    await controller.onPartialReply('Hello');
    await expect(controller.absorbBlock('Other block')).resolves.toBe(false);
    expect(sessions[0].complete).toHaveBeenCalledTimes(0);
  });

  it('leaves a text block that the draft does not contain to static delivery', async () => {
    const { controller } = createHarness();
    await controller.onPartialReply('Step one done');
    await expect(controller.absorbBlock('1')).resolves.toBe(false);
  });
});

describe('failures and shutdown', () => {
  it('falls back to static delivery for everything after a send failure', async () => {
    const { controller } = createHarness({ failUpdates: true });
    await controller.onPartialReply('Hello');
    await controller.onPartialReply('Hello world');
    await expect(controller.absorbBlock('Hello world')).resolves.toBe(false);
    await expect(controller.settle('Hello world')).resolves.toEqual({ kind: 'static', text: 'Hello world' });
  });

  it('closes the open draft on finalize and ignores later partials', async () => {
    const { controller, sessions, updates } = createHarness();
    await controller.onPartialReply('Hello');
    await controller.finalize();
    await controller.onPartialReply('Hello again');
    expect(controller.isTerminal).toBe(true);
    expect(sessions[0].complete).toHaveBeenCalledTimes(1);
    expect(updates).toEqual(['Hello']);
  });
});

describe('shouldUseStreaming', () => {
  const account = (streaming: unknown) => ({ config: { streaming } }) as never;

  it('is only available for private chat', () => {
    expect(shouldUseStreaming(account({ mode: 'partial' }), 'group')).toBe(false);
    expect(shouldUseStreaming(account({ mode: 'partial' }), 'c2c')).toBe(true);
  });

  it('honours the legacy boolean form and the off mode', () => {
    expect(shouldUseStreaming(account(true), 'c2c')).toBe(true);
    expect(shouldUseStreaming(account({ mode: 'off' }), 'c2c')).toBe(false);
    expect(shouldUseStreaming(account(undefined), 'c2c')).toBe(false);
  });
});
