import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

import { ACCESS_WORDS, RETIRED_AGENTS, unquote } from '../team/AgentDefinitions';
import { withShippedAccess } from './agentWords';
import { rulesTemplate } from '../team/HouseRules';
import { log } from '../utils/Logger';
import { relayDir } from '../utils/RelayHome';
import { LEGACY_BUILTIN_BODY_HASHES, LEGACY_BUILTIN_HASHES } from './legacyBuiltinHashes';

/** An agent file split into its front matter block (delimiters included) and its body. */
export function splitAgentDoc(text: string): { frontMatterBlock: string; body: string } | undefined {
  const m = /^(\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$))([\s\S]*)$/.exec(text);
  return m ? { frontMatterBlock: m[1], body: m[2] } : undefined;
}

/** Canonical shipped access level in a front matter block (`'read' | 'auto' | 'ask' | ''`). */
function shippedAccessLevel(frontMatterBlock: string): string {
  const accessMatch = /^[ \t]*access[ \t]*:[ \t]*([^\r\n]*)$/im.exec(frontMatterBlock);
  if (accessMatch) {
    const val = unquote(accessMatch[1]).toLowerCase();
    if (val && ACCESS_WORDS[val]) { return ACCESS_WORDS[val]; }
  }
  const readOnlyMatch = /^[ \t]*read-only[ \t]*:[ \t]*([^\r\n]*)$/im.exec(frontMatterBlock);
  if (readOnlyMatch && /^(true|yes|on)$/i.test(unquote(readOnlyMatch[1]))) {
    return 'read';
  }
  return '';
}

/** Write a file atomically via a sibling temp file (never ending in `.agent.md`) so concurrent readers never see partial contents. */
function writeAtomic(file: string, content: string): void {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const tmp = nodePath.join(nodePath.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // (already removed or never created)
    }
    throw error;
  }
}

/** SHA-256 of an agent body, line endings made `\n` and trimmed (blank lines around it do not count). */
export function bodyHash(body: string): string {
  return crypto.createHash('sha256').update(body.replace(/\r\n/g, '\n').trim()).digest('hex');
}

/** Where Relay records the hash of each built-in it wrote (`agents/Lead.agent.md` → sha256). */
const MANIFEST = '.builtins.json';

/** SHA-256 of a text with its line endings made `\n` (a checkout on Windows is the same file). */
export function builtinHash(text: string): string {
  return crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
}

/**
 * Relay's built-in team (Lead, Architect, UIDesigner, Coder, Reviewer, Researcher, Writer,
 * Security) and shared house rules, written to ~/.relay the
 * first time on a machine that has none. Later, a built-in the user never edited (its hash is
 * the one Relay wrote, or a shipped version's) is replaced by the current version; an edited
 * one is left alone, and a deleted one is not written again.
 */
/** Where Relay itself is installed: the extension's folder (a VS Code Uri) or the app's (a path). */
export type InstallRoot = string | { fsPath: string };
const rootPath = (root: InstallRoot) => (typeof root === 'string' ? root : root.fsPath);

export function installBuiltins(installRoot: InstallRoot, home = os.homedir()): void {
  // (test runs use agents of their own, on fake runners: the built-ins would start real ones)
  if (process.env.RELAY_TEST_NO_BUILTINS) { return; }
  syncBuiltins(nodePath.join(rootPath(installRoot), 'resources'), relayDir(home));
}

/** `installBuiltins` from a resources folder into a Relay folder (the tests call it directly). */
export function syncBuiltins(resources: string, relay: string): void {
  const manifestPath = nodePath.join(relay, MANIFEST);
  const manifest = readManifest(manifestPath);
  const before = JSON.stringify(manifest);
  sync(nodePath.join(resources, 'team-defaults'), nodePath.join(relay, 'agents'), '.agent.md', 'agents', manifest);
  syncRules(nodePath.join(resources, 'rules.md'), nodePath.join(relay, 'rules.md'), manifest);
  retire(relay, manifest);
  if (JSON.stringify(manifest) !== before) {
    try {
      writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    } catch (e) { log(`built-ins: could not write ${MANIFEST}: ${e}`); }
  }
}

/**
 * Built-ins Relay no longer ships: every workflow (those that built outside the roadmap went in stage 2, the owner's
 * choice 2026-11-28; the rest, Research, Paid run, Plan a milestone and Release, on 2026-11-29: the slice pipeline is
 * the only workflow, and releasing is its last step), and the agents in RETIRED_AGENTS (the Tester: since stage 4
 * Relay runs the tests and the Coder writes them). A copy that was never edited is removed; one the user changed is
 * theirs, and stays: an agent of their own, or a workflow file that nothing reads any more.
 */
