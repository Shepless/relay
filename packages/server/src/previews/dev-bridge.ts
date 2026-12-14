// The opt-in Proxy Dev Bridge: a script the preview proxy serves at `/__relay_dev_bridge.js` and adds to the preview's
// HTML pages, which reports the page's route, console errors, failed requests and element picks to Relay's own page
// (the iframe's parent) with `postMessage`. Only a preview whose config has `devBridge: true` gets it.
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const BRIDGE_PATH = '/__relay_dev_bridge.js';
/** The largest HTML page the proxy buffers to add the script to; a larger one is passed through untouched. */
export const MAX_BRIDGE_HTML_BYTES = 4 * 1024 * 1024;

/**
 * The script. Plain ES5 in one IIFE, as it runs in whatever browser shows the preview. It talks only to its parent
 * window's origin (never `'*'`) and acts only on messages from that origin's window. The parent origin is only ever the
 * one the proxy checked against Relay's own origins and wrote on the script tag (or kept from an earlier page of the
 * tab); the browser's `ancestorOrigins`, where it has them, can only confirm it, never name a parent of their own.
 */
export const BRIDGE_SCRIPT = `(function () {
  'use strict';
  if (window.__relayDevBridgeLoaded || window.parent === window) return;
  var tag = document.currentScript;
  var ancestors = window.location.ancestorOrigins;
  // a reload or link inside the frame names no parent on the tag, so the first one seen is kept for the tab's session
  var STORED = '__relayDevBridgeParent';
  function stored() { try { return sessionStorage.getItem(STORED); } catch (e) { return null; } }
  var parentOrigin = (tag && tag.getAttribute('data-relay-origin')) || stored() || '';
  if (!/^https?:\\/\\/[^\\/]+$/.test(parentOrigin)) return;
  if (ancestors && ancestors.length && ancestors[0] !== parentOrigin) return;
  try { sessionStorage.setItem(STORED, parentOrigin); } catch (e) { /* storage off: the tag or ancestorOrigins still name it */ }
  window.__relayDevBridgeLoaded = true;

  var MAX_TEXT = 500;
  var MAX_PER_SECOND = 50;
  var sent = 0;
  var windowStart = 0;
  var rafPending = false;

  function send(message) {
    message.__relayDevBridge = 1;
    window.parent.postMessage(message, parentOrigin);
  }
  function viewport() { return { width: window.innerWidth, height: window.innerHeight }; }
  function route() { return location.pathname + location.search + location.hash; }
  function clip(text) { return String(text).slice(0, MAX_TEXT); }
  function throttled() {
    var now = Date.now();
    if (now - windowStart >= 1000) { windowStart = now; sent = 0; }
    return ++sent > MAX_PER_SECOND;
  }
  function describe(value) {
    if (value instanceof Error) return value.message;
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value); } catch (e) { return String(value); }
  }

  function sendRoute(type) {
    send({ type: type, route: route(), title: document.title, scrollY: window.scrollY, viewport: viewport() });
  }

  ['error', 'warn'].forEach(function (level) {
    var original = console[level];
    console[level] = function () {
      var args = Array.prototype.slice.call(arguments);
      if (!throttled()) send({ type: 'console', level: level, message: clip(args.map(describe).join(' ')), at: Date.now() });
      return original.apply(console, args);
    };
  });

  window.addEventListener('error', function (event) {
    if (throttled()) return;
    send({ type: 'error', message: clip(event.message), stack: event.error && event.error.stack ? clip(event.error.stack) : undefined, at: Date.now() });
  });
  window.addEventListener('unhandledrejection', function (event) {
    if (throttled()) return;
    var reason = event.reason;
    send({ type: 'error', message: clip(describe(reason)), stack: reason && reason.stack ? clip(reason.stack) : undefined, at: Date.now() });
  });

  function reportRequest(method, url, status, startedAt) {
    if (status > 0 && status < 400) return;
    if (throttled()) return;
    send({ type: 'network', method: method, url: clip(url), status: status, durationMs: Date.now() - startedAt, at: Date.now() });
  }
  if (typeof window.fetch === 'function') {
    var realFetch = window.fetch;
    window.fetch = function (input, init) {
      var startedAt = Date.now();
      var method = (init && init.method) || (input && input.method) || 'GET';
      var url = typeof input === 'string' ? input : (input && input.url) || String(input);
      return realFetch.apply(this, arguments).then(
        function (response) { reportRequest(method, url, response.status, startedAt); return response; },
        function (error) { reportRequest(method, url, 0, startedAt); throw error; }
      );
    };
  }
  if (window.XMLHttpRequest) {
    var realOpen = XMLHttpRequest.prototype.open;
    // one listener per instance, reading the request it last opened, so a reused XHR reports each request once
    XMLHttpRequest.prototype.open = function (method, url) {
      var xhr = this;
      if (!xhr.__relayRequest) xhr.addEventListener('loadend', function () { var r = xhr.__relayRequest; reportRequest(r.method, r.url, xhr.status, r.startedAt); });
      xhr.__relayRequest = { method: method, url: String(url), startedAt: Date.now() };
      return realOpen.apply(this, arguments);
    };
  }

  ['pushState', 'replaceState'].forEach(function (name) {
    var original = history[name];
    history[name] = function () {
      var result = original.apply(this, arguments);
      sendRoute('route');
      return result;
    };
  });
  window.addEventListener('popstate', function () { sendRoute('route'); });
  window.addEventListener('hashchange', function () { sendRoute('route'); });

  window.addEventListener('scroll', function () {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () { rafPending = false; send({ type: 'scroll', scrollY: window.scrollY }); });
  }, { passive: true });

  window.addEventListener('load', function () {
    setTimeout(function () {
      var timing = performance.getEntriesByType('navigation')[0];
      if (timing) send({ type: 'perf', domContentLoadedMs: Math.round(timing.domContentLoadedEventEnd), loadMs: Math.round(timing.loadEventEnd) });
    }, 0);
  });

  var box = null;
  function selectorOf(element) {
    var parts = [];
    for (var node = element; node && node.nodeType === 1 && parts.length < 6; node = node.parentElement) {
      if (node.id) { parts.unshift('#' + (window.CSS && CSS.escape ? CSS.escape(node.id) : node.id)); break; }
      var name = node.tagName.toLowerCase();
      var index = 1;
      for (var sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) if (sibling.tagName === node.tagName) index++;
      parts.unshift(name + ':nth-of-type(' + index + ')');
    }
    return parts.join(' > ');
  }
  function highlight(element) {
    if (!box) {
      box = document.createElement('div');
      // marked so a live capture leaves the hover highlight out of the owner's screenshot
      box.setAttribute('data-relay-bridge-ui', '');
      box.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #8b7cf6;background:rgba(139,124,246,.15);border-radius:2px';
      document.documentElement.appendChild(box);
    }
    var rect = element.getBoundingClientRect();
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
  }
  function onHover(event) { highlight(event.target); }
  function onPick(event) {
    event.preventDefault();
    event.stopPropagation();
    var rect = event.target.getBoundingClientRect();
    send({
      type: 'pick', selector: selectorOf(event.target), text: clip((event.target.textContent || '').trim()),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, route: route(), viewport: viewport(), scrollY: window.scrollY
    });
  }
  function setPicker(enabled) {
    var toggle = enabled ? 'addEventListener' : 'removeEventListener';
    document[toggle]('mouseover', onHover, true);
    document[toggle]('click', onPick, true);
    if (!enabled && box) { box.remove(); box = null; }
  }

  // Live capture: the visible page (open popovers, typed input, scroll) as an image, with the owner's callouts drawn on.
  var MAX_CAPTURE_CHARS = 3400000;
  function cssOf() {
    var css = '';
    for (var i = 0; i < document.styleSheets.length; i++) {
      try {
        var rules = document.styleSheets[i].cssRules;
        for (var j = 0; j < rules.length; j++) css += rules[j].cssText + '\\n';
      } catch (e) { /* a cross-origin sheet cannot be read: the page is drawn without it */ }
    }
    return css;
  }
  function wrapScrolled(clone, left, top) {
    var inner = document.createElement('div');
    inner.style.cssText = 'transform:translate(' + -left + 'px,' + -top + 'px)';
    while (clone.firstChild) inner.appendChild(clone.firstChild);
    clone.appendChild(inner);
  }
  function snapshot() {
    var clone = document.documentElement.cloneNode(true);
    var live = document.documentElement.querySelectorAll('*');
    var copy = clone.querySelectorAll('*');
    for (var i = 0; i < live.length; i++) {
      var from = live[i];
      var to = copy[i];
      if (from.tagName === 'INPUT') {
        // a password is never drawn: the clone keeps neither the typed value nor the page's own value attribute
        if (String(from.type).toLowerCase() === 'password') to.removeAttribute('value');
        else if (from.type === 'checkbox' || from.type === 'radio') { if (from.checked) to.setAttribute('checked', ''); else to.removeAttribute('checked'); }
        else to.setAttribute('value', from.value);
      } else if (from.tagName === 'TEXTAREA') to.textContent = from.value;
      else if (from.tagName === 'OPTION') { if (from.selected) to.setAttribute('selected', ''); else to.removeAttribute('selected'); }
      // form controls hold no element children (a void input, a text-only textarea): their scroll is left as drawn
      var formControl = from.tagName === 'INPUT' || from.tagName === 'TEXTAREA' || from.tagName === 'SELECT';
      if ((from.scrollTop || from.scrollLeft) && from !== document.body && !formControl) wrapScrolled(to, from.scrollLeft, from.scrollTop);
    }
    var drop = clone.querySelectorAll('script,link[rel~="stylesheet"],iframe,[data-relay-bridge-ui]');
    for (var k = 0; k < drop.length; k++) drop[k].remove();
    var style = document.createElement('style');
    style.textContent = cssOf();
    (clone.querySelector('head') || clone).appendChild(style);
    var body = clone.querySelector('body');
    if (body) {
      body.style.position = 'relative';
      body.style.left = -window.scrollX + 'px';
      body.style.top = -window.scrollY + 'px';
    }
    clone.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    return new XMLSerializer().serializeToString(clone);
  }
  function drawPins(ctx, pins) {
    pins.forEach(function (pin) {
      var r = pin.rect;
      ctx.fillStyle = 'rgba(155,133,208,0.12)';
      ctx.fillRect(r.x, r.y, r.width, r.height);
      ctx.strokeStyle = '#9b85d0';
      ctx.lineWidth = 2;
      ctx.strokeRect(r.x, r.y, r.width, r.height);
      ctx.beginPath();
      ctx.arc(r.x, r.y, 12, 0, Math.PI * 2);
      ctx.fillStyle = '#9b85d0';
      ctx.fill();
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      ctx.fillStyle = '#191919';
      ctx.font = '700 13px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(String(pin.n), r.x, r.y + 4.5);
    });
  }
  function capture(pins, done) {
    var finished = false;
    function finish(url) { if (!finished) { finished = true; done(url); } }
    try {
      var width = window.innerWidth;
      var height = window.innerHeight;
      var svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '"><foreignObject width="100%" height="100%">' + snapshot() + '</foreignObject></svg>';
      var image = new Image();
      image.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          drawPins(ctx, pins);
          var url = canvas.toDataURL('image/png');
          // a busy, high-resolution page can outgrow the bound as PNG yet fit as JPEG, which the engine also accepts
          if (url.length > MAX_CAPTURE_CHARS) url = canvas.toDataURL('image/jpeg', 0.85);
          finish(url.length <= MAX_CAPTURE_CHARS ? url : null);
        } catch (e) { finish(null); }
      };
      image.onerror = function () { finish(null); };
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    } catch (e) { finish(null); }
  }
  function isPins(value) {
    return Array.isArray(value) && value.every(function (pin) {
      return pin && typeof pin.n === 'number' && pin.rect && ['x', 'y', 'width', 'height'].every(function (key) { return typeof pin.rect[key] === 'number'; });
    });
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (event.origin !== parentOrigin || event.source !== window.parent || !data || data.__relayDevBridge !== 1) return;
    if (data.type === 'picker') setPicker(data.enabled === true);
    if (data.type === 'capture' && typeof data.id === 'string') {
      capture(isPins(data.pins) ? data.pins : [], function (dataUrl) { send({ type: 'captured', id: data.id, dataUrl: dataUrl }); });
    }
  });

  sendRoute('ready');
})();
`;

