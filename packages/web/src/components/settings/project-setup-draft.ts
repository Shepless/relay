import { normalizeCheckCwd, normalizeCheckName, normalizeProjectChecks, setupConfig, type SetupConfig } from '@relay-v3/contract';
import type { OsName } from './OsChips';

export const ROOT_CWD = '.';

export interface CheckRow { readonly cwd: string; readonly command: string; readonly name?: string }
export interface MachineDraft { readonly command: string; readonly path: readonly string[]; readonly os: readonly OsName[] }
/** What the owner is editing on the Setup tab; machine setup is "off" while all three of its fields are empty. */
export interface SetupDraft {
  readonly workspaceCommand: string;
  readonly localFiles: readonly string[];
  readonly machine: MachineDraft;
  readonly checks: readonly CheckRow[];
}

export type SetupSection = 'Workspace setup' | 'Checks' | 'Local files' | 'Machine setup';

const NO_MACHINE: MachineDraft = { command: '', path: [], os: [] };

/** The check as the server stores it (a blank folder is the repository root, `./web/` is `web`, a name is lowercase and a blank one is none); a refused folder or name stays as typed. */
const normalizedCheck = (row: CheckRow): CheckRow => {
  const folder = normalizeCheckCwd(row.cwd.trim());
  const label = normalizeCheckName(row.name);
  const name = label.ok ? label.name : row.name?.trim();
  return { cwd: folder.ok ? folder.cwd : row.cwd.trim(), command: row.command.trim(), ...(name ? { name } : {}) };
};
const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((item, at) => item === b[at]);
const sameChecks = (a: readonly CheckRow[], b: readonly CheckRow[]) => a.length === b.length && a.every((row, at) => row.cwd === b[at]?.cwd && row.command === b[at]?.command && row.name === b[at]?.name);

export function draftOf(setup: SetupConfig, checks: readonly CheckRow[]): SetupDraft {
  return {
    workspaceCommand: setup.workspaceCommand ?? '',
    localFiles: setup.localFiles,
    machine: setup.machine === null ? NO_MACHINE : { command: setup.machine.command, path: setup.machine.path, os: setup.machine.os },
    checks,
  };
}

export const machineIsOff = (machine: MachineDraft): boolean => machine.command.trim() === '' && machine.path.length === 0 && machine.os.length === 0;

/** The machine setup the server stores for the draft: null when off, else the trimmed command with its folders and systems. */
const machineOf = (machine: MachineDraft): SetupConfig['machine'] => (machineIsOff(machine) ? null : { command: machine.command.trim(), path: machine.path, os: machine.os });
const workspaceOf = (text: string): string | null => (text.trim() === '' ? null : text.trim());

/** The sections whose draft differs from what is saved, in tab order. */
export function dirtySections(saved: SetupDraft, draft: SetupDraft): SetupSection[] {
  const sections: SetupSection[] = [];
  if (workspaceOf(saved.workspaceCommand) !== workspaceOf(draft.workspaceCommand)) sections.push('Workspace setup');
  if (!sameChecks(saved.checks, draft.checks.map(normalizedCheck))) sections.push('Checks');
  if (!sameList(saved.localFiles, draft.localFiles)) sections.push('Local files');
  const [a, b] = [machineOf(saved.machine), machineOf(draft.machine)];
  if (JSON.stringify(a) !== JSON.stringify(b)) sections.push('Machine setup');
  return sections;
}

/** A plain sentence for each section whose draft the server would refuse; an empty object means it can be saved. */
export function problemsOf(draft: SetupDraft): Partial<Record<SetupSection, string>> {
  const found: Partial<Record<SetupSection, string>> = {};
  const first = (result: { readonly ok: boolean; readonly issues?: readonly { readonly message: string }[] }) => (result.ok ? undefined : result.issues?.[0]?.message ?? 'Not valid');
  const workspace = first(setupConfig.shape.workspaceCommand.safeParse(workspaceOf(draft.workspaceCommand)));
  if (workspace) found['Workspace setup'] = workspace;
  const files = first(setupConfig.shape.localFiles.safeParse(draft.localFiles));
  if (files) found['Local files'] = files;
  if (draft.machine.command.trim() === '' && !machineIsOff(draft.machine)) found['Machine setup'] = 'Machine setup needs a command, or clear its folders and systems';
  else {
    const machine = first(setupConfig.shape.machine.safeParse(machineOf(draft.machine)));
    if (machine) found['Machine setup'] = machine;
  }
  // The server's own rule, so a check Save allows is never refused (unsafe folder, repeated check, blank command, bad name, too many).
  const checks = normalizeProjectChecks(draft.checks.map((row) => ({ cwd: row.cwd.trim(), command: row.command, name: row.name })));
  if (!checks.ok) found.Checks = checks.reason;
  return found;
}

export interface SetupSave {
  /** The `project.setup` `set` fields that changed, or null when none did. */
  readonly setup: { readonly op: 'set'; readonly workspaceCommand?: string | null; readonly localFiles?: readonly string[]; readonly machine?: SetupConfig['machine'] } | null;
  /** The `pipeline.tests` `set` checks, or null when they did not change. */
  readonly checks: readonly CheckRow[] | null;
}

/** Only what changed, so a save never overwrites another section edited elsewhere. */
export function savePayload(saved: SetupDraft, draft: SetupDraft): SetupSave {
  const dirty = dirtySections(saved, draft);
  const setup = {
    ...(dirty.includes('Workspace setup') ? { workspaceCommand: workspaceOf(draft.workspaceCommand) } : {}),
    ...(dirty.includes('Local files') ? { localFiles: draft.localFiles } : {}),
    ...(dirty.includes('Machine setup') ? { machine: machineOf(draft.machine) } : {}),
  };
  return {
    setup: Object.keys(setup).length === 0 ? null : { op: 'set', ...setup },
    checks: dirty.includes('Checks') ? draft.checks.map(normalizedCheck) : null,
  };
}
