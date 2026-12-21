import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';

const STYLE = `:root{color-scheme:dark;--frame:#0b0b0d;--background:#151515;--card:#222222;--foreground:#f0eff3;--muted-foreground:#aaa9af;--raised-edge:rgb(255 255 255 / 8%);--field-edge:rgb(255 255 255 / 9%);--hairline:#ffffff1f;--pill:rgb(255 255 255 / 7%);--primary:#9b85d0;--destructive:#e48482;--radius-sm:6px;--radius-lg:14px;--shadow-window:0 24px 64px rgb(0 0 0 / 45%),0 2px 8px rgb(0 0 0 / 30%);--ease-open:cubic-bezier(0.32,0.72,0,1);--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
*{box-sizing:border-box}
[hidden]{display:none!important}
html,body{margin:0;min-height:100vh;min-height:100dvh}
body{display:grid;place-items:center;padding:24px;background:radial-gradient(60% 55% at 50% 0%,rgb(155 133 208 / 9%),transparent 70%),var(--frame);color:var(--foreground);font:14px/22px "Inter Variable",Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-font-smoothing:antialiased}
@keyframes modal-in{from{opacity:0;transform:translate3d(0,8px,0) scale(.985)}to{opacity:1;transform:none}}
@keyframes spin{to{transform:rotate(360deg)}}
form{width:100%;max-width:380px;background:var(--card);border:1px solid var(--raised-edge);border-radius:var(--radius-lg);box-shadow:var(--shadow-window);padding:28px 24px 0;display:flex;flex-direction:column;gap:18px;animation:modal-in 260ms var(--ease-open) both}
.brand{display:flex;flex-direction:column;align-items:center;gap:12px;text-align:center}
.logo{width:36px;height:36px;flex:none}
h1{margin:0;font-size:16px;line-height:22px;font-weight:600;letter-spacing:-0.015em}
.brand p{margin:2px 0 0;font-size:13px;line-height:18px;color:var(--muted-foreground)}
.fld{display:flex;flex-direction:column;gap:6px;min-width:0}
label{font-size:13px;line-height:18px;font-weight:500}
.tok{display:flex;align-items:center;height:40px;padding:0 4px 0 12px;border-radius:var(--radius-sm);background:var(--background);border:1px solid var(--field-edge)}
.tok input{all:unset;flex:1;min-width:0;font-family:var(--mono);font-size:13px;letter-spacing:.04em;color:var(--foreground)}
.tok input::placeholder{color:var(--muted-foreground);letter-spacing:0}
.tok.invalid{border-color:var(--destructive)}
.tok:focus-within{outline:2px solid var(--primary);outline-offset:2px}
svg.i{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
svg.i.sm{width:14px;height:14px}
.eye{all:unset;box-sizing:border-box;cursor:pointer;width:32px;height:32px;border-radius:var(--radius-sm);display:grid;place-items:center;color:var(--muted-foreground);flex:none}
.eye:hover{background:var(--pill);color:var(--foreground)}
.eye:focus-visible,#go:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.eye[aria-pressed=true] .eo,.eye[aria-pressed=false] .ec{display:none}
#go{font:inherit;font-size:14px;line-height:18px;font-weight:500;width:100%;height:40px;padding:0 12px;border:0;border-radius:var(--radius-sm);background:var(--primary);color:var(--background);display:inline-flex;align-items:center;justify-content:center;gap:6px;cursor:pointer;transition:background-color 120ms,transform 120ms}
#go:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 88%,var(--foreground))}
#go:active:not(:disabled){transform:scale(.985)}
#go:disabled{opacity:.45;cursor:not-allowed}
#sp{display:none;animation:spin 1s linear infinite}
form[aria-busy=true] #sp{display:block}
.alert{display:flex;gap:6px;align-items:center;font-size:12px;line-height:18px;color:var(--destructive);margin-top:2px}
.foot{margin:0 -24px;padding:14px 24px 16px;border-top:1px solid var(--hairline);font-size:12px;line-height:18px;color:var(--muted-foreground);text-align:center}
.foot b{font-weight:500;color:var(--foreground)}
.foot code{font-family:var(--mono);font-size:11.5px;color:var(--foreground);background:var(--pill);padding:1px 5px;border-radius:4px}
@media (max-width:767px),(pointer:coarse){.tok{height:44px;padding:0 0 0 12px}.tok input{font-size:16px}.eye{width:44px;height:42px}#go{height:44px}}
@media (max-width:390px){body{padding:32px 16px;background:radial-gradient(80% 40% at 50% 0%,rgb(155 133 208 / 9%),transparent 70%),var(--background)}form{max-width:none;padding:24px 20px 0}.foot{margin:0 -20px;padding:14px 20px 16px}}
@media (prefers-reduced-motion:reduce){form,#sp{animation:none}}
`;

