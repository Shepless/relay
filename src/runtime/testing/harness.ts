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

  /** Opens a runtime on this world's database file; opening twice in a row is "a restart". */
  open(): Runtime {
    const runtime = new Runtime({ storePath: this.storePath, clock: this.clock, ids: this.ids, log: this.log });
    this.opened.push(runtime);
    return runtime;
  }

  warnings(event: string): LogFacts[] {
    return this.logged.filter((line) => line.level === 'warn' && line.event === event).map((line) => line.facts);
  }

  dispose(): void {
    for (const runtime of this.opened) {
      runtime.close();
    }
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
