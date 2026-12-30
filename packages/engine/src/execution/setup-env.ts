// The variables a setup-related process sees, from one function. Everything that runs in a working copy gets the prepared
// tools (`TOOLS_DIR`, `PATH`); only Workspace setup also learns where the working copy and the main checkout are, so a
// check or AI tool can never lean on the owner's main folder (it would behave differently on a remote worker).
import { delimiter, join } from 'node:path';
import { SETUP_ENV } from '@relay-v3/contract';

export interface SetupEnvInput {
  /** The prepared tools folder and the folders in it to put on `PATH`; null when no Machine setup is configured. */
  readonly tools: { readonly dir: string; readonly path: readonly string[] } | null;
  readonly inheritedPath: string | undefined;
  /** Given only when running Workspace setup. `projectRoot` is left out on a remote worker. */
  readonly workspace?: { readonly path: string; readonly projectRoot?: string | undefined } | undefined;
}

export function setupEnv({ tools, inheritedPath, workspace }: SetupEnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  if (tools) {
    env[SETUP_ENV.toolsDir] = tools.dir;
    env.PATH = [...tools.path.map((entry) => join(tools.dir, entry)), ...(inheritedPath ? [inheritedPath] : [])].join(delimiter);
  }
  if (workspace) {
    env[SETUP_ENV.workspacePath] = workspace.path;
    if (workspace.projectRoot !== undefined) env[SETUP_ENV.projectRoot] = workspace.projectRoot;
  }
  return env;
}
