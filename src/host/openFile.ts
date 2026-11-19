import * as vscode from 'vscode';

/**
 * How Relay opens a file. The rule across Relay: a markdown file is opened to be read, as the page
 * it makes, not as its source. Only a button that says it edits (or a file just made, to be
 * written) opens the source. The page has VS Code's own button to show the source.
 */
export async function openToRead(file: string, options: { line?: number; keep?: boolean } = {}): Promise<void> {
  const uri = vscode.Uri.file(file);
  // (a link to a line is a link into the source)
  if (/\.(md|markdown)$/i.test(file) && !options.line) {
    try {
      await vscode.commands.executeCommand('markdown.showPreview', uri);
      return;
    } catch {
      // no markdown preview in this window: the source is better than nothing
    }
  }
  const position = options.line ? new vscode.Position(Math.max(0, options.line - 1), 0) : undefined;
  await vscode.window.showTextDocument(uri, { preview: !options.keep, selection: position && new vscode.Range(position, position) });
}

/** Opens a file's source, to be edited. */
export async function openToEdit(file: string): Promise<void> {
  await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
}
