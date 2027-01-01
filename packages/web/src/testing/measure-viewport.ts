import type { TestContext } from 'vitest';

interface ViewportTools {
  readonly createServer: typeof import('vite').createServer;
  readonly fs: Pick<typeof import('node:fs/promises'), 'mkdtemp' | 'rm' | 'writeFile'>;
  readonly run: (file: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>;
  readonly tempDir: string;
  readonly pathToFileURL: (path: string) => URL;
}

// The measurement runs inside Chromium and must be self-contained.
export async function measureViewport(
  { createServer, fs, run, tempDir, pathToFileURL }: ViewportTools,
  context: TestContext, content: string, width: number, height: number, measure: () => unknown,
) {
  const server = await createServer({
    configFile: `${import.meta.dirname}/../../vite.config.ts`,
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  const css = await server.transformRequest('/src/styles/tokens.css?direct').finally(() => server.close());
  if (!css) throw new Error('Missing web styles');
  const dir = await fs.mkdtemp(`${tempDir}/relay-viewport-`);
  try {
    const page = `${dir}/test.html`;
    const frame = `<!doctype html><style>${css.code}</style>${content}<script>
      parent.document.body.textContent = JSON.stringify((${measure.toString()})());
    </script>`;
    await fs.writeFile(page, `<!doctype html><iframe width="${width}" height="${height}"></iframe>
      <script>document.querySelector('iframe').srcdoc = ${JSON.stringify(frame).replaceAll('<', '\\u003c')}</script>`);
    const { stdout } = await run(process.env['CHROME_BIN'] ?? 'chromium', [
      '--headless', '--disable-gpu', '--force-prefers-reduced-motion', '--dump-dom',
      // Linux workers may lack sandbox support. This browser only loads the local test fixture.
      ...(process.platform === 'linux' ? ['--no-sandbox'] : []),
      `--user-data-dir=${dir}`, pathToFileURL(page).href,
    ], { timeout: 8000 });
    return stdout;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') context.skip('Set CHROME_BIN to run the viewport test');
    throw error;
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}
