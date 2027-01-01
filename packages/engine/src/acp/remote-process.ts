// An AI tool running on a remote worker, shaped as the runner process an `AcpSession` speaks to: stdin goes out as job
// input frames, job output comes back as stdout, and the job's end (or the loss of the link) is the process's end.
import { workerChunks, type JobId, type RunId, type ServerFrame, type WorkerFrame } from '@relay-v3/contract';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { RunnerProcess } from '../execution/agent-launch';
import { answerToolRequest, MAX_BODY_BYTES, TOO_LARGE, type ToolReply } from '../tools/http';
import type { ToolServer } from '../tools/server';
import type { SpawnRunner } from './session';

/** The way to the worker holding one job. */
export interface WorkerJobLink {
  send(frame: ServerFrame): void;
  /** Hears what the worker says until the returned function is called. */
  listen(listener: (frame: WorkerFrame) => void): () => void;
  /** Aborts when the connection to the worker is gone; its jobs are then dropped, never resumed. */
  readonly lost: AbortSignal;
}

/** The job that runs the AI tool. The worker launches it with its own settings and sign-in. */
export interface AgentJob {
  readonly jobId: JobId;
  readonly runId: RunId;
  readonly inputCommit: string;
  readonly runner: string;
}

/**
 * How long a cancelled job has to report its end before it is given up on. Longer than the worker's own wait before it
 * force-stops a runner (`KILL_GRACE_MS` in `agent-launch.ts`), so the runner is gone before its folder is used again.
 */
const CANCEL_GRACE_MS = 5_000;
/** Characters of one unfinished output line held before the runner is given up on. */
const MAX_LINE = 16 * 1024 * 1024;
const LINK_LOST = 'the link to the worker was lost';

/** Tool calls one job may have half sent at once. */
const MAX_OPEN_CALLS = 64;

type ToolFrame = Extract<WorkerFrame, { type: 'job.tool' }>;

class RemoteProcess implements RunnerProcess {
  readonly stdout = new PassThrough();
  readonly stdin: Writable = new Writable({
    decodeStrings: false,
    write: (data: Buffer | string, _encoding, done) => {
      for (const chunk of workerChunks(String(data))) this.send({ type: 'job.input', jobId: this.job.jobId, chunk });
      done();
    },
  });
  private readonly events = new EventEmitter();
  /** Output since the last newline: only whole lines are handed on, so a lost link never delivers half a message. */
  private partial = '';
  private ended = false;
  private grace: NodeJS.Timeout | undefined;
  private unlisten: () => void = () => undefined;
  /** The bodies of tool calls still arriving. */
  private readonly calls = new Map<number, string>();

  constructor(private readonly link: WorkerJobLink, private readonly job: AgentJob, private readonly tools?: ToolServer) {
    // Nobody may be listening yet, or any more: an unheard `error` must not end the engine.
    this.events.on('error', () => undefined);
    // Deferred, so whoever spawned an already lost job is listening by the time it ends.
    if (link.lost.aborted) {
      queueMicrotask(this.drop);
      return;
    }
    link.lost.addEventListener('abort', this.drop, { once: true });
    this.unlisten = link.listen((frame) => this.receive(frame));
    const { jobId, runId, inputCommit, runner } = job;
    this.send({ type: 'job.start', jobId, runId, inputCommit, work: { kind: 'agent', runner } });
  }

  readonly once = ((event: string, listener: (error: Error) => void) => this.events.once(event, listener)) as RunnerProcess['once'];