const RETIRED_BUILTINS = ['workflows/feature.md', 'workflows/bugfix.md', 'workflows/pr.md', 'workflows/research.md', 'workflows/paid-run.md', 'workflows/plan-milestone.md', 'workflows/release.md', ...RETIRED_AGENTS.map(name => `agents/${name}.agent.md`)];

function retire(relay: string, manifest: Record<string, string>): void {
  for (const key of RETIRED_BUILTINS) {
    const target = nodePath.join(relay, key);
    try {
      if (!fs.existsSync(target)) { continue; }
      const current = builtinHash(fs.readFileSync(target, 'utf8'));
      if (current === manifest[key] || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current)) {
        fs.rmSync(target);
        delete manifest[key];
        delete manifest[`${key}#body`];
        delete manifest[`${key}#access`];
        log(`built-ins: removed ${key}, which Relay no longer ships`);
      }
    } catch (e) { log(`built-ins: could not remove ${key}: ${e}`); }
  }
}

/**
 * The shipped shared house rules (`resources/rules.md`), so every project gets them without
 * setting anything up. Written when the Relay folder has none (unless the user deleted the one
 * Relay wrote); replaced when untouched (Relay's own copy, a shipped version, or the empty
 * template the Rules command made); an edited file is the user's and is never overwritten.
 */
function syncRules(from: string, target: string, manifest: Record<string, string>): void {
  const key = 'rules.md';
  try {
    if (!fs.existsSync(from)) { return; }
    const next = fs.readFileSync(from, 'utf8');
    const nextHash = builtinHash(next);
    if (!fs.existsSync(target)) {
      if (manifest[key]) { return; } // (deleted by the user: stays deleted)
      writeAtomic(target, next);
      manifest[key] = builtinHash(fs.readFileSync(target, 'utf8'));
      log('built-ins: shared house rules written');
      return;
    }
    const current = builtinHash(fs.readFileSync(target, 'utf8'));
    if (current === nextHash) { manifest[key] = nextHash; return; }
    const untouched = current === manifest[key]
      || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current)
      || current === builtinHash(rulesTemplate('shared'));
    if (!untouched) { return; }
    writeAtomic(target, next);
    manifest[key] = nextHash;
    log('built-ins: updated the shared house rules');
  } catch (e) {
    log(`built-ins: could not write the shared house rules: ${e}`);
  }
}

