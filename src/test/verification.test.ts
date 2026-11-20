import * as assert from 'assert';

import { parseSliceSpec } from '../roadmap/Roadmap';
import {
  acceptanceItems, checkAcceptance, evidencePathProblem, parseAcceptanceClaims,
  type AcceptanceClaim, type AcceptanceItemRef,
} from '../roadmap/Verification';
import { fingerprint } from '../utils/Logger';

const SPEC = `---
title: Thing
---

# Thing

## Acceptance

- [ ] First item.
- [x] Second item.
- [ ] Third item.

## Notes

- [ ] not an item
`;

const items = (): AcceptanceItemRef[] => acceptanceItems(parseSliceSpec(SPEC, '/x/01-thing.md'));
const exists = (known: string[]) => (p: string) => known.includes(p);
const claim = (n: number, c: AcceptanceClaim['claim'], evidence: string[] = []): AcceptanceClaim => ({ n, claim: c, evidence });
const one = (c: AcceptanceClaim | undefined, opts: { checkPassed?: boolean; known?: string[] } = {}) =>
  checkAcceptance({ items: items().slice(0, 1), claims: c ? [c] : [], checkPassed: 'checkPassed' in opts ? opts.checkPassed : true, pathExists: exists(opts.known ?? ['src/a.ts', 'src/b.ts']) })[0];

