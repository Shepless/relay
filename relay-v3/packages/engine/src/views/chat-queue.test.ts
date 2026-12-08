import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { ChatQueue } from './chat-queue';
import { rpc, testEngine } from './fixture';

const made: { remove: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const engine of made.splice(0)) await engine.remove();
});

test('a turn\'s prompt reads each uploaded video\'s frames, audio\'s transcript or what was unavailable beside it; other files stay bare', async () => {
  const engine = testEngine();
  made.push(engine);
  const uploads = join(engine.dir, 'uploads');
  mkdirSync(uploads);
  /** An uploaded file, with the media summary the server wrote beside it, if any. */
  const file = (name: string, summary?: Record<string, unknown>): string => {
    const path = join(uploads, name);
    writeFileSync(path, 'data');
    if (summary) {
      mkdirSync(`${path}.relay-media`);
      writeFileSync(join(`${path}.relay-media`, 'summary.json'), JSON.stringify(summary));
    }
    return path;
  };
  const clip = file('clip.mp4', {
    kind: 'video', durationSeconds: 4.04, width: 320, height: 240, frames: ['frame-01.jpg', 'frame-02.jpg'], transcript: null, unavailable: [],
  });
  const memo = file('memo.m4a', { kind: 'audio', durationSeconds: 12.512, width: null, height: null, frames: [], transcript: 'Ship it Friday.', unavailable: [] });
  const raw = file('raw.webm', {
    kind: 'video', durationSeconds: null, width: null, height: null, frames: [], transcript: null,
    unavailable: ['ffprobe is not installed', 'ffmpeg is not installed'],
  });
  const shot = file('shot.png');
  const attachments = [clip, memo, raw, shot, 'src/app.ts'];

  const { sessionId } = await rpc(engine, 'chat.open', { kind: 'lead' });
  await rpc(engine, 'chat.send', { kind: 'message', sessionId, text: 'Look at these', attachments });
  const queue = new ChatQueue(engine.conn, engine.blobs, () => 42);
  const turnId = queue.take(sessionId) ?? 0;

  expect(queue.prompt(turnId)).toBe([
    'Look at these',
    '',
    'Attached files:',
    clip,
    '  Video: 4 s, 320x240',
    `  Keyframes: ${clip}.relay-media/frame-01.jpg, ${clip}.relay-media/frame-02.jpg`,
    memo,
    '  Audio: 12.5 s',
    '  Transcript: Ship it Friday.',
    raw,
    '  Video: length unknown',
    '  Not available: ffprobe is not installed; ffmpeg is not installed',
    shot,
    'src/app.ts',
  ].join('\n'));
});