/** Copy the built-ins into a folder with none installed yet; else update the untouched ones. */
function sync(from: string, to: string, suffix: string, what: string, manifest: Record<string, string>): void {
  try {
    const shipped = fs.readdirSync(from).filter(n => n.endsWith(suffix));
    // (a folder set up by a Relay that kept the manifest: a built-in it has no record of is new)
    const tracked = Object.keys(manifest).some(k => k.startsWith(`${what}/`));
    const hasShipped = fs.existsSync(to) && shipped.some(f => fs.existsSync(nodePath.join(to, f)));
    if (!tracked && !hasShipped) {
      fs.mkdirSync(to, { recursive: true });
      for (const f of shipped) {
        const target = nodePath.join(to, f);
        if (fs.existsSync(target)) { continue; }
        const raw = fs.readFileSync(nodePath.join(from, f), 'utf8');
        writeAtomic(target, raw);
        const written = fs.readFileSync(target, 'utf8');
        manifest[`${what}/${f}`] = builtinHash(written);
        const split = suffix === '.agent.md' ? splitAgentDoc(written) : undefined;
        if (split) {
          manifest[`${what}/${f}#body`] = bodyHash(split.body);
          manifest[`${what}/${f}#access`] = shippedAccessLevel(split.frontMatterBlock);
        }
      }
      log(`built-ins: ${what} written to ${to}`);
      return;
    }
    for (const f of shipped) {
      const key = `${what}/${f}`;
      const target = nodePath.join(to, f);
      if (!fs.existsSync(target)) {
        // Pre-manifest install where this built-in was absent: record it as deleted so later starts never resurrect it
        if (!tracked) {
          manifest[key] = 'deleted';
          continue;
        }
        // Already tracked in .builtins.json: deleted by the user, so it stays deleted
        if (manifest[key]) { continue; }
        const raw = fs.readFileSync(nodePath.join(from, f), 'utf8');
        writeAtomic(target, raw);
        const written = fs.readFileSync(target, 'utf8');
        manifest[key] = builtinHash(written);
        const split = suffix === '.agent.md' ? splitAgentDoc(written) : undefined;
        if (split) {
          manifest[`${key}#body`] = bodyHash(split.body);
          manifest[`${key}#access`] = shippedAccessLevel(split.frontMatterBlock);
        }
        log(`built-ins: added ${key}`);
        continue;
      }
      const next = fs.readFileSync(nodePath.join(from, f), 'utf8');
      const nextHash = builtinHash(next);
      const currentText = fs.readFileSync(target, 'utf8');
      const current = builtinHash(currentText);
      const nextSplit = suffix === '.agent.md' ? splitAgentDoc(next) : undefined;
      const nextBodyHash = nextSplit ? bodyHash(nextSplit.body) : undefined;
      const nextAccess = nextSplit ? shippedAccessLevel(nextSplit.frontMatterBlock) : undefined;
      if (current === nextHash) {
        manifest[key] = nextHash;
        if (nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; }
        if (nextAccess !== undefined) { manifest[`${key}#access`] = nextAccess; }
        continue;
      }
      const untouched = current === manifest[key] || (LEGACY_BUILTIN_HASHES[key] ?? []).includes(current);
      if (untouched) {
        writeAtomic(target, next);
        manifest[key] = nextHash;
        if (nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; }
        if (nextAccess !== undefined) { manifest[`${key}#access`] = nextAccess; }
        log(`built-ins: updated ${key}`);
        continue;
      }
      // Only the front matter edited (an effort, or an older file's AI tool, model or fallbacks): keep it, bring the body up to date.
      // An edited body is the user's: never overwritten
      let curSplit = nextSplit ? splitAgentDoc(currentText) : undefined;
      if (!nextSplit || !curSplit || !nextBodyHash) { continue; }
      const curBodyHash = bodyHash(curSplit.body);
      const bodyUnedited = curBodyHash === nextBodyHash || curBodyHash === manifest[`${key}#body`] || (LEGACY_BUILTIN_BODY_HASHES[key] ?? []).includes(curBodyHash);
      // (the access level the shipped one sets, when the edited front matter sets none and Relay hasn't already offered this access level)
      if (nextAccess !== undefined) {
        const alreadyOffered = manifest[`${key}#access`] === nextAccess || (manifest[`${key}#access`] === undefined && manifest[key] === nextHash);
        if (alreadyOffered) {
          manifest[`${key}#access`] = nextAccess;
        } else if (bodyUnedited) {
          const access = withShippedAccess(curSplit.frontMatterBlock, nextSplit.frontMatterBlock);
          if (access) {
            writeAtomic(target, access + curSplit.body);
            curSplit = { frontMatterBlock: access, body: curSplit.body };
            log(`built-ins: gave ${key} the access level it ships with (its front matter kept)`);
          }
          manifest[`${key}#access`] = nextAccess;
        }
      }
      if (curBodyHash === nextBodyHash) { manifest[`${key}#body`] = nextBodyHash; continue; }
      if (!bodyUnedited) { continue; }
      const eol = curSplit.frontMatterBlock.includes('\r\n') ? '\r\n' : '\n';
      const fm = /\r?\n$/.test(curSplit.frontMatterBlock) ? curSplit.frontMatterBlock : curSplit.frontMatterBlock + eol;
      writeAtomic(target, fm + nextSplit.body);
      manifest[`${key}#body`] = nextBodyHash;
      log(`built-ins: updated the instructions of ${key} (its front matter kept)`);
    }
  } catch (e) {
    log(`built-ins: could not write the built-in ${what}: ${e}`);
  }
}

/** A shipped built-in agent and how the shared folder's copy stands against it. */
export interface BuiltinAgentStatus {
  /** Canonical shipped filename stem, e.g. 'Lead'. */
  name: string;
  /** Shipped contents of resources/team-defaults/<Name>.agent.md. */
  shippedText: string;
  /** Target path <relayDir>/agents/<Name>.agent.md. */
  sharedFile: string;
  state: 'default' | 'modified' | 'deleted';
}

const AGENT_SUFFIX = '.agent.md';

/** `.builtins.json`, or `{}` when it is missing, not JSON, or not a plain object (an array, a number). */
function readManifest(manifestPath: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, string> : {};
  } catch { return {}; }
}

/** Whether the path itself is a symbolic link (dangling or not); never follows it. */
function isSymlink(file: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}
const teamDefaultsDir = (installRoot: InstallRoot) => nodePath.join(rootPath(installRoot), 'resources', 'team-defaults');

