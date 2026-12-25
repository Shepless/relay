import { RPC_CATALOG, type CompanionImage, type DeploymentTarget } from '@relay-v3/contract';
import { expect, test, vi } from 'vitest';
import { applyImageOverrides, computePublishPlan, hasOverwriteWarnings, hasProbeErrors, type ImageOverrides, type PlanProbe, type PublishPlan } from './publish-plan';

const companion = (id: string, extra: Partial<CompanionImage> = {}): CompanionImage =>
  ({ id, label: id, image: `acme/${id}`, tagMode: 'release', publishPolicy: 'always', ...extra });

const targetOf = (...companions: CompanionImage[]): DeploymentTarget => ({ integrationKey: 'local-docker', registry: 'localhost:5000', image: 'acme/app', companions });

type Answer = 'exists' | 'missing' | { error: string };
/** A registry answering per companion id; every ask is kept to show what was batched. */
function registry(answers: Record<string, Answer>): { probe: PlanProbe; asked: { id: string; image: string; tag: string }[][] } {
  const asked: { id: string; image: string; tag: string }[][] = [];
  const probe: PlanProbe = (targets) => {
    asked.push([...targets]);
    return Promise.resolve(targets.map(({ id }) => {
      const answer = answers[id] ?? 'missing';
      return typeof answer === 'string' ? { id, status: answer, error: null } : { id, status: 'error' as const, error: answer.error };
    }));
  };
  return { probe, asked };
}

interface Given {
  readHeadFile: (path: string) => Promise<string | null>;
  target: DeploymentTarget;
  answers: Record<string, Answer>;
  changed: string[];
  changedByBase: Record<string, string[]>;
  base: string | null;
  baseByCompanion: Record<string, string | null>;
  overrides: ImageOverrides;
}
async function plan(given: Partial<Given> & { target: DeploymentTarget }): Promise<{
  plan: PublishPlan | null;
  asked: { id: string; image: string; tag: string }[][];
  changedFiles: ReturnType<typeof vi.fn>;
  changedFilesByBase: ReturnType<typeof vi.fn>;
}> {
  const { probe, asked } = registry(given.answers ?? {});
  const changedFiles = vi.fn(() => Promise.resolve(given.changed ?? []));
  const changedFilesByBase = vi.fn((base: string) => Promise.resolve(given.changedByBase?.[base] ?? given.changed ?? []));
  const computed = await computePublishPlan({
    target: given.target, version: '1.2.0', headCommitId: 'head', baseCommitId: given.base === undefined ? 'base' : given.base,
    ...(given.baseByCompanion ? { baseCommitByCompanion: given.baseByCompanion } : {}),
    changedFiles, ...(given.changedByBase ? { changedFilesByBase } : {}),
    readHeadFile: given.readHeadFile ?? (() => Promise.resolve(null)), probe, overrides: given.overrides ?? {}, now: 7,
  });
  return { plan: computed, asked, changedFiles, changedFilesByBase };
}

const verdict = (computed: PublishPlan | null, id: string): { included: boolean; reason: string; probeStatus: string } => {
  const item = computed?.items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`no item ${id}`);
  return { included: item.included, reason: item.reason, probeStatus: item.probeStatus };
};

test('a target that is no registry, or has no companions, has no plan', async () => {
  expect((await plan({ target: { integrationKey: 'relay', mode: 'tag' } })).plan).toBeNull();
  expect((await plan({ target: targetOf() })).plan).toBeNull();
});

test('the primary image is locked in and tagged by version and latest; each companion carries its own tags', async () => {
  const { plan: computed } = await plan({ target: targetOf(
    companion('a'), companion('b', { alsoLatest: false }), companion('signer', { tagMode: 'fixed', fixedTag: '46.2.3' }),
  ), base: 'base' });
  expect(computed).toMatchObject({ computedAt: 7, baseCommitId: 'base', headCommitId: 'head' });
  expect(computed?.items.map(({ id, tags, locked, included }) => ({ id, tags, locked, included }))).toEqual([
    { id: 'primary', tags: ['1.2.0', 'latest'], locked: true, included: true },
    { id: 'a', tags: ['1.2.0', 'latest'], locked: false, included: true },
    { id: 'b', tags: ['1.2.0'], locked: false, included: true },
    { id: 'signer', tags: ['46.2.3'], locked: false, included: true },
  ]);
});

