import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWNER_VOICE_RULE, type RpcOutput } from '@relay-v3/contract';
import { afterEach, expect, test } from 'vitest';
import {
  buildBlueprintPrompt, buildCheckingSteps, buildFallbackBlueprint, buildRepoInventory, countOpenAreas,
  extractToolCallTarget, foldAiFindings, fuseFindings, mergeBlueprintData, normalizeRepoPath,
  parseBlueprintResponse, resolveBlueprintView,
} from './blueprint';
import { boundViewSize, compactPartsView } from './review';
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

  // Health counts the findings on the part, whatever the scan's own part totals say.
  const finding = { kind: 'fragile', label: 'Fragile', severity: 'trouble', subject: 'main.ts', path: 'packages/server/src/main.ts', partId: 'server', why: '', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, keptNote: null, source: 'architect' } as const;
  const view = resolveBlueprintView({ parts: SAMPLE_PARTS, links: SAMPLE_LINKS, files: SAMPLE_FILES }, null, [{ ...finding, key: 'a', linkedFiles: [] }]);
  expect(view.roles.find((r) => r.id === 'server')).toMatchObject({ troubleCount: 1, watchCount: 0, tone: 'trouble', statusLabel: 'High priority: 1' });
  expect(view.roles.find((r) => r.id === 'web')).toMatchObject({ watchCount: 0, tone: 'calm', statusLabel: 'Clean' });
  expect(view.patternSummary).toEqual({ goodCount: 0, rethinkCount: 0, mixedCount: 0, totalCount: 0 });
});

test('the map carries counted sub-modules, linked patterns, typed flows and the worst finding tone', () => {
  const { inventory } = makeInventory();
  const folders = [
    { partId: 'web', name: '.', path: 'packages/web', fileCount: 2 },
    { partId: 'web', name: 'src', path: 'packages/web/src', fileCount: 10 },
  ];
  const stored = { parts: SAMPLE_PARTS, links: SAMPLE_LINKS, files: SAMPLE_FILES, folders };
  const pattern = { id: 'screens', category: 'UI', title: 'Screens', rule: '', files: ['packages/web/src/App.tsx'], status: 'good' as const, driftCount: 0, driftingFiles: [] };
  const base = { reviewCommitId: null, reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, patterns: [pattern] };
  const watch = { key: 'w', kind: 'fragile', label: 'Fragile', severity: 'watch', subject: 'App.tsx', path: 'packages/web/src/App.tsx', partId: 'web', why: '', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false } as const;

  const fallback = resolveBlueprintView(stored, base, [{ ...watch, linkedFiles: [] }]);
  expect(fallback.roles.find((r) => r.id === 'web')).toMatchObject({
    tone: 'watch', patternIds: ['screens'], subModules: [{ name: 'src', path: 'packages/web/src', fileCount: 10 }],
  });
  expect(fallback.roles.find((r) => r.id === 'server')).toMatchObject({ patternIds: [], subModules: [] });
  expect(fallback.flows.map((f) => [f.kind, f.verified])).toEqual([['import', true], ['import', true]]);

  const map = parseBlueprintResponse(JSON.stringify({
    roles: [
      { id: 'web', partId: 'web', name: 'Web', paths: ['packages/web'], subModules: [
        { name: 'App shell', path: 'packages/web/src/App.tsx', summary: 'Starts the screens', fileCount: 99 },
        { name: 'Ghost', path: 'packages/web/ghost' },
      ] },
      { id: 'server', partId: 'server', name: 'Server' },
      { id: 'server-auth', partId: 'server', name: 'Sign-in' },
      { id: 'vendor', kind: 'external', name: 'Payment vendor' },
    ],
    flows: [
      { fromRoleId: 'web', toRoleId: 'server', label: 'Imports', kind: 'import' },
      { fromRoleId: 'server', toRoleId: 'web', label: 'Pushes live updates', kind: 'runtime' },
      { fromRoleId: 'server', toRoleId: 'web', id: 'claimed', label: 'Claims an import', kind: 'import' },
      { fromRoleId: 'server', toRoleId: 'vendor', label: 'Uses the vendor kit', kind: 'import' },
      { fromRoleId: 'server', toRoleId: 'server-auth', label: 'Checks sign-in', kind: 'import' },
    ],
  }), new Set(['web', 'server']), new Set(), inventory)!;
  const view = resolveBlueprintView(stored, { ...base, roles: map.roles, flows: map.flows }, []);
  expect(view.roles[0]?.subModules).toEqual([{ name: 'App shell', path: 'packages/web/src/App.tsx', fileCount: 1, summary: 'Starts the screens' }]);
  expect(view.flows.map((f) => [f.kind, f.verified])).toEqual([
    ['import', true], ['runtime', true], ['import', false],
    // Outside the repo is a runtime boundary; within one part no link is ever scanned, so its absence proves nothing.
    ['runtime', true], ['import', true],
  ]);
});