/**
 * The parent page's origin as the browser tells the proxy (`Referer`, sent when Relay's page first loads the iframe),
 * when it is one of `allowed` (Relay's own origins); null for any other site's, and for the preview's own page (a reload
 * or link inside the frame), which is never an allowed origin.
 */
export function parentOriginOf(referer: string | undefined, allowed: readonly string[]): string | null {
  if (referer === undefined) return null;
  try {
    const { origin } = new URL(referer);
    return allowed.includes(origin) ? origin : null;
  } catch {
    return null;
  }
}

const escapeAttr = (text: string): string => text.replace(/[&"<>]/g, (char) => `&#${char.charCodeAt(0)};`);

/** `html` with the bridge script (served at `scriptPath`) added before `</head>`, else before `</body>`, else at its end. */
export function injectBridge(html: string, scriptPath: string, parentOrigin: string | null): string {
  const origin = parentOrigin === null ? '' : ` data-relay-origin="${escapeAttr(parentOrigin)}"`;
  const script = `<script src="${escapeAttr(scriptPath)}"${origin} defer></script>`;
  const at = [/<\/head\s*>/i, /<\/body\s*>/i].map((close) => close.exec(html)?.index).find((index) => index !== undefined);
  return at === undefined ? html + script : html.slice(0, at) + script + html.slice(at);
}

/** The body of an upstream answer with its `content-encoding` undone; null for an encoding the proxy does not know or a body too large once decoded. */
export function decodeBody(body: Buffer, encoding: string | undefined): Buffer | null {
  const options = { maxOutputLength: MAX_BRIDGE_HTML_BYTES };
  try {
    switch ((encoding ?? 'identity').trim().toLowerCase()) {
      case 'identity':
        return body;
      case 'gzip':
        return gunzipSync(body, options);
      case 'br':
        return brotliDecompressSync(body, options);
      case 'deflate':
        return inflateSync(body, options);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/** Directives whose sources must allow the bridge script, which the proxy serves from the page's own origin. */
const SCRIPT_DIRECTIVES = new Set(['script-src', 'script-src-elem']);

/**
 * A preview's `Content-Security-Policy` header (empty when it sent none) as Relay's iframe can show it: the page's own
 * `frame-ancestors` is replaced by `ancestors` (the preview's own origin and Relay's, so no other site can frame it),
 * and, with the bridge on, `'self'` is let into its script sources. A header of several comma-joined policies is read
 * policy by policy; every policy of it still applies, the new `frame-ancestors` being added to the first.
 */
export function relaxCsp(header: string, devBridge: boolean, ancestors: readonly string[]): string {
  const [first, ...rest] = header
    .split(',')
    .map((policy) => relaxPolicy(policy, devBridge))
    .filter((policy) => policy !== '');
  return [[first, `frame-ancestors ${ancestors.join(' ')}`].filter((part) => part !== undefined).join('; '), ...rest].join(', ');
}
function relaxPolicy(policy: string, devBridge: boolean): string {
  return policy
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive !== '' && !/^frame-ancestors(\s|$)/i.test(directive))
    .map((directive) => {
      const [name = '', ...sources] = directive.split(/\s+/);
      if (!devBridge || !SCRIPT_DIRECTIVES.has(name.toLowerCase()) || sources.some((source) => source === "'self'" || source === '*')) return directive;
      // `'none'` only counts alone: beside another source it is ignored
      return sources.includes("'none'") ? `${name} 'self'` : `${directive} 'self'`;
    })
    .join('; ');
}
