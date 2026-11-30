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
// Measured again on 2026-11-30 with agy 1.5.20 (a scripted client, in a temporary folder): in "default", "accept-edits"
// and with `--sandbox` it ran `echo probe > file`, wrote a file with its own editing tool and wrote outside its folder,
// and sent no permission request at all; in "plan" it held back only because the model chose to (the owner's Lead, in
// "plan", ran `mv`, `find -delete` and Blender on files outside the project). Whether it asks is its own user setting
// (`toolPermission` in ~/.gemini/antigravity-cli/settings.json, "always-proceed" here); `agy acp` takes no setting of a
// session's own (`--settings` is refused) and nothing over the protocol changes it. So it cannot be held to read only.
export const antigravityDialect: AcpDialect = { kind: 'antigravity', modes: { read: ['plan', 'default'], auto: ['auto'], ask: ['default'] }, keepsReadOnly: false };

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
