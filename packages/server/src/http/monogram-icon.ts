// A project's notification icon: its initial in white on a coloured disc, drawn here so no image library or asset file
// is needed, and named by the initial and a colour only, so the URL tells an outsider nothing about the project.
import { crc32, deflateSync } from 'node:zlib';

/** The only paths that name a monogram: one letter or digit and one of the eight tones. */
export const MONOGRAM_PATH = /^\/icons\/monogram\/([a-z0-9])-([0-7])\.png$/;

/** Disc colours, each dark enough to hold a white glyph. */
const TONES = ['#2563eb', '#7c3aed', '#c026d3', '#e11d48', '#c2410c', '#15803d', '#0f766e', '#475569'] as const;

/** The same name always gets the same initial and tone; a name with no Latin letter or digit reads `p`. */
export function projectMonogramIconPath(projectName: string): string {
  const char = /[a-z0-9]/.exec(projectName.normalize('NFKD').toLowerCase())?.[0] ?? 'p';
  // FNV-1a
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(projectName)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return `/icons/monogram/${char}-${hash % TONES.length}.png`;
}

type Point = readonly [number, number];
type Stroke = readonly Point[];

/** Points along an ellipse from one angle to another, in degrees clockwise from 3 o'clock. */
function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number): Point[] {
  const steps = Math.ceil(Math.abs(to - from) / 6);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const angle = ((from + ((to - from) * i) / steps) * Math.PI) / 180;
    return [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
  });
}

const BOWL_P: Stroke = [[0, 14], [0, 0], [5.5, 0], ...arc(5.5, 3.75, 4.5, 3.75, -90, 90), [0, 7.5]];
const RING_O = arc(5.5, 7, 5.5, 7, 0, 360);

/** Each glyph as round-ended strokes on a grid 14 units tall. */
const GLYPHS: Readonly<Record<string, readonly Stroke[]>> = {
  a: [[[0, 14], [5, 0], [10, 14]], [[2, 9], [8, 9]]],
  b: [
    [[0, 0], [0, 14]],
    [[0, 0], [5, 0], ...arc(5, 3.5, 4, 3.5, -90, 90), [0, 7]],
    [[0, 7], [5.5, 7], ...arc(5.5, 10.5, 4.5, 3.5, -90, 90), [0, 14]],
  ],
  c: [arc(5.5, 7, 5.5, 7, 45, 315)],
  d: [[[0, 0], [3, 0], ...arc(3, 7, 7, 7, -90, 90), [0, 14], [0, 0]]],
  e: [[[10, 0], [0, 0], [0, 14], [10, 14]], [[0, 7], [8, 7]]],
  f: [[[10, 0], [0, 0], [0, 14]], [[0, 7], [8, 7]]],
  g: [arc(5.5, 7, 5.5, 7, 0, 315), [[11, 7], [6.5, 7]]],
  h: [[[0, 0], [0, 14]], [[10, 0], [10, 14]], [[0, 7], [10, 7]]],
  i: [[[5, 0], [5, 14]], [[2, 0], [8, 0]], [[2, 14], [8, 14]]],
  j: [[[9, 0], ...arc(4.75, 9.5, 4.25, 4.5, 0, 180)]],
  k: [[[0, 0], [0, 14]], [[10, 0], [0, 9]], [[3.5, 6], [10, 14]]],
  l: [[[0, 0], [0, 14], [9, 14]]],
  m: [[[0, 14], [0, 0], [6, 9], [12, 0], [12, 14]]],
  n: [[[0, 14], [0, 0], [10, 14], [10, 0]]],
  o: [RING_O],
  p: [BOWL_P],
  q: [RING_O, [[7, 10], [11, 14]]],
  r: [BOWL_P, [[5, 7.5], [10, 14]]],
  s: [[...arc(5, 3.5, 4.5, 3.5, 330, 90), ...arc(5, 10.5, 5, 3.5, 270, 510)]],
  t: [[[0, 0], [10, 0]], [[5, 0], [5, 14]]],
  u: [[[0, 0], ...arc(5, 9, 5, 5, 180, 0), [10, 0]]],
  v: [[[0, 0], [5, 14], [10, 0]]],
  w: [[[0, 0], [3, 14], [6, 4], [9, 14], [12, 0]]],
  x: [[[0, 0], [10, 14]], [[10, 0], [0, 14]]],
  y: [[[0, 0], [5, 7], [10, 0]], [[5, 7], [5, 14]]],
  z: [[[0, 0], [10, 0], [0, 14], [10, 14]]],
  '0': [arc(5, 7, 4.5, 7, 0, 360)],
  '1': [[[2, 3], [5.5, 0], [5.5, 14]], [[2, 14], [9, 14]]],
  '2': [[...arc(5, 4, 4.5, 4, 180, 390), [0.5, 14], [10, 14]]],
  '3': [arc(4.75, 3.5, 4.25, 3.5, 210, 450), arc(4.75, 10.5, 4.75, 3.5, 270, 510)],
  '4': [[[7.5, 14], [7.5, 0], [0, 10], [10, 10]]],
  '5': [[[9, 0], [1.5, 0], ...arc(5, 9.5, 5, 4.5, 220, 510)]],
  '6': [arc(5, 9.5, 5, 4.5, 0, 360), arc(9, 9.5, 9, 9.5, 180, 265)],
  '7': [[[0, 0], [10, 0], [3.5, 14]]],
  '8': [arc(5, 3.5, 4, 3.5, 0, 360), arc(5, 10.5, 5, 3.5, 0, 360)],
  '9': [arc(5, 4.5, 5, 4.5, 0, 360), arc(1, 4.5, 9, 9.5, 0, 85)],
};

