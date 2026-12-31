import { expect, test } from 'vitest';
import { compareConcern, concernState, groupConcerns } from './concerns';

function member(moduleId: string, role: 'owner' | 'caller' | 'implementation' | 'candidate', outcome: string, alternative = false) {
  return { moduleId, role, checked: true, edgeIds: [moduleId], contraryIds: ['exception'],
    decisions: [{ operationId: 'save', condition: 'offline', outcome, witnessIds: [moduleId],
      delegateId: role === 'caller' ? 'store' : null, alternative }] };
}
const row = { ownerRuleId: 'storage', operationId: 'save', anchorId: 'write', participants: [] };
const group = (...items: ReturnType<typeof member>[]) =>
  groupConcerns([{ ...row, participants: items }])[0]!;
const caller = member('ui','caller','retry');
const owner = member('store','owner','queue');
const peer = member('api','implementation','drop');

function state(g: ReturnType<typeof group>, reviewed = true, complete = true) {
  return concernState(compareConcern(g), reviewed, complete);
}

test('a neutral delegate cannot hide a verified pair, whichever peer comes first', () => {
  const other = member('core','implementation','queue');
  for (const order of [[other, owner], [owner, other]]) {
    const g = group(caller, ...order);
    const prior = compareConcern(g);
    const last = group(peer);
    const byWitness = new Map([...g.decisions, ...last.decisions].map(d => [d.witnessIds[0]!,d]));
    expect(concernState(compareConcern(last, prior),true,true)).toBe('unknown');
    expect(concernState(compareConcern({ ...last, verified: { byWitness, pairs: [['store','api']] } }, prior),true,true)).toBe('split');
    expect(concernState(compareConcern({ ...last, verified: { byWitness, pairs: [['ui','api']] } }, prior),true,true)).toBe('unknown');
    expect(g.edgeIds).toEqual(new Set(['ui','store','core']));
    expect(g.contraryIds).toEqual(new Set(['exception']));
  }
});

test('resumes a large concern with constant carry and the only conflict on its last page', () => {
  const first = group(owner);
  let summary = compareConcern(first);
  for (let page = 0; page < 100; page++) {
    const g = group(...Array.from({ length: 100 }, (_,i) =>
      member('worker' + (page * 100 + i), 'implementation', 'queue')));
    summary = compareConcern(g, JSON.parse(JSON.stringify(summary)));
    expect(JSON.stringify(summary).length).toBeLessThan(400);
  }
  expect(summary.checkedModules).toBe(10001);
  expect(concernState(summary,true,true)).toBe('single');
  const last = group(peer);
  const byWitness = new Map([['store', first.decisions[0]!], ['api', last.decisions[0]!]]);
  const end = compareConcern({ ...last, verified: { byWitness, pairs: [['store','api']] } }, summary);
  expect(concernState(end,true,true)).toBe('split');
});

test('one checked owner needs positive evidence and settled peers, excluding delegates and alternatives', () => {
  const g = group(owner, caller, member('mobile','caller','drop'), member('legacy','implementation','skip',true));
  expect(state(g,true,true)).toBe('single');
  expect(state(g,true,false)).toBe('unknown');
  expect(state(group({ ...owner, decisions: [] }),true,true)).toBe('unknown');
  expect(state(group(owner,member('other','candidate','drop')),true,true)).toBe('unknown');
  expect(state(group(caller),false,true)).toBe('unknown');
  expect(state(group(caller),true,true)).toBe('unowned');
});

test('empty declared jobs survive and operation namesakes stay separate', () => {
  const free = { ...row, ownerRuleId: null };
  const groups = groupConcerns([{ ...row, ownerModuleIds: ['store'] }, free, row, { ...free, anchorId: 'read' }]);
  expect(new Set(groups.map(g => g.key)).size).toBe(3);
  expect(state(groups[0]!)).toBe('unknown');
  const start = compareConcern(groups[0]!);
  const next = compareConcern(group({ ...owner, role: 'implementation' }), start);
  expect(next.checkedModules).toBe(1);
  expect(concernState(next,true,true)).toBe('single');
});
