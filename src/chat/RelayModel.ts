import * as vscode from 'vscode';

import { RELAY_SESSION_TYPE } from './RelayChatSessions';

export const RELAY_MODEL_VENDOR = 'relay';

/**
 * VS Code attaches a language model to every chat request and, when the chat
 * has none selected, falls back to a default that only Copilot provides. With
 * no Copilot sign-in the request then fails ("Language model unavailable")
 * before Relay sees it.
 *
 * This provider offers one "Relay" model, shown only in Relay chats
 * (`targetChatSessionType`), so those requests always have a model. The
 * agents do the work: if VS Code ever asks this model to answer something
 * itself (e.g. a title), it replies with a short neutral text.
 */
export function registerRelayModel(context: vscode.ExtensionContext): void {
  const info = {
    id: 'relay',
    name: 'Relay',
    family: 'relay',
    version: '1',
    detail: 'Your agents answer; Relay routes the chat to them',
    maxInputTokens: 1_000_000,
    maxOutputTokens: 64_000,
    isUserSelectable: true,
    capabilities: { toolCalling: false, imageInput: true },
    // Proposed (chatProvider): only offered in Relay chats
    targetChatSessionType: RELAY_SESSION_TYPE,
  } as vscode.LanguageModelChatInformation;

  const provider: vscode.LanguageModelChatProvider = {
    provideLanguageModelChatInformation: () => [info],
    provideLanguageModelChatResponse: async (_model, messages, _options, progress) => {
      const lastUser = [...messages].reverse().find(m => m.role === vscode.LanguageModelChatMessageRole.User);
      const text = lastUser?.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join(' ').trim() ?? '';
      // A short echo serves as a usable title or summary
      progress.report(new vscode.LanguageModelTextPart(text.split('\n')[0].slice(0, 60) || 'Relay chat'));
    },
    provideTokenCount: async (_model, text) => {
      const s = typeof text === 'string' ? text : text.content.map(p => (p instanceof vscode.LanguageModelTextPart ? p.value : '')).join('');
      return Math.ceil(s.length / 4);
    },
  };
  context.subscriptions.push(vscode.lm.registerLanguageModelChatProvider(RELAY_MODEL_VENDOR, provider));
}
