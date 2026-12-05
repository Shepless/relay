import { chatTitle } from '../../shared/title';
import * as assert from 'node:assert/strict';
import { NodeProcessInspector } from '../processes/ProcessSpawner';

export const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
// (asks the process table, so a process that has exited but is not yet reaped does not count as alive)
export const alive = (pid: number) => new NodeProcessInspector().inspect(pid) !== undefined;
export async function waitFor(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  // (a check that throws, such as reading a file the agent has not written yet, is simply not true yet)
  const holds = () => {
    try {
      return check();
    } catch {
      return false;
    }
  };
  while (!holds()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

export const chatTitleOf = (runner: Record<string, unknown> | null | undefined) => chatTitle({ runner: runner ?? null });
