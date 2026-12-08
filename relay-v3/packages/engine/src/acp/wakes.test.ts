import type { SqlConnection } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import { WakeScheduler } from '../index';
import { dispatchProject } from './fixture';

/** A scheduler on the `lead` session whose deferred wakes run only when `settle` is awaited. */
function harness(fail = false): { conn: SqlConnection; scheduler: WakeScheduler; prompts: string[]; state: { busy: boolean }; mail(body: string, bodyHash?: string): void; settle(): Promise<void> } {
  const conn = dispatchProject();
  const blobs = { read: (hash: string) => `whole body of ${hash.slice(0, 4)}` };
  const queue: (() => void)[] = [];
  const prompts: string[] = [];
  const state = { busy: false };
  const scheduler = new WakeScheduler(conn, {
    busy: () => state.busy,
    deliver: (_session, prompt) => {
      prompts.push(prompt);
      return fail ? Promise.reject(new Error('runner unavailable')) : Promise.resolve();
    },
  }, blobs, (run) => queue.push(run), () => 9);
  return {
    conn, scheduler, prompts, state,
    mail(body, bodyHash) {
      conn.prepare(`INSERT INTO agent_mail (run_id, recipient_session_id, kind, body, body_hash, created_at, only_if_idle) VALUES ('r1', 'lead', 'report', ?, ?, 1, 1)`)
        .run(body, bodyHash ?? null);
      scheduler.notify('lead');
    },
    async settle() {
      while (queue.length > 0) {
        queue.shift()?.();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
}

const unread = (conn: SqlConnection): unknown => conn.prepare('SELECT count(*) AS n FROM agent_mail WHERE read_at IS NULL').get();

test('mail to a busy Lead waits, then all of it is delivered in one turn once the Lead is idle', async () => {
  const { conn, scheduler, prompts, state, mail, settle } = harness();
  state.busy = true;
  mail('Slice A merged');
  mail('Slice B failed');
  mail('Slice C lead-in…', 'c0ffee'.padEnd(64, '0')); // a large body, kept in a blob
  await settle();
  expect(prompts).toEqual([]);

  state.busy = false;
  scheduler.notify('lead');
  await settle();
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toMatch(/3 new messages[\s\S]*Slice A merged[\s\S]*Slice B failed[\s\S]*whole body of c0ff/);
  expect(unread(conn)).toEqual({ n: 0 });
});

test('a chat the owner stopped is never woken by mail, until the owner writes to it again', async () => {
  const { conn, scheduler, prompts, mail, settle } = harness();
  scheduler.ownerStopped('lead');
  mail('Slice A merged');
  await settle();
  expect(prompts).toEqual([]);
  expect(unread(conn)).toEqual({ n: 1 });

  scheduler.ownerSent('lead');
  scheduler.notify('lead');
  await settle();
  expect(prompts).toHaveLength(1);
});

test('a failed wake is not retried at once, and after 3 in a row the session is parked with its mail kept unread', async () => {
  const { conn, prompts, mail, settle } = harness(true);
  mail('Slice A merged');
  await settle();
  expect(prompts).toHaveLength(1);

  mail('Slice B merged');
  await settle();
  mail('Slice C merged');
  await settle();
  expect(prompts).toHaveLength(3);
  expect(conn.prepare("SELECT wake_failures AS failures FROM sessions WHERE id = 'lead'").get()).toEqual({ failures: 3 });

  mail('Slice D merged');
  await settle();
  expect(prompts).toHaveLength(3);
  expect(unread(conn)).toEqual({ n: 4 });
});