  /** Asks the worker to stop the job; `SIGKILL`, or no answer in time, ends it here whatever the worker does. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.ended) return false;
    if (this.grace === undefined) {
      this.send({ type: 'job.cancel', jobId: this.job.jobId });
      this.grace = setTimeout(() => this.finish(), CANCEL_GRACE_MS);
      this.grace.unref();
    }
    if (signal === 'SIGKILL') this.finish();
    return true;
  }

  private readonly drop = (): void => this.finish(new Error(LINK_LOST));

  private send(frame: ServerFrame): void {
    if (this.ended) return;
    try {
      this.link.send(frame);
    } catch (error) {
      console.error(`relay-engine: sending to the worker running job ${this.job.jobId} failed`, error);
      // Deferred: a send can fail inside the constructor or a stream write.
      queueMicrotask(this.drop);
    }
  }

  private receive(frame: WorkerFrame): void {
    if (this.ended || !('jobId' in frame) || frame.jobId !== this.job.jobId) return;
    if (frame.type === 'job.done') this.done(frame);
    else if (frame.type === 'job.tool') this.toolPiece(frame);
    else if (frame.type !== 'job.output') return; // a capture's end is its asker's, not the process's
    else if (frame.stream === 'stderr') process.stderr.write(frame.chunk);
    else this.output(frame.chunk);
  }

  private toolPiece({ callId, path, token, chunk, last }: ToolFrame): void {
    const body = (this.calls.get(callId) ?? '') + chunk;
    if (body.length > MAX_BODY_BYTES || (!this.calls.has(callId) && this.calls.size >= MAX_OPEN_CALLS)) {
      this.calls.delete(callId);
      this.answer(callId, { status: 400, body: { error: body.length > MAX_BODY_BYTES ? TOO_LARGE : 'too many tool calls at once' } });
    } else if (!last) {
      this.calls.set(callId, body);
    } else {
      this.calls.delete(callId);
      const answered = this.tools
        ? answerToolRequest(this.tools, path, token, () => JSON.parse(body) as unknown)
        : Promise.resolve({ status: 401, body: { error: 'this job has no Relay tools' } });
      void answered.then(
        (reply) => this.answer(callId, reply),
        (error: unknown) => this.answer(callId, { status: 400, body: { error: error instanceof Error ? error.message : String(error) } }),
      );
    }
  }

  /** Does nothing once the job has ended. */
  private answer(callId: number, { status, body }: ToolReply): void {
    const pieces = [...workerChunks(JSON.stringify(body))];
    pieces.forEach((chunk, at) => this.send({ type: 'job.tool.result', jobId: this.job.jobId, callId, status, chunk, last: at === pieces.length - 1 }));
  }

  private output(chunk: string): void {
    const end = chunk.lastIndexOf('\n') + 1;
    if (end > 0) {
      this.stdout.write(this.partial + chunk.slice(0, end));
      this.partial = chunk.slice(end);
    } else {
      this.partial += chunk;
    }
    if (this.partial.length <= MAX_LINE) return;
    this.send({ type: 'job.cancel', jobId: this.job.jobId });
    this.finish(new Error('the runner on the worker sent a line too long to read'));
  }

  private done(frame: Extract<WorkerFrame, { type: 'job.done' }>): void {
    const failure = frame.status === 'failed' ? new Error(frame.error ?? 'the runner on the worker failed') : undefined;
    this.finish(failure, this.partial);
  }

  /**
   * Ends the process once. With `rest` (the worker reported the end) the exit waits until all output has been read, so a
   * last answer is not lost; without it the end is immediate.
   */
  private finish(error?: Error, rest?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.partial = '';
    this.calls.clear();
    clearTimeout(this.grace);
    this.unlisten();
    this.link.lost.removeEventListener('abort', this.drop);
    this.stdin.destroy();
    const exit = (): void => {
      if (error) this.events.emit('error', error);
      else this.events.emit('exit');
    };
    if (rest === undefined) {
      exit();
      this.stdout.end();
      return;
    }
    // Ahead of the reader's own `end` listener, which would fail every waiting call without the job's reason. The newline
    // hands an unterminated last answer over as a line before that.
    this.stdout.prependOnceListener('end', exit);
    this.stdout.end(rest === '' ? rest : `${rest}\n`);
  }
}

/**
 * A session's `spawn` for an AI tool on a worker. The command, folder, environment and budget offered to the spawn are
 * this computer's, so they are dropped. The session's own messages are not rewritten: `session/new`, `load` and `fork`
 * still carry this computer's folder, relay-mcp command and loopback tool address, which mean nothing on the worker until
 * it replaces them (`worker/agent.ts`). `tools` answers the calls the worker forwards back.
 */
export function remoteSpawn(link: WorkerJobLink, job: AgentJob, tools?: ToolServer): SpawnRunner {
  return Object.assign(() => new RemoteProcess(link, job, tools), { remote: true as const });
}
