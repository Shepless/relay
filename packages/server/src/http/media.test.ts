import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { RunCommand } from '../updater/commands';
import { extractMediaSidecar } from './media';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A file named `name` in a fresh folder. */
function upload(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'relay-media-'));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, 'media');
  return path;
}

/** `ffprobe -v error -show_entries format=duration:stream=codec_type,width,height -of json` on a 4 s 320x240 clip with sound (ffprobe 7.0). */
const PROBED = `{
    "programs": [

    ],
    "stream_groups": [

    ],
    "streams": [
        {
            "codec_type": "video",
            "width": 320,
            "height": 240
        },
        {
            "codec_type": "audio"
        }
    ],
    "format": {
        "duration": "4.000000"
    }
}
`;

/** What `execFile` gives `commandRunner` for a command that is not on PATH. */
const notInstalled = (cmd: string) => ({ code: 1, output: `spawn ${cmd} ENOENT` });

/** Runs the installed commands as scripted (writing what each writes), every other as not installed; records each call. */
function tools(installed: Record<string, (args: readonly string[]) => string>) {
  const calls: { cmd: string; args: readonly string[] }[] = [];
  const run: RunCommand = async (cmd, args) => {
    calls.push({ cmd, args });
    const script = installed[cmd];
    return script ? { code: 0, output: script(args) } : notInstalled(cmd);
  };
  return { run, calls };
}

const summaryOf = (path: string): unknown => JSON.parse(readFileSync(`${path}.relay-media/summary.json`, 'utf8'));

test('a video gets its duration, size and five evenly spaced keyframes; without ffmpeg it says so, and other files are left alone', async () => {
  const clip = upload('clip.mp4');
  const { run, calls } = tools({
    ffprobe: () => PROBED,
    ffmpeg: (args) => (writeFileSync(args.at(-1) ?? '', 'jpeg'), ''),
  });
  await extractMediaSidecar(clip, run);
  expect(summaryOf(clip)).toEqual({
    kind: 'video', durationSeconds: 4, width: 320, height: 240, transcript: null, unavailable: [],
    frames: ['frame-01.jpg', 'frame-02.jpg', 'frame-03.jpg', 'frame-04.jpg', 'frame-05.jpg'],
  });
  expect(calls.filter((c) => c.cmd === 'ffmpeg').map((c) => c.args[c.args.indexOf('-ss') + 1])).toEqual(['0.400', '1.200', '2.000', '2.800', '3.600']);

  const bare = upload('Screen Recording.MOV');
  await extractMediaSidecar(bare, tools({}).run);
  expect(summaryOf(bare)).toEqual({
    kind: 'video', durationSeconds: null, width: null, height: null, frames: [], transcript: null,
    unavailable: ['ffprobe is not installed', 'ffmpeg is not installed'],
  });

  const notes = upload('notes.txt');
  const untouched = tools({});
  await extractMediaSidecar(notes, untouched.run);
  expect(untouched.calls).toEqual([]);
  expect(existsSync(`${notes}.relay-media`)).toBe(false);
});

test('an audio file gets its duration, and a transcript only from a local whisper that is installed', async () => {
  const memo = upload('memo.m4a');
  const { run, calls } = tools({
    ffprobe: () => '{\n    "programs": [\n\n    ],\n    "stream_groups": [\n\n    ],\n    "streams": [\n        {\n            "codec_type": "audio"\n        }\n    ],\n    "format": {\n        "duration": "12.512000"\n    }\n}\n',
    'whisper-cli': (args) => (writeFileSync(`${args[args.indexOf('-of') + 1]}.txt`, ' Ship the release on Friday.\n'), ''),
  });
  await extractMediaSidecar(memo, run);
  expect(summaryOf(memo)).toEqual({
    kind: 'audio', durationSeconds: 12.512, width: null, height: null, frames: [], transcript: 'Ship the release on Friday.', unavailable: [],
  });
  expect(calls.map((c) => c.cmd)).toEqual(['ffprobe', 'whisper', 'whisper-cli']);

  const call = upload('call.wav');
  await extractMediaSidecar(call, tools({}).run);
  expect(summaryOf(call)).toMatchObject({
    transcript: null, unavailable: ['ffprobe is not installed', 'no local transcriber is installed (whisper, whisper-cli)'],
  });
});
