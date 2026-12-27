// `relay-worker`: the standalone daemon on a helper machine. It needs no Relay database and no engine: a private
// pairing file, a folder for job files and one outbound connection. `relay worker` is the way people run it.
import { WORKER_LIMITS, type ServerFrame, type WorkerAiTool, type WorkerCapabilities } from '@relay-v3/contract';
import { realpathSync } from 'node:fs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { relayMcpCommand } from '../execution/agent-launch';
import { createWorkerAgents } from './agent';
import { createAgentJobs } from './agent-jobs';
import { createCheckJobs } from './check-jobs';
import { createWorkerJobs } from './jobs';
import { claimHome, prepareHome, readPairing, resetJobs, savePairing, workerHome } from './credential';
import { createSignInHost, type SignInHostOptions } from './auth';
import { askToJoin, pause, redeemPairingCode, runLink, type LinkOptions, type WorkerSession } from './link';
import { freshCapabilities, probeCapabilities, type Capabilities } from './probe';

const USAGE = 'usage: relay-worker run | join <server-url> | pair <server-url> (the pairing code is read from standard input)';
/** How often a waiting join request asks for the owner's answer. */
const JOIN_POLL_MS = 3000;

export interface WorkerDeps {
  readonly home: string;
  readonly stdin: AsyncIterable<Buffer | string>;
  readonly out: (line: string) => void;
  readonly signal: AbortSignal;
  readonly probe?: () => Promise<WorkerCapabilities>;
  readonly fetch?: typeof fetch;
  readonly open?: LinkOptions['open'];
  readonly lookup?: LinkOptions['lookup'];
  readonly pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly hostname?: () => string;
  readonly signIn?: Omit<SignInHostOptions, 'capabilities'>;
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

/** Asks to join with no code, then waits for the owner to approve this machine in Relay's Inbox. */
async function join(server: string, deps: WorkerDeps): Promise<number> {
  await prepareHome(deps.home); // first, so an unusable folder is found before the owner is asked
  const ask = (request: Parameters<typeof askToJoin>[1]) => askToJoin(server, request, deps.fetch, deps.lookup);
  const asked = await ask({ op: 'request', name: (deps.hostname ?? hostname)().slice(0, 64) });
  if (asked.status !== 'waiting') throw new Error('The server did not register the join request');
  deps.out(`Check code: ${asked.checkCode}`);
  deps.out('In Relay, open the Inbox and approve this machine if it shows the same code. Waiting...');
  while (!deps.signal.aborted) {
    await (deps.pause ?? pause)(JOIN_POLL_MS, deps.signal);
    if (deps.signal.aborted) break;
    const answer = await ask({ op: 'poll', requestId: asked.requestId, secret: asked.secret }).catch((error: unknown) => {
      if (Date.now() >= asked.expiresAt) throw error;
      return { status: 'pending' } as const; // a brief outage must not strand a request the owner may still approve
    });
    if (answer.status === 'pending') continue;
    if (answer.status === 'approved') {
      await savePairing(deps.home, { workerId: answer.workerId, credential: answer.credential, server });
      deps.out(`Approved. Paired with ${server}.`);
      return 0;
    }
    deps.out(answer.status === 'denied' ? 'The request was denied.' : 'The request expired before anyone approved it.');
    return 1;
  }
  return 1;
}

async function run(deps: WorkerDeps): Promise<number> {
  const pairing = await readPairing(deps.home);
  if (!pairing) return deps.out('This machine is not paired; run `relay worker pair <server-url>` first.'), 1;
  const claim = await claimHome(deps.home);
  if (!claim) return deps.out('A Relay worker is already running on this machine.'), 1;
  try {
    await resetJobs(deps.home);
    const probed = freshCapabilities(deps.probe ?? probeCapabilities);
    const agents = createWorkerAgents({ mcpCommand: relayMcpCommand(fileURLToPath(import.meta.url)) });
    // An AI tool whose sign-in failed in a job here is reported as not ready, until it is signed in again.
    const capabilities: Capabilities = Object.assign(async () => agents.capabilities(await probed()), {
      async setSignedIn(tool: WorkerAiTool, signedIn: boolean) {
        if (signedIn) agents.signedIn(tool);
        return agents.capabilities(await probed.setSignedIn(tool, signedIn));
      },
    });
    const signIns = createSignInHost({ ...deps.signIn, capabilities });
    // one per machine: a run's checks and turns share its folder, so they take turns in it
    const jobs = createWorkerJobs(deps.home);
    const transfer = { home: deps.home, jobs, pairing, fetch: deps.fetch, lookup: deps.lookup };
    const agentJobs = createAgentJobs({ ...transfer, agents });
    const checkJobs = createCheckJobs(transfer);
    const onFrame = (frame: ServerFrame, session: WorkerSession): void => {
      if (!signIns.handle(frame, session) && !agentJobs.handle(frame, session)) checkJobs.handle(frame, session);
    };
    await runLink({
      pairing, capabilities, onFrame, log: deps.out, signal: deps.signal,
      ...(deps.open ? { open: deps.open } : {}), ...(deps.lookup ? { lookup: deps.lookup } : {}),
    });
    await Promise.all([checkJobs.settled(), agentJobs.settled()]); // exiting sooner would leave a stopped job's processes behind
    return 0;
  } finally {
    claim.release();
  }
}

export async function runWorker(argv: readonly string[], deps: WorkerDeps): Promise<number> {
  const [command = 'run', server, ...extra] = argv;
  if (command === 'run' && server === undefined) return run(deps);
  if (command === 'pair' && server !== undefined && extra.length === 0) return pair(server, deps);
  if (command === 'join' && server !== undefined && extra.length === 0) return join(server, deps);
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
