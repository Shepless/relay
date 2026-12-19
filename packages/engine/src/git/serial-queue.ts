// Runs async jobs one at a time, in the order they were queued. Git's `worktree add` and `worktree prune` race when run
// together on one repository (one reads another's half-written `.git/worktrees/<id>/commondir`), so each repository
// gets its own queue; different repositories keep running in parallel.
export class SerialQueue {
  /** The tail of the queue. It never rejects, so one failed job cannot block the jobs behind it. */
  private tail: Promise<void> = Promise.resolve();

  /** Runs `job` after every job queued before it has finished, and resolves or rejects with its result. */
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.tail.then(job);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}
