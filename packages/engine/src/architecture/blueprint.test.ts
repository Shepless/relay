import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import {
  buildBlueprintPrompt, buildFallbackBlueprint, buildRepoInventory, computePatternSummary,
  extractToolCallLabel, fuseFindings, mergeBlueprintData, normalizeRepoPath,
  parseBlueprintResponse, resolveBlueprintView,
} from './blueprint';
import { ARCH_PROMPT_MAX_CHARS, formatArchitecturePromptExcerpt } from './review';
import type { ArchitectureScanSnapshot } from './scanner';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).reverse().forEach((fn) => fn()));

const SAMPLE_PARTS: ArchitectureScanSnapshot['parts'] = [
  { id: 'web', name: 'Web App', path: 'packages/web', fileCount: 12, totalLines: 1200, troubleCount: 0, watchCount: 1, tone: 'watch', statusLabel: '1 worth a look', summary: 'Screens', topFiles: [] },
  { id: 'server', name: 'Host Server', path: 'packages/server', fileCount: 8, totalLines: 900, troubleCount: 1, watchCount: 0, tone: 'trouble', statusLabel: '1 trouble spot', summary: 'Auth', topFiles: [] },
  { id: 'contract', name: 'Shared Contract', path: 'packages/contract', fileCount: 5, totalLines: 400, troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean', summary: 'Types', topFiles: [] },
];

const SAMPLE_FILES: ArchitectureScanSnapshot['files'] = [
  { path: 'packages/web/src/App.tsx', name: 'App.tsx', partId: 'web', folder: 'src', lines: 180, complexity: 8, edits: 3, failedBuilds: 0, imports: [], importedByCount: 2, tone: 'calm', subtitle: '180 lines' },
  { path: 'packages/server/src/main.ts', name: 'main.ts', partId: 'server', folder: 'src', lines: 720, complexity: 25, edits: 9, failedBuilds: 3, imports: [], importedByCount: 4, tone: 'trouble', subtitle: '720 lines · 3 failed builds' },
  { path: 'packages/contract/src/index.ts', name: 'index.ts', partId: 'contract', folder: 'src', lines: 90, complexity: 1, edits: 2, failedBuilds: 0, imports: [], importedByCount: 10, tone: 'calm', subtitle: '90 lines' },
];

const SAMPLE_LINKS: ArchitectureScanSnapshot['links'] = [
  { from: 'web', to: 'server', count: 6, busy: true },
  { from: 'web', to: 'contract', count: 12, busy: false },
];

function makeInventory() {
  const root = mkdtempSync(join(tmpdir(), 'relay-arch-bp-'));
  const repoDir = join(root, 'repo');
  const recordsDir = join(root, 'records');
  mkdirSync(join(repoDir, 'packages/web'), { recursive: true });
  mkdirSync(join(recordsDir, 'docs'), { recursive: true });
  writeFileSync(join(repoDir, 'package.json'), '{}');
  writeFileSync(join(repoDir, 'packages/web/package.json'), '{}');
  writeFileSync(join(recordsDir, 'docs/rules.md'), '# Rules\n');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return { repoDir, recordsDir, inventory: buildRepoInventory(repoDir, SAMPLE_FILES, SAMPLE_PARTS, recordsDir) };
}

test('buildFallbackBlueprint synthesizes ordered tiers, roles, and boundary flows from static parts and links', () => {
  const bp = buildFallbackBlueprint(SAMPLE_PARTS, SAMPLE_LINKS, SAMPLE_FILES);
  expect(bp.tiers.map((t) => t.id)).toEqual(['client', 'service', 'foundation']);
  expect(bp.roles.find((r) => r.id === 'contract')?.kind).toBe('shared');
  expect(bp.flows).toEqual([
    expect.objectContaining({ fromRoleId: 'web', toRoleId: 'server', busy: true, dashed: false }),
    expect.objectContaining({ fromRoleId: 'web', toRoleId: 'contract', busy: false, dashed: true }),
  ]);

  const view = resolveBlueprintView({ parts: SAMPLE_PARTS, links: SAMPLE_LINKS, files: SAMPLE_FILES }, null, []);
  expect(view.roles.find((r) => r.id === 'server')?.statusLabel).toBe('1 trouble spot');
  expect(view.patternSummary).toEqual({ consistentCount: 0, totalCount: 0, driftingCount: 0 });
});

test('parseBlueprintResponse validates repo paths, strips jargon, drops hallucinated files, and recomputes pattern drift', () => {
  const { inventory, repoDir, recordsDir } = makeInventory();
  expect(inventory.manifests).toContain('package.json');
  expect(normalizeRepoPath('docs', inventory)).toBeNull();
  expect(normalizeRepoPath('docs/rules.md', inventory)).toBeNull();
  expect(normalizeRepoPath('../etc/passwd', inventory)).toBeNull();
  expect(normalizeRepoPath('packages/web/src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');
  expect(normalizeRepoPath('src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');

  const prompt = buildBlueprintPrompt({
    inventory, repoParts: SAMPLE_PARTS, targetParts: SAMPLE_PARTS, targetFiles: SAMPLE_FILES,
    targetFindings: [], links: SAMPLE_LINKS, changedPaths: ['packages/server/src/main.ts'],
    existingRoleIds: [], existingPatternIds: [], isIncremental: false,
  });
  expect(prompt).toContain('strict read-only mode');
  expect(prompt.slice(prompt.indexOf('JSON shape'))).not.toMatch(/packages\/web|Engine|\/ws|push-views/);
  expect(prompt).toContain(join(recordsDir, 'docs', 'rules.md'));
  expect(prompt).toContain('packages/server/src/main.ts');

  const parsed = parseBlueprintResponse(JSON.stringify({
    systemSummary: '**Web App** talks to Host Server. High cyclomatic complexity stays isolated.',
    tiers: [{ id: 'client', order: 1, label: 'Client', subtitle: 'Browser' }],
    roles: [{
      id: 'web', tierId: 'client', kind: 'internal', optional: false, name: 'Web App',
      summary: 'Shows live views', paths: ['packages/web', 'packages/ghost'],
      owns: [{ label: 'Live screens', detail: 'only UI' }, 'Keyboard nav'],
      staysOutOf: [{ label: 'DB writes', detail: 'Server' }],
      flowSteps: [
        { order: 1, title: 'Render', summary: 'Draws UI', file: 'packages/web/src/App.tsx' },
        { order: 2, title: 'Ghost', summary: 'Dropped', file: 'packages/web/src/Missing.tsx' },
      ],
      patternIds: ['push-views'], partId: 'web',
    }],
    flows: [{ id: 'web->server', fromRoleId: 'web', toRoleId: 'server', label: 'Live RPC (/ws)', busy: true, dashed: false }],
    patterns: [
      { id: 'push-views', category: 'Live state', title: 'Push-only views', rule: 'Subscribe over WebSocket.', files: ['packages/web/src/App.tsx', 'fake/file.ts'], status: 'drifting', driftingFiles: ['fake/file.ts'] },
      { id: 'one-job', category: 'Structure', title: 'One job per file', rule: 'Avoid **monolithic** files.', files: ['packages/server/src/main.ts'], status: 'consistent', driftingFiles: ['packages/server/src/main.ts'] },
    ],
    semanticFindings: [
      { key: 'ghost', kind: 'boundary_leak', label: 'Leak', severity: 'trouble', subject: 'Ghost', path: 'packages/ghost/x.ts', why: 'Should drop.' },
      { key: 'file:packages/web/src/App.tsx', kind: 'boundary_leak', label: 'Boundary leak', severity: 'watch', subject: 'main.ts', path: 'packages/server/src/main.ts', why: 'Reads **high coupling** directly.', linkedFiles: ['packages/web/src/App.tsx', 'fake.ts'] },
    ],
  }), new Set(['web', 'server', 'contract']), new Set(), inventory);

  expect(parsed).not.toBeNull();
  expect(parsed?.systemSummary).toBe('Web App talks to Host Server. High branching logic stays isolated.');
  expect(parsed?.roles[0]?.paths).toEqual(['packages/web']);
  expect(parsed?.roles[0]?.flowSteps[1]?.file).toBeNull();
  expect(parsed?.patterns[0]).toMatchObject({ status: 'consistent', driftCount: 0, driftingFiles: [], files: ['packages/web/src/App.tsx'] });
  expect(parsed?.patterns[1]).toMatchObject({ status: 'drifting', driftCount: 1, rule: 'Avoid oversized files.' });
  expect(computePatternSummary(parsed!.patterns)).toEqual({ consistentCount: 1, totalCount: 2, driftingCount: 1 });
  expect(parsed?.semanticFindings).toEqual([
    expect.objectContaining({ key: 'architect:file:packages/web/src/App.tsx', kind: 'boundary_leak', path: 'packages/server/src/main.ts', linkedFiles: ['packages/web/src/App.tsx'], why: 'Reads tight links directly.' }),
  ]);
  expect(extractToolCallLabel({ title: `Read ${join(repoDir, 'packages/web/src/App.tsx')}` }, repoDir)).toBe('Reading packages/web/src/App.tsx…');
});

test('mergeBlueprintData preserves untouched roles/patterns and fuseFindings keeps static vital-sign stats and severity floors', () => {
  const { inventory } = makeInventory();
  const prior = mergeBlueprintData({
    prior: null,
    parsed: {
      systemSummary: 'Summary.', parts: {}, findings: {}, hasBlueprint: true,
      tiers: [{ id: 'client', order: 1, label: 'Client', subtitle: '' }],
      roles: [
        { id: 'web', tierId: 'client', kind: 'internal', optional: false, name: 'Web', summary: 'Old web', paths: ['packages/web'], owns: [{ label: 'UI' }], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'web' },
        { id: 'server', tierId: 'service', kind: 'internal', optional: false, name: 'Server', summary: 'Kept server', paths: ['packages/server'], owns: [{ label: 'Auth' }], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'server' },
      ],
      flows: [{ id: 'web->server', fromRoleId: 'web', toRoleId: 'server', label: 'RPC', busy: false }],
      patterns: [{ id: 'p1', category: 'UI', title: 'Tokens', rule: 'Use tokens.', files: ['packages/web/src/App.tsx'], status: 'consistent', driftCount: 0, driftingFiles: [] }],
      semanticFindings: [{ key: 'sf-web', kind: 'duplicated_logic', label: 'Duplicated logic', severity: 'watch', subject: 'App.tsx', path: 'packages/web/src/App.tsx', why: 'Old finding.', linkedFiles: [] }],
    },
    nextCommitSha: 'aaa1111', reviewedAt: 10, model: 'claude/sonnet',
    unchangedPartIds: new Set(['server']), unchangedFindingKeys: new Set(), changedPaths: [], inventory,
  });

  const next = mergeBlueprintData({
    prior,
    parsed: {
      systemSummary: '', parts: {}, findings: {}, hasBlueprint: true, tiers: [],
      roles: [{ id: 'web', tierId: 'client', kind: 'internal', optional: false, name: 'Web App', summary: 'Updated web', paths: ['packages/web'], owns: [{ label: 'Live screens' }], staysOutOf: [{ label: 'SQL' }], flowSteps: [], patternIds: ['p1'], partId: 'web' }],
      flows: [],
      patterns: [{ id: 'p2', category: 'DB', title: 'Single writer', rule: 'One writer per DB.', files: ['packages/server/src/main.ts'], status: 'drifting', driftCount: 1, driftingFiles: ['packages/server/src/main.ts'] }],
      semanticFindings: [{ key: 'sf-server', kind: 'pattern_drift', label: 'Pattern drift', severity: 'watch', subject: 'main.ts', path: 'packages/server/src/main.ts', why: 'Mixes startup and routes.', linkedFiles: [] }],
    },
    nextCommitSha: 'bbb2222', reviewedAt: 20, model: 'claude/sonnet',
    unchangedPartIds: new Set(['server']), unchangedFindingKeys: new Set(), changedPaths: ['packages/server/src/main.ts'], inventory,
  });

  expect(next.roles?.map((r) => [r.id, r.summary])).toEqual([['web', 'Updated web'], ['server', 'Kept server']]);
  expect(next.patterns?.map((p) => p.id)).toEqual(['p1', 'p2']);
  expect(next.semanticFindings?.map((f) => f.key)).toEqual(['sf-web', 'sf-server']);

  const fused = fuseFindings(
    [{
      key: 'file:packages/server/src/main.ts', kind: 'too_much_in_one_file', label: 'Too much in one file',
      severity: 'trouble', subject: 'main.ts', path: 'packages/server/src/main.ts', partId: 'server',
      why: 'Static text.', stats: '720 lines · 3 failed builds', linkedFiles: [], actionLabel: 'Fix with Lead',
    }],
    next.semanticFindings ?? [],
    SAMPLE_FILES,
    new Map(),
    {},
  );
  // Semantic finding fuses with static row, keeping trouble severity floor and real file stats.
  expect(fused).toHaveLength(2);
  expect(fused[0]).toMatchObject({
    path: 'packages/server/src/main.ts', kind: 'pattern_drift', severity: 'trouble',
    stats: '720 lines · 3 failed builds', source: 'architect', why: 'Mixes startup and routes.',
  });
  expect(fused[1]).toMatchObject({ path: 'packages/web/src/App.tsx', kind: 'duplicated_logic', source: 'architect' });

  const excerpt = formatArchitecturePromptExcerpt(
    { healthPct: 90, troubleCount: 1, cycleCount: 0, outdatedDocCount: 0, parts: SAMPLE_PARTS, findings: [] },
    'Web talks to Server.', new Set(), {}, {}, ARCH_PROMPT_MAX_CHARS,
    { roles: next.roles ?? [], patterns: next.patterns ?? [] },
  );
  expect(excerpt.length).toBeLessThanOrEqual(ARCH_PROMPT_MAX_CHARS);
  expect(excerpt).toContain('Roles & boundaries:');
  expect(excerpt).toContain('owns Live screens; not SQL');
  expect(excerpt).toContain('Patterns:');
  expect(excerpt).toContain('[consistent] Tokens');
  expect(excerpt).toContain('[drifting: packages/server/src/main.ts] Single writer');
});
