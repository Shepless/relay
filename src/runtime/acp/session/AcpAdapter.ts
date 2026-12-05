import { workingFolder } from '../../processes/workingFolder';
import { ClientSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import { pathToFileURL } from 'node:url';
import type { QuestionAnswer } from '../../../shared/contracts/items';
import type { ProcessRegistry } from '../../processes/ProcessRegistry';
import type { ProcessSpawner } from '../../processes/ProcessSpawner';
import { SignInNeededError, type OpenRequest, type OpenResult, type PromptPart, type RunnerAdapter, type RunnerCapabilities, type RunnerLaunch, type RunnerOption, type SessionSink, type TurnEnd, type TurnRequest } from '../../runners/RunnerAdapter';
import type { LogFacts, RuntimeLog } from '../../store/StoreCore';
import type { AcpDialect } from '../dialects';
import { AcpClient } from '../protocol/AcpClient';
import { PermissionRequests } from '../requests/PermissionRequests';
import { Timeline } from '../timeline/Timeline';
import { openTransport } from '../transport/AcpTransport';
import { turnEndFromError, turnEndFromStopReason } from '../turns/turnEnd';
import { LEGACY_MODE, LEGACY_MODEL, capabilitiesOf, optionsOf, parseConfigOptions } from './options';

export interface AcpAdapterDeps {
  /** Relay's id for the session this adapter serves. */
  sessionId: string;
  launch: RunnerLaunch;
  dialect: AcpDialect;
  spawner: ProcessSpawner;
  registry: ProcessRegistry;
  sink: SessionSink;
  log: RuntimeLog;
  clientInfo: { name: string; version: string };
  /** Whether the agent may use its runner's own subagents. */
  nativeSubagents?: boolean;
  /** The agent may not change files: a tool that can switch its own editing off is told to. */
  readOnly?: boolean;
  /** A notification the runner sent outside the protocol proper (its usage limits, its sign-in state). */
  onNotification?(method: string, params: Record<string, unknown>): void;
  /** How long to keep asking a runner that says the session is still busy with its earlier process. */
  resumeBusyWaitMs?: number;
  /** How long a polite close may take before the caller closes the process anyway. */
  closeGraceMs?: number;
}

/** The runner still holds the earlier session elsewhere and will not open it yet. Trying again later can work. */
export class SessionBusyError extends Error {
  constructor() {
    super('The runner still has this conversation open from before and will not reopen it yet. Try again in a moment.');
    this.name = 'SessionBusyError';
  }
}

const GONE = Symbol('runner gone');
/** The ACP steering extension's request: a message into the turn that is running (claude-agent-acp 0.113, codex-acp 2.8). */
const STEER_METHOD = '_session/steering';
const timeout = (ms: number) => new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms).unref());

/** One session on one runner process, over the agent client protocol (brief, section 8.2). */
export class AcpAdapter implements RunnerAdapter {
  readonly exited: Promise<void>;
  private markExited!: () => void;
  private gone = false;
  private connection: ClientSideConnection | undefined;
  private runnerSessionId: string | undefined;
  private capabilities: RunnerCapabilities = { resume: false, load: false, close: false, images: false };
  private options: RunnerOption[] = [];
  private stopRequested = false;
  /** A prompt is out and its answer not back: the turn a steer would join. */
  private turnRunning = false;
  private readonly facts: LogFacts;
  private readonly timeline: Timeline;
  private readonly permissions: PermissionRequests;

  constructor(private readonly deps: AcpAdapterDeps) {
    this.facts = { sessionId: deps.sessionId, runner: deps.dialect.kind };
    this.exited = new Promise((resolve) => (this.markExited = resolve));
    this.permissions = new PermissionRequests(deps.sink);
    this.timeline = new Timeline(deps.sink, deps.dialect, deps.log, this.facts, (update) => this.optionsChanged(update));
  }

