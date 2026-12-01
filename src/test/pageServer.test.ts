import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PageServer } from '../host/pageServer';
import { inlineAssets, readContainedAsset, sealedPage } from '../host/previewPage';

suite('Preview page containment and sealing', () => {
  let root: string;
  let pageDir: string;
  let server: PageServer;

  const get = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.request(url, { method: 'GET' }, (response) => {
        let body = '';
        response.on('data', (chunk) => (body += String(chunk)));
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on('error', reject);
      request.end();
    });

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-preview-sec-'));
    pageDir = path.join(root, 'site');
    fs.mkdirSync(path.join(pageDir, 'css'), { recursive: true });
    fs.mkdirSync(path.join(pageDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'secret.css'), 'body { content: "OUTSIDE_SECRET_CSS"; }');
    fs.writeFileSync(path.join(root, 'secret.js'), 'window.SECRET = "OUTSIDE_SECRET_JS";');
    fs.writeFileSync(path.join(pageDir, 'secret.env'), 'API_KEY=DO_NOT_INLINE');
    fs.writeFileSync(path.join(pageDir, 'css', 'style.css'), 'body { color: navy; background: url(../assets/dot.png); }');
    fs.writeFileSync(path.join(pageDir, 'assets', 'dot.png'), Buffer.from([137, 80, 78, 71]));
    fs.writeFileSync(path.join(pageDir, 'app.js'), 'console.log("ok");');
    fs.writeFileSync(path.join(pageDir, 'mod.mjs'), 'export const x = 1;');
    server = new PageServer();
  });

  teardown(() => {
    server.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  test('inlineAssets blocks ../ traversal, absolute paths, percent-encoded escapes, and wrong extensions while inlining valid relative assets', () => {
    const page = [
      '<head>',
      '<link rel="stylesheet" href="css/style.css">',
      '<link rel="stylesheet" href="../secret.css">',
      '<link rel="stylesheet" href="%2e%2e/secret.css">',
      '<link rel="stylesheet" href="/etc/passwd">',
      '<link rel="stylesheet" href="%2fetc%2fpasswd">',
      '<link rel="stylesheet" href="C:\\Windows\\win.ini">',
      '<link rel="stylesheet" href="secret.env">',
      '</head>',
      '<body>',
      '<script src="app.js"></script>',
      '<script src="mod.mjs"></script>',
      '<script src="../secret.js"></script>',
      '<script src="/etc/passwd"></script>',
      '<script src="secret.env"></script>',
      '<img src="assets/dot.png">',
      '<img src="../secret.css">',
      '</body>',
    ].join('');

    const out = inlineAssets(page, pageDir, readContainedAsset(pageDir));
    // Valid relative assets are inlined
    assert.match(out, /<style>body \{ color: navy; background: url\("data:image\/png;base64,iVBORw=="\); \}<\/style>/);
    assert.match(out, /<script>console\.log\("ok"\);<\/script>/);
    assert.match(out, /<script>export const x = 1;<\/script>/);
    assert.match(out, /<img src="data:image\/png;base64,iVBORw==">/);

    // Escapes and disallowed extensions are never inlined
    assert.doesNotMatch(out, /OUTSIDE_SECRET_CSS/);
    assert.doesNotMatch(out, /OUTSIDE_SECRET_JS/);
    assert.doesNotMatch(out, /DO_NOT_INLINE/);
    assert.match(out, /<link rel="stylesheet" href="\.\.\/secret\.css">/);
    assert.match(out, /<link rel="stylesheet" href="\/etc\/passwd">/);
    assert.match(out, /<link rel="stylesheet" href="secret\.env">/);
    assert.match(out, /<script src="secret\.env"><\/script>/);
  });

  test('PageServer blocks symlink escape outside the previewed file directory', async () => {
    const linkCss = path.join(pageDir, 'escape.css');
    const linkJs = path.join(pageDir, 'escape.js');
    fs.symlinkSync(path.join(root, 'secret.css'), linkCss);
    fs.symlinkSync(path.join(root, 'secret.js'), linkJs);

    const htmlFile = path.join(pageDir, 'index.html');
    fs.writeFileSync(
      htmlFile,
      '<!doctype html><html><head><link rel="stylesheet" href="css/style.css"><link rel="stylesheet" href="escape.css"></head><body><script src="escape.js"></script><script src="/etc/passwd"></script></body></html>',
    );

    const url = await server.urlFor(htmlFile);
    const response = await get(url);
    assert.equal(response.status, 200);
    assert.match(response.body, /color: navy/);
    assert.doesNotMatch(response.body, /OUTSIDE_SECRET_CSS/);
    assert.doesNotMatch(response.body, /OUTSIDE_SECRET_JS/);
    assert.match(response.body, /<link rel="stylesheet" href="escape\.css">/);
    assert.match(response.body, /<script src="escape\.js"><\/script>/);
  });

  test('sealedPage ignores <head> inside HTML comments and raw-text elements', () => {
    const withRealHead = sealedPage('<!-- <head> --><head><title>x</title></head><body>hi</body>', '<RULES>');
    assert.equal(withRealHead, '<!-- <head> --><head><RULES><title>x</title></head><body>hi</body>');

    const onlyCommentHead = sealedPage('<!-- <head> --><p>hi</p>', '<RULES>');
    assert.equal(onlyCommentHead, '<!doctype html><html><head><RULES></head><body><!-- <head> --><p>hi</p></body></html>');

    const unclosedComment = sealedPage('<!-- <head> unclosed', '<RULES>');
    assert.equal(unclosedComment, '<!doctype html><html><head><RULES></head><body><!-- <head> unclosed</body></html>');

    const headInScript = sealedPage('<script>const x = "<head>";</script><head></head>', '<RULES>');
    assert.equal(headInScript, '<script>const x = "<head>";</script><head><RULES></head>');
  });
});