/** The shipped agent file names (`Lead.agent.md`); none when the folder cannot be read. */
function shippedAgentFiles(defaults: string): string[] {
  try { return fs.readdirSync(defaults).filter(n => n.endsWith(AGENT_SUFFIX)); } catch { return []; }
}

/**
 * `builtinAgentStatus` from a team-defaults folder into a Relay folder (the tests call it
 * directly). The name is only ever matched against the shipped listing, never joined into a
 * path as given, so `../x` or an absolute path cannot reach another file.
 */
export function agentStatusIn(defaults: string, relay: string, name: string): BuiltinAgentStatus | undefined {
  const file = shippedAgentFiles(defaults).find(f => f === `${name}${AGENT_SUFFIX}`);
  if (!file) { return undefined; }
  let shippedText: string;
  try { shippedText = fs.readFileSync(nodePath.join(defaults, file), 'utf8'); } catch { return undefined; }
  const sharedFile = nodePath.join(relay, 'agents', file);
  // (a symlink, even a dangling one, is never the shipped file: shown as modified, so a reset
  // asks first, and replaced by a regular file rather than written through)
  const link = isSymlink(sharedFile);
  let current: string | undefined;
  if (!link) { try { current = fs.readFileSync(sharedFile, 'utf8'); } catch { /* deleted */ } }
  const state = link ? 'modified' : current === undefined ? 'deleted' : builtinHash(current) === builtinHash(shippedText) ? 'default' : 'modified';
  return { name: file.slice(0, -AGENT_SUFFIX.length), shippedText, sharedFile, state };
}

/** `listBuiltinAgentStatuses` from a team-defaults folder into a Relay folder. */
export function agentStatusesIn(defaults: string, relay: string): BuiltinAgentStatus[] {
  return shippedAgentFiles(defaults)
    .map(f => agentStatusIn(defaults, relay, f.slice(0, -AGENT_SUFFIX.length)))
    .filter((s): s is BuiltinAgentStatus => !!s);
}

/**
 * `resetBuiltinAgent` from a team-defaults folder into a Relay folder: writes the shipped
 * text and records it in `.builtins.json` as `syncBuiltins` would, so later upgrades treat
 * the file as untouched (and a deleted one as tracked again). Returns what went wrong.
 */
export function resetAgentIn(defaults: string, relay: string, name: string): BuiltinAgentStatus | string {
  const status = agentStatusIn(defaults, relay, name);
  if (!status) { return `${name} is not one of Relay's built-in agents.`; }
  const key = `agents/${status.name}${AGENT_SUFFIX}`;
  const manifestPath = nodePath.join(relay, MANIFEST);
  try {
    // (the manifest is read, and checked, before the agent file is touched)
    const manifest = readManifest(manifestPath);
    if (isSymlink(status.sharedFile)) { fs.unlinkSync(status.sharedFile); }
    writeAtomic(status.sharedFile, status.shippedText);
    const written = fs.readFileSync(status.sharedFile, 'utf8');
    manifest[key] = builtinHash(written);
    const split = splitAgentDoc(written);
    if (split) {
      manifest[`${key}#body`] = bodyHash(split.body);
      manifest[`${key}#access`] = shippedAccessLevel(split.frontMatterBlock);
    } else {
      delete manifest[`${key}#body`];
      delete manifest[`${key}#access`];
    }
    writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  } catch (e) {
    log(`built-ins: could not reset ${key}: ${e}`);
    return `Could not reset ${status.name}: ${e instanceof Error ? e.message : String(e)}`;
  }
  log(`built-ins: reset ${key} to the shipped default`);
  return { ...status, state: 'default' };
}

/** A shipped built-in agent's status in the shared folder; undefined for any other name. */
export function builtinAgentStatus(extensionUri: InstallRoot, name: string, home = os.homedir()): BuiltinAgentStatus | undefined {
  return agentStatusIn(teamDefaultsDir(extensionUri), relayDir(home), name);
}

/** Every shipped built-in agent's status in the shared folder. */
export function listBuiltinAgentStatuses(extensionUri: InstallRoot, home = os.homedir()): BuiltinAgentStatus[] {
  return agentStatusesIn(teamDefaultsDir(extensionUri), relayDir(home));
}

/** Put a built-in agent in the shared folder back to its shipped default; an error string when it cannot. */
export function resetBuiltinAgent(extensionUri: InstallRoot, name: string, home = os.homedir()): BuiltinAgentStatus | string {
  return resetAgentIn(teamDefaultsDir(extensionUri), relayDir(home), name);
}
