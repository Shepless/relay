import type { RpcOutput } from '@relay-v3/contract';
import { expect, test } from 'vitest';
import { parseBlueprintResponse, type RepoInventory } from './blueprint';
import { parseQualityReviewResponse } from './quality-review';
import { boundViewSize, extractJsonObject, parseReviewResponse, sanitizePlainEnglish } from './review';

const inventory: RepoInventory = { files: new Set(), dirs: new Set(), manifests: [], entrypoints: [], docs: [], patternFiles: [] };
const reply = { findings: [{ why: 'a } brace and a \\" quote' }], approaches: [] };
const json = JSON.stringify(reply);

test('a reply restarted mid-stream is recovered from after its cut-off attempt', () => {
  // The Codex restart: the first attempt stops inside a string and the whole object follows at once.
  const cut = '{"findings":[{"kind":"fragile","why":"ok"},{"why":"Breaks eas';
  expect(extractJsonObject(cut + json)).toEqual(reply);
  expect(extractJsonObject('{"findings":[{"why":"' + json)).toEqual(reply);
});

test('braces in prose are ignored and fenced blocks are read last to first', () => {
  expect(extractJsonObject(`Using {braces} and {"a":1} loosely:\n${json}\nDone {ok}.`)).toEqual(reply);
  expect(extractJsonObject(`\`\`\`ts\nconst a = {};\n\`\`\`\n\`\`\`json\n{"draft":true}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``)).toEqual(reply);
  expect(extractJsonObject(`\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n{"other":1}\n\`\`\``, (found) => 'findings' in found)).toEqual(reply);
  expect(extractJsonObject('{"findings":[')).toBeNull();
});

test('each parser picks its own reply over inner objects and unrelated blocks', () => {
  const unrelated = `\n\`\`\`json\n${JSON.stringify({ example: 'x'.repeat(200) })}\n\`\`\``;
  expect(parseQualityReviewResponse(`{"findings":[],"approaches":[]}${unrelated}`, inventory)).toEqual({ findings: [], approaches: [] });
  const map = { systemSummary: 'Shows pages.', roles: [] };
  expect(parseBlueprintResponse(JSON.stringify(map) + unrelated, new Set(), new Set(), inventory)).toMatchObject({ systemSummary: 'Shows pages.' });
  expect(parseReviewResponse(JSON.stringify(map) + unrelated, new Set(), new Set())).toMatchObject({ systemSummary: 'Shows pages.' });
  // An empty object in quoted code is not an empty reply.
  const quoted = `\`\`\`json\n${JSON.stringify(map)}\n\`\`\`\n\`\`\`ts\nconst a = {};\n\`\`\``;
  expect(parseBlueprintResponse(quoted, new Set(), new Set(), inventory)).toMatchObject({ systemSummary: 'Shows pages.' });
  expect(parseReviewResponse(quoted, new Set(), new Set())).toMatchObject({ systemSummary: 'Shows pages.' });
  // A cut-off reply holds only inner objects, none of which is the reply.
  expect(parseQualityReviewResponse('{"findings":[{"why":"a"}],"approaches":[', inventory)).toBeNull();
});

test.each([
  'Set RELAY_INSTALL_DIR in src/user_profile.ts',
  '__init__.py loads the C# bridge',
  'Edit src/coupling/AST.ts, not cohesion_score or monolithic.config.js',
])('sanitizing keeps identifiers, even ones that look like jargon: %s', (text) => {
  expect(sanitizePlainEnglish(text, 220, 2)).toBe(text);
});

test('a trimmed view drops whole any journey that lost a role or a flow', () => {
  type View = RpcOutput<'architecture.get'>;
  const roles: NonNullable<View['roles']> = Array.from({ length: 8 }, (_, i) => ({
    id: `r${i}`, tierId: 'core', kind: 'internal', optional: false, name: `Role ${i}`, summary: '', paths: [], owns: [], staysOutOf: [],
    flowSteps: [], patternIds: [], troubleCount: 0, watchCount: 0, tone: 'calm', statusLabel: 'Clean',
  }));
  const flow = (from: number, to: number) => ({ id: `r${from}->r${to}`, fromRoleId: `r${from}`, toRoleId: `r${to}`, label: 'Uses', busy: false });
  const journey = (id: string, ...steps: NonNullable<View['journeys']>[number]['steps']) => ({ id, title: id, steps });
  const local = (roleId: string) => ({ roleId, summary: 'Works' });
  const hop = (from: number, to: number) => ({ roleId: `r${from}`, toRoleId: `r${to}`, flowId: `r${from}->r${to}`, summary: 'Asks' });
  const kept = journey('kept', hop(0, 1), local('r1'));
  const finding: View['findings'][number] = {
    key: 'k', kind: 'fragile', label: 'Fragile', severity: 'watch', subject: 'a.ts', path: 'a.ts', partId: null, why: '', stats: '',
    linkedFiles: [], actionLabel: 'Fix with Lead', keptAsIs: false, note: 'x'.repeat(25_000),
  };
  const view: View = {
    enabled: true, autoRefresh: true, lastAutoRefreshAt: null, hasSnapshot: true, commitSha: null, reviewCommitId: null, historyUnavailable: false,
    truncated: false, windowDays: 30, scannedAt: 1, fileCount: 0, healthPct: 100, watchPct: 0, troublePct: 0, troubleCount: 0, watchCount: 0,
    cycleCount: 0, cycles: [], outdatedDocCount: 0, outdatedDocs: [], changedFiles: 0, changedFilesSinceReview: 0, changedPathsSinceReview: [],
    systemSummary: null, review: null, parts: [], links: [], coChangeGroups: [], history: [],
    findings: Array.from({ length: 10 }, (_, i) => ({ ...finding, key: `k${i}` })),
    checking: { active: false, total: 0, done: 0, files: [], startedAt: null, error: null },
    roles, flows: [flow(0, 1), flow(1, 2), flow(2, 3), flow(3, 4), flow(4, 0), flow(1, 0)],
    journeys: [kept, journey('lost-role', local('r0'), local('r7')), journey('lost-flow', hop(1, 0), local('r0'))],
  };
  const bounded = boundViewSize(view);
  expect(bounded.roles).toHaveLength(5);
  expect(bounded.flows).toHaveLength(5);
  expect(bounded.journeys).toEqual([kept]);
});
