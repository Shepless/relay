import { ClientSideConnection, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import type { ContentBlock } from '@agentclientprotocol/sdk';
import type { QuestionAnswer } from '../../../shared/contracts/items';
import type { ProcessRegistry } from '../../processes/ProcessRegistry';
import type { ProcessSpawner } from '../../processes/ProcessSpawner';
import type { OpenRequest, OpenResult, RunnerAdapter, RunnerCapabilities, RunnerLaunch, RunnerOption, SessionSink, TurnEnd, TurnRequest } from '../../runners/RunnerAdapter';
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
  /** How long a polite close may take before the caller closes the process anyway. */
  closeGraceMs?: number;
}

const GONE = Symbol('runner gone');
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
  private readonly facts: LogFacts;
  private readonly timeline: Timeline;
  private readonly permissions: PermissionRequests;

  constructor(private readonly deps: AcpAdapterDeps) {
    this.facts = { sessionId: deps.sessionId, runner: deps.dialect.kind };
    this.exited = new Promise((resolve) => (this.markExited = resolve));
    this.permissions = new PermissionRequests(deps.sink);
    this.timeline = new Timeline(deps.sink, deps.dialect, deps.log, this.facts, (update) => this.optionsChanged(update));
  }

  async open(request: OpenRequest): Promise<OpenResult> {
    const { deps } = this;
    const child = deps.spawner.spawn({ command: deps.launch.command, args: deps.launch.args, env: deps.launch.env, cwd: request.cwd, shell: deps.launch.shell ?? 'login' });
    // Recorded before anything is sent to it
    deps.registry.track(child, deps.sessionId);
    void child.exited.then(() => {
      this.gone = true;
      this.permissions.cancelAll();
      this.markExited();
    });

    const client = new AcpClient(
      {
        update: (update) => this.timeline.handle(update),
        permission: (params) => this.permissions.request(params),
        notification: (method) => deps.log.info('acp.notification', { ...this.facts, method }),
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

    const meta = deps.dialect.sessionMeta?.({ nativeSubagents: deps.nativeSubagents ?? true });
    const base = {
      cwd: request.cwd,
      mcpServers: (request.mcpServers ?? []).map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args,
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
      ...(meta ? { _meta: meta } : {}),
    };

    let resumed = false;
    let response: unknown;
    const earlier = request.resume?.runnerSessionId;
    if (earlier && (this.capabilities.resume || this.capabilities.load)) {
      try {
        if (this.capabilities.resume) {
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
        deps.log.warn('acp.resume_failed', { ...this.facts, how: this.capabilities.resume ? 'resume' : 'load' });
      } finally {
        this.timeline.muted = false;
      }
    }
    if (!resumed) {
      const created = await this.orGone(connection.newSession(base));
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
    const prompt: ContentBlock[] = turn.parts.map((part) => (part.type === 'text' ? { type: 'text', text: part.text } : { type: 'image', mimeType: part.mimeType, data: part.data }));
    this.deps.log.info('turn.sent', { ...facts, parts: prompt.length });
    let end: TurnEnd;
    try {
      const response = await this.orGone(this.connection.prompt({ sessionId: this.runnerSessionId, prompt }));
      end = turnEndFromStopReason(response.stopReason, this.stopRequested);
    } catch (error) {
      // A dying runner's pipe closes a moment before its exit is seen; give the exit that moment
      await Promise.race([this.exited, timeout(300)]);
      end = turnEndFromError(error, this.stopRequested, this.gone);
    }
    // Whatever was still being asked belongs to a turn that is over
    this.permissions.cancelAll();
    this.deps.log.info('turn.returned', { ...facts, state: end.state, stopReason: end.stopReason });
    return end;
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
      await Promise.race([this.connection.closeSession({ sessionId: this.runnerSessionId }).catch(() => undefined), this.exited, timeout(this.deps.closeGraceMs ?? 2000)]);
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
}
