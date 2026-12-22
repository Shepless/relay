import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { inflateSync } from 'node:zlib';
import { expect, test } from 'vitest';

const webDir = resolve(__dirname, '..');

/** Reads a non-interlaced 8-bit RGBA PNG's header and unfiltered scanlines. */
function decodeRgbaPng(buf: Buffer): { width: number; height: number; depth: number; colorType: number; pixel: (x: number, y: number) => [number, number, number, number] } {
  expect(buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const depth = buf[24] ?? 0;
  const colorType = buf[25] ?? 0;
  const idat: Buffer[] = [];
  for (let off = 8; off + 12 <= buf.length; ) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
    off += 12 + len;
    if (type === 'IEND') break;
  }
  const stride = 1 + width * 4;
  const raw = inflateSync(Buffer.concat(idat));
  expect(raw.length).toBe(height * stride);
  const pixel = (x: number, y: number): [number, number, number, number] => {
    const row = y * stride;
    expect(raw[row]).toBe(0);
    const i = row + 1 + x * 4;
    return [raw[i] ?? 0, raw[i + 1] ?? 0, raw[i + 2] ?? 0, raw[i + 3] ?? 0];
  };
  return { width, height, depth, colorType, pixel };
}

test('badge-96.png is a transparent 96x96 pure-white Relay mark wired into manifest.json and index.html', () => {
  const png = decodeRgbaPng(readFileSync(resolve(webDir, 'public/icons/badge-96.png')));
  expect(png).toMatchObject({ width: 96, height: 96, depth: 8, colorType: 6 });

  for (const [x, y] of [[0, 0], [95, 0], [0, 95], [95, 95], [48, 48]] as const) {
    expect(png.pixel(x, y)[3]).toBe(0);
  }
  for (const [x, y] of [[48, 13], [78, 65], [18, 65]] as const) {
    expect(png.pixel(x, y)).toEqual([255, 255, 255, 255]);
  }
  let opaque = 0;
  let transparent = 0;
  for (let y = 0; y < 96; y++) {
    for (let x = 0; x < 96; x++) {
      const [r, g, b, a] = png.pixel(x, y);
      if (a === 0) transparent++;
      else {
        expect([r, g, b]).toEqual([255, 255, 255]);
        if (a === 255) opaque++;
      }
    }
  }
  expect(opaque).toBeGreaterThan(500);
  expect(transparent).toBeGreaterThan(5000);

  const manifest = JSON.parse(readFileSync(resolve(webDir, 'public/manifest.json'), 'utf8')) as {
    id?: string;
    icons?: { src: string; sizes: string; type: string; purpose?: string }[];
  };
  expect(manifest.id).toBe('/');
  expect(manifest.icons).toEqual(
    expect.arrayContaining([
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icons/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      { src: '/icons/badge-96.png', sizes: '96x96', type: 'image/png', purpose: 'monochrome' },
    ]),
  );

  const html = readFileSync(resolve(webDir, 'index.html'), 'utf8');
  expect(html).toContain('<link rel="manifest" href="/manifest.json" crossorigin="use-credentials" />');
});


/** Runs sw.js against a fake worker scope and returns the options its push handler shows a notification with. */
function pushOptions(navigator: { userAgent: string; userAgentData?: { platform: string } }, payload: object | null = null): Record<string, unknown> {
  const handlers = new Map<string, (event: unknown) => void>();
  let shown: Record<string, unknown> = {};
  const self = {
    addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
    registration: { showNotification: (_title: string, options: Record<string, unknown>) => (shown = options) },
  };
  runInNewContext(readFileSync(resolve(webDir, 'public/sw.js'), 'utf8'), { self, navigator });
  handlers.get('push')?.({ data: payload && { json: () => payload }, waitUntil: () => {} });
  return shown;
}

test.each([
  ['Android user agent', { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' }],
  ['Android client hint', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', userAgentData: { platform: 'Android' } }],
])('a push on an %s shows the badge without a large icon', (_name, navigator) => {
  const options = pushOptions(navigator);
  expect(options).not.toHaveProperty('icon');
  expect(options.badge).toBe('/icons/badge-96.png');
});

test.each([
  ['desktop', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36', userAgentData: { platform: 'Linux' } }],
  ['iOS', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' }],
])('a push on %s shows both the icon and the badge', (_name, navigator) => {
  expect(pushOptions(navigator)).toMatchObject({ icon: '/icons/icon-192.png', badge: '/icons/badge-96.png' });
});

const ANDROID = { userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' };
const DESKTOP = { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' };

test('a push that names one of Relay\'s icons shows it on Android and desktop; any other value is ignored', () => {
  for (const navigator of [ANDROID, DESKTOP]) {
    expect(pushOptions(navigator, { icon: '/icons/monogram/r-3.png' })).toMatchObject({ icon: '/icons/monogram/r-3.png' });
  }
  for (const icon of ['https://evil.example/icons/a.png', '//evil.example/a.png', '/icons/../api/x.png', '/api/x.png', 7]) {
    expect(pushOptions(ANDROID, { icon })).not.toHaveProperty('icon');
    expect(pushOptions(DESKTOP, { icon })).toMatchObject({ icon: '/icons/icon-192.png' });
  }
});
