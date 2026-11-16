import * as vscode from 'vscode';

import { checkArea, checkSources, HealthIssue } from './KnowledgeHealth';
import { projectAreas, areaOwners } from './AgentKnowledge';
import { log, logError } from '../utils/Logger';

const STORE_KEY = 'relay.knowledgeHealth';
const DAY = 24 * 60 * 60 * 1000;

/**
 * Runs the free knowledge checks (code refs, age, notes, sources) for the project's folders:
 * soon after start, then daily, and on Relay: Check Knowledge. Keeps what it found for the
 * Team panel and for Refresh, which hands a folder's items to its owner to check and fix.
 */
export class KnowledgeHealthService implements vscode.Disposable {
  private issues: HealthIssue[];
  private checkedAt: number;
  private running: Promise<void> | undefined;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(private readonly state: vscode.Memento) {
    const saved = state.get<{ issues: HealthIssue[]; at: number }>(STORE_KEY);
    this.issues = saved?.issues ?? [];
    this.checkedAt = saved?.at ?? 0;
    // (soon after start when the last check is over a day old; then every day)
    this.timers.push(setTimeout(() => { if (Date.now() - this.checkedAt > DAY) { void this.check(); } }, 30_000));
    this.timers.push(setInterval(() => void this.check(), DAY));
  }

  list(): HealthIssue[] { return this.issues; }
  lastChecked(): number { return this.checkedAt; }

  /** Per folder: how many items to check, and who would refresh it. */
  summary(): Array<{ area: string; title: string; count: number; owner?: string }> {
    const areas = new Map(projectAreas().map(a => [a.name, a]));
    const owners = areaOwners();
    const counts = new Map<string, number>();
    for (const i of this.issues) { counts.set(i.area, (counts.get(i.area) ?? 0) + 1); }
    return [...counts].map(([area, count]) => ({ area, title: areas.get(area)?.title ?? area, count, owner: owners.get(area)?.[0] }));
  }

  /** Run every check (once at a time). */
  check(): Promise<void> {
    this.running ??= (async () => {
      const found: HealthIssue[] = [];
      const sources = vscode.workspace.getConfiguration('relay').get<boolean>('knowledge.checkSources', true);
      for (const area of projectAreas()) {
        try {
          found.push(...await checkArea(area, area.reviewEvery));
          if (sources) { found.push(...await checkSources(area)); }
        } catch (e) { logError(`knowledge health: ${area.name}`, e); }
      }
      this.issues = found;
      this.checkedAt = Date.now();
      void this.state.update(STORE_KEY, { issues: found, at: this.checkedAt });
      log(`knowledge health: ${found.length} item(s) to check`);
      this.changed.fire();
    })().finally(() => { this.running = undefined; });
    return this.running;
  }

  /** A folder's items done with (its refresh finished): they go until the next check. */
  clear(area: string, file?: string): void {
    this.issues = this.issues.filter(i => i.area !== area || (file !== undefined && i.file !== file));
    void this.state.update(STORE_KEY, { issues: this.issues, at: this.checkedAt });
    this.changed.fire();
  }

  dispose(): void {
    this.timers.forEach(t => clearTimeout(t));
    this.changed.dispose();
  }
}