test('design findings are counted apart and never lower health or a part tone, while bugs do', () => {
  const stored = { files: SAMPLE_FILES, troubleCount: 0, watchCount: 0, healthPct: 100, watchPct: 0, troublePct: 0 };
  const parts = SAMPLE_PARTS.map((part) => ({ ...part, troubleCount: 0, watchCount: 0, tone: 'calm' as const, statusLabel: 'Clean' }));
  const bug = { key: 'b', kind: 'fragile', label: 'Fragile', severity: 'trouble', subject: 'main.ts', path: 'packages/server/src/main.ts', partId: 'server', why: '', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, source: 'architect' } as const;
  const design = { ...bug, key: 's', kind: 'built_twice', path: 'packages/web/src/App.tsx', partId: 'web' } as const;
  const judged = { ...design, key: 'j', kind: 'poor_approach', severity: 'watch', area: 'structure' } as const;
  expect(foldAiFindings(stored, parts, [design, judged])).toEqual({ troubleCount: 0, watchCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, parts });
  expect(foldAiFindings(stored, parts, [bug, design, judged])).toEqual(foldAiFindings(stored, parts, [bug]));
  expect(foldAiFindings(stored, parts, [bug]).healthPct).toBe(67);
  expect(resolveBlueprintView({ parts, links: SAMPLE_LINKS, files: SAMPLE_FILES }, null, [design]).roles.find((r) => r.id === 'web')?.tone).toBe('calm');
  expect(countOpenAreas([bug, design, judged, { ...design, key: 'kept', keptAsIs: true }])).toEqual({ bugCount: 1, structureCount: 2 });
});

