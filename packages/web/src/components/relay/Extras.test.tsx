import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { expect, test } from 'vitest';
import { TooltipProvider } from '../../ui/tooltip';
import { Banner } from './Extras';
import { ToastRegion } from './ToastRegion';

const message = 'Connection refused while reaching the remote registry after three automatic retries on this host. Check the connection and try again.';

test.each(['warning', 'destructive'] as const)('%s banner includes the full message and action', (tone) => {
  const html = renderToStaticMarkup(<Banner tone={tone} actions={<button>Retry</button>}>{message}</Banner>);
  expect(html).toContain(message);
  expect(html).toContain('Retry');
});

// Runs inside the phone viewport. Hit-test both ends of each line to catch clipping by any ancestor.
function measure() {
  const readable = (element: Element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const lines = Array.from(range.getClientRects());
    return lines.length > 1 && element.checkVisibility({ opacityProperty: true }) && lines.every((line) =>
      [line.left + 1, line.right - 1].every((x) => element.contains(document.elementFromPoint(x, line.top + line.height / 2))));
  };
  return {
    width: innerWidth,
    banners: Array.from(document.querySelectorAll('span[data-message]'), readable),
    toasts: Array.from(document.querySelectorAll('[data-toast-id] p:last-child'), readable),
  };
}

test('390px viewport shows both multiline banners and both actionless urgent toasts', async (context) => {
  const content = renderToStaticMarkup(<TooltipProvider>
    <Banner tone="warning"><span data-message>{message}</span></Banner>
    <Banner tone="destructive"><span data-message>{message}</span></Banner>
    <ToastRegion toasts={(['warning', 'error'] as const).map((tone) => ({
      id: tone, title: tone, body: message, tone, at: 1,
    }))} onDismiss={() => undefined} />
  </TooltipProvider>);
  const server = await createServer({
    configFile: new URL('../../../vite.config.ts', import.meta.url).pathname,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  const css = await server.transformRequest('/src/styles/tokens.css?direct').finally(() => server.close());
  if (!css) throw new Error('Missing web styles');
  const dir = await mkdtemp(join(tmpdir(), 'relay-mobile-'));
  try {
    const page = join(dir, 'test.html');
    const phone = `<!doctype html><style>${css.code}</style>${content}<script>
      parent.document.body.textContent = JSON.stringify((${measure.toString()})());
    </script>`;
    await writeFile(page, `<!doctype html><iframe width="390" height="844"></iframe>
      <script>document.querySelector('iframe').srcdoc = ${JSON.stringify(phone).replaceAll('<', '\\u003c')}</script>`);
    const { stdout } = await promisify(execFile)(process.env['CHROME_BIN'] ?? 'chromium', [
      '--headless', '--disable-gpu', '--force-prefers-reduced-motion', '--dump-dom',
      // Linux workers may lack sandbox support. This browser only loads the local test fixture.
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      `--user-data-dir=${dir}`, pathToFileURL(page).href,
    ], { timeout: 8000 });
    expect(stdout).toContain(JSON.stringify({ width: 390, banners: [true, true], toasts: [true, true] }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') context.skip('Set CHROME_BIN to run the phone viewport test');
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
});
