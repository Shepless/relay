// The opt-in Proxy Dev Bridge: a script the preview proxy serves at `/__relay_dev_bridge.js` and adds to the preview's
// HTML pages, which reports the page's route, console errors, failed requests and element picks to Relay's own page
// (the iframe's parent) with `postMessage`. Only a preview whose config has `devBridge: true` gets it.
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const BRIDGE_PATH = '/__relay_dev_bridge.js';
/** Where a preview opened in a tab of its own posts the owner's annotation, same-origin. */
export const BRIDGE_ANNOTATE_PATH = '/__relay_dev_bridge/annotate';
/** The largest annotation body the proxy reads: a live screenshot of at most 3.5 MB of data URL, its pins and errors. */
export const MAX_ANNOTATE_BYTES = 4 * 1024 * 1024;
/** The largest HTML page the proxy buffers to add the script to; a larger one is passed through untouched. */
export const MAX_BRIDGE_HTML_BYTES = 4 * 1024 * 1024;

/**
 * The script. Plain ES5 in one IIFE, as it runs in whatever browser shows the preview. It talks only to its parent
 * window's origin (never `'*'`) and acts only on messages from that origin's window. The parent origin is only ever the
 * one the proxy checked against Relay's own origins and wrote on the script tag (or kept from an earlier page of the
 * tab); the browser's `ancestorOrigins`, where it has them, can only confirm it, never name a parent of their own.
 * A page opened in a tab of its own (no parent window) talks to no one: it keeps its latest errors and shows a floating
 * Shadow-DOM pill, which posts the owner's pins and a live capture to the preview's own origin (`BRIDGE_ANNOTATE_PATH`).
 */
