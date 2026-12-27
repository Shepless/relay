// Signing a worker's AI tool in from here. The same drivers that sign this host's subscriptions in run unchanged, with
// their programs started on the worker: its output comes back over the link to be parsed (and its sign-in link checked)
// here, and the credential the program saves never leaves the worker. A flow manager of its own keeps these sign-ins
// apart from this host's subscriptions.
import { WORKER_AI_TOOLS, type SubscriptionAuthFlow, type WorkerAiTool, type WorkerId } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { AuthFlowManager } from '../control/auth-flows';
import type { AuthDriverContext, AuthProcess, AuthProcessSpawner } from '../providers/auth-drivers';
import { CodedError } from '../ws/project-served';
import type { WorkerChannel, WorkerLink } from './link';

/** How long the worker has to say whether a tool is signed in: past its own 20 s limit, within the flow's 30 s to verify. */
const CHECK_MS = 25_000;
const LOGOUT_MS = 20_000;
const LOGOUT_ARGS: Readonly<Partial<Record<WorkerAiTool, readonly string[]>>> = { claude: ['auth', 'logout'], codex: ['logout'], agy: ['logout'] };
const MAX_OUTPUT = 64 * 1024;
const LABELS: Readonly<Record<WorkerAiTool, string>> = { claude: 'Claude', codex: 'Codex', agy: 'Gemini', copilot: 'Copilot' };

/** A program running on the worker, seen as the local child process a driver expects. */
function remoteProcess(channel: WorkerChannel, tool: WorkerAiTool, args: readonly string[]): AuthProcess {
  const signInId = randomUUID();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let ended = false;
  let resolve: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const exited: AuthProcess['exited'] = new Promise((done) => (resolve = done));
  const finish = (code: number | null, signal: NodeJS.Signals | null = null): void => {
    if (ended) return;
    ended = true;
    stop();
    channel.signal.removeEventListener('abort', lost);
    stdout.end();
    stderr.end();
    resolve({ code, signal });
  };
  const lost = (): void => {
    if (!ended) stderr.write('The worker disconnected.\n');
    finish(null);
  };
  const stop = channel.listen((frame) => {
    if (frame.signInId !== signInId) return;
    if (frame.type === 'signin.output') (frame.stream === 'stdout' ? stdout : stderr).write(frame.chunk);
    else if (frame.type === 'signin.exit') finish(frame.code);
  });
  const stdin = new Writable({
    write(data: Buffer, _encoding, done) {
      if (ended) return done(new Error('The sign-in program on the worker has ended'));
      channel.send({ type: 'signin.input', signInId, chunk: data.toString('utf8') });
      done();
    },
  });
  stdin.on('error', () => undefined);
  if (channel.signal.aborted) queueMicrotask(lost);
  else {
    channel.signal.addEventListener('abort', lost, { once: true });
    channel.send({ type: 'signin.run', signInId, tool, args: [...args] });
  }
  return {
    pid: undefined,
    stdin,
    stdout,
    stderr,
    exited,
    kill: (signal = 'SIGTERM') => {
      if (ended) return;
      channel.send({ type: 'signin.cancel', signInId });
      finish(null, signal);
    },
  };
}

