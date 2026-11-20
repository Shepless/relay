import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Runtime } from '../runtime/Runtime';
import type { HealthFinding, HealthReport } from '../shared/contracts/health';
import { log } from '../utils/Logger';

/** How often Relay looks at itself. */
const EVERY_MS = 3 * 60_000;
/** The first look, once work cut off by the last close has had time to be picked up. */
const FIRST_MS = 4 * 60_000;
/** A screen that takes this long to answer is slow. */
export const SLOW_MS = 1500;

/**
 * The host's side of Relay watching itself (see the runtime's `Health`): it looks every few minutes,
 * keeps what it found for the Dashboard, writes it to a file on this machine (ids, counts and times,
 * never content) and says it in Relay's log. Nothing is sent anywhere: a report is copied only when
 * the user asks, to paste where they choose.
 */
export function healthHost(context: vscode.ExtensionContext, runtime: Runtime, changed: () => void) {
  const enabled = () => vscode.workspace.getConfiguration('relay').get<boolean>('health.watch', true);
  const folder = path.join(context.globalStorageUri.fsPath, 'health');
  const file = path.join(folder, `health-${new Date().toISOString().slice(0, 7)}.jsonl`);
  let current: HealthFinding[] = [];
  const earlier: HealthFinding[] = [];
  let checkedAt: number | null = null;
  const version = String((context.extension.packageJSON as { version?: string }).version ?? '');

  const look = () => {
    if (!enabled()) {
      return;
    }
    let found: HealthFinding[];
    try {
      found = runtime.health.check(Date.now());
    } catch {
      log('[health] the check itself failed');
      return;
    }
    checkedAt = Date.now();
    const before = JSON.stringify(current.map((finding) => [finding.kind, finding.ids]));
    current = found;
    if (found.length) {
      earlier.unshift(...found);
      earlier.splice(50);
      for (const finding of found) {
        log(`[health] ${finding.severity} ${finding.kind} ${JSON.stringify({ count: finding.count, ids: finding.ids })}`);
      }
      try {
        fs.mkdirSync(folder, { recursive: true });
        fs.appendFileSync(file, found.map((finding) => JSON.stringify({ ...finding, version })).join('\n') + '\n');
      } catch {
        // (not written: it is still shown and logged)
      }
    }
    if (JSON.stringify(current.map((finding) => [finding.kind, finding.ids])) !== before) {
      changed();
    }
  };
  const first = setTimeout(look, FIRST_MS);
  const every = setInterval(look, EVERY_MS);
  context.subscriptions.push({ dispose: () => (clearTimeout(first), clearInterval(every)) });

  return {
    /** Something the host saw for itself: shown with the next look. */
    note(finding: Omit<HealthFinding, 'at'>): void {
      if (enabled()) {
        runtime.health.note(finding, Date.now());
      }
    },
    get(): HealthReport {
      return { now: current, earlier: earlier.filter((finding) => !current.includes(finding)), checkedAt, file: fs.existsSync(file) ? file : null };
    },
    /** Looks now, rather than at the next turn. */
    look(): HealthReport {
      look();
      return this.get();
    },
    /** A report to paste into an issue: what was found, Relay's and VS Code's versions, the platform. No paths, no names, no content. */
    async copy(): Promise<void> {
      const lines = [
        `Relay ${version} · VS Code ${vscode.version} · ${os.platform()} ${os.release()}`,
        `Checked ${checkedAt ? new Date(checkedAt).toISOString() : 'not yet'}`,
        '',
        ...[...current, ...earlier.filter((finding) => !current.includes(finding))].slice(0, 30).map((finding) => `- [${finding.severity}] ${finding.kind} ×${finding.count} at ${new Date(finding.at).toISOString()}: ${finding.what} (${finding.ids.join(', ')})`),
      ];
      await vscode.env.clipboard.writeText(lines.join('\n'));
      void vscode.window.showInformationMessage('Relay\'s health report is copied. It has ids, counts and times only: nothing you or an agent wrote.');
    },
    /** Puts what was found away until something is found again. */
    clear(): void {
      current = [];
      changed();
    },
  };
}