suite('Verification', () => {
  test('acceptanceItems: numbered from 1, a fingerprint of the text and never the text', () => {
    const its = items();
    assert.deepStrictEqual(its.map(i => i.n), [1, 2, 3]);
    assert.strictEqual(its[0].hash, fingerprint('First item.'), 'same format as fingerprint()');
    assert.notStrictEqual(its[0].hash, its[2].hash);
    assert.ok(!JSON.stringify(its).includes('First item'));
  });

  test('parseAcceptanceClaims: the line format in any letter case; every other line ignored', () => {
    const claims = parseAcceptanceClaims([
      'Here is my verdict.',
      'ACCEPTANCE 1: MET (evidence: src/a.ts, `src/b.ts`, ./src/c.ts)',
      'acceptance 2: not met',
      '- Acceptance 3: Unknown',
      'AcCePtAnCe 4: MeT (EVIDENCE: x.ts)',
      'ACCEPTANCE 5: NOT-MET (evidence: y.ts)',
      'ACCEPTANCE 6: maybe',
      'The ACCEPTANCE 7: MET line in prose',
      'ACCEPTANCE x: MET',
      'ACCEPTANCE 0: MET',
      'ACCEPTANCE 8 MET',
    ].join('\r\n'));
    assert.deepStrictEqual(claims, [
      claim(1, 'met', ['src/a.ts', 'src/b.ts', 'src/c.ts']),
      claim(2, 'not-met'),
      claim(3, 'unknown'),
      claim(4, 'met', ['x.ts']),
      claim(5, 'not-met', ['y.ts']),
    ]);
    assert.deepStrictEqual(parseAcceptanceClaims(''), []);
  });

  test('a met claim with existing relative evidence and a passed check is met', () => {
    assert.deepStrictEqual(one(claim(1, 'met', ['src/a.ts', 'src/b.ts'])), { n: 1, hash: items()[0].hash, status: 'met', evidence: ['src/a.ts', 'src/b.ts'] });
  });

  test('reason no-claim: no claim, or a claim of unknown', () => {
    assert.deepStrictEqual([one(undefined).status, one(undefined).reason], ['unknown', 'no-claim']);
    assert.deepStrictEqual([one(claim(1, 'unknown', ['src/a.ts'])).status, one(claim(1, 'unknown')).reason], ['unknown', 'no-claim']);
  });

  test('reason claimed-not-met', () => {
    const r = one(claim(1, 'not-met', ['src/a.ts']));
    assert.deepStrictEqual([r.status, r.reason], ['not-met', 'claimed-not-met']);
  });

  test('reason no-evidence: met without any path', () => {
    const r = one(claim(1, 'met'));
    assert.deepStrictEqual([r.status, r.reason, r.evidence], ['unknown', 'no-evidence', []]);
  });

  test('reason evidence-missing: a path that does not exist (pathExists is the caller\'s)', () => {
    const asked: string[] = [];
    const r = checkAcceptance({ items: items().slice(0, 1), claims: [claim(1, 'met', ['src/a.ts', 'src/gone.ts'])], checkPassed: true, pathExists: p => { asked.push(p); return p === 'src/a.ts'; } })[0];
    assert.deepStrictEqual([r.status, r.reason], ['unknown', 'evidence-missing']);
    assert.deepStrictEqual(asked, ['src/a.ts', 'src/gone.ts']);
    const throws = checkAcceptance({ items: items().slice(0, 1), claims: [claim(1, 'met', ['src/a.ts'])], checkPassed: true, pathExists: () => { throw new Error('boom'); } })[0];
    assert.strictEqual(throws.reason, 'evidence-missing');
  });

  test('reason evidence-outside: absolute, ~, drive letter, .., empty segment, too long, bad characters; never asked about', () => {
    const outside = [
      '/etc/passwd', '~/.ssh/id_rsa', '~', 'C:/x.ts', 'c:\\x.ts', 'src\\a.ts', '../x.ts', 'src/../../x.ts', 'src/..',
      'src//a.ts', 'src/a.ts/', 'a'.repeat(201), 'src/a|b.ts', 'src/a`b.ts', 'src/a\nb.ts',
    ];
    for (const p of outside) {
      assert.ok(evidencePathProblem(p), p);
      let asked = false;
      const r = checkAcceptance({ items: items().slice(0, 1), claims: [claim(1, 'met', ['src/a.ts', p])], checkPassed: true, pathExists: q => { asked ||= q === p; return true; } })[0];
      assert.deepStrictEqual([r.status, r.reason], ['unknown', 'evidence-outside'], p);
      assert.ok(!asked, `pathExists was asked about ${p}`);
      assert.deepStrictEqual(r.evidence, ['src/a.ts'], 'only well-formed paths are kept');
    }
    assert.strictEqual(evidencePathProblem('a'.repeat(200)), undefined, '200 characters is fine');
    assert.strictEqual(evidencePathProblem('src/roadmap/Verification.ts'), undefined);
    assert.strictEqual(evidencePathProblem('.relay/x.md'), undefined);
  });

  test('reason check-not-passed: with a failed or missing check no item is met, whatever is claimed', () => {
    const allMet = items().map(i => claim(i.n, 'met', ['src/a.ts']));
    for (const checkPassed of [false, undefined]) {
      const rs = checkAcceptance({ items: items(), claims: allMet, checkPassed, pathExists: () => true });
      assert.ok(rs.every(r => r.status !== 'met'), String(checkPassed));
      assert.ok(rs.every(r => r.reason === 'check-not-passed'), String(checkPassed));
    }
    assert.strictEqual(one(claim(1, 'met', ['src/a.ts']), { checkPassed: undefined }).status, 'unknown');
    assert.strictEqual(one(undefined, { checkPassed: false }).reason, 'no-claim');
  });

  test('at most five evidence paths per item are kept and asked about', () => {
    const paths = ['a1', 'a2', 'a3', 'a4', 'a5', '/outside-sixth'];
    const asked: string[] = [];
    const r = checkAcceptance({ items: items().slice(0, 1), claims: [claim(1, 'met', paths)], checkPassed: true, pathExists: p => { asked.push(p); return true; } })[0];
    assert.strictEqual(r.status, 'met');
    assert.deepStrictEqual(r.evidence, paths.slice(0, 5));
    assert.deepStrictEqual(asked, paths.slice(0, 5));
  });

  test('a claim for an item the spec lacks is dropped; of two claims for one item the last counts', () => {
    const rs = checkAcceptance({
      items: items(),
      claims: [claim(1, 'not-met'), claim(9, 'met', ['src/a.ts']), claim(1, 'met', ['src/a.ts']), claim(2, 'met', ['src/a.ts']), claim(2, 'not-met')],
      checkPassed: true, pathExists: () => true,
    });
    assert.deepStrictEqual(rs.map(r => r.n), [1, 2, 3], 'item 9 is not in the spec');
    assert.deepStrictEqual(rs.map(r => r.status), ['met', 'not-met', 'unknown']);
    // (the same through the reply parser)
    const parsed = checkAcceptance({ items: items(), claims: parseAcceptanceClaims('ACCEPTANCE 3: NOT MET\nACCEPTANCE 3: MET (evidence: src/a.ts)\nACCEPTANCE 4: MET (evidence: src/a.ts)'), checkPassed: true, pathExists: () => true });
    assert.deepStrictEqual(parsed.map(r => r.status), ['unknown', 'unknown', 'met']);
  });
});
