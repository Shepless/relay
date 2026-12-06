import type { SharedReading } from './runtimeTypes';
import type { RuntimeHost } from './runtimeHost';

/** Who each kind of AI tool says is signed in, when it has said. */
export function accounts(rt: RuntimeHost): Record<string, { label: string | null; email: string | null; plan: string | null }> {
  return Object.fromEntries(rt.signedIn);
}

/** What each AI tool said it offers, the last time Relay asked it (see `runners.probe`), here or in another project. */
export function offered(rt: RuntimeHost): { name: string; options: unknown[] }[] {
  const own = rt.journal
    .listInternalSessions()
    .filter((session) => Array.isArray(session.runner?.options))
    .map((session) => ({ name: session.agentName, options: session.runner?.options as unknown[], at: session.updatedAt }));
  const newest = new Map<string, { options: unknown[]; at: number }>();
  for (const entry of [...own, ...[...rt.offeredElsewhere].map(([name, value]) => ({ name, ...value }))]) {
    if ((newest.get(entry.name)?.at ?? -Infinity) <= entry.at) {
      newest.set(entry.name, { options: entry.options, at: entry.at });
    }
  }
  return [...newest].map(([name, value]) => ({ name, options: value.options }));
}

/** When the newest reading of what the AI tools offer was made, here or in another project: -Infinity when none was. */
export function offeredAt(rt: RuntimeHost): number {
  const own = rt.journal.listInternalSessions().filter((session) => Array.isArray(session.runner?.options));
  return Math.max(-Infinity, ...own.map((session) => session.updatedAt), ...[...rt.offeredElsewhere.values()].map((value) => value.at));
}

/** A reading another project made (see `SharedReading`): kept as this project's own, and not shared again. */
export function takeReading(rt: RuntimeHost, reading: SharedReading): void {
  if (reading.kind === 'usage') {
    // (a reading from a project still on an older Relay says nothing of being full: taken as a limit said by itself)
    rt.usage.note(reading.runnerKind, reading.limits, { full: reading.full === true, shared: true });
  } else if (reading.kind === 'offered') {
    rt.offeredElsewhere.set(reading.name, { options: reading.options, at: reading.at });
    rt.core.emit({ table: 'sessions', op: 'update', id: `offered:${reading.name}` });
  } else {
    rt.signedIn.set(reading.runnerKind, reading.account);
    rt.core.emit({ table: 'sessions', op: 'update', id: `account:${reading.runnerKind}` });
  }
}
