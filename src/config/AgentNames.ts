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
