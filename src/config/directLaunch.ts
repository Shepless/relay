import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';

/**
 * An AI tool set to start through npx with an exact version (`npx @agentclientprotocol/claude-agent-acp@0.113.0`,
 * Relay's default for Claude Code) is started straight from that package's own program, with node, when npx has it
 * already (docs/plans/performance.md, "Owner's morning"): each agent started through npx kept an `npm exec` process and
 * a node wrapper alive beside it (about 50 MB) and took 2 to 7 s to start. The version stays exactly the one asked
 * for; any other command is left as it is (the owner's own setting wins); with no such package at hand, npx is used.
 */
export interface DirectLaunchDeps {
  /** npm's own folder, where npx keeps what it fetched (`~/.npm`). */
  npmHome?: string;
}

const PINNED = /^((?:@[^/@\s]+\/)?[^/@\s]+)@(\d+\.\d+\.\d+[\w.-]*)$/;
const found = new Map<string, string | null>();

/** The program of an exact version of a package that npx already fetched, or null: found once per run of Relay. */
export function npxProgram(spec: string, deps: DirectLaunchDeps = {}): string | null {
  const key = `${deps.npmHome ?? ''}\n${spec}`;
  if (found.has(key)) {
    return found.get(key) as string | null;
  }
  const pinned = PINNED.exec(spec);
  let program: string | null = null;
  if (pinned) {
    const [, name, version] = pinned;
    const home = nodePath.join(deps.npmHome ?? nodePath.join(os.homedir(), '.npm'), '_npx');
    let folders: string[] = [];
    try {
      folders = fs.readdirSync(home);
    } catch {
      folders = [];
    }
    for (const folder of folders) {
      const dir = nodePath.join(home, folder, 'node_modules', ...name.split('/'));
      try {
        const manifest = JSON.parse(fs.readFileSync(nodePath.join(dir, 'package.json'), 'utf8')) as { version?: string; bin?: string | Record<string, string> };
        const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin ? (manifest.bin[name.split('/').pop() as string] ?? Object.values(manifest.bin)[0]) : undefined;
        const file = bin ? nodePath.join(dir, bin) : undefined;
        if (manifest.version === version && file && fs.existsSync(file)) {
          program = file;
          break;
        }
      } catch {
        // (not this folder)
      }
    }
  }
  found.set(key, program);
  return program;
}

/** How an AI tool is started: straight with node when it is an exact npx package npx already has; else as it is set. */
export function directLaunch(command: string, args: readonly string[], deps: DirectLaunchDeps = {}): { command: string; args: string[] } {
  if (nodePath.basename(command) === 'npx' && args.length >= 1) {
    const at = args.findIndex((arg) => !arg.startsWith('-'));
    const flags = args.slice(0, at);
    // (only a plain `npx [-y] <package>@<version> [its own arguments]`)
    if (at >= 0 && flags.every((flag) => flag === '-y' || flag === '--yes')) {
      const program = npxProgram(args[at], deps);
      if (program) {
        return { command: 'node', args: [program, ...args.slice(at + 1)] };
      }
    }
  }
  return { command, args: [...args] };
}

/** For tests: forgets what was found. */
export function forgetPrograms(): void {
  found.clear();
}