test('always and manual are settled by the policy alone, with nothing diffed or asked of the registry', async () => {
  const { plan: computed, asked, changedFiles } = await plan({ target: targetOf(companion('a'), companion('m', { publishPolicy: 'manual' })) });
  expect([verdict(computed, 'a'), verdict(computed, 'm')]).toEqual([
    { included: true, reason: 'always', probeStatus: 'skipped' }, { included: false, reason: 'manual', probeStatus: 'skipped' },
  ]);
  expect(asked).toEqual([]);
  expect(changedFiles).not.toHaveBeenCalled();
});

test.each([
  { name: 'watched path changed and missing', changed: ['updater/main.go', 'README.md'], base: 'base', answers: {}, expected: { included: true, reason: 'watch_paths_changed', probeStatus: 'missing' } },
  { name: 'watched path changed and tag exists', changed: ['updater/main.go'], base: 'base', answers: { u: 'exists' as const }, expected: { included: true, reason: 'watch_paths_changed', probeStatus: 'exists' } },
  { name: 'watched path changed and probe errors', changed: ['updater/main.go'], base: 'base', answers: { u: { error: 'HTTP 503' } }, expected: { included: true, reason: 'watch_paths_changed', probeStatus: 'error' } },
  { name: 'unchanged and on the registry', changed: ['README.md'], base: 'base', answers: { u: 'exists' as const }, expected: { included: false, reason: 'unchanged', probeStatus: 'exists' } },
  { name: 'unchanged and missing from the registry', changed: [], base: 'base', answers: { u: 'missing' as const }, expected: { included: true, reason: 'missing_on_registry', probeStatus: 'missing' } },
  { name: 'unchanged and the registry cannot be asked', changed: [], base: 'base', answers: { u: { error: 'HTTP 503' } }, expected: { included: false, reason: 'probe_failed', probeStatus: 'error' } },
  { name: 'nothing shipped before', changed: [], base: null, answers: {}, expected: { included: true, reason: 'no_prior_release', probeStatus: 'skipped' } },
])('on_change: $name', async ({ changed, base, answers, expected }) => {
  const { plan: computed } = await plan({ target: targetOf(companion('u', { publishPolicy: 'on_change', watchPaths: ['updater/**'] })), changed, base, answers });
  expect(verdict(computed, 'u')).toEqual(expected);
});

test.each(['.', './'])('on_change: a companion watching the root as "%s" is published over an existing tag', async (root) => {
  const { plan: computed } = await plan({ target: targetOf(companion('u', { publishPolicy: 'on_change', watchPaths: [root] })), changed: ['src/app.ts'], answers: { u: 'exists' } });
  expect(verdict(computed, 'u')).toEqual({ included: true, reason: 'watch_paths_changed', probeStatus: 'exists' });
});

test.each([
  { name: 'missing', answer: 'missing' as const, expected: { included: true, reason: 'missing_on_registry', probeStatus: 'missing' } },
  { name: 'present', answer: 'exists' as const, expected: { included: false, reason: 'already_published', probeStatus: 'exists' } },
  { name: 'unknown', answer: { error: 'timed out' }, expected: { included: false, reason: 'probe_failed', probeStatus: 'error' } },
])('if_missing: $name', async ({ answer, expected }) => {
  const { plan: computed } = await plan({ target: targetOf(companion('s', { publishPolicy: 'if_missing' })), answers: { s: answer } });
  expect(verdict(computed, 's')).toEqual(expected);
  if (answer !== 'exists' && answer !== 'missing') expect(computed?.items[1]?.probeError).toBe('timed out');
});

test('only the companions whose policy needs the registry are probed, in one batch, by the tag that outlives a release', async () => {
  const { asked, changedFiles } = await plan({
    target: targetOf(
      companion('a'), companion('hit', { publishPolicy: 'on_change', watchPaths: ['hit/'] }), companion('miss', { publishPolicy: 'on_change', watchPaths: ['miss/'] }),
      companion('signer', { tagMode: 'fixed', fixedTag: '46.2.3', publishPolicy: 'if_missing' }), companion('once', { publishPolicy: 'if_missing', alsoLatest: false }),
    ),
    changed: ['hit/x'],
  });
  expect(changedFiles).toHaveBeenCalledTimes(1);
  expect(asked).toEqual([[
    { id: 'hit', image: 'acme/hit', tag: '1.2.0' }, { id: 'miss', image: 'acme/miss', tag: 'latest' },
    { id: 'signer', image: 'acme/signer', tag: '46.2.3' }, { id: 'once', image: 'acme/once', tag: '1.2.0' },
  ]]);
});

