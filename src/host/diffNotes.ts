import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Runtime } from '../runtime/Runtime';
import { relativeInside } from '../shared/contracts/changes';

/**
 * Notes on a run's changes (brief, section 11.4): the user leaves line notes in the editor with
 * VS Code's own comments, then sends them all to the agent as one message. Notes can be left on
 * any file inside the folder of a session that is open (its checkout or its run's worktree).
 */
export function registerDiffNotes(context: vscode.ExtensionContext, runtime: Runtime): void {
  const controller = vscode.comments.createCommentController('relay.notes', 'Notes for the agent');
  controller.options = { prompt: 'Leave a note for the agent', placeHolder: 'What should change here?' };
  const threads = new Set<vscode.CommentThread>();

  /** The live session whose folder holds the file: the most recently used one when several do. */
  const sessionOf = (uri: vscode.Uri) =>
    runtime.journal
      .listSessions()
      .filter((session) => session.cwd && runtime.sessions.isLive(session.id) && relativeInside(session.cwd, uri.fsPath))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];

  controller.commentingRangeProvider = {
    provideCommentingRanges(document) {
      return document.uri.scheme === 'file' && sessionOf(document.uri) ? [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)] : [];
    },
  };

  context.subscriptions.push(
    controller,
    // The comment box's own button: adds the note to its thread
    vscode.commands.registerCommand('relay.notes.add', (reply: vscode.CommentReply) => {
      const text = reply.text.trim();
      if (!text) {
        return;
      }
      reply.thread.comments = [...reply.thread.comments, { body: text, mode: vscode.CommentMode.Preview, author: { name: 'You' } }];
      reply.thread.label = 'Note for the agent';
      threads.add(reply.thread);
    }),
    vscode.commands.registerCommand('relay.notes.discard', (thread: vscode.CommentThread) => {
      threads.delete(thread);
      thread.dispose();
    }),
    vscode.commands.registerCommand('relay.notes.send', async () => {
      const live = [...threads].filter((thread) => thread.comments.length);
      if (!live.length) {
        void vscode.window.showInformationMessage('There are no notes to send. Add one from the + in the gutter of a file the agent changed.');
        return;
      }
      // One batch per session: each note goes to the agent working in the folder its file is in
      const bySession = new Map<string, { name: string; cwd: string; notes: string[]; threads: vscode.CommentThread[] }>();
      for (const thread of live) {
        const session = sessionOf(thread.uri);
        if (!session?.cwd) {
          continue;
        }
        const batch = bySession.get(session.id) ?? { name: session.agentName, cwd: session.cwd, notes: [], threads: [] };
        const file = relativeInside(session.cwd, thread.uri.fsPath) ?? path.basename(thread.uri.fsPath);
        const lines = thread.range && thread.range.start.line !== thread.range.end.line ? `${thread.range.start.line + 1}-${thread.range.end.line + 1}` : String((thread.range?.start.line ?? 0) + 1);
        batch.notes.push(`- ${file}:${lines}\n${thread.comments.map((comment) => `  ${String(typeof comment.body === 'string' ? comment.body : comment.body.value).replace(/\n/g, '\n  ')}`).join('\n')}`);
        batch.threads.push(thread);
        bySession.set(session.id, batch);
      }
      let sent = 0;
      for (const [sessionId, batch] of bySession) {
        const answer = await runtime.request('session.send', { sessionId, text: `Notes on your changes (${batch.notes.length}):\n\n${batch.notes.join('\n\n')}` });
        if (answer.ok) {
          sent += batch.notes.length;
          for (const thread of batch.threads) {
            threads.delete(thread);
            thread.dispose();
          }
        }
      }
      void vscode.window.showInformationMessage(sent ? `Sent ${sent} note${sent === 1 ? '' : 's'} to ${[...bySession.values()].map((batch) => batch.name).join(', ')}.` : 'The notes could not be sent: their agent is not running.');
    }),
  );
}