  async open(asked: OpenRequest): Promise<OpenResult> {
    const { deps } = this;
    // (the folder its session works in, as its process starts in it: never the home folder or a guarded one, `workingFolder`)
    const request = { ...asked, cwd: workingFolder(asked.cwd) };
    const child = deps.spawner.spawn({ command: deps.launch.command, args: deps.launch.args, env: asked.env ? { ...deps.launch.env, ...asked.env } : deps.launch.env, cwd: request.cwd, shell: deps.launch.shell ?? 'login' });
    // Recorded before anything is sent to it
    deps.registry.track(child, deps.sessionId);
    void child.exited.then(() => {
      this.gone = true;
      this.permissions.cancelAll();
      this.markExited();
    });

    const client = new AcpClient(
      {
        update: (update) => {
          this.timeline.handle(update);
          // (a step the runner ended while its request still waited: answered once, as refused, and its question withdrawn)
          if (this.permissions.stepUpdate(update)) {
            deps.log.info('question.withdrawn', { ...this.facts, reason: 'step_ended' });
          }
        },
        // (what the agent said before asking is written first: the question comes after it)
        permission: (params) => (this.timeline.flush(), this.permissions.request(params)),
        notification: (method, params) => {
          deps.log.info('acp.notification', { ...this.facts, method });
          deps.onNotification?.(method, params);
        },
      },
      deps.log,
      this.facts,
    );
    const connection = new ClientSideConnection(() => client, openTransport(child, deps.log, this.facts));
    this.connection = connection;

    const initialize = await this.orGone(
      connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: deps.clientInfo,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }),
    );
    this.capabilities = capabilitiesOf(initialize);
    const methods = (Array.isArray((initialize as { authMethods?: unknown }).authMethods) ? ((initialize as { authMethods: { id?: unknown; name?: unknown; description?: unknown }[] }).authMethods) : [])
      .filter((method) => typeof method.id === 'string')
      .map((method) => ({ id: method.id as string, name: typeof method.name === 'string' ? method.name : (method.id as string), ...(typeof method.description === 'string' ? { description: method.description } : {}) }));
    if (request.authenticate) {
      await this.orGone(connection.authenticate({ methodId: request.authenticate }));
      deps.log.info('acp.authenticated', { ...this.facts });
    }
    /** A runner that is not signed in refuses with -32000: that is a card for the user, not a failure to start. */
    const signIn = (error: unknown): never => {
      const code = (error as { code?: unknown } | null)?.code;
      if (!this.gone && (code === -32000 || /auth.?required/i.test(String((error as Error)?.message ?? '')))) {
        throw new SignInNeededError(methods);
      }
      throw error;
    };

    const meta = deps.dialect.sessionMeta?.({ nativeSubagents: deps.nativeSubagents ?? true, readOnly: deps.readOnly === true });
    const base = {
      cwd: request.cwd,
      mcpServers: (request.mcpServers ?? []).map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args,
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
      ...(meta ? { _meta: meta } : {}),
      ...(request.folders?.length && this.capabilities.folders ? { additionalDirectories: request.folders } : {}),
    };

    let resumed = false;
    let response: unknown;
    const earlier = request.resume?.runnerSessionId;
    if (earlier && (this.capabilities.resume || this.capabilities.load)) {
      // Resume first (no replay); a runner whose resume fails may still load the session by replaying it
      const ways: ('resume' | 'load')[] = [...(this.capabilities.resume ? (['resume'] as const) : []), ...(this.capabilities.load ? (['load'] as const) : [])];
      // (a runner that says the session is still busy with its earlier process is asked again for up to half a minute)
      const busyUntil = Date.now() + (deps.resumeBusyWaitMs ?? deps.dialect.resumeBusyWaitMs ?? 30_000);
      for (let index = 0; index < ways.length && !resumed; ) {
        const how = ways[index];
        try {
          if (how === 'resume') {
            response = await this.orGone(connection.resumeSession({ ...base, sessionId: earlier }));
          } else {
            // A load replays the old conversation as updates; the journal already has it
            this.timeline.muted = true;
            response = await this.orGone(connection.loadSession({ ...base, sessionId: earlier }));
          }
          this.runnerSessionId = earlier;
          resumed = true;
        } catch (error) {
          if (this.gone) {
            throw error;
          }
          if (deps.dialect.resumeIsBusy?.(error)) {
            if (Date.now() < busyUntil) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(3000, Math.max(50, (busyUntil - Date.now()) / 4))));
              continue;
            }
            // Not a reason to start afresh: that would lose the conversation for good. The caller can try again.
            deps.log.warn('acp.resume_busy', { ...this.facts, how });
            throw new SessionBusyError();
          }
          const code = (error as { code?: unknown } | null)?.code;
          // (the runner's own error text is shown only when a developer asks for it: it is not ours to log by default)
          const text: LogFacts = process.env.RELAY_ACP_ERROR_TEXT ? { text: `${(error as Error)?.message ?? ''} ${JSON.stringify((error as { data?: unknown })?.data ?? null)}`.slice(0, 400) } : {};
          deps.log.warn('acp.resume_failed', { ...this.facts, how, code: typeof code === 'number' ? code : null, ...text });
          index++;
        } finally {
          this.timeline.muted = false;
        }
      }
    }
    if (!resumed) {
      const created = await this.orGone(connection.newSession(base)).catch(signIn);
      this.runnerSessionId = created.sessionId;
      response = created;
    }
    this.options = optionsOf(response);
    deps.log.info('acp.session_open', { ...this.facts, resumed, ...this.capabilities });
    return { runnerSessionId: this.runnerSessionId as string, resumed, capabilities: this.capabilities, options: this.options };
  }

  async sendTurn(turn: TurnRequest): Promise<TurnEnd> {
    const facts = { ...this.facts, turnId: turn.turnId };
    if (!this.connection || !this.runnerSessionId || this.gone) {
      return turnEndFromError(undefined, false, true);
    }
    this.stopRequested = false;
    this.timeline.beginTurn(turn.turnId);
    const prompt = this.promptOf(turn.parts);
    this.deps.log.info('turn.sent', { ...facts, parts: prompt.length });
    this.turnRunning = true;
    let end: TurnEnd;
    try {
      const response = await this.orGone(this.connection.prompt({ sessionId: this.runnerSessionId, prompt }));
      end = turnEndFromStopReason(response.stopReason, this.stopRequested);
      const usage = (response as { usage?: unknown }).usage;
      if (usage && end.state === 'ended') {
        end = { ...end, usage };
      }
    } catch (error) {
      // A dying runner's pipe closes a moment before its exit is seen; give the exit that moment
      await Promise.race([this.exited, timeout(300)]);
      end = turnEndFromError(error, this.stopRequested, this.gone);
    }
    this.turnRunning = false;
    // The last of the reply's text is written before the turn is reported over: its summary is read from the store
    this.timeline.flush();
    // Whatever was still being asked belongs to a turn that is over
    this.permissions.cancelAll();
    this.deps.log.info('turn.returned', { ...facts, state: end.state, stopReason: end.stopReason });
    return end;
  }

  async steer(parts: PromptPart[]): Promise<boolean> {
    if (!this.capabilities.steer || !this.turnRunning || !this.connection || !this.runnerSessionId || this.gone) {
      return false;
    }
    this.timeline.cut();
    // (promptRequired: when the turn has just ended the runner takes nothing, and Relay sends it as a new turn itself)
    const answer = await this.connection.extMethod(STEER_METHOD, { sessionId: this.runnerSessionId, prompt: this.promptOf(parts), _meta: { steering: { idleBehavior: 'promptRequired' } } }).catch((error: unknown) => {
      this.deps.log.warn('turn.steer_failed', { ...this.facts, error: String((error as Error)?.message ?? error).slice(0, 200) });
      return undefined;
    });
    const injected = answer?.outcome === 'injected';
    this.deps.log.info('turn.steered', { ...this.facts, injected });
    return injected;
  }

  async stopTurn(): Promise<void> {
    this.stopRequested = true;
    this.permissions.cancelAll();
    if (this.connection && this.runnerSessionId && !this.gone) {
      await this.connection.cancel({ sessionId: this.runnerSessionId }).catch(() => undefined);
    }
  }

  answerQuestion(questionId: string, answer: QuestionAnswer): boolean {
    return this.permissions.answer(questionId, answer);
  }

  async setOption(optionId: string, value: string): Promise<RunnerOption[]> {
    if (!this.connection || !this.runnerSessionId || this.gone) {
      throw new Error('The runner is not running.');
    }
    const sessionId = this.runnerSessionId;
    if (optionId === LEGACY_MODE) {
      await this.connection.setSessionMode({ sessionId, modeId: value });
      this.setCurrent(optionId, value);
    } else if (optionId === LEGACY_MODEL) {
      await this.connection.unstable_setSessionModel({ sessionId, modelId: value });
      this.setCurrent(optionId, value);
    } else {
      const response = await this.connection.setSessionConfigOption({ sessionId, configId: optionId, value });
      const parsed = parseConfigOptions(response?.configOptions);
      if (parsed.length) {
        this.options = parsed;
      } else {
        this.setCurrent(optionId, value);
      }
    }
    return this.options;
  }

  async close(): Promise<void> {
    this.permissions.cancelAll();
    if (this.connection && this.runnerSessionId && !this.gone && this.capabilities.close) {
      // A runner may keep the session in a service of its own (Codex does): unless it is told the session
      // is closed and given time to act on it, that service goes on holding it and refuses a later resume
      const began = Date.now();
      const how = await Promise.race([
        this.connection.closeSession({ sessionId: this.runnerSessionId }).then(
          () => 'closed' as const,
          (error: unknown) => `refused:${String((error as { code?: unknown } | null)?.code ?? 'error')}` as const,
        ),
        this.exited.then(() => 'runner_gone' as const),
        timeout(this.deps.closeGraceMs ?? 8000),
      ]);
      this.deps.log.info('acp.session_closed', { ...this.facts, how, ms: Date.now() - began });
    }
  }

  private setCurrent(optionId: string, value: string): void {
    this.options = this.options.map((option) => (option.id === optionId ? { ...option, current: value } : option));
  }

  private optionsChanged(update: Record<string, unknown>): void {
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      const mode = this.options.find((option) => option.category === 'permission_mode');
      if (mode) {
        this.setCurrent(mode.id, update.currentModeId);
      }
    } else {
      const parsed = parseConfigOptions(update.configOptions);
      if (parsed.length) {
        this.options = parsed;
      }
    }
    this.deps.sink.options(this.options);
  }

  /** The call's result, or a rejection the moment the runner's process ends: a dead runner never answers. */
  private async orGone<T>(call: Promise<T>): Promise<T> {
    const result = await Promise.race([call, this.exited.then(() => GONE)]);
    if (result === GONE) {
      // (the call itself may still reject later; that must not surface as unhandled)
      call.catch(() => undefined);
      throw new Error('The runner stopped: its process ended.');
    }
    return result as T;
  }

  /** What is sent for a turn's or a steer's parts. A file is a link to it: every ACP agent takes those. */
  private promptOf(parts: PromptPart[]): ContentBlock[] {
    return parts.map((part) => (part.type === 'text' ? { type: 'text', text: part.text } : part.type === 'file' ? { type: 'resource_link', uri: pathToFileURL(part.path).href, name: part.name } : { type: 'image', mimeType: part.mimeType, data: part.data }));
  }
}