test('a part leaves the patterns and findings of a part nested inside it to that part', () => {
  const part = (id: string) => ({ ...SAMPLE_PARTS[2]!, id, path: id });
  const pattern = { id: 'sign-in', category: 'Security', title: 'Sign-in', rule: '', files: ['src/auth/token.ts'], status: 'good' as const, driftCount: 0, driftingFiles: [] };
  const finding = { key: 'f', kind: 'fragile' as const, label: 'Fragile', severity: 'trouble' as const, subject: 'token.ts', path: 'src/auth/token.ts', partId: 'src/auth', why: '', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead' as const, keptAsIs: false };
  const review = { reviewCommitId: null, reviewedAt: 1, model: null, systemSummary: '', parts: {}, findings: {}, patterns: [pattern] };
  const view = resolveBlueprintView({ parts: [part('src'), part('src/auth')], links: [], files: [] }, review, [finding]);
  expect(view.roles.map((r) => [r.id, r.patternIds, r.tone])).toEqual([['src', [], 'calm'], ['src/auth', ['sign-in'], 'trouble']]);
});

test('folders sharing a name inside one part add up their exact counts', () => {
  const file = (path: string) => ({ ...SAMPLE_FILES[0]!, path, folder: 'test' });
  const [web] = compactPartsView([SAMPLE_PARTS[0]!], [file('packages/web/src/test/a.ts'), file('packages/web/test/b.ts')], null, [
    { partId: 'web', name: 'test', path: 'packages/web/src/test', fileCount: 5 },
    { partId: 'web', name: 'test', path: 'packages/web/test', fileCount: 1 },
  ]);
  expect(web?.folderSummaries?.map((f) => [f.folder, f.fileCount])).toEqual([['test/', 6]]);
});

test('buildBlueprintPrompt is domain-neutral, only draws the map, and includes compact prior context', () => {
  const { inventory, recordsDir } = makeInventory();
  const prompt = buildBlueprintPrompt({
    inventory, repoParts: SAMPLE_PARTS, targetParts: SAMPLE_PARTS, targetFiles: SAMPLE_FILES,
    targetFindings: [], links: SAMPLE_LINKS, changedPaths: ['packages/server/src/main.ts'],
    isIncremental: true,
    priorReview: {
      reviewCommitId: 'aaa1111', reviewedAt: 1, model: 'claude/sonnet', systemSummary: 'Prior summary.', parts: {}, findings: {},
      roles: [{ id: 'ui-role', tierId: 'ui', kind: 'internal', optional: false, name: 'UI', summary: 'Views', paths: ['packages/web'], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId: 'web' }],
    },
  });
  expect(prompt).toContain(OWNER_VOICE_RULE);
  expect(prompt).toContain('journeys: 2 to 4 end-to-end');
  expect(prompt).toContain('starts with a verb');
  expect(prompt).toContain('strict read-only mode');
  expect(prompt).toContain('atomically replaces prior lists');
  expect(prompt).toContain('role id="ui-role" name="UI"');
  expect(prompt.slice(prompt.indexOf('JSON shape'))).not.toMatch(/packages\/web|Engine|\/ws|push-views|Host Server/);
  expect(prompt).toContain(join(recordsDir, 'docs', 'rules.md'));
  expect(prompt).not.toMatch(/semanticFindings|convention/);
});

test('parseBlueprintResponse validates cited paths and strips jargon from the map', () => {
  const { inventory, repoDir } = makeInventory();
  expect(inventory.manifests).toContain('package.json');
  expect(normalizeRepoPath('docs', inventory)).toBeNull();
  expect(normalizeRepoPath('docs/rules.md', inventory)).toBeNull();
  expect(normalizeRepoPath('../etc/passwd', inventory)).toBeNull();
  expect(normalizeRepoPath('packages/web/src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');
  expect(normalizeRepoPath('src/App.tsx', inventory)).toBe('packages/web/src/App.tsx');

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
  }), new Set(['web', 'server', 'contract']), new Set(), inventory);

  expect(parsed).not.toBeNull();
  expect(parsed?.systemSummary).toBe('Web App talks to Host Server. High branching logic stays isolated.');
  expect(parsed?.roles[0]?.paths).toEqual(['packages/web']);
  expect(parsed?.roles[0]?.flowSteps[1]?.file).toBeNull();
  expect(extractToolCallTarget({ title: `Read ${join(repoDir, 'packages/web/src/App.tsx')}` }, repoDir)).toBe('packages/web/src/App.tsx');
});

test('mergeBlueprintData atomically replaces the map and quality lists, and keeps the map when it was not redrawn', () => {
  const role = (id: string, partId: string) => ({ id, tierId: 'ui', kind: 'internal' as const, optional: false, name: id, summary: '', paths: [], owns: [], staysOutOf: [], flowSteps: [], patternIds: [], partId });
  const map = (id: string) => ({
    systemSummary: `${id} summary.`, parts: {}, findings: {}, tiers: [{ id: 'ui', order: 1, label: 'UI', subtitle: '' }],
    roles: [role(`${id}-web`, 'web'), role(`${id}-srv`, 'server')],
    flows: [
      { id: 'a', fromRoleId: `${id}-web`, toRoleId: `${id}-srv`, label: 'Verified link', busy: false },
      { id: 'b', fromRoleId: `${id}-srv`, toRoleId: `${id}-web`, label: 'Unverified link', busy: false },
    ],
    journeys: [],
  });
  const quality = (key: string) => ({ patterns: [], semanticFindings: [{ key, kind: 'fragile' as const, label: 'Fragile', severity: 'watch' as const, subject: 's', path: 'p', why: 'w', linkedFiles: [] }] });
  const shared = { model: null, unchangedPartIds: new Set<string>(), unchangedFindingKeys: new Set<string>(), parts: SAMPLE_PARTS, links: SAMPLE_LINKS, files: SAMPLE_FILES };

  const first = mergeBlueprintData({ ...shared, prior: null, map: map('old'), quality: quality('q-old'), nextCommitSha: 'aaa1111', reviewedAt: 10 });
  const redrawn = mergeBlueprintData({ ...shared, prior: first, map: map('new'), quality: quality('q-new'), nextCommitSha: 'bbb2222', reviewedAt: 20 });
  expect(redrawn.roles?.map((r) => r.id)).toEqual(['new-web', 'new-srv']);
  expect(redrawn.semanticFindings?.map((f) => f.key)).toEqual(['q-new']);
  expect(redrawn.flows).toEqual([
    expect.objectContaining({ id: 'a', verified: true, count: 6 }),
    // No import backs it, so it is a runtime boundary rather than an unproven import.
    expect.objectContaining({ id: 'b', kind: 'runtime', verified: true }),
  ]);

  const rechecked = mergeBlueprintData({ ...shared, prior: redrawn, map: null, quality: quality('q-later'), nextCommitSha: 'ccc3333', reviewedAt: 30 });
  expect(rechecked).toMatchObject({ systemSummary: 'new summary.', roles: redrawn.roles, reviewCommitId: 'ccc3333', mapSignature: redrawn.mapSignature });
  expect(rechecked.semanticFindings?.map((f) => f.key)).toEqual(['q-later']);
});

