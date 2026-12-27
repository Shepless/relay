// `relay worker ...`: pairs this Linux or macOS machine with a Relay server and runs it as a helper. The work itself is the
// separate `relay-worker` program; the pairing code is read from a hidden prompt and handed to it on standard input.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const USAGE = 'usage: relay worker join <server-url> | pair <server-url> | run | service install|status|uninstall';

export interface WorkerCliDeps {
  readonly out: (line: string) => void;
  /** Runs `relay-worker` with `args`, writing `input` to its standard input; resolves with its exit code. */
  readonly run: (args: readonly string[], input?: string) => Promise<number>;
  readonly readCode: () => Promise<string>;
  /** Whether this machine has been paired with a server. */
  readonly paired: () => boolean;
  readonly service: {
    install(): Promise<string | null>;
    status(): Promise<{ installed: boolean; enabled: boolean; active: boolean }>;
    uninstall(): Promise<void>;
  };
}

/** Asks for one line without echoing it; piped input is read the same way, with no terminal needed. */
export function readSecret(prompt: string, input: NodeJS.ReadableStream & { isTTY?: boolean }, output: NodeJS.WritableStream): Promise<string> {
  output.write(prompt);
  // readline echoes what is typed to its output, so it is given one that discards everything
  const silent = new Writable({ write: (_chunk, _encoding, next) => next() });
  const lines = createInterface({ input, output: silent, terminal: input.isTTY === true });
  return new Promise((done, fail) => {
    let answered = false;
    lines.once('line', (line) => {
      answered = true;
      lines.close();
      output.write('\n');
      done(line.trim());
    });
    lines.once('SIGINT', () => lines.close());
    lines.once('close', () => {
      if (!answered) fail(new Error('No pairing code was entered'));
    });
  });
}

async function pair(server: string, deps: WorkerCliDeps): Promise<number> {
  const code = await deps.readCode();
  if (code === '') return deps.out('No pairing code was entered.'), 1;
  const status = await deps.run(['pair', server], code);
  if (status === 0) deps.out('Run `relay worker service install` to keep this machine working in the background.');
  return status;
}

/** Waits for the owner's approval, then starts the background service, so one command leaves a working helper. */
async function join(server: string, deps: WorkerCliDeps): Promise<number> {
  const status = await deps.run(['join', server]);
  return status === 0 ? service('install', deps) : status;
}

async function service(action: string | undefined, deps: WorkerCliDeps): Promise<number> {
  if (action === 'install') {
    // unpaired, the daemon would only exit and be restarted for ever
    if (!deps.paired()) return deps.out('This machine is not paired; run `relay worker pair <server-url>` first.'), 1;
    const warning = await deps.service.install();
    deps.out('The Relay worker is installed as a user service and started.');
    deps.out('After adding a tool to this machine, run this again so Relay sees it straight away.');
    if (warning) deps.out(warning);
  } else if (action === 'status') {
    const status = await deps.service.status();
    deps.out(`installed: ${status.installed}\nenabled: ${status.enabled}\nactive: ${status.active}`);
  } else if (action === 'uninstall') {
    await deps.service.uninstall();
    deps.out('The Relay worker service is removed.');
  } else {
    return deps.out(USAGE), 1;
  }
  return 0;
}

export async function workerCommand(argv: readonly string[], deps: WorkerCliDeps): Promise<number> {
  const [command, argument, ...extra] = argv;
  // an extra argument may well be the pairing code: refuse it, and never repeat it back
  if (extra.length > 0) return deps.out(`${USAGE}\nThe pairing code is typed at the prompt, never on the command line.`), 1;
  if (command === 'join' && argument !== undefined) return join(argument, deps);
  if (command === 'pair' && argument !== undefined) return pair(argument, deps);
  if (command === 'run' && argument === undefined) return deps.run(['run']);
  if (command === 'service') return service(argument, deps);
  return deps.out(USAGE), 1;
}
