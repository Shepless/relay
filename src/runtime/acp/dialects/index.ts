import type { AcpDialect } from './AcpDialect';
import { claudeDialect } from './claude';

/** codex-acp. No session `_meta`; its sign-in state arrives as `_auth/status_update` notifications. */
export const codexDialect: AcpDialect = { kind: 'codex' };

/** Antigravity (`agy acp`). No session `_meta`; it ignores the folder filter when listing sessions. */
export const antigravityDialect: AcpDialect = { kind: 'antigravity' };

/** Any other runner that speaks the protocol. */
export const genericDialect: AcpDialect = { kind: 'generic' };

const DIALECTS: Record<string, AcpDialect> = { claude: claudeDialect, codex: codexDialect, antigravity: antigravityDialect };

export function dialectFor(runnerKind: string): AcpDialect {
  return Object.hasOwn(DIALECTS, runnerKind) ? DIALECTS[runnerKind] : genericDialect;
}

/** Which dialect a runner's command line belongs to, for runners configured by command only. */
export function runnerKindOfCommand(command: string, args: readonly string[]): string {
  const line = [command, ...args].join(' ').toLowerCase();
  if (line.includes('claude')) {
    return 'claude';
  }
  if (line.includes('codex')) {
    return 'codex';
  }
  if (/(^|[\s/])agy(\s|$)/.test(line) || line.includes('antigravity')) {
    return 'antigravity';
  }
  return 'generic';
}

export type { AcpDialect } from './AcpDialect';
