import * as assert from 'assert';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { PageServer } from '../host/pageServer';
import { clean, findPage, inlineAssets, sealedPage, type PageFinder } from '../host/previewPage';

/** A pretend disk: file paths and when each last changed. */
const disk = (files: Record<string, number>): PageFinder => ({
  exists: (file) => file in files,
  modified: (file) => files[file] ?? 0,
  search: async (folder, tail) => Object.keys(files).filter((file) => file.startsWith(`${folder}/`) && (file.endsWith(`/${tail}`) || file === `${folder}/${tail}`)),
});

suite('Preview finds the page a chat names', () => {
  const project = '/work/calc';
  const copy = { path: '/home/.relay/worktrees/calc-1/build-x', repoRoot: project };

  test('a path as given, from the chat\'s folder, or from a job\'s copy', async () => {
    const files = disk({ '/work/calc/calculator/index.html': 1, '/home/.relay/worktrees/calc-1/build-x/new.html': 1 });
    assert.equal(await findPage('/work/calc/calculator/index.html', [project], [], files), '/work/calc/calculator/index.html');
    assert.equal(await findPage('calculator/index.html', [project], [], files), '/work/calc/calculator/index.html');
    assert.equal(await findPage('new.html', [project, copy.path], [copy], files), '/home/.relay/worktrees/calc-1/build-x/new.html');
  });

  test('a link into a job\'s copy that was removed opens the page where the work was added', async () => {
    const files = disk({ '/work/calc/calculator/index.html': 1 });
    assert.equal(await findPage('file:///home/.relay/worktrees/calc-1/build-x/calculator/index.html', [project], [copy], files), '/work/calc/calculator/index.html');
  });

  test('a bare name that several files share: the one written most recently, not nothing', async () => {
    const files = disk({ '/work/calc/calculator/index.html': 50, '/work/calc/wan-editor/frontend/index.html': 10, '/work/calc/argus/frontend/index.html': 20 });
    assert.equal(await findPage('index.html', [project], [], files), '/work/calc/calculator/index.html');
    // (more of the path narrows it down)
    assert.equal(await findPage('frontend/index.html', [project], [], files), '/work/calc/argus/frontend/index.html');
  });

  test('a path from somewhere else that no longer fits is found by its end; nothing found says so', async () => {
    const files = disk({ '/work/calc/calculator/index.html': 1 });
    assert.equal(await findPage('/somewhere/old/calculator/index.html', [project], [], files), '/work/calc/calculator/index.html');
    assert.equal(await findPage('missing.html', [project], [], files), undefined);
    assert.equal(await findPage('  ', [project], [], files), undefined);
  });

  test('a page as an agent writes it is made a plain path', () => {
    assert.deepEqual(
      [clean('file:///a/b%20c/index.html#top'), clean('`calculator/index.html`'), clean('<page.html?x=1>')],
      ['/a/b c/index.html', 'calculator/index.html', 'page.html'],
    );
  });

  test('a page gets the rules of Relay in its own head, never in a header; a page without a head is wrapped; reloads elsewhere are taken out', () => {
    assert.equal(sealedPage('<html><head lang="en"><title>x</title></head><body>hi</body></html>', '<R>'), '<html><head lang="en"><R><title>x</title></head><body>hi</body></html>');
    assert.equal(sealedPage('<header>Top</header><p>hi</p>', '<R>'), '<!doctype html><html><head><R></head><body><header>Top</header><p>hi</p></body></html>');
    assert.equal(sealedPage('<head><meta http-equiv="refresh" content="0;url=https://x.test"></head>', '<R>'), '<head><R></head>');
  });

  test('a page shown sealed off carries its own files: stylesheets and scripts inline, pictures and fonts as data; the web and missing files are left as they are', () => {
    const files: Record<string, string> = {
      '/w/app/css/styles.css': 'body{background:url(../img/bg.png)} @font-face{src:url("../fonts/a.woff2")}',
      '/w/app/img/bg.png': 'PNG',
      '/w/app/fonts/a.woff2': 'FONT',
      '/w/app/app.js': 'if (a</script>b) go();',
      '/w/app/logo.svg': '<svg/>',
    };
    const read = (file: string) => (file in files ? Buffer.from(files[file]) : undefined);
    const page = '<head><link rel="stylesheet" href="css/styles.css"><link rel="stylesheet" href="https://cdn.test/x.css"><link rel="icon" href="logo.svg"></head><body><img src="logo.svg" alt="l"><img src="gone.png"><script src="app.js"></script><script src="https://cdn.test/x.js"></script></body>';
    const out = inlineAssets(page, '/w/app', read);
    assert.match(out, /<style>body\{background:url\("data:image\/png;base64,UE5H"\)\} @font-face\{src:url\("data:font\/woff2;base64,Rk9OVA=="\)\}<\/style>/);
    assert.match(out, /<link rel="stylesheet" href="https:\/\/cdn\.test\/x\.css">/);
    assert.match(out, /<link rel="icon" href="logo\.svg">/);
    assert.match(out, /<img src="data:image\/svg\+xml;base64,PHN2Zy8\+" alt="l"><img src="gone\.png">/);
    assert.match(out, /<script>if \(a<\\\/script>b\) go\(\);<\/script><script src="https:\/\/cdn\.test\/x\.js"><\/script>/);
  });
});

