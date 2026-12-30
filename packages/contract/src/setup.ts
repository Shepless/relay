import { environmentOs, limited, relativePath } from './environment';
import { nullable, object, refine, string, type Infer } from './schema';

/** The variables Relay gives a setup command or check; nothing else is promised. */
export const SETUP_ENV = { projectRoot: 'PROJECT_ROOT', workspacePath: 'WORKSPACE_PATH', toolsDir: 'TOOLS_DIR' } as const;
export const SETUP_LIMITS = { command: 4000, toolPaths: 16, localFiles: 64, pathLength: 260, keyFiles: 16, keyFileBytes: 1_048_576 } as const;

const command = refine(string(), (value) => {
  if (value.includes('\0')) return 'a command may not contain NUL';
  const length = value.trim().length;
  if (value !== value.trim()) return 'a command may not start or end with spaces';
  return length >= 1 && length <= SETUP_LIMITS.command ? null : `a command must be 1–${SETUP_LIMITS.command} characters`;
});

const unique = <T>(what: string) => (items: readonly T[]): string | null => (new Set(items).size === items.length ? null : `${what} is listed twice`);

const paths = (max: number) => refine(limited(relativePath, max), unique('a path'));

export const machineSetup = object({
  command,
  /** Folders under the tools folder put on PATH, first wins. */
  path: paths(SETUP_LIMITS.toolPaths),
  /** Systems it supports; empty means any. */
  os: refine(limited(environmentOs, 3), unique('a system')),
});

export const setupConfig = object({
  machine: nullable(machineSetup),
  workspaceCommand: nullable(command),
  localFiles: paths(SETUP_LIMITS.localFiles),
});

export type MachineSetup = Infer<typeof machineSetup>;
export type SetupConfig = Infer<typeof setupConfig>;
