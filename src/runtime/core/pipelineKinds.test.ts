import * as assert from 'node:assert/strict';
import { FINDING_KINDS } from '../../shared/findingKinds';
import { TOOLS } from '../orchestration/tools';
import { pipelineWorld, steps, verdictOf } from './pipelineFixture';
import type { LogEvent } from './sliceLog';

/** The kind a reviewer tags a finding with: kept in the slice's `verdict` event, optional, and one of five. */
suite('The new core: finding kinds', function () {
  this.timeout(120000);
  const w = pipelineWorld();
  const { events, startOn, build, merged } = w;
  const verdictFindings = () => events().filter((event): event is LogEvent<'verdict'> => event.kind === 'verdict').flatMap((event) => event.data.findings);

  test('a finding with a kind is stored with it, and one without reads back with none', async () => {
    w.world.agents.Critic.onDispatch = steps(verdictOf('approve_with_fixes', [{ text: 'No test for it.', severity: 'small', kind: 'missing_test' }, { text: 'Name the constant.', severity: 'small' }]));
    await startOn();
    await build();
    await merged();
    const [tagged, plain] = verdictFindings();
    assert.equal(tagged.kind, 'missing_test');
    assert.equal(plain.kind, undefined);
    assert.ok(!('kind' in plain));
  });

  test('the verdict tool names the five kinds and refuses a sixth', async () => {
    assert.deepEqual([...FINDING_KINDS], ['bug', 'missing_test', 'missed_file', 'unmet_check', 'style']);
    const tools = TOOLS;
    const verdict = tools.find((one) => one.name === 'verdict');
    assert.ok(verdict);
    const finding = (kind: string) => verdict.input.safeParse({ verdict: 'changes_needed', findings: [{ text: 'x', severity: 'must', kind }] });
    FINDING_KINDS.forEach((kind) => assert.ok(finding(kind).success, kind));
    assert.equal(finding('nit').success, false);
  });
});
