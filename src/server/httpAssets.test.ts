import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import type * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Writable } from 'node:stream';
import {
  BOOT_PAGE_CSP,
  handleStaticAssetRoute,
  isSpaRoute,
  renderServiceWorker,
  type StaticAssetsContext,
} from './httpAssets';
import type { ProjectEntry } from '../app/projectList';

interface CapturedResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

function makeRes(captured: CapturedResponse): http.ServerResponse {
  const res = new Writable({
    write(chunk, _encoding, callback) {
      captured.body += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      callback();
    },
  });
  return Object.assign(res, {
    headersSent: false,
    writeHead(status: number, headers?: Record<string, string>) {
      captured.status = status;
      captured.headers = headers ?? {};
      (res as unknown as { headersSent: boolean }).headersSent = true;
      return res;
    },
  }) as unknown as http.ServerResponse;
}

function makeReq(pathname: string, method = 'GET'): { req: http.IncomingMessage; url: URL } {
  return {
    req: { method, headers: {} } as http.IncomingMessage,
    url: new URL(pathname, 'http://127.0.0.1:4170'),
  };
}

function extractBoot(html: string): Record<string, unknown> {
  const match = /data-boot="([^"]+)"/.exec(html);
  assert.ok(match, 'expected data-boot attribute in HTML response');
  const decoded = match[1]
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
  return JSON.parse(decoded) as Record<string, unknown>;
}

