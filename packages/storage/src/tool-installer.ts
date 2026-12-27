// The one place that knows how to install the AI CLIs into a tools folder without admin rights. The main Relay host
// and remote workers both call it, each passing its own command runner (the worker's supervises and scrubs the
// environment). Node only: no SQLite, so a worker can import it.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const AI_CLI_PACKAGES = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
  copilot: '@github/copilot',
} as const;
export type AiCli = keyof typeof AI_CLI_PACKAGES | 'agy';

const AGY_INSTALLER_URL = 'https://antigravity.google/cli/install.sh';
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_SCRIPT_BYTES = 2_000_000;
const AI_CLI_INSTALL_MS = 120_000;

/** Runs `command`; resolves once it exits 0, rejects with why it did not. */
type RunTool = (command: string, args: readonly string[], timeoutMs: number) => Promise<unknown>;
/** Saves the text at `url` to `file`. */
export type DownloadScript = (url: string, file: string) => Promise<void>;

export const downloadScript: DownloadScript = async (url, file) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length > MAX_SCRIPT_BYTES) throw new Error(`${url} is larger than expected`);
  await writeFile(file, body, { mode: 0o600 });
};

export interface AiCliInstall {
  readonly toolsDir: string;
  readonly run: RunTool;
  readonly download?: DownloadScript;
}

/** npm packages go under `<toolsDir>`; Antigravity's own script is fetched to a temp file (always removed) and put in `<toolsDir>/bin`. */
export async function installAiCli(cli: AiCli, { toolsDir, run, download = downloadScript }: AiCliInstall): Promise<void> {
  if (cli !== 'agy') {
    await run('npm', ['install', '--global', '--prefix', toolsDir, '--no-audit', '--no-fund', AI_CLI_PACKAGES[cli]], AI_CLI_INSTALL_MS);
    return;
  }
  const folder = await mkdtemp(join(tmpdir(), 'relay-installer-'));
  try {
    const file = join(folder, 'install.sh');
    await download(AGY_INSTALLER_URL, file);
    await run('bash', [file, '--dir', join(toolsDir, 'bin')], AI_CLI_INSTALL_MS);
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}
