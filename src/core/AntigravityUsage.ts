import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';

import type { UsageLimit } from './AgentStatus';
import { parseAntigravityUsage } from './AntigravityUsageParse';
import { log, logError } from '../utils/Logger';

const TIMEOUT_MS = 30_000;
const MIN_INTERVAL_MS = 60_000;
const lastRun = new Map<string, number>();

/**
 * Antigravity's plan limits. Its agent protocol mode has no /usage, but its
 * print mode runs the built-in /usage command (no model call) and prints a
 * table, so this runs `<agy> -p /usage` in a scratch folder.
 */
export async function readAntigravityUsage(agyCommand: string, cwd: string, force = false): Promise<UsageLimit[] | undefined> {
  if (!force && Date.now() - (lastRun.get(agyCommand) ?? 0) < MIN_INTERVAL_MS) { return undefined; }
  lastRun.set(agyCommand, Date.now());
  await fs.mkdir(cwd, { recursive: true });
  return new Promise(resolve => {
    execFile(agyCommand, ['-p', '/usage'], { cwd, timeout: TIMEOUT_MS }, (err, stdout) => {
      if (err) { logError('Antigravity usage: agy -p /usage failed', err); resolve(undefined); return; }
      const limits = parseAntigravityUsage(stdout);
      log(`Antigravity usage: ${limits.map(l => `${l.label} ${l.usedPercent}%`).join(', ') || 'no limits in /usage output'}`);
      resolve(limits.length ? limits : undefined);
    });
  });
}
