// Installs AI CLIs into Relay's own tools prefix (`~/.relay/tools`), so no `sudo` or Node-version-specific global
// folder is involved; `main.ts` puts `<prefix>/bin` on `PATH`, which is how the host probe then finds them.
import type { RpcInput, RpcOutput } from '@relay-v3/contract';
import type { RunCommand } from '../updater/commands';
import { CodedError } from '../ws/project-served';

type InstallInput = Extract<RpcInput<'global.host.environment'>, { op: 'installCli' }>;
export type InstallableCli = InstallInput['clis'][number];
export type InstallResult = NonNullable<RpcOutput<'global.host.environment'>['installResults']>[number];

const PACKAGES: Readonly<Record<InstallableCli, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  copilot: '@github/copilot',
};
const INSTALL_MS = 120_000;
const MAX_ERROR = 500;

export interface CliInstallerDeps {
  readonly run: RunCommand;
  readonly toolsDir: string;
  readonly mkdir: (dir: string) => Promise<unknown>;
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
        const { code, output } = await deps.run('npm', ['install', '--global', '--prefix', deps.toolsDir, '--no-audit', '--no-fund', PACKAGES[cli]], INSTALL_MS);
        results.push({ cli, ok: code === 0, error: code === 0 ? null : output.trim().slice(-MAX_ERROR) || `npm exited with code ${code}` });
      }
      return results;
    } finally {
      running = false;
    }
  };
}
