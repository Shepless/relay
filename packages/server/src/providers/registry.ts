// The provider plugins by key: a built-in provider's own plugin, else the generic `acp` one, so any ACP tool is served.
import { RUNNERS, type SubscriptionPreset } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import { homedir } from 'node:os';
import { acpPlugin } from './acp';
import { probeAcp } from './acp-probe';
import { agyPlugin } from './agy';
import { claudePlugin } from './claude';
import { codexPlugin } from './codex';
import { resolveBinaryOnPath, runProgram } from './launch';
import type { ProviderPlugin, ProviderTools } from './types';

/** The built-in subscription a provider starts as, as storage defines it. */
type BuiltIn = GlobalStore['subscriptions']['builtIn'];

export class ProviderRegistry {
  private readonly plugins: ReadonlyMap<string, ProviderPlugin>;
  private readonly fallback: ProviderPlugin;

  constructor(private readonly tools: ProviderTools) {
    this.plugins = new Map([claudePlugin(tools), agyPlugin(tools), codexPlugin(tools)].map((plugin) => [plugin.key, plugin]));
    this.fallback = acpPlugin(tools);
  }

  /** The plugin serving `providerKey`: its own when built in, else the generic `acp` one. */
  get(providerKey: string): ProviderPlugin {
    return this.plugins.get(providerKey) ?? this.fallback;
  }

  /** A preset per built-in provider, launched as storage defines it, with whether its program is on this host's PATH. */
  presets(builtIn: BuiltIn): SubscriptionPreset[] {
    return RUNNERS.flatMap((key) => {
      const subscription = builtIn(key);
      if (!subscription) return [];
      const { id, label, providerKey, launch } = subscription;
      return [{
        id,
        label,
        providerKey,
        description: this.get(key).description ?? '',
        launch,
        signInCommand: subscription.signInCommand ?? null,
        installed: resolveBinaryOnPath(launch.command, this.tools.pathEnv),
      }];
    });
  }
}

async function fetchJson(url: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

/** The host's real tools: ACP probes, programs run without a shell, and JSON over HTTPS. */
export function nodeProviderTools(): ProviderTools {
  return { probe: probeAcp, run: runProgram, fetchJson, pathEnv: process.env['PATH'] ?? '', homeDir: homedir() };
}
