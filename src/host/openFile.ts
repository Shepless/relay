import * as vscode from 'vscode';

/**
 * How Relay opens a file. The rule across Relay: a markdown file is opened to be read, as the page
 * it makes, not as its source. Only a button that says it edits (or a file just made, to be
 * written) opens the source. The page has VS Code's own button to show the source.
 */
export async function openToRead(file: string, options: { line?: number; keep?: boolean } = {}): Promise<void> {
  // Everything Relay opens to be read goes to its own Viewer, once the screens have set it up
  if (viewer) {
    return viewer(file, { line: options.line });
  }
  const uri = vscode.Uri.file(file);
  // (a line in a markdown file is still read as the page: a step that read a note named its line, not a wish to edit it)
  if (isMarkdown(file)) {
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

/** Relay's own Viewer, which every file opened to be read goes to (set up with the screens, see chatPanels). */
let viewer: ((file: string, options: { line?: number }) => Promise<void>) | undefined;

export function useViewer(open: (file: string, options: { line?: number }) => Promise<void>): void {
  viewer = open;
}

/** A markdown file: opened as the page it makes. */
export const isMarkdown = (file: string): boolean => /\.(md|markdown)$/i.test(file);

/** Opens a file's source, to be edited. */
export async function openToEdit(file: string): Promise<void> {
  await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false });
}