/** Screens import the server, which imports the shared types; nothing else is linked. */
function journeyMap(journeys: unknown[]) {
  const { inventory } = makeInventory();
  const imports: Record<string, string[]> = {
    web: ['packages/server/src/main.ts'], server: ['packages/contract/src/index.ts'], contract: [],
  };
  const files = SAMPLE_FILES.map((file) => ({ ...file, imports: imports[file.partId]! }));
  const map = parseBlueprintResponse(JSON.stringify({
    systemSummary: 'Shows pages.',
    roles: [
      ...SAMPLE_PARTS.map((part) => ({ id: part.id, partId: part.id, name: part.name })),
      { id: 'vendor', kind: 'external', name: 'Payment vendor' },
    ],
    flows: [
      { fromRoleId: 'web', toRoleId: 'server', label: 'Sends' },
      { fromRoleId: 'server', toRoleId: 'contract', label: 'Uses' },
      { id: 'again', fromRoleId: 'server', toRoleId: 'contract', label: 'Uses again' },
      { fromRoleId: 'server', toRoleId: 'web', label: 'Pushes', kind: 'runtime' },
      { fromRoleId: 'server', toRoleId: 'vendor', label: 'Charges', kind: 'runtime' },
      { fromRoleId: 'web', toRoleId: 'web', label: 'Redraws', kind: 'runtime' },
    ],
    journeys,
  }), new Set(SAMPLE_PARTS.map((part) => part.id)), new Set(), inventory)!;
  const merged = mergeBlueprintData({
    prior: null, map, quality: { patterns: [], semanticFindings: [] }, nextCommitSha: 'aaa1111', reviewedAt: 1, model: null,
    unchangedPartIds: new Set(), unchangedFindingKeys: new Set(), parts: SAMPLE_PARTS, links: SAMPLE_LINKS, files,
  });
  return { map, merged, files };
}

const local = (roleId: string, summary = 'You see the result') => ({ roleId, summary });
const save = { roleId: 'web', toRoleId: 'server', summary: 'You press save' };
const journey = (id: string, ...steps: object[]) => ({ id, title: `Journey ${id}`, steps });

test('a journey keeps only handovers that a verified flow and a scanned import both support, and names them in full', () => {
  const { merged, files } = journeyMap([
    journey('good', save, { roleId: 'server', flowId: 'again', summary: 'It is checked' }, local('contract')),
    journey('by-flow', { roleId: 'web', flowId: 'web->server', summary: 'You ask' }, local('server'), local('server')),
  ]);
  expect(merged.journeys).toEqual([
    journey('good', { ...save, flowId: 'web->server' }, { roleId: 'server', toRoleId: 'contract', flowId: 'again', summary: 'It is checked' }, local('contract')),
    journey('by-flow', { roleId: 'web', toRoleId: 'server', flowId: 'web->server', summary: 'You ask' }, local('server'), local('server')),
  ]);

  // The import goes: the story and the stale count go with it, and the map stays.
  const unlinked = resolveBlueprintView({ parts: SAMPLE_PARTS, links: [], files: files.map((file) => ({ ...file, imports: [] })) }, merged, []);
  expect(unlinked.journeys).toEqual([]);
  expect(unlinked.flows).toHaveLength(6);
  expect(unlinked.flows.filter((flow) => 'count' in flow)).toEqual([]);
});

