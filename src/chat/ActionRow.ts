import * as vscode from 'vscode';

export interface Action { title: string; command: string; arguments?: unknown[] }

/**
 * A card's choices on one row with a gap between them (VS Code's chat puts each button on
 * its own line), drawn as command links. A background task's stream (no chat on screen)
 * gets real buttons, which it turns into a notification's choices.
 */
export function actionRow(stream: vscode.ChatResponseStream, actions: Action[]): void {
  if ((stream as { isBackground?: boolean }).isBackground) {
    for (const a of actions) { stream.button({ title: a.title, command: a.command, arguments: a.arguments }); }
    return;
  }
  const link = (a: Action) => `[${a.title.replace(/[[\]]/g, '')}](command:${a.command}?${encodeURIComponent(JSON.stringify(a.arguments ?? []))} "${a.title.replace(/"/g, "'")}")`;
  const md = new vscode.MarkdownString(`\n\n${actions.map(link).join('&nbsp;&nbsp;&nbsp;·&nbsp;&nbsp;&nbsp;')}\n\n`);
  md.isTrusted = { enabledCommands: [...new Set(actions.map(a => a.command))] };
  stream.markdown(md);
}