suite('A web page shown inside Relay', function () {
  this.timeout(30000);
  let dir: string;
  let server: PageServer;
  const get = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; body: string; csp: string }>((resolve, reject) => {
      const request = http.request(url, { method, headers }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += String(chunk)));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body, csp: String(response.headers['content-security-policy'] ?? '') }));
      });
      request.on('error', reject);
      request.end();
    });

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-page-'));
    fs.writeFileSync(path.join(dir, 'look.css'), 'body { color: teal; }');
    fs.writeFileSync(path.join(dir, 'mockup.html'), '<!doctype html><html><head><link rel="stylesheet" href="look.css"></head><body><button id="b" onclick="parent.postMessage({ clicked: true }, \'*\')">Go</button><script>parent.postMessage({ ran: true }, "*"); document.getElementById("b").click();</script></body></html>');
    server = new PageServer();
  });
  teardown(() => {
    server.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('is served on this computer only, behind an address made for it, sealed, with its own files inside it and read again each time', async () => {
    const file = path.join(dir, 'mockup.html');
    const url = await server.urlFor(file);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/\?v=\d+$/);
    assert.equal((await server.urlFor(file)).split('?')[0], url.split('?')[0]);
    const page = await get(url);
    assert.equal(page.status, 200);
    assert.match(page.csp, /^default-src 'none'; .*connect-src 'none'; form-action 'none'; frame-src 'none'/);
    assert.match(page.body, /<head><meta http-equiv="Content-Security-Policy" content="default-src 'none'[^"]*"><script>document\.addEventListener\('click'/);
    assert.match(page.body, /<style>body \{ color: teal; \}<\/style>/);
    // Changed on disk: the same address gives it as it is now
    fs.writeFileSync(file, '<p>second look</p>');
    assert.match((await get(url)).body, /<p>second look<\/p>/);
    // Nothing else is here: another path, another file, a request made through another site's name, or anything but a read
    const base = url.slice(0, url.indexOf('/', 8));
    assert.equal((await get(`${base}/`)).status, 404);
    assert.equal((await get(`${base}/${'0'.repeat(48)}/`)).status, 404);
    assert.equal((await get(`${url.split('?')[0]}look.css`)).status, 404);
    assert.equal((await get(url, { host: 'evil.test' })).status, 404);
    assert.equal((await get(url, {}, 'POST')).status, 404);
  });

  test('runs live in a sealed frame inside a window that itself may run no script but its own', async () => {
    const url = await server.urlFor(path.join(dir, 'mockup.html'));
    const panel = vscode.window.createWebviewPanel('relay.test', 'page', vscode.ViewColumn.One, { enableScripts: true });
    const got: Record<string, unknown>[] = [];
    panel.webview.onDidReceiveMessage((message) => got.push(message as Record<string, unknown>));
    // (the rules of Relay's own window: its own script by a nonce, and frames from Relay's page server)
    panel.webview.html = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-n1'; frame-src http://127.0.0.1:*"></head><body>
<iframe sandbox="allow-scripts allow-modals" src="${url}&r=0"></iframe>
<script nonce="n1">const api = acquireVsCodeApi(); window.addEventListener('message', (event) => api.postMessage(event.data));</script></body></html>`;
    for (let waited = 0; waited < 15000 && got.length < 2; waited += 200) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    panel.dispose();
    assert.deepStrictEqual(got, [{ ran: true }, { clicked: true }]);
  });
});
