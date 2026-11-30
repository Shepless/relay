import type { RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';
import type { QuestionAnswer } from '../../../shared/contracts/items';
import type { SessionSink } from '../../runners/RunnerAdapter';

/**
 * A runner's permission requests, turned into questions for the user (brief, section 8.5). The
 * request stays open, without a dialog, until it is answered from the chat or the board, or until
 * the turn is stopped.
 */
export class PermissionRequests {
  private readonly waiting = new Map<string, { optionIds: Set<string>; resolve: (response: RequestPermissionResponse) => void }>();
  private counter = 0;

  constructor(private readonly sink: SessionSink) {}

  request(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const callId = params.toolCall?.toolCallId;
    const questionId = `perm:${callId ?? 'none'}:${++this.counter}`;
    // (Claude Code says the tool's own name beside its title: "mcp__relay__roadmap_status")
    const toolName = (params.toolCall?._meta as { claudeCode?: { toolName?: unknown } } | null | undefined)?.claudeCode?.toolName;
    // (the command line of a shell command, as the AI tool gives it: Claude Code's `command`, Antigravity's `CommandLine`)
    const raw = (params.toolCall?.rawInput ?? {}) as { command?: unknown; CommandLine?: unknown; cmd?: unknown };
    const said = [raw.command, raw.CommandLine, raw.cmd].find((value) => typeof value === 'string' || (Array.isArray(value) && value.every((part) => typeof part === 'string')));
    const command = Array.isArray(said) ? said.join(' ') : (said as string | undefined);
    const options = (params.options ?? []).map((option) => ({ id: option.optionId, label: option.name, kind: option.kind }));
    return new Promise((resolve) => {
      this.waiting.set(questionId, { optionIds: new Set(options.map((option) => option.id)), resolve });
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

  /** The turn is over or the runner has gone: nothing waits any more. */
  cancelAll(): void {
    for (const [questionId, waiting] of [...this.waiting]) {
      this.waiting.delete(questionId);
      waiting.resolve({ outcome: { outcome: 'cancelled' } });
      this.sink.questionCancelled(questionId);
    }
  }
}
