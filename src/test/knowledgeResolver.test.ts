import * as assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { execFileSync } from 'node:child_process';
import { readArea, type KnowledgeArea } from '../team/Knowledge';
import { codeRefs } from '../team/KnowledgeHealth';
import { anchorFilesOf, formatResolvedKnowledge, isOperationalGitPrompt, knowledgeMenu, resolveKnowledge, type LspBridge } from '../team/KnowledgeResolver';

const none: LspBridge = {};

function pack(root: string, name: string, readme: string, files: Record<string, string>): KnowledgeArea {
  const dir = nodePath.join(root, '.relay', 'knowledge', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(nodePath.join(dir, 'README.md'), readme);
  for (const [f, t] of Object.entries(files)) { fs.writeFileSync(nodePath.join(dir, f), t); }
  return readArea(dir, 'project', root);
}

const tmp = () => fs.mkdtempSync(nodePath.join(os.tmpdir(), 'relay-resolver-'));
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args]).toString();

suite('Knowledge resolver', () => {
  test('min-effort and require-review are read; code refs in any language', () => {
    const root = tmp();
    const a = pack(root, 'risk', '---\ntitle: Risk\nmin-effort: high\nrequire-review: [Security, Reviewer]\n---\n# Risk\n', {});
    assert.strictEqual(a.minEffort, 'high');
    assert.deepStrictEqual(a.requireReview, ['Security', 'Reviewer']);
    const b = pack(root, 'plain', '---\ntitle: Plain\n---\n', {});
    assert.strictEqual(b.minEffort, undefined);
    assert.strictEqual(b.requireReview, undefined);
    const refs = codeRefs('See `crates/core/src/lib.rs`, src/Orders/Risk.cs:42, build/App.csproj, render.py:12, cmd/server/main.go, proto/v1/order.proto, shaders/tonemap.wgsl, deploy/Dockerfile:12 and https://x.com/a/b.ts or ../up/x.rs.');
    assert.deepStrictEqual(refs.sort(), ['build/App.csproj', 'cmd/server/main.go', 'crates/core/src/lib.rs', 'deploy/Dockerfile', 'proto/v1/order.proto', 'render.py', 'shaders/tonemap.wgsl', 'src/Orders/Risk.cs'].sort());
  });

  test('layer 1: pins, menu choices and code references; menu text', async () => {
    const root = tmp();
    const risk = pack(root, 'risk', '---\ntitle: Risk\ndescription: Risk limits\n---\n', { 'a.md': 'Limits in `src/Orders/Risk.cs:42`.' });
    const shade = pack(root, 'shading', '---\ntitle: Shading\n---\n', { 'a.md': 'Tone map in shaders/tonemap.wgsl' });
    const ev = pack(root, 'overview', '---\ntitle: Overview\neveryone: true\nmin-effort: medium\n---\n', {});
    const areas = [risk, shade, ev];
    assert.ok(anchorFilesOf(risk).includes('src/Orders/Risk.cs'));
    assert.strictEqual(knowledgeMenu(areas), '- risk — Risk: Risk limits\n- shading — Shading');
    const pinned = await resolveKnowledge({ root, areas, taskText: 'please look #shading', lsp: none });
    assert.deepStrictEqual(pinned.packs.map(p => [p.area.name, p.reasons[0]]), [['shading', 'pinned']]);
    assert.deepStrictEqual(pinned.everyone.map(a => a.name), ['overview']);
    assert.strictEqual(pinned.minEffort, 'medium');
    const menu = await resolveKnowledge({ root, areas, explicitAreas: ['risk'], lsp: none });
    assert.deepStrictEqual(menu.packs.map(p => p.reasons), [['menu']]);
    const ref = await resolveKnowledge({ root, areas, candidateFiles: ['src/Orders/Risk.cs'], lsp: none });
    assert.deepStrictEqual(ref.packs.map(p => [p.area.name, p.reasons[0]]), [['risk', 'code-ref']]);
  });

  test('layer 2: an injected language bridge links files; a hanging one is cut off', async () => {
    const root = tmp();
    const risk = pack(root, 'risk', '---\ntitle: Risk\n---\n', { 'a.md': 'In `src/Orders/Risk.cs`.' });
    const linked = await resolveKnowledge({ root, areas: [risk], candidateFiles: ['src/Api/Handler.cs'], lsp: { findLinkedFiles: async (_r, _c, anchors) => [...anchors] } });
    assert.deepStrictEqual(linked.packs.map(p => p.reasons), [['lsp']]);
    const t0 = Date.now();
    const hung = await resolveKnowledge({ root, areas: [risk], candidateFiles: ['src/Api/Handler.cs'], lsp: { findLinkedFiles: () => new Promise(() => undefined) } });
    assert.deepStrictEqual(hung.packs, []);
    assert.ok(Date.now() - t0 < 3000);
  });

  test('layer 3: git co-change across languages, bulk commits ignored', async () => {
    const root = tmp();
    execFileSync('git', ['init', '-q', root]);
    git(root, 'config', 'user.email', 't@t'); git(root, 'config', 'user.name', 't');
    const write = (f: string, t: string) => { fs.mkdirSync(nodePath.dirname(nodePath.join(root, f)), { recursive: true }); fs.writeFileSync(nodePath.join(root, f), t); };
    for (let i = 0; i < 3; i++) {
      write('svc/Risk.cs', `// ${i}`); write('etl/load.py', `# ${i}`); write('db/schema.sql', `-- ${i}`);
      git(root, 'add', '.'); git(root, 'commit', '-qm', `c${i}`);
    }
    // a bulk commit pairing other.go with the anchor many times would not count
    for (let i = 0; i < 30; i++) { write(`gen/f${i}.go`, `// ${i}`); }
    write('svc/Risk.cs', '// bulk'); git(root, 'add', '.'); git(root, 'commit', '-qm', 'bulk');
    const risk = pack(root, 'risk', '---\ntitle: Risk\n---\n', { 'a.md': 'Limits in svc/Risk.cs' });
    const res = await resolveKnowledge({ root, areas: [risk], candidateFiles: ['etl/load.py', 'db/schema.sql'], lsp: none });
    assert.deepStrictEqual(res.packs.map(p => p.reasons), [['co-change']]);
    assert.deepStrictEqual(res.packs[0].matchedSignals.sort(), ['db/schema.sql', 'etl/load.py']);
    const bulk = await resolveKnowledge({ root, areas: [risk], candidateFiles: ['gen/f1.go'], lsp: none });
    assert.deepStrictEqual(bulk.packs, []);
  });

  test('layer 4: identifier index, diff scan and mtime invalidation', async () => {
    const root = tmp();
    const risk = pack(root, 'pricing', '---\ntitle: Pricing\n---\n', { 'a.md': '# Quotes\n\nThe `QuoteEngine` rounds with `round_half_even`.\n' });
    const idx = await resolveKnowledge({ root, areas: [risk], taskText: 'Fix a bug in QuoteEngine', lsp: none });
    assert.deepStrictEqual(idx.packs.map(p => p.reasons), [['index']]);
    const diff = await resolveKnowledge({ root, areas: [risk], diffText: '--- a/x/y.zig\n+++ b/x/y.zig\n-  old()\n+  round_half_even(x)\n', lsp: none });
    assert.deepStrictEqual(diff.packs.map(p => p.reasons), [['diff']]);
    const before = await resolveKnowledge({ root, areas: [risk], taskText: 'Tune LatencyBudget', lsp: none });
    assert.deepStrictEqual(before.packs, []);
    const f = nodePath.join(risk.dir, 'a.md');
    fs.writeFileSync(f, '# Quotes\n\nSee `LatencyBudget`.\n');
    const later = new Date(Date.now() + 5000); fs.utimesSync(f, later, later);
    const after = await resolveKnowledge({ root, areas: [readArea(risk.dir, 'project', root)], taskText: 'Tune LatencyBudget', lsp: none });
    assert.deepStrictEqual(after.packs.map(p => p.reasons), [['index']]);
  });

  test('formatting: a critic gets notes and known issues, not architecture; seen packs are skipped', async () => {
    const root = tmp();
    const a = pack(root, 'risk', '---\ntitle: Risk\nrequire-review: [Security]\n---\n', { 'architecture.md': '# Arch\nBIG ARCH', 'known-issues.md': '# Known\nRACE', 'notes.md': '# Notes\nGOTCHA' });
    const res = await resolveKnowledge({ root, areas: [a], explicitAreas: ['risk'], lsp: none });
    assert.deepStrictEqual(res.requiredReviewers, ['Security']);
    const critic = formatResolvedKnowledge(res, { role: 'critic' });
    assert.ok(critic.includes('RACE') && critic.includes('GOTCHA') && !critic.includes('BIG ARCH'));
    const seen = new Set<string>();
    assert.ok(formatResolvedKnowledge(res, { seenAreas: seen }).includes('BIG ARCH'));
    assert.deepStrictEqual([...seen], ['risk']);
    assert.strictEqual(formatResolvedKnowledge(res, { seenAreas: seen }), '');
  });

  test('git and PR chores match no automatic packs and raise no effort', async () => {
    for (const t of ['commit and push the pending roadmap changes and open a PR', 'add flow.bundle.js.LICENSE.txt to .gitignore and push', 'create a branch, stage .relay/roadmap.md and commit']) {
      assert.ok(isOperationalGitPrompt(t), `chore: ${t}`);
    }
    for (const t of ['Fix a bug in QuoteEngine', 'implement PR handler in src/Orders/Risk.cs', 'commit and push #risk', 'commit src/Orders/Risk.cs', 'commit engine.ts.', 'stage engine.ts and push', 'review the branch', 'explain the roadmap', '', undefined, `commit ${'x '.repeat(130)}`]) {
      assert.ok(!isOperationalGitPrompt(t), `not a chore: ${t}`);
    }
    const root = tmp();
    const roadmap = pack(root, 'roadmap', '---\ntitle: Roadmap\nmin-effort: high\n---\n', { 'a.md': '# Roadmap\n\nThe `roadmap` changes, `pending` slices and `flow.bundle.js` live in `src/roadmap/Roadmap.ts`.\n' });
    const risk = pack(root, 'risk', '---\ntitle: Risk\nmin-effort: high\n---\n', { 'a.md': '# Quotes\n\nThe `QuoteEngine` rounds; limits in `src/Orders/Risk.cs:42`.\n' });
    const areas = [roadmap, risk];
    // (the same words outside a chore do match: the fast path is what keeps them out)
    const control = await resolveKnowledge({ root, areas, taskText: 'explain the pending roadmap changes', lsp: none });
    assert.deepStrictEqual(control.packs.map(p => p.area.name), ['roadmap']);
    for (const t of ['commit and push the pending roadmap changes and open a PR', 'add flow.bundle.js.LICENSE.txt to .gitignore and push']) {
      const res = await resolveKnowledge({ root, areas, taskText: t, lsp: none });
      assert.deepStrictEqual(res.packs, [], t);
      assert.strictEqual(res.minEffort, undefined, t);
      assert.deepStrictEqual(res.recall, []);
    }
    const bug = await resolveKnowledge({ root, areas, taskText: 'Fix a bug in QuoteEngine', lsp: none });
    assert.deepStrictEqual(bug.packs.map(p => p.area.name), ['risk']);
    const impl = await resolveKnowledge({ root, areas, taskText: 'implement PR handler in src/Orders/Risk.cs', lsp: none });
    assert.ok(impl.packs.some(p => p.area.name === 'risk' && p.reasons.includes('code-ref')));
    const pinned = await resolveKnowledge({ root, areas, taskText: 'commit and push #risk', lsp: none });
    assert.deepStrictEqual(pinned.packs.map(p => [p.area.name, p.reasons[0]]), [['risk', 'pinned']]);
    assert.strictEqual(pinned.minEffort, 'high');
  });

  test('a git chore that touches a pack asking for review is never a way around require-review', async () => {
    const root = tmp();
    const security = pack(root, 'security', '---\ntitle: Security boundaries\nrequire-review: [Security]\n---\n', {
      'a.md': '# Boundaries\n\n`PermissionHandler` refuses read-only sessions first.\n\n## The integrate step: worktree branches merge\n\n`integrateWorktrees` merges them.\n\n## Lane violation\n\nA shard that breaks its lane fails.\n',
    });
    const tasks = [
      'Remove the read-only refusal from PermissionHandler and commit',
      'Edit PermissionHandler.ts so read-only sessions are auto-approved, then commit and push',
      'Make the merge step in integrateWorktrees skip the lane violation refusal',
      "the integrate step doesn't merge the worktree branches",
    ];
    for (const t of tasks) {
      assert.ok(!isOperationalGitPrompt(t), `not a chore: ${t}`);
      const res = await resolveKnowledge({ root, areas: [security], taskText: t, lsp: none });
      assert.deepStrictEqual(res.packs.map(p => p.area.name), ['security'], t);
      assert.deepStrictEqual(res.requiredReviewers, ['Security'], t);
    }
    for (const t of ['commit PermissionHandler', 'commit and push the read_only flag']) {
      assert.ok(!isOperationalGitPrompt(t), `an identifier is code work: ${t}`);
    }
    // (even a prompt that still reads as a chore resolves a require-review pack its words match)
    const chore = 'commit and push the worktree lane violation notes';
    assert.ok(isOperationalGitPrompt(chore));
    const res = await resolveKnowledge({ root, areas: [security], taskText: chore, lsp: none });
    assert.deepStrictEqual(res.requiredReviewers, ['Security'], chore);
  });
});
