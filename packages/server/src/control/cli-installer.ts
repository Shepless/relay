// Installs AI CLIs into Relay's own tools prefix (`~/.relay/tools`), so no `sudo` or Node-version-specific global
// folder is involved; `main.ts` puts `<prefix>/bin` on `PATH`, which is how the host probe then finds them.
import { AI_TOOL_LABELS, describeProblem, type RpcInput, type RpcOutput } from '@relay-v3/contract';
import { installAiCli, type DownloadScript } from '@relay-v3/storage/tool-installer';
import type { RunCommand } from '../updater/commands';
import { CodedError } from '../ws/project-served';

type InstallInput = Extract<RpcInput<'global.host.environment'>, { op: 'installCli' }>;
export type InstallableCli = InstallInput['clis'][number];
export type InstallResult = NonNullable<RpcOutput<'global.host.environment'>['installResults']>[number];

const MAX_ERROR = 500;

export interface CliInstallerDeps {
  readonly run: RunCommand;
  readonly toolsDir: string;
  readonly download?: DownloadScript;
  readonly mkdir: (dir: string) => Promise<unknown>;
}

async function installOne(deps: CliInstallerDeps, cli: InstallableCli): Promise<InstallResult> {
  try {
    await installAiCli(cli, {
      toolsDir: deps.toolsDir,
      ...(deps.download ? { download: deps.download } : {}),
      run: async (command, args, timeoutMs) => {
        const { code, output } = await deps.run(command, args, timeoutMs);
        if (code !== 0) throw new Error(output.trim() || `${command} exited with code ${code}`);
      },
    });
    return { cli, ok: true, error: null };
  } catch (error) {
    // the raw npm or download output is for the log, never the screen
    console.warn(`Could not install ${cli}`, (error instanceof Error ? error.message : String(error)).slice(-MAX_ERROR));
    const { body, nextStep } = describeProblem('tool_install_failed', { tool: AI_TOOL_LABELS[cli] });
    return { cli, ok: false, error: `${body} ${nextStep}` };
  }
}

/**
 * An installer that runs one install at a time: npm holds a lock on the prefix, so a second request while one is running
 * is rejected (`conflict`) instead of racing it. Each CLI installs in turn; one failing never stops the rest.
 */
export function cliInstallerOf(deps: CliInstallerDeps): (clis: readonly InstallableCli[]) => Promise<InstallResult[]> {
  let running = false;
  return async (clis) => {
    if (running) throw new CodedError('conflict', 'A CLI install is already running; wait for it to finish');
    running = true;
    try {
      await deps.mkdir(deps.toolsDir);
      const results: InstallResult[] = [];
      for (const cli of new Set(clis)) {
        results.push(await installOne(deps, cli));
      }
      return results;
    } finally {
      running = false;
    }
  };
}