const SCRIPT = `const f=document.getElementById('f'),tok=document.getElementById('tok'),tw=document.getElementById('tw'),eye=document.getElementById('eye'),err=document.getElementById('err'),et=document.getElementById('et'),go=document.getElementById('go'),gl=document.getElementById('gl');
eye.addEventListener('click',()=>{const s=tok.type==='password';tok.type=s?'text':'password';eye.setAttribute('aria-label',s?'Hide token':'Show token');eye.setAttribute('aria-pressed',String(s))});
f.addEventListener('submit',async(e)=>{e.preventDefault();f.setAttribute('aria-busy','true');tok.readOnly=true;go.disabled=true;gl.textContent='Checking…';err.hidden=true;tok.removeAttribute('aria-invalid');tw.classList.remove('invalid');
try{const r=await fetch('/api/auth/unlock',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({token:tok.value})});
if(r.ok){location.reload();return}
const b=await r.json().catch(()=>({}));et.textContent=b.error||'Could not unlock. Try again.'}catch{et.textContent='Could not reach the server.'}
err.hidden=false;tok.setAttribute('aria-invalid','true');tw.classList.add('invalid');f.removeAttribute('aria-busy');tok.readOnly=false;go.disabled=false;gl.textContent='Unlock'});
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
<div class="brand">
<svg class="logo" viewBox="0 0 100 100" role="img" aria-label="Relay"><g fill="#9b7bff"><path d="M 67.3 11.2 A 40.5 40.5 0 0 1 88.2 55.4 A 2.6 2.6 0 0 1 83.1 54.6 A 31.5 31.5 0 0 0 62.0 23.1 A 6.5 6.5 0 0 1 67.3 11.2 Z" transform="rotate(240 50 50)"/><circle cx="50" cy="14" r="4.8"/></g><g fill="#f59e1b"><path d="M 67.3 11.2 A 40.5 40.5 0 0 1 88.2 55.4 A 2.6 2.6 0 0 1 83.1 54.6 A 31.5 31.5 0 0 0 62.0 23.1 A 6.5 6.5 0 0 1 67.3 11.2 Z"/><circle cx="81.2" cy="68" r="4.8"/></g><g fill="#2cb5f6"><path d="M 67.3 11.2 A 40.5 40.5 0 0 1 88.2 55.4 A 2.6 2.6 0 0 1 83.1 54.6 A 31.5 31.5 0 0 0 62.0 23.1 A 6.5 6.5 0 0 1 67.3 11.2 Z" transform="rotate(120 50 50)"/><circle cx="18.8" cy="68" r="4.8"/></g></svg>
<div><h1 id="h">Sign in to Relay</h1>
<p>Enter this host's access token to unlock Relay.</p></div>
</div>
<div class="fld"><label for="tok">Access token</label>
<div id="tw" class="tok"><input id="tok" type="password" autocomplete="current-password" spellcheck="false" autocapitalize="off" autocorrect="off" required autofocus aria-describedby="err hint"><button id="eye" type="button" class="eye" aria-label="Show token" aria-pressed="false"><svg class="i eo" aria-hidden="true" viewBox="0 0 24 24"><path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/></svg><svg class="i ec" aria-hidden="true" viewBox="0 0 24 24"><path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49M14.084 14.158a3 3 0 0 1-4.242-4.242M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143M2 2l20 20"/></svg></button></div>
<div id="err" class="alert" role="alert" hidden><svg class="i sm" aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg><span id="et"></span></div></div>
<button id="go" type="submit"><svg id="sp" class="i sm" aria-hidden="true" viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg><span id="gl">Unlock</span></button>
<p class="foot" id="hint">Find it in <b>Settings → Server &amp; Updates → Access &amp; Network</b>, or run <code>relay auth token</code> on the host.</p>
</form>
<script>${SCRIPT}</script></body></html>`;

/** The standalone sign-in page: served in place of the app while a browser has no session, so no app code leaks before it. */
export function unlockPage(res: ServerResponse): void {
  res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': CSP }).end(PAGE);
}
