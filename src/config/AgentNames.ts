/**
 * Relay's process / agent names, parsed in one place:
 *   `Reviewer`                  an agent (from its agent file), or a runner (`Claude Code`)
 *   `Reviewer@Claude Code`      the agent's hidden copy on another runner
 *   `Reviewer#2`                an extra instance of the agent (a process of its own)
 *   `Reviewer@Claude Code#2`    both
 */
export interface ParsedName { agent: string; runner?: string; instance?: number }

const NAME = /^(.*?)(?:@([^#]*))?(?:#(\d+))?$/;

export function parseName(name: string): ParsedName {
  const m = NAME.exec(name)!;
  return { agent: m[1], ...(m[2] ? { runner: m[2] } : {}), ...(m[3] ? { instance: Number(m[3]) } : {}) };
}

/** The agent: `Reviewer@Claude Code#2` → `Reviewer`. */
export function agentOfName(name: string): string {
  return parseName(name).agent;
}

/** Without the instance number: `Reviewer#2` → `Reviewer`, `Reviewer@Claude Code#2` → `Reviewer@Claude Code`. */
export function stripInstance(name: string): string {
  return name.replace(/#\d+$/, '');
}

/** The Team panel's key: the agent and its instance, without the runner copy (`Reviewer#2`). */
export function laneName(name: string): string {
  const p = parseName(name);
  return p.instance ? `${p.agent}#${p.instance}` : p.agent;
}

/** How a name is shown to the user: `Reviewer #2`. */
export function shownName(name: string): string {
  const p = parseName(name);
  return p.instance ? `${p.agent} #${p.instance}` : p.agent;
}

export function isInstance(name: string): boolean {
  return parseName(name).instance !== undefined;
}

/** Whether a name is a copy of an agent on this runner (`X@runner`, `X@runner#2`). */
export function isRunnerCopy(name: string, runner: string): boolean {
  return parseName(name).runner === runner;
}

/** A running process and the runner it was started on (its agent file's `agent:` then). */
export interface RunnerProcess { name: string; runner: string | undefined }

/**
 * Running processes whose agent file now names another runner (or is gone): an agent and its
 * instances (`Reviewer`, `Reviewer#2`), never a runner copy (`Reviewer@Codex`, always on that
 * runner). Decided from what runs, not from what changed, so a process that was busy at the
 * change, or an agent deleted and later restored, is still found. `stop`: free to stop now;
 * `wait`: a prompt runs or a chat or hand-off has claimed it, so it is retired after.
 */
export function staleRunnerProcesses(
  running: readonly RunnerProcess[],
  currentRunner: (agent: string) => string | undefined,
  canStop: (name: string) => boolean,
): { stop: string[]; wait: string[] } {
  const stale = new Set(running
    .filter(p => !parseName(p.name).runner && p.runner !== currentRunner(stripInstance(p.name)))
    .map(p => p.name));
  const names = [...stale];
  return { stop: names.filter(canStop), wait: names.filter(n => !canStop(n)) };
}