test.each(['storefront->billing', 'Storefront -> Billing'])('the journey in the prompt\'s own example is kept when its flow is named %s', (flowId) => {
  const parts = ['storefront', 'billing'].map((id) => ({ ...SAMPLE_PARTS[0]!, id, name: id, path: `apps/${id}` }));
  const files = parts.map(({ id }) => ({
    ...SAMPLE_FILES[0]!, path: `apps/${id}/main.ts`, partId: id, imports: id === 'storefront' ? ['apps/billing/main.ts'] : [],
  }));
  const links = [{ from: 'storefront', to: 'billing', count: 1, busy: false }];
  const inventory = buildRepoInventory('/nonexistent', files, parts);
  const prompt = buildBlueprintPrompt({
    inventory, repoParts: parts, targetParts: [], targetFiles: [], targetFindings: [], links, changedPaths: [], isIncremental: false,
  });
  const example = JSON.parse(prompt.slice(prompt.indexOf('{"systemSummary"'))) as { roles: object[]; flows: object[]; journeys: object[] };
  const map = parseBlueprintResponse(JSON.stringify({
    ...example, roles: [...example.roles, { id: 'billing', partId: 'billing', name: 'Billing' }], flows: [{ ...example.flows[0], id: flowId }],
  }), new Set(parts.map((part) => part.id)), new Set(), inventory);
  const merged = mergeBlueprintData({
    prior: null, map, quality: { patterns: [], semanticFindings: [] }, nextCommitSha: 'aaa1111', reviewedAt: 1, model: null,
    unchangedPartIds: new Set(), unchangedFindingKeys: new Set(), parts, links, files,
  });
  expect(merged.flows?.map((flow) => flow.id)).toEqual(['storefront->billing']);
  expect(merged.journeys).toEqual(example.journeys);
});

test.each<[string, object]>([
  ['reversed', journey('bad', { roleId: 'server', toRoleId: 'web', summary: 'Back' }, local('web'))],
  ['runtime only', journey('bad', { roleId: 'server', toRoleId: 'vendor', summary: 'Pay' }, local('vendor'))],
  ['self', journey('bad', { roleId: 'web', flowId: 'web->web', summary: 'Again' }, local('web'))],
  ['ambiguous target', journey('bad', { roleId: 'server', toRoleId: 'contract', summary: 'Check' }, local('contract'))],
  ['disagreeing', journey('bad', { ...save, flowId: 'again' }, local('server'))],
  ['missing role', journey('bad', local('ghost'), local('ghost'))],
  ['missing flow', journey('bad', { roleId: 'web', flowId: 'nope', summary: 'Go' }, local('server'))],
  ['skipped role', journey('bad', save, local('contract'))],
  ['ends on a handover', journey('bad', local('web'), save)],
  ['one step', journey('bad', local('web'))],
  ['too many steps', journey('bad', ...Array.from({ length: 7 }, () => local('web')))],
  ['long step', journey('bad', local('web'), local('web', 'x'.repeat(121)))],
  ['empty text', journey('bad', local('web'), local('web', ' '))],
  ['long title', { ...journey('bad', local('web'), local('web')), title: 'x'.repeat(49) }],
  ['long reference', journey('bad', local('web'.padEnd(49, 'b')), local('web'))],
  ['shared ID', journey('Good!', local('web'), local('web'))],
])('a %s journey is dropped whole without touching the map', (name, bad) => {
  const good = journey('good', local('web'), local('web'));
  const other = journey('other', local('server'), local('server'));
  const { merged } = journeyMap([good, bad, other]);
  expect(merged.journeys).toEqual(name === 'shared ID' ? [other] : [good, other]);
  expect(merged.roles).toHaveLength(4);
});

test('journeys past four, or past 4 KB together, are left off the end', () => {
  const short = ['a', 'b', 'c', 'd', 'e'].map((id) => journey(id, local('web'), local('web')));
  expect(journeyMap(short).merged.journeys?.map((j) => j.id)).toEqual(['a', 'b', 'c', 'd']);
  const long = ['a', 'b', 'c', 'd'].map((id) => journey(id, ...Array.from({ length: 6 }, () => local('web', 'é'.repeat(120)))));
  expect(journeyMap(long).merged.journeys?.map((j) => j.id)).toEqual(['a', 'b']);
});

