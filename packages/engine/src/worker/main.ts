// `relay-worker`: the standalone daemon on a helper machine. It needs no Relay database and no engine: a private
// pairing file, a folder for job files and one outbound connection. `relay worker` is the way people run it.
import { WORKER_LIMITS, type ServerFrame, type WorkerAiTool, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { existsSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { delimiter, dirname, join as joinPath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayMcpCommand } from '../execution/agent-launch';
import { createWorkerAgents } from './agent';
import { createAdminDrop } from './admin';
import { createAgentJobs } from './agent-jobs';
import { createCheckJobs } from './check-jobs';
import { createWorkerBoxes } from './boxes';
import { createWorkerJobs } from './jobs';
import { BUSY, RESTART_EXIT_CODE, selfUpdate, type SelfUpdateOptions } from './self-update';
import { createToolInstalls, type ToolInstallOptions } from './install';
import { claimHome, prepareHome, readPairing, resetJobs, savePairing, TOOLS_FOLDER, workerHome } from './credential';
import { createSignInHost, type SignInHostOptions } from './auth';
import { createLogRing } from './log-ring';
import { createSupervision } from './supervision';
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
  readonly install?: Pick<ToolInstallOptions, 'run' | 'download' | 'platform' | 'uid'>;
  readonly update?: Pick<SelfUpdateOptions, 'script' | 'fetch' | 'extract' | 'env'>;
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

/** What a job's end or a sign-in says in the daemon log: never its output, which may hold anything. */
function noted(frame: WorkerFrame): string | null {
  if (frame.type === 'job.done') return `Job ${frame.jobId} ${frame.status}${frame.error ? `: ${frame.error.trim().split('\n')[0]}` : ''}`;
  if (frame.type === 'signin.exit') return `Sign-in program ended (exit ${frame.code ?? 'none'})`;
  return null;
}

/** Puts the tools installed for this worker first on `PATH`, which its probes, sign-ins and jobs all inherit; run again after an install, which may add a folder. */
function useOwnTools(home: string): void {
  const tools = joinPath(home, TOOLS_FOLDER);
  const folders = [joinPath(tools, 'bin'), joinPath(tools, 'cargo', 'bin'), joinPath(homedir(), '.cargo', 'bin'), joinPath(homedir(), '.local', 'bin')];
  const rest = (process.env.PATH ?? '').split(delimiter).filter((folder) => folder !== '' && !folders.includes(folder));
  process.env.PATH = [...folders, ...rest].join(delimiter);
  // a Rust installed here keeps its toolchains here too
  if (existsSync(joinPath(tools, 'cargo'))) Object.assign(process.env, { CARGO_HOME: joinPath(tools, 'cargo'), RUSTUP_HOME: joinPath(tools, 'rustup') });
}

/** The capabilities as probed, saying in the log what each probe found. */
function loggedProbe(probe: () => Promise<WorkerCapabilities>, log: (line: string) => void) {
  return async (): Promise<WorkerCapabilities> => {
    log('Probing this machine\'s tools');
    const found = await probe();
    const unready = found.tools.filter((tool) => !tool.ready).map((tool) => `${tool.name} (${tool.problem ?? 'not ready'})`);
    log(`Probe finished: ${found.tools.length - unready.length} of ${found.tools.length} tools ready${unready.length > 0 ? `; not ready: ${unready.join(', ')}` : ''}`);
    return found;
  };
}

async function run(deps: WorkerDeps): Promise<number> {
  const pairing = await readPairing(deps.home);
  if (!pairing) return deps.out('This machine is not paired; run `relay worker pair <server-url>` first.'), 1;
  const claim = await claimHome(deps.home);
  if (!claim) return deps.out('A Relay worker is already running on this machine.'), 1;
  const ring = createLogRing({ secrets: [pairing.credential] });
  const log = (line: string): void => {
    ring.add(line);
    deps.out(line);
  };
  const report = (message: string, error: unknown): void => {
    ring.add(`${message} ${error instanceof Error ? error.message : String(error)}`);
    console.error(message, error);
  };
  const supervision = createSupervision(deps.home, { report });
  process.on('exit', supervision.abandon);
  try {
    ring.add('Relay worker starting');
    useOwnTools(deps.home);
    await supervision.sweep(); // before the folders its processes are working in are cleared
    await resetJobs(deps.home);
    const probed = freshCapabilities(loggedProbe(deps.probe ?? (() => probeCapabilities({ home: deps.home })), (line) => ring.add(line)));
    const agents = createWorkerAgents({
      mcpCommand: relayMcpCommand(fileURLToPath(import.meta.url)), supervise: supervision.track, report,
      // only a known AI tool has a launcher, so only one can get as far as refusing its sign-in
      lapsed: (runner) => capabilities.setSignedIn(runner as WorkerAiTool, false),
    });
    // An AI tool whose sign-in failed in a job here is reported as signed out, until it is signed in again.
    const capabilities: Capabilities = Object.assign(async () => agents.capabilities(await probed()), {
      async setSignedIn(tool: WorkerAiTool, signedIn: boolean) {
        if (signedIn) agents.signedIn(tool);
        return agents.capabilities(await probed.setSignedIn(tool, signedIn));
      },
      async refresh() {
        const found = await probed.refresh();
        // a tool the fresh scan finds signed in may be tried again
        for (const tool of found.tools) if (tool.signedIn) agents.signedIn(tool.name);
        return agents.capabilities(found);
      },
      idle: () => probed.idle(),
      setAdmin: async (admin: NonNullable<WorkerCapabilities['admin']>) => agents.capabilities(await probed.setAdmin(admin)),
    });
    const installs = createToolInstalls({ home: deps.home, capabilities, supervise: supervision.track, log, installed: () => useOwnTools(deps.home), ...deps.install });
    const adminDrop = createAdminDrop({ capabilities, whenIdle: installs.whenIdle, log });
    const signIns = createSignInHost({ report, ...deps.signIn, capabilities, supervise: supervision.track });
    // one per machine: a run's checks and turns share its folder, so they take turns in it
    // Kernel support for a box does not change while the worker runs: asked once (again only after a failed probe),
    // so a job never waits on the full hourly capability rescan.
    let enforced: Promise<boolean> | undefined;
    const enforces = (): Promise<boolean> => (enforced ??= capabilities().then((found) => found.sandbox?.level === 'available', (error: unknown) => {
      enforced = undefined;
      throw error;
    }));
    const boxes = createWorkerBoxes({ home: deps.home, programDir: dirname(fileURLToPath(import.meta.url)), log: (line) => ring.add(line), enforces });
    boxes.sweep(); // before any job: no box of an earlier worker is live
    const jobs = createWorkerJobs(deps.home, supervision.track, boxes);
    const transfer = { home: deps.home, jobs, pairing, fetch: deps.fetch, lookup: deps.lookup };
    const agentJobs = createAgentJobs({ ...transfer, agents, report });
    const checkJobs = createCheckJobs(transfer);
    const restarting = new AbortController();
    /** The update under way: a second request (the owner's, beside the automatic one) is told to try later, never run alongside. */
    let updating = false;
    /** Switches to the release the server asked for, but only between jobs: work in progress is never cut short. */
    const update = async (frame: Extract<ServerFrame, { type: 'update' }>, session: WorkerSession): Promise<void> => {
      const reply = (outcome: Awaited<ReturnType<typeof selfUpdate>>): void =>
        session.send({ type: 'update_result', requestId: frame.requestId, ok: outcome.ok, error: outcome.error, ...(outcome.retryable ? { retryable: true } : {}) });
      if (updating) return reply({ ok: false, error: 'This worker is already updating', retryable: true });
      const busy = (): boolean => jobs.active() > 0;
      if (busy()) return reply({ ok: false, error: BUSY, retryable: true });
      updating = true;
      log(`Updating to Relay ${frame.version}`);
      const outcome = await selfUpdate(frame.version, {
        script: fileURLToPath(import.meta.url), ...deps.update, busy,
        // answered first, so the server sees the update succeed; the restart then ends the link cleanly
        restart: () => (reply({ ok: true, error: null }), restarting.abort()),
      }).finally(() => (updating = restarting.signal.aborted));
      if (!outcome.ok) log(`Could not update to Relay ${frame.version}: ${outcome.error}`);
      if (!restarting.signal.aborted) reply(outcome);
    };
    const onFrame = (frame: ServerFrame, session: WorkerSession): void => {
      if (frame.type === 'update') {
        update(frame, session).catch((error: unknown) => report('relay-worker: could not update:', error));
        return;
      }
      if (frame.type === 'logs') return session.send({ type: 'logs_result', requestId: frame.requestId, ...ring.tail(frame.lines) });
      if (installs.handle(frame, session) || adminDrop.handle(frame, session)) return;
      if (frame.type === 'reprobe') {
        // left unanswered on failure: the server gives up on its own
        void capabilities.refresh().then(
          (found) => session.send({ type: 'reprobed', requestId: frame.requestId, capabilities: found }),
          (error: unknown) => report('relay-worker: could not probe this machine again:', error),
        );
        return;
      }
      if (frame.type === 'job.start') ring.add(`Job ${frame.jobId} started (${frame.work.kind})`);
      else if (frame.type === 'job.cancel') ring.add(`Job ${frame.jobId} cancel asked`);
      else if (frame.type === 'signin.run') ring.add(`Sign-in program started for ${frame.tool}`);
      const noting: WorkerSession = {
        signal: session.signal,
        send: (reply) => {
          const line = noted(reply);
          if (line !== null) ring.add(line);
          session.send(reply);
        },
      };
      if (!signIns.handle(frame, noting) && !agentJobs.handle(frame, noting)) checkJobs.handle(frame, noting);
    };
    await runLink({
      pairing, capabilities, onFrame, log, signal: AbortSignal.any([deps.signal, restarting.signal]),
      ...(deps.open ? { open: deps.open } : {}), ...(deps.lookup ? { lookup: deps.lookup } : {}),
    });
    await Promise.all([checkJobs.settled(), agentJobs.settled()]); // exiting sooner would leave a stopped job's processes behind
    return restarting.signal.aborted ? RESTART_EXIT_CODE : 0;
  } finally {
    // the claim is kept until this run's processes are gone
    await supervision.stop().catch((error: unknown) => report('relay-worker: could not stop every job process:', error));
    process.off('exit', supervision.abandon);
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
