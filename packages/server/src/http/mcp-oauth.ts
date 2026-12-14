// The browser lands here after the owner approves an MCP server's sign-in. It sits behind the same edge auth as every
// other route (the owner's own browser carries that credential); it completes the pending flow and answers a small
// page that tells the opener tab the outcome and closes itself.
import { randomBytes } from 'node:crypto';
import type { McpOAuth } from '../mcp/oauth-flows';
import { CodedError } from '../ws/project-served';
import type { RouteHandlers } from './router';

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => ESCAPES[char] as string);

/** Longest provider-supplied text echoed back; the rest is cut so a crafted link cannot fill the page. */
const MAX_SHOWN = 300;

interface Outcome {
  readonly ok: boolean;
  readonly serverId: string | null;
  readonly message: string;
}

function page(outcome: Outcome, nonce: string): string {
  const title = outcome.ok ? 'Signed in' : 'Sign-in failed';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><main id="result" data-ok="${outcome.ok}" data-server="${escapeHtml(outcome.serverId ?? '')}"><h1>${title}</h1><p>${escapeHtml(outcome.message)}</p><p>You can close this tab.</p></main>
<script nonce="${nonce}">
const el = document.getElementById('result');
if (window.opener) window.opener.postMessage({ type: 'relay-mcp-oauth', ok: el.dataset.ok === 'true', serverId: el.dataset.server }, window.location.origin);
window.close();
</script></body></html>`;
}

/** `GET /api/mcp/oauth/callback`: completes the pending sign-in named by `state`; 200 when it connected, 400 otherwise. */
export function mcpOAuthRoutes(oauth: Pick<McpOAuth, 'finish'>): RouteHandlers {
  return {
    '/api/mcp/oauth/callback': async ({ res, query }) => {
      const state = query.get('state') ?? '';
      const code = query.get('code') ?? undefined;
      const error = query.get('error') ?? undefined;
      const detail = query.get('error_description')?.slice(0, MAX_SHOWN);
      let outcome: Outcome;
      try {
        const { serverId } = await oauth.finish({ state, ...(code === undefined ? {} : { code }), ...(error === undefined ? {} : { error }) });
        outcome = { ok: true, serverId, message: 'The MCP server is connected.' };
      } catch (caught) {
        if (!(caught instanceof CodedError)) console.error('relay-server: an MCP sign-in could not be completed:', caught);
        const reason = caught instanceof CodedError ? caught.message : 'The sign-in could not be completed.';
        outcome = { ok: false, serverId: null, message: detail === undefined ? reason : `${reason}: ${detail}` };
      }
      const nonce = randomBytes(16).toString('base64');
      res
        .writeHead(outcome.ok ? 200 : 400, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        })
        .end(page(outcome, nonce));
    },
  };
}