test('fusion ranks every Architect finding ahead of static ones, re-grades neither, and keeps only the chosen one as-is', () => {
  const found = (key: string, severity: 'trouble' | 'watch'): ArchitectureScanSnapshot['findings'][number] => ({
    key, kind: 'circular_imports', label: 'Circular imports', severity, subject: key, path: 'packages/server/src/main.ts',
    partId: 'server', why: 'Static text.', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead',
  });
  const reviewed = (key: string, severity: 'trouble' | 'watch') => ({
    key, kind: 'fragile' as const, label: 'Fragile', severity, subject: key, path: 'packages/server/src/main.ts', why: 'Fails quietly.', linkedFiles: [],
  });
  const fused = fuseFindings(
    [found('zebra', 'trouble'), found('alpha', 'trouble'), found('mid', 'watch')],
    [reviewed('soft', 'watch'), reviewed('hard', 'trouble')],
    SAMPLE_FILES, new Map([['soft', { keptAsIs: true, note: null }]]), {},
  );
  expect(fused.map((f) => [f.key, f.severity, f.keptAsIs])).toEqual([
    ['hard', 'trouble', false], ['soft', 'watch', true], ['zebra', 'trouble', false], ['alpha', 'trouble', false], ['mid', 'watch', false],
  ]);
});

const BASE_VIEW: RpcOutput<'architecture.get'> = {
  enabled: true, autoRefresh: true, lastAutoRefreshAt: null, hasSnapshot: true, commitSha: null, reviewCommitId: null, historyUnavailable: false, hasBuildHistory: true,
  truncated: false, windowDays: 30, scannedAt: 1, fileCount: 42, healthPct: 0, watchPct: 2, troublePct: 98, troubleCount: 41,
  watchCount: 1, cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0,
  changedPathsSinceReview: [], systemSummary: null, review: null, parts: SAMPLE_PARTS, links: SAMPLE_LINKS,
  coChangeGroups: [], findings: [], history: [], checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
};

test('a full view between the old 38 KB budget and 192 KB comes back whole', () => {
  const ids = Array.from({ length: 18 }, (_, i) => `role-${i}`);
  const text = 'Plain words describing what this does for the owner. '.repeat(3);
  const bounds = Array.from({ length: 5 }, (_, i) => ({ label: `Bound ${i}`, detail: text }));
  const view: RpcOutput<'architecture.get'> = {
    ...BASE_VIEW,
    roles: ids.map((id) => ({
      id, tierId: 'ui', kind: 'internal', optional: false, name: id, summary: text, paths: ['packages/web'], owns: bounds, staysOutOf: bounds,
      flowSteps: [{ order: 1, title: 'Render', summary: text, file: null }], patternIds: ['pattern-0'], partId: 'web',
      troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean',
      subModules: Array.from({ length: 6 }, (_, i) => ({ name: `Module ${i}`, path: `packages/web/src/m${i}`, fileCount: 4, summary: text })),
    })),
    patterns: Array.from({ length: 10 }, (_, i) => ({
      id: `pattern-${i}`, category: 'Interfaces', title: `Pattern ${i}`, rule: text, files: ['packages/web/src/App.tsx'], status: 'mixed', driftCount: 1,
      driftingFiles: ['packages/server/src/main.ts'], interfaceFiles: ['packages/contract/src/index.ts'], usedBy: ['Web App', 'Host Server'], driftNote: text,
    })),
    findings: Array.from({ length: 8 }, (_, i) => ({
      key: `quality:${i}`, kind: 'fragile', label: 'Fragile', severity: 'watch', subject: 'main.ts', path: 'packages/server/src/main.ts', partId: 'server',
      why: text, stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: null, source: 'architect', quote: 'const retries = Infinity;', quoteLine: 1,
    })),
  };
  const bytes = Buffer.byteLength(JSON.stringify(view));
  expect(bytes).toBeGreaterThan(60_000);
  expect(bytes).toBeLessThan(192_000);
  const bounded = boundViewSize(view);
  expect(bounded).toEqual(view);
  expect(bounded.truncated).toBe(false);
});

