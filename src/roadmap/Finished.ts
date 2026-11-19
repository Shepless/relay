/**
 * Whether the agent in charge has had its last word on a job that finished at `at`: its newest
 * reply began after the job's result reached it, and that reply has ended. Until then its chat is
 * not marked done: the result may not have reached it yet, or it may still be answering.
 */
export function hadLastWord(last: { state: string; startedAt: number | null; createdAt: number } | undefined, at: number): boolean {
  return !!last && last.state !== 'running' && last.state !== 'queued' && (last.startedAt ?? last.createdAt) >= at;
}
