import * as fs from 'node:fs';
import * as nodePath from 'node:path';

/**
 * Lines of a project's own agent files that a Relay before the new core wrote from its built-in team, and that now
 * tell an agent to use tools a project of the new core does not offer (docs/plans/v2-audit-2026-11-30.md, finding 4:
 * wan-editor's Lead was told "Build and review through `review_loop_start`"). Relay owns those lines: at each start
 * they are put in the words of the workflow there is now. Everything else in the file is the owner's, and kept.
 */
const OLD_LINES: [RegExp, string][] = [
  // (the whole old sentence, with its "for non-build or parallel tasks" tail, as an older Lead file has it)
  [
    /Build and review through `?review_loop_start`?(?: \([^)]*\))?(?:; for non-build or parallel tasks use [^.]*)?\./g,
    'Every change is a slice: write it with `slice_save` (with `lanes` globs when it should only touch some files) and start it with `slice_build`; Relay builds, tests, checks and merges it. Helpers you start with `task_create` and `worker_start` only look and answer.',
  ],
  [/Have reviewers sign off (?:a|the) spec[^.]*`?spec_signoff_start`?[^.]*\./g, 'A slice\'s plan is built as it is written: nobody signs it off first.'],
  // (any other mention of the old tools, by name)
  [/`review_loop_start`/g, '`slice_build`'],
  [/\breview_loop_start\b/g, 'slice_build'],
  [/`gate_create`/g, '`ask_user`'],
  [/\bgate_create\b/g, 'ask_user'],
];

/** An agent file's text in the words of the workflow there is now: unchanged when it has none of the old lines. */
export function currentWorkflowWords(text: string): string {
  return OLD_LINES.reduce((out, [old, now]) => out.replace(old, now), text);
}

/** Puts the old lines of every agent file in a folder in today's words. Returns the files changed. */
export function correctAgentFiles(folder: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(folder).filter((name) => name.endsWith('.agent.md'));
  } catch {
    return [];
  }
  const changed: string[] = [];
  for (const name of names) {
    const file = nodePath.join(folder, name);
    try {
      const text = fs.readFileSync(file, 'utf8');
      const now = currentWorkflowWords(text);
      if (now !== text) {
        fs.writeFileSync(file, now);
        changed.push(name);
      }
    } catch {
      // (a file that cannot be read or written is left as it is)
    }
  }
  return changed;
}

/**
 * The front matter of an installed built-in agent, with the access level the shipped one sets when the installed one
 * sets none (`read-only:` or `access:`). An installed file whose front matter was edited is never given the shipped
 * front matter whole (the owner's effort, or an older file's AI tool, model and fallbacks, are theirs), so a level added to a built-in later never
 * reached it (the audit's finding 13: the installed Researcher had no `read-only: true`). A level the owner chose is
 * written as `access:`, so a file with neither never had one chosen. Undefined when nothing is to be added.
 */
export function withShippedAccess(installed: string, shipped: string): string | undefined {
  const level = /^[ \t]*(read-only|access)[ \t]*:[ \t]*([^\r\n]*)$/im;
  const wanted = level.exec(shipped);
  if (!wanted || !wanted[2].trim()) {
    return undefined;
  }
  const existing = level.exec(installed);
  if (existing && existing[2].trim()) {
    return undefined;
  }
  const line = `${wanted[1].toLowerCase()}: ${wanted[2].trim()}`;
  const eol = /\r\n/.test(installed) ? '\r\n' : '\n';
  // (put just before the block's closing line)
  const end = installed.replace(/\r?\n---[ \t]*\r?\n?$/, '');
  return end === installed ? undefined : `${end}${eol}${line}${eol}---${eol}`;
}
