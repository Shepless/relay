import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { GitRunner } from '../git/Git';

/**
 * The message of every commit Relay makes in a project (the owner, 2026-11-30): a Conventional Commit subject,
 * `type: subject` or `type(scope): subject`, so a project with a rule for its commits takes Relay's as it takes
 * anybody's (tiktok's `tools/commit-check.sh` refused every commit the new core made: their subjects were slice
 * titles).
 *
 * - The type is worked out from what the commit is (`typeOf`): a slice that adds something is `feat`, one that puts
 *   something right `fix`, a Revert `revert`, only documents `docs`, only tests `test`; what Relay commits for itself
 *   (changes made outside Relay) is `chore`.
 * - The subject is the slice's title, shaped as such subjects are: no capital on an ordinary first word, no full stop
 *   at the end, 72 characters at most (a longer title is whole in the body).
 * - A scope is written only when the project's rule asks for one.
 *
 * Before it commits, Relay asks the project's own rule (`ruleOf`: its commit-msg hook) about the message, on a file
 * of the message alone. Refused, the message is reshaped once from what the rule said (a scope, a length, the case);
 * refused again, the first message is used all the same and the refusal is given back to be said. Nothing here ever
 * stops a commit or asks anybody, and the hook is never run by the commit itself.
 */
export interface Fitted {
  message: string;
  /** What the project's rule said against it, when it refused the reshaped one too: the commit is made anyway, and this is said. */
  refused?: string;
}

const TYPES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'build', 'ci', 'chore', 'revert', 'style'];
const CONVENTIONAL = new RegExp(`^(${TYPES.join('|')})(\\([^)]+\\))?!?: \\S`);
/** The longest subject Relay writes when no rule says otherwise. */
const MAX = 72;

const isDoc = (file: string) => /\.(md|mdx|rst|adoc)$/i.test(file) || /(^|\/)docs?\//i.test(file);
const isTest = (file: string) => /(^|\/)(tests?|__tests__|spec|e2e)\//i.test(file) || /[._-](test|spec)\.[a-z]+$/i.test(file) || /(^|\/)test_[^/]+\.py$/i.test(file);

/** The type of a slice's commit, from what the slice is and what it changed. */
export function typeOf(input: { title: string; reverts?: boolean; follows?: boolean; files?: readonly string[] }): string {
  const title = input.title.trim();
  const files = input.files ?? [];
  if (input.reverts || /^revert\b/i.test(title)) {
    return 'revert';
  }
  if (files.length && files.every(isDoc)) {
    return 'docs';
  }
  if (files.length && files.every(isTest)) {
    return 'test';
  }
  if (input.follows || /^(fix|fixes|fixed|repair|correct|stop|prevent|harden|patch|changes to)\b/i.test(title) || /\b(bug|crash|regression)\b/i.test(title)) {
    return 'fix';
  }
  if (/^(refactor|restructure|simplify|split|extract)\b/i.test(title)) {
    return 'refactor';
  }
  if (/^(tests? for|test)\b/i.test(title)) {
    return 'test';
  }
  if (/^(document|docs?)\b/i.test(title)) {
    return 'docs';
  }
  if (/^(remove|delete|drop|tidy|clean|rename|bump|upgrade|pin|update dependenc)/i.test(title)) {
    return 'chore';
  }
  return 'feat';
}

/** A title as the words after the colon: an ordinary first word loses its capital (a name such as "CDN" or "iOS" keeps its own), and a full stop at the end goes. */
function shaped(title: string, lower = false): string {
  const line = title.split('\n')[0].trim().replace(/\s+/g, ' ').replace(/[.。]+$/, '');
  const said = /^[A-Z][a-z']+(-[a-z']+)*(\s|$|[:,])/.test(line) ? line.charAt(0).toLowerCase() + line.slice(1) : line;
  return lower ? said.toLowerCase() : said;
}

/** Cut at a word, to fit: never in the middle of one, and never ending on a joining word's comma or colon. */
function cut(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  const at = text.lastIndexOf(' ', max);
  return (at > max / 2 ? text.slice(0, at) : text.slice(0, max)).replace(/[\s,:;(–-]+$/, '');
}

/** The subject line: `type(scope): title`, within `max` characters. A title that is already such a subject is kept as it is written. */
export function subjectOf(type: string, title: string, options: { scope?: string; max?: number; lower?: boolean } = {}): string {
  const max = options.max ?? MAX;
  const line = title.split('\n')[0].trim();
  if (CONVENTIONAL.test(line) && !options.scope && !options.lower) {
    return cut(line.replace(/[.。]+$/, ''), max);
  }
  // (the type says it already: "revert: add numbers", not "revert: revert Add numbers"; "fix: the crash", not "fix: fix the crash")
  const said = CONVENTIONAL.test(line) ? line.replace(/^[a-z]+(\([^)]+\))?!?:\s*/, '') : line;
  const bare = type === 'revert' ? said.replace(/^revert(s|ed)?:?\s+/i, '').replace(/^"(.+)"$/, '$1') : type === 'fix' ? said.replace(/^fix(es|ed)?:?\s+(?=\S)/i, '') : said;
  const head = `${type}${options.scope ? `(${options.scope})` : ''}: `;
  return `${head}${cut(shaped(bare, options.lower), Math.max(10, max - head.length))}`;
}

