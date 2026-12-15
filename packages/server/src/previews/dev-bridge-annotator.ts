// The standalone-tab half of the Dev Bridge script: the floating Shadow-DOM pill, its mobile-first note sheet, the `Box` | `Element`
// pickers and the live-tab capture. It is not a script of its own: `BRIDGE_SCRIPT` splices it into its IIFE, where it shares the
// bridge's scope (`tag`, `realFetch`, `recent`, `selectorOf`, `setPicker`, `capture`, `drawPins`, `encode`, ...), and the bridge's
// element picker calls back into `ownUi` and `draftPin`. Plain ES5, as it runs in whatever browser shows the preview.
export const ANNOTATOR_SCRIPT = `
  // Standalone tab: a Shadow-DOM pill (marked, so a live capture leaves it out) to pin notes on elements or free boxes and send
  // the lot to Lead Chat through the proxy that served this script, same-origin. One panel shows at a time: the pill, the picking
  // bar, or the note sheet (a bottom sheet on a narrow screen).
  var CATEGORIES = ['layout', 'bug', 'performance', 'copy'];
  var MAX_PINS = 20;
  var ANNOTATE_PATH = '/__relay_dev_bridge/annotate';
  var DOCK_KEY = '__relayDevBridgeDock';
  var BINDING_NAME = '__relayCdpAnnotate';
  var NONCE_HEADER = 'x-relay-capture-nonce';
  var MAX_VIEWPORT = 16384;
  var LIVE_FRAME_WAIT_MS = 1500;
  var TAP_SIZE = 44;
  var MIN_DRAG = 6;
  var STYLE = [
    '*{box-sizing:border-box}',
    '.card{font:14px/1.4 system-ui,sans-serif;color:#ececf1;background:#191920;border:1px solid #3d3d48;border-radius:12px;padding:10px;box-shadow:0 4px 16px rgba(0,0,0,.4);max-width:calc(100vw - 32px)}',
    '.stack>*+*{margin-top:8px}',
    '.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
    'button{font:inherit;color:inherit;background:#26262d;border:1px solid #3d3d48;border-radius:8px;padding:8px 12px;margin:0;min-height:44px;cursor:pointer}',
    'button[aria-pressed=true]{background:#9b85d0;border-color:#9b85d0;color:#191919}',
    'button:focus-visible,textarea:focus-visible{outline:2px solid #9b85d0;outline-offset:2px}',
    '.grow{flex:1}',
    '.sheet{width:340px}',
    'textarea{display:block;width:100%;height:96px;margin:0;padding:10px;resize:none;cursor:text;font:16px/1.4 system-ui,sans-serif;color:#ececf1;background:#26262d;border:1px solid #3d3d48;border-radius:8px}',
    '.outline{position:fixed;pointer-events:none;border:2px solid #9b85d0;background:rgba(155,133,208,.12);border-radius:2px}',
    '.outline.draft{border-style:dashed}',
    '.badge{position:absolute;left:-2px;top:-2px;min-width:22px;height:22px;padding:0 4px;border-radius:0 0 8px 0;background:#9b85d0;color:#191919;font:700 13px/22px sans-serif;text-align:center}',
    '@media (max-width:600px){.sheet{position:fixed;left:0;right:0;bottom:0;width:auto;max-width:none;border-width:1px 0 0;border-radius:16px 16px 0 0;padding:14px 16px calc(14px + env(safe-area-inset-bottom,0px))}.sheet .row>button{flex:1}}'
  ].join('');
  var src = (tag && tag.getAttribute('src')) || '';
  var endpoint = (/^\\/[^?#]*$/.test(src) ? src.replace(/\\/__relay_dev_bridge\\.js$/, '') : '') + ANNOTATE_PATH;
  var ui = null;
  var overlay = null;
  var rubber = null;
  var drag = null;
  var picking = false;
  var annotating = false;
  var busy = false;
  var notice = '';
  var pins = [];
  var draft = null;
  var draftNote = null;
  var mode = 'element';
  var dock = 'bottom';
  var liveOffered = false;
  var liveTab = false;

  // Inside Relay's own Preview Browser the host adds this binding over CDP: it takes the picture itself, no prompt needed.
  function isAttached() { return typeof window[BINDING_NAME] === 'function'; }
  // getRandomValues, not randomUUID: the latter is missing on an insecure http:// origin
  function randomNonce() {
    var bytes = window.crypto.getRandomValues(new Uint8Array(16));
    var out = '';
    for (var i = 0; i < bytes.length; i++) out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return out;
  }
  function viewportSize(value) { return Math.min(MAX_VIEWPORT, Math.max(1, Math.round(value))); }
  function ownUi(node) { return ui !== null && (node === ui.host || node === overlay); }
  function make(name, cls, text) {
    var node = document.createElement(name);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  }
  function control(label, onClick, cls) {
    var node = make('button', cls, label);
    node.setAttribute('type', 'button');
    node.addEventListener('click', onClick);
    return node;
  }
  function toggle(label, on, onClick, cls) {
    var node = control(label, onClick, cls);
    node.setAttribute('aria-pressed', on ? 'true' : 'false');
    return node;
  }
  function empty(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function rectOf(element) {
    var r = element.getBoundingClientRect();
    return { x: Math.max(0, Math.round(r.left)), y: Math.max(0, Math.round(r.top)), width: Math.round(r.width), height: Math.round(r.height) };
  }
  // a box is kept in page coordinates, so it stays on what it marks while the page scrolls under it
  function boxRect(box) {
    return { x: Math.max(0, Math.round(box.x - window.scrollX)), y: Math.max(0, Math.round(box.y - window.scrollY)), width: box.width, height: box.height };
  }
  function rectOfTarget(target) { return target.element ? rectOf(target.element) : boxRect(target.box); }
  function pinPayload() {
    return pins.map(function (pin, index) {
      var payload = { n: index + 1, mode: pin.target.element ? 'element' : 'box', category: pin.category, note: pin.note, selector: pin.selector, rect: rectOfTarget(pin.target) };
      if (pin.text !== null) payload.text = pin.text;
      return payload;
    });
  }
  function say(text) {
    notice = text;
    render();
  }

  function readDock() { try { return sessionStorage.getItem(DOCK_KEY) === 'top' ? 'top' : 'bottom'; } catch (e) { return 'bottom'; } }
  function placeHost() {
    var edge = dock === 'top' ? 'top:calc(16px + env(safe-area-inset-top,0px))' : 'bottom:calc(16px + env(safe-area-inset-bottom,0px))';
    ui.host.style.cssText = 'all:initial;display:block;position:fixed;right:16px;' + edge + ';z-index:2147483647';
  }
  function toggleDock() {
    dock = dock === 'top' ? 'bottom' : 'top';
    try { sessionStorage.setItem(DOCK_KEY, dock); } catch (e) { /* storage off: the pill is docked for this page only */ }
    placeHost();
    render();
  }
  function dockButton() {
    var label = dock === 'top' ? 'Dock at the bottom' : 'Dock at the top';
    var node = control(dock === 'top' ? '↓' : '↑', toggleDock);
    node.setAttribute('aria-label', label);
    node.setAttribute('title', label);
    return node;
  }

  function hint() {
    var action = mode === 'box' ? 'Drag a box, or tap, to pin a note.' : 'Tap an element to pin a note on it.';
    return (pins.length ? pins.length + ' pinned. ' : '') + action;
  }
  function modeRow() {
    var row = make('div', 'row');
    row.appendChild(toggle('Box', mode === 'box', function () { setMode('box'); }, 'grow'));
    row.appendChild(toggle('Element', mode === 'element', function () { setMode('element'); }, 'grow'));
    row.appendChild(dockButton());
    return row;
  }
  function barView() {
    var card = make('div', 'card stack');
    if (notice) card.appendChild(make('div', '', notice));
    if (!annotating) {
      var idle = make('div', 'row');
      idle.appendChild(control('Relay · Annotate', start, 'grow'));
      idle.appendChild(dockButton());
      card.appendChild(idle);
      return card;
    }
    if (!notice) card.appendChild(make('div', '', hint()));
    if (busy) return card;
    card.appendChild(modeRow());
    if (liveOffered) card.appendChild(toggle('Live tab capture', liveTab, function () { liveTab = !liveTab; render(); }));
    var row = make('div', 'row');
    if (pins.length) row.appendChild(control('Send ' + pins.length, sendAnnotation, 'grow'));
    row.appendChild(control('Cancel', cancel, 'grow'));
    card.appendChild(row);
    return card;
  }
  function draftView() {
    var card = make('div', 'card sheet stack');
    var categories = make('div', 'row');
    var chips = CATEGORIES.map(function (name) {
      var chip = toggle(name, name === draft.category, function () {
        draft.category = name;
        chips.forEach(function (other) { other.setAttribute('aria-pressed', other === chip ? 'true' : 'false'); });
      });
      categories.appendChild(chip);
      return chip;
    });
    // 16px: below it iOS zooms the page when the field is focused
    draftNote = make('textarea');
    draftNote.setAttribute('placeholder', 'What should change here?');
    draftNote.setAttribute('aria-label', 'Note');
    var row = make('div', 'row');
    row.appendChild(control('Add pin', function () { addPin(draftNote.value); }, 'grow'));
    row.appendChild(control('Discard', closeDraft, 'grow'));
    [categories, draftNote, row].forEach(function (part) { card.appendChild(part); });
    return card;
  }
  function render() {
    empty(ui.panel);
    ui.panel.appendChild(draft ? draftView() : barView());
    if (draft) draftNote.focus();
  }
  function outline(r, label, isDraft) {
    var node = make('div', isDraft ? 'outline draft' : 'outline');
    node.style.cssText = 'left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.width + 'px;height:' + r.height + 'px';
    if (label) node.appendChild(make('div', 'badge', label));
    return node;
  }
  function renderMarkers() {
    empty(ui.markers);
    pins.forEach(function (pin, index) { ui.markers.appendChild(outline(rectOfTarget(pin.target), String(index + 1), false)); });
    if (draft) ui.markers.appendChild(outline(rectOfTarget(draft.target), '', true));
  }

  // The full-viewport overlay of Box mode sits above canvases and nested iframes, which would swallow a click or a drag.
  function clampBox(box) {
    var width = Math.min(box.width, window.innerWidth);
    var height = Math.min(box.height, window.innerHeight);
    return { x: Math.round(Math.max(0, Math.min(box.x, window.innerWidth - width))), y: Math.round(Math.max(0, Math.min(box.y, window.innerHeight - height))), width: Math.round(width), height: Math.round(height) };
  }
  function dragBox(from) {
    return clampBox({ x: Math.min(from.x0, from.x1), y: Math.min(from.y0, from.y1), width: Math.max(MIN_DRAG, Math.abs(from.x1 - from.x0)), height: Math.max(MIN_DRAG, Math.abs(from.y1 - from.y0)) });
  }
  function drawRubber() {
    var box = dragBox(drag);
    rubber.style.display = 'block';
    rubber.style.left = box.x + 'px';
    rubber.style.top = box.y + 'px';
    rubber.style.width = box.width + 'px';
    rubber.style.height = box.height + 'px';
  }
  function onDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    event.preventDefault();
    drag = { x0: event.clientX, y0: event.clientY, x1: event.clientX, y1: event.clientY };
    try { overlay.setPointerCapture(event.pointerId); } catch (e) { /* no capture: moves outside the overlay are missed */ }
  }
  function onMove(event) {
    if (!drag) return;
    drag.x1 = event.clientX;
    drag.y1 = event.clientY;
    drawRubber();
  }
  function onUp(event) {
    if (!drag) return;
    var from = drag;
    onCancel();
    from.x1 = event.clientX;
    from.y1 = event.clientY;
    var moved = Math.abs(from.x1 - from.x0) >= MIN_DRAG || Math.abs(from.y1 - from.y0) >= MIN_DRAG;
    var box = moved ? dragBox(from) : clampBox({ x: from.x1 - TAP_SIZE / 2, y: from.y1 - TAP_SIZE / 2, width: TAP_SIZE, height: TAP_SIZE });
    draftPin({ box: { x: box.x + window.scrollX, y: box.y + window.scrollY, width: box.width, height: box.height } });
  }
  function onCancel() {
    drag = null;
    rubber.style.display = 'none';
  }
  function setOverlay(on) {
    if (!overlay && on) {
      overlay = make('div');
      overlay.setAttribute('data-relay-bridge-ui', '');
      overlay.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;background:transparent;cursor:crosshair;touch-action:none;user-select:none;-webkit-user-select:none';
      rubber = make('div');
      rubber.style.cssText = 'position:absolute;display:none;pointer-events:none;border:2px solid #9b85d0;background:rgba(155,133,208,.18);border-radius:2px';
      overlay.appendChild(rubber);
      overlay.addEventListener('pointerdown', onDown);
      overlay.addEventListener('pointermove', onMove);
      overlay.addEventListener('pointerup', onUp);
      overlay.addEventListener('pointercancel', onCancel);
      document.documentElement.appendChild(overlay);
    }
    if (overlay) overlay.style.display = on ? 'block' : 'none';
  }
  // What takes the owner's clicks: nothing while a note is drafted or sent, else the page's elements or the overlay.
  function applyTarget() {
    var active = annotating && !draft && !busy;
    var wantPicker = active && mode === 'element';
    if (wantPicker !== picking) { picking = wantPicker; setPicker(wantPicker); }
    setOverlay(active && mode === 'box');
  }
  function setMode(next) {
    mode = next;
    applyTarget();
    render();
  }

  function start() {
    annotating = true;
    notice = '';
    var media = document.documentElement.querySelector('canvas,iframe') !== null;
    mode = media ? 'box' : 'element';
    liveOffered = !isAttached() && media && canLiveCapture() && hasUnrenderableMedia();
    // a page this cannot draw has no other faithful picture, so the browser's own is the default
    liveTab = liveOffered;
    applyTarget();
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', renderMarkers, true);
    window.addEventListener('resize', renderMarkers);
    render();
  }
  function stop() {
    annotating = false;
    pins = [];
    draft = null;
    draftNote = null;
    applyTarget();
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
    draftNote = null;
    applyTarget();
    renderMarkers();
    render();
  }
  function draftPin(target) {
    if (busy) return;
    if (pins.length >= MAX_PINS) return say('At most ' + MAX_PINS + ' pins: send these first.');
    draft = { target: target, category: CATEGORIES[0] };
    applyTarget();
    renderMarkers();
    render();
  }
  function addPin(note) {
    var target = draft.target;
    var element = target.element || null;
    pins.push({ target: target, category: draft.category, note: clip(note), selector: element ? selectorOf(element) : null, text: element ? clip((element.textContent || '').trim()) : null });
    notice = '';
    closeDraft();
  }

  function finish(text, sent) {
    busy = false;
    ui.panel.style.visibility = '';
    if (sent) stop();
    else applyTarget();
    say(text);
    if (sent) setTimeout(function () { if (notice === text) say(''); }, 4000);
  }
  function sentText(response, data) {
    if (!response.ok) return 'Not sent: ' + clip(data.error || 'HTTP ' + response.status);
    return data.screenshotPath === null ? 'Sent to Lead Chat (no screenshot).' : 'Sent to Lead Chat.';
  }
  function post(body, nonce) {
    if (typeof realFetch !== 'function') return finish('Not sent: this browser cannot send it.', false);
    var headers = { 'content-type': 'application/json', 'x-relay-bridge': '1' };
    if (nonce) headers[NONCE_HEADER] = nonce;
    realFetch.call(window, endpoint, { method: 'POST', credentials: 'same-origin', headers: headers, body: JSON.stringify(body) }).then(
      function (response) {
        return response.json().then(function (data) { return data; }, function () { return {}; }).then(function (data) {
          finish(sentText(response, data), response.ok);
        });
      },
      function (error) { finish('Not sent: ' + clip(describe(error)), false); }
    );
  }

  // Live tab capture: the browser's own picture of this tab (canvas, WebGL and nested iframes as they are), which the owner
  // allows in a prompt of the browser's. Only a secure context has it; touch emulation in a desktop browser's Device Mode keeps it.
  function canLiveCapture() {
    if (typeof window.isSecureContext !== 'undefined' && !window.isSecureContext) return false;
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function';
  }
  // a stream's video reports 0×0 until its first frame is decoded; one that never does within the bound is no picture at all
  function whenDecoded(video, ready) {
    var settled = false;
    function decoded() { return typeof video.videoWidth !== 'number' || (video.videoWidth > 0 && video.videoHeight > 0); }
    function settle(ok) {
      if (settled) return;
      settled = true;
      ready(ok);
    }
    function poll() {
      if (settled) return;
      if (decoded()) return settle(true);
      requestAnimationFrame(poll);
    }
    setTimeout(function () { settle(decoded()); }, LIVE_FRAME_WAIT_MS);
    if (typeof video.addEventListener === 'function') video.addEventListener('loadeddata', poll);
    poll();
  }
  function frameOf(video, callouts) {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      drawPins(ctx, callouts);
      return encode(canvas);
    } catch (e) { return null; }
  }
  function liveCapture(callouts, done) {
    var stream = null;
    var ended = false;
    function end(url) {
      if (ended) return;
      ended = true;
      if (stream) stream.getTracks().forEach(function (track) { track.stop(); });
      ui.host.style.visibility = '';
      done(url);
    }
    // the bridge's own pill is part of what the browser sees, so it steps aside for two frames
    navigator.mediaDevices.getDisplayMedia({ video: true, preferCurrentTab: true }).then(function (media) {
      stream = media;
      var video = document.createElement('video');
      video.muted = true;
      video.srcObject = media;
      ui.host.style.visibility = 'hidden';
      return video.play().then(function () {
        whenDecoded(video, function (ok) {
          if (!ok) return end(null);
          requestAnimationFrame(function () { requestAnimationFrame(function () { end(frameOf(video, callouts)); }); });
        });
      });
    }).then(undefined, function () { end(null); });
  }
  function annotationBody(payload) {
    return {
      kind: 'web', route: route(), viewport: { width: viewportSize(window.innerWidth), height: viewportSize(window.innerHeight) },
      scrollY: Math.max(0, Math.round(window.scrollY)), pins: payload, consoleErrors: recent.console.slice(), networkErrors: recent.network.slice()
    };
  }
  // Inside Relay's Preview Browser the host captures the tab itself on this request, so only the panel steps aside: the markers
  // are the callouts, and the compositor draws them where they are. The nonce ties the request to this tab's binding call.
  function sendAttached(payload) {
    renderMarkers();
    var nonce = randomNonce();
    window[BINDING_NAME](nonce);
    ui.panel.style.visibility = 'hidden';
    post(annotationBody(payload), nonce);
  }
  function sendAnnotation() {
    if (busy || pins.length === 0) return;
    busy = true;
    applyTarget();
    say('Sending…');
    var payload = pinPayload();
    if (isAttached()) return sendAttached(payload);
    // the callouts are drawn on the capture; a page that cannot be captured is sent with its callouts and no screenshot
    (liveTab && liveOffered ? liveCapture : capture)(payload, function (dataUrl) {
      var body = annotationBody(payload);
      if (dataUrl) body.screenshotDataUrl = dataUrl;
      post(body);
    });
  }

  function mountPill() {
    var host = document.createElement('div');
    host.setAttribute('data-relay-bridge-ui', '');
    var root = host.attachShadow({ mode: 'closed' });
    var style = make('style');
    style.textContent = STYLE;
    ui = { host: host, markers: make('div'), panel: make('div') };
    dock = readDock();
    placeHost();
    ['keydown', 'keyup', 'keypress'].forEach(function (type) { root.addEventListener(type, function (event) { event.stopPropagation(); }); });
    [style, ui.markers, ui.panel].forEach(function (part) { root.appendChild(part); });
    document.documentElement.appendChild(host);
    render();
  }
`;
