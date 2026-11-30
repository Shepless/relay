import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkArea, checkSources, codeRefs, latestFrom, parseSources, releaseFeed, reviewDays, verifiedDate, withVerified } from '../team/KnowledgeHealth';
import { createArea, readArea } from '../team/Knowledge';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: { ...process.env, GIT_AUTHOR_DATE: process.env.GD, GIT_COMMITTER_DATE: process.env.GD } }).toString();

suite('Knowledge health', () => {
  test('a host name with a port is an address, not a file that could be gone (tiktok\'s current-state.md)', () => {
    assert.deepStrictEqual(codeRefs('The API is at `host.docker.internal:8080`, api.example.com:443 and db.local:5432; its code is in src/api/server.ts and config.ts:12.').sort(),
      ['config.ts', 'src/api/server.ts']);
  });

  test('code references, verified dates and review periods are read', () => {
    assert.deepStrictEqual(codeRefs('Stencils render in `backend/scripts/render.py:240` and frontend/src/App.vue; see render.py:12 and https://x.com/a/b.ts.').sort(),
      ['backend/scripts/render.py', 'frontend/src/App.vue', 'render.py'].sort());
    assert.strictEqual(verifiedDate('---\ntitle: x\nverified: 2026-10-01\n---\nBody'), '2026-10-01');
    assert.strictEqual(verifiedDate('Body'), undefined);
    assert.strictEqual(withVerified('Body\n', '2026-11-16'), '---\nverified: 2026-11-16\n---\nBody\n');
    assert.strictEqual(withVerified('---\ntitle: x\nverified: 2026-10-01\n---\nBody\n', '2026-11-16'), '---\ntitle: x\nverified: 2026-11-16\n---\nBody\n');
    assert.deepStrictEqual([reviewDays('30d'), reviewDays('2w'), reviewDays('3m'), reviewDays('soon')], [30, 14, 90, undefined]);
  });

  test('a file the knowledge points to: gone, or changed after it was verified (git); old files; long notes', async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-health-'));
    execFileSync('git', ['init', '-q', root]);
    git(root, 'config', 'user.email', 't@t');
    git(root, 'config', 'user.name', 't');
    fs.mkdirSync(nodePath.join(root, 'src'));
    fs.writeFileSync(nodePath.join(root, 'src', 'render.py'), 'SAMPLES = 64\n');
    fs.writeFileSync(nodePath.join(root, 'src', 'steady.py'), 'x = 1\n');
    process.env.GD = '2026-10-10T12:00:00';
    git(root, 'add', '.'); git(root, 'commit', '-qm', 'one');
    fs.writeFileSync(nodePath.join(root, 'src', 'render.py'), 'SAMPLES = 32\n');
    process.env.GD = '2026-11-10T12:00:00';
    git(root, 'commit', '-qam', 'two');
    const area = createArea(nodePath.join(root, '.relay', 'knowledge'), 'Rendering', '', 'project', root);
    fs.writeFileSync(nodePath.join(area.dir, 'render.md'), '---\nverified: 2026-11-01\n---\n# Render\n\nSamples are set in `src/render.py`; steady in `src/steady.py`; old code in `src/gone.py`.\n');
    fs.writeFileSync(nodePath.join(area.dir, 'notes.md'), `# Notes\n${Array.from({ length: 22 }, (_, i) => `\n- 2026-11-0${(i % 9) + 1}: note ${i}`).join('')}\n`);
    const issues = await checkArea(readArea(area.dir, 'project', root), '10d', '2026-11-16');
    const kinds = issues.map(i => `${i.kind}:${i.ref ?? i.file}`).sort();
    assert.deepStrictEqual(kinds, ['age:render.md', 'changed-ref:src/render.py', 'missing-ref:src/gone.py', 'notes:notes.md']);
  });

  test('a source with a newer release than when it was read (GitHub, npm, PyPI, Hugging Face)', async () => {
    assert.strictEqual(releaseFeed('https://github.com/Lightricks/LTX-Video/tree/main')?.api, 'https://api.github.com/repos/Lightricks/LTX-Video/releases/latest');
    assert.strictEqual(releaseFeed('https://www.npmjs.com/package/@scope/pkg')?.api, 'https://registry.npmjs.org/@scope/pkg');
    assert.strictEqual(releaseFeed('https://pypi.org/project/torch/')?.api, 'https://pypi.org/pypi/torch/json');
    assert.strictEqual(releaseFeed('https://huggingface.co/Lightricks/LTX-2')?.api, 'https://huggingface.co/api/models/Lightricks/LTX-2');
    assert.strictEqual(releaseFeed('https://example.com/blog/post'), undefined);
    assert.deepStrictEqual(latestFrom('npm', { 'dist-tags': { latest: '2.1.0' }, time: { '2.1.0': '2026-11-12T00:00:00Z' } }), { version: '2.1.0', date: '2026-11-12' });
    assert.deepStrictEqual(parseSources('- [LTX repo](https://github.com/Lightricks/LTX-Video) (read 2026-10-01)\n- [Blog](https://example.com/x)'),
      [{ title: 'LTX repo', url: 'https://github.com/Lightricks/LTX-Video', read: '2026-10-01' }, { title: 'Blog', url: 'https://example.com/x', read: undefined }]);
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-sources-'));
    const area = createArea(nodePath.join(root, 'k'), 'LTX', '', 'project', root);
    fs.writeFileSync(nodePath.join(area.dir, 'sources.md'), '# Sources\n\n- [LTX repo](https://github.com/Lightricks/LTX-Video) (read 2026-10-01)\n- [Torch](https://pypi.org/project/torch/) (read 2026-11-15)\n');
    const fetcher = async (url: string) => (url.includes('github') ? { tag_name: 'v2.6.0', published_at: '2026-11-02T10:00:00Z' } : { info: { version: '3.0' }, releases: { '3.0': [{ upload_time: '2026-11-01T00:00:00' }] } });
    const issues = await checkSources(readArea(area.dir, 'project', root), fetcher);
    assert.deepStrictEqual(issues.map(i => i.text), ['LTX repo has a newer release (v2.6.0, 2026-11-02) since it was read (2026-10-01).']);
  });
});
