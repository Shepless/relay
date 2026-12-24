// The live pipeline's train releases: cut by the owner (or, under `auto_on_milestone`, opened once a milestone's last
// slice is done), run on the project's release workflow to its gate, passed there by the owner's go (or by themselves, when the project releases by itself and the
// owner has not said "Not yet"). What drives them, one at a time each, is the coordinator's.
import type { Workflow } from '@relay-v3/contract';
import type { BlobStore, SqlConnection } from '@relay-v3/storage';
import { ProjectIntegrationsStore } from '../integrations/registry';
import { ReleaseRunner, type ReleaseAdapters, type ReleaseRunnerOptions } from '../release/runner';
import { hasOverwriteWarnings, hasProbeErrors, type ImageOverrides } from '../release/publish-plan';
import { ReleaseStore } from '../release/store';
import { ownerVersion } from '../release/version';
import { mailReleaseHold } from './release-mail';

const OPEN_RELEASES = 'SELECT id, state FROM releases WHERE released_at IS NULL';
const BY_ITSELF = "SELECT release_policy = 'auto_on_milestone' AS byItself FROM project_settings WHERE id = 1";
/** What a release carries until its publish pins the project's deployment afresh (anything but a JSON object). */
const UNPINNED_TARGET = 'none';
const NOT_YET = `SELECT json_extract(CASE WHEN json_valid(data_json) THEN data_json ELSE '{}' END, '$.notYet') AS notYet
  FROM releases WHERE id = ?`;

interface ReleasesOptions {
  readonly conn: SqlConnection;
  readonly adapters: ReleaseAdapters;
  /** The repository whose tags an owner's chosen version must not collide with; without it no version can be chosen. */
  readonly repoDir?: () => string;
  /** The host's workflows, as it last sent them: the release runs on the one of kind `release`. */
  readonly workflows: () => readonly Workflow[] | undefined;
  readonly now: () => number;
  /** Told once each release is released, right after that commits, with the milestones it finished. */
  readonly onReleased?: ReleaseRunnerOptions['onReleased'];
  /** Told once each release reaches its gate or is held. */
  readonly onStateChange?: ReleaseRunnerOptions['onStateChange'];
  /** Where a large hold report is kept (main.ts always gives it). */
  readonly blobs?: Pick<BlobStore, 'put'>;
  /** Wakes the Lead session a hold was mailed to, once the mail commits. */
  readonly onMail?: (sessionId: string) => void;
}

export class Releases {
  private readonly conn: SqlConnection;
  private readonly runner: ReleaseRunner;
  private readonly store: ReleaseStore;

  constructor(private readonly options: ReleasesOptions) {
    this.conn = options.conn;
    const { conn, adapters, now, onReleased, onStateChange } = options;
    // A gate this release passes by itself (`advance` says go at once) is no news to the owner: only a gate that waits on them is.
    const told: ReleaseRunnerOptions['onStateChange'] = (release, state, at) => {
      if (state === 'awaiting_gate' && this.byItself(release.id)) return;
      onStateChange?.(release, state, at);
    };
    // A hold is told once, as it happens: Lead is mailed it inside the hold's own transaction, so a hold re-driven or polled later never mails again.
    const mailHold: ReleaseRunnerOptions['mailHold'] = (release, at) => mailReleaseHold(conn, release, at, options.blobs);
    this.runner = new ReleaseRunner({ conn, adapters, now, ...(onReleased ? { onReleased } : {}), onStateChange: told, mailHold, ...(options.onMail ? { onMail: options.onMail } : {}) });
    this.store = new ReleaseStore(options.conn);
  }

  /** Releases not yet out: those still `pending` are to be prepared, those `held` wait for the owner, the rest driven. */
  open(): { id: string; state: string }[] {
    return this.conn.prepare(OPEN_RELEASES).all() as { id: string; state: string }[];
  }

  /** A slice is done: under `auto_on_milestone`, the id of its milestone's release when it was the last slice, else null. */
  sliceDone(sliceId: string): string | null {
    return this.conn.transaction(() => this.store.sync(sliceId, this.target(), this.options.now()));
  }

