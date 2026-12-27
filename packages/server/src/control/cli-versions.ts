// The newest published version of each AI CLI Relay installs on workers (the CLI packages themselves, never the ACP
// adapters a subscription tracks). npm is asked at most once an hour; a screen reads the last answer and never waits.
import { AI_CLI_PACKAGES } from '@relay-v3/storage/tool-installer';
import { latestPublished } from '../providers/version';
import type { ProviderTools } from '../providers/types';

const MAX_AGE_MS = 60 * 60_000;
/** An answer with no version at all (offline at boot, an npm hiccup) is retried this soon, not after the full hour. */
const RETRY_MS = 5 * 60_000;

export type CliVersions = () => readonly { readonly tool: keyof typeof AI_CLI_PACKAGES; readonly version: string }[];

export function createCliVersions(tools: Pick<ProviderTools, 'fetchJson'>, now: () => number, changed: () => void): CliVersions {
  const newest = new Map<keyof typeof AI_CLI_PACKAGES, string>();
  let nextAt = 0;
  let asking = false;
  const refresh = async (): Promise<void> => {
    const found = await Promise.all((Object.entries(AI_CLI_PACKAGES) as [keyof typeof AI_CLI_PACKAGES, string][])
      .map(async ([tool, name]) => [tool, await latestPublished(tools, 'npm', name)] as const));
    let moved = false;
    for (const [tool, version] of found) {
      if (version !== null && newest.get(tool) !== version) {
        newest.set(tool, version);
        moved = true;
      }
    }
    if (found.some(([, version]) => version !== null)) nextAt = now() + MAX_AGE_MS;
    if (moved) changed();
  };
  return () => {
    if (!asking && now() >= nextAt) {
      asking = true;
      nextAt = now() + RETRY_MS;
      void refresh().finally(() => { asking = false; });
    }
    return [...newest].map(([tool, version]) => ({ tool, version }));
  };
}
