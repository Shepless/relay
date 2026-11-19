import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Runtime } from '../Runtime';
import type { LogFacts, RuntimeLog } from '../store/StoreCore';

/** What runtime tests replace the outside world with: a clock that only moves when told, ids that count up, a log that remembers. */
export class TestWorld {
  time = 1000;
  private counter = 0;
  readonly logged: { level: 'info' | 'warn'; event: string; facts: LogFacts }[] = [];
  readonly dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-runtime-test-'));
  readonly storePath = path.join(this.dir, 'relay.db');
  private readonly opened: Runtime[] = [];

  readonly clock = { now: () => this.time };
  readonly ids = { next: () => `id-${++this.counter}` };
  readonly log: RuntimeLog = {
    info: (event, facts = {}) => void this.logged.push({ level: 'info', event, facts }),
    warn: (event, facts = {}) => void this.logged.push({ level: 'warn', event, facts }),
  };

  /** Extra arguments for the fake runner (see fakeAcpAgent.ts), and what a session is told first. */
  fakeArgs: string[] = [];
  preamble: string | undefined;

  /** Opens a runtime on this world's database file; opening twice in a row is "a restart". Its runner is the scripted fake. */
  open(): Runtime {
    const runtime = new Runtime({
      storePath: this.storePath,
      clock: this.clock,
      ids: this.ids,
      log: this.log,
      launchFor: () => ({ command: process.execPath, args: [path.join(__dirname, 'fakeAcpAgent.js'), ...this.fakeArgs], shell: 'none' }),
      preambleFor: () => this.preamble,
      timing: { stopGraceMs: 1500, termGraceMs: 1500, killGraceMs: 1500, pollMs: 20 },
    });
    this.opened.push(runtime);
    return runtime;
  }

  warnings(event: string): LogFacts[] {
    return this.logged.filter((line) => line.level === 'warn' && line.event === event).map((line) => line.facts);
  }

  events(event: string): LogFacts[] {
    return this.logged.filter((line) => line.event === event).map((line) => line.facts);
  }

  /** Closes every runtime this world opened, and the runners they started. */
  async shutdown(): Promise<void> {
    for (const runtime of this.opened.splice(0)) {
      await runtime.shutdown().catch(() => undefined);
    }
    this.dispose();
  }

  dispose(): void {
    for (const runtime of this.opened) {
      runtime.close();
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
