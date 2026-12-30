// The one workspace setup runner, identical on this computer and on a remote worker. A working copy keeps a small stamp
// outside its tracked tree: { settings fingerprint, the commit it was set up at, files placed }. Setup is owed when there is
// something to do and the stamp is missing, the settings changed, or HEAD moved by anything but the copy's own checkpointed
// work. The stamp is blanked before work starts and written only on success, so a failed or stopped run stays owed.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { SetupConfig } from '@relay-v3/contract';
import { revParse } from '../git/git';
import type { Leased } from '../pipeline/containment';
import { placeLocalFiles } from './local-files';
import { prepareMachineTools, type MachineTools } from './machine-tools';
import { runSetupCommand } from './setup-command';
import { setupEnv } from './setup-env';

export interface WorkspaceInput {
  /** The working copy. */
  readonly dir: string;
  /** Outside the tracked tree. */
  readonly stampFile: string;
  readonly setup: SetupConfig;
  /** This project's tools cache on this machine; required when Machine setup is configured. */
  readonly toolsRoot?: string | undefined;
  /** The main checkout; this computer only. */
  readonly projectRoot?: string | undefined;
  /** Where local files are copied from: the main checkout here, the unpacked staged folder on a worker. */
  readonly localFilesFrom?: string | undefined;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
}

export interface WorkspaceOptions {
  readonly signal?: AbortSignal | undefined;
  readonly onOutput?: (() => void) | undefined;
  /** Hears that setup really starts (once its slot is held): machine tools being built, or a workspace setup that is owed. */
  readonly onStart?: (() => void) | undefined;
  readonly onLaunch?: ((pid: number | undefined, cwd: string) => () => void) | undefined;
  /** A slot the setup waits for, only when it is owed: a copy already set up, or with nothing to set up, asks for none. */
  readonly lease?: Leased | undefined;
}

interface Stamp {
  readonly v: 1;
  readonly fingerprint: string;
  readonly commit: string;
  readonly placed: readonly string[];
}

const OWED = { fingerprint: '', commit: '' } as const;

async function readStamp(file: string): Promise<Stamp | null> {
  const text = await readFile(file, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as Partial<Stamp>;
    const { v, fingerprint, commit, placed } = parsed;
    const valid = v === 1 && typeof fingerprint === 'string' && typeof commit === 'string' && Array.isArray(placed) && placed.every((p) => typeof p === 'string');
    return valid ? { v, fingerprint, commit, placed } : null;
  } catch {
    return null; // a torn or foreign file is the same as no stamp
  }
}

async function writeStamp(file: string, stamp: Omit<Stamp, 'v'>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify({ v: 1, ...stamp }));
  await rename(`${file}.tmp`, file);
}

/** What preparing machine tools needs: everything but where the stamp is kept. */
type ToolsInput = Omit<WorkspaceInput, 'stampFile'>;

async function prepareTools(input: ToolsInput, options: WorkspaceOptions): Promise<MachineTools | null> {
  const { machine } = input.setup;
  if (!machine) return null;
  if (!input.toolsRoot) throw new Error('A tools folder is required when Machine setup is configured.');
  return prepareMachineTools(input.dir, machine.command, {
    toolsRoot: input.toolsRoot, platform: input.platform ?? process.platform, arch: input.arch ?? process.arch, ...options,
  });
}

const toolsFor = (input: ToolsInput, tools: MachineTools | null) =>
  tools && input.setup.machine ? { dir: tools.dir, path: input.setup.machine.path } : null;

/** The tools-only environment for a check or AI tool: no workspace or main-checkout variables. */
export async function commandEnv(input: ToolsInput, options: WorkspaceOptions = {}): Promise<Record<string, string>> {
  return setupEnv({ tools: toolsFor(input, await prepareTools(input, options)), inheritedPath: process.env.PATH });
}

/** Owed when there is something to do and the stamp is missing, for other settings, or at another commit. */
function isOwed(setup: SetupConfig, stamp: Stamp | null, fingerprint: string, head: string): boolean {
  const hasWork = setup.workspaceCommand !== null || setup.localFiles.length > 0 || (stamp?.placed.length ?? 0) > 0;
  return hasWork && !(stamp?.fingerprint === fingerprint && stamp.commit === head);
}

async function runSetup(input: WorkspaceInput, options: WorkspaceOptions, env: Record<string, string>, placedBefore: readonly string[]): Promise<string[]> {
  const { setup, dir } = input;
  // Runs even with nothing listed now, so files an earlier run placed are still removed (a worker gets no staged folder then).
  const placed = setup.localFiles.length > 0 || placedBefore.length > 0
    ? await placeLocalFiles({ source: input.localFilesFrom ?? input.projectRoot, target: dir, files: setup.localFiles, previouslyPlaced: placedBefore })
    : [];
  if (setup.workspaceCommand === null) return placed;
  const { onLaunch } = options;
  await runSetupCommand({
    command: setup.workspaceCommand, cwd: dir, failure: 'workspace_setup_failed', signal: options.signal, onOutput: options.onOutput,
    env: { ...env, ...setupEnv({ tools: null, inheritedPath: undefined, workspace: { path: dir, projectRoot: input.projectRoot } }) },
    ...(onLaunch ? { onLaunch: (pid: number | undefined) => onLaunch(pid, dir) } : {}),
  });
  return placed;
}

/** Brings the working copy up to date with its setup when owed; returns the environment checks and AI tools run with. */
export async function ensureWorkspace(input: WorkspaceInput, options: WorkspaceOptions = {}): Promise<{ env: Record<string, string>; ranSetup: boolean }> {
  const { setup, dir, stampFile } = input;
  const tools = await prepareTools(input, options);
  const env = setupEnv({ tools: toolsFor(input, tools), inheritedPath: process.env.PATH });
  const fingerprint = createHash('sha256').update(JSON.stringify([setup.workspaceCommand, tools?.key ?? null, setup.localFiles])).digest('hex');
  const head = await revParse(dir, 'HEAD');
  const stamp = await readStamp(stampFile);
  const placedBefore = stamp?.placed ?? [];
  if (!isOwed(setup, stamp, fingerprint, head)) return { env, ranSetup: false };

  const owed = async (): Promise<void> => {
    options.signal?.throwIfAborted();
    options.onStart?.();
    // Blank first, listing every path that may be placed: a crash or stop mid-run leaves setup owed and the files known.
    await writeStamp(stampFile, { ...OWED, placed: [...new Set([...placedBefore, ...setup.localFiles])] });
    const placed = await runSetup(input, options, env, placedBefore);
    await writeStamp(stampFile, { fingerprint, commit: head, placed });
  };
  if (!options.lease) await owed();
  else {
    // A lease wait cut short by the caller's stop ends with that stop, not with the lease's own refusal.
    await options.lease(owed, options.signal).catch((error: unknown) => {
      options.signal?.throwIfAborted();
      throw error;
    });
  }
  return { env, ranSetup: true };
}

/** After the copy's own work is committed: a current stamp follows HEAD, so that work does not count as foreign. */
export async function checkpointWorkspace(dir: string, stampFile: string): Promise<void> {
  const stamp = await readStamp(stampFile);
  if (stamp && stamp.fingerprint !== '') await writeStamp(stampFile, { ...stamp, commit: await revParse(dir, 'HEAD') });
}

/** Owes setup again at next use (a check could not run, or the copy was set up under an unknown state). */
export async function invalidateWorkspaceStamp(stampFile: string): Promise<void> {
  const stamp = await readStamp(stampFile);
  if (stamp) await writeStamp(stampFile, { ...OWED, placed: stamp.placed });
}
