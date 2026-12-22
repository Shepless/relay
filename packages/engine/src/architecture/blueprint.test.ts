import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RpcOutput } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import {
  buildBlueprintPrompt, buildFallbackBlueprint, buildRepoInventory, computePatternSummary,
  extractToolCallLabel, fuseFindings, mergeBlueprintData, normalizeRepoPath,
  parseBlueprintResponse, resolveBlueprintView,
} from './blueprint';
import { boundViewSize } from './review';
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

test('buildFallbackBlueprint synthesizes ordered tiers, roles, and verified boundary flows from static parts and links', () => {
  const bp = buildFallbackBlueprint(SAMPLE_PARTS, SAMPLE_LINKS);
  // No ownership or process is guessed from folders: those come only from the AI Architect.
  expect(bp.roles.flatMap((r) => [...r.owns, ...r.flowSteps])).toEqual([]);
  expect(bp.tiers.map((t) => t.id)).toEqual(['client', 'service', 'foundation']);
  expect(bp.roles.find((r) => r.id === 'contract')?.kind).toBe('shared');
  expect(bp.flows).toEqual([
    expect.objectContaining({ fromRoleId: 'web', toRoleId: 'server', busy: true, dashed: false, verified: true, count: 6 }),
    expect.objectContaining({ fromRoleId: 'web', toRoleId: 'contract', busy: false, dashed: true, verified: true, count: 12 }),
  ]);

  const view = resolveBlueprintView({ parts: SAMPLE_PARTS, links: SAMPLE_LINKS }, null, []);
  expect(view.roles.find((r) => r.id === 'server')?.statusLabel).toBe('1 trouble spot');
  expect(view.patternSummary).toEqual({ consistentCount: 0, totalCount: 0, driftingCount: 0 });
});

test('buildBlueprintPrompt is domain-neutral, scales convention count for small repos, and includes compact prior context', () => {
  const { inventory, recordsDir } = makeInventory();
  const prompt = buildBlueprintPrompt({
    inventory, repoParts: SAMPLE_PARTS, targetParts: SAMPLE_PARTS, targetFiles: SAMPLE_FILES,
    targetFindings: [], links: SAMPLE_LINKS, changedPaths: ['packages/server/src/main.ts'],
    isIncremental: true,
    priorReview: {
      reviewCommitId: 'aaa1111', reviewedAt: 1, model: 'claude/sonnet', systemSummary: 'Prior summary.', parts: {}, findings: {},
      roles: [{ id: 'ui-role', tierId: 'ui', kind: 'internal', optional: false, name: 'UI', summary: 'Views', paths: ['packages/web'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'web' }],
      patterns: [{ id: 'p-old', category: 'Style', title: 'Single client', rule: 'Use one client.', files: [], status: 'drifting', driftCount: 1, driftingFiles: ['packages/server/src/main.ts'] }],
    },
  });
  expect(prompt).toContain('strict read-only mode');
  expect(prompt).toContain('atomically replaces prior lists');
  expect(prompt).toContain('role id="ui-role" name="UI"');
  expect(prompt).toContain('pattern id="p-old" title="Single client" status="drifting"');
  expect(prompt.slice(prompt.indexOf('JSON shape'))).not.toMatch(/packages\/web|Engine|\/ws|push-views|Host Server/);
  expect(prompt).toContain(join(recordsDir, 'docs', 'rules.md'));

  const smallPrompt = buildBlueprintPrompt({
    inventory, repoParts: [{ ...SAMPLE_PARTS[0]!, fileCount: 12 }], targetParts: [], targetFiles: SAMPLE_FILES,
    targetFindings: [], links: [], changedPaths: [], isIncremental: false,
  });
  expect(smallPrompt).toContain('0-3 discovered conventions');
});

test('parseBlueprintResponse validates paths, keeps unresolved drift as drifting, and sorts trouble findings ahead of watch before capping', () => {
  const { inventory, repoDir } = makeInventory();
  expect(inventory.manifests).toContain('package.json');
  expect(normalizeRepoPath('docs', inventory)).toBeNull();
  expect(normalizeRepoPath('docs/rules.md', inventory)).toBeNull();
  expect(normalizeRepoPath('../etc/passwd', inventory)).toBeNull();
  expect(normalizeRepoPath('packages/web/src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');
  expect(normalizeRepoPath('src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');

  const watchFindings = Array.from({ length: 22 }, (_, i) => ({
    key: `w-${i}`, kind: 'pattern_drift', label: 'Drift', severity: 'watch', subject: 'App.tsx',
    path: 'packages/web/src/App.tsx', why: `Watch item ${i}.`, linkedFiles: [],
  }));
  const troubleFinding = {
    key: 't-critical', kind: 'boundary_leak', label: 'Boundary leak', severity: 'trouble', subject: 'main.ts',
    path: 'packages/server/src/main.ts', why: 'Reads **high coupling** directly.', linkedFiles: ['packages/web/src/App.tsx', 'fake.ts'],
  };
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
      patternIds: ['p-drift'], partId: 'web',
    }],
    flows: [{ id: 'web->server', fromRoleId: 'web', toRoleId: 'server', label: 'Calls server', busy: true, dashed: false }],
    patterns: [
      { id: 'p-drift', category: 'Live state', title: 'Unresolved drift', rule: 'Keep one client.', files: ['packages/web/src/App.tsx', 'fake/file.ts'], status: 'drifting', driftingFiles: ['fake/file.ts'] },
      { id: 'p-dropped', category: 'Ghost', title: 'Dropped ghost pattern', rule: 'None.', files: ['missing.ts'], status: 'drifting', driftingFiles: ['missing-drift.ts'] },
      { id: 'one-job', category: 'Structure', title: 'One job per file', rule: 'Avoid **monolithic** files.', files: ['packages/server/src/main.ts'], status: 'consistent', driftingFiles: ['packages/server/src/main.ts'] },
    ],
    semanticFindings: [
      { key: 'ghost', kind: 'boundary_leak', label: 'Leak', severity: 'trouble', subject: 'Ghost', path: 'packages/ghost/x.ts', why: 'Should drop.' },
      ...watchFindings,
      troubleFinding,
    ],
  }), new Set(['web', 'server', 'contract']), new Set(), inventory);

  expect(parsed).not.toBeNull();
  expect(parsed?.systemSummary).toBe('Web App talks to Host Server. High branching logic stays isolated.');
  expect(parsed?.roles[0]?.paths).toEqual(['packages/web']);
  expect(parsed?.roles[0]?.flowSteps[1]?.file).toBeNull();
  // Unresolved drift path NEVER flips a pattern to 'consistent'; ghost-only pattern is dropped.
  expect(parsed?.patterns).toHaveLength(2);
  expect(parsed?.patterns[0]).toMatchObject({ id: 'p-drift', status: 'drifting', driftCount: 0, driftingFiles: [], files: ['packages/web/src/App.tsx'] });
  expect(parsed?.patterns[1]).toMatchObject({ id: 'one-job', status: 'drifting', driftCount: 1, rule: 'Avoid oversized files.' });
  expect(computePatternSummary(parsed!.patterns)).toEqual({ consistentCount: 0, totalCount: 2, driftingCount: 2 });
  // Trouble finding listed AFTER 22 watch findings still wins position 0 when capped at 20.
  expect(parsed?.semanticFindings).toHaveLength(20);
  expect(parsed?.semanticFindings[0]).toMatchObject({
    key: 'architect:t-critical', severity: 'trouble', path: 'packages/server/src/main.ts',
    linkedFiles: ['packages/web/src/App.tsx'], why: 'Reads tight links directly.',
  });
  expect(extractToolCallLabel({ title: `Read ${join(repoDir, 'packages/web/src/App.tsx')}` }, repoDir)).toBe('Reading packages/web/src/App.tsx…');
});

