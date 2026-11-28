import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { relayDir } from '../utils/RelayHome';
import { recordsRoot } from '../runtime/records';

/**
 * House rules: what every agent must follow, on any runner. `~/.relay/rules.md` holds the
 * rules shared by every project; a project's `.relay/rules.md` adds its own, which win
 * where the two differ. Given to each agent with its instructions.
 */

export interface RulesFile {
  path: string;
  scope: 'shared' | 'project';
  /** The project's folder name (project rules). */
  project?: string;
}

/** The shared rules file, then each project's. */
export function rulesFiles(workspaceFolders: string[], home = os.homedir()): RulesFile[] {
  return [
    { path: nodePath.join(relayDir(home), 'rules.md'), scope: 'shared' },
    ...workspaceFolders.map(ws => ({ path: nodePath.join(recordsRoot(ws), 'rules.md'), scope: 'project' as const, project: nodePath.basename(ws) })),
  ];
}

/** A rules file's text without its title and the template's comment lines; '' when it has no rules. */
function rulesOf(path: string): string {
  let text = '';
  try { text = fs.readFileSync(path, 'utf8'); } catch { return ''; }
  const body = text.replace(/<!--[\s\S]*?-->/g, '').replace(/^#\s+.*$/m, '').trim();
  return body;
}

/** What every agent is given: the shared rules, then the project's (which win where they differ). '' when there are none. */
export function houseRules(files: RulesFile[]): string {
  const parts = files.map(f => ({ f, text: rulesOf(f.path) })).filter(p => p.text);
  if (!parts.length) { return ''; }
  return [
    'House rules: follow them in all your work, whatever else you are asked. Where the project\'s rules and the shared ones differ, the project\'s win.',
    ...parts.map(({ f, text }) => `## ${f.scope === 'shared' ? 'Rules for every project' : `Rules for this project${f.project ? ` (${f.project})` : ''}`}\n\n${text}`),
  ].join('\n\n');
}

/** A new rules file: a title and a short guide (as a comment, never given to agents). */
export function rulesTemplate(scope: RulesFile['scope'], project?: string): string {
  return [
    `# House rules${scope === 'shared' ? ' (every project)' : ` (${project ?? 'this project'})`}`,
    '',
    '<!-- Rules every agent follows, on any runner. One rule per line or bullet: what to always or never do, and why.',
    scope === 'shared' ? '     These apply in every project; a project\'s .relay/rules.md adds to them and wins where they differ. -->'
      : '     They add to the shared rules (~/.relay/rules.md) and win where the two differ. -->',
    '',
    '',
  ].join('\n');
}
