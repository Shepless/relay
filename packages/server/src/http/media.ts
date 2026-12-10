// What a runner cannot see in an uploaded video or audio file, put beside it once the upload completes: its duration,
// a video's resolution and up to five evenly spaced JPEG keyframes (`ffprobe`, `ffmpeg`), an audio file's transcript
// when a local `whisper` is installed. All of it goes in `<file>.relay-media/summary.json`, which the engine reads into
// the prompt beside the attachment; a tool that is missing or fails is written there as a note, never failing the upload.
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { runCommand, type RunCommand } from '../updater/commands';

const VIDEO = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO = new Set(['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac', '.opus']);
const MAX_FRAMES = 5;
const PROBE_MS = 60_000;
const FRAME_MS = 60_000;
const TRANSCRIBE_MS = 15 * 60_000;

interface Probe {
  readonly durationSeconds: number | null;
  readonly width: number | null;
  readonly height: number | null;
}
const UNKNOWN: Probe = { durationSeconds: null, width: null, height: null };

/** A transcriber and where it writes its text, tried in this order. */
const TRANSCRIBERS = [
  { cmd: 'whisper', args: (file: string, dir: string) => [file, '--output_format', 'txt', '--output_dir', dir],
    text: (file: string, dir: string) => join(dir, `${basename(file, extname(file))}.txt`) },
  { cmd: 'whisper-cli', args: (file: string, dir: string) => ['-f', file, '-otxt', '-np', '-of', join(dir, 'transcript')],
    text: (_file: string, dir: string) => join(dir, 'transcript.txt') },
] as const;

/** Local audio transcriber CLI command names, in preference order. */
export const TRANSCRIBER_COMMANDS: readonly string[] = TRANSCRIBERS.map(({ cmd }) => cmd);

/**
 * Writes `<filePath>.relay-media/summary.json` for a video or audio file; any other file is left as it is. A media tool
 * that is missing or fails on the file is recorded in the summary's `unavailable` notes.
 */
export async function extractMediaSidecar(filePath: string, run: RunCommand = runCommand): Promise<void> {
  try {
    await writeSidecar(filePath, run);
  } catch (error) {
    // A sidecar is a bonus: whatever stops it (a name too long for the folder, a disk error) never fails the upload.
    console.error(`relay-server: the media summary of ${filePath} could not be written:`, error);
  }
}

async function writeSidecar(filePath: string, run: RunCommand): Promise<void> {
  const ext = extname(filePath).toLowerCase();
  const kind = VIDEO.has(ext) ? 'video' : AUDIO.has(ext) ? 'audio' : null;
  if (kind === null) return;
  const dir = `${filePath}.relay-media`;
  await mkdir(dir, { recursive: true });
  const unavailable: string[] = [];
  const probe = await probeMedia(run, filePath, unavailable);
  const frames = kind === 'video' ? await keyframes(run, filePath, dir, probe.durationSeconds, unavailable) : [];
  const transcript = kind === 'audio' ? await transcribe(run, filePath, dir, unavailable) : null;
  const summary = { kind, ...probe, frames, transcript, unavailable };
  await writeFile(join(dir, 'summary.json'), JSON.stringify(summary, null, 2));
}

/** The file's duration and its first video stream's size, from `ffprobe`'s JSON. */
async function probeMedia(run: RunCommand, filePath: string, unavailable: string[]): Promise<Probe> {
  const args = ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', filePath];
  const { code, output } = await run('ffprobe', args, PROBE_MS);
  const parsed = code === 0 ? jsonIn(output) : null;
  if (parsed === null) {
    unavailable.push(code === 0 ? 'ffprobe could not read the file' : failure('ffprobe', output));
    return UNKNOWN;
  }
  const video = (Array.isArray(parsed.streams) ? (parsed.streams as Record<string, unknown>[]) : []).find((s) => s?.codec_type === 'video');
  const format = parsed.format as Record<string, unknown> | undefined;
  const duration = Number(format?.duration);
  return {
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
    width: positive(video?.width),
    height: positive(video?.height),
  };
}

/** Up to five JPEG frames spread evenly through the video (one from its start when its length is unknown), by file name. */
async function keyframes(run: RunCommand, filePath: string, dir: string, duration: number | null, unavailable: string[]): Promise<string[]> {
  const times = duration === null ? [0] : Array.from({ length: MAX_FRAMES }, (_, i) => (duration * (i + 0.5)) / MAX_FRAMES);
  const frames: string[] = [];
  let failed = false;
  for (const [i, at] of times.entries()) {
    const name = `frame-${String(i + 1).padStart(2, '0')}.jpg`;
    const args = ['-v', 'error', '-y', '-ss', at.toFixed(3), '-i', filePath, '-frames:v', '1', '-vf', "scale='min(1280,iw)':-2", '-q:v', '3', join(dir, name)];
    const { code, output } = await run('ffmpeg', args, FRAME_MS);
    if (code !== 0) {
      unavailable.push(failure('ffmpeg', output));
      failed = true;
      break; // a missing or failing ffmpeg fails every frame the same way
    }
    if (await exists(join(dir, name))) frames.push(name);
  }
  if (frames.length === 0 && !failed) unavailable.push('ffmpeg extracted no keyframes');
  return frames;
}

/** The audio's transcript from the first local whisper installed, or null with a note saying why there is none. */
async function transcribe(run: RunCommand, filePath: string, dir: string, unavailable: string[]): Promise<string | null> {
  for (const { cmd, args, text } of TRANSCRIBERS) {
    const { code, output } = await run(cmd, args(filePath, dir), TRANSCRIBE_MS);
    if (code !== 0 && missing(cmd, output)) continue;
    const transcript = code === 0 ? await readFile(text(filePath, dir), 'utf8').catch(() => null) : null;
    if (transcript?.trim()) return transcript.trim();
    unavailable.push(code === 0 ? `${cmd} wrote no transcript` : failure(cmd, output));
    return null;
  }
  unavailable.push(`no local transcriber is installed (${TRANSCRIBERS.map(({ cmd }) => cmd).join(', ')})`);
  return null;
}

/** Node's own words when a command is not on PATH (`spawn <cmd> ENOENT`). */
const missing = (cmd: string, output: string): boolean => output.includes(`spawn ${cmd} ENOENT`);

function failure(cmd: string, output: string): string {
  if (missing(cmd, output)) return `${cmd} is not installed`;
  const last = output.trim().split('\n').at(-1)?.trim();
  return last ? `${cmd} failed: ${last.slice(0, 300)}` : `${cmd} failed`;
}

/** The JSON object in `output`, which may carry stderr lines after it, or null. */
function jsonIn(output: string): Record<string, unknown> | null {
  const start = output.indexOf('{');
  const end = output.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  try {
    const parsed: unknown = JSON.parse(output.slice(start, end + 1));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const positive = (value: unknown): number | null => (Number.isInteger(value) && (value as number) > 0 ? (value as number) : null);

const exists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);