/** Runs a short program on the worker to its end, keeping a bounded tail of what it printed. */
async function runRemote(process: AuthProcess, timeoutMs: number) {
  let stdout = '';
  let stderr = '';
  process.stdout?.on('data', (data: Buffer) => (stdout = (stdout + data.toString('utf8')).slice(-MAX_OUTPUT)));
  process.stderr?.on('data', (data: Buffer) => (stderr = (stderr + data.toString('utf8')).slice(-MAX_OUTPUT)));
  const timer = setTimeout(() => process.kill(), timeoutMs);
  timer.unref();
  try {
    const { code } = await process.exited;
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** Asks the worker whether `tool` is signed in now; its answer also refreshes what Relay has stored about it. */
function checkSignedIn(channel: WorkerChannel, tool: WorkerAiTool): Promise<boolean> {
  const signInId = randomUUID();
  const signal = AbortSignal.any([channel.signal, AbortSignal.timeout(CHECK_MS)]);
  return new Promise((done, fail) => {
    const gaveUp = (): void => {
      stop();
      fail(new Error('The worker did not say whether it is signed in'));
    };
    const stop = channel.listen((frame) => {
      if (frame.type !== 'signin.checked' || frame.signInId !== signInId) return;
      stop();
      signal.removeEventListener('abort', gaveUp);
      done(frame.capabilities.tools.some((each) => each.name === tool && each.signedIn === true));
    });
    if (signal.aborted) return gaveUp();
    signal.addEventListener('abort', gaveUp, { once: true });
    channel.send({ type: 'signin.check', signInId, tool });
  });
}

/** What a driver is given to sign `tool` in on the worker behind `channel`. */
function contextFor(channel: WorkerChannel, worker: { id: WorkerId; name: string }, tool: WorkerAiTool, methodId: string | undefined) {
  const spawnAuth: AuthProcessSpawner = (_command, args) => remoteProcess(channel, tool, args);
  const context: Omit<AuthDriverContext, 'spawnAuth'> = {
    subscription: {
      id: `${worker.id}:${tool}`,
      label: `${LABELS[tool]} on ${worker.name}`,
      providerKey: tool,
      launch: { command: tool, args: [], env: {} },
      auth: { authMethods: [] },
    },
    acceptsApiKey: false,
    ...(methodId === undefined ? {} : { methodId }),
    env: {},
    signInCommand: null,
    runProgram: (command, args, timeoutMs) => runRemote(spawnAuth(command, args, {}), timeoutMs),
    probeAcp: async () => ({
      signedIn: await checkSignedIn(channel, tool),
      authMethods: [],
      capabilities: { loadSession: false, resumeSession: false, closeSession: false, images: false, steer: false, additionalDirectories: false },
      options: [],
      agentVersion: null,
      transcript: null,
    }),
  };
  return { ...context, spawnAuth };
}

interface WorkerSignInOptions {
  readonly link: Pick<WorkerLink, 'channel'>;
  readonly flows?: AuthFlowManager;
}

export type WorkerSignIns = ReturnType<typeof createWorkerSignIns>;

export function createWorkerSignIns({ link, flows = new AuthFlowManager() }: WorkerSignInOptions) {
  const key = (workerId: WorkerId, tool: WorkerAiTool): string => `${workerId}:${tool}`;
  return {
    async start(worker: { id: WorkerId; name: string }, tool: WorkerAiTool, methodId?: string): Promise<void> {
      const channel = link.channel(worker.id);
      if (!channel) throw new CodedError('conflict', `${worker.name} is offline; sign in once it has reconnected`);
      await flows.start(contextFor(channel, worker, tool, methodId));
    },
    async submit(workerId: WorkerId, tool: WorkerAiTool, code: string): Promise<void> {
      await flows.submit(key(workerId, tool), code);
    },
    async cancel(workerId: WorkerId, tool: WorkerAiTool): Promise<void> {
      await flows.cancel(key(workerId, tool));
    },
    /**
     * Signs `tool` out on the worker. The logout program's own exit code is not trusted (a headless Linux worker
     * without a keyring makes it fail after the credential is already gone): the worker's own check decides.
     */
    async signOut(worker: { id: WorkerId; name: string }, tool: WorkerAiTool): Promise<void> {
      const args = LOGOUT_ARGS[tool];
      if (!args) throw new CodedError('conflict', `${LABELS[tool]} cannot be signed out from here`);
      const channel = link.channel(worker.id);
      if (!channel) throw new CodedError('conflict', `${worker.name} is offline; sign out once it has reconnected`);
      await flows.cancel(key(worker.id, tool));
      const { code, stderr } = await runRemote(remoteProcess(channel, tool, args), LOGOUT_MS);
      if (await checkSignedIn(channel, tool)) {
        const why = stderr.trim().split('\n').at(-1);
        throw new CodedError('conflict', `${LABELS[tool]} is still signed in on ${worker.name}${code === 0 || !why ? '' : `: ${why}`}`);
      }
    },
    /** The sign-ins under way or just ended on a worker. */
    list(workerId: WorkerId): { tool: WorkerAiTool; flow: SubscriptionAuthFlow }[] {
      return WORKER_AI_TOOLS.flatMap((tool) => {
        const flow = flows.get(key(workerId, tool));
        return flow ? [{ tool, flow }] : [];
      });
    },
    /** Ends every sign-in, telling the workers to stop theirs; run before the worker link closes. */
    close: (): Promise<void> => flows.close(),
  };
}
