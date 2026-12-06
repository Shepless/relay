import * as fs from 'node:fs';
import { MAIN_TARGET, type ProductView } from '../shared/contracts/product';
import type { SliceDelivered, SliceRecord } from '../shared/contracts/slices';
import { profileEnv, profileRootOf } from './browser/agentBrowser';
import { proofOf } from './board/delivered';
import { resolveProjectCheck } from './checks/projectCheck';
import type { SliceSummary } from './core/sliceSummary';
import { coreOf } from './landing/settle';
import type { RuntimeHost } from './runtimeHost';

/**
 * THE environment every agent is started with, whatever its AI tool: its own command's, then its own profile root
 * (`profileEnv`, a folder made for it, by which the browsers it starts are ended with it), then, in a copy of a
 * project, the copy's own `docker compose` names.
 */
export function agentEnv(rt: RuntimeHost, session: { id: string; cwd?: string | null }, own: Record<string, string> | undefined): Record<string, string> {
  if (rt.profilesHome) {
    try {
      fs.mkdirSync(profileRootOf(rt.profilesHome, session.id), { recursive: true });
    } catch {
      // (the variable alone still finds what it starts)
    }
  }
  return {
    ...(own ?? {}),
    ...(rt.profilesHome ? profileEnv(rt.profilesHome, session.id) : {}),
    ...(rt.newCore.isCopy(session.cwd) ? rt.newCore.agentEnv(session.cwd) : {}),
  };
}

/** What `delivered` needs of a slice's new core reading (`coreOf`): its proof, and the backup its summary keeps. */
type Owned = { view: Pick<NonNullable<ReturnType<typeof coreOf>>['view'], 'proof'>; backup?: SliceSummary['backup'] };

/**
 * A done slice as the owner is shown it (Part E, the done card and Home's Done row): what it does now (its builder's
 * sentence), its proof (`proofOf`, the one rule), where it is ("Live in your running product" while the product runs
 * from the project, else "In your project"), whether the owner has opened it since, and the backup of their data
 * made just before it was added (B.3a), which Revert offers to put back. Null when it is not done. `known`: its record,
 * its new core's reading and whether it was seen, when the caller has read them already for every slice (the Roadmap).
 */
export function delivered(rt: RuntimeHost, project: string, specPath: string, checks: { met: number; total: number }, product: Pick<ProductView, 'run' | 'backups'>, known?: { record: SliceRecord; core: Owned | undefined; seen: boolean }): SliceDelivered | null {
  const record = known ? known.record : rt.sliceRecords.get(project, specPath);
  if (!record || record.state !== 'done') {
    return null;
  }
  // The backup Relay took as it added this slice's work. A slice of the pipeline's has its id on its event list,
  // written as it was taken (`Pipeline.backedUp`) and kept in its summary on its row, so its history is never read;
  // one built before has only its job's words to be found by
  const owned: Owned | undefined = known ? known.core : coreOf(rt, record);
  // (its job, for one built before the pipeline: its title and its proof)
  const run = !owned && record.runId ? rt.orchestration.getRun(record.runId) : undefined;
  const kept = owned?.backup;
  const title = owned ? undefined : run?.objective.split('\n')[0].slice(0, 120);
  const backup = kept ? (product.backups ?? []).find((one) => one.id === kept.id) : title ? (product.backups ?? []).find((one) => one.why === `before "${title}" reaches the product` && one.at <= (record.mergedAt ?? record.updatedAt)) : undefined;
  return {
    doesNow: record.doesNow ?? null,
    // (a slice of the pipeline's: the proof its event list gives, the one rule for it; never the old tables, where it has nothing)
    proof: owned ? owned.view.proof : run ? proofOf(rt.orchestration, run.id, checks) : '',
    where: product.run?.state === 'running' && product.run.target === MAIN_TARGET ? 'Live in your running product' : 'In your project',
    seen: known ? known.seen : rt.sliceRecords.seenAt(record.id) !== null,
    restore: backup ? { id: backup.id, at: backup.at } : null,
  };
}

/**
 * The command a project's builds are tested with, or undefined when it has none Relay knows of. On the new core,
 * once its baseline has run, it is the recipe's (what Relay itself ran and saw pass: tiktok's is `make test`,
 * which nothing else finds); otherwise the one found as before (`resolveProjectCheck`). Asked wherever something
 * is said or decided from whether the project has tests, so the two never disagree.
 */
export function testCommandOf(rt: RuntimeHost, project: string): string | undefined {
  const proved = rt.newCore.testCommand(project);
  return proved !== undefined ? (proved === 'none' ? undefined : proved) : (resolveProjectCheck(project).command ?? undefined);
}