test.each([5_000, 9_000])('both response limits keep open fixes ahead of kept trouble spots (%i bytes per note)', (size) => {
  const findings: RpcOutput<'architecture.get'>['findings'] = Array.from({ length: 42 }, (_, i) => ({
    key: `file:${i}`, kind: 'hard_to_change_safely', label: 'Repeated repair history',
    severity: i < 41 ? 'trouble' : 'watch', subject: `${i}.ts`, path: `${i}.ts`, partId: 'server',
    why: 'Static text.', stats: '', linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: i < 41, note: 'x'.repeat(size),
  }));
  const view = boundViewSize({ ...BASE_VIEW, findings });
  expect(view.truncated).toBe(true);
  expect(view.findings[0]?.key).toBe('file:41');

  // An open Architect "watch" ranked first stays first, ahead of every open static trouble spot.
  const ranked = boundViewSize({ ...view, truncated: false, parts: SAMPLE_PARTS, findings: [
    { ...findings[41]!, key: 'quality:watch', source: 'architect' },
    ...findings.slice(0, 41).map((f) => ({ ...f, keptAsIs: false, source: 'static' as const })),
  ] });
  expect(ranked.findings.length).toBeLessThan(42);
  expect(ranked.findings[0]?.key).toBe('quality:watch');
});

test('an oversized view keeps every changed path its findings and patterns rest on', () => {
  const unrelated = Array.from({ length: 60 }, (_, i) => `packages/engine/src/a${i}.ts`);
  const linked = Array.from({ length: 12 }, (_, i) => `packages/web/src/linked${i}.ts`);
  const drifting = Array.from({ length: 21 }, (_, i) => `packages/web/src/z${i}.ts`);
  const view = (note: number) => boundViewSize({
    ...BASE_VIEW, changedFilesSinceReview: 82, changedPathsSinceReview: [...unrelated, linked[11]!, ...drifting],
    patterns: [{ id: 'p', category: 'State', title: 'P', rule: 'R.', files: ['a.ts'], status: 'mixed', driftCount: 21, driftingFiles: drifting }],
    findings: Array.from({ length: 10 }, (_, i) => ({
      key: `quality:${i}`, kind: 'fragile', label: 'Fragile', severity: 'watch', subject: 'm.ts', path: 'm.ts', partId: 'server', why: '', stats: '',
      linkedFiles: linked, actionLabel: 'Fix with Lead', keptAsIs: false, note: 'x'.repeat(note),
    })),
    checking: { ...BASE_VIEW.checking, error: 'x'.repeat(200_000) },
  });
  // Trimmed lightly, then hard enough to drop some findings too.
  for (const bounded of [view(0), view(25_000)]) {
    expect(bounded.changedPathsSinceReview).toEqual([linked[11], ...drifting]);
    expect(bounded.findings[0]?.linkedFiles).toContain(linked[11]);
    expect(bounded.changedFilesSinceReview).toBe(82);
  }
  expect(view(25_000).findings.length).toBeLessThan(10);
});

test('the inventory surfaces abstraction-layer files by whole words, most imported first and capped', () => {
  const file = (path: string, importedByCount = 0) => ({ path, importedByCount } as ArchitectureScanSnapshot['files'][number]);
  const signals = [
    file('src/types.ts', 50), file('src/usePolling.ts'), file('src/acp/claude-adapter.ts', 3), file('src/TokenStore.ts', 9),
    file('src/state-machine.ts'), file('src/hooks/polling.ts'), file('src/preview-proxy.ts'), file('src/QueryBuilder.ts'),
  ];
  const noise = [file('src/github.ts', 9), file('src/business.ts'), file('src/user.ts'), file('src/store.test.ts'), file('tests/factory.ts')];
  const { patternFiles } = buildRepoInventory('/nonexistent', [...signals, ...noise], []);
  expect(patternFiles).toEqual([
    'src/TokenStore.ts', 'src/acp/claude-adapter.ts', 'src/hooks/polling.ts', 'src/preview-proxy.ts', 'src/QueryBuilder.ts',
    'src/state-machine.ts', 'src/usePolling.ts', 'src/types.ts',
  ]);
  const many = Array.from({ length: 30 }, (_, i) => file(`src/a${i}-factory.ts`));
  expect(buildRepoInventory('/nonexistent', many, []).patternFiles).toHaveLength(20);
});

test('checking progress spans 5-95% while reading and 96% while writing', () => {
  const at = (stage: 'reading' | 'writing', readingPct: number) => buildCheckingSteps({ fileCount: 1, windowDays: 30, stage, readingPct }).progressPct;
  expect([at('reading', 0), at('reading', 50), at('reading', 100), at('writing', 50)]).toEqual([5, 50, 95, 96]);
});
