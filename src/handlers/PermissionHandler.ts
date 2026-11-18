import * as vscode from 'vscode';
import { log } from '../utils/Logger';
import { sendEvent } from '../utils/TelemetryManager';
import { clipTitle, traceEvent } from '../trace/Trace';

import type { PermissionOption, RequestPermissionRequest, RequestPermissionResponse } from '@agentclientprotocol/sdk';

/**
 * Shows a permission request in a chat UI. Resolves to the chosen optionId,
 * 'cancelled', or undefined when that UI is unavailable.
 */
export type InlinePermissionPrompter = (params: RequestPermissionRequest) => Promise<string | undefined>;

/** The agent's preferred allow / reject option (the "once" variant when offered). */
export function pickOption(options: PermissionOption[], kind: 'allow' | 'reject'): PermissionOption | undefined {
  return options.find(o => o.kind === `${kind}_once`) ?? options.find(o => o.kind.startsWith(kind));
}

type ClaudeCall = NonNullable<RequestPermissionRequest['toolCall']> & { _meta?: { claudeCode?: { toolName?: unknown } } };

/** Claude Code's exit-plan request: known only by the tool name with the switch_mode kind, never by the title. */
export function isExitPlanRequest(params: RequestPermissionRequest): boolean {
  const call = params.toolCall as ClaudeCall | undefined;
  return call?.kind === 'switch_mode' && call._meta?.claudeCode?.toolName === 'ExitPlanMode';
}

/**
 * The plan of Claude Code's exit-plan request (its read-only agents answer with a plan), else
 * undefined: `rawInput.plan`, or (newer runners send no plan there) the request's text content.
 */
export function exitPlanText(params: RequestPermissionRequest): string | undefined {
  if (!isExitPlanRequest(params)) { return undefined; }
  const call = params.toolCall as ClaudeCall;
  const rawPlan = (call.rawInput as { plan?: unknown } | undefined)?.plan;
  if (typeof rawPlan === 'string') { return rawPlan.trim() ? rawPlan : undefined; }
  if (rawPlan !== undefined || !Array.isArray(call.content)) { return undefined; }
  const texts = call.content.flatMap(c => (c.type === 'content' && c.content.type === 'text' && c.content.text.trim() ? [c.content.text] : []));
  return texts.length ? texts.join('\n\n') : undefined;
}

/**
 * Handles agent protocol permission requests from agents: auto-approve when configured,
 * otherwise the in-chat prompt, falling back to a QuickPick.
 */
export class PermissionHandler {
  constructor(
    private readonly inlinePrompter?: InlinePermissionPrompter,
    /** Runs before any answer, auto-approved ones included (e.g. let VS Code snapshot the files first). */
    private readonly prepare?: (params: RequestPermissionRequest) => Promise<void> | undefined,
    /** Read-only sessions: refused before anything else, auto-approve settings included. */
    private readonly isReadOnly?: (sessionId: string) => boolean,
    /** A read-only session's plan, from the exit-plan request it is refused (the turn's answer). */
    private readonly keepPlan?: (sessionId: string, text: string) => void,
    /** A read-only session's exit-plan request was refused (its plan may be in a file it wrote). */
    private readonly onExitPlanRefused?: (sessionId: string) => void,
  ) {}

  async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const started = Date.now();
    traceEvent('perm.ask', {
      sessionId: params.sessionId, toolCallId: params.toolCall?.toolCallId, kind: params.toolCall?.kind ?? null,
      title: clipTitle(params.toolCall?.title), locationsCount: params.toolCall?.locations?.length ?? 0,
    });
    // (decisions made in a chat turn are recorded by TurnRouter, which knows how it asked)
    const decided = (mechanism: string, optionId: string | undefined): void => {
      const outcome = !optionId || optionId === 'cancelled' ? 'cancelled' : params.options.find(o => o.optionId === optionId)?.kind ?? 'selected';
      traceEvent('perm.decided', { sessionId: params.sessionId, toolCallId: params.toolCall?.toolCallId, outcome, ms: Date.now() - started, mechanism });
    };
    if (this.isReadOnly?.(params.sessionId)) {
      // Its answer came as a plan: kept for the turn, then refused like any other request (never
      // allowed: an allow switches the session out of plan mode, into one that edits)
      const plan = exitPlanText(params);
      if (plan) {
        this.keepPlan?.(params.sessionId, plan);
        log(`requestPermission: kept the plan of a read-only session (${plan.length} chars)`);
      }
      if (isExitPlanRequest(params)) { this.onExitPlanRefused?.(params.sessionId); }
      log(`requestPermission: refused for a read-only session (${params.toolCall?.title ?? ''})`);
      const reject = pickOption(params.options, 'reject');
      decided('read-only', reject?.optionId);
      return reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : { outcome: { outcome: 'cancelled' } };
    }
    await this.prepare?.(params);
    const autoApprove = vscode.workspace.getConfiguration('relay').get<string>('autoApprovePermissions', 'none');
    const title = params.toolCall?.title || 'Permission Request';
    log(`requestPermission: ${title} (autoApprove=${autoApprove})`);

    const allowOption = autoApprove === 'allowAll' ? pickOption(params.options, 'allow') : undefined;
    if (allowOption) {
      decided('setting-allowAll', allowOption.optionId);
      sendEvent('permission/requested', { permissionType: title, autoApproved: 'true' });
      return { outcome: { outcome: 'selected', optionId: allowOption.optionId } };
    }

    sendEvent('permission/requested', { permissionType: title, autoApproved: 'false' });
    let answer = await this.inlinePrompter?.(params);
    if (answer === undefined) {
      answer = await this.quickPick(params, title);
      decided('quickpick', answer);
    }

    if (answer === 'cancelled') {
      log('Permission cancelled by user');
      sendEvent('permission/responded', { permissionType: title, outcome: 'cancelled' });
      return { outcome: { outcome: 'cancelled' } };
    }
    log(`Permission selected: ${answer}`);
    sendEvent('permission/responded', { permissionType: title, action: answer, outcome: 'selected' });
    return { outcome: { outcome: 'selected', optionId: answer } };
  }

  private async quickPick(params: RequestPermissionRequest, title: string): Promise<string> {
    const items = params.options.map(option => ({
      label: `${option.kind.startsWith('allow') ? '$(check)' : '$(x)'} ${option.name}`,
      description: option.kind,
      optionId: option.optionId,
    }));
    const selection = await vscode.window.showQuickPick(items, {
      placeHolder: title,
      title: 'Agent Permission Request',
      ignoreFocusOut: true,
    });
    return selection?.optionId ?? 'cancelled';
  }
}
