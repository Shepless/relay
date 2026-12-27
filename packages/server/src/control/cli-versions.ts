// The newest published version of each AI CLI Relay installs on workers (the CLI packages themselves, never the ACP
// adapters a subscription tracks). npm is asked at most once an hour; a screen reads the last answer and never waits.
import { AI_CLI_PACKAGES } from '@relay-v3/storage/tool-installer';
import { latestPublished } from '../providers/version';
import type { ProviderTools } from '../providers/types';

const MAX_AGE_MS = 60 * 60_000;

export type CliVersions = () => readonly { readonly tool: keyof typeof AI_CLI_PACKAGES; readonly version: string }[];

export function createCliVersions(tools: Pick<ProviderTools, 'fetchJson'>, now: () => number, changed: () => void): CliVersions {
  const newest = new Map<keyof typeof AI_CLI_PACKAGES, string>();
  let askedAt: number | undefined;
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
    if (moved) changed();
  };
  return () => {
    if (askedAt === undefined || now() - askedAt > MAX_AGE_MS) {
      askedAt = now();
      void refresh();
    }
    return [...newest].map(([tool, version]) => ({ tool, version }));
  };
}
