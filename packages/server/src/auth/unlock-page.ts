import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

const STYLE = `:root{--background:#191919;--foreground:#e3e3e3;--card:#202020;--muted-foreground:#9c9c9c;--border:#2d2d2d;--input:#6a6a6a;--primary:#9b85d0;--destructive:#d97b79}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--background);color:var(--foreground);font:14px/1.5 system-ui,sans-serif}
form{width:100%;max-width:380px;border:1px solid var(--border);background:var(--card);border-radius:12px;padding:28px 24px 22px;display:flex;flex-direction:column;gap:16px}
h1{margin:0;text-align:center;font-size:18px;font-weight:600}
p{margin:0;text-align:center;color:var(--muted-foreground);font-size:13px}
label{font-size:13px;font-weight:500}
input{width:100%;height:36px;margin-top:6px;padding:0 10px;border-radius:6px;border:1px solid var(--input);background:var(--background);color:var(--foreground);font:13px ui-monospace,monospace}
input:focus-visible,button:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
input[aria-invalid=true]{border-color:var(--destructive)}
button{height:36px;border:0;border-radius:6px;background:var(--primary);color:var(--background);font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.7;cursor:default}
#err{color:var(--destructive);text-align:left;margin-top:6px}
code{font-family:ui-monospace,monospace}
`;

const SCRIPT = `const f=document.getElementById('f'),tok=document.getElementById('tok'),err=document.getElementById('err'),go=document.getElementById('go');
f.addEventListener('submit',async(e)=>{e.preventDefault();go.disabled=true;go.textContent='Checking…';err.hidden=true;tok.removeAttribute('aria-invalid');
try{const r=await fetch('/api/auth/unlock',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:tok.value})});
if(r.ok){location.reload();return}
const b=await r.json().catch(()=>({}));err.textContent=b.error||'Could not unlock. Try again.'}catch{err.textContent='Could not reach the server.'}
err.hidden=false;tok.setAttribute('aria-invalid','true');go.disabled=false;go.textContent='Unlock'});
`;

/**
 * Script and style are inline and allowed only by their hashes, so the CSP forbids every other source; the page
 * posts only to this origin. Colours are the dark `original` tint's tokens, copied because no stylesheet is served
 * before sign-in.
 */
const hash = (text: string): string => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const CSP = `default-src 'none'; style-src ${hash(STYLE)}; script-src ${hash(SCRIPT)}; img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`;

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark">
<link rel="icon" href="/favicon.ico" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<title>Sign in to Relay</title>
<style>${STYLE}</style></head><body>
<form id="f" aria-labelledby="h">
<h1 id="h">Sign in to Relay</h1>
<p>This Relay asks for its access token.</p>
<div><label for="tok">Access token</label>
<input id="tok" type="password" autocomplete="current-password" required autofocus aria-describedby="err hint">
<p id="err" role="alert" hidden></p></div>
<button id="go" type="submit">Unlock</button>
<p id="hint">Find your token in Settings → Server &amp; Updates, or run <code>relay auth token</code> on the host.</p>
</form>
<script>${SCRIPT}</script></body></html>`;

/** The standalone sign-in page: served in place of the app while a browser has no session, so no app code leaks before it. */
export function unlockPage(res: ServerResponse): void {
  res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP }).end(PAGE);
}
