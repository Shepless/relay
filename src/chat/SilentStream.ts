import type * as vscode from 'vscode';

/**
 * A response stream that draws nothing: for work that runs after the agent's reply and must
 * not show in the chat (the acceptance verifier's turn). Only the stable methods exist, as
 * no-ops; the proposed ones (native edits, thinking, the question carousel) are absent, so
 * `proposed.ts` feature detection finds none and nothing tries to edit through it. Journal
 * events do not go through a stream, so the turn still shows in the Run Theater.
 */
export function silentStream(): vscode.ChatResponseStream {
  const none = () => undefined;
  return {
    markdown: none, anchor: none, button: none, filetree: none, progress: none, reference: none, push: none,
  } as unknown as vscode.ChatResponseStream;
}
