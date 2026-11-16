import * as vscode from 'vscode';
import * as crypto from 'node:crypto';

/**
 * The HTML of a Relay webview page: CSP (styles and fonts from the extension, scripts by
 * nonce only), codicons, common/base.css then the page's own styles, the page's body, and
 * common/webview.js (shared helpers) before the page's own scripts. Paths are under
 * `resources/` (e.g. ['team', 'team.css']).
 */
export function webviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, page: {
  title: string;
  styles: string[][];
  scripts: string[][];
  body: string;
  /** Extra CSP sources for images (e.g. `https: data:`). */
  img?: string;
  /** Allow inline styles (diagrams drawn as SVG with style attributes: the report viewer). */
  inlineStyles?: boolean;
}): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const uri = (p: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'resources', ...p));
  const img = page.img ? `; img-src ${webview.cspSource} ${page.img}` : '';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}${page.inlineStyles ? " 'unsafe-inline'" : ''}; font-src ${webview.cspSource}${img}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri(['codicons', 'codicon.css'])}">
<link rel="stylesheet" href="${uri(['common', 'base.css'])}">
${page.styles.map(s => `<link rel="stylesheet" href="${uri(s)}">`).join('\n')}
<title>${page.title}</title>
</head>
<body>
${page.body}
<script nonce="${nonce}" src="${uri(['common', 'webview.js'])}"></script>
${page.scripts.map(s => `<script nonce="${nonce}" src="${uri(s)}"></script>`).join('\n')}
</body>
</html>`;
}
