/**
 * A scripted runner for tests: a real process that speaks the agent client protocol over stdio.
 *
 * A prompt whose text holds `{"steps":[...]}` runs those steps in order; any other prompt is
 * answered with `echo: <text>`. Steps:
 *   {"say": "text"}                        an answer chunk
 *   {"think": "text"}                      a thought chunk
 *   {"tool": {"id", "title", "kind", "status"}}        a tool call
 *   {"toolUpdate": {"id", "status", "title"}}          an update to it
 *   {"permission": {"id", "title"}}        asks permission, then says `permission: <outcome>`
 *   {"wait": ms}                           pauses (a cancel ends the pause and the turn)
 *   {"hang": true}                         never returns and ignores cancel
 *   {"helper": true}                       starts a helper process and says `helper: <pid>`
 *   {"exit": code}                         the process exits
 *   {"stop": "max_tokens"}                 ends the turn with that stop reason
 *   {"echoPrompt": true}                   says back the whole prompt text it received
 *   {"unknown": true}                      sends an update of a kind Relay does not know
 *   {"write": {"path", "text"}}            writes a file (relative to the session folder, or absolute)
 *   {"remove": "path"}                     deletes a file
 *
 * Arguments: --no-resume (cannot resume or load), --load-only (loads by replaying, cannot resume),
 * --options (offers a model option), --fail-start (exits before answering initialize).
 */
import { AgentSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk';
import type { Agent, PromptRequest, PromptResponse } from '@agentclientprotocol/sdk';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { Readable, Writable } from 'node:stream';

const flag = (name: string) => process.argv.includes(name);
if (flag('--fail-start')) {
  process.exit(3);
}

type Step = Record<string, any>;

class FakeAgent implements Agent {
  private cancels = new Map<string, () => void>();
  private model = 'fake-smart';
  private count = 0;

  constructor(private readonly conn: AgentSideConnection) {}

  async initialize() {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'fake-agent', version: '1.0.0' },
      agentCapabilities: {
        loadSession: !flag('--no-resume'),
        promptCapabilities: { image: true },
        sessionCapabilities: { ...(flag('--no-resume') || flag('--load-only') ? {} : { resume: {} }), close: {} },
      },
    };
  }

  private configOptions() {
    return flag('--options')
      ? [
          {
            id: 'model',
            name: 'Model',
            category: 'model' as const,
            type: 'select' as const,
            currentValue: this.model,
            options: [
              { value: 'fake-smart', name: 'Smart' },
              { value: 'fake-fast', name: 'Fast' },
            ],
          },
        ]
      : undefined;
  }

  async newSession() {
    return { sessionId: `fake-${process.pid}-${++this.count}`, configOptions: this.configOptions() };
  }

  async resumeSession() {
    return { configOptions: this.configOptions() };
  }

  async loadSession(params: { sessionId: string }) {
    // A load replays the old conversation; a client that already has it must not record it twice
    await this.conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed question' } } });
    await this.conn.sessionUpdate({ sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed answer' } } });
    return { configOptions: this.configOptions() };
  }

  async closeSession() {
    return {};
  }

  async setSessionConfigOption(params: { configId: string; value: unknown }) {
    if (params.configId === 'model' && typeof params.value === 'string') {
      this.model = params.value;
    }
    return { configOptions: this.configOptions() ?? [] };
  }

  async authenticate() {
    return {};
  }

  async cancel(params: { sessionId: string }) {
    this.cancels.get(params.sessionId)?.();
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const sessionId = params.sessionId;
    const text = params.prompt.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n');
    const send = (update: any) => this.conn.sessionUpdate({ sessionId, update });
    const say = (words: string) => send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: words } });

    let cancelled = false;
    let wake: (() => void) | undefined;
    this.cancels.set(sessionId, () => {
      cancelled = true;
      wake?.();
    });

    const at = text.indexOf('{"steps"');
    let steps: Step[];
    if (at < 0) {
      steps = [{ say: `echo: ${text}` }];
    } else {
      steps = (JSON.parse(text.slice(at)) as { steps: Step[] }).steps;
    }

    let stopReason: PromptResponse['stopReason'] = 'end_turn';
    for (const step of steps) {
      if (cancelled) {
        break;
      }
      if (step.say !== undefined) {
        await say(step.say);
      } else if (step.think !== undefined) {
        await send({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: step.think } });
      } else if (step.tool) {
        await send({ sessionUpdate: 'tool_call', toolCallId: step.tool.id, title: step.tool.title ?? 'Tool', kind: step.tool.kind ?? 'other', status: step.tool.status ?? 'pending', futureField: { kept: true } });
      } else if (step.toolUpdate) {
        const { id, ...rest } = step.toolUpdate;
        await send({ sessionUpdate: 'tool_call_update', toolCallId: id, ...rest });
      } else if (step.permission) {
        const response = await this.conn.requestPermission({
          sessionId,
          toolCall: { toolCallId: step.permission.id, title: step.permission.title ?? 'Edit file' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        });
        if (!cancelled) {
          await say(`permission: ${response.outcome.outcome === 'selected' ? response.outcome.optionId : 'cancelled'}`);
        }
      } else if (step.wait !== undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, step.wait);
        });
      } else if (step.hang) {
        await new Promise(() => undefined);
      } else if (step.helper) {
        // Like an MCP server a runner starts: same process group, never exits by itself
        const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        await say(`helper: ${helper.pid}`);
      } else if (step.exit !== undefined) {
        process.exit(step.exit);
      } else if (step.stop) {
        stopReason = step.stop;
      } else if (step.echoPrompt) {
        await say(text);
      } else if (step.write) {
        const target = nodePath.resolve(process.cwd(), step.write.path);
        fs.mkdirSync(nodePath.dirname(target), { recursive: true });
        fs.writeFileSync(target, step.write.text);
      } else if (step.remove) {
        fs.rmSync(nodePath.resolve(process.cwd(), step.remove), { force: true });
      } else if (step.unknown) {
        await send({ sessionUpdate: 'usage_update', used: 1, size: 2 });
      }
    }
    this.cancels.delete(sessionId);
    return { stopReason: cancelled ? 'cancelled' : stopReason };
  }
}

const stream = ndJsonStream(Writable.toWeb(process.stdout) as WritableStream<Uint8Array>, Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>);
new AgentSideConnection((conn) => new FakeAgent(conn), stream);