/** The whole message: the subject, then the title whole when it did not fit, then what else is to be said. */
function messageOf(type: string, title: string, body: string | undefined, options: { scope?: string; max?: number; lower?: boolean } = {}): string {
  const subject = subjectOf(type, title, options);
  const whole = title.split('\n')[0].trim();
  const fits = !/\s/.test(whole) || subject.toLowerCase().endsWith(shaped(whole).toLowerCase().split(' ').slice(-3).join(' '));
  return [subject, ...(fits ? [] : [whole]), ...(body?.trim() ? [body.trim()] : [])].join('\n\n');
}

/** The project's own rule for commit messages, as something that can be asked: its commit-msg hook, where git is set to look for it or where projects keep one. */
export async function ruleOf(git: GitRunner, folder: string): Promise<{ hook: string; top: string } | undefined> {
  const top = (await git.run(folder, ['rev-parse', '--show-toplevel'])).stdout.trim() || folder;
  const at = await git.run(top, ['rev-parse', '--git-path', 'hooks/commit-msg']);
  const places = [...(at.code === 0 && at.stdout.trim() ? [path.resolve(top, at.stdout.trim())] : []), path.join(top, '.githooks', 'commit-msg'), path.join(top, '.husky', 'commit-msg')];
  for (const hook of places) {
    try {
      if (fs.statSync(hook).isFile()) {
        return { hook, top };
      }
    } catch {
      // (not there: the next place)
    }
  }
  return undefined;
}

/**
 * What a project's commit-msg hook says against a message, in its own words; empty when it lets it through. The hook
 * is given a file of its own that holds the message and nothing else, and what it may write there is thrown away.
 */
export function refusedBy(hook: string, cwd: string, message: string): Promise<string> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-msg-')), 'COMMIT_EDITMSG');
  fs.writeFileSync(file, `${message.trim()}\n`);
  let runs = false;
  try {
    fs.accessSync(hook, fs.constants.X_OK);
    runs = true;
  } catch {
    // (kept in the project without being made runnable, as husky's are: run by the shell)
  }
  return new Promise((resolve) => {
    execFile(runs ? hook : 'sh', runs ? [file] : [hook, file], { cwd, timeout: 30_000 }, (error, stdout, stderr) => {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
      resolve(error ? `${stderr}\n${stdout}`.trim().slice(0, 2000) || `it stopped with ${String((error as { code?: unknown }).code ?? 'an error')}` : '');
    });
  });
}

/** The scope a rule would take for these files: one it names, when it names them; else the part of the project most of them are in. */
function scopeFor(refusal: string, files: readonly string[]): string {
  const allowed = /scopes?\b[^a-z0-9|]{0,20}((?:[a-z0-9_.-]+\|)+[a-z0-9_.-]+)/i.exec(refusal)?.[1]?.split('|') ?? [];
  const counted = new Map<string, number>();
  for (const file of files) {
    for (const part of file.split('/').slice(0, -1).slice(0, 2)) {
      const name = part.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      if (name) {
        counted.set(name, (counted.get(name) ?? 0) + 1);
      }
    }
  }
  const mine = [...counted].sort((a, b) => b[1] - a[1]).map(([name]) => name);
  if (allowed.length) {
    return mine.find((name) => allowed.includes(name)) ?? ['main', 'core', 'app', 'repo', 'project', 'misc', 'general'].find((name) => allowed.includes(name)) ?? allowed[0];
  }
  return mine[0] ?? 'project';
}

/** The message reshaped from what the rule said against it: a scope where it asks for one, its own length, lower case. All three when it gave no reason Relay can read. */
function reshaped(type: string, title: string, body: string | undefined, refusal: string, files: readonly string[]): string {
  const wantsScope = /scope|\w\(\w+\)/i.test(refusal);
  const limit = [...refusal.matchAll(/\b(\d{2,3})\b/g)].map((found) => Number(found[1])).filter((n) => n >= 20 && n <= 120);
  const wantsLength = /characters|chars\b|too long|length|limit|max/i.test(refusal) && limit.length > 0;
  const wantsLower = /lower-?case|sentence-?case|capital/i.test(refusal);
  const unread = !wantsScope && !wantsLength && !wantsLower;
  return messageOf(type, title, body, {
    ...(wantsScope || unread ? { scope: scopeFor(refusal, files) } : {}),
    ...(wantsLength ? { max: Math.min(...limit) } : unread ? { max: 50 } : {}),
    ...(wantsLower || unread ? { lower: true } : {}),
  });
}

/**
 * The message Relay commits with in `folder` (see the top of this file): written as a Conventional Commit, asked of
 * the project's own rule, reshaped once when refused. `refused` is set only when the rule refused both.
 */
export async function fitMessage(git: GitRunner, folder: string, input: { type: string; title: string; body?: string; files?: readonly string[] }): Promise<Fitted> {
  const first = messageOf(input.type, input.title, input.body);
  const rule = await ruleOf(git, folder).catch(() => undefined);
  if (!rule) {
    return { message: first };
  }
  const why = await refusedBy(rule.hook, rule.top, first);
  if (!why) {
    return { message: first };
  }
  const second = reshaped(input.type, input.title, input.body, why, input.files ?? []);
  if (second !== first) {
    const still = await refusedBy(rule.hook, rule.top, second);
    if (!still) {
      return { message: second };
    }
    return { message: first, refused: still.split('\n').find((line) => line.trim())?.trim().slice(0, 300) ?? '' };
  }
  return { message: first, refused: why.split('\n').find((line) => line.trim())?.trim().slice(0, 300) ?? '' };
}
