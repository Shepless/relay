import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseMilestoneRoadmap, rollUpMilestone } from '../roadmap/Roadmap';

/** A milestone of two slices, where 02 needs 01. */
function milestone(tick01 = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-truth-'));
  const dir = path.join(root, '.relay', 'milestones', 'M1');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'roadmap.md');
  fs.writeFileSync(file, `# M1: First\n\n## Slices\n\n- [${tick01 ? 'x' : ' '}] \`01-a.md\` A\n- [ ] \`02-b.md\` B depends: \`01-a.md\`\n`);
  for (const name of ['01-a.md', '02-b.md']) {
    fs.writeFileSync(path.join(dir, name), `# ${name}\n\n## Goal\n\nA thing.\n\n## Acceptance\n\n- [ ] It works.\n`);
  }
  return { root, roadmap: parseMilestoneRoadmap(fs.readFileSync(file, 'utf8'), file), a: '.relay/milestones/M1/01-a.md' };
}

suite("Where a slice is, the engine's record is the truth", () => {
  test('a slice only approved (its receipt verified, its record waiting for review or merge) does not free the slices that need it', () => {
    const { root, roadmap, a } = milestone();
    const receipt = { spec: a, verdict: 'approved', checkPassed: true, files: ['src/a.ts'] } as never;
    const rolled = rollUpMilestone(root, roadmap, { receipts: [receipt], unfinished: new Set([a]) });
    const b = rolled.slices.find((slice) => slice.specFile === '02-b.md');
    assert.equal(b?.unblocked, false, 'it waits until 01 is merged');
    const merged = rollUpMilestone(root, parseMilestoneRoadmap(fs.readFileSync(roadmap.file, 'utf8'), roadmap.file), { merged: new Set([a]) });
    assert.equal(merged.slices.find((slice) => slice.specFile === '02-b.md')?.unblocked, true, 'merged, it is free to start');
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("a tick in the roadmap does not make a slice shipped while its record says it is not done", () => {
    const { root, roadmap, a } = milestone(true);
    const ticked = rollUpMilestone(root, roadmap, {});
    assert.equal(ticked.slices[0].status, 'shipped', 'with no record, the tick is what there is');
    const failed = rollUpMilestone(root, parseMilestoneRoadmap(fs.readFileSync(roadmap.file, 'utf8'), roadmap.file), { unfinished: new Set([a]) });
    assert.notEqual(failed.slices[0].status, 'shipped');
    assert.equal(failed.slices[1].unblocked, false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