const SIZE = 192;
/** Pixels per grid unit, and half the stroke's width in pixels. */
const UNIT = 6;
const HALF_STROKE = 7;

/** How much of the pixel at a distance from an edge's inside is covered: a one-pixel soft edge. */
const covered = (radius: number, distance: number): number => Math.min(1, Math.max(0, radius - distance + 0.5));

/** Each pixel's share of white, with the glyph centred on the disc. */
function inkOf(strokes: readonly Stroke[]): Float32Array {
  const xs = strokes.flat().map(([x]) => x);
  const left = SIZE / 2 - ((Math.min(...xs) + Math.max(...xs)) / 2) * UNIT;
  const top = SIZE / 2 - 7 * UNIT;
  const ink = new Float32Array(SIZE * SIZE);
  for (const stroke of strokes) {
    const points = stroke.map(([x, y]): Point => [left + x * UNIT, top + y * UNIT]);
    for (let i = 1; i < points.length; i++) paintSegment(ink, points[i - 1] as Point, points[i] as Point);
  }
  return ink;
}

function paintSegment(ink: Float32Array, [ax, ay]: Point, [bx, by]: Point): void {
  const dx = bx - ax;
  const dy = by - ay;
  const length = dx * dx + dy * dy || 1;
  const reach = HALF_STROKE + 1;
  for (let y = Math.floor(Math.min(ay, by) - reach); y <= Math.max(ay, by) + reach; y++) {
    for (let x = Math.floor(Math.min(ax, bx) - reach); x <= Math.max(ax, bx) + reach; x++) {
      const t = Math.min(1, Math.max(0, ((x + 0.5 - ax) * dx + (y + 0.5 - ay) * dy) / length));
      const distance = Math.hypot(x + 0.5 - ax - t * dx, y + 0.5 - ay - t * dy);
      const index = y * SIZE + x;
      ink[index] = Math.max(ink[index] ?? 0, covered(HALF_STROKE, distance));
    }
  }
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const frame = Buffer.alloc(body.length + 8);
  frame.writeUInt32BE(data.length, 0);
  body.copy(frame, 4);
  frame.writeUInt32BE(crc32(body), body.length + 4);
  return frame;
}

function render(strokes: readonly Stroke[], tone: string): Buffer {
  const disc = [1, 3, 5].map((at) => Number.parseInt(tone.slice(at, at + 2), 16));
  const ink = inkOf(strokes);
  const stride = 1 + SIZE * 4;
  const raw = Buffer.alloc(SIZE * stride); // each row starts with filter type 0
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const at = y * stride + 1 + x * 4;
      const white = ink[y * SIZE + x] ?? 0;
      disc.forEach((value, channel) => (raw[at + channel] = Math.round(value + (255 - value) * white)));
      raw[at + 3] = Math.round(255 * covered(SIZE / 2, Math.hypot(x + 0.5 - SIZE / 2, y + 0.5 - SIZE / 2)));
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(SIZE, 0);
  header.writeUInt32BE(SIZE, 4);
  header.set([8, 6], 8); // 8-bit RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** At most one entry per initial and tone (288). */
const rendered = new Map<string, Buffer>();

/** The PNG a monogram path names; null for any other path. */
export function monogramIcon(path: string): Buffer | null {
  const [, char = '', tone = ''] = MONOGRAM_PATH.exec(path) ?? [];
  const strokes = GLYPHS[char];
  const colour = TONES[Number(tone)];
  if (strokes === undefined || colour === undefined) return null;
  let png = rendered.get(path);
  if (png === undefined) rendered.set(path, (png = render(strokes, colour)));
  return png;
}
