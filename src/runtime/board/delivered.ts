import type { ReportedProof } from '../orchestration/Orchestrator';
import type { OrchestrationStore } from '../store/OrchestrationStore';

const andList = (names: string[]) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : (names[0] ?? ''));

/**
 * A done slice's proof, in one line (Part E, the done card): its new tests and the project's run on the final code,
 * how many of its checks are proven, and who checked it with what was fixed. "3 new tests, all 47 pass · 6 of 7
 * checks proven · checked by Reviewer and UIDesigner, 2 small fixes made". The one rule: read from the job's covering
 * tests, test runs, reviews and findings, and the slice's checks as ruled.
 */
export function proofOf(store: OrchestrationStore, runId: string, checks: { met: number; total: number }): string {
  const loop = store
    .listLoops(runId)
    .filter((one) => one.kind === 'review_loop')
    .at(-1);
  const passed = store
    .listChecks(runId)
    .filter((check) => check.state === 'passed')
    .at(-1);
  // (each check's covering test, the builder's latest word on it: new, or one that was already there)
  const covers = new Map<number, boolean>();
  for (const task of store.listTasks(runId).filter((one) => one.role === 'build')) {
    for (const cover of ((task.result ?? {}) as ReportedProof).covers ?? []) {
      covers.set(cover.item, cover.reused);
    }
  }
  const fresh = [...covers.values()].filter((reused) => !reused).length;
  const counted = passed?.passCount !== null && passed?.passCount !== undefined ? passed.passCount : null;
  const tests =
    loop?.config.noTests === true
      ? 'not proven by tests'
      : passed
        ? fresh
          ? `${fresh} new test${fresh === 1 ? '' : 's'}, ${counted !== null ? `all ${counted} pass` : 'all pass'}`
          : counted !== null
            ? `all ${counted} tests pass`
            : 'the tests pass'
        : '';
  const proven = checks.total ? `${checks.met} of ${checks.total} ${checks.total === 1 ? 'check' : 'checks'} proven` : '';
  const who = [...new Set(store.listReviews(runId).filter((review) => review.shard !== 'spec' && (!loop || review.createdAt >= loop.createdAt)).map((review) => review.reviewerAgent))];
  const fixed = loop ? store.listFindings({ loopId: loop.id }).filter((finding) => finding.state === 'fixed') : [];
  const fixes = fixed.length ? `${fixed.length} ${fixed.every((finding) => finding.severity === 'small') ? 'small ' : ''}fix${fixed.length === 1 ? '' : 'es'} made` : 'nothing to fix';
  return [tests, proven, who.length ? `checked by ${andList(who)}, ${fixes}` : ''].filter(Boolean).join(' · ');
}
