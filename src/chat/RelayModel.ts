import * as vscode from 'vscode';

import { RELAY_SESSION_TYPE } from './RelayChatSessions';
import type { DirectoryEntry, ModelDirectory } from '../team/ModelDirectory';

export const RELAY_MODEL_VENDOR = 'relay';
/** Key of the effort setting in a model's configuration (the picker's `›` submenu). */
export const EFFORT_KEY = 'effort';

/**
 * Picker name, led by the model's brand so VS Code's alphabetical list groups
 * by provider ("Claude Fable 5.2", "Gemini 4 Carbon", "GPT-OSS 120B").
 */
export function pickerName(e: DirectoryEntry): string {
  const brand = e.provider === 'Anthropic' ? 'Claude' : e.provider === 'Google' ? 'Gemini' : '';
  return brand && !e.name.toLowerCase().startsWith(brand.toLowerCase()) ? `${brand} ${e.name}` : e.name;
}

/** The language model picker entry for a directory model. */
export function modelInfo(e: DirectoryEntry): vscode.LanguageModelChatInformation {
  return {
    id: e.lmId,
    name: pickerName(e),
    family: e.family.toLowerCase(),
    version: e.version,
    detail: `${e.provider} · via ${e.runner}`,
    tooltip: `${e.name} (${e.provider}), run through ${e.runner}`,
    maxInputTokens: 1_000_000,
    maxOutputTokens: 64_000,
    // VS Code folds "Other Models" only for Copilot's own models, so older versions
    // are left out of the picker instead; they can be switched on in Manage Models
    isUserSelectable: e.latest,
    capabilities: { toolCalling: false, imageInput: true },
    // Proposed (chatProvider): only in Relay chats
    targetChatSessionType: RELAY_SESSION_TYPE,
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
  // VS Code learns a vendor's models only when something asks for them; until then
  // it offers the Relay chat type as "No models available". Ask now, and on changes.
  const resolve = () => { void vscode.lm.selectChatModels({ vendor: RELAY_MODEL_VENDOR }).then(undefined, () => undefined); };
  resolve();
  context.subscriptions.push(directory.onDidChange(resolve));
}

/** Point the chat's model picker at a model (VS Code's own command). */
export async function selectModel(e: DirectoryEntry): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.chat.changeModel', {
    vendor: RELAY_MODEL_VENDOR, id: e.lmId, family: e.family.toLowerCase(),
  });
}
