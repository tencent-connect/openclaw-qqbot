/**
 * 本地文件按扩展名推断媒体类型：宿主生成的语音是 .opus，必须判为语音而不是文件。
 *
 * 运行方式: npm test
 */
import assert from 'node:assert/strict';
import { it as test } from 'vitest';
import { inferMediaKind, inferMediaKindFromMime, isImageOrVideoFile } from '../src/outbound/local-file-router.js';

console.log('\n=== media kind ===');

await test('an .opus file is treated as voice', () => {
  assert.equal(inferMediaKind('/tmp/voice---1d17e92c.opus'), 'voice');
  assert.equal(inferMediaKind('C:\\voices\\reply.OPUS'), 'voice');
});

await test('the other voice extensions stay voice', () => {
  for (const ext of ['.mp3', '.wav', '.silk', '.amr', '.ogg', '.flac', '.aac', '.m4a']) {
    assert.equal(inferMediaKind(`/tmp/a${ext}`), 'voice', ext);
  }
});

await test('images, videos and unknown extensions keep their kind', () => {
  assert.equal(inferMediaKind('/tmp/a.png'), 'image');
  assert.equal(inferMediaKind('/tmp/a.mp4'), 'video');
  assert.equal(inferMediaKind('/tmp/a.pdf'), 'file');
});

await test('audio MIME types are treated as voice', () => {
  assert.equal(inferMediaKindFromMime('audio/opus'), 'voice');
  assert.equal(inferMediaKindFromMime('audio/ogg'), 'voice');
  assert.equal(inferMediaKindFromMime('application/octet-stream'), 'file');
});

await test('图片和视频文件可以被识别出来', () => {
  assert.equal(isImageOrVideoFile('/tmp/a.png'), true);
  assert.equal(isImageOrVideoFile('/tmp/a.MP4'), true);
  assert.equal(isImageOrVideoFile('/tmp/a.mp3'), false);
  assert.equal(isImageOrVideoFile('/tmp/a.pcm'), false);
});
