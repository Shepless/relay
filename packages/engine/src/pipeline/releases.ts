// The live pipeline's milestone releases: opened once a milestone's last slice is done, run on the project's release
// workflow to its gate, passed there by the owner's go (or by themselves, when the project releases by itself and the
// owner has not said "Not yet"). What drives them, one at a time each, is the coordinator's.
import type { Workflow } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { ProjectIntegrationsStore } from '../integrations/registry';
import { ReleaseRunner, type ReleaseAdapters, type ReleaseRunnerOptions } from '../release/runner';
import { ReleaseStore, type ReleaseRow } from '../release/store';

const OPEN_RELEASES = 'SELECT id, state FROM releases WHERE released_at IS NULL';
const BY_ITSELF = 'SELECT release_by_itself AS byItself FROM project_settings WHERE id = 1';
/** What a release carries until its publish pins the project's deployment afresh (anything but a JSON object). */
const UNPINNED_TARGET = 'none';
const NOT_YET = `SELECT json_extract(CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END, '$.notYet') AS notYet
  FROM releases WHERE id = ?`;

interface ReleasesOptions {
  readonly conn: SqlConnection;
  readonly adapters: ReleaseAdapters;
  /** The host's workflows, as it last sent them: the release runs on the one of kind `release`. */
  readonly workflows: () => readonly Workflow[] | undefined;
  readonly now: () => number;
  /** Told once each release is released, right after that commits. */
  readonly onReleased?: (release: ReleaseRow) => void;
  /** Told once each release reaches its gate or is held. */
  readonly onStateChange?: ReleaseRunnerOptions['onStateChange'];
}

export class Releases {
  private readonly conn: SqlConnection;
  private readonly runner: ReleaseRunner;
  private readonly store: ReleaseStore;

  constructor(private readonly options: ReleasesOptions) {
    this.conn = options.conn;
    const { conn, adapters, now, onReleased, onStateChange } = options;
    // A gate this release passes by itself (`advance` says go at once) is no news to the owner: only a gate that waits on them is.
    const told: ReleaseRunnerOptions['onStateChange'] = onStateChange && ((release, state, at) => {
      if (state === 'awaiting_gate' && this.byItself(release.id)) return;
      onStateChange(release, state, at);
    });
    this.runner = new ReleaseRunner({ conn, adapters, now, ...(onReleased ? { onReleased } : {}), ...(told ? { onStateChange: told } : {}) });
    this.store = new ReleaseStore(options.conn);
  }

  /** Releases not yet out: those still `pending` are to be prepared, those `held` wait for the owner, the rest driven. */
  open(): { id: string; state: string }[] {
    return this.conn.prepare(OPEN_RELEASES).all() as { id: string; state: string }[];
  }

  /** A slice is done: the id of its milestone's release when it was the last slice, else null. */
  sliceDone(sliceId: string): string | null {
    const saved = new ProjectIntegrationsStore(this.conn).saved();
    const target = saved === null ? UNPINNED_TARGET : JSON.stringify(saved);
    return this.conn.transaction(() => this.store.sync(sliceId, target, this.options.now()));
  }

  /** Opens the release's run on the project's release workflow; false until the host has sent one. */
  prepare(releaseId: string): boolean {
    const workflow = this.options.workflows()?.find((candidate) => candidate.kind === 'release');
    if (!workflow) return false;
    this.runner.start(releaseId, workflow);
    return true;
  }

  /** The owner's answer at the milestone's release gate (or their dismissal of its open release); on go, the release to drive on. */
  decide(milestoneId: string, decision: 'go' | 'notYet' | 'dismiss', note?: string): string | null {
    this.runner.decide(milestoneId, decision, note);
    return decision === 'go' ? this.store.openFor(milestoneId) : null;
  }

  /** Retries the milestone's release when it is held; the release to drive on, else null. */
  retryHeld(milestoneId: string): string | null {
    const releaseId = this.store.openFor(milestoneId);
    if (releaseId === null || this.store.load(releaseId)?.state !== 'held') return null;
    this.runner.retry(releaseId);
    return releaseId;
  }

  /** Runs the release to its gate, and past it when it releases by itself, while `going()` holds. */
  async advance(releaseId: string, going: () => boolean): Promise<void> {
    while (going()) {
      const result = await this.runner.advance(releaseId);
      if (result.status === 'progressed') continue;
      if (result.status !== 'waiting' || !this.byItself(releaseId)) return;
      // An interrupted step waits too, with no gate to pass: nothing more runs now.
      const release = this.store.load(releaseId);
      if (release?.state !== 'awaiting_gate') return;
      this.runner.decide(release.milestoneId, 'go');
    }
  }

  /** Aborts a release step in flight (the watchdog reaped it); its step settles as a failure. */
  abort(dispatchId: string, reason: string): void {
    this.runner.abort(dispatchId, reason);
  }

  /** Ends the release step in flight as interrupted (the engine is stopping). */
  interrupt(dispatchId: string, reason: string): void {
    this.runner.interrupt(dispatchId, reason);
  }

  private byItself(releaseId: string): boolean {
    const { notYet } = this.conn.prepare(NOT_YET).get(releaseId) as { notYet: number | null };
    return this.releasesByItself() && notYet !== 1;
  }

  private releasesByItself(): boolean {
    return (this.conn.prepare(BY_ITSELF).get() as { byItself: number }).byItself === 1;
  }
}