suite('Server HTTP static and SPA routes', () => {
  let tmpDir: string;
  const projects: ProjectEntry[] = [
    { id: 'proj-1', name: 'Alpha', root: '/tmp/alpha', addedAt: 1 },
    { id: 'proj-2', name: 'Beta', root: '/tmp/beta', addedAt: 2 },
  ];

  const makeCtx = (list: ProjectEntry[] = projects): StaticAssetsContext => ({
    installRoot: tmpDir,
    homeDir: tmpDir,
    version: '2.2.0',
    assetTag: '2.2.0-abc12345',
    getTheme: () => 'original',
    getActualPort: () => 4170,
    updaterPort: 4179,
    listProjects: () => list,
  });

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-http-assets-'));
    fs.mkdirSync(path.join(tmpDir, 'dist', 'app'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'dist', 'app', 'app.js'), 'console.log("app");\n');
    fs.writeFileSync(path.join(tmpDir, 'resources', 'icon.txt'), 'icon\n');
  });

  teardown(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('serves SPA boot page on every project and global route', () => {
    const spaPaths = [
      '/',
      '/all',
      '/all/extra',
      '/p/proj-1',
      '/p/proj-1/preview',
      '/p/proj-1/preview/how',
      '/p/proj-1/preview/services/web',
      '/p/proj-1/roadmap',
      '/p/proj-1/board?slice=.relay%2FM5%2F02.md&tab=steps',
      '/p/proj-1/knowledge/arch/edit',
      '/p/proj-1/git/abc1234',
      '/p/proj-1/chats/s-1',
      '/p/proj-1/jobs/run-1',
      '/p/proj-1/settings/approvals',
      '/agents',
      '/agents/new',
      '/agents/Coder/edit',
      '/subscriptions',
      '/subscriptions/Claude%20Code',
      '/settings',
      '/settings/server',
      '/settings/logs',
      '/settings/health',
    ];

    for (const target of spaPaths) {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(target);
      const handled = handleStaticAssetRoute(req, makeRes(captured), url, makeCtx());
      assert.equal(handled, true, `expected ${target} to be handled`);
      assert.equal(captured.status, 200, `expected 200 on ${target}`);
      assert.equal(captured.headers['Content-Type'], 'text/html; charset=utf-8');
      assert.equal(captured.headers['Content-Security-Policy'], BOOT_PAGE_CSP);
      const boot = extractBoot(captured.body);
      assert.equal(boot.version, '2.2.0');
      assert.equal(boot.assetTag, '2.2.0-abc12345');
    }
  });

  test('sets projectId and everyProject in boot payload accurately', () => {
    const check = (target: string, list: ProjectEntry[] = projects) => {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(target);
      handleStaticAssetRoute(req, makeRes(captured), url, makeCtx(list));
      return extractBoot(captured.body);
    };

    assert.equal(check('/all').everyProject, true);
    assert.equal(check('/all').projectId, undefined);
    assert.equal(check('/all/anything').everyProject, true);
    assert.equal(check('/all/anything').projectId, undefined);

    assert.equal(check('/p/proj-2/roadmap').projectId, 'proj-2');
    assert.equal(check('/p/proj-2/roadmap').everyProject, undefined);

    assert.equal(check('/p/missing-id/board').projectId, 'proj-1');
    assert.equal(check('/agents/Coder').projectId, 'proj-1');
    assert.equal(check('/subscriptions').projectId, 'proj-1');
    assert.equal(check('/settings/general').projectId, 'proj-1');

    assert.equal(check('/agents', []).everyProject, true);
    assert.equal(check('/settings/server', []).everyProject, true);
  });

  test('keeps /api/*, /app/*, /resources/*, /terminal/*, and non-SPA paths excluded', async () => {
    for (const apiPath of ['/api/health', '/api/projects', '/api/unknown']) {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(apiPath);
      const handled = handleStaticAssetRoute(req, makeRes(captured), url, makeCtx());
      assert.equal(handled, false, `expected ${apiPath} not to be handled as SPA`);
      assert.equal(isSpaRoute(url.pathname), false);
    }

    for (const assetPath of ['/app/app.js?v=2.2.0-abc12345', '/resources/icon.txt']) {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(assetPath);
      const res = makeRes(captured);
      const done = new Promise<void>((resolve) => res.on('finish', () => resolve()));
      const handled = handleStaticAssetRoute(req, res, url, makeCtx());
      assert.equal(handled, true, `expected ${assetPath} to be handled as static asset`);
      await done;
      assert.equal(captured.status, 200);
      assert.notEqual(captured.headers['Content-Type'], 'text/html; charset=utf-8');
      assert.equal(isSpaRoute(url.pathname), false);
    }

    for (const termPath of ['/terminal', '/terminal/', '/terminal/health', '/terminal/ws']) {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(termPath);
      const handled = handleStaticAssetRoute(req, makeRes(captured), url, makeCtx());
      assert.equal(handled, true, `expected ${termPath} to be handled with 503`);
      assert.equal(captured.status, 503);
      assert.equal(isSpaRoute(url.pathname), false);
    }

    for (const unknownPath of ['/p', '/agent', '/setting', '/all-projects', '/unknown/route']) {
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(unknownPath);
      const handled = handleStaticAssetRoute(req, makeRes(captured), url, makeCtx());
      assert.equal(handled, false, `expected ${unknownPath} to return false`);
      assert.equal(isSpaRoute(unknownPath), false);
    }
  });

  test('service worker navigate cache uses the one page-route list', () => {
    const sw = renderServiceWorker('2.2.0');
    assert.match(sw, /isSpaRoute\(url\.pathname\)/);
    assert.match(sw, /efficiency/);
    const fn = new Function(`${sw.slice(sw.indexOf('function isSpaRoute'), sw.indexOf('function isCacheableAsset'))}; return isSpaRoute;`)() as (p: string) => boolean;
    for (const p of ['/', '/all/x', '/p/a', '/agents/x', '/subscriptions', '/settings/server', '/efficiency', '/efficiency/reports/all']) {
      assert.equal(fn(p), true, p);
    }
    assert.equal(fn('/api/x'), false);
  });

  test('serves /efficiency routes as the app', () => {
    for (const p of ['/efficiency', '/efficiency/reports/all', '/efficiency/reports/all/p1/M12/01.md']) {
      assert.equal(isSpaRoute(p), true, p);
      const captured: CapturedResponse = { status: 0, headers: {}, body: '' };
      const { req, url } = makeReq(p);
      assert.equal(handleStaticAssetRoute(req, makeRes(captured), url, makeCtx()), true, p);
    }
    assert.equal(isSpaRoute('/efficiencyx'), false);
  });
});