test('if_missing companions detect drift from watchPaths, Dockerfile COPY sources, or context fallback and flag overwrites even when excluded', async () => {
  const { plan: computed, asked, changedFilesByBase } = await plan({
    target: targetOf(
      companion('watched', { tagMode: 'fixed', fixedTag: '1.0', publishPolicy: 'if_missing', watchPaths: ['watched/**'] }),
      companion('docker', { tagMode: 'fixed', fixedTag: '2.0', publishPolicy: 'if_missing', dockerfile: 'deploy/docker/Dockerfile', context: 'svc' }),
      companion('ctx', { tagMode: 'fixed', fixedTag: '3.0', publishPolicy: 'if_missing', dockerfile: 'deploy/ctx/Dockerfile', context: 'ctx' }),
      companion('clean', { tagMode: 'fixed', fixedTag: '4.0', publishPolicy: 'if_missing', dockerfile: 'deploy/clean/Dockerfile', context: 'clean' }),
    ),
    base: 'v0170',
    baseByCompanion: { watched: 'v0160', docker: 'v0160', ctx: 'v0170', clean: 'v0170' },
    changedByBase: { v0160: ['watched/app.py', 'svc/lib.py'], v0170: ['ctx/main.go'] },
    answers: { watched: 'exists', docker: 'exists', ctx: 'exists', clean: 'exists' },
    readHeadFile: (path) => Promise.resolve(path === 'deploy/docker/Dockerfile' ? 'COPY lib.py /app/' : null),
    overrides: { docker: false },
  });
  expect(changedFilesByBase.mock.calls.flat().sort()).toEqual(['v0160', 'v0170']);
  expect(asked).toEqual([[
    { id: 'watched', image: 'acme/watched', tag: '1.0' },
    { id: 'docker', image: 'acme/docker', tag: '2.0' },
    { id: 'ctx', image: 'acme/ctx', tag: '3.0' },
    { id: 'clean', image: 'acme/clean', tag: '4.0' },
  ]]);
  expect(computed?.items.slice(1).map(({ id, included, defaultIncluded, reason, defaultReason, baseCommitId, overwritesExistingTag }) =>
    ({ id, included, defaultIncluded, reason, defaultReason, baseCommitId, overwritesExistingTag }))).toEqual([
    { id: 'watched', included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed', baseCommitId: 'v0160', overwritesExistingTag: true },
    { id: 'docker', included: false, defaultIncluded: true, reason: 'owner_override', defaultReason: 'watch_paths_changed', baseCommitId: 'v0160', overwritesExistingTag: true },
    { id: 'ctx', included: true, defaultIncluded: true, reason: 'watch_paths_changed', defaultReason: 'watch_paths_changed', baseCommitId: 'v0170', overwritesExistingTag: true },
    { id: 'clean', included: false, defaultIncluded: false, reason: 'already_published', defaultReason: 'already_published', baseCommitId: 'v0170', overwritesExistingTag: undefined },
  ]);
  expect(hasOverwriteWarnings(computed)).toBe(true);
});

test('a probe that throws marks every companion asked about, and a diff that cannot be read marks every on_change one, without throwing', async () => {
  const target = targetOf(companion('s', { publishPolicy: 'if_missing' }), companion('u', { publishPolicy: 'on_change', watchPaths: ['u/'] }), companion('a'));
  const computed = await computePublishPlan({
    target, version: '1.2.0', headCommitId: 'head', baseCommitId: 'base', overrides: {}, now: 1,
    changedFiles: () => Promise.reject(new Error('bad revision')), probe: () => Promise.reject(new Error('network down')),
  });
  expect(computed?.items.map(({ id, reason, probeStatus, probeError }) => ({ id, reason, probeStatus, probeError }))).toEqual([
    { id: 'primary', reason: 'primary', probeStatus: 'skipped', probeError: null },
    { id: 's', reason: 'probe_failed', probeStatus: 'error', probeError: 'network down' },
    { id: 'u', reason: 'probe_failed', probeStatus: 'error', probeError: 'Could not list what changed since the last release: bad revision' },
    { id: 'a', reason: 'always', probeStatus: 'skipped', probeError: null },
  ]);
  expect(hasProbeErrors(computed)).toBe(true);
});

test('hasProbeErrors is false for a plan whose probes all answered, and for none', async () => {
  const { plan: computed } = await plan({ target: targetOf(companion('s', { publishPolicy: 'if_missing' })), answers: { s: 'missing' } });
  expect([hasProbeErrors(computed), hasProbeErrors(null)]).toEqual([false, false]);
});

test('the owner\'s override flips a companion to owner_override, and toggling back restores the policy\'s own reason', async () => {
  const { plan: base } = await plan({ target: targetOf(companion('a'), companion('m', { publishPolicy: 'manual' })) });
  if (!base) throw new Error('no plan');
  const toggled = applyImageOverrides(base, { a: false, m: true });
  expect([verdict(toggled, 'a'), verdict(toggled, 'm')]).toEqual([
    { included: false, reason: 'owner_override', probeStatus: 'skipped' }, { included: true, reason: 'owner_override', probeStatus: 'skipped' },
  ]);
  const restored = applyImageOverrides(toggled, { a: true, m: false });
  expect(restored.items).toEqual(base.items);
});

test('the primary image cannot be left out and an unknown id is refused, changing nothing', async () => {
  const { plan: base } = await plan({ target: targetOf(companion('a')) });
  if (!base) throw new Error('no plan');
  expect(() => applyImageOverrides(base, { primary: false })).toThrow('always published');
  expect(() => applyImageOverrides(base, { a: false, ghost: true })).toThrow('no companion image "ghost"');
  expect(applyImageOverrides(base, { primary: true }).items).toEqual(base.items);
});

test('a plan computed with kept overrides applies those of companions still there and drops the rest', async () => {
  const { plan: computed } = await plan({ target: targetOf(companion('a'), companion('m', { publishPolicy: 'manual' })), overrides: { m: true, removed: false, primary: false } });
  expect(computed?.items.map(({ id, included, reason }) => ({ id, included, reason }))).toEqual([
    { id: 'primary', included: true, reason: 'primary' }, { id: 'a', included: true, reason: 'always' }, { id: 'm', included: true, reason: 'owner_override' },
  ]);
});

test('unwatched updater inputs survive release.list without changing the publish verdict', async () => {
  const readiness = 'backend/app/db/readiness.py';
  const target = targetOf(companion('updater', {
    publishPolicy: 'on_change', dockerfile: 'deploy/updater/Dockerfile', context: '.', watchPaths: ['deploy/updater/**', 'docker-compose.prod.yml'],
  }));
  const { plan: publishPlan } = await plan({
    target, changed: [readiness], answers: { updater: 'exists' },
    readHeadFile: (path) => Promise.resolve(path === 'deploy/updater/Dockerfile' ? [
      'COPY deploy/updater/requirements.txt /app/',
      'COPY backend/app/db/readiness.py /app/',
      'COPY docker-compose.prod.yml /app/',
    ].join('\n') : null),
  });
  expect(verdict(publishPlan, 'updater')).toEqual({ included: false, reason: 'unchanged', probeStatus: 'exists' });
  const release = {
    releaseId: 'r', milestoneId: null, milestoneCode: null, milestoneTitle: '', version: '1.2.0', state: 'awaiting_gate', notes: '',
    notYet: false, notYetNote: null, steps: [], publishPlan, commitId: 'head', releasedAt: null, updatedAt: 7,
  };
  const parsed = RPC_CATALOG['release.list'].output.parse({ releases: [release] });
  expect(parsed.releases[0]?.publishPlan?.items.map((item) => item.unwatchedSources)).toEqual([undefined, [readiness]]);
});

test.each([
  { source: '.', folder: 'app/' },
  { source: 'src/', folder: 'app/src/' },
])('a folder watch on $folder covers COPY $source within the build context', async ({ source, folder }) => {
  const { plan: computed } = await plan({
    target: targetOf(companion('covered', { publishPolicy: 'on_change', context: 'app', watchPaths: ['Dockerfile', folder] })),
    readHeadFile: () => Promise.resolve(`COPY ${source} /work/`),
  });
  expect(computed?.items[1]).not.toHaveProperty('unwatchedSources');
});

test('shared Dockerfiles are checked once against each context and only eligible, readable builds warn', async () => {
  const readHeadFile = vi.fn((path: string) => Promise.resolve(path === 'Dockerfile' ? 'COPY config /app/' : null));
  const watched = { publishPolicy: 'on_change', watchPaths: ['Dockerfile', 'app/**'] } as const;
  const { plan: computed } = await plan({ readHeadFile, target: targetOf(
    companion('covered', { ...watched, context: 'app' }),
    companion('other', { ...watched, context: 'worker', watchPaths: ['src/**'] }),
    companion('missing', { ...watched, dockerfile: 'missing' }),
    companion('empty', { publishPolicy: 'on_change', dockerfile: 'empty' }),
    companion('always', { dockerfile: 'always', watchPaths: ['src/**'] }),
  ) });
  expect(readHeadFile.mock.calls.flat().sort()).toEqual(['Dockerfile', 'missing']);
  expect(computed?.items.filter((item) => 'unwatchedSources' in item)).toMatchObject([
    { id: 'other', unwatchedSources: ['Dockerfile', 'worker/config'] },
  ]);
});
