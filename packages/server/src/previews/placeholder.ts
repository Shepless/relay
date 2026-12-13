const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The browser asks for a page (not an API call): it gets the placeholder, everything else keeps the JSON error. */
export const wantsHtml = (method: string | undefined, accept: string | undefined): boolean =>
  method === 'GET' && (accept ?? '').includes('text/html');

/**
 * The page a browser sees at a preview URL that is not running. Self-contained (inline style, no bundle) because the
 * preview origin never serves Relay's SPA; colours mirror the dark `original` surface tokens.
 */
export function placeholderPage(input: { name: string | null; state: string; message: string }): string {
  const starting = input.state === 'starting';
  const title = escapeHtml(input.name ?? 'Preview');
  const badge = escapeHtml(input.state);
  const hint = starting ? '<p class="hint">This page reloads automatically while the preview starts.</p>' : '';
  const refresh = starting ? '<meta http-equiv="refresh" content="3">' : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}
<title>${title} · preview unavailable</title>
<style>
:root{color-scheme:dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#191919;color:#e3e3e3;font:15px/1.5 system-ui,sans-serif}
main{max-width:28rem;margin:1rem;padding:2rem;background:#202020;border:1px solid #282828;border-radius:.75rem;text-align:center}
h1{margin:0 0 .75rem;font-size:1.25rem}
.badge{display:inline-block;padding:.125rem .625rem;border-radius:999px;background:#282828;color:#d2b371;font-size:.8125rem}
p{margin:.75rem 0;color:#b5b5b5}
button{margin-top:.5rem;padding:.5rem 1.25rem;border:0;border-radius:.5rem;background:#9b85d0;color:#191919;font:inherit;font-weight:600;cursor:pointer}
</style></head><body><main>
<h1>${title}</h1><span class="badge">${badge}</span>
<p>${escapeHtml(input.message)}</p>${hint}
<button type="button" onclick="location.reload()">Retry</button>
</main></body></html>`;
}
