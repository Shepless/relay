import * as vscode from 'vscode';

import { RELAY_SESSION_TYPE } from './RelayChatSessions';
import type { DirectoryEntry, ModelDirectory } from '../team/ModelDirectory';

export const RELAY_MODEL_VENDOR = 'relay';
/** Key of the effort setting in a model's configuration (the picker's `›` submenu). */
export const EFFORT_KEY = 'effort';

/** The language model picker entry for a directory model. */
export function modelInfo(e: DirectoryEntry): vscode.LanguageModelChatInformation {
  return {
    id: e.lmId,
    name: e.name,
    family: e.family.toLowerCase(),
    version: e.version,
    detail: `${e.provider} · via ${e.runner}`,
    tooltip: `${e.name} (${e.provider}), run through ${e.runner}`,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 64_000,
    isUserSelectable: true,
    capabilities: { toolCalling: false, imageInput: true },
    // Proposed (chatProvider): only in Relay chats; older versions folded away
    targetChatSessionType: RELAY_SESSION_TYPE,
    ...(e.latest ? {} : { category: { label: 'Other Models', order: 1 } }),
    ...(e.efforts.length ? {
      configurationSchema: {
        properties: {
          [EFFORT_KEY]: {
            type: 'string',
            title: 'Effort',
            enum: e.efforts,
            enumItemLabels: e.efforts.map(v => (v === 'xhigh' ? 'Extra High' : v.charAt(0).toUpperCase() + v.slice(1))),
            group: 'navigation',
          },
        },
      },
    } : {}),
  } as vscode.LanguageModelChatInformation;
}

/**
 * Relay's chat models: every model the configured agents offer (see
 * ModelDirectory), shown in VS Code's own model picker in Relay chats. The
 * agents do the work; the picked model and its effort are applied to the
 * agent on each request. VS Code also needs some model on every request (no
 * Copilot means no default), so before any agent has reported its models a
 * single "Relay" placeholder is offered.
 *
 * If VS Code asks a model to answer something itself (e.g. a title), it
 * replies with a short neutral text.
 */
export function registerRelayModels(context: vscode.ExtensionContext, directory: ModelDirectory): void {
  const changed = new vscode.EventEmitter<void>();
  context.subscriptions.push(changed, directory.onDidChange(() => changed.fire()));
  const placeholder = {
    id: 'relay', name: 'Relay', family: 'relay', version: '1', maxInputTokens: 1_000_000, maxOutputTokens: 64_000,
    isUserSelectable: true, capabilities: {}, targetChatSessionType: RELAY_SESSION_TYPE,
  } as vscode.LanguageModelChatInformation;

  const provider: vscode.LanguageModelChatProvider = {
    onDidChangeLanguageModelChatInformation: changed.event,
    provideLanguageModelChatInformation: () => {
      const entries = directory.entries();
      return entries.length ? entries.map(modelInfo) : [placeholder];
    },
    provideLanguageModelChatResponse: async (_model, messages, _options, progress) => {
      const lastUser = [...messages].reverse().find(m => m.role === vscode.LanguageModelChatMessageRole.User);
      const text = lastUser?.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join(' ').trim() ?? '';
      progress.report(new vscode.LanguageModelTextPart(text.split('\n')[0].slice(0, 60) || 'Relay chat'));
    },
    provideTokenCount: async (_model, text) => {
      const s = typeof text === 'string' ? text : text.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('');
      return Math.ceil(s.length / 4);
    },
  };
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(RELAY_MODEL_VENDOR, provider));
}

/** Point the chat's model picker at a model (VS Code's own command). */
export async function selectModel(e: DirectoryEntry): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.chat.changeModel', {
    vendor: RELAY_MODEL_VENDOR, id: e.lmId, family: e.family.toLowerCase(),
  });
}