export const BRIDGE_SCRIPT = `(function () {
  'use strict';
  if (window.__relayDevBridgeLoaded) return;
  // opened in a tab of its own there is no Relay page to talk to: the owner annotates through a floating pill instead
  var standalone = window.parent === window;
  var tag = document.currentScript;
  var parentOrigin = '';
  if (!standalone) {
    var ancestors = window.location.ancestorOrigins;
    // a reload or link inside the frame names no parent on the tag, so the first one seen is kept for the tab's session
    var STORED = '__relayDevBridgeParent';
    var stored = function () { try { return sessionStorage.getItem(STORED); } catch (e) { return null; } };
    parentOrigin = (tag && tag.getAttribute('data-relay-origin')) || stored() || '';
    if (!/^https?:\\/\\/[^\\/]+$/.test(parentOrigin)) return;
    if (ancestors && ancestors.length && ancestors[0] !== parentOrigin) return;
    try { sessionStorage.setItem(STORED, parentOrigin); } catch (e) { /* storage off: the tag or ancestorOrigins still name it */ }
  }
  window.__relayDevBridgeLoaded = true;

  var MAX_TEXT = 500;
  var MAX_RECENT = 10;
  var MAX_PER_SECOND = 50;
  var sent = 0;
  var windowStart = 0;
  var rafPending = false;

  // a standalone tab keeps the latest errors to send with an annotation, in place of telling a parent page
  var recent = { console: [], network: [] };
  function remember(list, line) {
    list.push(line);
    if (list.length > MAX_RECENT) list.shift();
  }
  function record(message) {
    if (message.type === 'console') remember(recent.console, message.level + ': ' + message.message);
    else if (message.type === 'error') remember(recent.console, 'uncaught: ' + message.message);
    else if (message.type === 'network') remember(recent.network, message.method + ' ' + message.url + ' -> ' + (message.status || 'failed'));
  }
  function send(message) {
    if (standalone) return record(message);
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
  function onHover(event) { if (!ownUi(event.target)) highlight(event.target); }
  function onPick(event) {
    // the pill and its popover are the bridge's own: their clicks are theirs, whatever is being picked
    if (ownUi(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    if (standalone) return draftPin(event.target);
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

  // Standalone tab: a Shadow-DOM pill (marked, so a live capture leaves it out) to pick elements, pin notes on them, and send
  // the lot to Lead Chat through the proxy that served this script, same-origin.
  var CATEGORIES = ['layout', 'bug', 'performance', 'copy'];
  var MAX_PINS = 20;
  var ANNOTATE_PATH = '/__relay_dev_bridge/annotate';
  var CONTROL = 'font:13px/1.4 system-ui,sans-serif;color:#ececf1;background:#26262d;border:1px solid #3d3d48;border-radius:6px;padding:6px 10px;margin:0;cursor:pointer';
  var src = (tag && tag.getAttribute('src')) || '';
  var endpoint = (/^\\/[^?#]*$/.test(src) ? src.replace(/\\/__relay_dev_bridge\\.js$/, '') : '') + ANNOTATE_PATH;
  var ui = null;
  var annotating = false;
  var busy = false;
  var notice = '';
  var pins = [];
  var draft = null;

  function ownUi(node) { return ui !== null && node === ui.host; }
  function make(name, css, text) {
    var node = document.createElement(name);
    if (css) node.style.cssText = css;
    if (text) node.textContent = text;
    return node;
  }
  function control(label, onClick) {
    var node = make('button', CONTROL, label);
    node.addEventListener('click', onClick);
    return node;
  }
  function empty(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function rectOf(element) {
    var r = element.getBoundingClientRect();
    return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
  }
  function pinPayload() {
    return pins.map(function (pin, index) {
      return { n: index + 1, mode: 'element', category: pin.category, note: pin.note, selector: pin.selector, text: pin.text, rect: rectOf(pin.element) };
    });
  }
  function say(text) {
    notice = text;
    render();
  }

  function render() {
    empty(ui.panel);
    if (notice) ui.panel.appendChild(make('div', 'margin-bottom:6px', notice));
    if (!annotating) {
      if (!busy) ui.panel.appendChild(control('Relay · Annotate', start));
      return;
    }
    if (!notice) ui.panel.appendChild(make('div', 'margin-bottom:6px', pins.length ? pins.length + ' pinned. Click another element, or send.' : 'Click an element to pin a note on it.'));
    var row = make('div', 'display:flex;gap:6px');
    if (pins.length && !busy) row.appendChild(control('Send ' + pins.length, sendAnnotation));
    if (!busy) row.appendChild(control('Cancel', cancel));
    ui.panel.appendChild(row);
  }
  function renderMarkers() {
    empty(ui.markers);
    pins.forEach(function (pin, index) {
      var r = rectOf(pin.element);
      ui.markers.appendChild(make('div', 'position:fixed;left:' + (r.x - 12) + 'px;top:' + (r.y - 12) + 'px;width:24px;height:24px;border-radius:12px;background:#9b85d0;color:#191919;font:700 13px/24px sans-serif;text-align:center', String(index + 1)));
    });
  }

  function start() {
    annotating = true;
    notice = '';
    setPicker(true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', renderMarkers, true);
    window.addEventListener('resize', renderMarkers);
    render();
  }
  function stop() {
    annotating = false;
    pins = [];
    closeDraft();
    setPicker(false);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', renderMarkers, true);
    window.removeEventListener('resize', renderMarkers);
    renderMarkers();
  }
  function cancel() {
    stop();
    say('');
  }
  function onKey(event) {
    if (event.key !== 'Escape' || busy) return;
    if (draft) closeDraft();
    else cancel();
  }

  function closeDraft() {
    draft = null;
    empty(ui.popover);
    ui.popover.style.display = 'none';
  }
  function draftPin(element) {
    if (busy) return;
    if (pins.length >= MAX_PINS) return say('At most ' + MAX_PINS + ' pins: send these first.');
    draft = element;
    empty(ui.popover);
    ui.popover.style.display = 'block';
    var category = make('select', CONTROL);
    CATEGORIES.forEach(function (name) { category.appendChild(make('option', '', name)); });
    var note = make('textarea', CONTROL + ';width:220px;height:64px;resize:none;cursor:text');
    note.setAttribute('placeholder', 'What should change here?');
    var row = make('div', 'display:flex;gap:6px');
    row.appendChild(control('Add pin', function () { addPin(element, category.value, note.value); }));
    row.appendChild(control('Discard', closeDraft));
    [category, note, row].forEach(function (part) { part.style.marginBottom = '6px'; ui.popover.appendChild(part); });
    note.focus();
  }
  function addPin(element, category, note) {
    pins.push({ element: element, category: category, note: clip(note), selector: selectorOf(element), text: clip((element.textContent || '').trim()) });
    closeDraft();
    renderMarkers();
    say('');
  }

  function finish(text, sent) {
    busy = false;
    if (sent) stop();
    say(text);
    if (sent) setTimeout(function () { if (notice === text) say(''); }, 4000);
  }
  function post(body) {
    if (typeof realFetch !== 'function') return finish('Not sent: this browser cannot send it.', false);
    realFetch.call(window, endpoint, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-relay-bridge': '1' }, body: JSON.stringify(body) }).then(
      function (response) {
        return response.json().then(function (data) { return data; }, function () { return {}; }).then(function (data) {
          finish(response.ok ? 'Sent to Lead Chat.' : 'Not sent: ' + clip(data.error || 'HTTP ' + response.status), response.ok);
        });
      },
      function (error) { finish('Not sent: ' + clip(describe(error)), false); }
    );
  }
  function sendAnnotation() {
    if (busy || pins.length === 0) return;
    busy = true;
    say('Sending…');
    var payload = pinPayload();
    // the callouts are drawn on the capture; one that cannot be taken is left to the engine's own screenshot
    capture(payload, function (dataUrl) {
      var body = {
        kind: 'web', route: route(), viewport: { width: Math.min(4096, Math.max(200, window.innerWidth)), height: Math.min(4096, Math.max(200, window.innerHeight)) },
        scrollY: Math.max(0, Math.round(window.scrollY)), pins: payload, consoleErrors: recent.console.slice(), networkErrors: recent.network.slice()
      };
      if (dataUrl) body.screenshotDataUrl = dataUrl;
      post(body);
    });
  }

  function mountPill() {
    var host = document.createElement('div');
    host.setAttribute('data-relay-bridge-ui', '');
    host.style.cssText = 'all:initial;display:block;position:fixed;right:16px;bottom:16px;z-index:2147483647';
    var root = host.attachShadow({ mode: 'closed' });
    var card = 'font:13px/1.4 system-ui,sans-serif;color:#ececf1;background:#191920;border:1px solid #3d3d48;border-radius:8px;padding:8px;margin-top:8px;box-shadow:0 4px 16px rgba(0,0,0,.4)';
    ui = { host: host, markers: make('div'), popover: make('div'), panel: make('div') };
    ui.popover.style.cssText = card + ';display:none';
    ui.panel.style.cssText = card;
    ['keydown', 'keyup', 'keypress'].forEach(function (type) { root.addEventListener(type, function (event) { event.stopPropagation(); }); });
    [ui.markers, ui.popover, ui.panel].forEach(function (part) { root.appendChild(part); });
    document.documentElement.appendChild(host);
    render();
  }

  if (standalone) {
    mountPill();
    return;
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