  /** The owner cuts a train of the slices ready now, at `version` when they chose one (`freeVersion`); its id, or null when none is ready. */
  cutTrain(title: string, version?: string): string | null {
    return this.conn.transaction(() => {
      const releaseId = this.store.cutTrain(this.target(), title, this.options.now());
      if (releaseId !== null && version !== undefined) this.store.setVersion(releaseId, version, this.options.now());
      return releaseId;
    });
  }

  /** `version` as `vX.Y.Z` once checked free for the open release `ref` (or for a train not yet cut). */
  async freeVersion(version: string, ref?: string): Promise<string> {
    if (!this.options.repoDir) throw new Error('This engine cannot choose release versions');
    const releaseId = ref === undefined ? null : this.store.openFor(ref);
    const release = releaseId === null ? undefined : this.store.load(releaseId);
    if (ref !== undefined && !release) throw new Error(`${ref} has no open release to version`);
    const claim = { releaseId: release?.id ?? '', idempotencyKey: release?.idempotencyKey ?? '' };
    return ownerVersion(this.conn, this.options.repoDir(), version, claim);
  }

  /** The owner's choice of the open release's version. */
  async setVersion(ref: string, version: string): Promise<void> {
    this.runner.setVersion(ref, await this.freeVersion(version, ref));
  }

  /** The owner's edit of an open release's notes. */
  editNotes(ref: string, notes: string): void {
    this.runner.editNotes(ref, notes);
  }

  /** Aborts the open release `ref` before git or the registry is touched; its id. */
  abortRelease(ref: string): string {
    return this.runner.abortRelease(ref);
  }

  /** Opens the release's run on the project's release workflow; false until the host has sent one. */
  prepare(releaseId: string): boolean {
    const workflow = this.options.workflows()?.find((candidate) => candidate.kind === 'release');
    if (!workflow) return false;
    this.runner.start(releaseId, workflow);
    return true;
  }

  /** The owner's answer at release `ref`'s gate (its id, or legacy its milestone's; or their dismissal of it), with any choice of images on go; on go, the release to drive on. */
  decide(ref: string, decision: 'go' | 'notYet' | 'dismiss', note?: string, imageOverrides?: ImageOverrides): string | null {
    this.runner.decide(ref, decision, note, imageOverrides);
    return decision === 'go' ? this.store.openFor(ref) : null;
  }

  /** The owner's choice of which companion images release `ref` pushes; the release's id. */
  setImages(ref: string, imageOverrides: ImageOverrides): string {
    return this.runner.setImages(ref, imageOverrides);
  }

  /** Asks the registry again about release `ref`'s images; the release to drive on, since an auto-release held for a failed probe may now go. */
  reprobe(ref: string): Promise<string> {
    return this.runner.reprobe(ref);
  }

  /** Retries release `ref` (its id, or legacy its milestone's) when it is held, its images planned again first; the release to drive on, else null. */
  async retryHeld(ref: string): Promise<string | null> {
    const releaseId = this.store.openFor(ref);
    if (releaseId === null || this.store.load(releaseId)?.state !== 'held') return null;
    await this.runner.retry(releaseId);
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
      this.runner.decide(release.id, 'go');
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

  private target(): string {
    const saved = new ProjectIntegrationsStore(this.conn).saved();
    return saved === null ? UNPINNED_TARGET : JSON.stringify(saved);
  }

  private byItself(releaseId: string): boolean {
    const row = this.conn.prepare(NOT_YET).get(releaseId) as { notYet: number | null } | undefined;
    const plan = this.store.publishPlan(releaseId);
    // A registry that could not be asked about some image, companion images not planned at all, or a changed image that would
    // overwrite an existing tag are the owner's to settle: an auto-release waits at its gate for them.
    return row !== undefined && this.releasesByItself() && row.notYet !== 1 && !this.runner.needsProbe(releaseId)
      && !hasProbeErrors(plan) && !hasOverwriteWarnings(plan);
  }

  private releasesByItself(): boolean {
    return (this.conn.prepare(BY_ITSELF).get() as { byItself: number }).byItself === 1;
  }
}
