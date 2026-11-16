import * as fs from 'node:fs';
import * as nodePath from 'node:path';

/**
 * Adopting a project: the files other AI tools keep their agent setup in (Claude Code,
 * Codex, Gemini, Copilot, Cursor, the AGENTS.md convention), found so their rules, agents,
 * skills and knowledge can move to `.relay/` and the files then go.
 */

/** Folders whose contents are agent setup for another tool. */
const CONFIG_DIRS = ['.claude', '.codex', '.gemini', '.agents', '.cursor', '.github/instructions', '.github/prompts', '.github/chatmodes'];
/** Single files that are agent setup (any folder, for the instruction files). */
const CONFIG_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md'];
/** Never agent setup, never deleted: Claude Code's git worktrees, and folders that are not the project's. */
const NEVER = /(^|\/)(\.claude\/worktrees|node_modules|\.git|dist|out|build|\.venv|venv|__pycache__|\.vscode-test)(\/|$)/;

export interface ConfigFile {
  /** Path from the project root, with `/`. */
  rel: string;
  bytes: number;
  /** A symbolic link (to another tool's copy). */
  link?: boolean;
}

/** Whether a project path is another tool's agent setup (what adoption may delete). */
export function isAgentConfig(rel: string): boolean {
  const p = rel.split(nodePath.sep).join('/').replace(/^\.\//, '');
  if (!p || p.startsWith('..') || NEVER.test(p) || p.startsWith('.relay/')) { return false; }
  if (CONFIG_DIRS.some(d => p === d || p.startsWith(`${d}/`))) { return true; }
  const name = p.split('/').pop()!;
  return CONFIG_FILES.includes(p) || ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].includes(name);
}

/** Every agent-setup file in a project (instruction files in any folder a few levels down). */
export function findAgentConfig(root: string, maxFiles = 400): ConfigFile[] {
  const found: ConfigFile[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= maxFiles) { return; }
      const abs = nodePath.join(dir, e.name);
      const rel = nodePath.relative(root, abs).split(nodePath.sep).join('/');
      if (NEVER.test(rel) || rel.startsWith('.relay')) { continue; }
      if (e.isDirectory()) {
        // Inside a tool's folder everything counts; elsewhere only instruction files, a few levels down
        if (isAgentConfig(rel) || depth < 4) { walk(abs, depth + 1); }
      } else if ((e.isFile() || e.isSymbolicLink()) && isAgentConfig(rel)) {
        // (a link, e.g. .claude/skills/x → .agents/skills/x, is listed as itself: deleting it never touches its target)
        let bytes = 0;
        try { bytes = fs.lstatSync(abs).size; } catch { /* gone */ }
        found.push({ rel, bytes, link: e.isSymbolicLink() || undefined });
      }
    }
  };
  walk(root, 0);
  return found;
}

/** What the lead agent is asked: read the files, then propose the move to `.relay/` piece by piece. */
export function adoptionPrompt(project: string, files: ConfigFile[], sharedAgents: string[], root?: string): string {
  const linkTarget = (f: ConfigFile) => { try { return root ? fs.readlinkSync(nodePath.join(root, f.rel)) : 'another file'; } catch { return 'another file'; } };
  const k = (n: number) => (n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`);
  return [
    `Adopt ${project} into Relay. These files hold agent setup for other AI tools (Claude Code, Codex, Gemini, Copilot, Cursor):`,
    '',
    ...files.map(f => `- ${f.rel}${f.link ? ` (a link to ${linkTarget(f)}: delete it with the clean-up once the target is moved)` : ` (${k(f.bytes)})`}`),
    '',
    'Read every one of them. Then move what they say into Relay with your propose_* tools (I approve each card; never write or delete files yourself):',
    '1. House rules (propose_rules): the always / never rules and conventions every agent must follow in this project. Keep them short; leave out anything only about a particular tool (hooks, how Claude Code loads files, Codex settings).',
    `2. Agents (propose_agent): each distinct role. My shared team already has ${sharedAgents.join(', ') || 'no agents'}: when a role is one of those, propose a change for this project only (extends: that agent, with just what differs) instead of a new agent.`,
    '3. Skills (propose_skills): each skill folder (a SKILL.md, with any files beside it), moved as it is to .relay/skills/.',
    '4. Knowledge (propose_knowledge): area-specific guidance and reference (an area\'s AGENTS.md, design notes) as knowledge folders, using copy for existing files rather than retyping them. Every agent sees the list of all folders and looks things up, so do not give folders to general agents (Lead, Coder, Reviewer, ...): a folder an agent lists in knowledge: is one it OWNS, and Lead hands that subject\'s work to it. Give a folder to a specialist only when one should own that subject (propose that specialist, naming the subjects in its description). Small essentials every agent needs (a project overview) get everyone: true.',
    '5. Last, the clean-up (propose_cleanup): the files above whose content is now all in .relay/, and which can be deleted. Leave out any file you did not fully carry over, and say what was left out and why.',
    'If something does not fit any of these (it belongs in the repo\'s own docs, or is obsolete), tell me rather than dropping it silently.',
  ].join('\n');
}
