import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { QuestionAnswer } from '../../../shared/contracts/items';
import type { SessionSink } from '../../runners/RunnerAdapter';

/**
 * The command line a request is for, from the tool's input, as each AI tool names it: `command` (Claude Code, Codex,
 * as words in a list for Codex), `CommandLine` (Antigravity), `cmd`. None for anything else.
 */
export function commandOf(rawInput: unknown): string | undefined {
  const input = rawInput && typeof rawInput === 'object' ? (rawInput as Record<string, unknown>) : {};
  const said = input.command ?? input.CommandLine ?? input.commandLine ?? input.cmd;
  const line = Array.isArray(said) && said.every((word) => typeof word === 'string') ? said.join(' ') : said;
  return typeof line === 'string' && line.trim() ? line : undefined;
}

/** A step's states that say it is over: it will not wait for an answer any more. */
const ENDED = new Set(['failed', 'completed', 'cancelled', 'canceled']);

/**
 * A runner's permission requests, turned into questions for the user (brief, section 8.5). The
 * request stays open, without a dialog, until it is answered from the chat or the board, or until
 * the turn is stopped. Each is answered exactly once: the first answer goes, and any later one is refused.
 */
export class PermissionRequests {
  private readonly waiting = new Map<string, { optionIds: Set<string>; /** The tool's own way to say no to it, when it offers one. */ reject: string | undefined; callId: string | undefined; resolve: (response: RequestPermissionResponse) => void }>();
  private counter = 0;

  constructor(private readonly sink: SessionSink) {}

  request(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const callId = params.toolCall?.toolCallId;
    const questionId = `perm:${callId ?? 'none'}:${++this.counter}`;
    // (Claude Code says the tool's own name beside its title: "mcp__relay__roadmap_status")
    const toolName = (params.toolCall?._meta as { claudeCode?: { toolName?: unknown } } | null | undefined)?.claudeCode?.toolName;
    const command = commandOf(params.toolCall?.rawInput);
    const options = (params.options ?? []).map((option) => ({ id: option.optionId, label: option.name, kind: option.kind }));
    const reject = (options.find((option) => option.kind === 'reject_once') ?? options.find((option) => option.kind?.startsWith('reject')))?.id;
    return new Promise((resolve) => {
      this.waiting.set(questionId, { optionIds: new Set(options.map((option) => option.id)), reject, callId, resolve });
      this.sink.question({
        questionId,
        questionKind: 'permission',
        title: params.toolCall?.title ?? 'Permission',
        options,
        state: 'open',
        ...(callId ? { callId } : {}),
        // What kind of action it is (read, edit, execute, ...), when the runner says
        ...(typeof params.toolCall?.kind === 'string' ? { toolKind: params.toolCall.kind } : {}),
        ...(typeof toolName === 'string' ? { toolName } : {}),
        ...(command ? { command } : {}),
      });
    });
  }

  /** False when no request with that id is waiting, or the answer names an option the runner did not offer. */
  answer(questionId: string, answer: QuestionAnswer): boolean {
    const waiting = this.waiting.get(questionId);
    if (!waiting) {
      return false;
    }
    if ('optionId' in answer) {
      if (!waiting.optionIds.has(answer.optionId)) {
        return false;
      }
      this.waiting.delete(questionId);
      waiting.resolve({ outcome: { outcome: 'selected', optionId: answer.optionId } });
      return true;
    }
    if ('cancel' in answer) {
      this.waiting.delete(questionId);
      waiting.resolve({ outcome: { outcome: 'cancelled' } });
      return true;
    }
    return false; // a permission request takes one of its options, not text
  }

  /**
   * A step update from the runner. When it ends a step whose request still waits (Antigravity cancels the steps of a
   * reply it gives up on: "expected pending tool step at index 64, got status CORTEX_STEP_STATUS_CANCELED"), the request
   * is answered there and then with the tool's own way to say no, once, and its question withdrawn: no answer can
   * reach that step later, from its card or from anywhere. True when one was withdrawn.
   */
  stepUpdate(update: unknown): boolean {
    const step = update && typeof update === 'object' ? (update as { sessionUpdate?: unknown; toolCallId?: unknown; status?: unknown }) : {};
    if (step.sessionUpdate !== 'tool_call_update' || typeof step.toolCallId !== 'string' || typeof step.status !== 'string' || !ENDED.has(step.status)) {
      return false;
    }
    const [questionId, waiting] = [...this.waiting].find(([, entry]) => entry.callId === step.toolCallId) ?? [];
    if (!questionId || !waiting) {
      return false;
    }
    this.waiting.delete(questionId);
    waiting.resolve({ outcome: waiting.reject ? { outcome: 'selected', optionId: waiting.reject } : { outcome: 'cancelled' } });
    this.sink.questionCancelled(questionId);
    return true;
  }

  /** The turn is over or the runner has gone: nothing waits any more. */
  cancelAll(): void {
    for (const [questionId, waiting] of [...this.waiting]) {
      this.waiting.delete(questionId);
      waiting.resolve({ outcome: { outcome: 'cancelled' } });
      this.sink.questionCancelled(questionId);
    }
  }
}
