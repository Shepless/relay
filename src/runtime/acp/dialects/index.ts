import type { AcpDialect } from './AcpDialect';
import { claudeDialect } from './claude';

/** codex-acp. No session `_meta`; its sign-in state arrives as `_auth/status_update` notifications. */
export const codexDialect: AcpDialect = {
  kind: 'codex',
  // Codex has a read-only mode of its own, in which it also asks before changing anything
  modes: { read: ['read-only'], auto: ['agent'], ask: ['read-only'] },
  // Codex keeps conversations in a background service of its own, shared with its app and CLI. After
  // Relay's Codex process is closed, that service still counts the conversation as being written to
  // for a short while, and refuses a resume with reason `thread_active_writer`.
  // Measured on 2026-11-19 with codex-acp 2.7.0: still held at 32 s, released by 60 s.
  resumeBusyWaitMs: 90_000,
  resumeIsBusy(error) {
    return (error as { data?: { reason?: unknown } } | null)?.data?.reason === 'thread_active_writer';
  },
};

/** Antigravity (`agy acp`). No session `_meta`; it ignores the folder filter when listing sessions. */
// Measured on 2026-11-19: in "default" Antigravity wrote a file without asking Relay; in "plan" it did not
// write, still ran a command, and replied normally (it does not wait for a plan to be approved).
// Whether it asks Relay before it acts is its own user setting, `toolPermission` (`antigravitySettings.ts`, measured
// 2026-11-30): with "always-proceed" it asks nothing in any mode, so a chat that may only read is not run on it. With
// "request-review" it asks before every command and edit in "default", and Relay refuses what writes; in "plan" it
// first asks to write its own plan file, which a read-only chat is refused, and then it stops. So read only is "default".
// Every refusal Relay gave an Antigravity chat on 2026-11-30 ended its whole reply within 100 ms, with nothing said
// after it (22:36:39, 23:22:37 (Lead), 23:34:50 and 23:37:58; Claude Code's did not): a reply that ends in silence on
// a refused step is carried on once by Relay, on any tool (`SessionManager.carryOnAfter`).
export const antigravityDialect: AcpDialect = { kind: 'antigravity', modes: { read: ['default'], auto: ['auto'], ask: ['default'] } };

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
