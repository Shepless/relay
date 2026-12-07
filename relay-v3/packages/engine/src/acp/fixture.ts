// Test-only: never imported by a program.
import type { DispatchId } from '@relay-v3/contract';
import type { SqlConnection } from '@relay-v3/storage';
import { PassThrough } from 'node:stream';
import { addSlice, testProject } from '../pipeline/fixture';
import { JsonRpcPeer, type RpcHandlers } from './rpc';
import type { RunnerProcess } from './session';

export const DISPATCH = 'd1' as DispatchId;

/** A project with slice `s1`, its run `r1`, running dispatch `d1` of `stepType`, and the primary Lead session `lead`. */
export function dispatchProject(stepType = 'agent'): SqlConnection {
  const conn = testProject();
  addSlice(conn, 's1', 'active');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at)
      VALUES ('r1', 's1', 'Build it', '[]', 'active', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at)
      VALUES ('d1', 'r1', 'build', '${stepType}', 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, is_primary_lead, state, created_at, updated_at)
      VALUES ('lead', 'Lead', 'claude', 1, 'open', 1, 1);`);
  return conn;
}

/**
 * A runner child process in memory: what the engine writes to its stdin reaches `handlers`, and the runner speaks
 * back through `peer`. `kill` (or `exit`) ends it as a real exit would.
 */
export function mockRunner(pid: number, handlers: RpcHandlers): { child: RunnerProcess; peer: JsonRpcPeer; exit(): void } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const exits: (() => void)[] = [];
  const exit = (): void => {
    stdout.end();
    for (const listener of exits.splice(0)) listener();
  };
  const child: RunnerProcess = {
    pid, stdin, stdout,
    once: ((event: string, listener: () => void) => (event === 'exit' ? exits.push(listener) : 0)) as RunnerProcess['once'],
    kill: () => {
      exit();
      return true;
    },
  };
  return { child, peer: new JsonRpcPeer(stdin, stdout, handlers), exit };
}