test('mergeBlueprintData atomically replaces tiers/roles/flows/patterns/semanticFindings and verifies flows against scanned links', () => {
  const prior = mergeBlueprintData({
    prior: null,
    parsed: {
      systemSummary: 'Old summary.', parts: {}, findings: {},
      tiers: [{ id: 'old-tier', order: 1, label: 'Old Tier', subtitle: '' }],
      roles: [
        { id: 'old-web', tierId: 'old-tier', kind: 'internal', optional: false, name: 'Old Web', summary: 'Old web', paths: ['packages/web'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'web' },
        { id: 'stale-role', tierId: 'old-tier', kind: 'internal', optional: false, name: 'Stale', summary: 'Should disappear', paths: [], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: null },
      ],
      flows: [{ id: 'old-flow', fromRoleId: 'old-web', toRoleId: 'stale-role', label: 'Old', busy: false }],
      patterns: [{ id: 'p-stale', category: 'UI', title: 'Stale', rule: 'Old.', files: [], status: 'consistent', driftCount: 0, driftingFiles: [] }],
      semanticFindings: [{ key: 'sf-stale', kind: 'duplicated_logic', label: 'Dup', severity: 'watch', subject: 'App.tsx', path: 'packages/web/src/App.tsx', why: 'Old.', linkedFiles: [] }],
    },
    nextCommitSha: 'aaa1111', reviewedAt: 10, model: 'claude/sonnet',
    unchangedPartIds: new Set(), unchangedFindingKeys: new Set(), links: SAMPLE_LINKS,
  });

  const next = mergeBlueprintData({
    prior,
    parsed: {
      systemSummary: 'New summary.', parts: {}, findings: {},
      tiers: [{ id: 'ui', order: 1, label: 'UI', subtitle: '' }, { id: 'svc', order: 2, label: 'Service', subtitle: '' }],
      roles: [
        { id: 'new-web', tierId: 'ui', kind: 'internal', optional: false, name: 'Web', summary: 'Renamed web', paths: ['packages/web'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'web' },
        { id: 'new-srv', tierId: 'svc', kind: 'internal', optional: false, name: 'Server', summary: 'Server', paths: ['packages/server'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'server' },
      ],
      flows: [
        { id: 'new-web->new-srv', fromRoleId: 'new-web', toRoleId: 'new-srv', label: 'Verified link', busy: false },
        { id: 'new-srv->new-web', fromRoleId: 'new-srv', toRoleId: 'new-web', label: 'Unverified link', busy: false },
      ],
      patterns: [{ id: 'p-new', category: 'DB', title: 'Single writer', rule: 'One writer per DB.', files: ['packages/server/src/main.ts'], status: 'drifting', driftCount: 1, driftingFiles: ['packages/server/src/main.ts'] }],
      semanticFindings: [{ key: 'sf-server', kind: 'pattern_drift', label: 'Pattern drift', severity: 'watch', subject: 'main.ts', path: 'packages/server/src/main.ts', why: 'Mixes startup and routes.', linkedFiles: [] }],
    },
    nextCommitSha: 'bbb2222', reviewedAt: 20, model: 'claude/sonnet',
    unchangedPartIds: new Set(), unchangedFindingKeys: new Set(), links: SAMPLE_LINKS,
  });

  // Renamed/deleted roles, tiers, patterns, flows, and findings are completely gone (zero accumulation).
  expect(next.tiers?.map((t) => t.id)).toEqual(['ui', 'svc']);
  expect(next.roles?.map((r) => r.id)).toEqual(['new-web', 'new-srv']);
  expect(next.patterns?.map((p) => p.id)).toEqual(['p-new']);
  expect(next.semanticFindings?.map((f) => f.key)).toEqual(['sf-server']);
  expect(next.flows).toEqual([
    expect.objectContaining({ id: 'new-web->new-srv', verified: true, count: 6 }),
    expect.objectContaining({ id: 'new-srv->new-web', verified: false }),
  ]);

  const fused = fuseFindings(
    [{
      key: 'file:packages/server/src/main.ts', kind: 'too_much_in_one_file', label: 'Too much in one file',
      severity: 'trouble', subject: 'main.ts', path: 'packages/server/src/main.ts', partId: 'server',
      why: 'Static text.', stats: '720 lines · 3 failed builds', linkedFiles: [], actionLabel: 'Fix with Lead',
    }],
    next.semanticFindings ?? [], SAMPLE_FILES, new Map(), {},
  );
  expect(fused).toHaveLength(1);
  expect(fused[0]).toMatchObject({
    path: 'packages/server/src/main.ts', kind: 'pattern_drift', severity: 'trouble',
    stats: '720 lines · 3 failed builds', source: 'architect', why: 'Mixes startup and routes.',
  });
});

test('fusion keeps the scan order of equally severe findings instead of sorting them by name', () => {
  const found = (name: string, severity: 'trouble' | 'watch'): ArchitectureScanSnapshot['findings'][number] => ({
    key: `file:${name}`, kind: 'hard_to_change_safely', label: 'Repeated repair history', severity, subject: name, path: name,
    partId: 'server', why: 'Static text.', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead',
  });
  const fused = fuseFindings([found('zebra.ts', 'trouble'), found('alpha.ts', 'trouble'), found('mid.ts', 'watch')], [], [], new Map(), {});
  expect(fused.map((finding) => finding.subject)).toEqual(['zebra.ts', 'alpha.ts', 'mid.ts']);
});

test.each([2_000, 4_000])('both response limits keep open fixes ahead of kept trouble spots (%i bytes per note)', (size) => {
  const findings: RpcOutput<'architecture.get'>['findings'] = Array.from({ length: 42 }, (_, i) => ({
    key: `file:${i}`, kind: 'hard_to_change_safely', label: 'Repeated repair history',
    severity: i < 41 ? 'trouble' : 'watch', subject: `${i}.ts`, path: `${i}.ts`, partId: 'server',
    why: 'Static text.', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: i < 41, note: 'x'.repeat(size),
  }));
  const view = boundViewSize({
    enabled: true, hasSnapshot: true, commitSha: null, reviewCommitId: null, historyUnavailable: false, hasBuildHistory: true,
    truncated: false, windowDays: 30, scannedAt: 1, fileCount: 42, healthPct: 0, watchPct: 2, troublePct: 98, troubleCount: 41,
    watchCount: 1, cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0,
    changedPathsSinceReview: [], systemSummary: null, review: null, parts: SAMPLE_PARTS, links: SAMPLE_LINKS,
    coChangeGroups: [], findings, history: [], checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
  });
  expect(view.truncated).toBe(true);
  expect(view.findings[0]?.key).toBe('file:41');
});
