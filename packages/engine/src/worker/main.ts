// `relay-worker`: the standalone daemon on a helper machine. It needs no Relay database and no engine: a private
// pairing file, a folder for job files and one outbound connection. `relay worker` is the way people run it.
import { WORKER_LIMITS, type ServerFrame, type WorkerCapabilities } from '@relay-v3/contract';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { claimHome, prepareHome, readPairing, resetJobs, savePairing, workerHome } from './credential';
import { redeemPairingCode, runLink, type LinkOptions, type WorkerSession } from './link';
import { freshCapabilities, probeCapabilities } from './probe';

const USAGE = 'usage: relay-worker run | pair <server-url> (the pairing code is read from standard input)';

export interface WorkerDeps {
  readonly home: string;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly out: (line: string) => void;
  readonly signal: AbortSignal;
  readonly probe?: () => Promise<WorkerCapabilities>;
  readonly fetch?: typeof fetch;
  readonly open?: LinkOptions['open'];
  readonly lookup?: LinkOptions['lookup'];
}

async function readCode(stdin: WorkerDeps['stdin']): Promise<string> {
  let text = '';
  for await (const chunk of stdin) {
    text += String(chunk);
    if (text.includes('\n') || text.length > WORKER_LIMITS.code) break;
  }
  const code = (text.split('\n')[0] ?? '').trim();
  if (code === '') throw new Error('No pairing code was given on standard input');
  if (code.length > WORKER_LIMITS.code) throw new Error('That is too long to be a pairing code; copy just the code Relay shows');
  return code;
}

async function pair(server: string, deps: WorkerDeps): Promise<number> {
  const code = await readCode(deps.stdin);
  await prepareHome(deps.home); // first, so a folder that cannot be used does not cost the single-use code
  const identity = await redeemPairingCode(server, code, deps.fetch, deps.lookup);
  await savePairing(deps.home, { ...identity, server });
  deps.out(`Paired with ${server}.`);
  return 0;
}

/** This version runs no jobs yet, and says so rather than leaving the server waiting. */
function onFrame(frame: ServerFrame, session: WorkerSession): void {
  if (frame.type !== 'job.start') return;
  session.send({
    type: 'job.done', jobId: frame.jobId, status: 'failed', inputCommit: frame.inputCommit, resultCommit: null, exitCode: null,
    error: 'This worker version cannot run jobs yet',
  });
}

async function run(deps: WorkerDeps): Promise<number> {
  const pairing = await readPairing(deps.home);
  if (!pairing) return deps.out('This machine is not paired; run `relay worker pair <server-url>` first.'), 1;
  const claim = await claimHome(deps.home);
  if (!claim) return deps.out('A Relay worker is already running on this machine.'), 1;
  try {
    await resetJobs(deps.home);
    await runLink({
      pairing, capabilities: freshCapabilities(deps.probe ?? probeCapabilities), onFrame, log: deps.out, signal: deps.signal,
      ...(deps.open ? { open: deps.open } : {}), ...(deps.lookup ? { lookup: deps.lookup } : {}),
    });
    return 0;
  } finally {
    claim.release();
  }
}

export async function runWorker(argv: readonly string[], deps: WorkerDeps): Promise<number> {
  const [command = 'run', server, ...extra] = argv;
  if (command === 'run' && server === undefined) return run(deps);
  if (command === 'pair' && server !== undefined && extra.length === 0) return pair(server, deps);
  return deps.out(USAGE), 1;
}

// run only as the program itself (through the `current` symlink too), never when imported
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const stopping = new AbortController();
  // `on`, not `once`: Ctrl-C arrives twice (the terminal and `relay worker run`), and an unhandled second one would kill the cleanup
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => stopping.abort());
  runWorker(process.argv.slice(2), {
    home: workerHome(), stdin: process.stdin, out: (line) => void process.stdout.write(`${line}\n`), signal: stopping.signal,
  }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`relay-worker: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
